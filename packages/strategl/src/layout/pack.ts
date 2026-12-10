import { finite } from '../finite.js';
import { checkChunkCount } from './chunk-count.js';
import { copyAttributes } from './attributes.js';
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
import type { EdgeEnd, Node, PlacedScene, Port } from './model.js';
import { packPathSpans, pathParameter, preparePath, type PathSegment } from './path.js';
import { f64AddUp, froundUp } from './round-bounds.js';
import {
  SNAPSHOT_VERSION,
  type Bounds,
  type Chunk,
  type PackedNode,
  type SceneSnapshot,
} from './snapshot.js';
import type { MutableBounds } from './validate-snapshot.js';
import { indexScene, uint32 } from './validation.js';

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

function emptyBounds(): MutableBounds {
  return {
    minU: Infinity,
    minV: Infinity,
    minZ: Infinity,
    maxU: -Infinity,
    maxV: -Infinity,
    maxHeightZ: -Infinity,
  };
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

function copyPorts(ports: readonly Port[] = []): Port[] {
  return ports.map(({ id, side, u, v, z }) => ({ id, side, u, v, z }));
}

function copyEnd({ entityId, portId }: EdgeEnd): EdgeEnd {
  return portId === undefined ? { entityId } : { entityId, portId };
}

export interface PackOptions {
  readonly geometryRevision?: number;
}

export function packScene(
  scene: PlacedScene,
  { geometryRevision = 0 }: PackOptions = {},
): SceneSnapshot {
  if (!Number.isSafeInteger(geometryRevision) || geometryRevision < 0) {
    throw new Error('Invalid geometryRevision');
  }
  const origin = scene.origin;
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

  const fragments = scene.fragments.map((f) => ({
    fragmentId: f.fragmentId,
    role: f.role,
    logicalContainerId: f.logicalContainerId,
    spatialHostId: f.spatialHostId,
    u: f.u,
    v: f.v,
    spanU: f.spanU,
    spanV: f.spanV,
    ports: copyPorts(f.ports),
    bounds: emptyBounds(),
  }));

  // Check all ranges and path ordinals before a large ground or path expands into cells.
  const ground = fragments.map((f) => {
    const us = groundAxisRange(origin.u, f.u, positiveEnd(f.u, f.spanU, 'ground width'));
    const vs = groundAxisRange(origin.v, f.v, positiveEnd(f.v, f.spanV, 'ground depth'));
    // A ground rectangle needs one distinct output chunk per covered cell.
    uint32((us.last - us.first + 1) * (vs.last - vs.first + 1), 'ground chunk count');
    return { us, vs };
  });
  const paths = [
    ...scene.corridors.map((c, pathIndex) => ({
      kind: 'corridors' as const,
      pathIndex,
      segments: preparePath(c.points, origin, c.id),
    })),
    ...scene.routes.map((r) => ({
      kind: 'edges' as const,
      pathIndex: index.edgeIndices.get(r.edgeId)!,
      segments: preparePath(r.points, origin, r.edgeId),
    })),
  ];
  const edges = scene.edges.map((e) => ({
    id: e.id,
    directed: e.directed,
    source: copyEnd(e.source),
    target: copyEnd(e.target),
    ...(e.weight === undefined ? {} : { weight: e.weight }),
    ...(e.metadata === undefined ? {} : { metadata: copyAttributes(e.metadata, true) }),
  }));
  const corridorPaths = new Array<readonly PathSegment[]>(scene.corridors.length);
  const edgePaths = new Array<readonly PathSegment[]>(edges.length);
  for (const { kind, pathIndex, segments } of paths) {
    (kind === 'corridors' ? corridorPaths : edgePaths)[pathIndex] = segments;
  }
  const corridorSpans = packPathSpans(corridorPaths);
  const edgeSpans = packPathSpans(edgePaths);

  function packObject(node: Node, entityIndex: number, kind: 'nodes' | 'landmarks'): PackedNode {
    const p = index.placements.get(node.id)!;
    const fragmentIndex = index.primary.get(node.containerId)!;
    const [spanU, spanV] = node.footprint ?? [1, 1];
    const endU = positiveEnd(p.u, spanU, 'footprint width');
    const endV = positiveEnd(p.v, spanV, 'footprint depth');
    finite(p.baseZ, 'baseZ');
    finite(p.heightEnvelope, 'heightEnvelope');
    const top = finite(p.baseZ + p.heightEnvelope, 'object top');
    if (p.baseZ < 0 || p.heightEnvelope < 0 || (p.heightEnvelope > 0 && top <= p.baseZ)) {
      throw new Error(`Invalid vertical extent of ${node.id}`);
    }
    const chunk = chunkAt(cellAt(p.u, origin.u), cellAt(p.v, origin.v));
    const ou = chunk.origin[0]!;
    const ov = chunk.origin[1]!;
    const u = local(p.u, ou);
    const v = local(p.v, ov);
    const baseZ = local(p.baseZ, 0);
    const heightEnvelope = local(p.heightEnvelope, 0);
    const localTop = finite(Math.fround(baseZ + heightEnvelope), 'local top');
    if (p.heightEnvelope > 0 && !(localTop > baseZ)) {
      throw new Error(`Collapsed height of ${node.id}`);
    }
    const localMaxZ = f64AddUp(baseZ, heightEnvelope);
    froundUp(localMaxZ);
    const bounds = emptyBounds();
    include(bounds, p.u, p.v, p.baseZ);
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
    for (const port of node.ports ?? []) {
      if (port.z > p.heightEnvelope) {
        throw new Error(`Port above heightEnvelope: ${node.id}/${port.id}`);
      }
      include(bounds, p.u + port.u, p.v + port.v, p.baseZ + port.z);
      include(bounds, ou + u + port.u, ov + v + port.v, baseZ + port.z);
    }
    union(chunk.bounds, bounds);
    union(fragments[fragmentIndex]!.bounds, bounds);
    chunk[kind].push({ entityIndex, fragmentIndex, u, v, baseZ, heightEnvelope, spanU, spanV });
    return {
      id: node.id,
      containerId: node.containerId,
      ports: copyPorts(node.ports),
      attributes: copyAttributes(node.attributes),
    };
  }
  const nodes = scene.nodes.map((node, i) => packObject(node, i, 'nodes'));
  const landmarks = scene.landmarks.map((landmark, i) => ({
    ...packObject(landmark, i, 'landmarks'),
    kind: landmark.kind,
  }));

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
  for (const id of index.parentFirst.reverse()) {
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
    for (const { horizontal, fixed, fixedCell, range, reverse } of segments) {
      const sourceStart = reverse ? range.max : range.min;
      const sourceEnd = reverse ? range.min : range.max;
      forEachSlice(range, reverse, (cell, lo, hi) => {
        const chunk = horizontal ? chunkAt(cell, fixedCell) : chunkAt(fixedCell, cell);
        const start = reverse ? hi : lo;
        const end = reverse ? lo : hi;
        const t0 = pathParameter(sourceStart, sourceEnd, start);
        const t1 = pathParameter(sourceStart, sourceEnd, end);
        if (!(0 <= t0 && t0 < t1 && t1 <= 1)) {
          throw new RangeError('Collapsed path section parameter');
        }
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
    origin: { u: origin.u, v: origin.v },
    chunks,
    fragments,
    nodes,
    landmarks,
    edges,
    containers: scene.containers.map(({ id, parentId }) => ({ id, parentId })),
    corridorIds: scene.corridors.map((c) => c.id),
    corridorSpans,
    edgeSpans,
  };
}
