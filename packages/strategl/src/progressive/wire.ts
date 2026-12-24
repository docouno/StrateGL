import {
  check,
  isAttachedArrayBuffer,
  isPlainObject,
  isTypedArray,
  isTypedArrayWithLength,
  typedArrayBuffer,
  typedArrayByteOffset,
  typedArrayLength,
} from '../guards.js';
import {
  packGroundPool,
  packObjectPool,
  pathSpanColumns,
  readGeometryColumns,
  readObjectColumns,
  sectionColumnPool,
  type GroundColumns,
  type MutableObjectColumns,
  type ObjectColumns,
} from '../layout/columns.js';
import type { LayoutGraph } from '../layout/model.js';
import type { OverviewIndex } from '../layout/overview-index.js';
import {
  SNAPSHOT_VERSION,
  type Chunk,
  type PackedFragment,
  type SceneSnapshot,
} from '../layout/snapshot.js';
import type { SpatialIndex } from '../layout/spatial-index.js';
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
  VerifiedGraphDelivery,
  VerifiedOverviewDelivery,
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

export interface WireOverview extends Omit<VerifiedOverviewDelivery, 'root' | 'peak'> {
  readonly root: WireRegion & { fragment: WireFragment; cells: CellTable };
}

export interface WireComplete extends Omit<CompleteDelivery, 'snapshot' | 'model'> {
  readonly snapshot: Omit<
    SceneSnapshot,
    | keyof LayoutGraph
    | 'leaves'
    | 'branches'
    | 'edgeSpans'
    | 'fragments'
    | 'chunks'
    | 'corridorIds'
    | 'corridorSpans'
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

/** Progressive deliveries carry geometry only. Never discard local topology on decode. */
export function readWireHeader(
  snapshot: WireComplete['snapshot'],
): Pick<SceneSnapshot, 'schemaVersion' | 'geometryRevision' | 'origin'> {
  const { schemaVersion, geometryRevision, origin } = snapshot;
  check(
    schemaVersion === SNAPSHOT_VERSION && !('branches' in snapshot || 'leaves' in snapshot),
    'Invalid progressive snapshot schema',
  );
  return { schemaVersion, geometryRevision, origin };
}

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
  const nodes = packObjectPool(
    chunks.length,
    (i) => chunks[i]!.nodes,
    nodeEnds,
    totalNodes,
    cloneShared,
  );
  yield;
  const landmarks = packObjectPool(
    chunks.length,
    (i) => chunks[i]!.landmarks,
    landmarkEnds,
    totalLandmarks,
    cloneShared,
  );
  const ground = packGroundPool(
    chunks.length,
    (i) => chunks[i]!.ground,
    groundEnds,
    totalGround,
    cloneShared,
  );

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

function cleanF64(
  view: Float64Array,
  start = 0,
  end = typedArrayLength(view),
): Float64Array<ArrayBuffer> {
  return new Float64Array(
    typedArrayBuffer(view),
    typedArrayByteOffset(view) + start * 8,
    end - start,
  );
}

function cleanF32(
  view: Float32Array,
  start = 0,
  end = typedArrayLength(view),
): Float32Array<ArrayBuffer> {
  return new Float32Array(
    typedArrayBuffer(view),
    typedArrayByteOffset(view) + start * 4,
    end - start,
  );
}

function cleanU32(
  view: Uint32Array,
  start = 0,
  end = typedArrayLength(view),
): Uint32Array<ArrayBuffer> {
  return new Uint32Array(
    typedArrayBuffer(view),
    typedArrayByteOffset(view) + start * 4,
    end - start,
  );
}

function cleanI32(
  view: Int32Array,
  start = 0,
  end = typedArrayLength(view),
): Int32Array<ArrayBuffer> {
  return new Int32Array(
    typedArrayBuffer(view),
    typedArrayByteOffset(view) + start * 4,
    end - start,
  );
}

function projectOverviewIndex(raw: OverviewIndex): OverviewIndex {
  check(isPlainObject(raw), 'Invalid overview index sections');
  const { dimensions, boxes, indices, levels, refs } = raw;
  check(
    !('chunkCount' in raw) &&
      dimensions === 3 &&
      isTypedArray(boxes, 'Float64Array') &&
      isAttachedArrayBuffer(typedArrayBuffer(boxes)) &&
      isTypedArray(indices, 'Uint32Array') &&
      isAttachedArrayBuffer(typedArrayBuffer(indices)) &&
      isTypedArray(levels, 'Uint32Array') &&
      isAttachedArrayBuffer(typedArrayBuffer(levels)) &&
      isTypedArray(refs, 'Uint32Array') &&
      isAttachedArrayBuffer(typedArrayBuffer(refs)),
    'Invalid overview index sections',
  );
  return {
    dimensions: 3,
    boxes: cleanF64(boxes),
    indices: cleanU32(indices),
    levels: cleanU32(levels),
    refs: cleanU32(refs),
  };
}

function projectSpatialIndex(raw: SpatialIndex): SpatialIndex {
  check(isPlainObject(raw), 'Invalid spatial index');
  const { schemaVersion, geometryRevision, chunkCount, fragmentCount, entityCount, buffer } = raw;
  check(isAttachedArrayBuffer(buffer), 'Invalid spatial index');
  return {
    schemaVersion,
    geometryRevision,
    chunkCount,
    fragmentCount,
    entityCount,
    buffer,
  };
}

function sliceObjects(cols: ObjectColumns, start: number, end: number): ObjectColumns {
  return {
    spanU: cleanF64(cols.spanU, start, end),
    spanV: cleanF64(cols.spanV, start, end),
    entityIndex: cleanU32(cols.entityIndex, start, end),
    fragmentIndex: cleanU32(cols.fragmentIndex, start, end),
    u: cleanF32(cols.u, start, end),
    v: cleanF32(cols.v, start, end),
    baseZ: cleanF32(cols.baseZ, start, end),
    heightEnvelope: cleanF32(cols.heightEnvelope, start, end),
  };
}

function sliceGround(cols: GroundColumns, start: number, end: number): GroundColumns {
  return {
    fragmentIndex: cleanU32(cols.fragmentIndex, start, end),
    minU: cleanF32(cols.minU, start, end),
    minV: cleanF32(cols.minV, start, end),
    maxU: cleanF32(cols.maxU, start, end),
    maxV: cleanF32(cols.maxV, start, end),
  };
}

function* decodeWireChunks(wire: WireChunks): Generator<void, Chunk[]> {
  check(isPlainObject(wire), 'Invalid chunk table');
  const {
    count,
    cellUV: rawCellUV,
    bounds: rawBounds,
    origins: rawOrigins,
    nodeEnds: rawNodeEnds,
    landmarkEnds: rawLandmarkEnds,
    groundEnds: rawGroundEnds,
    nodes: rawNodes,
    landmarks: rawLandmarks,
    ground: rawGround,
  } = wire;
  const nodeCols = {} as MutableObjectColumns;
  const landmarkCols = {} as MutableObjectColumns;
  check(
    Number.isSafeInteger(count) &&
      count >= 0 &&
      count <= 0xffff_ffff &&
      isTypedArrayWithLength(rawCellUV, 'Float64Array', count * 2) &&
      isAttachedArrayBuffer(typedArrayBuffer(rawCellUV)) &&
      isTypedArrayWithLength(rawBounds, 'Float64Array', count * 6) &&
      isAttachedArrayBuffer(typedArrayBuffer(rawBounds)) &&
      isTypedArrayWithLength(rawOrigins, 'Float64Array', count * 3) &&
      isAttachedArrayBuffer(typedArrayBuffer(rawOrigins)) &&
      isTypedArrayWithLength(rawNodeEnds, 'Uint32Array', count) &&
      isAttachedArrayBuffer(typedArrayBuffer(rawNodeEnds)) &&
      isTypedArrayWithLength(rawLandmarkEnds, 'Uint32Array', count) &&
      isAttachedArrayBuffer(typedArrayBuffer(rawLandmarkEnds)) &&
      isTypedArrayWithLength(rawGroundEnds, 'Uint32Array', count) &&
      isAttachedArrayBuffer(typedArrayBuffer(rawGroundEnds)) &&
      isPlainObject(rawNodes) &&
      isPlainObject(rawLandmarks) &&
      readObjectColumns(rawNodes, null, nodeCols) !== false &&
      readObjectColumns(rawLandmarks, null, landmarkCols) !== false,
    'Invalid chunk columns',
  );
  const groundCols = readGeometryColumns(rawGround, 'ground', []);
  const cellUV = cleanF64(rawCellUV);
  const bounds = cleanF64(rawBounds);
  const origins = cleanF64(rawOrigins);
  const nodeEnds = cleanU32(rawNodeEnds);
  const landmarkEnds = cleanU32(rawLandmarkEnds);
  const groundEnds = cleanU32(rawGroundEnds);

  const totalNodes = typedArrayLength(nodeCols.entityIndex);
  const totalLandmarks = typedArrayLength(landmarkCols.entityIndex);
  const totalGround = typedArrayLength(groundCols.fragmentIndex);
  const emptyNodes = sliceObjects(nodeCols, 0, 0);
  const emptyLandmarks = sliceObjects(landmarkCols, 0, 0);
  const emptyGround = sliceGround(groundCols, 0, 0);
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
      origin: cleanF64(origins, 3 * i, 3 * i + 3),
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
      nodes: nodeEnd > nodeStart ? sliceObjects(nodeCols, nodeStart, nodeEnd) : emptyNodes,
      landmarks:
        landmarkEnd > landmarkStart
          ? sliceObjects(landmarkCols, landmarkStart, landmarkEnd)
          : emptyLandmarks,
      ground:
        groundEnd > groundStart ? sliceGround(groundCols, groundStart, groundEnd) : emptyGround,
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
    boxes: new Float64Array(
      copyBuf(typedArrayBuffer(ov.boxes)),
      typedArrayByteOffset(ov.boxes),
      typedArrayLength(ov.boxes),
    ),
    indices: new Uint32Array(
      copyBuf(typedArrayBuffer(ov.indices)),
      typedArrayByteOffset(ov.indices),
      typedArrayLength(ov.indices),
    ),
    refs: new Uint32Array(
      copyBuf(typedArrayBuffer(ov.refs)),
      typedArrayByteOffset(ov.refs),
      typedArrayLength(ov.refs),
    ),
    levels: new Uint32Array(
      copyBuf(typedArrayBuffer(ov.levels)),
      typedArrayByteOffset(ov.levels),
      typedArrayLength(ov.levels),
    ),
  };
}

/** Cooperative wire encoder for complete deliveries; clones only buffers shared with delivery when requested. */
export function* toWireCompleteSteps(
  delivery: CompleteDelivery | Extract<ColumnarDelivery, { phase: 'complete' }>,
  cloneShared = false,
): Generator<void, WireComplete> {
  const {
    schemaVersion,
    geometryRevision,
    origin,
    fragments,
    chunks,
    leaves,
    branches,
    corridorIds,
    corridorSpans,
  } = delivery.snapshot;
  check(
    schemaVersion === SNAPSHOT_VERSION &&
      Array.isArray(leaves) &&
      leaves.length === 0 &&
      Array.isArray(branches) &&
      branches.length === 0,
    'Invalid progressive snapshot schema',
  );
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
export function toWire(delivery: VerifiedGraphDelivery | ColumnarDelivery): WireDelivery {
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

function projectBounds(raw: PackedFragment['bounds'], message: string): PackedFragment['bounds'] {
  check(isPlainObject(raw), message);
  const { minU, minV, minZ, maxU, maxV, maxHeightZ } = raw;
  return { minU, minV, minZ, maxU, maxV, maxHeightZ };
}

function decodeFragment(
  row: WireFragment,
  { id, parentId, ports = EMPTY_PORTS }: LayoutGraph['containers'][number],
): PackedFragment {
  check(isPlainObject(row) && !('ports' in row), 'Unexpected fragment record');
  const { u, v, spanU, spanV, bounds } = row;
  return {
    fragmentId: 'p:' + id,
    logicalContainerId: id,
    role: 'primary',
    spatialHostId: parentId ?? id,
    u,
    v,
    spanU,
    spanV,
    ports,
    bounds: projectBounds(bounds, 'Invalid graph fragment bounds'),
  };
}

export function* fromWire(
  delivery: WireDelivery,
  input: LayoutGraph,
): Generator<void, VerifiedGraphDelivery> {
  check(isPlainObject(delivery), 'Invalid layout delivery');
  const budget = new ReadBudget();
  const { phase } = delivery;
  if (phase === 'overview') {
    const {
      root: rawRoot,
      overviewIndex: rawOverviewIndex,
      members: rawMembers,
      coverageChecksum,
    } = delivery as WireOverview;
    check(
      isPlainObject(rawRoot) &&
        !('peak' in delivery || 'unloaded' in rawRoot) &&
        isTypedArray(rawMembers, 'Uint32Array') &&
        isAttachedArrayBuffer(typedArrayBuffer(rawMembers)),
      'Unexpected overview record',
    );
    const overviewIndex = projectOverviewIndex(rawOverviewIndex);
    const members = cleanU32(rawMembers);
    const {
      fragment: rawFragment,
      bounds: rawBounds,
      cells: rawCells,
      peak: rawPeak,
      kind,
      fragmentIndex,
      level,
      tileU,
      tileV,
      extent,
      parent,
      end,
      children: rawChildren,
      rows: rawRows,
      count,
      occupiedArea,
      density,
      heightSum,
      meanHeight,
    } = rawRoot;
    check(
      Array.isArray(rawChildren) &&
        rawChildren.length === 0 &&
        Array.isArray(rawRows) &&
        rawRows.length === 0,
      'Invalid overview members',
    );
    for (let i = 0; i < input.containers.length; i++) {
      if (budget.spent()) {
        yield;
      }
      const owner = readRow(input.containers, i, 'containers');
      if (owner.parentId === null) {
        const { id, ports } = owner;
        const fragment = decodeFragment(rawFragment, {
          id,
          parentId: null,
          ports: ports ? yield* readPortSteps(ports, id, budget) : EMPTY_PORTS,
        });
        const rootBounds = projectBounds(rawBounds, 'Mismatched overview root bounds');
        check(
          rootBounds.minU === fragment.bounds.minU &&
            rootBounds.minV === fragment.bounds.minV &&
            rootBounds.minZ === fragment.bounds.minZ &&
            rootBounds.maxU === fragment.bounds.maxU &&
            rootBounds.maxV === fragment.bounds.maxV &&
            rootBounds.maxHeightZ === fragment.bounds.maxHeightZ,
          'Mismatched overview root bounds',
        );
        const cells = yield* decodeCells(rawCells, FAR_GRID_SIDE * FAR_GRID_SIDE);
        const summary = rawPeak === null ? null : hydratePeak(input, rawPeak);
        const peak = summary ? yield* copyPeakRecord(input, summary.rank, budget) : null;
        return {
          phase: 'overview',
          root: {
            id,
            kind,
            fragmentIndex,
            fragment,
            bounds: fragment.bounds,
            level,
            tileU,
            tileV,
            extent,
            parent,
            end,
            children: [],
            rows: [],
            count,
            occupiedArea,
            density,
            peak: summary,
            heightSum,
            meanHeight,
            cells,
          },
          peak,
          overviewIndex,
          members,
          coverageChecksum,
        };
      }
    }
    throw new RangeError('Missing overview root');
  }
  check(phase === 'complete', 'Invalid layout delivery');
  const {
    snapshot: rawSnapshot,
    model: rawModel,
    index: rawIndex,
    overviewIndex: rawOverviewIndex,
  } = delivery as WireComplete;
  check(isPlainObject(rawSnapshot) && isPlainObject(rawModel), 'Invalid complete delivery');
  const { schemaVersion, geometryRevision, origin: rawOrigin } = readWireHeader(rawSnapshot);
  const { fragments: rawFragments, chunks: rawChunks } = rawSnapshot;
  check(isPlainObject(rawFragments) && isPlainObject(rawOrigin), 'Invalid complete delivery');
  const originU = rawOrigin.u;
  const originV = rawOrigin.v;
  check(Number.isFinite(originU) && Number.isFinite(originV), 'Invalid complete delivery');
  const { owners: rawOwners, rows } = rawFragments;
  const count = input.containers.length;
  const entityCount = input.nodes.length + input.landmarks.length;
  check(
    Array.isArray(rows) &&
      rows.length === count &&
      isTypedArrayWithLength(rawOwners, 'Uint32Array', count) &&
      isAttachedArrayBuffer(typedArrayBuffer(rawOwners)),
    'Invalid fragment table',
  );
  const owners = cleanU32(rawOwners);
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
  const chunks = yield* decodeWireChunks(rawChunks);
  const {
    root,
    regionByRank: rawRegionByRank,
    regionByFragment: rawRegionByFragment,
    regions: rawRegions,
    cells: rawCells,
  } = rawModel;
  check(
    isTypedArrayWithLength(rawRegionByRank, 'Int32Array', entityCount) &&
      isAttachedArrayBuffer(typedArrayBuffer(rawRegionByRank)) &&
      isTypedArrayWithLength(rawRegionByFragment, 'Int32Array', count) &&
      isAttachedArrayBuffer(typedArrayBuffer(rawRegionByFragment)),
    'Invalid graph hierarchy',
  );
  const regionByRank = cleanI32(rawRegionByRank);
  const regionByFragment = cleanI32(rawRegionByFragment);
  const index = projectSpatialIndex(rawIndex);
  const overviewIndex = projectOverviewIndex(rawOverviewIndex);
  check(Array.isArray(rawRegions), 'Invalid summary table');
  const regionCount = rawRegions.length;
  check(regionCount > 0 && regionCount <= 2 * (count + entityCount), 'Invalid summary table');
  const cells = yield* decodeCells(rawCells, regionCount * FAR_GRID_SIDE * FAR_GRID_SIDE);
  const regions: SummaryRegion[] = new Array<SummaryRegion>(regionCount);
  const cellLists = new Map<readonly number[], SummaryCell[]>();
  const restorePeak = shared((value: WirePeak) => hydratePeak(input, value, fragments));
  let totalChildren = 0;
  let totalRows = 0;
  for (let r = 0; r < regionCount; r++) {
    if (r && !(r % 256)) {
      yield;
    }
    const region = readRow(rawRegions, r, 'regions');
    check(isPlainObject(region), 'Invalid summary region');
    const {
      kind,
      fragmentIndex,
      bounds: rawRegionBounds,
      level,
      tileU,
      tileV,
      extent,
      parent,
      end,
      children: rawChildren,
      rows: rawRows,
      count: regionEntityCount,
      occupiedArea,
      density,
      peak,
      heightSum,
      meanHeight,
      cells: ranks,
    } = region;
    check(
      isRank(fragmentIndex, count) && !('unloaded' in region),
      'Invalid summary fragment reference',
    );
    const fragment = fragments[fragmentIndex]!;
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
        const cellIndex = ranks[i]!;
        check(isRank(cellIndex, cells.length), 'Invalid summary cell rank');
        references[i] = cells[cellIndex]!;
      }
      cellLists.set(ranks, references);
    }
    const childCount = tableSize(rawChildren, 'summary children');
    check(childCount <= regionCount - totalChildren, 'Invalid summary region');
    totalChildren += childCount;
    const children = new Array<number>(childCount);
    for (let i = 0; i < childCount; i++) {
      if (budget.spent()) {
        yield;
      }
      const value = rawChildren[i];
      check(value !== undefined || Object.hasOwn(rawChildren, i), 'Invalid summary region');
      children[i] = value!;
    }
    const rowCount = tableSize(rawRows, 'summary rows');
    check(rowCount <= entityCount - totalRows, 'Invalid summary region');
    totalRows += rowCount;
    const regionRows = new Array<number>(rowCount);
    for (let i = 0; i < rowCount; i++) {
      if (budget.spent()) {
        yield;
      }
      const value = rawRows[i];
      check(value !== undefined || Object.hasOwn(rawRows, i), 'Invalid summary region');
      regionRows[i] = value!;
    }
    let bounds = projectBounds(rawRegionBounds, 'Invalid summary bounds');
    if (kind === 'primary') {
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
    regions[r] = {
      id: fragment.logicalContainerId,
      kind,
      fragmentIndex,
      fragment,
      bounds,
      level,
      tileU,
      tileV,
      extent,
      parent,
      end,
      children,
      rows: regionRows,
      count: regionEntityCount,
      occupiedArea,
      density,
      peak: peak === null ? null : restorePeak(peak),
      heightSum,
      meanHeight,
      cells: references,
    };
  }
  const model = { root, regionByRank, regionByFragment, regions };
  const sourceTables = yield* hydrateSourceTables(input, budget);
  return {
    phase: 'complete',
    index,
    overviewIndex,
    model,
    snapshot: {
      schemaVersion,
      geometryRevision,
      origin: { u: originU, v: originV },
      fragments,
      chunks,
      leaves: [],
      branches: [],
      corridorIds: [],
      corridorSpans: pathSpanColumns(new Uint32Array(1), []),
      ...sourceTables,
    },
  };
}
