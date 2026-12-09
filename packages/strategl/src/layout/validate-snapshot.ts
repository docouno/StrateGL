import {
  assertBuffersAttached,
  check,
  forEachDense,
  isAttachedArrayBuffer,
  isPlainObject,
  isTypedArrayWithLength,
  typedArrayBuffer,
  typedArrayLength,
} from '../guards.js';
import {
  createObjectColumns,
  readGeometryColumns,
  readObjectColumns,
  type GroundColumns,
  type MutableObjectColumns,
  type ObjectColumns,
  type PathSpanColumns,
  type SectionColumns,
} from './columns.js';
import { axisRange, boundary } from './grid.js';
import type { Point, SpatialFragment } from './model.js';
import { pathParameter } from './path.js';
import { f64AddUp, MAX_FLOAT32 } from './round-bounds.js';
import { SNAPSHOT_VERSION, type Bounds, type Chunk, type SceneSnapshot } from './snapshot.js';

export type MutableBounds = { -readonly [K in keyof Bounds]: Bounds[K] };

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
  readonly chunkNodes: readonly (ObjectColumns | null)[];
  readonly chunkLandmarks: readonly (ObjectColumns | null)[];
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

export function readAttributeRevision(value: unknown): number {
  check(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
    'Invalid snapshot attributeRevision',
  );
  return value;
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

function validateColumnRows(
  cols: ObjectColumns,
  count: number,
  entityContainerSlots: readonly number[],
  fragmentLogicalSlots: Int32Array,
  marked: Uint8Array,
  ou: number,
  ov: number,
  allChunkBounds: Float64Array,
  boundsOffset: number,
  chunkIndex: number,
  entityOffset: number,
  targets: TargetBuffers | null,
): void {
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
  const boundMinU = allChunkBounds[boundsOffset]!;
  const boundMinV = allChunkBounds[boundsOffset + 1]!;
  const boundMinZ = allChunkBounds[boundsOffset + 2]!;
  const boundMaxU = allChunkBounds[boundsOffset + 3]!;
  const boundMaxV = allChunkBounds[boundsOffset + 4]!;
  const boundMaxZ = allChunkBounds[boundsOffset + 5]!;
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
        boundMinU <= minU &&
        maxU <= boundMaxU &&
        groupedMaxU <= boundMaxU &&
        boundMinV <= minV &&
        maxV <= boundMaxV &&
        groupedMaxV <= boundMaxV &&
        boundMinZ <= z &&
        localMaxZ <= boundMaxZ,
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
}

interface PathCoverage {
  readonly columns: PathSpanColumns;
  readonly nextCell: Float64Array;
  readonly lastCell: Float64Array;
}

function validatePathSpans(
  columns: PathSpanColumns,
  pathCount: number,
  allowEmpty: boolean,
  origin: Point,
): PathCoverage {
  const { offsets, startU, startV, endU, endV, distance } = columns;
  const total = typedArrayLength(startU);
  check(
    typedArrayLength(offsets) === pathCount + 1 && offsets[0] === 0 && offsets[pathCount] === total,
    'Invalid snapshot path offsets',
  );
  const nextCell = new Float64Array(total);
  const lastCell = new Float64Array(total);
  for (let path = 0; path < pathCount; path++) {
    const first = offsets[path]!;
    const last = offsets[path + 1]!;
    check(
      first <= last && last <= total && (allowEmpty || first < last),
      'Invalid snapshot path offsets',
    );
    let prefix = 0;
    for (let i = first; i < last; i++) {
      const du = endU[i]! - startU[i]!;
      const dv = endV[i]! - startV[i]!;
      check(
        Number.isFinite(du) &&
          Number.isFinite(dv) &&
          (du === 0) !== (dv === 0) &&
          (i === first || (startU[i] === endU[i - 1] && startV[i] === endV[i - 1])) &&
          distance[i] === prefix,
        'Invalid snapshot source span',
      );
      prefix += Math.abs(du) + Math.abs(dv);
      check(Number.isFinite(prefix), 'Invalid snapshot path length');
      const start = du === 0 ? startV[i]! : startU[i]!;
      const end = du === 0 ? endV[i]! : endU[i]!;
      const range = axisRange(
        du === 0 ? origin.v : origin.u,
        Math.min(start, end),
        Math.max(start, end),
      );
      nextCell[i] = range.first;
      lastCell[i] = range.last;
    }
  }
  return { columns, nextCell, lastCell };
}

function validateSections(
  columns: SectionColumns,
  coverage: PathCoverage,
  origin: Point,
  cellU: number,
  cellV: number,
  bounds: Float64Array,
  boundsOffset: number,
): void {
  const { pathIndex, spanIndex, t0, t1 } = columns;
  const { columns: spans, nextCell, lastCell } = coverage;
  const count = typedArrayLength(pathIndex);
  const pathCount = typedArrayLength(spans.offsets) - 1;
  for (let row = 0; row < count; row++) {
    const path = pathIndex[row]!;
    const span = spanIndex[row]!;
    check(
      path < pathCount &&
        spans.offsets[path]! <= span &&
        span < spans.offsets[path + 1]! &&
        0 <= t0[row]! &&
        t0[row]! < t1[row]! &&
        t1[row]! <= 1,
      'Invalid snapshot path section',
    );
    const horizontal = spans.startV[span] === spans.endV[span];
    const start = horizontal ? spans.startU[span]! : spans.startV[span]!;
    const end = horizontal ? spans.endU[span]! : spans.endV[span]!;
    const fixed = horizontal ? spans.startV[span]! : spans.startU[span]!;
    const axisOrigin = horizontal ? origin.u : origin.v;
    const fixedOrigin = horizontal ? origin.v : origin.u;
    const cell = horizontal ? cellU : cellV;
    const fixedCell = horizontal ? cellV : cellU;
    check(
      cell === nextCell[span] &&
        cell <= lastCell[span]! &&
        fixed >= boundary(fixedOrigin, fixedCell) &&
        fixed < boundary(fixedOrigin, fixedCell + 1),
      'Invalid snapshot path section owner',
    );
    const lo = Math.max(Math.min(start, end), boundary(axisOrigin, cell));
    const hi = Math.min(Math.max(start, end), boundary(axisOrigin, cell + 1));
    const axis = horizontal ? 0 : 1;
    check(
      t0[row] === pathParameter(start, end, start < end ? lo : hi) &&
        t1[row] === pathParameter(start, end, start < end ? hi : lo) &&
        bounds[boundsOffset + axis]! <= lo &&
        hi <= bounds[boundsOffset + axis + 3]! &&
        bounds[boundsOffset + 1 - axis]! <= fixed &&
        fixed <= bounds[boundsOffset + 4 - axis]! &&
        bounds[boundsOffset + 2] === 0,
      'Invalid snapshot path section coverage',
    );
    nextCell[span] = cell + 1;
  }
}

function validatePathCoverage({ nextCell, lastCell }: PathCoverage): void {
  for (let i = 0; i < nextCell.length; i++) {
    check(nextCell[i] === lastCell[i]! + 1, 'Missing snapshot path section');
  }
}
function validateGround(columns: GroundColumns, fragmentCount: number): void {
  const { fragmentIndex, minU, minV, maxU, maxV } = columns;
  const count = typedArrayLength(fragmentIndex);
  for (let row = 0; row < count; row++) {
    check(
      fragmentIndex[row]! < fragmentCount &&
        Number.isFinite(minU[row]) &&
        Number.isFinite(minV[row]) &&
        Number.isFinite(maxU[row]) &&
        Number.isFinite(maxV[row]) &&
        minU[row]! < maxU[row]! &&
        minV[row]! < maxV[row]!,
      'Invalid snapshot ground rectangle',
    );
  }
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
    schemaVersion === SNAPSHOT_VERSION &&
      Number.isSafeInteger(geometryRevision) &&
      geometryRevision >= 0,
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
  const allChunkBounds = new Float64Array(chunkCount * 6);
  const chunkOrigins: Float64Array<ArrayBuffer>[] = [];
  const chunkCells = new Float64Array(chunkCount * 2);
  const chunkNodes: (ObjectColumns | null)[] = [];
  const chunkLandmarks: (ObjectColumns | null)[] = [];

  const chunkBounds: MutableBounds = {
    minU: 0,
    minV: 0,
    minZ: 0,
    maxU: 0,
    maxV: 0,
    maxHeightZ: 0,
  };
  const cols = createObjectColumns();
  const checkedBuffers: ArrayBuffer[] = [];
  const { u: gridU, v: gridV } = snapshot.origin;
  const gridOrigin = { u: gridU, v: gridV };
  const corridorIds = snapshot.corridorIds;
  const edges = snapshot.edges;
  check(Array.isArray(corridorIds) && Array.isArray(edges), 'Invalid snapshot path metadata');
  const corridorCount = corridorIds.length;
  const edgeCount = edges.length;
  const corridorSpans = readGeometryColumns(snapshot.corridorSpans, 'pathSpan', checkedBuffers);
  const edgeSpans = readGeometryColumns(snapshot.edgeSpans, 'pathSpan', checkedBuffers);
  const groundTables: GroundColumns[] = [];
  const corridorTables: SectionColumns[] = [];
  const edgeTables: SectionColumns[] = [];
  let nodeCount = 0;
  let landmarkCount = 0;

  // Pass 1: read all user-visible chunk properties, bounds, and column views once.
  for (let i = 0; i < chunkCount; i++) {
    const {
      geometryRevision: chunkRev,
      attributeRevision,
      cellU,
      cellV,
      origin,
      bounds,
      nodes,
      landmarks,
      ground,
      corridors,
      edges: sections,
    } = chunkList[i]! as unknown as Chunk;
    check(
      chunkRev === geometryRevision && hasValidOrigin(origin),
      'Invalid or detached snapshot chunk origin',
    );
    readAttributeRevision(attributeRevision);
    check(
      Number.isSafeInteger(cellU) && Number.isSafeInteger(cellV),
      'Invalid snapshot chunk cell',
    );
    const originBuf = typedArrayBuffer(origin);
    chunkOrigins.push(origin);
    chunkCells[i * 2] = cellU;
    chunkCells[i * 2 + 1] = cellV;
    groundTables.push(readGeometryColumns(ground, 'ground', checkedBuffers));
    corridorTables.push(readGeometryColumns(corridors, 'section', checkedBuffers));
    edgeTables.push(readGeometryColumns(sections, 'section', checkedBuffers));
    check(isPlainObject(bounds), 'Invalid snapshot chunk bounds');
    readValidBounds(bounds, chunkBounds, 'Invalid snapshot chunk bounds');
    const bo = i * 6;
    allChunkBounds[bo] = chunkBounds.minU;
    allChunkBounds[bo + 1] = chunkBounds.minV;
    allChunkBounds[bo + 2] = chunkBounds.minZ;
    allChunkBounds[bo + 3] = chunkBounds.maxU;
    allChunkBounds[bo + 4] = chunkBounds.maxV;
    allChunkBounds[bo + 5] = chunkBounds.maxHeightZ;

    const nodeShared = readObjectColumns(nodes, null, cols);
    check(nodeShared !== false, 'Invalid snapshot object columns');
    const chunkNodeCount = typedArrayLength(cols.entityIndex);
    chunkNodeCounts[i] = chunkNodeCount;
    nodeCount += chunkNodeCount;
    chunkNodes.push(chunkNodeCount > 0 ? { ...cols } : null);
    if (chunkOriginBuffers !== null) {
      chunkOriginBuffers.push(originBuf);
      chunkNodeBuffers!.push(nodeShared);
      if (nodeShared === null) {
        pushTableBuffers(null, cols, checkedBuffers);
      }
    } else {
      checkedBuffers.push(originBuf);
      pushTableBuffers(nodeShared, cols, checkedBuffers);
    }

    const landmarkShared = readObjectColumns(landmarks, null, cols);
    check(landmarkShared !== false, 'Invalid snapshot object columns');
    const chunkLandmarkCount = typedArrayLength(cols.entityIndex);
    chunkLandmarkCounts[i] = chunkLandmarkCount;
    landmarkCount += chunkLandmarkCount;
    chunkLandmarks.push(chunkLandmarkCount > 0 ? { ...cols } : null);
    if (chunkLandmarkBuffers !== null) {
      chunkLandmarkBuffers.push(landmarkShared);
      if (landmarkShared === null) {
        pushTableBuffers(null, cols, checkedBuffers);
      }
    } else {
      pushTableBuffers(landmarkShared, cols, checkedBuffers);
    }
  }
  check(
    nodeCount === totalNodes && landmarkCount === totalLandmarks,
    'Missing or detached snapshot object rows',
  );

  // Barrier: no user getters execute after Pass 1; re-verify attachment and finite origins
  // before validating row values directly from native TypedArray views.
  if (chunkOriginBuffers !== null) {
    assertBuffersAttached(chunkOriginBuffers, 'Invalid or detached snapshot chunk');
    assertBuffersAttached(chunkNodeBuffers!, 'Invalid or detached snapshot chunk');
    assertBuffersAttached(chunkLandmarkBuffers!, 'Invalid or detached snapshot chunk');
  }
  assertBuffersAttached(checkedBuffers, 'Invalid or detached snapshot chunk');
  const corridorCoverage = validatePathSpans(corridorSpans, corridorCount, false, gridOrigin);
  const edgeCoverage = validatePathSpans(edgeSpans, edgeCount, true, gridOrigin);
  for (let i = 0; i < chunkCount; i++) {
    validateGround(groundTables[i]!, containerCount);
    const cellU = chunkCells[i * 2]!;
    const cellV = chunkCells[i * 2 + 1]!;
    const origin = chunkOrigins[i]!;
    check(
      Number.isFinite(origin[0]) && Number.isFinite(origin[1]) && origin[2] === 0,
      'Invalid or detached snapshot chunk origin',
    );
    const corridors = corridorTables[i]!;
    const edges = edgeTables[i]!;
    if (typedArrayLength(corridors.spanIndex) || typedArrayLength(edges.spanIndex)) {
      check(
        origin[0] === boundary(gridOrigin.u, cellU) && origin[1] === boundary(gridOrigin.v, cellV),
        'Invalid snapshot path chunk origin',
      );
      validateSections(
        corridors,
        corridorCoverage,
        gridOrigin,
        cellU,
        cellV,
        allChunkBounds,
        i * 6,
      );
      validateSections(edges, edgeCoverage, gridOrigin, cellU, cellV, allChunkBounds, i * 6);
    }
  }
  validatePathCoverage(corridorCoverage);
  validatePathCoverage(edgeCoverage);

  // Pass 2: validate row indices and bounds purely on captured native TypedArrays.
  const seenNodes = new Uint8Array(totalNodes);
  const seenLandmarks = new Uint8Array(totalLandmarks);
  for (let i = 0; i < chunkCount; i++) {
    const origin = chunkOrigins[i]!;
    const ou = origin[0]!;
    const ov = origin[1]!;
    const bo = i * 6;
    const nodeCols = chunkNodes[i]!;
    if (nodeCols !== null) {
      validateColumnRows(
        nodeCols,
        chunkNodeCounts[i]!,
        nodeContainerSlots,
        fragmentLogicalSlots,
        seenNodes,
        ou,
        ov,
        allChunkBounds,
        bo,
        i,
        0,
        targets,
      );
    }
    const landmarkCols = chunkLandmarks[i]!;
    if (landmarkCols !== null) {
      validateColumnRows(
        landmarkCols,
        chunkLandmarkCounts[i]!,
        landmarkContainerSlots,
        fragmentLogicalSlots,
        seenLandmarks,
        ou,
        ov,
        allChunkBounds,
        bo,
        i,
        totalNodes,
        targets,
      );
    }
  }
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
    chunkBounds: allChunkBounds,
    chunkNodeCounts,
    chunkLandmarkCounts,
    chunkNodes,
    chunkLandmarks,
  };
}
