import { drain } from './steps.js';
import { checkChunkCount } from './chunk-count.js';
import { groundColumns, objectColumns, sectionColumns } from './columns.js';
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
import type { EdgeEnd, PlacedScene } from './model.js';
import { packPathSpans, pathParameter, preparePath, type PathSegment } from './path.js';
import { f64AddUp, froundUp } from './round-bounds.js';
import { stableSort } from './summary-sort.js';
import {
  SNAPSHOT_VERSION,
  type Bounds,
  type Chunk,
  type PackedNode,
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

interface DraftChunk {
  cellU: number;
  cellV: number;
  origin: Float64Array<ArrayBuffer>;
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
        origin: new Float64Array([boundary(origin.u, cellU), boundary(origin.v, cellV), 0]),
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
  function packObject(node: PackedNode, entityIndex: number, kind: 'nodes' | 'landmarks'): void {
    const { id, containerId, ports } = node;
    const fragmentIndex = index.primary.get(containerId)!;
    const {
      u: worldU,
      v: worldV,
      baseZ: worldZ,
      heightEnvelope: height,
    } = index.placements.get(id)!;
    const row = kind === 'nodes' ? entityIndex : index.nodes.length + entityIndex;
    const source = index.sources[row]!;
    if (source.id !== id) {
      throw new Error(`Changed source identity for ${id}`);
    }
    readFootprint(source.footprint, id, size);
    const { spanU, spanV } = size;
    const endU = positiveEnd(worldU, spanU, 'footprint width');
    const endV = positiveEnd(worldV, spanV, 'footprint depth');
    const { top, baseZ, heightEnvelope, localTop } = verticalExtent(id, ports, worldZ, height);
    const chunk = chunkAt(cellAt(worldU, origin.u), cellAt(worldV, origin.v));
    const ou = chunk.origin[0]!;
    const ov = chunk.origin[1]!;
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
      checkPort(port, spanU, spanV, id);
      include(bounds, worldU + port.u, worldV + port.v, worldZ + port.z);
      include(bounds, ou + u + port.u, ov + v + port.v, baseZ + port.z);
    }
    union(chunk.bounds, bounds);
    union(fragments[fragmentIndex]!.bounds, bounds);
    chunk[kind].push({ entityIndex, fragmentIndex, u, v, baseZ, heightEnvelope, spanU, spanV });
  }
  for (const kind of ['nodes', 'landmarks'] as const) {
    for (let i = 0; i < index[kind].length; i++) {
      if (!(i % 512)) {
        yield;
      }
      packObject(index[kind][i]!, i, kind);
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
        const ou = chunk.origin[0]!;
        const ov = chunk.origin[1]!;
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
    for (const port of f.ports) {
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

  // Keep shared empty tables local to the snapshot that transfers their buffers.
  const emptyObjects = yield* objectColumns([]);
  const emptyGround = yield* groundColumns([]);
  const emptySections = yield* sectionColumns([]);
  const chunks: Chunk[] = [];
  const ordered = yield* stableSort(drafts, (a, b) => a.cellU - b.cellU || a.cellV - b.cellV);
  for (const c of ordered) {
    if (!(chunks.length % 64)) {
      yield;
    }
    chunks.push({
      cellU: c.cellU,
      cellV: c.cellV,
      origin: c.origin,
      bounds: c.bounds,
      geometryRevision,
      attributeRevision: 0,
      nodes: c.nodes.length ? yield* objectColumns(c.nodes, budget) : emptyObjects,
      landmarks: c.landmarks.length ? yield* objectColumns(c.landmarks, budget) : emptyObjects,
      ground: c.ground.length ? yield* groundColumns(c.ground, budget) : emptyGround,
      corridors: c.corridors.length ? yield* sectionColumns(c.corridors, budget) : emptySections,
      edges: c.edges.length ? yield* sectionColumns(c.edges, budget) : emptySections,
    });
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
