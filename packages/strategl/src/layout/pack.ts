import { check, isPlainObject } from '../guards.js';
import { drain } from './steps.js';
import { checkChunkCount } from './chunk-count.js';
import {
  groundColumnPool,
  objectColumnPool,
  pathSpanColumns,
  sectionColumnPool,
} from './columns.js';
import type { GroundRow, ObjectRow, SectionRow } from './columns.js';
import { captureBranches } from './contacts.js';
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
import type {
  EdgeEnd,
  GraphLayout,
  LayoutBranch,
  LayoutLeaf,
  PlacedScene,
  Point,
  Port,
  SpatialFragment,
} from './model.js';
import { forEachSection, packPathSpans, preparePath, type PathSegment } from './path.js';
import { buildRouteEnds, captureLeaves, readPortalLinks } from './route-index.js';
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

interface DraftChunk<T> {
  cellU: number;
  cellV: number;
  originU: number;
  originV: number;
  bounds: MutableBounds;
  nodes: T[];
  landmarks: T[];
  ground: GroundRow[];
  corridors?: SectionRow[];
  edges?: SectionRow[];
}

function createDrafts<T>(origin: Point) {
  const drafts: DraftChunk<T>[] = [];
  const columns = new Map<number, Map<number, DraftChunk<T>>>();

  function chunkAt(cellU: number, cellV: number): DraftChunk<T> {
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
      };
      column.set(cellV, chunk);
      drafts.push(chunk);
    }
    return chunk;
  }

  return { drafts, chunkAt };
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

// Cover the authored extent, the packed local extent and the Float32 vertex arithmetic.
function includeEntityBounds(
  bounds: MutableBounds,
  chunk: DraftChunk<unknown>,
  box: Omit<ObjectRow, 'entityIndex' | 'fragmentIndex'>,
  worldU: number,
  worldV: number,
  endU: number,
  endV: number,
  top: number,
  worldZ = 0,
  localTop = box.heightEnvelope,
  id?: string,
): void {
  const { originU: ou, originV: ov } = chunk;
  const { u, v, baseZ, spanU, spanV, heightEnvelope } = box;
  if (!isDistinctSpan(ou, u, spanU) || !isDistinctSpan(ov, v, spanV)) {
    throw new RangeError(
      id === undefined ? 'Collapsed object footprint' : `Collapsed footprint of ${id}`,
    );
  }
  const localMaxZ = f64AddUp(baseZ, heightEnvelope);
  froundUp(localMaxZ);
  bounds.minU = bounds.minV = bounds.minZ = Infinity;
  bounds.maxU = bounds.maxV = bounds.maxHeightZ = -Infinity;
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
}

interface GroundRange {
  us: AxisRange;
  vs: AxisRange;
}

function groundRange(origin: Point, f: SpatialFragment): GroundRange {
  const us = groundAxisRange(origin.u, f.u, positiveEnd(f.u, f.spanU, 'ground width'));
  const vs = groundAxisRange(origin.v, f.v, positiveEnd(f.v, f.spanV, 'ground depth'));
  // A ground rectangle needs one distinct output chunk per covered cell.
  uint32((us.last - us.first + 1) * (vs.last - vs.first + 1), 'ground chunk count');
  return { us, vs };
}

function appendGroundCell(
  chunk: DraftChunk<unknown>,
  fragmentIndex: number,
  bounds: MutableBounds,
  loU: number,
  hiU: number,
  loV: number,
  hiV: number,
): void {
  const { originU: ou, originV: ov } = chunk;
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
  include(bounds, lowU, lowV, 0);
  include(bounds, highU, highV, 0);
}

// A single fragment can cover many cells, and nested fragments can share all their cells.
function* packGround(
  fragments: readonly PackedFragment[],
  ground: readonly GroundRange[],
  chunkAt: (cellU: number, cellV: number) => DraftChunk<unknown>,
  primary: ReadonlyMap<string, number>,
  parentFirst?: readonly string[],
  budget?: ReadBudget,
): Generator<void> {
  const uSlice = { lo: 0, hi: 0 };
  const vSlice = { lo: 0, hi: 0 };
  let groundRows = 0;
  for (let fragmentIndex = 0; fragmentIndex < ground.length; fragmentIndex++) {
    const { us, vs } = ground[fragmentIndex]!;
    const f = fragments[fragmentIndex]!;
    for (let cellU = us.first; cellU <= us.last; cellU++) {
      readSlice(us, cellU, uSlice);
      for (let cellV = vs.first; cellV <= vs.last; cellV++) {
        readSlice(vs, cellV, vSlice);
        appendGroundCell(
          chunkAt(cellU, cellV),
          fragmentIndex,
          f.bounds,
          uSlice.lo,
          uSlice.hi,
          vSlice.lo,
          vSlice.hi,
        );
        if (!(++groundRows % 1024)) {
          yield;
        }
      }
    }
    for (const port of f.ports ?? []) {
      if (budget?.spent()) {
        yield;
      }
      const owner = chunkAt(us.first, vs.first);
      include(owner.bounds, f.u + port.u, f.v + port.v, port.z);
      include(f.bounds, f.u + port.u, f.v + port.v, port.z);
    }
  }

  // Columnar fragments are already in preorder. Authored scenes supply their primary order.
  for (let i = (parentFirst?.length ?? fragments.length) - 1; i >= 0; i--) {
    if (budget?.spent()) {
      yield;
    }
    const f = fragments[parentFirst ? primary.get(parentFirst[i]!)! : i]!;
    if (f.spatialHostId !== f.logicalContainerId) {
      union(fragments[primary.get(f.spatialHostId)!]!.bounds, f.bounds);
    }
  }
}

const objectKinds = ['nodes', 'landmarks'] as const;
const sectionKinds = ['corridors', 'edges'] as const;

// Both sources share the same pool layout. Progressive drafts keep only ranks until this pass.
function* finalizeChunkPools<T>(
  ordered: readonly DraftChunk<T>[],
  geometryRevision: number,
  writeObject: (
    target: Chunk['nodes'],
    offset: number,
    row: T,
    chunk: DraftChunk<T>,
    chunkIndex: number,
    rowIndex: number,
  ) => void,
): Generator<void, Chunk[]> {
  let totalNodes = 0;
  let totalLandmarks = 0;
  let totalGround = 0;
  let totalCorridors = 0;
  let totalEdges = 0;
  for (let i = 0; i < ordered.length; i++) {
    if (i && !(i % 1024)) {
      yield;
    }
    const c = ordered[i]!;
    totalNodes += c.nodes.length;
    totalLandmarks += c.landmarks.length;
    totalGround += c.ground.length;
    totalCorridors += c.corridors?.length ?? 0;
    totalEdges += c.edges?.length ?? 0;
  }

  const origins = new Float64Array(ordered.length * 3);
  const objects = {
    nodes: objectColumnPool(totalNodes),
    landmarks: objectColumnPool(totalLandmarks),
  };
  const ground = groundColumnPool(totalGround);
  const corridors = sectionColumnPool(totalCorridors);
  const sections = { corridors, edges: totalEdges ? sectionColumnPool(totalEdges) : corridors };
  const emptyNodes = objects.nodes.slice(0, 0);
  const emptyLandmarks = objects.landmarks.slice(0, 0);
  const emptyGround = ground.slice(0, 0);
  const emptySections = totalCorridors ? corridors.slice(0, 0) : corridors.full;
  const offsets = { nodes: 0, landmarks: 0, ground: 0, corridors: 0, edges: 0 };
  const chunks = new Array<Chunk>(ordered.length);
  let packWork = 0;
  for (let ci = 0; ci < ordered.length; ci++) {
    if (packWork >= 4096) {
      packWork = 0;
      yield;
    }
    packWork += 64;
    const c = ordered[ci]!;
    const originStart = ci * 3;
    origins[originStart] = c.originU;
    origins[originStart + 1] = c.originV;
    const chunk = {
      cellU: c.cellU,
      cellV: c.cellV,
      origin: origins.subarray(originStart, originStart + 3),
      bounds: c.bounds,
      geometryRevision,
      attributeRevision: 0,
      nodes: emptyNodes,
      landmarks: emptyLandmarks,
      ground: emptyGround,
      corridors: emptySections,
      edges: emptySections,
    };

    for (const kind of objectKinds) {
      const rows = c[kind];
      if (!rows.length) {
        continue;
      }
      const pool = objects[kind];
      const start = offsets[kind];
      for (let k = 0; k < rows.length; k++) {
        if (++packWork >= 4096) {
          packWork = 0;
          yield;
        }
        writeObject(pool.full, start + k, rows[k]!, c, ci, k);
      }
      offsets[kind] += rows.length;
      chunk[kind] = pool.slice(start, offsets[kind]);
    }

    if (c.ground.length) {
      const start = offsets.ground;
      const target = ground.full;
      for (const r of c.ground) {
        if (++packWork >= 4096) {
          packWork = 0;
          yield;
        }
        const offset = offsets.ground++;
        target.fragmentIndex[offset] = r.fragmentIndex;
        target.minU[offset] = r.minU;
        target.minV[offset] = r.minV;
        target.maxU[offset] = r.maxU;
        target.maxV[offset] = r.maxV;
      }
      chunk.ground = ground.slice(start, offsets.ground);
    }

    for (const kind of sectionKinds) {
      const rows = c[kind];
      if (!rows?.length) {
        continue;
      }
      const pool = sections[kind];
      const start = offsets[kind];
      for (const r of rows) {
        const offset = offsets[kind]++;
        pool.full.t0[offset] = r.t0;
        pool.full.t1[offset] = r.t1;
        pool.full.pathIndex[offset] = r.pathIndex;
        pool.full.spanIndex[offset] = r.spanIndex;
      }
      chunk[kind] = pool.slice(start, offsets[kind]);
    }
    chunks[ci] = chunk;
  }
  return chunks;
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
  const hasScene = 'scene' in input;
  check(
    hasScene === 'leaves' in input &&
      hasScene === 'branches' in input &&
      hasScene === 'portalLinks' in input,
    'Expected a placed scene or graph layout',
  );
  const scene = hasScene ? (input as GraphLayout).scene : (input as PlacedScene);
  check(isPlainObject(scene), 'Expected a placed scene');
  const rawCorridors = scene.corridors;
  const rawRoutes = scene.routes;
  let leaves: readonly LayoutLeaf[] = [];
  let branches: readonly LayoutBranch[] = [];
  if (hasScene) {
    leaves = captureLeaves(input.leaves);
    branches = captureBranches(input.branches);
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
  const { drafts, chunkAt } = createDrafts<ObjectRow>(origin);
  const { fragments, edges } = index;

  // Check all ranges and path ordinals before a large ground or path expands into cells.
  const ground = fragments.map((f) => groundRange(origin, f));
  function checkRouteEnd(id: string, end: EdgeEnd, u: number, v: number): void {
    const { entityId, portId } = end;
    if (portId === undefined) {
      return;
    }
    const port = index.ports.get(entityId)?.get(portId);
    const base = index.placements.get(entityId) ?? fragments[index.primary.get(entityId)!]!;
    if (
      !port ||
      !Number.isFinite(base.u) ||
      !Number.isFinite(base.v) ||
      !Number.isFinite(port.u) ||
      !Number.isFinite(port.v) ||
      u !== base.u + port.u ||
      v !== base.v + port.v
    ) {
      throw new RangeError(`Route ${id} misses port ${entityId}/${portId}`);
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
        throw new RangeError(`Duplicate corridor: ${id}`);
      }
      corridorIds.add(id);
      const segments = preparePath(points, origin, id);
      corridorPaths.push(segments);
      paths.push({ kind: 'corridors', pathIndex, segments });
    });
    forEachRow(rawRoutes, 'routes', ({ edgeId, points }) => {
      checkId(edgeId, 'route.edgeId');
      const pathIndex = index.edgeIndices.get(edgeId);
      if (pathIndex === undefined || edgePaths[pathIndex] !== undefined) {
        throw new RangeError(`Invalid route: ${edgeId}`);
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
  const layoutSpans: Float64Array | undefined = hasScene
    ? new Float64Array(totalObjects * 2)
    : undefined;
  const bounds = emptyBounds();
  const size = { spanU: 1, spanV: 1 };
  const indirectIds = new Map<object, string>();
  for (let row = 0; row < index.sources.length; row++) {
    const kind = row < index.nodes.length ? 'nodes' : 'landmarks';
    const entityIndex = kind === 'nodes' ? row : row - index.nodes.length;
    const { id, containerId, ports } = index[kind][entityIndex]!;
    const fragmentIndex = index.primary.get(containerId)!;
    const {
      u: worldU,
      v: worldV,
      baseZ: worldZ,
      heightEnvelope: height,
    } = index.placements.get(id)!;
    const source = index.sources[row]!;
    // A row can reuse its last footprint for different IDs. Check stored
    // IDs directly and remember indirect ones even if a getter caches its value.
    const previous = indirectIds.get(source);
    if (previous !== undefined) {
      throw new RangeError(`Changed source identity for ${previous}`);
    }
    const identity = Object.getOwnPropertyDescriptor(source, 'id');
    if (identity && Object.hasOwn(identity, 'value')) {
      if (identity.value !== id) {
        throw new RangeError(`Changed source identity for ${id}`);
      }
    } else {
      indirectIds.set(source, id);
    }
    readFootprint(source.footprint, id, size);
    const { spanU, spanV } = size;
    if (layoutSpans) {
      layoutSpans[row * 2] = spanU;
      layoutSpans[row * 2 + 1] = spanV;
    }
    const endU = positiveEnd(worldU, spanU, 'footprint width');
    const endV = positiveEnd(worldV, spanV, 'footprint depth');
    const { top, baseZ, heightEnvelope, localTop } = verticalExtent(id, worldZ, height);
    const chunk = chunkAt(cellAt(worldU, origin.u), cellAt(worldV, origin.v));
    const ou = chunk.originU;
    const ov = chunk.originV;
    const u = local(worldU, ou);
    const v = local(worldV, ov);
    const object = { entityIndex, fragmentIndex, u, v, baseZ, heightEnvelope, spanU, spanV };
    includeEntityBounds(
      bounds,
      chunk,
      object,
      worldU,
      worldV,
      endU,
      endV,
      top,
      worldZ,
      localTop,
      id,
    );
    for (const port of ports) {
      checkPort(port, spanU, spanV, id, height);
      include(bounds, worldU + port.u, worldV + port.v, worldZ + port.z);
      include(bounds, ou + u + port.u, ov + v + port.v, baseZ + port.z);
    }
    union(chunk.bounds, bounds);
    union(fragments[fragmentIndex]!.bounds, bounds);
    chunk[kind].push(object);
  }

  if (layoutSpans) {
    const spans = layoutSpans;
    for (let i = 0; i < edges.length; i++) {
      check((edges[i]!.weight ?? 0) >= 0, 'Invalid routing weight');
    }
    buildRouteEnds(
      {
        origin,
        links: readPortalLinks((input as GraphLayout).portalLinks),
        parents: index.parents,
        getPrimary(id) {
          const primaryIndex = index.primary.get(id);
          return primaryIndex === undefined ? undefined : fragments[primaryIndex];
        },
        leaves,
        branches,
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
  }

  drain(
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
    }),
  );

  drain(packGround(fragments, ground, chunkAt, index.primary, index.parentFirst));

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
        const sections: SectionRow[] = (chunk[kind] ??= []);
        sections.push({ pathIndex, spanIndex, t0, t1 });
        include(chunk.bounds, horizontal ? start : fixed, horizontal ? fixed : start, 0);
        include(chunk.bounds, horizontal ? end : fixed, horizontal ? fixed : end, 0);
      });
      spanIndex++;
    }
  }
  for (const path of paths) {
    packPath(path.segments, path.pathIndex, path.kind);
  }

  const ordered = drafts.sort((a, b) => a.cellU - b.cellU || a.cellV - b.cellV);
  const chunks = drain(
    finalizeChunkPools(ordered, geometryRevision, (target, offset, row) => {
      target.spanU[offset] = row.spanU;
      target.spanV[offset] = row.spanV;
      target.entityIndex[offset] = row.entityIndex;
      target.fragmentIndex[offset] = row.fragmentIndex;
      target.u[offset] = row.u;
      target.v[offset] = row.v;
      target.baseZ[offset] = row.baseZ;
      target.heightEnvelope[offset] = row.heightEnvelope;
    }),
  );
  return {
    schemaVersion: SNAPSHOT_VERSION,
    geometryRevision,
    origin,
    chunks,
    fragments,
    leaves,
    branches,
    nodes: index.nodes,
    landmarks: index.landmarks,
    edges,
    containers: index.containers,
    corridorIds: [...corridorIds],
    corridorSpans,
    edgeSpans,
  };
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
  const byContainerId = new Map<string, number>();
  const ground = new Array<GroundRange>(fragCount);

  for (let i = 0; i < fragCount; i++) {
    if (budget.spent()) {
      yield;
    }
    const f = rawFragments[i]!;
    const ports = containerPorts?.[fragmentOwners[i]!] ?? f.ports ?? [];
    const bounds = emptyBounds();
    fragments[i] = { ...f, ports, bounds };
    byContainerId.set(f.logicalContainerId, i);
    ground[i] = groundRange(origin, f);
  }

  const { drafts, chunkAt } = createDrafts<number>(origin);

  // Entities are visited strictly in source rank order so entityIndex per chunk is naturally ascending.
  const bounds = emptyBounds();
  const box = { u: 0, v: 0, baseZ: 0, spanU: 0, spanV: 0, heightEnvelope: 0 };
  for (let rank = 0; rank < n; rank++) {
    if (rank && !(rank % 1024)) {
      yield;
    }
    const worldU = posU[rank]!;
    const worldV = posV[rank]!;
    const su = spanU[rank]!;
    const sv = spanV[rank]!;
    const height = envelopes[rank]!;
    const endU = positiveEnd(worldU, su, 'footprint width');
    const endV = positiveEnd(worldV, sv, 'footprint depth');
    const chunk = chunkAt(cellAt(worldU, origin.u), cellAt(worldV, origin.v));
    box.u = local(worldU, chunk.originU);
    box.v = local(worldV, chunk.originV);
    box.spanU = su;
    box.spanV = sv;
    box.heightEnvelope = Math.fround(height);
    includeEntityBounds(bounds, chunk, box, worldU, worldV, endU, endV, height);
    union(chunk.bounds, bounds);
    union(fragments[fragOfRank[rank]!]!.bounds, bounds);
    if (rank < nodeCount) {
      chunk.nodes.push(rank);
    } else {
      chunk.landmarks.push(rank);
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

  yield* packGround(fragments, ground, chunkAt, byContainerId, undefined, budget);

  const ordered = yield* stableSort(drafts, (a, b) => a.cellU - b.cellU || a.cellV - b.cellV);
  const entityChunk = new Uint32Array(n);
  const entityRow = new Uint32Array(n);
  const chunks = yield* finalizeChunkPools(ordered, 0, (target, offset, rank, chunk, ci, row) => {
    entityChunk[rank] = ci;
    entityRow[rank] = row;
    target.spanU[offset] = spanU[rank]!;
    target.spanV[offset] = spanV[rank]!;
    target.entityIndex[offset] = rank < nodeCount ? rank : rank - nodeCount;
    target.fragmentIndex[offset] = fragOfRank[rank]!;
    target.u[offset] = local(posU[rank]!, chunk.originU);
    target.v[offset] = local(posV[rank]!, chunk.originV);
    target.baseZ[offset] = 0;
    target.heightEnvelope[offset] = Math.fround(envelopes[rank]!);
  });

  const emptySpans = pathSpanColumns(new Uint32Array(1), []);
  return {
    snapshot: {
      schemaVersion: SNAPSHOT_VERSION,
      geometryRevision: 0,
      leaves: [],
      branches: [],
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
