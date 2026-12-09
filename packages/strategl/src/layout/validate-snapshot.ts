import {
  canCheckDetachedArrayBuffer,
  check,
  forEachDense,
  isAttachedArrayBuffer,
  isDetachedArrayBuffer,
  isPlainObject,
  isTypedArrayWithLength,
  typedArrayBuffer,
  typedArrayLength,
} from '../guards.js';
import {
  createObjectColumns,
  readObjectColumns,
  type MutableObjectColumns,
  type ObjectColumns,
} from './columns.js';
import type { SpatialFragment } from './model.js';
import { f64AddUp, MAX_FLOAT32 } from './round-bounds.js';
import type { Bounds, Chunk, SceneSnapshot } from './snapshot.js';

export type MutableBounds = { -readonly [K in keyof Bounds]: Bounds[K] };

export interface ValidatedObjectColumns {
  readonly u: Float32Array<ArrayBuffer>;
  readonly v: Float32Array<ArrayBuffer>;
  readonly baseZ: Float32Array<ArrayBuffer>;
  readonly heightEnvelope: Float32Array<ArrayBuffer>;
  readonly spanU: Uint32Array<ArrayBuffer>;
  readonly spanV: Uint32Array<ArrayBuffer>;
}

export interface ValidatedSnapshotStructure {
  readonly geometryRevision: number;
  readonly chunkCount: number;
  readonly fragmentCount: number;
  readonly nodeCount: number;
  readonly landmarkCount: number;
  readonly fragmentDepths: Uint32Array;
  readonly fragmentBoxes: Float64Array;
  readonly chunkBounds: Float64Array;
  readonly chunkNodeCounts: Uint32Array;
  readonly chunkLandmarkCounts: Uint32Array;
  readonly chunkNodes: readonly (ValidatedObjectColumns | null)[];
  readonly chunkLandmarks: readonly (ValidatedObjectColumns | null)[];
}

export interface ValidatedTargetData {
  readonly slots: ReadonlyMap<string, number>;
  readonly containerCount: number;
  readonly nodeCount: number;
  readonly primaryFragments: Uint32Array;
  readonly entityChunks: Uint32Array;
  readonly entityRows: Uint32Array;
  readonly chunkNodeCounts: Uint32Array;
  readonly chunkLandmarkCounts: Uint32Array;
  readonly chunkOriginBuffers: readonly ArrayBuffer[];
  readonly chunkNodeBuffers: readonly (ArrayBuffer | null)[];
  readonly chunkLandmarkBuffers: readonly (ArrayBuffer | null)[];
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

interface ColumnValidationOut {
  count: number;
  sharedBuffer: ArrayBuffer | null;
  views: ValidatedObjectColumns | null;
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

function pushTableBuffers(
  sharedBuffer: ArrayBuffer | null,
  cols: MutableObjectColumns,
  out: ArrayBuffer[],
): void {
  if (sharedBuffer !== null) {
    out.push(sharedBuffer);
    return;
  }
  out.push(
    typedArrayBuffer(cols.entityIndex),
    typedArrayBuffer(cols.fragmentIndex),
    typedArrayBuffer(cols.u),
    typedArrayBuffer(cols.v),
    typedArrayBuffer(cols.baseZ),
    typedArrayBuffer(cols.heightEnvelope),
    typedArrayBuffer(cols.spanU),
    typedArrayBuffer(cols.spanV),
  );
}

function assertBuffersAttached(buffers: readonly (ArrayBuffer | null)[]): void {
  for (let i = 0; i < buffers.length; i++) {
    const buf = buffers[i]!;
    if (buf !== null) {
      check(
        canCheckDetachedArrayBuffer ? !isDetachedArrayBuffer(buf) : isAttachedArrayBuffer(buf),
        'Invalid or detached snapshot chunk',
      );
    }
  }
}

function validateColumns(
  columns: ObjectColumns,
  entityContainerSlots: readonly number[],
  fragmentLogicalSlots: Int32Array,
  marked: Uint8Array,
  ou: number,
  ov: number,
  bounds: Bounds,
  chunkIndex: number,
  entityOffset: number,
  targets: TargetBuffers | null,
  cols: MutableObjectColumns,
  out: ColumnValidationOut,
): void {
  const sharedBuffer = readObjectColumns(columns, null, cols);
  check(sharedBuffer !== false, 'Invalid snapshot object columns');
  const {
    entityIndex: entityIds,
    fragmentIndex: fragmentIds,
    u: uCol,
    v: vCol,
    baseZ: baseZCol,
    heightEnvelope: heightCol,
    spanU: spanUCol,
    spanV: spanVCol,
  } = cols;
  const count = typedArrayLength(entityIds);
  const entityCount = entityContainerSlots.length;
  const fragmentCount = fragmentLogicalSlots.length;
  for (let row = 0; row < count; row++) {
    const entityIndex = entityIds[row]!;
    const fragIndex = fragmentIds[row]!;
    check(
      entityIndex < entityCount &&
        fragIndex < fragmentCount &&
        entityContainerSlots[entityIndex] === fragmentLogicalSlots[fragIndex] &&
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
  out.count = count;
  out.sharedBuffer = sharedBuffer;
  out.views =
    targets === null && count > 0
      ? {
          u: uCol,
          v: vCol,
          baseZ: baseZCol,
          heightEnvelope: heightCol,
          spanU: spanUCol,
          spanV: spanVCol,
        }
      : null;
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
  check(isPlainObject(snapshot), 'Invalid scene snapshot header');
  const schemaVersion = snapshot.schemaVersion;
  const geometryRevision = snapshot.geometryRevision;
  check(
    schemaVersion === 1 && Number.isSafeInteger(geometryRevision) && geometryRevision >= 0,
    'Invalid scene snapshot header',
  );
  const slots = collectTargets ? new Map<string, number>() : null;
  const ids = collectTargets ? null : new Set<string>();
  const containerSlots = slots ?? new Map<string, number>();
  const containerIds: string[] = [];
  const parentIds: (string | null)[] = [];

  forEachDense(snapshot.containers, 'snapshot containers', (raw, i) => {
    check(isPlainObject(raw), 'Invalid snapshot container');
    const id = readId(raw.id);
    const prevSize = containerSlots.size;
    containerSlots.set(id, i);
    if (containerSlots.size === prevSize) {
      throw new RangeError(`Duplicate snapshot ID: ${id}`);
    }
    const parentId = raw.parentId;
    check(parentId === null || typeof parentId === 'string', 'Invalid container parent');
    containerIds.push(id);
    parentIds.push(parentId);
  });
  const containerCount = containerIds.length;
  const depthBuf = new Int32Array(containerCount);
  validateDepths(
    containerCount,
    depthBuf,
    (slot) => {
      const parentId = parentIds[slot]!;
      if (parentId === null) {
        return -1;
      }
      const parentSlot = containerSlots.get(parentId);
      if (parentSlot === undefined) {
        throw new RangeError(`Invalid or cyclic container parent: ${parentId}`);
      }
      return parentSlot;
    },
    (slot) => containerIds[slot]!,
    'container parent',
  );
  parentIds.length = 0;

  const fragmentIds = new Set<string>();
  const primaryFragments = new Uint32Array(containerCount);
  primaryFragments.fill(UNSET);
  const fragmentLogicalSlots = new Int32Array(containerCount);
  const hostSlotsByContainer = new Int32Array(containerCount);
  const fragmentBoxes = collectTargets ? null : new Float64Array(containerCount * 4);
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
    const maxU = f64AddUp(u, spanU);
    const maxV = f64AddUp(v, spanV);
    primaryFragments[logicalSlot] = i;
    fragmentLogicalSlots[i] = logicalSlot;
    hostSlotsByContainer[logicalSlot] = hostSlot;
    if (fragmentBoxes !== null) {
      const o = i * 4;
      fragmentBoxes[o] = u;
      fragmentBoxes[o + 1] = v;
      fragmentBoxes[o + 2] = maxU;
      fragmentBoxes[o + 3] = maxV;
    }
    matchedPrimary++;
  });
  check(containerCount === matchedPrimary, 'Missing primary fragment');
  fragmentIds.clear();

  validateDepths(
    containerCount,
    depthBuf,
    (slot) => {
      const hostSlot = hostSlotsByContainer[slot]!;
      return hostSlot === slot ? -1 : hostSlot;
    },
    (slot) => containerIds[slot]!,
    'spatial host',
  );
  containerIds.length = 0;

  let fragmentDepths: Uint32Array | null = null;
  if (!collectTargets) {
    fragmentDepths = new Uint32Array(containerCount);
    for (let slot = 0; slot < containerCount; slot++) {
      fragmentDepths[primaryFragments[slot]!] = depthBuf[slot]!;
    }
  }

  function validateEntity(raw: unknown, outSlots: number[]): Record<string, unknown> {
    check(isPlainObject(raw), 'Invalid snapshot entity');
    const id = readId(raw.id);
    if (slots !== null) {
      const prevSize = slots.size;
      slots.set(id, prevSize);
      if (slots.size === prevSize) {
        throw new RangeError(`Duplicate snapshot ID: ${id}`);
      }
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
    const containerId = raw.containerId;
    const containerSlot =
      typeof containerId === 'string' ? containerSlots.get(containerId) : undefined;
    check(
      containerSlot !== undefined && containerSlot < containerCount,
      'Unknown entity container',
    );
    outSlots.push(containerSlot);
    return raw;
  }
  const nodeContainerSlots: number[] = [];
  forEachDense(snapshot.nodes, 'snapshot nodes', (raw) => {
    validateEntity(raw, nodeContainerSlots);
  });
  const landmarkContainerSlots: number[] = [];
  forEachDense(snapshot.landmarks, 'snapshot landmarks', (raw) => {
    const entity = validateEntity(raw, landmarkContainerSlots);
    readId(entity.kind);
  });
  if (slots === null) {
    containerSlots.clear();
    ids!.clear();
  }

  const totalNodes = nodeContainerSlots.length;
  const totalLandmarks = landmarkContainerSlots.length;
  const totalEntities = totalNodes + totalLandmarks;
  const totalTargets = containerCount + totalEntities;
  if (collectTargets) {
    check(totalTargets <= 0xffffffff, 'Too many interaction targets');
  }
  const chunkList: Record<string, unknown>[] = [];
  forEachDense(snapshot.chunks, 'snapshot chunks', (raw) => {
    check(isPlainObject(raw), 'Invalid snapshot chunk');
    chunkList.push(raw);
  });
  const chunkCount = chunkList.length;
  const targets: TargetBuffers | null = collectTargets
    ? {
        entityChunks: new Uint32Array(totalEntities),
        entityRows: new Uint32Array(totalEntities),
        fragmentEntityCounts: new Uint32Array(containerCount),
        fragmentMinChunk: new Uint32Array(containerCount),
        fragmentMaxChunk: new Uint32Array(containerCount),
      }
    : null;
  const chunkNodeCounts = new Uint32Array(chunkCount);
  const chunkLandmarkCounts = new Uint32Array(chunkCount);
  const chunkOriginBuffers: ArrayBuffer[] | null = collectTargets ? [] : null;
  const chunkNodeBuffers: (ArrayBuffer | null)[] | null = collectTargets ? [] : null;
  const chunkLandmarkBuffers: (ArrayBuffer | null)[] | null = collectTargets ? [] : null;
  const allChunkBounds = collectTargets ? null : new Float64Array(chunkCount * 6);
  const chunkNodes: (ValidatedObjectColumns | null)[] | null = collectTargets ? null : [];
  const chunkLandmarks: (ValidatedObjectColumns | null)[] | null = collectTargets ? null : [];

  const seenNodes = new Uint8Array(totalNodes);
  const seenLandmarks = new Uint8Array(totalLandmarks);
  const chunkBounds: MutableBounds = {
    minU: 0,
    minV: 0,
    minZ: 0,
    maxU: 0,
    maxV: 0,
    maxHeightZ: 0,
  };
  const cols = createObjectColumns();
  const colOut: ColumnValidationOut = { count: 0, sharedBuffer: null, views: null };
  const checkedBuffers: ArrayBuffer[] = [];
  let nodeCount = 0;
  let landmarkCount = 0;
  for (let i = 0; i < chunkCount; i++) {
    const {
      geometryRevision: chunkRev,
      origin,
      bounds,
      nodes,
      landmarks,
    } = chunkList[i]! as unknown as Chunk;
    check(
      chunkRev === geometryRevision && hasValidOrigin(origin),
      'Invalid or detached snapshot chunk origin',
    );
    const originBuf = typedArrayBuffer(origin);
    const ou = origin[0]!;
    const ov = origin[1]!;
    check(isPlainObject(bounds), 'Invalid snapshot chunk bounds');
    readValidBounds(bounds, chunkBounds, 'Invalid snapshot chunk bounds');
    if (allChunkBounds !== null) {
      const o = i * 6;
      allChunkBounds[o] = chunkBounds.minU;
      allChunkBounds[o + 1] = chunkBounds.minV;
      allChunkBounds[o + 2] = chunkBounds.minZ;
      allChunkBounds[o + 3] = chunkBounds.maxU;
      allChunkBounds[o + 4] = chunkBounds.maxV;
      allChunkBounds[o + 5] = chunkBounds.maxHeightZ;
    }
    validateColumns(
      nodes,
      nodeContainerSlots,
      fragmentLogicalSlots,
      seenNodes,
      ou,
      ov,
      chunkBounds,
      i,
      0,
      targets,
      cols,
      colOut,
    );
    chunkNodeCounts[i] = colOut.count;
    nodeCount += colOut.count;
    if (chunkOriginBuffers !== null) {
      chunkOriginBuffers.push(originBuf);
      chunkNodeBuffers!.push(colOut.sharedBuffer);
      if (colOut.sharedBuffer === null) {
        pushTableBuffers(null, cols, checkedBuffers);
      }
    } else {
      chunkNodes!.push(colOut.views);
      checkedBuffers.push(originBuf);
      pushTableBuffers(colOut.sharedBuffer, cols, checkedBuffers);
    }
    validateColumns(
      landmarks,
      landmarkContainerSlots,
      fragmentLogicalSlots,
      seenLandmarks,
      ou,
      ov,
      chunkBounds,
      i,
      totalNodes,
      targets,
      cols,
      colOut,
    );
    chunkLandmarkCounts[i] = colOut.count;
    landmarkCount += colOut.count;
    if (chunkLandmarkBuffers !== null) {
      chunkLandmarkBuffers.push(colOut.sharedBuffer);
      if (colOut.sharedBuffer === null) {
        pushTableBuffers(null, cols, checkedBuffers);
      }
    } else {
      chunkLandmarks!.push(colOut.views);
      pushTableBuffers(colOut.sharedBuffer, cols, checkedBuffers);
    }
  }
  check(
    nodeCount === totalNodes && landmarkCount === totalLandmarks,
    'Missing or detached snapshot object rows',
  );
  // Re-verify all validated buffers after every user-visible getter on chunks and tables has run.
  if (chunkOriginBuffers !== null) {
    assertBuffersAttached(chunkOriginBuffers);
    assertBuffersAttached(chunkNodeBuffers!);
    assertBuffersAttached(chunkLandmarkBuffers!);
  }
  assertBuffersAttached(checkedBuffers);
  if (targets !== null) {
    return {
      slots: slots!,
      containerCount,
      nodeCount: totalNodes,
      primaryFragments,
      entityChunks: targets.entityChunks,
      entityRows: targets.entityRows,
      chunkNodeCounts,
      chunkLandmarkCounts,
      chunkOriginBuffers: chunkOriginBuffers!,
      chunkNodeBuffers: chunkNodeBuffers!,
      chunkLandmarkBuffers: chunkLandmarkBuffers!,
      fragmentEntityCounts: targets.fragmentEntityCounts,
      fragmentMinChunk: targets.fragmentMinChunk,
      fragmentMaxChunk: targets.fragmentMaxChunk,
    };
  }
  return {
    geometryRevision,
    chunkCount,
    fragmentCount: containerCount,
    nodeCount: totalNodes,
    landmarkCount: totalLandmarks,
    fragmentDepths: fragmentDepths!,
    fragmentBoxes: fragmentBoxes!,
    chunkBounds: allChunkBounds!,
    chunkNodeCounts,
    chunkLandmarkCounts,
    chunkNodes: chunkNodes!,
    chunkLandmarks: chunkLandmarks!,
  };
}
