import {
  check,
  isAttachedArrayBuffer,
  isPlainObject,
  isTypedArrayWithLength,
  typedArrayBuffer,
} from '../guards.js';
import {
  groundColumnPool,
  objectColumnPool,
  pathSpanColumns,
  readGeometryColumns,
  readObjectColumns,
  sectionColumnPool,
  type GroundColumns,
  type ObjectColumns,
} from '../layout/columns.js';
import type { LayoutGraph } from '../layout/model.js';
import type { OverviewIndex } from '../layout/overview-index.js';
import type { Chunk, PackedFragment, SceneSnapshot } from '../layout/snapshot.js';
import { drain } from '../layout/steps.js';
import type { SummaryCell, SummaryPeak, SummaryRegion, SummaryTree } from '../layout/summary.js';
import { FAR_GRID_SIDE } from '../layout/summary-grid.js';
import { ReadBudget, readPortSteps, readRow, tableSize } from '../layout/validation.js';
import {
  copyPeakRecord,
  EMPTY_PORTS,
  hydratePeak,
  hydrateSourceTables,
  isRank,
} from './delivery.js';
import type {
  ColumnarDelivery,
  CompleteDelivery,
  GraphDelivery,
  OverviewDelivery,
} from './produce.js';
import { decodeCells, encodeCells, encodeCellsSteps, type CellTable } from './wire-cells.js';

type WirePeak = Omit<SummaryPeak, 'id' | 'containerId' | 'fragmentId' | 'landmarkKind'>;
type WireFragment = Pick<PackedFragment, 'u' | 'v' | 'spanU' | 'spanV' | 'bounds'>;

interface WireRegion extends Omit<SummaryRegion, 'id' | 'fragment' | 'peak' | 'cells'> {
  readonly peak: WirePeak | null;
}

/**
 * Columnar representation of progressive snapshot chunks.
 * Avoids cloning tens of thousands of per-chunk JS objects and subarray wrappers across postMessage.
 */
export interface WireChunks {
  readonly count: number;
  readonly cellUV: Float64Array<ArrayBuffer>;
  readonly bounds: Float64Array<ArrayBuffer>;
  readonly origins: Float64Array<ArrayBuffer>;
  readonly nodeEnds: Uint32Array<ArrayBuffer>;
  readonly landmarkEnds: Uint32Array<ArrayBuffer>;
  readonly groundEnds: Uint32Array<ArrayBuffer>;
  readonly nodes: ObjectColumns;
  readonly landmarks: ObjectColumns;
  readonly ground: GroundColumns;
}

export interface WireOverview extends Omit<OverviewDelivery, 'root' | 'peak'> {
  readonly root: WireRegion & { fragment: WireFragment; cells: CellTable };
}

export interface WireComplete extends Omit<CompleteDelivery, 'snapshot' | 'model'> {
  readonly snapshot: Omit<
    SceneSnapshot,
    keyof LayoutGraph | 'edgeSpans' | 'fragments' | 'chunks' | 'corridorIds' | 'corridorSpans'
  > & {
    readonly fragments: {
      readonly owners: Uint32Array<ArrayBuffer>;
      readonly rows: WireFragment[];
    };
    readonly chunks: WireChunks;
  };
  readonly model: Omit<SummaryTree, 'regions'> & {
    readonly regions: (WireRegion & { readonly cells: readonly number[] })[];
    readonly cells: CellTable;
  };
}
export type WireDelivery = WireOverview | WireComplete;

/** Ancestors can share a peak, individual cells or an entire grid. */
function shared<T extends object, U>(convert: (source: T) => U) {
  const values = new Map<T, U>();
  return (source: T) => {
    let value = values.get(source);
    if (value === undefined) {
      value = convert(source);
      values.set(source, value);
    }
    return value;
  };
}

function encodePeak(peak: SummaryPeak, clone = false): WirePeak {
  const { address, fragmentIndex, rank, u, v, spanU, spanV, heightEnvelope, height } = peak;
  return {
    address:
      clone && address ? { chunk: address.chunk, kind: address.kind, row: address.row } : address,
    fragmentIndex,
    rank,
    u,
    v,
    spanU,
    spanV,
    heightEnvelope,
    height,
  };
}

function encodeFragment(
  { u, v, spanU, spanV, bounds }: PackedFragment,
  clone = false,
): WireFragment {
  return { u, v, spanU, spanV, bounds: clone ? { ...bounds } : bounds };
}

function encodeRegion({ id, fragment, ...region }: SummaryRegion, clone = false) {
  check(id === fragment.logicalContainerId, 'Invalid summary owner');
  if (!clone) {
    return region;
  }
  return {
    ...region,
    bounds: { ...region.bounds },
    children: region.children.slice(),
    rows: region.rows.slice(),
  };
}

function encodeObjectPool(
  chunks: readonly Chunk[],
  kind: 'nodes' | 'landmarks',
  ends: Uint32Array,
  total: number,
  cloneShared = false,
): ObjectColumns {
  if (total === 0) {
    return objectColumnPool(0).full;
  }
  let buf: ArrayBuffer | undefined;
  let pooled = true;
  let prev = 0;
  for (let i = 0; i < chunks.length; i++) {
    const end = ends[i]!;
    if (end > prev) {
      const cols = chunks[i]![kind];
      if (buf === undefined) {
        buf = cols.spanU.buffer;
        if (buf.byteLength !== total * 40) {
          pooled = false;
          break;
        }
      }
      if (
        cols.spanU.buffer !== buf ||
        cols.spanV.buffer !== buf ||
        cols.entityIndex.buffer !== buf ||
        cols.fragmentIndex.buffer !== buf ||
        cols.u.buffer !== buf ||
        cols.v.buffer !== buf ||
        cols.baseZ.buffer !== buf ||
        cols.heightEnvelope.buffer !== buf ||
        cols.spanU.byteOffset !== prev * 8 ||
        cols.spanV.byteOffset !== (total + prev) * 8 ||
        cols.entityIndex.byteOffset !== total * 16 + prev * 4 ||
        cols.fragmentIndex.byteOffset !== total * 20 + prev * 4 ||
        cols.u.byteOffset !== total * 24 + prev * 4 ||
        cols.v.byteOffset !== total * 28 + prev * 4 ||
        cols.baseZ.byteOffset !== total * 32 + prev * 4 ||
        cols.heightEnvelope.byteOffset !== total * 36 + prev * 4
      ) {
        pooled = false;
        break;
      }
      prev = end;
    }
  }
  if (pooled && buf !== undefined) {
    const target = cloneShared ? buf.slice(0) : buf;
    return {
      spanU: new Float64Array(target, 0, total),
      spanV: new Float64Array(target, total * 8, total),
      entityIndex: new Uint32Array(target, total * 16, total),
      fragmentIndex: new Uint32Array(target, total * 20, total),
      u: new Float32Array(target, total * 24, total),
      v: new Float32Array(target, total * 28, total),
      baseZ: new Float32Array(target, total * 32, total),
      heightEnvelope: new Float32Array(target, total * 36, total),
    };
  }
  const pool = objectColumnPool(total).full;
  prev = 0;
  for (let i = 0; i < chunks.length; i++) {
    const end = ends[i]!;
    if (end > prev) {
      const cols = chunks[i]![kind];
      pool.spanU.set(cols.spanU, prev);
      pool.spanV.set(cols.spanV, prev);
      pool.entityIndex.set(cols.entityIndex, prev);
      pool.fragmentIndex.set(cols.fragmentIndex, prev);
      pool.u.set(cols.u, prev);
      pool.v.set(cols.v, prev);
      pool.baseZ.set(cols.baseZ, prev);
      pool.heightEnvelope.set(cols.heightEnvelope, prev);
      prev = end;
    }
  }
  return pool;
}

function encodeGroundPool(
  chunks: readonly Chunk[],
  ends: Uint32Array,
  total: number,
  cloneShared = false,
): GroundColumns {
  if (total === 0) {
    return groundColumnPool(0).full;
  }
  let buf: ArrayBuffer | undefined;
  let pooled = true;
  let prev = 0;
  for (let i = 0; i < chunks.length; i++) {
    const end = ends[i]!;
    if (end > prev) {
      const cols = chunks[i]!.ground;
      if (buf === undefined) {
        buf = cols.fragmentIndex.buffer;
        if (buf.byteLength !== total * 20) {
          pooled = false;
          break;
        }
      }
      if (
        cols.fragmentIndex.buffer !== buf ||
        cols.minU.buffer !== buf ||
        cols.minV.buffer !== buf ||
        cols.maxU.buffer !== buf ||
        cols.maxV.buffer !== buf ||
        cols.fragmentIndex.byteOffset !== prev * 4 ||
        cols.minU.byteOffset !== total * 4 + prev * 4 ||
        cols.minV.byteOffset !== total * 8 + prev * 4 ||
        cols.maxU.byteOffset !== total * 12 + prev * 4 ||
        cols.maxV.byteOffset !== total * 16 + prev * 4
      ) {
        pooled = false;
        break;
      }
      prev = end;
    }
  }
  if (pooled && buf !== undefined) {
    const target = cloneShared ? buf.slice(0) : buf;
    return {
      fragmentIndex: new Uint32Array(target, 0, total),
      minU: new Float32Array(target, total * 4, total),
      minV: new Float32Array(target, total * 8, total),
      maxU: new Float32Array(target, total * 12, total),
      maxV: new Float32Array(target, total * 16, total),
    };
  }
  const pool = groundColumnPool(total).full;
  prev = 0;
  for (let i = 0; i < chunks.length; i++) {
    const end = ends[i]!;
    if (end > prev) {
      const cols = chunks[i]!.ground;
      pool.fragmentIndex.set(cols.fragmentIndex, prev);
      pool.minU.set(cols.minU, prev);
      pool.minV.set(cols.minV, prev);
      pool.maxU.set(cols.maxU, prev);
      pool.maxV.set(cols.maxV, prev);
      prev = end;
    }
  }
  return pool;
}

function* encodeWireChunksSteps(
  chunks: readonly Chunk[],
  cloneShared = false,
): Generator<void, WireChunks> {
  const count = chunks.length;
  const metaBuf = new ArrayBuffer(count * 76);
  const cellUV = new Float64Array(metaBuf, 0, count * 2);
  const bounds = new Float64Array(metaBuf, count * 16, count * 6);
  const nodeEnds = new Uint32Array(metaBuf, count * 64, count);
  const landmarkEnds = new Uint32Array(metaBuf, count * 68, count);
  const groundEnds = new Uint32Array(metaBuf, count * 72, count);

  let totalNodes = 0;
  let totalLandmarks = 0;
  let totalGround = 0;
  const originBuf = count > 0 ? chunks[0]!.origin.buffer : undefined;
  let pooledOrigins = originBuf !== undefined && originBuf.byteLength === count * 24;

  for (let i = 0; i < count; i++) {
    if (i && !(i & 1023)) {
      yield;
    }
    const c = chunks[i]!;
    check(
      c.geometryRevision === 0 &&
        c.attributeRevision === 0 &&
        c.corridors.pathIndex.length === 0 &&
        c.edges.pathIndex.length === 0,
      'Invalid progressive chunk',
    );
    cellUV[2 * i] = c.cellU;
    cellUV[2 * i + 1] = c.cellV;
    const b = c.bounds;
    const bo = 6 * i;
    bounds[bo] = b.minU;
    bounds[bo + 1] = b.minV;
    bounds[bo + 2] = b.minZ;
    bounds[bo + 3] = b.maxU;
    bounds[bo + 4] = b.maxV;
    bounds[bo + 5] = b.maxHeightZ;
    if (pooledOrigins && (c.origin.buffer !== originBuf || c.origin.byteOffset !== i * 24)) {
      pooledOrigins = false;
    }
    totalNodes += c.nodes.entityIndex.length;
    totalLandmarks += c.landmarks.entityIndex.length;
    totalGround += c.ground.fragmentIndex.length;
    nodeEnds[i] = totalNodes;
    landmarkEnds[i] = totalLandmarks;
    groundEnds[i] = totalGround;
  }

  let origins: Float64Array<ArrayBuffer>;
  if (pooledOrigins && originBuf !== undefined) {
    origins = new Float64Array(cloneShared ? originBuf.slice(0) : originBuf, 0, count * 3);
  } else {
    origins = new Float64Array(count * 3);
    for (let i = 0; i < count; i++) {
      origins.set(chunks[i]!.origin, 3 * i);
    }
  }
  yield;
  const nodes = encodeObjectPool(chunks, 'nodes', nodeEnds, totalNodes, cloneShared);
  yield;
  const landmarks = encodeObjectPool(
    chunks,
    'landmarks',
    landmarkEnds,
    totalLandmarks,
    cloneShared,
  );
  const ground = encodeGroundPool(chunks, groundEnds, totalGround, cloneShared);

  return {
    count,
    cellUV,
    bounds,
    origins,
    nodeEnds,
    landmarkEnds,
    groundEnds,
    nodes,
    landmarks,
    ground,
  };
}

function sliceObjects(cols: ObjectColumns, start: number, end: number): ObjectColumns {
  return {
    spanU: cols.spanU.subarray(start, end),
    spanV: cols.spanV.subarray(start, end),
    entityIndex: cols.entityIndex.subarray(start, end),
    fragmentIndex: cols.fragmentIndex.subarray(start, end),
    u: cols.u.subarray(start, end),
    v: cols.v.subarray(start, end),
    baseZ: cols.baseZ.subarray(start, end),
    heightEnvelope: cols.heightEnvelope.subarray(start, end),
  };
}

function sliceGround(cols: GroundColumns, start: number, end: number): GroundColumns {
  return {
    fragmentIndex: cols.fragmentIndex.subarray(start, end),
    minU: cols.minU.subarray(start, end),
    minV: cols.minV.subarray(start, end),
    maxU: cols.maxU.subarray(start, end),
    maxV: cols.maxV.subarray(start, end),
  };
}

function* decodeWireChunks(wire: WireChunks): Generator<void, Chunk[]> {
  check(isPlainObject(wire), 'Invalid chunk table');
  const {
    count,
    cellUV,
    bounds,
    origins,
    nodeEnds,
    landmarkEnds,
    groundEnds,
    nodes,
    landmarks,
    ground,
  } = wire;
  check(
    Number.isSafeInteger(count) &&
      count >= 0 &&
      count <= 0xffff_ffff &&
      isTypedArrayWithLength(cellUV, 'Float64Array', count * 2) &&
      isAttachedArrayBuffer(typedArrayBuffer(cellUV)) &&
      isTypedArrayWithLength(bounds, 'Float64Array', count * 6) &&
      isAttachedArrayBuffer(typedArrayBuffer(bounds)) &&
      isTypedArrayWithLength(origins, 'Float64Array', count * 3) &&
      isAttachedArrayBuffer(typedArrayBuffer(origins)) &&
      isTypedArrayWithLength(nodeEnds, 'Uint32Array', count) &&
      isAttachedArrayBuffer(typedArrayBuffer(nodeEnds)) &&
      isTypedArrayWithLength(landmarkEnds, 'Uint32Array', count) &&
      isAttachedArrayBuffer(typedArrayBuffer(landmarkEnds)) &&
      isTypedArrayWithLength(groundEnds, 'Uint32Array', count) &&
      isAttachedArrayBuffer(typedArrayBuffer(groundEnds)) &&
      readObjectColumns(nodes, null) !== false &&
      readObjectColumns(landmarks, null) !== false,
    'Invalid chunk columns',
  );
  readGeometryColumns(ground, 'ground', []);

  const totalNodes = nodes.entityIndex.length;
  const totalLandmarks = landmarks.entityIndex.length;
  const totalGround = ground.fragmentIndex.length;
  const emptyNodes = sliceObjects(nodes, 0, 0);
  const emptyLandmarks = sliceObjects(landmarks, 0, 0);
  const emptyGround = sliceGround(ground, 0, 0);
  const emptySections = sectionColumnPool(0).full;

  const chunks = new Array<Chunk>(count);
  let nodeStart = 0;
  let landmarkStart = 0;
  let groundStart = 0;
  for (let i = 0; i < count; i++) {
    if (i && !(i % 256)) {
      yield;
    }
    const nodeEnd = nodeEnds[i]!;
    const landmarkEnd = landmarkEnds[i]!;
    const groundEnd = groundEnds[i]!;
    check(
      nodeEnd >= nodeStart &&
        nodeEnd <= totalNodes &&
        landmarkEnd >= landmarkStart &&
        landmarkEnd <= totalLandmarks &&
        groundEnd >= groundStart &&
        groundEnd <= totalGround,
      'Invalid chunk row ranges',
    );
    const bo = 6 * i;
    chunks[i] = {
      cellU: cellUV[2 * i]!,
      cellV: cellUV[2 * i + 1]!,
      origin: origins.subarray(3 * i, 3 * i + 3),
      bounds: {
        minU: bounds[bo]!,
        minV: bounds[bo + 1]!,
        minZ: bounds[bo + 2]!,
        maxU: bounds[bo + 3]!,
        maxV: bounds[bo + 4]!,
        maxHeightZ: bounds[bo + 5]!,
      },
      geometryRevision: 0,
      attributeRevision: 0,
      nodes: nodeEnd > nodeStart ? sliceObjects(nodes, nodeStart, nodeEnd) : emptyNodes,
      landmarks:
        landmarkEnd > landmarkStart
          ? sliceObjects(landmarks, landmarkStart, landmarkEnd)
          : emptyLandmarks,
      ground: groundEnd > groundStart ? sliceGround(ground, groundStart, groundEnd) : emptyGround,
      corridors: emptySections,
      edges: emptySections,
    };
    nodeStart = nodeEnd;
    landmarkStart = landmarkEnd;
    groundStart = groundEnd;
  }
  check(
    nodeStart === totalNodes && landmarkStart === totalLandmarks && groundStart === totalGround,
    'Unaccounted chunk rows',
  );
  return chunks;
}

/** Collect the exact deduplicated ArrayBuffers from a WireDelivery without object-graph DFS. */
export function wireTransfers(delivery: WireDelivery): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>([
    delivery.overviewIndex.boxes.buffer,
    delivery.overviewIndex.indices.buffer,
    delivery.overviewIndex.refs.buffer,
    delivery.overviewIndex.levels.buffer,
  ]);
  if (delivery.phase === 'overview') {
    buffers.add(delivery.members.buffer);
    buffers.add(delivery.root.cells.values.buffer);
    buffers.add(delivery.root.cells.runs.buffer);
    return [...buffers];
  }
  const { snapshot, index, model } = delivery;
  const { chunks } = snapshot;
  buffers.add(index.buffer);
  buffers.add(snapshot.fragments.owners.buffer);
  buffers.add(chunks.cellUV.buffer);
  buffers.add(chunks.bounds.buffer);
  buffers.add(chunks.origins.buffer);
  buffers.add(chunks.nodeEnds.buffer);
  buffers.add(chunks.landmarkEnds.buffer);
  buffers.add(chunks.groundEnds.buffer);
  buffers.add(chunks.nodes.spanU.buffer);
  buffers.add(chunks.nodes.spanV.buffer);
  buffers.add(chunks.nodes.entityIndex.buffer);
  buffers.add(chunks.nodes.fragmentIndex.buffer);
  buffers.add(chunks.nodes.u.buffer);
  buffers.add(chunks.nodes.v.buffer);
  buffers.add(chunks.nodes.baseZ.buffer);
  buffers.add(chunks.nodes.heightEnvelope.buffer);
  buffers.add(chunks.landmarks.spanU.buffer);
  buffers.add(chunks.landmarks.spanV.buffer);
  buffers.add(chunks.landmarks.entityIndex.buffer);
  buffers.add(chunks.landmarks.fragmentIndex.buffer);
  buffers.add(chunks.landmarks.u.buffer);
  buffers.add(chunks.landmarks.v.buffer);
  buffers.add(chunks.landmarks.baseZ.buffer);
  buffers.add(chunks.landmarks.heightEnvelope.buffer);
  buffers.add(chunks.ground.fragmentIndex.buffer);
  buffers.add(chunks.ground.minU.buffer);
  buffers.add(chunks.ground.minV.buffer);
  buffers.add(chunks.ground.maxU.buffer);
  buffers.add(chunks.ground.maxV.buffer);
  buffers.add(model.regionByFragment.buffer);
  buffers.add(model.regionByRank.buffer);
  buffers.add(model.cells.values.buffer);
  buffers.add(model.cells.runs.buffer);
  return [...buffers];
}

function cloneOverviewIndex(ov: OverviewIndex): OverviewIndex {
  const copies = new Map<ArrayBuffer, ArrayBuffer>();
  const copyBuf = (buf: ArrayBuffer): ArrayBuffer => {
    let copy = copies.get(buf);
    if (!copy) {
      copy = buf.slice(0);
      copies.set(buf, copy);
    }
    return copy;
  };
  return {
    dimensions: ov.dimensions,
    boxes: new Float64Array(copyBuf(ov.boxes.buffer), ov.boxes.byteOffset, ov.boxes.length),
    indices: new Uint32Array(copyBuf(ov.indices.buffer), ov.indices.byteOffset, ov.indices.length),
    refs: new Uint32Array(copyBuf(ov.refs.buffer), ov.refs.byteOffset, ov.refs.length),
    levels: new Uint32Array(copyBuf(ov.levels.buffer), ov.levels.byteOffset, ov.levels.length),
  };
}

/** Cooperative wire encoder for complete deliveries; clones only buffers shared with delivery when requested. */
export function* toWireCompleteSteps(
  delivery: CompleteDelivery | Extract<ColumnarDelivery, { phase: 'complete' }>,
  cloneShared = false,
): Generator<void, WireComplete> {
  const { schemaVersion, geometryRevision, origin, fragments, chunks, corridorIds, corridorSpans } =
    delivery.snapshot;
  check(
    corridorIds.length === 0 && corridorSpans.startU.length === 0,
    'Unexpected corridors in progressive snapshot',
  );
  let owners: Uint32Array<ArrayBuffer>;
  const rows = new Array<WireFragment>(fragments.length);
  if ('fragmentOwners' in delivery) {
    owners = cloneShared ? delivery.fragmentOwners.slice() : delivery.fragmentOwners;
    for (let i = 0; i < fragments.length; i++) {
      if (i && !(i & 1023)) {
        yield;
      }
      rows[i] = encodeFragment(fragments[i]!, cloneShared);
    }
  } else {
    // Placement order can differ from container source order.
    const ranks = new Map<string, number>();
    const containers = delivery.snapshot.containers;
    for (let i = 0; i < containers.length; i++) {
      if (i && !(i & 4095)) {
        yield;
      }
      ranks.set(containers[i]!.id, i);
    }
    owners = new Uint32Array(fragments.length);
    for (let i = 0; i < fragments.length; i++) {
      if (i && !(i & 1023)) {
        yield;
      }
      const fragment = fragments[i]!;
      const rank = ranks.get(fragment.logicalContainerId);
      check(rank !== undefined, 'Unknown fragment owner');
      owners[i] = rank;
      rows[i] = encodeFragment(fragment, cloneShared);
    }
  }
  const cells: SummaryCell[] = [];
  const cellRank = shared((cell: SummaryCell) => cells.push(cell) - 1);
  const cellRanks = shared((list: readonly SummaryCell[]) => list.map(cellRank));
  const peak = shared((p: SummaryPeak) => encodePeak(p, cloneShared));
  const srcRegions = delivery.model.regions;
  const regions = new Array<WireRegion & { readonly cells: readonly number[] }>(srcRegions.length);
  for (let i = 0; i < srcRegions.length; i++) {
    if (i && !(i & 255)) {
      yield;
    }
    const region = srcRegions[i]!;
    regions[i] = {
      ...encodeRegion(region, cloneShared),
      peak: region.peak && peak(region.peak),
      cells: cellRanks(region.cells),
    };
  }
  const encodedChunks = yield* encodeWireChunksSteps(chunks, cloneShared);
  const encodedCells = yield* encodeCellsSteps(cells);
  return {
    phase: 'complete',
    index: cloneShared
      ? {
          schemaVersion: delivery.index.schemaVersion,
          geometryRevision: delivery.index.geometryRevision,
          chunkCount: delivery.index.chunkCount,
          fragmentCount: delivery.index.fragmentCount,
          entityCount: delivery.index.entityCount,
          buffer: delivery.index.buffer.slice(0),
        }
      : delivery.index,
    overviewIndex: cloneShared
      ? cloneOverviewIndex(delivery.overviewIndex)
      : delivery.overviewIndex,
    snapshot: {
      schemaVersion,
      geometryRevision,
      origin: cloneShared ? { u: origin.u, v: origin.v } : origin,
      fragments: { owners, rows },
      chunks: encodedChunks,
    },
    model: {
      root: delivery.model.root,
      regionByRank: cloneShared ? delivery.model.regionByRank.slice() : delivery.model.regionByRank,
      regionByFragment: cloneShared
        ? delivery.model.regionByFragment.slice()
        : delivery.model.regionByFragment,
      regions,
      cells: encodedCells,
    },
  };
}

/** Only geometry, summaries and indices travel back. Each table uses source
 * ranks, so the receiver already has its authorized copy of the input. */
export function toWire(delivery: GraphDelivery | ColumnarDelivery): WireDelivery {
  if (delivery.phase === 'overview') {
    const { phase, root, overviewIndex, members, coverageChecksum } = delivery;
    return {
      phase,
      root: {
        ...encodeRegion(root),
        fragment: encodeFragment(root.fragment),
        peak: root.peak && encodePeak(root.peak),
        cells: encodeCells(root.cells),
      },
      overviewIndex,
      members,
      coverageChecksum,
    };
  }
  return drain(toWireCompleteSteps(delivery, false));
}

function decodePeak(input: LayoutGraph, peak: WirePeak, fragments?: PackedFragment[]): SummaryPeak {
  check(
    isPlainObject(peak) &&
      !('id' in peak || 'containerId' in peak || 'fragmentId' in peak || 'landmarkKind' in peak),
    'Invalid summary peak reference',
  );
  return hydratePeak(input, peak, fragments);
}

function decodeFragment(
  row: WireFragment,
  { id, parentId, ports = EMPTY_PORTS }: LayoutGraph['containers'][number],
): PackedFragment {
  check(
    isPlainObject(row) &&
      !(
        'ports' in row ||
        'role' in row ||
        'fragmentId' in row ||
        'logicalContainerId' in row ||
        'spatialHostId' in row
      ),
    'Unexpected fragment record',
  );
  return {
    fragmentId: 'p:' + id,
    logicalContainerId: id,
    role: 'primary',
    spatialHostId: parentId ?? id,
    u: row.u,
    v: row.v,
    spanU: row.spanU,
    spanV: row.spanV,
    ports,
    bounds: row.bounds,
  };
}

export function* fromWire(
  delivery: WireDelivery,
  input: LayoutGraph,
): Generator<void, GraphDelivery> {
  check(isPlainObject(delivery), 'Invalid layout delivery');
  const budget = new ReadBudget();
  if (delivery.phase === 'overview') {
    const { root } = delivery;
    check(
      isPlainObject(root) && !('peak' in delivery || 'id' in root || 'unloaded' in root),
      'Unexpected overview record',
    );
    for (const owner of input.containers) {
      if (budget.spent()) {
        yield;
      }
      if (owner.parentId === null) {
        const { id, ports } = owner;
        const fragment = decodeFragment(root.fragment, {
          id,
          parentId: null,
          ports: ports ? yield* readPortSteps(ports, id, budget) : EMPTY_PORTS,
        });
        check(
          isPlainObject(root.bounds) &&
            root.bounds.minU === fragment.bounds.minU &&
            root.bounds.minV === fragment.bounds.minV &&
            root.bounds.minZ === fragment.bounds.minZ &&
            root.bounds.maxU === fragment.bounds.maxU &&
            root.bounds.maxV === fragment.bounds.maxV &&
            root.bounds.maxHeightZ === fragment.bounds.maxHeightZ,
          'Mismatched overview root bounds',
        );
        const cells = yield* decodeCells(root.cells);
        const summary = root.peak === null ? null : decodePeak(input, root.peak);
        const peak = summary ? yield* copyPeakRecord(input, summary.rank, budget) : null;
        return {
          phase: 'overview',
          root: {
            id,
            kind: root.kind,
            fragmentIndex: root.fragmentIndex,
            fragment,
            bounds: fragment.bounds,
            level: root.level,
            tileU: root.tileU,
            tileV: root.tileV,
            extent: root.extent,
            parent: root.parent,
            end: root.end,
            children: root.children,
            rows: root.rows,
            count: root.count,
            occupiedArea: root.occupiedArea,
            density: root.density,
            peak: summary,
            heightSum: root.heightSum,
            meanHeight: root.meanHeight,
            cells,
          },
          peak,
          overviewIndex: delivery.overviewIndex,
          members: delivery.members,
          coverageChecksum: delivery.coverageChecksum,
        };
      }
    }
    throw new RangeError('Missing overview root');
  }
  check(
    isPlainObject(delivery.snapshot) &&
      isPlainObject(delivery.snapshot.fragments) &&
      isPlainObject(delivery.model),
    'Invalid complete delivery',
  );
  const { owners, rows } = delivery.snapshot.fragments;
  const count = input.containers.length;
  const entityCount = input.nodes.length + input.landmarks.length;
  check(
    Array.isArray(rows) &&
      rows.length === count &&
      isTypedArrayWithLength(owners, 'Uint32Array', count) &&
      isAttachedArrayBuffer(typedArrayBuffer(owners)),
    'Invalid fragment table',
  );
  const seenOwners = new Uint8Array(count);
  const fragments: PackedFragment[] = [];
  for (let i = 0; i < count; i++) {
    if (budget.spent()) {
      yield;
    }
    const rank = owners[i]!;
    check(rank < count && !seenOwners[rank], 'Invalid fragment owner rank');
    seenOwners[rank] = 1;
    fragments.push(decodeFragment(readRow(rows, i, 'fragments'), input.containers[rank]!));
  }
  const chunks = yield* decodeWireChunks(delivery.snapshot.chunks);
  const { root, regionByRank, regionByFragment } = delivery.model;
  check(
    Array.isArray(delivery.model.regions) &&
      delivery.model.regions.length > 0 &&
      delivery.model.regions.length <= 2 * (count + entityCount),
    'Invalid summary table',
  );
  const cells = yield* decodeCells(delivery.model.cells);
  const regions: SummaryRegion[] = [];
  const cellLists = new Map<readonly number[], SummaryCell[]>();
  const restorePeak = shared((value: WirePeak) => decodePeak(input, value, fragments));
  for (const region of delivery.model.regions) {
    if (regions.length && !(regions.length % 256)) {
      yield;
    }
    check(isPlainObject(region), 'Invalid summary region');
    const { fragmentIndex } = region;
    check(
      isRank(fragmentIndex, count) &&
        !('id' in region || 'fragment' in region || 'unloaded' in region),
      'Invalid summary fragment reference',
    );
    const fragment = fragments[fragmentIndex]!;
    const { cells: ranks, peak } = region;
    const size = tableSize(ranks, 'summary cell ranks');
    check(size <= cells.length, 'Summary cell rank table exceeds decoded cell count');
    check(size <= FAR_GRID_SIDE * FAR_GRID_SIDE, 'Invalid summary grid cell');
    let references = cellLists.get(ranks);
    if (!references) {
      references = new Array<SummaryCell>(size);
      for (let i = 0; i < size; i++) {
        if (budget.spent()) {
          yield;
        }
        const index = ranks[i]!;
        check(isRank(index, cells.length), 'Invalid summary cell rank');
        references[i] = cells[index]!;
      }
      cellLists.set(ranks, references);
    }
    let bounds = region.bounds;
    check(isPlainObject(bounds), 'Invalid summary bounds');
    if (region.kind === 'primary') {
      check(
        bounds.minU === fragment.bounds.minU &&
          bounds.minV === fragment.bounds.minV &&
          bounds.minZ === fragment.bounds.minZ &&
          bounds.maxU === fragment.bounds.maxU &&
          bounds.maxV === fragment.bounds.maxV &&
          bounds.maxHeightZ === fragment.bounds.maxHeightZ,
        'Mismatched primary summary bounds',
      );
      bounds = fragment.bounds;
    }
    regions.push({
      id: fragment.logicalContainerId,
      kind: region.kind,
      fragmentIndex,
      fragment,
      bounds,
      level: region.level,
      tileU: region.tileU,
      tileV: region.tileV,
      extent: region.extent,
      parent: region.parent,
      end: region.end,
      children: region.children,
      rows: region.rows,
      count: region.count,
      occupiedArea: region.occupiedArea,
      density: region.density,
      peak: peak === null ? null : restorePeak(peak),
      heightSum: region.heightSum,
      meanHeight: region.meanHeight,
      cells: references,
    });
  }
  check(
    isPlainObject(delivery.snapshot.origin) &&
      Number.isFinite(delivery.snapshot.origin.u) &&
      Number.isFinite(delivery.snapshot.origin.v),
    'Invalid complete delivery',
  );
  const model = { root, regionByRank, regionByFragment, regions };
  const sourceTables = yield* hydrateSourceTables(input, budget);
  return {
    phase: 'complete',
    index: delivery.index,
    overviewIndex: delivery.overviewIndex,
    model,
    snapshot: {
      schemaVersion: delivery.snapshot.schemaVersion,
      geometryRevision: delivery.snapshot.geometryRevision,
      origin: { u: delivery.snapshot.origin.u, v: delivery.snapshot.origin.v },
      fragments,
      chunks,
      corridorIds: [],
      corridorSpans: pathSpanColumns(new Uint32Array(1), []),
      ...sourceTables,
    },
  };
}
