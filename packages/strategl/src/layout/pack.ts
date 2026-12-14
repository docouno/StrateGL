import { drain } from './steps.js';
import { checkChunkCount } from './chunk-count.js';
import {
  groundColumnPool,
  objectColumnPool,
  pathSpanColumns,
  sectionColumnPool,
} from './columns.js';
import type { GroundRow, ObjectRow, SectionRow } from './columns.js';
import {
  boundary,
  cellAt,
  checkOrigin,
  groundAxisRange,
  local,
  positiveEnd,
  readSlice,
  type AxisRange,
} from './grid.js';
import type { LayoutPlanCore } from './layout-graph.js';
import type { EdgeEnd, PlacedScene, Port } from './model.js';
import { packPathSpans, pathParameter, preparePath, type PathSegment } from './path.js';
import { f64AddUp, froundUp } from './round-bounds.js';
import { stableSort } from './summary-sort.js';
import {
  SNAPSHOT_VERSION,
  type Bounds,
  type Chunk,
  type PackedFragment,
  type SceneSnapshot,
} from './snapshot.js';
import type { MutableBounds } from './validate-snapshot.js';
import {
  checkId,
  checkPort,
  emptyBounds,
  forEachRow,
  indexScene,
  isDistinctSpan,
  ReadBudget,
  readFootprint,
  uint32,
  verticalExtent,
} from './validation.js';
import { assignSlots, createAssignScratch } from './weighted-order.js';

interface DraftChunk {
  cellU: number;
  cellV: number;
  originU: number;
  originV: number;
  bounds: MutableBounds;
  nodes: ObjectRow[];
  landmarks: ObjectRow[];
  ground: GroundRow[];
  corridors: SectionRow[];
  edges: SectionRow[];
}

function include(bounds: MutableBounds, u: number, v: number, z: number): void {
  bounds.minU = Math.min(bounds.minU, u);
  bounds.minV = Math.min(bounds.minV, v);
  bounds.minZ = Math.min(bounds.minZ, z);
  bounds.maxU = Math.max(bounds.maxU, u);
  bounds.maxV = Math.max(bounds.maxV, v);
  bounds.maxHeightZ = Math.max(bounds.maxHeightZ, z);
}

function union(target: MutableBounds, source: Bounds): void {
  include(target, source.minU, source.minV, source.minZ);
  include(target, source.maxU, source.maxV, source.maxHeightZ);
}

export interface PackOptions {
  readonly geometryRevision?: number;
}

export function packScene(scene: PlacedScene, options?: PackOptions): SceneSnapshot {
  return drain(packSceneSteps(scene, options));
}

export function* packSceneSteps(
  scene: PlacedScene,
  { geometryRevision = 0 }: PackOptions = {},
): Generator<void, SceneSnapshot> {
  if (!Number.isSafeInteger(geometryRevision) || geometryRevision < 0) {
    throw new Error('Invalid geometryRevision');
  }
  const { u: gridU, v: gridV } = scene.origin;
  const origin = { u: gridU, v: gridV };
  checkOrigin(origin);
  const index = yield* indexScene(scene);
  const drafts: DraftChunk[] = [];
  const columns = new Map<number, Map<number, DraftChunk>>();

  function chunkAt(cellU: number, cellV: number): DraftChunk {
    let column = columns.get(cellU);
    if (!column) {
      column = new Map();
      columns.set(cellU, column);
    }
    let chunk = column.get(cellV);
    if (!chunk) {
      chunk = {
        cellU,
        cellV,
        originU: boundary(origin.u, cellU),
        originV: boundary(origin.v, cellV),
        bounds: emptyBounds(),
        nodes: [],
        landmarks: [],
        ground: [],
        corridors: [],
        edges: [],
      };
      column.set(cellV, chunk);
      drafts.push(chunk);
    }
    return chunk;
  }

  const { fragments, edges } = index;
  const budget = new ReadBudget();

  // Check all ranges and path ordinals before a large ground or path expands into cells.
  const ground: { us: AxisRange; vs: AxisRange }[] = [];
  for (const f of fragments) {
    if (budget.spent()) {
      yield;
    }
    const us = groundAxisRange(origin.u, f.u, positiveEnd(f.u, f.spanU, 'ground width'));
    const vs = groundAxisRange(origin.v, f.v, positiveEnd(f.v, f.spanV, 'ground depth'));
    // A ground rectangle needs one distinct output chunk per covered cell.
    uint32((us.last - us.first + 1) * (vs.last - vs.first + 1), 'ground chunk count');
    ground.push({ us, vs });
  }
  function checkRouteEnd(id: string, end: EdgeEnd, u: number, v: number): void {
    const { entityId, portId } = end;
    if (portId === undefined) {
      return;
    }
    const port = index.ports.get(entityId)?.get(portId);
    const base = index.placements.get(entityId) ?? fragments[index.primary.get(entityId)!]!;
    if (!port || u !== base.u + port.u || v !== base.v + port.v) {
      throw new Error(`Route ${id} misses port ${entityId}/${portId}`);
    }
  }
  const paths: { kind: 'corridors' | 'edges'; pathIndex: number; segments: PathSegment[] }[] = [];
  const corridorIds = new Set<string>();
  const corridorPaths: PathSegment[][] = [];
  const edgePaths = new Array<readonly PathSegment[]>(edges.length);
  forEachRow(scene.corridors, 'corridors', ({ id, points }, pathIndex) => {
    checkId(id, 'corridor.id');
    if (corridorIds.has(id)) {
      throw new Error(`Duplicate corridor: ${id}`);
    }
    corridorIds.add(id);
    const segments = preparePath(points, origin, id);
    corridorPaths.push(segments);
    paths.push({ kind: 'corridors', pathIndex, segments });
  });
  forEachRow(scene.routes, 'routes', ({ edgeId, points }) => {
    const pathIndex = index.edgeIndices.get(edgeId);
    if (pathIndex === undefined || edgePaths[pathIndex] !== undefined) {
      throw new Error(`Invalid route: ${edgeId}`);
    }
    const edge = edges[pathIndex]!;
    const segments = preparePath(points, origin, edgeId);
    const first = segments[0]!;
    const last = segments[segments.length - 1]!;
    checkRouteEnd(edgeId, edge.source, first.startU, first.startV);
    checkRouteEnd(edgeId, edge.target, last.endU, last.endV);
    edgePaths[pathIndex] = segments;
    paths.push({ kind: 'edges', pathIndex, segments });
  });
  const corridorSpans = packPathSpans(corridorPaths);
  const edgeSpans = packPathSpans(edgePaths);

  const size = { spanU: 1, spanV: 1 };
  for (let row = 0; row < index.sources.length; row++) {
    const kind = row < index.nodes.length ? 'nodes' : 'landmarks';
    const entityIndex = kind === 'nodes' ? row : row - index.nodes.length;
    if (!(entityIndex % 512)) {
      yield;
    }
    const { id, containerId, ports } = index[kind][entityIndex]!;
    const fragmentIndex = index.primary.get(containerId)!;
    const {
      u: worldU,
      v: worldV,
      baseZ: worldZ,
      heightEnvelope: height,
    } = index.placements.get(id)!;
    const source = index.sources[row]!;
    if (source.id !== id) {
      throw new Error(`Changed source identity for ${id}`);
    }
    readFootprint(source.footprint, id, size);
    const { spanU, spanV } = size;
    const endU = positiveEnd(worldU, spanU, 'footprint width');
    const endV = positiveEnd(worldV, spanV, 'footprint depth');
    const { top, baseZ, heightEnvelope, localTop } = verticalExtent(id, worldZ, height);
    const chunk = chunkAt(cellAt(worldU, origin.u), cellAt(worldV, origin.v));
    const ou = chunk.originU;
    const ov = chunk.originV;
    const u = local(worldU, ou);
    const v = local(worldV, ov);
    if (!isDistinctSpan(ou, u, spanU) || !isDistinctSpan(ov, v, spanV)) {
      throw new RangeError(`Collapsed footprint of ${id}`);
    }
    const localMaxZ = f64AddUp(baseZ, heightEnvelope);
    froundUp(localMaxZ);
    const bounds = emptyBounds();
    include(bounds, worldU, worldV, worldZ);
    include(bounds, endU, endV, top);
    include(bounds, ou + u, ov + v, baseZ);
    include(bounds, ou + u + spanU, ov + v + spanV, baseZ + heightEnvelope);
    include(bounds, ou + f64AddUp(u, spanU), ov + f64AddUp(v, spanV), localMaxZ);
    include(
      bounds,
      ou + Math.fround(u + Math.fround(spanU)),
      ov + Math.fround(v + Math.fround(spanV)),
      localTop,
    );
    for (const port of ports) {
      if (budget.spent()) {
        yield;
      }
      checkPort(port, spanU, spanV, id, height);
      include(bounds, worldU + port.u, worldV + port.v, worldZ + port.z);
      include(bounds, ou + u + port.u, ov + v + port.v, baseZ + port.z);
    }
    union(chunk.bounds, bounds);
    union(fragments[fragmentIndex]!.bounds, bounds);
    chunk[kind].push({ entityIndex, fragmentIndex, u, v, baseZ, heightEnvelope, spanU, spanV });
  }

  yield* checkChunkCount(function* (add) {
    for (const c of drafts) {
      if (budget.spent()) {
        yield;
      }
      add(c.cellU, c.cellU + 1, c.cellV, c.cellV + 1);
    }
    for (const { us, vs } of ground) {
      if (budget.spent()) {
        yield;
      }
      add(us.first, us.last + 1, vs.first, vs.last + 1);
    }
    for (const path of paths) {
      for (const { horizontal, range, fixedCell } of path.segments) {
        if (budget.spent()) {
          yield;
        }
        if (horizontal) {
          add(range.first, range.last + 1, fixedCell, fixedCell + 1);
        } else {
          add(fixedCell, fixedCell + 1, range.first, range.last + 1);
        }
      }
    }
  });

  // A single fragment can cover many cells, and nested fragments can share all their cells.
  const uSlice = { lo: 0, hi: 0 };
  const vSlice = { lo: 0, hi: 0 };
  let groundRows = 0;
  for (let fragmentIndex = 0; fragmentIndex < ground.length; fragmentIndex++) {
    const { us, vs } = ground[fragmentIndex]!;
    const f = fragments[fragmentIndex]!;
    for (let cellU = us.first; cellU <= us.last; cellU++) {
      readSlice(us, cellU, uSlice);
      const { lo: loU, hi: hiU } = uSlice;
      for (let cellV = vs.first; cellV <= vs.last; cellV++) {
        readSlice(vs, cellV, vSlice);
        const { lo: loV, hi: hiV } = vSlice;
        const chunk = chunkAt(cellU, cellV);
        const ou = chunk.originU;
        const ov = chunk.originV;
        const minU = local(loU, ou);
        const minV = local(loV, ov);
        const maxU = local(hiU, ou);
        const maxV = local(hiV, ov);
        chunk.ground.push({ fragmentIndex, minU, minV, maxU, maxV });
        const lowU = Math.min(loU, ou + minU);
        const lowV = Math.min(loV, ov + minV);
        const highU = Math.max(hiU, ou + maxU);
        const highV = Math.max(hiV, ov + maxV);
        include(chunk.bounds, lowU, lowV, 0);
        include(chunk.bounds, highU, highV, 0);
        include(f.bounds, lowU, lowV, 0);
        include(f.bounds, highU, highV, 0);
        if (!(++groundRows % 512)) {
          yield;
        }
      }
    }
    for (const port of f.ports ?? []) {
      if (budget.spent()) {
        yield;
      }
      const owner = chunkAt(us.first, vs.first);
      include(owner.bounds, f.u + port.u, f.v + port.v, port.z);
      include(f.bounds, f.u + port.u, f.v + port.v, port.z);
    }
  }

  // Merge children after their own contents and descendants have contributed.
  for (let i = index.parentFirst.length - 1; i >= 0; i--) {
    if (budget.spent()) {
      yield;
    }
    const id = index.parentFirst[i]!;
    const f = fragments[index.primary.get(id)!]!;
    if (f.spatialHostId !== id) {
      union(fragments[index.primary.get(f.spatialHostId)!]!.bounds, f.bounds);
    }
  }

  function packPath(
    segments: readonly PathSegment[],
    pathIndex: number,
    kind: 'edges' | 'corridors',
  ): void {
    let spanIndex = (kind === 'corridors' ? corridorSpans : edgeSpans).offsets[pathIndex]!;
    const slice = { lo: 0, hi: 0 };
    for (const { horizontal, fixed, fixedCell, range, reverse } of segments) {
      const sourceStart = reverse ? range.max : range.min;
      const sourceEnd = reverse ? range.min : range.max;
      const { first, last } = range;
      const step = reverse ? -1 : 1;
      for (let cell = reverse ? last : first; cell >= first && cell <= last; cell += step) {
        readSlice(range, cell, slice);
        const chunk = horizontal ? chunkAt(cell, fixedCell) : chunkAt(fixedCell, cell);
        const start = reverse ? slice.hi : slice.lo;
        const end = reverse ? slice.lo : slice.hi;
        const t0 = pathParameter(sourceStart, sourceEnd, start);
        const t1 = pathParameter(sourceStart, sourceEnd, end);
        if (!(0 <= t0 && t0 < t1 && t1 <= 1)) {
          throw new RangeError('Collapsed path section parameter');
        }
        chunk[kind].push({ pathIndex, spanIndex, t0, t1 });
        include(chunk.bounds, horizontal ? start : fixed, horizontal ? fixed : start, 0);
        include(chunk.bounds, horizontal ? end : fixed, horizontal ? fixed : end, 0);
      }
      spanIndex++;
    }
  }
  for (const path of paths) {
    packPath(path.segments, path.pathIndex, path.kind);
  }

  const ordered = yield* stableSort(drafts, (a, b) => a.cellU - b.cellU || a.cellV - b.cellV);
  let totalNodes = 0;
  let totalLandmarks = 0;
  let totalGround = 0;
  let totalCorridors = 0;
  let totalEdges = 0;
  for (const c of ordered) {
    totalNodes += c.nodes.length;
    totalLandmarks += c.landmarks.length;
    totalGround += c.ground.length;
    totalCorridors += c.corridors.length;
    totalEdges += c.edges.length;
  }

  // Pool chunk buffers per column kind so a large snapshot transfers ~6 ArrayBuffers instead of thousands.
  const originsPool = new Float64Array(ordered.length * 3);
  const nodesPool = objectColumnPool(totalNodes);
  const landmarksPool = objectColumnPool(totalLandmarks);
  const groundPool = groundColumnPool(totalGround);
  const corridorsPool = sectionColumnPool(totalCorridors);
  const edgesPool = totalEdges ? sectionColumnPool(totalEdges) : corridorsPool;
  const emptyNodes = nodesPool.slice(0, 0);
  const emptyLandmarks = landmarksPool.slice(0, 0);
  const emptyGround = groundPool.slice(0, 0);
  const emptyCorridors = corridorsPool.slice(0, 0);
  const emptyEdges = emptyCorridors;

  let nodeOffset = 0;
  let landmarkOffset = 0;
  let groundOffset = 0;
  let corridorOffset = 0;
  let edgeOffset = 0;
  const chunks = new Array<Chunk>(ordered.length);
  const nf = nodesPool.full;
  const lf = landmarksPool.full;
  const gf = groundPool.full;
  const cf = corridorsPool.full;
  const ef = edgesPool.full;

  for (let ci = 0; ci < ordered.length; ci++) {
    if (ci && !(ci % 64)) {
      yield;
    }
    const c = ordered[ci]!;
    const originStart = ci * 3;
    originsPool[originStart] = c.originU;
    originsPool[originStart + 1] = c.originV;
    originsPool[originStart + 2] = 0;

    let nodesCols = emptyNodes;
    if (c.nodes.length) {
      const start = nodeOffset;
      for (const r of c.nodes) {
        nf.spanU[nodeOffset] = r.spanU;
        nf.spanV[nodeOffset] = r.spanV;
        nf.entityIndex[nodeOffset] = r.entityIndex;
        nf.fragmentIndex[nodeOffset] = r.fragmentIndex;
        nf.u[nodeOffset] = r.u;
        nf.v[nodeOffset] = r.v;
        nf.baseZ[nodeOffset] = r.baseZ;
        nf.heightEnvelope[nodeOffset] = r.heightEnvelope;
        nodeOffset++;
      }
      nodesCols = nodesPool.slice(start, nodeOffset);
    }

    let landmarksCols = emptyLandmarks;
    if (c.landmarks.length) {
      const start = landmarkOffset;
      for (const r of c.landmarks) {
        lf.spanU[landmarkOffset] = r.spanU;
        lf.spanV[landmarkOffset] = r.spanV;
        lf.entityIndex[landmarkOffset] = r.entityIndex;
        lf.fragmentIndex[landmarkOffset] = r.fragmentIndex;
        lf.u[landmarkOffset] = r.u;
        lf.v[landmarkOffset] = r.v;
        lf.baseZ[landmarkOffset] = r.baseZ;
        lf.heightEnvelope[landmarkOffset] = r.heightEnvelope;
        landmarkOffset++;
      }
      landmarksCols = landmarksPool.slice(start, landmarkOffset);
    }

    let groundCols = emptyGround;
    if (c.ground.length) {
      const start = groundOffset;
      for (const r of c.ground) {
        gf.fragmentIndex[groundOffset] = r.fragmentIndex;
        gf.minU[groundOffset] = r.minU;
        gf.minV[groundOffset] = r.minV;
        gf.maxU[groundOffset] = r.maxU;
        gf.maxV[groundOffset] = r.maxV;
        groundOffset++;
      }
      groundCols = groundPool.slice(start, groundOffset);
    }

    let corridorCols = emptyCorridors;
    if (c.corridors.length) {
      const start = corridorOffset;
      for (const r of c.corridors) {
        cf.t0[corridorOffset] = r.t0;
        cf.t1[corridorOffset] = r.t1;
        cf.pathIndex[corridorOffset] = r.pathIndex;
        cf.spanIndex[corridorOffset] = r.spanIndex;
        corridorOffset++;
      }
      corridorCols = corridorsPool.slice(start, corridorOffset);
    }

    let edgeCols = emptyEdges;
    if (c.edges.length) {
      const start = edgeOffset;
      for (const r of c.edges) {
        ef.t0[edgeOffset] = r.t0;
        ef.t1[edgeOffset] = r.t1;
        ef.pathIndex[edgeOffset] = r.pathIndex;
        ef.spanIndex[edgeOffset] = r.spanIndex;
        edgeOffset++;
      }
      edgeCols = edgesPool.slice(start, edgeOffset);
    }

    chunks[ci] = {
      cellU: c.cellU,
      cellV: c.cellV,
      origin: originsPool.subarray(originStart, originStart + 3),
      bounds: c.bounds,
      geometryRevision,
      attributeRevision: 0,
      nodes: nodesCols,
      landmarks: landmarksCols,
      ground: groundCols,
      corridors: corridorCols,
      edges: edgeCols,
    };
  }
  return {
    schemaVersion: SNAPSHOT_VERSION,
    geometryRevision,
    origin,
    chunks,
    fragments,
    nodes: index.nodes,
    landmarks: index.landmarks,
    edges,
    containers: index.containers,
    corridorIds: [...corridorIds],
    corridorSpans,
    edgeSpans,
  };
}

interface ColumnarChunkDraft {
  cellU: number;
  cellV: number;
  originU: number;
  originV: number;
  bounds: MutableBounds;
  nodeRanks: number[];
  landmarkRanks: number[];
  ground: GroundRow[];
}

export interface ColumnarPackInput {
  readonly nodeCount: number;
  readonly landmarkCount: number;
  readonly spanU: Uint32Array;
  readonly spanV: Uint32Array;
  readonly envelopes: Float64Array;
  readonly containerPorts?: readonly (readonly Port[] | undefined)[];
}

export interface PackedColumnsResult {
  readonly snapshot: SceneSnapshot;
  readonly posU: Float64Array;
  readonly posV: Float64Array;
  readonly fragOfRank: Uint32Array;
  readonly entityChunk: Uint32Array;
  readonly entityRow: Uint32Array;
}

/**
 * Direct Stage 2 slot assignment and pooled chunk packing for progressive graphs.
 * Skips Node/Landmark/Placement object creation and string-keyed indexScene maps.
 */
export function* packGraphColumns(
  plan: LayoutPlanCore,
  input: ColumnarPackInput,
): Generator<void, PackedColumnsResult> {
  const { origin, containers, fragments: rawFragments, fragmentOwners, groups, links } = plan;
  checkOrigin(origin);
  const { nodeCount, landmarkCount, spanU, spanV, envelopes, containerPorts } = input;
  const n = nodeCount + landmarkCount;
  const posU = new Float64Array(n);
  const posV = new Float64Array(n);
  const fragOfRank = new Uint32Array(n);
  const scratch = createAssignScratch();

  let assignedCount = 0;
  for (const group of groups) {
    const order =
      group.members.length === 1 ? group.members : yield* assignSlots(group, links, scratch);
    const fi = group.fragmentIndex;
    for (let i = 0; i < order.length; i++) {
      const rank = order[i]!;
      posU[rank] = group.slots[2 * i]!;
      posV[rank] = group.slots[2 * i + 1]!;
      fragOfRank[rank] = fi;
    }
    assignedCount += order.length;
    if (assignedCount >= 256) {
      assignedCount = 0;
      yield;
    }
  }

  const budget = new ReadBudget();
  const fragCount = rawFragments.length;
  const fragments = new Array<PackedFragment>(fragCount);
  const parentFragment = new Int32Array(fragCount);
  const byContainerId = new Map<string, number>();
  const ground = new Array<{ us: AxisRange; vs: AxisRange }>(fragCount);

  for (let i = 0; i < fragCount; i++) {
    if (budget.spent()) {
      yield;
    }
    const f = rawFragments[i]!;
    const ports = containerPorts?.[fragmentOwners[i]!] ?? f.ports ?? [];
    const bounds = emptyBounds();
    fragments[i] = { ...f, ports, bounds };
    byContainerId.set(f.logicalContainerId, i);
    const us = groundAxisRange(origin.u, f.u, positiveEnd(f.u, f.spanU, 'ground width'));
    const vs = groundAxisRange(origin.v, f.v, positiveEnd(f.v, f.spanV, 'ground depth'));
    uint32((us.last - us.first + 1) * (vs.last - vs.first + 1), 'ground chunk count');
    ground[i] = { us, vs };
  }
  for (let i = 0; i < fragCount; i++) {
    const f = fragments[i]!;
    parentFragment[i] =
      f.spatialHostId === f.logicalContainerId ? -1 : byContainerId.get(f.spatialHostId)!;
  }

  const drafts: ColumnarChunkDraft[] = [];
  const chunkMap = new Map<number, Map<number, ColumnarChunkDraft>>();
  function chunkAt(cellU: number, cellV: number): ColumnarChunkDraft {
    let column = chunkMap.get(cellU);
    if (!column) {
      column = new Map();
      chunkMap.set(cellU, column);
    }
    let chunk = column.get(cellV);
    if (!chunk) {
      chunk = {
        cellU,
        cellV,
        originU: boundary(origin.u, cellU),
        originV: boundary(origin.v, cellV),
        bounds: emptyBounds(),
        nodeRanks: [],
        landmarkRanks: [],
        ground: [],
      };
      column.set(cellV, chunk);
      drafts.push(chunk);
    }
    return chunk;
  }

  // Entities are visited strictly in source rank order so entityIndex per chunk is naturally ascending.
  const bounds = emptyBounds();
  for (let rank = 0; rank < n; rank++) {
    if (rank && !(rank % 1024)) {
      yield;
    }
    const worldU = posU[rank]!;
    const worldV = posV[rank]!;
    const su = spanU[rank]!;
    const sv = spanV[rank]!;
    const height = envelopes[rank]!;
    const fi = fragOfRank[rank]!;
    const endU = positiveEnd(worldU, su, 'footprint width');
    const endV = positiveEnd(worldV, sv, 'footprint depth');
    const heightEnvelope = Math.fround(height);
    const chunk = chunkAt(cellAt(worldU, origin.u), cellAt(worldV, origin.v));
    const ou = chunk.originU;
    const ov = chunk.originV;
    const u = local(worldU, ou);
    const v = local(worldV, ov);
    if (!isDistinctSpan(ou, u, su) || !isDistinctSpan(ov, v, sv)) {
      throw new RangeError('Collapsed object footprint');
    }
    const localMaxZ = f64AddUp(0, heightEnvelope);
    froundUp(localMaxZ);
    bounds.minU = bounds.minV = bounds.minZ = Infinity;
    bounds.maxU = bounds.maxV = bounds.maxHeightZ = -Infinity;
    include(bounds, worldU, worldV, 0);
    include(bounds, endU, endV, height);
    include(bounds, ou + u, ov + v, 0);
    include(bounds, ou + u + su, ov + v + sv, heightEnvelope);
    include(bounds, ou + f64AddUp(u, su), ov + f64AddUp(v, sv), localMaxZ);
    include(
      bounds,
      ou + Math.fround(u + Math.fround(su)),
      ov + Math.fround(v + Math.fround(sv)),
      heightEnvelope,
    );
    union(chunk.bounds, bounds);
    union(fragments[fi]!.bounds, bounds);
    if (rank < nodeCount) {
      chunk.nodeRanks.push(rank);
    } else {
      chunk.landmarkRanks.push(rank);
    }
  }

  yield* checkChunkCount(function* (add) {
    for (const c of drafts) {
      if (budget.spent()) {
        yield;
      }
      add(c.cellU, c.cellU + 1, c.cellV, c.cellV + 1);
    }
    for (const { us, vs } of ground) {
      if (budget.spent()) {
        yield;
      }
      add(us.first, us.last + 1, vs.first, vs.last + 1);
    }
  });

  const uSlice = { lo: 0, hi: 0 };
  const vSlice = { lo: 0, hi: 0 };
  let groundRows = 0;
  for (let fragmentIndex = 0; fragmentIndex < fragCount; fragmentIndex++) {
    const { us, vs } = ground[fragmentIndex]!;
    const f = fragments[fragmentIndex]!;
    for (let cellU = us.first; cellU <= us.last; cellU++) {
      readSlice(us, cellU, uSlice);
      const { lo: loU, hi: hiU } = uSlice;
      for (let cellV = vs.first; cellV <= vs.last; cellV++) {
        readSlice(vs, cellV, vSlice);
        const { lo: loV, hi: hiV } = vSlice;
        const chunk = chunkAt(cellU, cellV);
        const ou = chunk.originU;
        const ov = chunk.originV;
        const minU = local(loU, ou);
        const minV = local(loV, ov);
        const maxU = local(hiU, ou);
        const maxV = local(hiV, ov);
        chunk.ground.push({ fragmentIndex, minU, minV, maxU, maxV });
        const lowU = Math.min(loU, ou + minU);
        const lowV = Math.min(loV, ov + minV);
        const highU = Math.max(hiU, ou + maxU);
        const highV = Math.max(hiV, ov + maxV);
        include(chunk.bounds, lowU, lowV, 0);
        include(chunk.bounds, highU, highV, 0);
        include(f.bounds, lowU, lowV, 0);
        include(f.bounds, highU, highV, 0);
        if (!(++groundRows % 1024)) {
          yield;
        }
      }
    }
    for (const port of f.ports ?? []) {
      if (budget.spent()) {
        yield;
      }
      const owner = chunkAt(us.first, vs.first);
      include(owner.bounds, f.u + port.u, f.v + port.v, port.z);
      include(f.bounds, f.u + port.u, f.v + port.v, port.z);
    }
  }

  // fragments[] is in preorder, so reverse order merges every child before its parent.
  for (let i = fragCount - 1; i >= 0; i--) {
    const parent = parentFragment[i]!;
    if (parent >= 0) {
      union(fragments[parent]!.bounds, fragments[i]!.bounds);
    }
  }

  const ordered = yield* stableSort(drafts, (a, b) => a.cellU - b.cellU || a.cellV - b.cellV);
  let totalGround = 0;
  for (const c of ordered) {
    totalGround += c.ground.length;
  }

  const originsPool = new Float64Array(ordered.length * 3);
  const nodesPool = objectColumnPool(nodeCount);
  const landmarksPool = objectColumnPool(landmarkCount);
  const groundPool = groundColumnPool(totalGround);
  const emptySections = sectionColumnPool(0).full;
  const emptyNodes = nodesPool.slice(0, 0);
  const emptyLandmarks = landmarksPool.slice(0, 0);
  const emptyGround = groundPool.slice(0, 0);

  const nf = nodesPool.full;
  const lf = landmarksPool.full;
  const gf = groundPool.full;
  const entityChunk = new Uint32Array(n);
  const entityRow = new Uint32Array(n);
  let nodeOffset = 0;
  let landmarkOffset = 0;
  let groundOffset = 0;
  const chunks = new Array<Chunk>(ordered.length);

  for (let ci = 0; ci < ordered.length; ci++) {
    if (ci && !(ci % 64)) {
      yield;
    }
    const c = ordered[ci]!;
    const originStart = ci * 3;
    const ou = c.originU;
    const ov = c.originV;
    originsPool[originStart] = ou;
    originsPool[originStart + 1] = ov;
    originsPool[originStart + 2] = 0;

    let nodesCols = emptyNodes;
    if (c.nodeRanks.length) {
      const start = nodeOffset;
      for (let k = 0; k < c.nodeRanks.length; k++) {
        const rank = c.nodeRanks[k]!;
        entityChunk[rank] = ci;
        entityRow[rank] = k;
        nf.spanU[nodeOffset] = spanU[rank]!;
        nf.spanV[nodeOffset] = spanV[rank]!;
        nf.entityIndex[nodeOffset] = rank;
        nf.fragmentIndex[nodeOffset] = fragOfRank[rank]!;
        nf.u[nodeOffset] = local(posU[rank]!, ou);
        nf.v[nodeOffset] = local(posV[rank]!, ov);
        nf.baseZ[nodeOffset] = 0;
        nf.heightEnvelope[nodeOffset] = Math.fround(envelopes[rank]!);
        nodeOffset++;
      }
      nodesCols = nodesPool.slice(start, nodeOffset);
    }

    let landmarksCols = emptyLandmarks;
    if (c.landmarkRanks.length) {
      const start = landmarkOffset;
      for (let k = 0; k < c.landmarkRanks.length; k++) {
        const rank = c.landmarkRanks[k]!;
        entityChunk[rank] = ci;
        entityRow[rank] = k;
        lf.spanU[landmarkOffset] = spanU[rank]!;
        lf.spanV[landmarkOffset] = spanV[rank]!;
        lf.entityIndex[landmarkOffset] = rank - nodeCount;
        lf.fragmentIndex[landmarkOffset] = fragOfRank[rank]!;
        lf.u[landmarkOffset] = local(posU[rank]!, ou);
        lf.v[landmarkOffset] = local(posV[rank]!, ov);
        lf.baseZ[landmarkOffset] = 0;
        lf.heightEnvelope[landmarkOffset] = Math.fround(envelopes[rank]!);
        landmarkOffset++;
      }
      landmarksCols = landmarksPool.slice(start, landmarkOffset);
    }

    let groundCols = emptyGround;
    if (c.ground.length) {
      const start = groundOffset;
      for (const r of c.ground) {
        gf.fragmentIndex[groundOffset] = r.fragmentIndex;
        gf.minU[groundOffset] = r.minU;
        gf.minV[groundOffset] = r.minV;
        gf.maxU[groundOffset] = r.maxU;
        gf.maxV[groundOffset] = r.maxV;
        groundOffset++;
      }
      groundCols = groundPool.slice(start, groundOffset);
    }

    chunks[ci] = {
      cellU: c.cellU,
      cellV: c.cellV,
      origin: originsPool.subarray(originStart, originStart + 3),
      bounds: c.bounds,
      geometryRevision: 0,
      attributeRevision: 0,
      nodes: nodesCols,
      landmarks: landmarksCols,
      ground: groundCols,
      corridors: emptySections,
      edges: emptySections,
    };
  }

  const emptySpans = pathSpanColumns(new Uint32Array(1), []);
  return {
    snapshot: {
      schemaVersion: SNAPSHOT_VERSION,
      geometryRevision: 0,
      origin,
      chunks,
      fragments,
      nodes: [],
      landmarks: [],
      edges: [],
      containers,
      corridorIds: [],
      corridorSpans: emptySpans,
      edgeSpans: emptySpans,
    },
    posU,
    posV,
    fragOfRank,
    entityChunk,
    entityRow,
  };
}
