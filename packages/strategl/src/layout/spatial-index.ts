import { check, intrinsicGetter, isPlainObject } from '../guards.js';
import type { ObjectColumns } from './columns.js';
import {
  packTree,
  RADIX_SORT_THRESHOLD,
  SPATIAL_NODE_SIZE,
  treeLevelCount,
  treeNodeCount,
  validatePackedTree,
} from './packed-tree.js';
import { f64AddUp, froundUp } from './round-bounds.js';
import type { SceneSnapshot } from './snapshot.js';
import { validateSceneSnapshot } from './validate-snapshot.js';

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

const arrayBufferByteLength = /* @__PURE__ */ intrinsicGetter<ArrayBuffer, number>(
  ArrayBuffer.prototype,
  'byteLength',
)!;
const arrayBufferResizable = /* @__PURE__ */ intrinsicGetter<ArrayBuffer, boolean>(
  ArrayBuffer.prototype,
  'resizable',
);

function readBufferByteLength(buffer: unknown): number {
  try {
    return arrayBufferByteLength.call(buffer as ArrayBuffer);
  } catch {
    throw new RangeError('Invalid or detached spatial index buffer');
  }
}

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
const SECTIONS: readonly SectionSpec<keyof IndexViews>[] = [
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
];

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

function checkMetadata(index: SpatialIndex, counts: IndexCounts): void {
  check(
    index.schemaVersion === VERSION &&
      index.geometryRevision === counts.geometryRevision &&
      index.chunkCount === counts.chunkCount &&
      index.fragmentCount === counts.fragmentCount &&
      index.entityCount === counts.entityCount,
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

export function ensureChunkTreeValid(tree: DecodedSpatialIndex): void {
  if (tree.chunkTreeValidated) {
    return;
  }
  validatePackedTree(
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
  if (tree.fragmentTreeValidated) {
    return;
  }
  for (const depth of tree.fragmentDepths) {
    check(depth < tree.fragmentCount, 'Invalid spatial index fragment depth');
  }
  validatePackedTree(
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
  if (validated === null || validated[ci] === 1) {
    return;
  }
  const leafCount = tree.chunkNodeCounts[ci]! + tree.chunkLandmarkCounts[ci]!;
  const nodeStart = tree.chunkEntityNodeOffsets[ci]!;
  const levelStart = tree.chunkEntityLevelOffsets[ci]!;
  validatePackedTree(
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
  validated[ci] = 1;
}

export function decodeSpatialIndex(index: SpatialIndex): DecodedSpatialIndex {
  check(isPlainObject(index), 'Expected a spatial index');
  const { buffer } = index;
  const byteLength = readBufferByteLength(buffer);
  const cached = decoded.get(buffer);
  if (cached !== undefined) {
    check(byteLength === cached.byteLength, 'Detached spatial index');
    checkMetadata(index, cached);
    return cached;
  }

  check(
    arrayBufferResizable?.call(buffer) !== true &&
      byteLength >= HEADER_BYTES &&
      byteLength % 8 === 0,
    'Invalid or detached spatial index buffer',
  );
  const counts = readHeader(buffer);
  checkMetadata(index, counts);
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

function writeObjectLeaves(columns: ObjectColumns, start: number, leaves: Float64Array): void {
  for (let i = 0; i < columns.entityIndex.length; i++) {
    const offset = (start + i) * 6;
    const u = columns.u[i]!;
    const v = columns.v[i]!;
    const z = columns.baseZ[i]!;
    leaves[offset] = u;
    leaves[offset + 1] = v;
    leaves[offset + 2] = z;
    leaves[offset + 3] = froundUp(f64AddUp(u, columns.spanU[i]!));
    leaves[offset + 4] = froundUp(f64AddUp(v, columns.spanV[i]!));
    leaves[offset + 5] = froundUp(f64AddUp(z, columns.heightEnvelope[i]!));
  }
}

export function buildSpatialIndex(snapshot: SceneSnapshot): SpatialIndex {
  const { fragmentDepths } = validateSceneSnapshot(snapshot);
  const chunkCount = snapshot.chunks.length;
  const fragmentCount = snapshot.fragments.length;
  const entityCount = snapshot.nodes.length + snapshot.landmarks.length;
  const chunkNodes = treeNodeCount(chunkCount);
  const chunkLevels = treeLevelCount(chunkCount);
  const fragmentNodes = treeNodeCount(fragmentCount);
  const fragmentLevels = treeLevelCount(fragmentCount);
  let largestTree = Math.max(chunkCount, fragmentCount);
  let entityNodes = 0;
  let entityLevels = 0;
  for (const chunk of snapshot.chunks) {
    const leaves = chunk.nodes.entityIndex.length + chunk.landmarks.entityIndex.length;
    entityNodes += treeNodeCount(leaves);
    entityLevels += treeLevelCount(leaves);
    largestTree = Math.max(largestTree, leaves);
  }
  const counts: SectionCounts = {
    geometryRevision: snapshot.geometryRevision,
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
  const leaves = new Float64Array(largestTree * 6);
  const keys = new Uint32Array(largestTree);
  const sortScratch = new Uint32Array(largestTree >= RADIX_SORT_THRESHOLD ? largestTree : 0);
  const radixCounts = new Uint32Array(largestTree >= RADIX_SORT_THRESHOLD ? 256 : 0);
  for (let i = 0; i < chunkCount; i++) {
    const b = snapshot.chunks[i]!.bounds;
    const o = i * 6;
    leaves[o] = b.minU;
    leaves[o + 1] = b.minV;
    leaves[o + 2] = b.minZ;
    leaves[o + 3] = b.maxU;
    leaves[o + 4] = b.maxV;
    leaves[o + 5] = b.maxHeightZ;
  }
  packTree(
    {
      dimensions: 3,
      boxes: views.chunkTreeBoxes,
      indices: views.chunkTreeIndices,
      levels: views.chunkTreeLevels,
    },
    0,
    0,
    chunkCount,
    leaves,
    keys,
    sortScratch,
    radixCounts,
  );

  for (let i = 0; i < fragmentCount; i++) {
    const f = snapshot.fragments[i]!;
    const o = i * 4;
    leaves[o] = f.u;
    leaves[o + 1] = f.v;
    leaves[o + 2] = f64AddUp(f.u, f.spanU);
    leaves[o + 3] = f64AddUp(f.v, f.spanV);
  }
  packTree(
    {
      dimensions: 2,
      boxes: views.fragmentTreeBoxes,
      indices: views.fragmentTreeIndices,
      levels: views.fragmentTreeLevels,
    },
    0,
    0,
    fragmentCount,
    leaves,
    keys,
    sortScratch,
    radixCounts,
  );
  views.fragmentDepths.set(fragmentDepths);

  const entities = {
    dimensions: 3 as const,
    boxes: views.entityTreeBoxes,
    indices: views.entityTreeIndices,
    levels: views.entityTreeLevels,
  };
  let nodeOffset = 0;
  let levelOffset = 0;
  for (let ci = 0; ci < chunkCount; ci++) {
    const { nodes, landmarks } = snapshot.chunks[ci]!;
    const nodeCount = nodes.entityIndex.length;
    const landmarkCount = landmarks.entityIndex.length;
    views.chunkNodeCounts[ci] = nodeCount;
    views.chunkLandmarkCounts[ci] = landmarkCount;
    const count = nodeCount + landmarkCount;
    writeObjectLeaves(nodes, 0, leaves);
    writeObjectLeaves(landmarks, nodeCount, leaves);
    packTree(entities, nodeOffset, levelOffset, count, leaves, keys, sortScratch, radixCounts);
    nodeOffset += treeNodeCount(count);
    levelOffset += treeLevelCount(count);
    views.chunkEntityNodeOffsets[ci + 1] = nodeOffset;
    views.chunkEntityLevelOffsets[ci + 1] = levelOffset;
  }

  decoded.set(buffer, {
    ...counts,
    ...views,
    nodeCount: snapshot.nodes.length,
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
