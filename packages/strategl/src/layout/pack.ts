import { copyAttributes } from './attributes.js';
import { groundColumns, objectColumns, sectionColumns } from './columns.js';
import type { GroundRow, ObjectRow, SectionRow } from './columns.js';
import { axisRange, boundary, cellAt, checkOrigin, local, positiveEnd, slices } from './grid.js';
import type { EdgeEnd, Node, PlacedScene, Point, Port } from './model.js';
import type { Bounds, Chunk, PackedNode, SceneSnapshot } from './snapshot.js';
import { finite, forEachRow, indexScene, uint32 } from './validation.js';

interface DraftChunk {
  cellU: number;
  cellV: number;
  origin: Float64Array<ArrayBuffer>;
  bounds: Bounds;
  nodes: ObjectRow[];
  landmarks: ObjectRow[];
  ground: GroundRow[];
  corridors: SectionRow[];
  edges: SectionRow[];
}

function emptyBounds(): Bounds {
  return {
    minU: Infinity,
    minV: Infinity,
    minZ: Infinity,
    maxU: -Infinity,
    maxV: -Infinity,
    maxHeightZ: -Infinity,
  };
}

function include(bounds: Bounds, u: number, v: number, z: number): void {
  bounds.minU = Math.min(bounds.minU, u);
  bounds.minV = Math.min(bounds.minV, v);
  bounds.minZ = Math.min(bounds.minZ, z);
  bounds.maxU = Math.max(bounds.maxU, u);
  bounds.maxV = Math.max(bounds.maxV, v);
  bounds.maxHeightZ = Math.max(bounds.maxHeightZ, z);
}

function union(target: Bounds, source: Bounds): void {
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
  const drafts = new Map<string, DraftChunk>();

  function chunkAt(cellU: number, cellV: number): DraftChunk {
    const key = `${cellU},${cellV}`;
    let chunk = drafts.get(key);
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
      drafts.set(key, chunk);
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
    const bounds = emptyBounds();
    include(bounds, p.u, p.v, p.baseZ);
    include(bounds, endU, endV, top);
    include(bounds, ou + u, ov + v, baseZ);
    include(bounds, ou + u + spanU, ov + v + spanV, baseZ + heightEnvelope);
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

  fragments.forEach((f, fragmentIndex) => {
    const us = axisRange(origin.u, f.u, positiveEnd(f.u, f.spanU, 'ground width'));
    const vs = axisRange(origin.v, f.v, positiveEnd(f.v, f.spanV, 'ground depth'));
    // A ground rectangle needs one distinct output chunk per covered cell.
    uint32((us.last - us.first + 1) * (vs.last - vs.first + 1), 'ground chunk count');
    for (const u of slices(us)) {
      for (const v of slices(vs)) {
        const chunk = chunkAt(u.index, v.index);
        const ou = chunk.origin[0]!;
        const ov = chunk.origin[1]!;
        const minU = local(u.lo, ou);
        const minV = local(v.lo, ov);
        const maxU = local(u.hi, ou);
        const maxV = local(v.hi, ov);
        chunk.ground.push({ fragmentIndex, minU, minV, maxU, maxV });
        for (const bounds of [chunk.bounds, f.bounds]) {
          include(bounds, Math.min(u.lo, ou + minU), Math.min(v.lo, ov + minV), 0);
          include(bounds, Math.max(u.hi, ou + maxU), Math.max(v.hi, ov + maxV), 0);
        }
      }
    }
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
    points: readonly Point[],
    pathIndex: number,
    kind: 'edges' | 'corridors',
    id: string,
  ): void {
    if (points.length < 2) {
      throw new Error(`Path needs two points: ${id}`);
    }
    forEachRow(points, `points of ${id}`, (point) => {
      finite(point.u, 'path point.u');
      finite(point.v, 'path point.v');
    });
    let sequence = 0;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!;
      const b = points[i]!;
      const horizontal = a.v === b.v;
      if (horizontal === (a.u === b.u)) {
        throw new Error(`Expected nonzero orthogonal segment: ${id}`);
      }
      const moving = horizontal ? 'u' : 'v';
      const fixed = horizontal ? 'v' : 'u';
      const reverse = a[moving] > b[moving];
      const range = axisRange(
        origin[moving],
        Math.min(a[moving], b[moving]),
        Math.max(a[moving], b[moving]),
      );
      const fixedCell = cellAt(a[fixed], origin[fixed]);
      uint32(sequence + (range.last - range.first), 'path sequence');
      for (const part of slices(range, reverse)) {
        const chunk = horizontal ? chunkAt(part.index, fixedCell) : chunkAt(fixedCell, part.index);
        const start = reverse ? part.hi : part.lo;
        const end = reverse ? part.lo : part.hi;
        const u0 = horizontal ? start : a.u;
        const u1 = horizontal ? end : a.u;
        const v0 = horizontal ? a.v : start;
        const v1 = horizontal ? a.v : end;
        const ou = chunk.origin[0]!;
        const ov = chunk.origin[1]!;
        const startU = local(u0, ou);
        const startV = local(v0, ov);
        const endU = local(u1, ou);
        const endV = local(v1, ov);
        chunk[kind].push({ pathIndex, sequence, startU, startV, endU, endV });
        include(chunk.bounds, u0, v0, 0);
        include(chunk.bounds, u1, v1, 0);
        include(chunk.bounds, ou + startU, ov + startV, 0);
        include(chunk.bounds, ou + endU, ov + endV, 0);
        sequence++;
      }
    }
  }
  scene.corridors.forEach((c, i) => packPath(c.points, i, 'corridors', c.id));
  for (const r of scene.routes) {
    packPath(r.points, index.edgeIndices.get(r.edgeId)!, 'edges', r.edgeId);
  }

  const chunks: Chunk[] = Array.from(drafts.values())
    .sort((a, b) => a.cellU - b.cellU || a.cellV - b.cellV)
    .map((c) => ({
      cellU: c.cellU,
      cellV: c.cellV,
      origin: c.origin,
      bounds: c.bounds,
      geometryRevision,
      attributeRevision: 0,
      nodes: objectColumns(c.nodes),
      landmarks: objectColumns(c.landmarks),
      ground: groundColumns(c.ground),
      corridors: sectionColumns(c.corridors),
      edges: sectionColumns(c.edges),
    }));
  const edges = scene.edges.map((e) => ({
    id: e.id,
    directed: e.directed,
    source: copyEnd(e.source),
    target: copyEnd(e.target),
    ...(e.weight === undefined ? {} : { weight: e.weight }),
    ...(e.metadata === undefined ? {} : { metadata: copyAttributes(e.metadata, true) }),
  }));
  return {
    schemaVersion: 1,
    geometryRevision,
    origin: { u: origin.u, v: origin.v },
    chunks,
    fragments,
    nodes,
    landmarks,
    edges,
    containers: scene.containers.map(({ id, parentId }) => ({ id, parentId })),
    corridorIds: scene.corridors.map((c) => c.id),
  };
}
