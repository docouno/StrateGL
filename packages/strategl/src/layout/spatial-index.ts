import { arrayBufferByteLength, check, isPlainObject, isResizableArrayBuffer } from '../guards.js';
import type { ObjectColumns } from './columns.js';
import {
  INDEX_BATCH,
  packTreeSteps,
  RADIX_SORT_THRESHOLD,
  SPATIAL_NODE_SIZE,
  treeLevelCount,
  treeNodeCount,
  validatePackedTree,
} from './packed-tree.js';
import { f64AddUp, froundUp } from './round-bounds.js';
import type { SceneSnapshot } from './snapshot.js';
import { drain } from './steps.js';
import {
  validateSnapshotSteps,
  type ValidatedSnapshotStructure,
  type ValidatedTargetData,
} from './validate-snapshot.js';

export { SPATIAL_NODE_SIZE } from './packed-tree.js';

export interface SpatialIndex {
  readonly schemaVersion: 1;
  readonly geometryRevision: number;
  readonly chunkCount: number;
  readonly fragmentCount: number;
  readonly entityCount: number;
  /** Read-only, 8-byte-aligned payload. Transfer the buffer as a unit. */
  readonly buffer: ArrayBuffer;
}

interface IndexCounts {
  readonly geometryRevision: number;
  readonly chunkCount: number;
  readonly fragmentCount: number;
  readonly entityCount: number;
}

interface SectionCounts extends IndexCounts {
  readonly chunkNodes: number;
  readonly chunkLevels: number;
  readonly entityNodes: number;
  readonly entityLevels: number;
  readonly fragmentNodes: number;
  readonly fragmentLevels: number;
}

interface IndexViews {
  readonly chunkTreeBoxes: Float64Array;
  readonly fragmentTreeBoxes: Float64Array;
  readonly entityTreeBoxes: Float32Array;
  readonly chunkNodeCounts: Uint32Array;
  readonly chunkLandmarkCounts: Uint32Array;
  readonly chunkTreeIndices: Uint32Array;
  readonly chunkTreeLevels: Uint32Array;
  readonly chunkEntityNodeOffsets: Uint32Array;
  readonly chunkEntityLevelOffsets: Uint32Array;
  readonly entityTreeIndices: Uint32Array;
  readonly entityTreeLevels: Uint32Array;
  readonly fragmentTreeIndices: Uint32Array;
  readonly fragmentTreeLevels: Uint32Array;
  readonly fragmentDepths: Uint32Array;
}

export interface DecodedSpatialIndex extends SectionCounts, IndexViews {
  readonly byteLength: number;
  readonly nodeCount: number;
  chunkTreeValidated: boolean;
  fragmentTreeValidated: boolean;
  /** Null when all chunk entity trees are already trusted (same-thread build). */
  validatedEntityChunks: Uint8Array | null;
}

const MAGIC = 0x53474931; // SGI1
const VERSION = 1;
const HEADER_BYTES = 64;
const U32_RANGE = 2 ** 32;
const decoded = new WeakMap<ArrayBuffer, DecodedSpatialIndex>();

interface SectionSpec<K extends keyof IndexViews> {
  readonly key: K;
  readonly bytesPerElement: number;
  readonly count: (c: SectionCounts) => number;
  readonly create: (buffer: ArrayBuffer, offset: number, length: number) => IndexViews[K];
}

function section<K extends keyof IndexViews>(
  key: K,
  View: {
    readonly BYTES_PER_ELEMENT: number;
    new (buffer: ArrayBuffer, offset: number, length: number): IndexViews[K];
  },
  count: (c: SectionCounts) => number,
): SectionSpec<K> {
  return {
    key,
    bytesPerElement: View.BYTES_PER_ELEMENT,
    count,
    create: (buffer, offset, length) => new View(buffer, offset, length),
  };
}

// Single source of truth for both total payload sizing and view slicing.
const SECTIONS: readonly SectionSpec<keyof IndexViews>[] = /* @__PURE__ */ (() => [
  section('chunkTreeBoxes', Float64Array, (c) => c.chunkNodes * 6),
  section('fragmentTreeBoxes', Float64Array, (c) => c.fragmentNodes * 4),
  section('entityTreeBoxes', Float32Array, (c) => c.entityNodes * 6),
  section('chunkNodeCounts', Uint32Array, (c) => c.chunkCount),
  section('chunkLandmarkCounts', Uint32Array, (c) => c.chunkCount),
  section('chunkTreeIndices', Uint32Array, (c) => c.chunkNodes),
  section('chunkTreeLevels', Uint32Array, (c) => c.chunkLevels),
  section('chunkEntityNodeOffsets', Uint32Array, (c) => c.chunkCount + 1),
  section('chunkEntityLevelOffsets', Uint32Array, (c) => c.chunkCount + 1),
  section('entityTreeIndices', Uint32Array, (c) => c.entityNodes),
  section('entityTreeLevels', Uint32Array, (c) => c.entityLevels),
  section('fragmentTreeIndices', Uint32Array, (c) => c.fragmentNodes),
  section('fragmentTreeLevels', Uint32Array, (c) => c.fragmentLevels),
  section('fragmentDepths', Uint32Array, (c) => c.fragmentCount),
])();

function payloadBytes(c: SectionCounts): number {
  let size = HEADER_BYTES;
  for (const spec of SECTIONS) {
    size += spec.bytesPerElement * spec.count(c);
  }
  return Math.ceil(size / 8) * 8;
}

function readViews(buffer: ArrayBuffer, c: SectionCounts): IndexViews {
  let offset = HEADER_BYTES;
  const views: Record<string, ArrayBufferView> = {};
  for (const spec of SECTIONS) {
    const length = spec.count(c);
    const array = spec.create(buffer, offset, length);
    views[spec.key] = array;
    offset += array.byteLength;
  }
  return views as unknown as IndexViews;
}

function checkMetadata(
  schemaVersion: unknown,
  geometryRevision: unknown,
  chunkCount: unknown,
  fragmentCount: unknown,
  entityCount: unknown,
  counts: IndexCounts,
): void {
  check(
    schemaVersion === VERSION &&
      geometryRevision === counts.geometryRevision &&
      chunkCount === counts.chunkCount &&
      fragmentCount === counts.fragmentCount &&
      entityCount === counts.entityCount,
    'Invalid spatial index metadata',
  );
}

function readHeader(buffer: ArrayBuffer): SectionCounts {
  const header = new Uint32Array(buffer, 0, HEADER_BYTES / 4);
  check(
    header[0] === MAGIC &&
      header[1] === VERSION &&
      header[2] === SPATIAL_NODE_SIZE &&
      header[13]! < 2 ** 21 &&
      header[14] === 0 &&
      header[15] === 0,
    'Invalid spatial index header',
  );
  const chunkCount = header[3]!;
  const fragmentCount = header[4]!;
  const chunkNodes = header[6]!;
  const chunkLevels = header[7]!;
  const fragmentNodes = header[10]!;
  const fragmentLevels = header[11]!;
  check(
    chunkNodes === treeNodeCount(chunkCount) &&
      chunkLevels === treeLevelCount(chunkCount) &&
      fragmentNodes === treeNodeCount(fragmentCount) &&
      fragmentLevels === treeLevelCount(fragmentCount),
    'Invalid spatial index header',
  );
  return {
    chunkCount,
    fragmentCount,
    entityCount: header[5]!,
    chunkNodes,
    chunkLevels,
    entityNodes: header[8]!,
    entityLevels: header[9]!,
    fragmentNodes,
    fragmentLevels,
    geometryRevision: header[13]! * U32_RANGE + header[12]!,
  };
}

/** Validates chunk offsets and entity totals in O(C); tree sections validate lazily before first read. */
function validateChunkOffsets(c: SectionCounts, views: IndexViews): number {
  const nodes = views.chunkEntityNodeOffsets;
  const levels = views.chunkEntityLevelOffsets;
  check(
    nodes[0] === 0 &&
      levels[0] === 0 &&
      nodes[c.chunkCount] === c.entityNodes &&
      levels[c.chunkCount] === c.entityLevels,
    'Invalid spatial index chunk offsets',
  );
  let nodeCount = 0;
  let landmarkCount = 0;
  for (let ci = 0; ci < c.chunkCount; ci++) {
    const chunkNodes = views.chunkNodeCounts[ci]!;
    const chunkLandmarks = views.chunkLandmarkCounts[ci]!;
    const leafCount = chunkNodes + chunkLandmarks;
    const nextNode = nodes[ci]! + treeNodeCount(leafCount);
    const nextLevel = levels[ci]! + treeLevelCount(leafCount);
    check(
      nodes[ci + 1] === nextNode &&
        nextNode <= c.entityNodes &&
        levels[ci + 1] === nextLevel &&
        nextLevel <= c.entityLevels,
      'Invalid spatial index entity tree offsets',
    );
    nodeCount += chunkNodes;
    landmarkCount += chunkLandmarks;
  }
  check(nodeCount + landmarkCount === c.entityCount, 'Invalid spatial index entity counts');
  return nodeCount;
}

export function assertIndexAttached(tree: DecodedSpatialIndex): void {
  check(tree.chunkEntityNodeOffsets.length === tree.chunkCount + 1, 'Detached spatial index');
}

export function ensureChunkTreeValid(tree: DecodedSpatialIndex): void {
  if (!tree.chunkTreeValidated) {
    drain(validateChunkTree(tree));
  }
}

function* validateChunkTree(tree: DecodedSpatialIndex): Generator<void, void> {
  yield* validatePackedTree(
    {
      dimensions: 3,
      boxes: tree.chunkTreeBoxes,
      indices: tree.chunkTreeIndices,
      levels: tree.chunkTreeLevels,
    },
    tree.chunkCount,
    0,
    tree.chunkNodes,
    0,
    tree.chunkLevels,
  );
  tree.chunkTreeValidated = true;
}

export function ensureFragmentTreeValid(tree: DecodedSpatialIndex): void {
  if (!tree.fragmentTreeValidated) {
    drain(validateFragmentTree(tree));
  }
}

function* validateFragmentTree(tree: DecodedSpatialIndex): Generator<void, void> {
  for (let i = 0; i < tree.fragmentDepths.length; i++) {
    if (i && !(i % INDEX_BATCH)) {
      yield;
    }
    check(tree.fragmentDepths[i]! < tree.fragmentCount, 'Invalid spatial index fragment depth');
  }
  yield* validatePackedTree(
    {
      dimensions: 2,
      boxes: tree.fragmentTreeBoxes,
      indices: tree.fragmentTreeIndices,
      levels: tree.fragmentTreeLevels,
    },
    tree.fragmentCount,
    0,
    tree.fragmentNodes,
    0,
    tree.fragmentLevels,
  );
  tree.fragmentTreeValidated = true;
}

export function ensureEntityChunkValid(tree: DecodedSpatialIndex, ci: number): void {
  const validated = tree.validatedEntityChunks;
  if (validated !== null && !validated[ci]) {
    drain(validateEntityChunk(tree, ci, validated));
  }
}

function* validateEntityChunk(
  tree: DecodedSpatialIndex,
  ci: number,
  validated: Uint8Array | null,
): Generator<void, void> {
  const leafCount = tree.chunkNodeCounts[ci]! + tree.chunkLandmarkCounts[ci]!;
  const nodeStart = tree.chunkEntityNodeOffsets[ci]!;
  const levelStart = tree.chunkEntityLevelOffsets[ci]!;
  yield* validatePackedTree(
    {
      dimensions: 3,
      boxes: tree.entityTreeBoxes,
      indices: tree.entityTreeIndices,
      levels: tree.entityTreeLevels,
    },
    leafCount,
    nodeStart,
    tree.chunkEntityNodeOffsets[ci + 1]! - nodeStart,
    levelStart,
    tree.chunkEntityLevelOffsets[ci + 1]! - levelStart,
  );
  if (validated !== null) {
    validated[ci] = 1;
  }
}

export function decodeSpatialIndex(index: SpatialIndex, fresh = false): DecodedSpatialIndex {
  check(isPlainObject(index), 'Expected a spatial index');
  const { schemaVersion, geometryRevision, chunkCount, fragmentCount, entityCount, buffer } = index;
  const byteLength = arrayBufferByteLength(buffer, 'Invalid or detached spatial index buffer');
  const cached = fresh ? undefined : decoded.get(buffer);
  if (cached !== undefined) {
    check(byteLength === cached.byteLength, 'Detached spatial index');
    checkMetadata(schemaVersion, geometryRevision, chunkCount, fragmentCount, entityCount, cached);
    return cached;
  }

  check(
    !isResizableArrayBuffer(buffer) && byteLength >= HEADER_BYTES && byteLength % 8 === 0,
    'Invalid or detached spatial index buffer',
  );
  const counts = readHeader(buffer);
  checkMetadata(schemaVersion, geometryRevision, chunkCount, fragmentCount, entityCount, counts);
  check(payloadBytes(counts) === byteLength, 'Invalid spatial index byte length');

  const views = readViews(buffer, counts);
  const nodeCount = validateChunkOffsets(counts, views);
  const result: DecodedSpatialIndex = {
    ...counts,
    ...views,
    nodeCount,
    byteLength,
    chunkTreeValidated: false,
    fragmentTreeValidated: false,
    validatedEntityChunks: new Uint8Array(counts.chunkCount),
  };
  decoded.set(buffer, result);
  return result;
}

function* writeObjectLeaves(
  columns: ObjectColumns,
  count: number,
  start: number,
  leaves: Float32Array,
): Generator<void, void> {
  const {
    u: us,
    v: vs,
    baseZ: zs,
    spanU: spanUs,
    spanV: spanVs,
    heightEnvelope: heights,
  } = columns;
  for (let i = 0; i < count; i++) {
    if (i && !(i % INDEX_BATCH)) {
      yield;
    }
    const offset = (start + i) * 6;
    const u = us[i]!;
    const v = vs[i]!;
    const z = zs[i]!;
    leaves[offset] = u;
    leaves[offset + 1] = v;
    leaves[offset + 2] = z;
    leaves[offset + 3] = froundUp(f64AddUp(u, spanUs[i]!));
    leaves[offset + 4] = froundUp(f64AddUp(v, spanVs[i]!));
    leaves[offset + 5] = froundUp(f64AddUp(z, heights[i]!));
  }
}

export function buildSpatialIndex(snapshot: SceneSnapshot): SpatialIndex {
  return drain(buildSpatialIndexSteps(snapshot));
}

export function* buildSpatialIndexSteps(snapshot: SceneSnapshot): Generator<void, SpatialIndex> {
  return (yield* indexSnapshot(snapshot, false)).index;
}

export function* indexSnapshot(
  snapshot: SceneSnapshot,
  collectTargets = false,
): Generator<void, { index: SpatialIndex; targets: ValidatedTargetData | null }> {
  const { structure, targets } = yield* validateSnapshotSteps(snapshot, collectTargets);
  const index = yield* buildSpatialIndexFromStructure(structure);
  return { index, targets };
}

/** Build SpatialIndex directly from a freshly packed progressive snapshot without re-validating it. */
export function* buildSpatialIndexFromPacked(
  snapshot: SceneSnapshot,
  nodeCount: number,
  landmarkCount: number,
): Generator<void, SpatialIndex> {
  const { geometryRevision, chunks, fragments } = snapshot;
  const chunkCount = chunks.length;
  const fragmentCount = fragments.length;
  const fragmentDepths = new Uint32Array(fragmentCount);
  const fragmentBoxes = new Float64Array(fragmentCount * 4);
  const byId = new Map<string, number>();
  for (let fi = 0; fi < fragmentCount; fi++) {
    if (fi && !(fi % INDEX_BATCH)) {
      yield;
    }
    const f = fragments[fi]!;
    byId.set(f.logicalContainerId, fi);
    fragmentDepths[fi] =
      f.spatialHostId === f.logicalContainerId
        ? 0
        : fragmentDepths[byId.get(f.spatialHostId)!]! + 1;
    const o = fi * 4;
    fragmentBoxes[o] = f.u;
    fragmentBoxes[o + 1] = f.v;
    fragmentBoxes[o + 2] = f.u + f.spanU;
    fragmentBoxes[o + 3] = f.v + f.spanV;
  }
  const chunkBounds = new Float64Array(chunkCount * 6);
  const chunkNodeCounts = new Uint32Array(chunkCount);
  const chunkLandmarkCounts = new Uint32Array(chunkCount);
  const chunkNodes = new Array<ObjectColumns | null>(chunkCount);
  const chunkLandmarks = new Array<ObjectColumns | null>(chunkCount);
  for (let ci = 0; ci < chunkCount; ci++) {
    if (ci && !(ci % INDEX_BATCH)) {
      yield;
    }
    const chunk = chunks[ci]!;
    const b = chunk.bounds;
    const o = ci * 6;
    chunkBounds[o] = b.minU;
    chunkBounds[o + 1] = b.minV;
    chunkBounds[o + 2] = b.minZ;
    chunkBounds[o + 3] = b.maxU;
    chunkBounds[o + 4] = b.maxV;
    chunkBounds[o + 5] = b.maxHeightZ;
    const nc = chunk.nodes.entityIndex.length;
    const lc = chunk.landmarks.entityIndex.length;
    chunkNodeCounts[ci] = nc;
    chunkLandmarkCounts[ci] = lc;
    chunkNodes[ci] = nc > 0 ? chunk.nodes : null;
    chunkLandmarks[ci] = lc > 0 ? chunk.landmarks : null;
  }
  return yield* buildSpatialIndexFromStructure({
    geometryRevision,
    chunkCount,
    fragmentCount,
    nodeCount,
    landmarkCount,
    fragmentDepths,
    fragmentBoxes,
    chunkBounds,
    chunkNodeCounts,
    chunkLandmarkCounts,
    chunkNodes,
    chunkLandmarks,
  });
}

function* buildSpatialIndexFromStructure(
  structure: ValidatedSnapshotStructure,
): Generator<void, SpatialIndex> {
  const {
    geometryRevision,
    chunkCount,
    fragmentCount,
    nodeCount: totalNodeCount,
    landmarkCount: totalLandmarkCount,
    fragmentDepths,
    fragmentBoxes,
    chunkBounds,
    chunkNodeCounts,
    chunkLandmarkCounts,
    chunkNodes: validatedChunkNodes,
    chunkLandmarks: validatedChunkLandmarks,
  } = structure;
  const entityCount = totalNodeCount + totalLandmarkCount;
  const chunkNodes = treeNodeCount(chunkCount);
  const chunkLevels = treeLevelCount(chunkCount);
  const fragmentNodes = treeNodeCount(fragmentCount);
  const fragmentLevels = treeLevelCount(fragmentCount);
  let maxChunkEntities = 0;
  let entityNodes = 0;
  let entityLevels = 0;
  for (let ci = 0; ci < chunkCount; ci++) {
    if (ci && !(ci % INDEX_BATCH)) {
      yield;
    }
    const leaves = chunkNodeCounts[ci]! + chunkLandmarkCounts[ci]!;
    entityNodes += treeNodeCount(leaves);
    entityLevels += treeLevelCount(leaves);
    maxChunkEntities = Math.max(maxChunkEntities, leaves);
  }
  const largestTree = Math.max(chunkCount, fragmentCount, maxChunkEntities);
  const counts: SectionCounts = {
    geometryRevision,
    chunkCount,
    fragmentCount,
    entityCount,
    chunkNodes,
    chunkLevels,
    entityNodes,
    entityLevels,
    fragmentNodes,
    fragmentLevels,
  };
  check(
    Math.max(chunkNodes, fragmentNodes, entityNodes, entityLevels) < U32_RANGE,
    'Spatial index exceeds Uint32 capacity',
  );
  const buffer = new ArrayBuffer(payloadBytes(counts));
  new Uint32Array(buffer, 0, HEADER_BYTES / 4).set([
    MAGIC,
    VERSION,
    SPATIAL_NODE_SIZE,
    chunkCount,
    fragmentCount,
    entityCount,
    counts.chunkNodes,
    counts.chunkLevels,
    entityNodes,
    entityLevels,
    counts.fragmentNodes,
    counts.fragmentLevels,
    counts.geometryRevision >>> 0,
    Math.floor(counts.geometryRevision / U32_RANGE),
  ]);

  const views = readViews(buffer, counts);
  const keys = new Uint32Array(largestTree);
  const sortScratch = new Uint32Array(largestTree >= RADIX_SORT_THRESHOLD ? largestTree : 0);
  const radixCounts = new Uint32Array(largestTree >= RADIX_SORT_THRESHOLD ? 256 : 0);

  yield* packTreeSteps(
    {
      dimensions: 3,
      boxes: views.chunkTreeBoxes,
      indices: views.chunkTreeIndices,
      levels: views.chunkTreeLevels,
    },
    0,
    0,
    chunkCount,
    chunkBounds,
    keys,
    sortScratch,
    radixCounts,
  );

  yield* packTreeSteps(
    {
      dimensions: 2,
      boxes: views.fragmentTreeBoxes,
      indices: views.fragmentTreeIndices,
      levels: views.fragmentTreeLevels,
    },
    0,
    0,
    fragmentCount,
    fragmentBoxes,
    keys,
    sortScratch,
    radixCounts,
  );
  views.fragmentDepths.set(fragmentDepths);

  const entityLeaves = new Float32Array(maxChunkEntities * 6);
  const entities = {
    dimensions: 3 as const,
    boxes: views.entityTreeBoxes,
    indices: views.entityTreeIndices,
    levels: views.entityTreeLevels,
  };
  let nodeOffset = 0;
  let levelOffset = 0;
  let pending = 0;
  for (let ci = 0; ci < chunkCount; ci++) {
    if (!(ci % 128) || pending >= INDEX_BATCH) {
      yield;
      pending = 0;
    }
    const nodeCount = chunkNodeCounts[ci]!;
    const landmarkCount = chunkLandmarkCounts[ci]!;
    views.chunkNodeCounts[ci] = nodeCount;
    views.chunkLandmarkCounts[ci] = landmarkCount;
    const count = nodeCount + landmarkCount;
    pending += count;
    if (nodeCount > 0) {
      yield* writeObjectLeaves(validatedChunkNodes[ci]!, nodeCount, 0, entityLeaves);
    }
    if (landmarkCount > 0) {
      yield* writeObjectLeaves(
        validatedChunkLandmarks[ci]!,
        landmarkCount,
        nodeCount,
        entityLeaves,
      );
    }
    yield* packTreeSteps(
      entities,
      nodeOffset,
      levelOffset,
      count,
      entityLeaves,
      keys,
      sortScratch,
      radixCounts,
    );
    nodeOffset += treeNodeCount(count);
    levelOffset += treeLevelCount(count);
    views.chunkEntityNodeOffsets[ci + 1] = nodeOffset;
    views.chunkEntityLevelOffsets[ci + 1] = levelOffset;
  }

  decoded.set(buffer, {
    ...counts,
    ...views,
    nodeCount: totalNodeCount,
    byteLength: buffer.byteLength,
    chunkTreeValidated: true,
    fragmentTreeValidated: true,
    validatedEntityChunks: null,
  });
  return Object.freeze({
    schemaVersion: VERSION,
    geometryRevision: counts.geometryRevision,
    chunkCount,
    fragmentCount,
    entityCount,
    buffer,
  });
}

function* matchLeaves(
  boxes: Float32Array | Float64Array,
  indices: Uint32Array,
  first: number,
  count: number,
  stride: number,
  expected: Float32Array | Float64Array,
): Generator<void, void> {
  for (let i = first; i < first + count; i++) {
    if (i !== first && !((i - first) % INDEX_BATCH)) {
      yield;
    }
    const row = indices[i]! * stride;
    for (let j = 0; j < stride; j++) {
      check(
        boxes[i * stride + j] === expected[row + j],
        'Spatial index does not match supplied geometry',
      );
    }
  }
}

/** Validate bounds at the referenced rows. A valid tree of the same size
 * and revision may belong to a different placement. Never rebuild it. */
export function* validateSpatialIndex(
  index: SpatialIndex,
  actual: ValidatedSnapshotStructure,
): Generator<void, void> {
  const tree = decodeSpatialIndex(index, true);
  const { chunkCount, fragmentCount, geometryRevision, nodeCount, landmarkCount } = actual;
  check(
    tree.geometryRevision === geometryRevision &&
      tree.chunkCount === chunkCount &&
      tree.fragmentCount === fragmentCount &&
      tree.nodeCount === nodeCount &&
      tree.entityCount === nodeCount + landmarkCount,
    'Spatial index does not match supplied snapshot',
  );
  yield* validateChunkTree(tree);
  yield* validateFragmentTree(tree);
  yield* matchLeaves(
    tree.chunkTreeBoxes,
    tree.chunkTreeIndices,
    0,
    chunkCount,
    6,
    actual.chunkBounds,
  );
  yield* matchLeaves(
    tree.fragmentTreeBoxes,
    tree.fragmentTreeIndices,
    0,
    fragmentCount,
    4,
    actual.fragmentBoxes,
  );
  for (let i = 0; i < fragmentCount; i++) {
    if (i && !(i % INDEX_BATCH)) {
      yield;
    }
    check(tree.fragmentDepths[i] === actual.fragmentDepths[i], 'Invalid fragment depth');
  }
  let leaves = new Float32Array(0);
  let pending = 0;
  for (let i = 0; i < chunkCount; i++) {
    if (!(i % 128) || pending >= INDEX_BATCH) {
      yield;
      pending = 0;
    }
    const nodes = actual.chunkNodeCounts[i]!;
    const marks = actual.chunkLandmarkCounts[i]!;
    check(
      tree.chunkNodeCounts[i] === nodes && tree.chunkLandmarkCounts[i] === marks,
      'Invalid spatial index rows',
    );
    pending += nodes + marks;
    yield* validateEntityChunk(tree, i, tree.validatedEntityChunks);
    if (leaves.length < (nodes + marks) * 6) {
      leaves = new Float32Array((nodes + marks) * 6);
    }
    if (nodes) {
      yield* writeObjectLeaves(actual.chunkNodes[i]!, nodes, 0, leaves);
    }
    if (marks) {
      yield* writeObjectLeaves(actual.chunkLandmarks[i]!, marks, nodes, leaves);
    }
    yield* matchLeaves(
      tree.entityTreeBoxes,
      tree.entityTreeIndices,
      tree.chunkEntityNodeOffsets[i]!,
      nodes + marks,
      6,
      leaves,
    );
  }
}
