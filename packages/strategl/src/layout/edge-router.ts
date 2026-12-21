import { isDistinctLineSpan, packedLineCoordinate, pointAt } from '../segment.js';
import { check } from '../guards.js';
import { axisRange, boundary, cellAt, type AxisRange } from './grid.js';
import type { Edge, EdgeRoute, GraphLayout, Point, Port } from './model.js';
import { pathParameter } from './path.js';
import { approach, leaveFreeSide, midpoint } from './route-contacts.js';
import {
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
}

interface Branch {
  region: Region;
  onBoundary: boolean;
  readonly neighbor?: Region;
  readonly turn?: number;
  readonly points: Point[];
  readonly side: Port['side'];
  readonly unit: boolean;
  readonly box: Region['box'];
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

/** Leave on the declared normal, then follow the item's own clearance
 * up to the horizontal lane above its shelf. */
function exit(owner: Endpoint, portId: string | undefined, origin: Point): Branch | undefined {
  const { u: x, v: y, spanU, spanV, region, container } = owner;
  const port = portId === undefined ? undefined : owner.ports!.get(portId)!;
  const side = port?.side ?? 'vMin';
  const u = port?.u ?? spanU / 2;
  const v = port?.v ?? 0;
  if (lost(x, u, origin.u) || lost(y, v, origin.v)) {
    return;
  }
  const start = { u: x + u, v: y + v };
  const points = [start];
  if (container && region.contacts) {
    const portExit = region.contacts.ports.get(port);
    if (!portExit) {
      return;
    }
    // A neighbor exit can only enter that neighbor directly. A free
    // exit turns once we know which row the other branch reaches.
    return {
      region,
      points,
      side,
      onBoundary: true,
      unit: false,
      box: owner,
      ...portExit,
    };
  }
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
    box: owner,
  };
}

function ascend(branch: Branch, parent = branch.region.parent!, sameRow = false): boolean {
  const { region, points } = branch;
  branch.region = parent;
  if (region.u === parent.u && region.v === parent.v) {
    return true;
  }
  if (branch.onBoundary) {
    // All coincident wrappers are crossed at the named container port.
    branch.onBoundary = false;
    return (
      !branch.neighbor &&
      (branch.turn === undefined ||
        leaveFreeSide(region, branch.side, branch.turn, sameRow, points))
    );
  }
  if (region.contacts) {
    const { top } = region.contacts;
    const u = region.u + top;
    return u - region.u === top && approach(region, points, 'vMin', { u, v: region.v });
  }
  const u = region.u + 0.5;
  const v = region.v - 0.5;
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

function finish(a: Branch, b: Branch): Point[] | undefined {
  const points = a.points;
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

/** A folded path must still pass through the chosen point on the normal.
 * A named container may start or end there, never occupy the other side. */
function crosses(
  points: readonly Point[],
  crossing: Point,
  side: Port['side'],
  fromBoundary: boolean,
  toBoundary: boolean,
): boolean {
  const axis = side === 'uMin' || side === 'uMax' ? 'u' : 'v';
  const along = axis === 'u' ? 'v' : 'u';
  const sign = side === 'uMax' || side === 'vMax' ? 1 : -1;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    if (
      a[along] === crossing[along] &&
      b[along] === crossing[along] &&
      (fromBoundary ? i === 1 : sign * (crossing[axis] - a[axis]) > 0) &&
      (toBoundary ? i === points.length - 1 : sign * (b[axis] - crossing[axis]) > 0)
    ) {
      return true;
    }
  }
  return false;
}

function join(a: Branch, b: Branch): Point[] | undefined {
  // Two container ports can name the same exposed corner. Their separate
  // turns back to the row must not manufacture a loop with no span.
  if (
    a.onBoundary &&
    b.onBoundary &&
    a.points[0]!.u === b.points[0]!.u &&
    a.points[0]!.v === b.points[0]!.v
  ) {
    return;
  }
  const grid = a.region === b.region && a.unit && b.unit;
  while (a.region !== b.region) {
    // Test the pair before taking either exit to the parent. A port on a
    // free side still uses its own outward lane, even for adjacent regions.
    if (a.region.depth !== b.region.depth) {
      if (!ascend(a.region.depth > b.region.depth ? a : b)) {
        return;
      }
      continue;
    }
    const face = a.region.contacts?.neighbors.get(b.region);
    if (face && ((!a.onBoundary && !b.onBoundary) || a.neighbor || b.neighbor)) {
      if (
        (a.onBoundary && b.onBoundary) ||
        (a.onBoundary && a.neighbor !== b.region) ||
        (b.onBoundary && b.neighbor !== a.region)
      ) {
        return;
      }
      const crossing = a.onBoundary
        ? a.points[0]
        : b.onBoundary
          ? b.points[0]
          : midpoint(a.region, face);
      if (
        !crossing ||
        (!a.onBoundary && !approach(a.region, a.points, face.side, crossing)) ||
        (!b.onBoundary &&
          !approach(b.region, b.points, b.region.contacts!.neighbors.get(a.region)!.side, crossing))
      ) {
        return;
      }
      const points = finish(a, b);
      return points && crosses(points, crossing, face.side, a.onBoundary, b.onBoundary)
        ? points
        : undefined;
    }
    const parentA = a.region.parent!;
    const parentB = b.region.parent!;
    const sameRow = parentA === parentB && a.region.v === b.region.v;
    if (!ascend(a, parentA, sameRow) || !ascend(b, parentB, sameRow)) {
      return;
    }
  }
  // An endpoint encloses the other. Leaving it would leave the LCA.
  if (a.onBoundary || b.onBoundary) {
    return;
  }
  const from = a.points[a.points.length - 1]!.v;
  const to = b.points[b.points.length - 1]!.v;
  if (from !== to) {
    // If the next row starts on the normal of a free bottom-left corner,
    // a return along the left inset would retrace the exit. Follow the
    // opposite edge of that box, which is an exact tangent to both rows.
    const upper = from < to ? a : b;
    const corner =
      upper.side === 'uMin' && upper.turn === 0 && upper.points[0]!.v === Math.max(from, to);
    const u = grid
      ? Math.min(a.box.u, b.box.u) - 0.5
      : corner
        ? upper.box.u + upper.box.spanU
        : a.region.u + 0.5;
    if (!corner && Number.isInteger(u)) {
      return;
    }
    a.points.push({ u, v: from }, { u, v: to });
  }
  return finish(a, b);
}

function cuts(
  start: number,
  end: number,
  from: number,
  to: number,
  first: number,
  last: number,
): boolean {
  const a = pathParameter(start, end, first);
  const b = pathParameter(start, end, last);
  if (!(a > 0 && b < 1 && (first === last || a < b))) {
    return false;
  }
  const left = pointAt(start - from, end - from, a);
  const right = pointAt(start - to, end - to, b);
  return start < end
    ? isDistinctLineSpan(start - from, left) && isDistinctLineSpan(right, end - to)
    : isDistinctLineSpan(left, start - from) && isDistinctLineSpan(end - to, right);
}

/** At most Uint32 cells. Full interior slices are 16 units apart, so
 * only the two partial ends can collapse. Check both path orientations. */
function representable({ origin, min, max, first, last }: AxisRange): boolean {
  const lo = boundary(origin, first);
  if (first === last) {
    return isDistinctLineSpan(min - lo, max - lo);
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

// A Region denotes its entrance. An Endpoint denotes the actual entity,
// including a container which must leave on its own outward normal.
type Anchor = Region | Endpoint;

function start(anchor: Anchor, port: string | undefined, origin: Point): Branch | undefined {
  if ('region' in anchor) {
    return exit(anchor, port, origin);
  }
  const u = anchor.u + 0.5;
  const v = anchor.v - 0.5;
  if (Number.isInteger(u) || Number.isInteger(v)) {
    return;
  }
  return {
    region: anchor,
    points: [
      { u, v: anchor.v },
      { u, v },
    ],
    onBoundary: true,
    side: 'vMin',
    unit: false,
    box: anchor.box,
  };
}

function encloses(boundary: Region, region: Region): boolean {
  while (region.depth > boundary.depth) {
    region = region.parent!;
  }
  return region === boundary;
}

/** Reach the entrance from inside the common region. Its outer lane may
 * not exist or even be representable, so never construct that exit. */
function inside(region: Region, inner: Branch | undefined): Point[] | undefined {
  const u = region.u + 0.5;
  if (!inner || Number.isInteger(u)) {
    return;
  }
  while (inner.region !== region) {
    if (!ascend(inner)) {
      return;
    }
  }
  if (inner.onBoundary) {
    return;
  }
  const points = inner.points;
  points.push({ u, v: points[points.length - 1]!.v }, { u, v: region.v });
  compact(points);
  if (
    points.length > 1 &&
    points[points.length - 2]!.v > region.v &&
    outward(inner.side, points[0]!, points[1]!)
  ) {
    return points;
  }
}

/** Expand only the two physical branches. Both map and snapshot callers
 * use the same lane, normal and chunk-precision checks. */
export function traceAnchors(
  origin: Point,
  source: Anchor,
  sourcePort: string | undefined,
  target: Anchor,
  targetPort: string | undefined,
): Point[] | undefined {
  let points: Point[] | undefined;
  if (!('region' in source) && encloses(source, 'region' in target ? target.region : target)) {
    points = inside(source, start(target, targetPort, origin))?.reverse();
  } else if (
    !('region' in target) &&
    encloses(target, 'region' in source ? source.region : source)
  ) {
    points = inside(target, start(source, sourcePort, origin));
  } else {
    const a = start(source, sourcePort, origin);
    const b = start(target, targetPort, origin);
    points = a && b && join(a, b);
  }
  return points && drawable(points, origin) ? points : undefined;
}

function trace(index: RouteIndex, entry: RouteEdgeEntry): Point[] | undefined {
  return traceAnchors(
    index.origin,
    index.ends.get(entry.sourceId)!,
    entry.sourcePort,
    index.ends.get(entry.targetId)!,
    entry.targetPort,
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
  const points = trace(index, entry);
  return {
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

/** Prepare an immutable layout once, then expand only the two requested branches. */
export function createEdgeRouter(layout: GraphLayout): EdgeRouter {
  const index = prepareRouteIndex(layout);
  return { route: (id) => routeEdge(index, id) };
}
