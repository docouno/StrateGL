import {
  check,
  forEachDense,
  isAttachedArrayBuffer,
  isPlainObject,
  isTypedArray,
  isTypedArrayWithLength,
  typedArrayBuffer,
  typedArrayLength,
} from '../guards.js';
import type { ObjectColumns } from './columns.js';
import type { SpatialFragment } from './model.js';
import { f64AddUp, MAX_FLOAT32 } from './round-bounds.js';
import type { Bounds, PackedNode, SceneSnapshot } from './snapshot.js';

export interface MutableBounds {
  minU: number;
  minV: number;
  minZ: number;
  maxU: number;
  maxV: number;
  maxHeightZ: number;
}

export interface ValidatedSnapshotStructure {
  readonly fragmentDepths: Uint32Array;
  readonly chunkNodeCounts: Uint32Array;
  readonly chunkLandmarkCounts: Uint32Array;
}

export interface ValidatedTargetData {
  readonly slots: Map<string, number>;
  readonly primaryFragments: Uint32Array;
  readonly entityChunks: Uint32Array;
  readonly entityRows: Uint32Array;
  readonly chunkNodeCounts: Uint32Array;
  readonly chunkLandmarkCounts: Uint32Array;
  readonly fragmentEntityCounts: Uint32Array;
  readonly fragmentMinChunk: Uint32Array;
  readonly fragmentMaxChunk: Uint32Array;
}

interface TargetBuffers {
  readonly entityChunks: Uint32Array;
  readonly entityRows: Uint32Array;
  readonly fragmentEntityCounts: Uint32Array;
  readonly fragmentMinChunk: Uint32Array;
  readonly fragmentMaxChunk: Uint32Array;
}

const UNSET = 0xffffffff;

export function hasValidOrigin(origin: unknown): origin is Float64Array<ArrayBuffer> {
  return (
    isTypedArrayWithLength(origin, 'Float64Array', 3) &&
    isAttachedArrayBuffer(typedArrayBuffer(origin)) &&
    Number.isFinite(origin[0]) &&
    Number.isFinite(origin[1]) &&
    origin[2] === 0
  );
}

export function readValidBounds(bounds: unknown, out: MutableBounds, message: string): void {
  if (bounds === null || typeof bounds !== 'object') {
    throw new RangeError(message);
  }
  const { minU, minV, minZ, maxU, maxV, maxHeightZ } = bounds as Bounds;
  check(
    Number.isFinite(minU) &&
      Number.isFinite(minV) &&
      Number.isFinite(minZ) &&
      Number.isFinite(maxU) &&
      Number.isFinite(maxV) &&
      Number.isFinite(maxHeightZ) &&
      minU <= maxU &&
      minV <= maxV &&
      minZ >= 0 &&
      minZ <= maxHeightZ,
    message,
  );
  out.minU = minU;
  out.minV = minV;
  out.minZ = minZ;
  out.maxU = maxU;
  out.maxV = maxV;
  out.maxHeightZ = maxHeightZ;
}

function readId(value: unknown): string {
  check(typeof value === 'string' && value.length > 0, 'Expected a nonempty snapshot ID');
  return value;
}

/** Parent-first depths over dense container indices 0..count-1 with a single visit per slot. */
function validateDepths(
  count: number,
  depthBuf: Int32Array,
  parentOf: (slot: number) => number,
  idOf: (slot: number) => string,
  context: string,
): void {
  depthBuf.fill(-2);
  const chain: number[] = [];
  for (let slot = 0; slot < count; slot++) {
    if (depthBuf[slot]! >= 0) {
      continue;
    }
    chain.length = 0;
    let cursor = slot;
    let depth = -1;
    while (cursor !== -1) {
      const existing = depthBuf[cursor]!;
      if (existing >= 0) {
        depth = existing;
        break;
      }
      if (existing === -1) {
        throw new RangeError(`Invalid or cyclic ${context}: ${idOf(cursor)}`);
      }
      depthBuf[cursor] = -1;
      chain.push(cursor);
      cursor = parentOf(cursor);
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      depthBuf[chain[i]!] = ++depth;
    }
  }
}

function validateColumns(
  columns: ObjectColumns,
  entities: readonly PackedNode[],
  marked: Uint8Array,
  snapshot: SceneSnapshot,
  origin: Float64Array,
  bounds: Bounds,
  chunkIndex: number,
  entityOffset: number,
  targets: TargetBuffers | null,
): number {
  check(columns !== null && typeof columns === 'object', 'Invalid snapshot object columns');
  const entityIds = columns.entityIndex;
  const fragmentIds = columns.fragmentIndex;
  const uCol = columns.u;
  const vCol = columns.v;
  const baseZCol = columns.baseZ;
  const heightCol = columns.heightEnvelope;
  const spanUCol = columns.spanU;
  const spanVCol = columns.spanV;
  check(isTypedArray(entityIds, 'Uint32Array'), 'Invalid snapshot object columns');
  const count = typedArrayLength(entityIds);
  const firstBuf = typedArrayBuffer(entityIds);
  check(
    isAttachedArrayBuffer(firstBuf) &&
      isTypedArrayWithLength(fragmentIds, 'Uint32Array', count) &&
      isTypedArrayWithLength(uCol, 'Float32Array', count) &&
      isTypedArrayWithLength(vCol, 'Float32Array', count) &&
      isTypedArrayWithLength(baseZCol, 'Float32Array', count) &&
      isTypedArrayWithLength(heightCol, 'Float32Array', count) &&
      isTypedArrayWithLength(spanUCol, 'Uint32Array', count) &&
      isTypedArrayWithLength(spanVCol, 'Uint32Array', count),
    'Invalid snapshot object columns',
  );
  let buf = typedArrayBuffer(fragmentIds);
  check(buf === firstBuf || isAttachedArrayBuffer(buf), 'Invalid snapshot object columns');
  buf = typedArrayBuffer(uCol);
  check(buf === firstBuf || isAttachedArrayBuffer(buf), 'Invalid snapshot object columns');
  buf = typedArrayBuffer(vCol);
  check(buf === firstBuf || isAttachedArrayBuffer(buf), 'Invalid snapshot object columns');
  buf = typedArrayBuffer(baseZCol);
  check(buf === firstBuf || isAttachedArrayBuffer(buf), 'Invalid snapshot object columns');
  buf = typedArrayBuffer(heightCol);
  check(buf === firstBuf || isAttachedArrayBuffer(buf), 'Invalid snapshot object columns');
  buf = typedArrayBuffer(spanUCol);
  check(buf === firstBuf || isAttachedArrayBuffer(buf), 'Invalid snapshot object columns');
  buf = typedArrayBuffer(spanVCol);
  check(buf === firstBuf || isAttachedArrayBuffer(buf), 'Invalid snapshot object columns');

  const ou = origin[0]!;
  const ov = origin[1]!;
  for (let row = 0; row < count; row++) {
    const entityIndex = entityIds[row]!;
    const entity = entities[entityIndex];
    const fragIndex = fragmentIds[row]!;
    const fragment = snapshot.fragments[fragIndex];
    check(
      entity !== undefined &&
        fragment !== undefined &&
        entity.containerId === fragment.logicalContainerId &&
        marked[entityIndex] === 0,
      'Invalid or duplicate snapshot object row',
    );
    const u = uCol[row]!;
    const v = vCol[row]!;
    const z = baseZCol[row]!;
    const height = heightCol[row]!;
    const spanU = spanUCol[row]!;
    const spanV = spanVCol[row]!;
    const minU = ou + u;
    const minV = ov + v;
    const maxU = minU + spanU;
    const maxV = minV + spanV;
    const maxZ = z + height;
    check(
      Number.isFinite(maxZ) &&
        maxU > minU &&
        maxV > minV &&
        ou + (u + spanU) > minU &&
        ov + (v + spanV) > minV &&
        z >= 0 &&
        height >= 0 &&
        (height === 0 || Math.fround(maxZ) > z),
      'Invalid snapshot object bounds',
    );
    const groupedMaxU = ou + f64AddUp(u, spanU);
    const groupedMaxV = ov + f64AddUp(v, spanV);
    const localMaxZ = f64AddUp(z, height);
    check(
      localMaxZ <= MAX_FLOAT32 &&
        bounds.minU <= minU &&
        maxU <= bounds.maxU &&
        groupedMaxU <= bounds.maxU &&
        bounds.minV <= minV &&
        maxV <= bounds.maxV &&
        groupedMaxV <= bounds.maxV &&
        bounds.minZ <= z &&
        localMaxZ <= bounds.maxHeightZ,
      'Invalid snapshot object bounds',
    );
    marked[entityIndex] = 1;
    if (targets !== null) {
      const target = entityOffset + entityIndex;
      targets.entityChunks[target] = chunkIndex;
      targets.entityRows[target] = row;
      const prev = targets.fragmentEntityCounts[fragIndex]!;
      if (prev === 0) {
        targets.fragmentMinChunk[fragIndex] = chunkIndex;
      }
      targets.fragmentEntityCounts[fragIndex] = prev + 1;
      targets.fragmentMaxChunk[fragIndex] = chunkIndex;
    }
  }
  return count;
}

export function validateSceneSnapshot(snapshot: SceneSnapshot): ValidatedSnapshotStructure;
export function validateSceneSnapshot(
  snapshot: SceneSnapshot,
  collectTargets: true,
): ValidatedTargetData;
export function validateSceneSnapshot(
  snapshot: SceneSnapshot,
  collectTargets = false,
): ValidatedSnapshotStructure | ValidatedTargetData {
  check(
    isPlainObject(snapshot) &&
      snapshot.schemaVersion === 1 &&
      Number.isSafeInteger(snapshot.geometryRevision) &&
      snapshot.geometryRevision >= 0,
    'Invalid scene snapshot header',
  );
  const slots = collectTargets ? new Map<string, number>() : null;
  const ids = collectTargets ? null : new Set<string>();
  const containerSlots = slots ?? new Map<string, number>();
  let nextSlot = 0;

  forEachDense(snapshot.containers, 'snapshot containers', (raw, i) => {
    check(isPlainObject(raw), 'Invalid snapshot container');
    const id = readId(raw.id);
    const prevSize = containerSlots.size;
    containerSlots.set(id, i);
    if (containerSlots.size === prevSize) {
      throw new RangeError(`Duplicate snapshot ID: ${id}`);
    }
    check(raw.parentId === null || typeof raw.parentId === 'string', 'Invalid container parent');
    nextSlot++;
  });
  const containerCount = snapshot.containers.length;
  const depthBuf = new Int32Array(containerCount);
  validateDepths(
    containerCount,
    depthBuf,
    (slot) => {
      const parentId = snapshot.containers[slot]!.parentId;
      if (parentId === null) {
        return -1;
      }
      const parentSlot = containerSlots.get(parentId);
      if (parentSlot === undefined) {
        throw new RangeError(`Invalid or cyclic container parent: ${parentId}`);
      }
      return parentSlot;
    },
    (slot) => snapshot.containers[slot]!.id,
    'container parent',
  );

  const fragmentIds = new Set<string>();
  const primaryFragments = new Uint32Array(containerCount);
  primaryFragments.fill(UNSET);
  let matchedPrimary = 0;
  forEachDense(snapshot.fragments, 'snapshot fragments', (raw, i) => {
    check(isPlainObject(raw), 'Invalid snapshot fragment');
    const id = readId(raw.fragmentId);
    const prevFragmentCount = fragmentIds.size;
    fragmentIds.add(id);
    if (fragmentIds.size === prevFragmentCount) {
      throw new RangeError(`Duplicate fragment ID: ${id}`);
    }

    const { u, v, spanU, spanV, role, logicalContainerId, spatialHostId } =
      raw as unknown as SpatialFragment;
    const logicalSlot = containerSlots.get(logicalContainerId);
    const hostSlot = containerSlots.get(spatialHostId);
    if (
      role !== 'primary' ||
      logicalSlot === undefined ||
      hostSlot === undefined ||
      primaryFragments[logicalSlot] !== UNSET
    ) {
      throw new RangeError(`Invalid primary fragment or host: ${id}`);
    }
    if (!(
      Number.isFinite(u) &&
      Number.isFinite(v) &&
      Number.isFinite(spanU) &&
      Number.isFinite(spanV) &&
      spanU > 0 &&
      spanV > 0 &&
      Number.isFinite(u + spanU) &&
      Number.isFinite(v + spanV) &&
      u + spanU > u &&
      v + spanV > v
    )) {
      throw new RangeError(`Invalid ground bounds: ${id}`);
    }
    f64AddUp(u, spanU);
    f64AddUp(v, spanV);
    primaryFragments[logicalSlot] = i;
    matchedPrimary++;
  });
  check(containerCount === matchedPrimary, 'Missing primary fragment');
  fragmentIds.clear();

  validateDepths(
    containerCount,
    depthBuf,
    (slot) => {
      const hostId = snapshot.fragments[primaryFragments[slot]!]!.spatialHostId;
      const hostSlot = containerSlots.get(hostId);
      if (hostSlot === undefined) {
        throw new RangeError(`Invalid or cyclic spatial host: ${hostId}`);
      }
      return hostSlot === slot ? -1 : hostSlot;
    },
    (slot) => snapshot.containers[slot]!.id,
    'spatial host',
  );
  let fragmentDepths: Uint32Array | null = null;
  if (!collectTargets) {
    fragmentDepths = new Uint32Array(snapshot.fragments.length);
    for (let slot = 0; slot < containerCount; slot++) {
      fragmentDepths[primaryFragments[slot]!] = depthBuf[slot]!;
    }
  }

  function validateEntity(raw: unknown): asserts raw is Record<string, unknown> {
    check(isPlainObject(raw), 'Invalid snapshot entity');
    const id = readId(raw.id);
    if (slots !== null) {
      const prevSize = slots.size;
      slots.set(id, nextSlot);
      if (slots.size === prevSize) {
        throw new RangeError(`Duplicate snapshot ID: ${id}`);
      }
      nextSlot++;
    } else {
      if (containerSlots.has(id)) {
        throw new RangeError(`Duplicate snapshot ID: ${id}`);
      }
      const prevSize = ids!.size;
      ids!.add(id);
      if (ids!.size === prevSize) {
        throw new RangeError(`Duplicate snapshot ID: ${id}`);
      }
    }
    const containerSlot =
      typeof raw.containerId === 'string' ? containerSlots.get(raw.containerId) : undefined;
    check(
      containerSlot !== undefined && containerSlot < containerCount,
      'Unknown entity container',
    );
  }
  forEachDense(snapshot.nodes, 'snapshot nodes', validateEntity);
  forEachDense(snapshot.landmarks, 'snapshot landmarks', (raw) => {
    validateEntity(raw);
    readId(raw.kind);
  });
  if (slots === null) {
    containerSlots.clear();
    ids!.clear();
  }

  const totalTargets =
    snapshot.containers.length + snapshot.nodes.length + snapshot.landmarks.length;
  if (collectTargets) {
    check(totalTargets <= 0xffffffff, 'Too many interaction targets');
  }
  const chunks = snapshot.chunks;
  forEachDense(chunks, 'snapshot chunks', (raw) => {
    check(isPlainObject(raw), 'Invalid snapshot chunk');
  });
  const totalEntities = snapshot.nodes.length + snapshot.landmarks.length;
  const targets: TargetBuffers | null = collectTargets
    ? {
        entityChunks: new Uint32Array(totalEntities),
        entityRows: new Uint32Array(totalEntities),
        fragmentEntityCounts: new Uint32Array(snapshot.fragments.length),
        fragmentMinChunk: new Uint32Array(snapshot.fragments.length),
        fragmentMaxChunk: new Uint32Array(snapshot.fragments.length),
      }
    : null;
  const chunkNodeCounts = new Uint32Array(chunks.length);
  const chunkLandmarkCounts = new Uint32Array(chunks.length);

  const seenNodes = new Uint8Array(snapshot.nodes.length);
  const seenLandmarks = new Uint8Array(snapshot.landmarks.length);
  const chunkBounds: MutableBounds = {
    minU: 0,
    minV: 0,
    minZ: 0,
    maxU: 0,
    maxV: 0,
    maxHeightZ: 0,
  };
  let nodeCount = 0;
  let landmarkCount = 0;
  for (let i = 0; i < chunks.length; i++) {
    const { geometryRevision, origin, bounds, nodes, landmarks } = chunks[i]!;
    check(
      geometryRevision === snapshot.geometryRevision && hasValidOrigin(origin),
      'Invalid or detached snapshot chunk origin',
    );
    check(isPlainObject(bounds), 'Invalid snapshot chunk bounds');
    readValidBounds(bounds, chunkBounds, 'Invalid snapshot chunk bounds');
    const chunkNodes = validateColumns(
      nodes,
      snapshot.nodes,
      seenNodes,
      snapshot,
      origin,
      chunkBounds,
      i,
      0,
      targets,
    );
    const chunkLandmarks = validateColumns(
      landmarks,
      snapshot.landmarks,
      seenLandmarks,
      snapshot,
      origin,
      chunkBounds,
      i,
      snapshot.nodes.length,
      targets,
    );
    chunkNodeCounts[i] = chunkNodes;
    chunkLandmarkCounts[i] = chunkLandmarks;
    nodeCount += chunkNodes;
    landmarkCount += chunkLandmarks;
  }
  check(
    nodeCount === snapshot.nodes.length && landmarkCount === snapshot.landmarks.length,
    'Missing or detached snapshot object rows',
  );
  if (targets !== null) {
    return {
      slots: slots!,
      primaryFragments,
      entityChunks: targets.entityChunks,
      entityRows: targets.entityRows,
      chunkNodeCounts,
      chunkLandmarkCounts,
      fragmentEntityCounts: targets.fragmentEntityCounts,
      fragmentMinChunk: targets.fragmentMinChunk,
      fragmentMaxChunk: targets.fragmentMaxChunk,
    };
  }
  return { fragmentDepths: fragmentDepths!, chunkNodeCounts, chunkLandmarkCounts };
}
