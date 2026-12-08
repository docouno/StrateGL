import { check, isPlainObject } from '../guards.js';
import type { ObjectColumns } from './columns.js';
import { packTree, SPATIAL_NODE_SIZE, treeSize, validatePackedTree } from './packed-tree.js';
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

interface DecodedSpatialIndex extends IndexCounts, IndexViews {
  readonly byteLength: number;
  readonly nodeCount: number;
}

const MAGIC = 0x53474931; // SGI1
const VERSION = 1;
const HEADER_BYTES = 64;
const U32_RANGE = 2 ** 32;
const decoded = new WeakMap<ArrayBuffer, DecodedSpatialIndex>();

function payloadBytes(c: SectionCounts): number {
  const size =
    HEADER_BYTES +
    8 * (6 * c.chunkNodes + 4 * c.fragmentNodes) +
    4 *
      (7 * c.entityNodes +
        4 * c.chunkCount +
        2 +
        c.chunkNodes +
        c.chunkLevels +
        c.entityLevels +
        c.fragmentNodes +
        c.fragmentLevels +
        c.fragmentCount);
  return Math.ceil(size / 8) * 8;
}

function readViews(buffer: ArrayBuffer, c: SectionCounts): IndexViews {
  let offset = HEADER_BYTES;
  function view<T extends ArrayBufferView>(
    View: new (buffer: ArrayBuffer, offset: number, length: number) => T,
    length: number,
  ): T {
    const array = new View(buffer, offset, length);
    offset += array.byteLength;
    return array;
  }
  return {
    chunkTreeBoxes: view(Float64Array, c.chunkNodes * 6),
    fragmentTreeBoxes: view(Float64Array, c.fragmentNodes * 4),
    entityTreeBoxes: view(Float32Array, c.entityNodes * 6),
    chunkNodeCounts: view(Uint32Array, c.chunkCount),
    chunkLandmarkCounts: view(Uint32Array, c.chunkCount),
    chunkTreeIndices: view(Uint32Array, c.chunkNodes),
    chunkTreeLevels: view(Uint32Array, c.chunkLevels),
    chunkEntityNodeOffsets: view(Uint32Array, c.chunkCount + 1),
    chunkEntityLevelOffsets: view(Uint32Array, c.chunkCount + 1),
    entityTreeIndices: view(Uint32Array, c.entityNodes),
    entityTreeLevels: view(Uint32Array, c.entityLevels),
    fragmentTreeIndices: view(Uint32Array, c.fragmentNodes),
    fragmentTreeLevels: view(Uint32Array, c.fragmentLevels),
    fragmentDepths: view(Uint32Array, c.fragmentCount),
  };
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
  return {
    chunkCount: header[3]!,
    fragmentCount: header[4]!,
    entityCount: header[5]!,
    chunkNodes: header[6]!,
    chunkLevels: header[7]!,
    entityNodes: header[8]!,
    entityLevels: header[9]!,
    fragmentNodes: header[10]!,
    fragmentLevels: header[11]!,
    geometryRevision: header[13]! * U32_RANGE + header[12]!,
  };
}

function validateViews(c: SectionCounts, views: IndexViews): number {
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
  let largestTree = Math.max(c.chunkCount, c.fragmentCount);
  for (let ci = 0; ci < c.chunkCount; ci++) {
    const leafCount = views.chunkNodeCounts[ci]! + views.chunkLandmarkCounts[ci]!;
    const size = treeSize(leafCount);
    const nextNode = nodes[ci]! + size.nodes;
    const nextLevel = levels[ci]! + size.levels;
    check(
      nodes[ci + 1] === nextNode &&
        nextNode <= c.entityNodes &&
        levels[ci + 1] === nextLevel &&
        nextLevel <= c.entityLevels,
      'Invalid spatial index entity tree offsets',
    );
    largestTree = Math.max(largestTree, leafCount);
    nodeCount += views.chunkNodeCounts[ci]!;
    landmarkCount += views.chunkLandmarkCounts[ci]!;
  }
  check(nodeCount + landmarkCount === c.entityCount, 'Invalid spatial index entity counts');
  for (const depth of views.fragmentDepths) {
    check(depth < c.fragmentCount, 'Invalid spatial index fragment depth');
  }

  const seen = new Uint8Array(largestTree);
  validatePackedTree(
    {
      dimensions: 3,
      boxes: views.chunkTreeBoxes,
      indices: views.chunkTreeIndices,
      levels: views.chunkTreeLevels,
    },
    c.chunkCount,
    0,
    c.chunkNodes,
    0,
    c.chunkLevels,
    seen,
  );
  validatePackedTree(
    {
      dimensions: 2,
      boxes: views.fragmentTreeBoxes,
      indices: views.fragmentTreeIndices,
      levels: views.fragmentTreeLevels,
    },
    c.fragmentCount,
    0,
    c.fragmentNodes,
    0,
    c.fragmentLevels,
    seen,
  );
  const entities = {
    dimensions: 3 as const,
    boxes: views.entityTreeBoxes,
    indices: views.entityTreeIndices,
    levels: views.entityTreeLevels,
  };
  for (let ci = 0; ci < c.chunkCount; ci++) {
    validatePackedTree(
      entities,
      views.chunkNodeCounts[ci]! + views.chunkLandmarkCounts[ci]!,
      nodes[ci]!,
      nodes[ci + 1]! - nodes[ci]!,
      levels[ci]!,
      levels[ci + 1]! - levels[ci]!,
      seen,
    );
  }
  return nodeCount;
}

export function decodeSpatialIndex(index: SpatialIndex): DecodedSpatialIndex {
  check(isPlainObject(index), 'Expected a spatial index');
  const { buffer } = index;
  const cached = decoded.get(buffer);
  if (cached !== undefined) {
    check(buffer.byteLength === cached.byteLength, 'Detached spatial index');
    checkMetadata(index, cached);
    return cached;
  }

  check(
    Object.prototype.toString.call(buffer) === '[object ArrayBuffer]' &&
      (buffer as { resizable?: boolean }).resizable !== true &&
      buffer.byteLength >= HEADER_BYTES &&
      buffer.byteLength % 8 === 0,
    'Invalid or detached spatial index buffer',
  );
  const counts = readHeader(buffer);
  checkMetadata(index, counts);
  check(payloadBytes(counts) === buffer.byteLength, 'Invalid spatial index byte length');

  const views = readViews(buffer, counts);
  const nodeCount = validateViews(counts, views);
  const result = { ...counts, ...views, nodeCount, byteLength: buffer.byteLength };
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
  const chunkSize = treeSize(chunkCount);
  const fragmentSize = treeSize(fragmentCount);
  let largestTree = Math.max(chunkCount, fragmentCount);
  let entityNodes = 0;
  let entityLevels = 0;
  for (const chunk of snapshot.chunks) {
    const leaves = chunk.nodes.entityIndex.length + chunk.landmarks.entityIndex.length;
    const size = treeSize(leaves);
    entityNodes += size.nodes;
    entityLevels += size.levels;
    largestTree = Math.max(largestTree, leaves);
  }
  const counts: SectionCounts = {
    geometryRevision: snapshot.geometryRevision,
    chunkCount,
    fragmentCount,
    entityCount,
    chunkNodes: chunkSize.nodes,
    chunkLevels: chunkSize.levels,
    entityNodes,
    entityLevels,
    fragmentNodes: fragmentSize.nodes,
    fragmentLevels: fragmentSize.levels,
  };
  check(
    Math.max(chunkSize.nodes, fragmentSize.nodes, entityNodes, entityLevels) < U32_RANGE,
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
    const size = treeSize(count);
    writeObjectLeaves(nodes, 0, leaves);
    writeObjectLeaves(landmarks, nodeCount, leaves);
    packTree(entities, nodeOffset, levelOffset, count, leaves, keys);
    nodeOffset += size.nodes;
    levelOffset += size.levels;
    views.chunkEntityNodeOffsets[ci + 1] = nodeOffset;
    views.chunkEntityLevelOffsets[ci + 1] = levelOffset;
  }

  decoded.set(buffer, {
    ...counts,
    ...views,
    nodeCount: snapshot.nodes.length,
    byteLength: buffer.byteLength,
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

export function getSpatialIndexTransferList(index: SpatialIndex): ArrayBuffer[] {
  decodeSpatialIndex(index);
  return [index.buffer];
}
