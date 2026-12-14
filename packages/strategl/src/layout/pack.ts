import { check, isPlainObject } from '../guards.js';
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
  forEachSlice,
} from './grid.js';
import type { EdgeEnd, GraphLayout, LayoutLeaf, PlacedScene } from './model.js';
import { forEachSection, packPathSpans, preparePath, type PathSegment } from './path.js';
import { buildRouteEnds, captureLeaves } from './route-index.js';
import { f64AddUp, froundUp } from './round-bounds.js';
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

function isEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

export function packScene(
  input: PlacedScene | GraphLayout,
  options: PackOptions = {},
): SceneSnapshot {
  const rawOptions: unknown = options;
  check(isPlainObject(rawOptions), 'Invalid pack options');
  const { geometryRevision = 0 } = options;
  check(
    typeof geometryRevision === 'number' &&
      Number.isSafeInteger(geometryRevision) &&
      geometryRevision >= 0,
    'Invalid geometryRevision',
  );
  check(isPlainObject(input), 'Expected a placed scene or graph layout');
  const hasScene = Object.hasOwn(input, 'scene');
  const hasLeaves = Object.hasOwn(input, 'leaves');
  check(hasScene === hasLeaves, 'Expected a placed scene or graph layout');
  const scene = hasScene ? (input as GraphLayout).scene : (input as PlacedScene);
  const rawLeaves = hasScene ? (input as GraphLayout).leaves : undefined;
  check(isPlainObject(scene), 'Expected a placed scene');
  const rawCorridors = scene.corridors;
  const rawRoutes = scene.routes;
  let leaves: readonly LayoutLeaf[] = [];
  if (hasScene) {
    leaves = captureLeaves(rawLeaves);
    check(leaves.length > 0, 'Expected a layout with routing leaves');
    check(
      isEmptyArray(rawRoutes) && isEmptyArray(rawCorridors),
      'Expected a layout without static paths',
    );
  }
  const rawOrigin = scene.origin;
  check(isPlainObject(rawOrigin), 'Invalid scene origin');
  const origin = { u: rawOrigin.u, v: rawOrigin.v };
  checkOrigin(origin);
  const index = indexScene(scene);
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

  // Check all ranges and path ordinals before a large ground or path expands into cells.
  const ground = fragments.map((f) => {
    const us = groundAxisRange(origin.u, f.u, positiveEnd(f.u, f.spanU, 'ground width'));
    const vs = groundAxisRange(origin.v, f.v, positiveEnd(f.v, f.spanV, 'ground depth'));
    // A ground rectangle needs one distinct output chunk per covered cell.
    uint32((us.last - us.first + 1) * (vs.last - vs.first + 1), 'ground chunk count');
    return { us, vs };
  });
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
  if (!hasScene) {
    forEachRow(rawCorridors, 'corridors', ({ id, points }, pathIndex) => {
      checkId(id, 'corridor.id');
      if (corridorIds.has(id)) {
        throw new Error(`Duplicate corridor: ${id}`);
      }
      corridorIds.add(id);
      const segments = preparePath(points, origin, id);
      corridorPaths.push(segments);
      paths.push({ kind: 'corridors', pathIndex, segments });
    });
    forEachRow(rawRoutes, 'routes', ({ edgeId, points }) => {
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
  }
  const corridorSpans = packPathSpans(corridorPaths);
  const edgeSpans = packPathSpans(edgePaths);

  const totalObjects = index.nodes.length + index.landmarks.length;
  let layoutSpans: Float64Array | undefined = hasScene
    ? new Float64Array(totalObjects * 2)
    : undefined;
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
    if (layoutSpans) {
      layoutSpans[row * 2] = spanU;
      layoutSpans[row * 2 + 1] = spanV;
    }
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
  index.nodes.forEach((node, i) => packObject(node, i, 'nodes'));
  index.landmarks.forEach((mark, i) => packObject(mark, i, 'landmarks'));

  if (layoutSpans) {
    const spans = layoutSpans;
    for (let i = 0; i < edges.length; i++) {
      check((edges[i]!.weight ?? 0) >= 0, 'Invalid routing weight');
    }
    buildRouteEnds(
      {
        origin,
        parentFirst: index.parentFirst,
        parents: index.parents,
        getPrimary(id) {
          const primaryIndex = index.primary.get(id);
          return primaryIndex === undefined ? undefined : fragments[primaryIndex];
        },
        leaves,
        visitObjects(visit) {
          const nodeCount = index.nodes.length;
          for (let i = 0; i < nodeCount; i++) {
            const obj = index.nodes[i]!;
            const p = index.placements.get(obj.id)!;
            visit(
              obj.id,
              obj.containerId,
              p.u,
              p.v,
              spans[i * 2]!,
              spans[i * 2 + 1]!,
              p.baseZ,
              undefined,
            );
          }
          for (let i = 0; i < index.landmarks.length; i++) {
            const obj = index.landmarks[i]!;
            const p = index.placements.get(obj.id)!;
            const row = nodeCount + i;
            visit(
              obj.id,
              obj.containerId,
              p.u,
              p.v,
              spans[row * 2]!,
              spans[row * 2 + 1]!,
              p.baseZ,
              undefined,
            );
          }
        },
      },
      false,
    );
    layoutSpans = undefined;
  }

  checkChunkCount((add) => {
    for (const c of drafts) {
      add(c.cellU, c.cellU + 1, c.cellV, c.cellV + 1);
    }
    for (const { us, vs } of ground) {
      add(us.first, us.last + 1, vs.first, vs.last + 1);
    }
    for (const path of paths) {
      for (const { horizontal, range, fixedCell } of path.segments) {
        if (horizontal) {
          add(range.first, range.last + 1, fixedCell, fixedCell + 1);
        } else {
          add(fixedCell, fixedCell + 1, range.first, range.last + 1);
        }
      }
    }
  });

  ground.forEach(({ us, vs }, fragmentIndex) => {
    const f = fragments[fragmentIndex]!;
    forEachSlice(us, false, (cellU, loU, hiU) => {
      forEachSlice(vs, false, (cellV, loV, hiV) => {
        const chunk = chunkAt(cellU, cellV);
        const ou = chunk.origin[0]!;
        const ov = chunk.origin[1]!;
        const minU = local(loU, ou);
        const minV = local(loV, ov);
        const maxU = local(hiU, ou);
        const maxV = local(hiV, ov);
        chunk.ground.push({ fragmentIndex, minU, minV, maxU, maxV });
        for (const bounds of [chunk.bounds, f.bounds]) {
          include(bounds, Math.min(loU, ou + minU), Math.min(loV, ov + minV), 0);
          include(bounds, Math.max(hiU, ou + maxU), Math.max(hiV, ov + maxV), 0);
        }
      });
    });
    for (const port of f.ports) {
      const owner = chunkAt(us.first, vs.first);
      include(owner.bounds, f.u + port.u, f.v + port.v, port.z);
      include(f.bounds, f.u + port.u, f.v + port.v, port.z);
    }
  });

  // Merge children after their own contents and descendants have contributed.
  for (let i = index.parentFirst.length - 1; i >= 0; i--) {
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
    for (const segment of segments) {
      const { horizontal, fixed } = segment;
      forEachSection(segment, (cellU, cellV, start, end, t0, t1) => {
        const chunk = chunkAt(cellU, cellV);
        chunk[kind].push({ pathIndex, spanIndex, t0, t1 });
        include(chunk.bounds, horizontal ? start : fixed, horizontal ? fixed : start, 0);
        include(chunk.bounds, horizontal ? end : fixed, horizontal ? fixed : end, 0);
      });
      spanIndex++;
    }
  }
  for (const path of paths) {
    packPath(path.segments, path.pathIndex, path.kind);
  }

  // Keep shared empty tables local to the snapshot that transfers their buffers.
  const emptyObjects = objectColumns([]);
  const emptyGround = groundColumns([]);
  const emptySections = sectionColumns([]);
  const chunks: Chunk[] = drafts
    .sort((a, b) => a.cellU - b.cellU || a.cellV - b.cellV)
    .map((c) => ({
      cellU: c.cellU,
      cellV: c.cellV,
      origin: c.origin,
      bounds: c.bounds,
      geometryRevision,
      attributeRevision: 0,
      nodes: c.nodes.length ? objectColumns(c.nodes) : emptyObjects,
      landmarks: c.landmarks.length ? objectColumns(c.landmarks) : emptyObjects,
      ground: c.ground.length ? groundColumns(c.ground) : emptyGround,
      corridors: c.corridors.length ? sectionColumns(c.corridors) : emptySections,
      edges: c.edges.length ? sectionColumns(c.edges) : emptySections,
    }));
  return {
    schemaVersion: SNAPSHOT_VERSION,
    geometryRevision,
    origin,
    chunks,
    fragments,
    leaves,
    nodes: index.nodes,
    landmarks: index.landmarks,
    edges,
    containers: index.containers,
    corridorIds: [...corridorIds],
    corridorSpans,
    edgeSpans,
  };
}
