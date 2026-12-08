import {
  check,
  forEachDense,
  isPlainObject,
  isTypedArray,
  typedArrayByteLength,
  typedArrayLength,
} from '../guards.js';
import { hasObjectColumns, type ObjectColumns } from './columns.js';
import { f64AddUp, MAX_FLOAT32 } from './round-bounds.js';
import type { Bounds, PackedNode, SceneSnapshot } from './snapshot.js';

export interface ValidatedSnapshotStructure {
  readonly fragmentDepths: Uint32Array;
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
    isTypedArray(origin, 'Float64Array') &&
    typedArrayByteLength(origin) === 24 &&
    Number.isFinite(origin[0]) &&
    Number.isFinite(origin[1]) &&
    origin[2] === 0
  );
}

export function isValidBounds(bounds: unknown): bounds is Bounds {
  if (bounds === null || typeof bounds !== 'object') {
    return false;
  }
  const { minU, minV, minZ, maxU, maxV, maxHeightZ } = bounds as Bounds;
  return (
    Number.isFinite(minU) &&
    Number.isFinite(minV) &&
    Number.isFinite(minZ) &&
    Number.isFinite(maxU) &&
    Number.isFinite(maxV) &&
    Number.isFinite(maxHeightZ) &&
    minU <= maxU &&
    minV <= maxV &&
    minZ >= 0 &&
    minZ <= maxHeightZ
  );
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
  const count =
    columns !== null && columns !== undefined && isTypedArray(columns.entityIndex, 'Uint32Array')
      ? typedArrayLength(columns.entityIndex)
      : -1;
  check(count >= 0 && hasObjectColumns(columns, count), 'Invalid snapshot object columns');

  const ou = origin[0]!;
  const ov = origin[1]!;
  for (let row = 0; row < count; row++) {
    const entityIndex = columns.entityIndex[row]!;
    const entity = entities[entityIndex];
    const fragIndex = columns.fragmentIndex[row]!;
    const fragment = snapshot.fragments[fragIndex];
    check(
      entity !== undefined &&
        fragment !== undefined &&
        entity.containerId === fragment.logicalContainerId &&
        marked[entityIndex] === 0,
      'Invalid or duplicate snapshot object row',
    );
    const u = columns.u[row]!;
    const v = columns.v[row]!;
    const z = columns.baseZ[row]!;
    const height = columns.heightEnvelope[row]!;
    const spanU = columns.spanU[row]!;
    const spanV = columns.spanV[row]!;
    const minU = ou + u;
    const minV = ov + v;
    const maxU = minU + spanU;
    const maxV = minV + spanV;
    const maxZ = z + height;
    check(
      Number.isFinite(minU) &&
        Number.isFinite(minV) &&
        Number.isFinite(maxU) &&
        Number.isFinite(maxV) &&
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
        Number.isFinite(groupedMaxU) &&
        Number.isFinite(groupedMaxV) &&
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
  let nextSlot = 0;
  function addId(value: unknown): string {
    const id = readId(value);
    if (slots !== null) {
      const prevSize = slots.size;
      slots.set(id, nextSlot);
      if (slots.size === prevSize) {
        throw new RangeError(`Duplicate snapshot ID: ${id}`);
      }
      nextSlot++;
    } else {
      const prevSize = ids!.size;
      ids!.add(id);
      if (ids!.size === prevSize) {
        throw new RangeError(`Duplicate snapshot ID: ${id}`);
      }
    }
    return id;
  }

  const containerSlots = slots ?? new Map<string, number>();
  forEachDense(snapshot.containers, 'snapshot containers', (raw, i) => {
    check(isPlainObject(raw), 'Invalid snapshot container');
    const id = addId(raw.id);
    check(raw.parentId === null || typeof raw.parentId === 'string', 'Invalid container parent');
    if (slots === null) {
      containerSlots.set(id, i);
    }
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

    const { u, v, spanU, spanV, role, logicalContainerId, spatialHostId } = snapshot.fragments[i]!;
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
    addId(raw.id);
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
  const chunkNodeCounts = collectTargets ? new Uint32Array(chunks.length) : null;
  const chunkLandmarkCounts = collectTargets ? new Uint32Array(chunks.length) : null;

  const seenNodes = new Uint8Array(snapshot.nodes.length);
  const seenLandmarks = new Uint8Array(snapshot.landmarks.length);
  let nodeCount = 0;
  let landmarkCount = 0;
  for (let i = 0; i < chunks.length; i++) {
    const { geometryRevision, origin, bounds, nodes, landmarks } = chunks[i]!;
    check(
      geometryRevision === snapshot.geometryRevision && hasValidOrigin(origin),
      'Invalid or detached snapshot chunk origin',
    );
    check(isPlainObject(bounds) && isValidBounds(bounds), 'Invalid snapshot chunk bounds');
    const chunkNodes = validateColumns(
      nodes,
      snapshot.nodes,
      seenNodes,
      snapshot,
      origin,
      bounds,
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
      bounds,
      i,
      snapshot.nodes.length,
      targets,
    );
    if (chunkNodeCounts !== null && chunkLandmarkCounts !== null) {
      chunkNodeCounts[i] = chunkNodes;
      chunkLandmarkCounts[i] = chunkLandmarks;
    }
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
      chunkNodeCounts: chunkNodeCounts!,
      chunkLandmarkCounts: chunkLandmarkCounts!,
      fragmentEntityCounts: targets.fragmentEntityCounts,
      fragmentMinChunk: targets.fragmentMinChunk,
      fragmentMaxChunk: targets.fragmentMaxChunk,
    };
  }
  return { fragmentDepths: fragmentDepths! };
}
