import { pointAt } from '../segment.js';
import { check } from '../guards.js';
import { axisRange, boundary, type AxisRange } from './grid.js';
import type { Edge, EdgeEnd, EdgeRoute, GraphLayout, Point, Port } from './model.js';
import { pathParameter } from './path.js';
import { prepareRouteIndex, type Endpoint, type Region, type RouteIndex } from './route-index.js';

export type EdgeRouteResult =
  | { readonly status: 'routed'; readonly edge: Edge; readonly route: EdgeRoute }
  | { readonly status: 'blocked'; readonly edge: Edge };

export interface EdgeRouter {
  route(edgeId: string): EdgeRouteResult;
}

interface Branch {
  region: Region;
  onBoundary: boolean;
  readonly points: Point[];
  readonly side: Port['side'];
  readonly unit: boolean;
  readonly left: number;
}

function lost(base: number, offset: number) {
  if (Number.isInteger(offset)) {
    return false;
  }
  // An interior port can round onto a different interior position too.
  // Allow one Float32 step within a unit interval for decimal offsets.
  const actual = base + offset - base;
  return Number.isInteger(actual) || Math.abs(actual - offset) > 2 ** -24;
}

/** Leave on the declared normal, then follow the item's own clearance
 * up to the horizontal lane above its shelf. */
function exit(owner: Endpoint, end: EdgeEnd): Branch | undefined {
  const { u: x, v: y, spanU, spanV, region, container } = owner;
  const port = end.portId === undefined ? undefined : owner.ports!.get(end.portId)!;
  const side = port?.side ?? 'vMin';
  const u = port?.u ?? spanU / 2;
  const v = port?.v ?? 0;
  if (lost(x, u) || lost(y, v)) {
    return;
  }
  const start = { u: x + u, v: y + v };
  const points = [start];
  const top = y - 0.5;
  if (Number.isInteger(top)) {
    return;
  }
  let lane = start.u;
  if (side !== 'vMin') {
    lane = side === 'uMax' ? x + spanU + 0.5 : x - 0.5;
    const turn = side === 'vMax' ? y + spanV + 0.5 : start.v;
    if (Number.isInteger(lane) || (side === 'vMax' && Number.isInteger(turn))) {
      return;
    }
    if (side === 'vMax') {
      points.push({ u: start.u, v: turn });
    }
    points.push({ u: lane, v: turn });
  }
  points.push({ u: lane, v: top });
  return {
    region,
    points,
    side,
    onBoundary: container,
    unit: !container && spanU === 1 && spanV === 1,
    left: x,
  };
}

function ascend(branch: Branch): boolean {
  const { region, points } = branch;
  const parent = region.parent!;
  branch.region = parent;
  if (region.offsetU === 0 && region.offsetV === 0) {
    return true;
  }
  if (branch.onBoundary) {
    // All coincident wrappers are crossed at the named container port.
    branch.onBoundary = false;
    return true;
  }
  const u = parent.u + (region.offsetU + 0.5);
  const v = parent.v + (region.offsetV - 0.5);
  if (Number.isInteger(u) || Number.isInteger(v)) {
    return false;
  }
  points.push({ u, v: points[points.length - 1]!.v }, { u, v });
  return true;
}

/** Remove collinear detours, including complete retraces. Never cut a corner. */
function compact(points: Point[]): void {
  let n = 0;
  for (const point of points) {
    while (n >= 2) {
      const a = points[n - 2]!;
      const b = points[n - 1]!;
      if (!(a.u === b.u && b.u === point.u) && !(a.v === b.v && b.v === point.v)) {
        break;
      }
      n--;
    }
    const last = points[n - 1];
    if (!last || point.u !== last.u || point.v !== last.v) {
      points[n++] = point;
    }
  }
  points.length = n;
}

function outward(side: Port['side'], a: Point, b: Point): boolean {
  switch (side) {
    case 'uMin':
      return b.u < a.u;
    case 'uMax':
      return b.u > a.u;
    case 'vMin':
      return b.v < a.v;
    case 'vMax':
      return b.v > a.v;
  }
}

function join(a: Branch, b: Branch): Point[] | undefined {
  const grid = a.region === b.region && a.unit && b.unit;
  while (a.region !== b.region) {
    if (!ascend(a.region.depth >= b.region.depth ? a : b)) {
      return;
    }
  }
  // An endpoint encloses the other. Leaving it would leave the LCA.
  if (a.onBoundary || b.onBoundary) {
    return;
  }
  const points = a.points;
  const from = points[points.length - 1]!.v;
  const to = b.points[b.points.length - 1]!.v;
  if (from !== to) {
    const u = grid ? Math.min(a.left, b.left) - 0.5 : a.region.u + 0.5;
    if (Number.isInteger(u)) {
      return;
    }
    points.push({ u, v: from }, { u, v: to });
  }
  for (let i = b.points.length - 1; i >= 0; i--) {
    points.push(b.points[i]!);
  }
  compact(points);
  const n = points.length;
  if (
    n > 1 &&
    outward(a.side, points[0]!, points[1]!) &&
    outward(b.side, points[n - 1]!, points[n - 2]!)
  ) {
    return points;
  }
}

/** Both words of an endpoint are stored separately. A nonzero direction
 * alone does not ensure the cut endpoints survive that conversion. */
function distinct(a: number, b: number) {
  const hi = Math.fround(a);
  return (
    Math.fround(b - a) > 0 && (hi !== Math.fround(b) || Math.fround(a - hi) !== Math.fround(b - hi))
  );
}

function cuts(start: number, end: number, from: number, to: number, first: number, last: number) {
  const a = pathParameter(start, end, first);
  const b = pathParameter(start, end, last);
  if (!(a > 0 && b < 1 && (first === last || a < b))) {
    return false;
  }
  const left = pointAt(start - from, end - from, a);
  const right = pointAt(start - to, end - to, b);
  return start < end
    ? distinct(start - from, left) && distinct(right, end - to)
    : distinct(left, start - from) && distinct(end - to, right);
}

/** At most Uint32 cells. Full interior slices are 16 units apart, so
 * only the two partial ends can collapse. Check both path orientations. */
function representable({ origin, min, max, first, last }: AxisRange): boolean {
  const lo = boundary(origin, first);
  if (first === last) {
    return distinct(min - lo, max - lo);
  }
  const next = boundary(origin, first + 1);
  const hi = boundary(origin, last);
  return cuts(min, max, lo, hi, next, hi) && cuts(max, min, hi, lo, hi, next);
}

function drawable(points: Point[], origin: Point): boolean {
  let count = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const axis = a.u === b.u ? 'v' : 'u';
    const range = axisRange(origin[axis], Math.min(a[axis], b[axis]), Math.max(a[axis], b[axis]));
    count += range.last - range.first + 1;
    if (count > 0xffff_ffff || !representable(range)) {
      return false;
    }
  }
  return true;
}

export function routeEdge(index: RouteIndex, edgeId: string): EdgeRouteResult {
  const edge = index.edges.get(edgeId);
  check(edge !== undefined, 'Unknown edge ID');
  const a = exit(index.ends.get(edge.source.entityId)!, edge.source);
  const b = exit(index.ends.get(edge.target.entityId)!, edge.target);
  const points = a && b && join(a, b);
  return points && drawable(points, index.origin)
    ? { status: 'routed', edge, route: { edgeId, points } }
    : { status: 'blocked', edge };
}

/** Prepare an immutable layout once, then expand only the two requested branches. */
export function createEdgeRouter(layout: GraphLayout): EdgeRouter {
  const { routing: index } = prepareRouteIndex(layout, 'borrow');
  return { route: (id) => routeEdge(index, id) };
}
