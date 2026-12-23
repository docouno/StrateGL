import { packedLineCoordinate } from '../segment.js';
import { check } from '../guards.js';
import { axisRange, boundary, cellAt } from './grid.js';
import type { Edge, EdgeRoute, GraphLayout, Point, LayoutContact } from './model.js';
import { representablePath } from './path.js';
import { across, axisOf, type Axis } from './route-contacts.js';
import { parallelPath, rayPath } from './route-ray.js';
import { Lanes, type End } from './route-lanes.js';
import { solve, unfold, Vertex } from './route-network.js';
import {
  laneShift,
  prepareRouteIndex,
  type Endpoint,
  type Region,
  type RouteEdgeEntry,
  type RouteIndex,
} from './route-index.js';

export type EdgeRouteResult =
  | { readonly status: 'routed'; readonly edge: Edge; readonly route: EdgeRoute }
  | { readonly status: 'blocked'; readonly edge: Edge };

export interface EdgeRouter {
  route(edgeId: string): EdgeRouteResult;
}

interface TracedEdge {
  readonly edgeId: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly route?: EdgeRoute;
  readonly doors: LayoutContact[];
}

function lost(base: number, offset: number, grid: number): boolean {
  if (Number.isInteger(offset)) {
    return false;
  }
  // An interior port can round onto a different interior position too.
  // Allow one Float32 step within a unit interval for decimal offsets.
  const world = base + offset;
  const actual = world - base;
  if (Number.isInteger(actual) || Math.abs(actual - offset) > 2 ** -24) {
    return true;
  }
  // The coordinate along the face is constant on the first leg. Its
  // fractional part must survive the chunk subtraction and both GPU words.
  const anchor = boundary(grid, cellAt(world, grid));
  return Number.isInteger(packedLineCoordinate(world - anchor));
}

function drawable(points: Point[], origin: Point): boolean {
  let count = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const axis = a.u === b.u ? 'v' : 'u';
    const range = axisRange(origin[axis], Math.min(a[axis], b[axis]), Math.max(a[axis], b[axis]));
    count += range.last - range.first + 1;
    if (count > 0xffff_ffff || !representablePath(range)) {
      return false;
    }
  }
  return true;
}

type Anchor = Region | Endpoint;

function capture(
  anchor: Anchor,
  portId: string | undefined,
  origin: Point,
  path: Region[],
): End | undefined {
  const temporary = !('region' in anchor);
  // The first physical exit covers every coincident wrapper. An addressed
  // room with no exit below the common ancestor encloses the other end.
  const region = temporary ? anchor : anchor.container ? path[0] : anchor.region;
  if (!region) {
    return;
  }
  const box = temporary ? anchor.box : anchor;
  const port = temporary || portId === undefined ? undefined : anchor.ports!.get(portId)!;
  const u = temporary ? 0.5 : (port?.u ?? box.spanU / 2);
  const v = port?.v ?? 0;
  if (lost(box.u, u, origin.u) || lost(box.v, v, origin.v)) {
    return;
  }
  const point = { u: box.u + u, v: box.v + v };
  const side = port?.side ?? 'vMin';
  const key = across(axisOf(side));
  return {
    vertex: new Vertex(point),
    // All door axes are integer or half-integer. A decimal projection
    // rounded onto one of them must turn before it passes a door.
    roundedToPortal: !!port && Number.isInteger(point[key] * 2) && !Number.isInteger(port[key] * 2),
    box,
    temporary,
    port,
    side,
    region,
    container: temporary || anchor.container,
  };
}

function ancestry(a: Region, b: Region) {
  const paths: Region[][] = [[], []];
  while (a !== b) {
    const i = a.depth >= b.depth ? 0 : 1;
    const node = i === 0 ? a : b;
    const parent = node.parent!;
    if (i === 0) {
      a = parent;
    } else {
      b = parent;
    }
    if (node.u !== parent.u || node.v !== parent.v) {
      paths[i]!.push(node);
    }
  }
  return { paths, lca: a };
}

// The shortest common case uses just two lanes above unit slots. A
// column at the edge of either slot is clear throughout the grid.
function rowPath(a: End, b: End, paths: Region[][]): Point[] | undefined {
  if (
    paths[0]!.length ||
    paths[1]!.length ||
    a.container ||
    b.container ||
    a.side !== 'vMin' ||
    b.side !== 'vMin'
  ) {
    return;
  }
  const p = a.vertex.point,
    q = b.vertex.point;
  const top = p.v - 0.5,
    bottom = q.v - 0.5;
  if (Number.isInteger(top) || Number.isInteger(bottom)) {
    return;
  }
  if (top === bottom && p.u !== q.u) {
    return [p, { u: p.u, v: top }, { u: q.u, v: top }, q];
  }
  if (
    !a.region.grid ||
    !b.region.grid ||
    a.port ||
    b.port ||
    a.box.spanU !== 1 ||
    a.box.spanV !== 1 ||
    b.box.spanU !== 1 ||
    b.box.spanV !== 1
  ) {
    return;
  }
  const u = Math.min(p.u, q.u) + (p.u === q.u ? -1 : 1);
  if (Number.isInteger(u)) {
    return;
  }
  return [p, { u: p.u, v: top }, { u, v: top }, { u, v: bottom }, { u: q.u, v: bottom }, q];
}

function precise(a: Point, b: Point, origin: Point) {
  const axis = (key: Axis) => {
    const start = a[key],
      end = b[key];
    if (start === end) {
      return false;
    }
    const low = boundary(origin[key], cellAt(Math.min(start, end), origin[key]));
    return packedLineCoordinate(start - low) !== packedLineCoordinate(end - low);
  };
  return (a.u === b.u && a.v === b.v) || axis('u') || axis('v');
}

function touches(point: Point, { box }: End) {
  return (
    point.u >= box.u &&
    point.u <= box.u + box.spanU &&
    point.v >= box.v &&
    point.v <= box.v + box.spanV
  );
}

export function traceAnchors(
  origin: Point,
  source: Anchor,
  sourcePort: string | undefined,
  target: Anchor,
  targetPort: string | undefined,
  sourceId: string,
  targetId: string,
  doors?: LayoutContact[],
): Point[] | undefined {
  const { paths, lca } = ancestry(
    'region' in source ? source.region : source,
    'region' in target ? target.region : target,
  );
  const first = capture(source, sourcePort, origin, paths[0]!);
  const last = capture(target, targetPort, origin, paths[1]!);
  if (!first || !last) {
    return;
  }
  // Two temporary entrances share the empty ID. Their physical order
  // remains stable across changes to the set of resident packets.
  const reverse =
    first.temporary && last.temporary
      ? (first.box.u - last.box.u || first.box.v - last.box.v) > 0
      : sourceId > targetId || (sourceId === targetId && (sourcePort ?? '') > (targetPort ?? ''));
  if (reverse) {
    paths.reverse();
  }
  const a = reverse ? last : first,
    b = reverse ? first : last;
  const p = a.vertex.point,
    q = b.vertex.point;
  if (p.u === q.u && p.v === q.v && (a.container || b.container || a.side === b.side)) {
    return;
  }
  // An addressed room is a closed obstacle even at an exposed corner.
  // A temporary ancestor, in contrast, must be approached from within.
  if (
    a.container &&
    b.container &&
    !a.temporary &&
    !b.temporary &&
    (touches(p, b) || touches(q, a))
  ) {
    return;
  }
  if (!precise(p, q, origin)) {
    return;
  }
  const accept = (candidate: Point[] | undefined, crossings = doors) => {
    if (!candidate) {
      return;
    }
    if (drawable(candidate, origin)) {
      if (reverse) {
        crossings?.reverse();
      }
      return reverse ? candidate.reverse() : candidate;
    }
    if (crossings) {
      crossings.length = 0;
    }
  };
  const direct = accept(rowPath(a, b, paths) ?? rayPath(a, b, paths, lca, doors));
  if (direct) {
    return direct;
  }
  const u = laneShift(lca, 'u'),
    v = laneShift(lca, 'v');
  const shift = u || v ? { u, v } : undefined;
  // A non-half-cell projection can lose the last sliver before a
  // chunk boundary. Exclude that extension while comparing alternatives.
  const valid = (turn: Point, point: Point, axis: Axis) => {
    if (shift && (turn.u + u - u !== turn.u || turn.v + v - v !== turn.v)) {
      return false;
    }
    const x = turn[axis],
      y = point[axis];
    if (Number.isInteger(2 * x) && Number.isInteger(2 * y)) {
      return true;
    }
    return representablePath(axisRange(origin[axis], Math.min(x, y), Math.max(x, y)));
  };
  const lanes = new Lanes([a, b], shift);
  const path = lanes.build(paths, lca)
    ? solve(lanes.ends[0]!, lanes.ends[1]!, shift || a.port || b.port ? valid : undefined)
    : undefined;
  const regions = lanes.regionCount;
  const alternative = parallelPath(a, b, paths, lca, path, regions, shift, accept, doors);
  if (alternative) {
    return alternative;
  }
  if (!path) {
    return;
  }
  let points = unfold(path, doors);
  if (shift) {
    points = points.map((p) => ({ u: p.u + u, v: p.v + v }));
  }
  if (!drawable(points, origin)) {
    return;
  }
  if (reverse) {
    doors?.reverse();
  }
  return reverse ? points.reverse() : points;
}

function trace(
  index: RouteIndex,
  entry: RouteEdgeEntry,
  doors?: LayoutContact[],
): Point[] | undefined {
  return traceAnchors(
    index.origin,
    index.ends.get(entry.sourceId)!,
    entry.sourcePort,
    index.ends.get(entry.targetId)!,
    entry.targetPort,
    entry.sourceId,
    entry.targetId,
    doors,
  );
}

function lookupEdge(index: RouteIndex, edgeId: string): RouteEdgeEntry {
  check(typeof edgeId === 'string', 'Unknown edge ID');
  const entry = index.edges.get(edgeId);
  check(entry !== undefined, 'Unknown edge ID');
  return entry;
}

export function routeEdgePath(index: RouteIndex, edgeId: string): TracedEdge {
  const entry = lookupEdge(index, edgeId);
  const doors: LayoutContact[] = [];
  const points = trace(index, entry, doors);
  return {
    doors,
    edgeId,
    sourceId: entry.sourceId,
    targetId: entry.targetId,
    ...(points ? { route: { edgeId, points } } : {}),
  };
}

export function routeEdge(index: RouteIndex, edgeId: string): EdgeRouteResult {
  const entry = lookupEdge(index, edgeId);
  check(entry.edge !== undefined, 'Missing layout edge');
  const points = trace(index, entry);
  return points
    ? { status: 'routed', edge: entry.edge, route: { edgeId, points } }
    : { status: 'blocked', edge: entry.edge };
}

/** Index an immutable layout once. A request can use neighboring rooms
 * and their free lanes where the placement mode allows transit. */
export function createEdgeRouter(layout: GraphLayout): EdgeRouter {
  const index = prepareRouteIndex(layout);
  return { route: (id) => routeEdge(index, id) };
}
