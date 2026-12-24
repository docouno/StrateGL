import { above, first, advance, reach, slotGap } from './route-clearance.js';
import type { Box } from './graph.js';
import type { LayoutContact, LayoutLeaf, Point } from './model.js';
import type { Region } from './route-index.js';
import type { End } from './route-lanes.js';
import { across, axisOf, sign, far, locate, through, type Axis } from './route-contacts.js';

const walls = { u: ['uMin', 'uMax'], v: ['vMin', 'vMax'] } as const;

interface Item {
  readonly box: Box;
  readonly region?: Region;
}
export interface Row {
  readonly top: number;
  bottom: number;
  readonly items: Item[];
}
export function rows(items: Item[]): Row[] {
  const out: Row[] = [];
  for (const item of items.sort((a, b) => a.box.v - b.box.v || a.box.u - b.box.u)) {
    const box = item.box;
    let row = out.at(-1);
    if (row?.top !== box.v) {
      out.push((row = { top: box.v, bottom: box.v, items: [] }));
    }
    row.bottom = Math.max(row.bottom, far(box, 'v'));
    row.items.push(item);
  }
  return out;
}

// The entire rectangular grid is occupied for routing purposes, including
// reserved rows and the unfinished tail. No slot enumeration is necessary.
function hitsGrid(
  grid: NonNullable<LayoutLeaf['grid']>,
  axis: Axis,
  start: number,
  end: number,
  pos: number,
  startTurn: boolean,
  endTurn: boolean,
) {
  const key = across(axis);
  const n = key === 'u' ? grid.columns : grid.rows;
  const base = grid[key];
  if (pos < base || pos > base + 2 * n - 1 || slotGap(pos, base)) {
    return false;
  }
  const limit = axis === 'u' ? grid.columns : grid.rows;
  let cell = Math.max(0, Math.floor((Math.floor(start) - grid[axis]) / 2));
  const stop = grid[axis] + 2 * cell + 1;
  if (stop < start || (!startTurn && stop === start)) {
    cell++;
  }
  const next = grid[axis] + 2 * cell;
  return cell < limit && (next < end || (endTurn && next === end));
}

// A comparison can spend two visits for each kind of record
// (region, row and box) on each of three legs, per region in the
// existing route. No counter can rule out a required connection.
class Comparison {
  private remaining: number;
  constructor(regions: number) {
    this.remaining = regions ? 3 * 2 * 3 * regions : Infinity;
  }
  get exhausted() {
    return this.remaining < 0;
  }
  inspect() {
    return this.remaining-- > 0;
  }
}

/** Check the intersected rows and doors. A clear ray returns the
 * innermost region containing its end for the next leg. */
function visible(
  a: Point,
  b: Point,
  from: End | undefined,
  to: End | undefined,
  lca: Region,
  visited?: ReadonlySet<Region>,
  doors?: LayoutContact[],
  projection?: Comparison,
) {
  const axis = a.u === b.u ? 'v' : 'u';
  const key = across(axis);
  const reverse = a[axis] > b[axis];
  const startTurn = reverse ? !to : !from,
    endTurn = reverse ? !from : !to;
  const start = Math.min(a[axis], b[axis]),
    end = Math.max(a[axis], b[axis]),
    pos = a[key];
  const minU = axis === 'u' ? start : pos,
    maxU = axis === 'u' ? end : pos;
  const minV = axis === 'v' ? start : pos,
    maxV = axis === 'v' ? end : pos;
  let owner = lca;
  const pending = [lca];
  const hits: { at: number; contact: LayoutContact }[] = [];
  while (pending.length) {
    const region = pending.pop()!;
    if (projection && !projection.inspect()) {
      return false;
    }
    if (region.grid && hitsGrid(region.grid, axis, start, end, pos, startTurn, endTurn)) {
      return false;
    }
    const shelves = region.rows;
    if (!shelves) {
      continue;
    }
    for (let i = first(shelves, (row) => row.bottom < minV); i < shelves.length; i++) {
      const row = shelves[i]!;
      if (projection && !projection.inspect()) {
        return false;
      }
      const { top, items } = row;
      if (top > maxV) {
        break;
      }
      for (let j = first(items, (item) => far(item.box, 'u') < minU); j < items.length; j++) {
        const { box, region: r } = items[j]!;
        if (projection && !projection.inspect()) {
          return false;
        }
        if (box.u > maxU) {
          break;
        }
        if (far(box, 'v') < minV) {
          continue;
        }
        // Only a port may terminate a ray on a boundary. A turn must
        // clear both incident sides, even at a third object's corner.
        const low = box[axis],
          high = far(box, axis);
        if (
          (startTurn && (low === start || high === start)) ||
          (endTurn && (low === end || high === end))
        ) {
          return false;
        }
        if (low >= end || high <= start) {
          continue;
        }
        if (!r || pos <= box[key] || pos >= far(box, key) || (!r.tile && !visited?.has(r))) {
          return false;
        }
        if (r.tile) {
          for (const side of walls[axis]) {
            const incoming = sign(side) < 0;
            const at = incoming ? box[axis] : far(box, axis);
            if (at < start || at > end) {
              continue;
            }
            const list = r.tile.sides[side];
            const face = list[locate(list, pos)];
            if (!face || !through(r.tile, face, pos)) {
              return false;
            }
            if (face.contact?.portal && (from?.roundedToPortal || to?.roundedToPortal)) {
              return false;
            }
            if ((incoming || at === end) && face.contact?.portal) {
              hits.push({ at, contact: face.contact });
            }
          }
        }
        if (b[axis] > low && b[axis] < high) {
          owner = r;
        }
        pending.push(r);
      }
    }
  }
  if (doors) {
    for (const { contact } of hits.sort((x, y) => (reverse ? y.at - x.at : x.at - y.at))) {
      doors.push(contact);
    }
  }
  return owner;
}

// Obstacles have integer bounds. Clearance along the full face at
// distance one proves the half-unit extensions at both ends too.
export function clearSiteLane(end: End, shift: Point, next: number, side: End['side']): boolean {
  const { region, box } = end;
  const axis = axisOf(side),
    other = across(axis);
  const at = next + shift[axis];
  if (!region.rows) {
    return false;
  }
  const point = (along: number) =>
    axis === 'u' ? { u: at, v: along + shift.v } : { u: along + shift.u, v: at };
  return !!visible(point(box[other]), point(far(box, other)), undefined, undefined, region);
}

// Two facing projections can be joined without revealing any other
// parts when no intermediate site (or child, at least three units wide)
// fits together with both clearances. Apply the proof at each level.
function separated(a: End, b: End, paths: Region[][], axis: Axis) {
  const key = across(axis);
  let gap = sign(a.side) * (b.vertex.point[axis] - a.vertex.point[axis]);
  for (const [i, end] of [a, b].entries()) {
    const path = paths[i]!;
    if (!path.length) {
      return false;
    }
    const pos = end.vertex.point[key];
    let last = end.vertex.point[axis];
    for (let j = 0; j < path.length; j++) {
      const box = path[j]!.box;
      const at = sign(end.side) > 0 ? far(box, axis) : box[axis];
      const width = Math.abs(at - last);
      if (width >= (j === 0 && !end.container ? 3 : 5) || pos <= box[key] || pos >= far(box, key)) {
        return false;
      }
      gap -= width;
      last = at;
    }
  }
  return gap > 0 && gap < 5;
}

export function rayPath(
  a: End,
  b: End,
  paths: Region[][],
  lca: Region,
  doors?: LayoutContact[],
): Point[] | undefined {
  const p = a.vertex.point,
    q = b.vertex.point;
  const key = axisOf(a.side);
  const other = across(key);
  let points: Point[];
  if (axisOf(b.side) !== key) {
    // Perpendicular normals have exactly one possible intersection.
    if (
      !lca.rows ||
      sign(a.side) * (q[key] - p[key]) <= 0 ||
      sign(b.side) * (p[other] - q[other]) <= 0
    ) {
      return;
    }
    points = [p, { ...p, [key]: q[key] }, q];
  } else if (p[other] !== q[other]) {
    // The first half-step from each site can lead to the same clear
    // lane even when the ports are on opposite sides of it.
    if (!lca.rows) {
      return;
    }
    const lane = p[key] + sign(a.side) * 0.5;
    if (Number.isInteger(lane) || lane !== q[key] + sign(b.side) * 0.5) {
      return;
    }
    points = [p, { ...p, [key]: lane }, { ...q, [key]: lane }, q];
  } else {
    const distance = sign(a.side) * (q[key] - p[key]);
    if (a.side === b.side || distance <= 0) {
      return;
    }
    if (!paths[0]!.length && !paths[1]!.length && !a.container && !b.container && distance < 3) {
      return [p, q];
    }
    if (!lca.rows) {
      if (separated(a, b, paths, key)) {
        return [p, q];
      }
      // A wide interval can still be clear beyond the last grid
      // column or across known shelves.
      const view = separatedView(a, b, paths, lca);
      if (!view) {
        return;
      }
      lca = view.room;
      paths = view.paths;
    }
    points = [p, q];
  }
  for (const e of [a, b]) {
    if (e.container && e.region.tile && !e.region.tile.ports.has(e.port)) {
      return;
    }
  }
  return checkLegs(points, a, b, lca, new Set(paths.flat()), doors);
}

function checkLegs(
  points: Point[],
  a: End,
  b: End,
  lca: Region,
  visited: ReadonlySet<Region>,
  doors?: LayoutContact[],
) {
  let owner = lca;
  for (let i = 1; i < points.length; i++) {
    const from = i === 1 ? a : undefined,
      to = i === points.length - 1 ? b : undefined;
    // The first half-unit outside a site is clear by construction.
    const endpoint = from ?? to;
    const start = points[i - 1]!,
      end = points[i]!;
    if (
      points.length === 4 &&
      endpoint &&
      !endpoint.container &&
      Math.abs(start.u - end.u) + Math.abs(start.v - end.v) <= 0.5
    ) {
      continue;
    }
    // A turn is strictly inside its region. Stay there until a
    // segment reaches its boundary, then include the enclosing shelf.
    const axis = start.u === end.u ? 'v' : 'u';
    while (owner !== lca && (end[axis] <= owner.box[axis] || end[axis] >= far(owner.box, axis))) {
      owner = above(owner, lca);
    }
    const next = visible(start, end, from, to, owner, visited, doors);
    if (!next) {
      if (doors) {
        doors.length = 0;
      }
      return;
    }
    owner = next;
  }
  return points;
}

// Every slot is occupied or reserved. Unless a unit endpoint faces out
// of its grid, only its first half-step can reach a parallel lane.
function confined(end: End, axis: Axis) {
  const {
    box,
    region: { grid },
  } = end;
  if (end.container || !grid || box.spanU !== 1 || box.spanV !== 1) {
    return false;
  }
  const n = axis === 'u' ? grid.columns : grid.rows;
  return sign(end.side) > 0 ? box[axis] < grid[axis] + 2 * (n - 1) : box[axis] > grid[axis];
}

interface Ray {
  readonly vertex: { readonly point: Point };
  readonly side: End['side'];
  readonly roundedToPortal: boolean;
  readonly container: boolean;
  readonly region: Region;
  readonly pivoted?: boolean;
}

// Find the first obstruction on the fixed normal. Crossing a wall
// and turning on it are separate checks. The sweep excludes turns.
function obstruction(
  end: Ray,
  root: Region,
  visited: ReadonlySet<Region>,
  until: number,
  budget: Comparison,
) {
  const axis = axisOf(end.side),
    other = across(axis);
  const from = end.vertex.point[axis],
    pos = end.vertex.point[other],
    dir = sign(end.side);
  let boundary: number | undefined;
  const stop = (edge: number) => {
    if (dir * (edge - until) < 0) {
      boundary = edge;
      until = edge;
    }
  };
  const pending = [root];
  while (pending.length) {
    if (!budget.inspect()) {
      return;
    }
    const region = pending.pop()!;
    const grid = region.grid;
    if (
      grid &&
      hitsGrid(grid, axis, Math.min(from, until), Math.max(from, until), pos, false, false)
    ) {
      const count = axis === 'u' ? grid.columns : grid.rows;
      const edge = grid[axis] + (dir > 0 ? 0 : 2 * count - 1);
      const cell = Math.max(0, Math.floor((dir * (from - edge) + 1) / 2));
      stop(edge + dir * 2 * cell);
    }
    for (const { box, region: r } of intersect(budget, region, axis, from, until, pos, pos)) {
      const near = dir > 0 ? box[axis] : far(box, axis),
        farSide = dir > 0 ? far(box, axis) : box[axis];
      if (dir * (farSide - from) <= 0 || dir * (near - until) >= 0) {
        continue;
      }
      if (!r || pos === box[other] || pos === far(box, other) || (!r.tile && !visited.has(r))) {
        stop(near);
        continue;
      }
      if (r.tile) {
        for (const side of walls[axis]) {
          const edge = sign(side) > 0 ? far(box, axis) : box[axis];
          if (dir * (edge - from) < 0) {
            continue;
          }
          const list = r.tile.sides[side];
          const face = list[locate(list, pos)];
          if (
            !face ||
            !through(r.tile, face, pos) ||
            (end.roundedToPortal && face.contact?.portal)
          ) {
            stop(edge);
          }
        }
      }
      if (dir * (near - until) < 0) {
        pending.push(r);
      }
    }
  }
  return boundary;
}

interface Exclusion {
  readonly lo: number;
  readonly hi: number;
  readonly slot?: number;
}

// Avoid retracing either approach or a common prefix of rooms for
// each rejected lane. Each obstacle excludes a closed interval.
// Measure distances in the sweep direction, relative to the first port.
function clearLane(
  a: Ray,
  b: Ray,
  root: Region,
  visited: ReadonlySet<Region>,
  start: number,
  limit: number,
  budget: Comparison,
): number | undefined {
  const axis = axisOf(a.side),
    other = across(axis),
    d = sign(a.side);
  const p = a.vertex.point,
    q = b.vertex.point;
  const origin = Math.trunc(p[axis]);
  const at = (world: number) => d * (world - origin);
  const low = Math.min(p[other], q[other]),
    high = Math.max(p[other], q[other]);
  const intervals: Exclusion[] = [];
  let min = at(start),
    max = Math.min(
      limit + at(p[axis]),
      at(!b.pivoted && a.side !== b.side ? q[axis] : d > 0 ? far(root.box, axis) : root.box[axis]),
    );
  if (min >= max) {
    return;
  }
  // A pivoted approach is free to turn either way. Cover both
  // directions in one sweep and exclude a turn of zero length.
  const clip = (end: Ray) => {
    const outward = sign(end.side) === d;
    const edge = obstruction(end, root, visited, origin + d * (outward ? max : min), budget);
    if (edge !== undefined) {
      if (outward) {
        max = Math.min(max, at(edge));
      } else {
        min = Math.max(min, at(edge) + 0.5);
      }
    }
  };
  clip(a);
  if (min >= max || budget.exhausted) {
    return;
  }
  if (b.pivoted) {
    const hinge = at(q[axis]);
    intervals.push({ lo: hinge, hi: hinge });
    if (hinge < max) {
      clip(b);
    }
    if (hinge > min) {
      clip({ ...b, side: walls[axis][d > 0 ? 0 : 1] });
    }
  } else {
    clip(b);
  }
  if (min >= max || budget.exhausted) {
    return;
  }
  const left = origin + d * min,
    right = origin + d * max;
  const pending = [root];
  while (pending.length) {
    if (!budget.inspect()) {
      return;
    }
    const region = pending.pop()!;
    const grid = region.grid;
    if (grid && hitsGrid(grid, other, low, high, grid[axis], true, true)) {
      const count = axis === 'u' ? grid.columns : grid.rows;
      const lo = at(grid[axis] + (d > 0 ? 0 : 2 * count - 1));
      intervals.push({ lo, hi: lo + 2 * count - 1, slot: lo + 1.5 });
    }
    for (const { box, region: r } of intersect(budget, region, axis, left, right, low, high)) {
      const lo = at(d > 0 ? box[axis] : far(box, axis)),
        hi = at(d > 0 ? far(box, axis) : box[axis]);
      if (
        !r ||
        (!r.tile && !visited.has(r)) ||
        (a.container && r === a.region) ||
        (b.container && r === b.region) ||
        box[other] === low ||
        box[other] === high ||
        far(box, other) === low ||
        far(box, other) === high
      ) {
        intervals.push({ lo, hi });
        continue;
      }
      intervals.push({ lo, hi: lo }, { lo: hi, hi });
      pending.push(r);
      if (!r.tile) {
        continue;
      }
      for (const side of walls[other]) {
        const edge = sign(side) > 0 ? far(box, other) : box[other];
        if (edge < low || edge > high) {
          continue;
        }
        const list = r.tile.sides[side];
        for (let i = locate(list, Math.min(left, right)); i < list.length; i++) {
          if (!budget.inspect()) {
            return;
          }
          const face = list[i]!;
          if (face.start > Math.max(left, right)) {
            break;
          }
          const begin = at(d > 0 ? face.start : face.end),
            end = at(d > 0 ? face.end : face.start);
          if (face.contact?.portal) {
            const mid = begin + (end - begin) / 2;
            intervals.push({ lo: begin, hi: mid - 0.5 }, { lo: mid + 0.5, hi: end });
          } else {
            for (const x of [face.start, face.end]) {
              if (!through(r.tile, face, x)) {
                intervals.push({ lo: at(x), hi: at(x) });
              }
            }
          }
        }
      }
    }
  }

  if (budget.exhausted) {
    return;
  }
  const pos = nearest(intervals, min, max, at(-d * 2 ** 52), at(d * 2 ** 52));
  if (pos !== undefined && at(origin + d * pos) === pos) {
    return origin + d * pos;
  }
}

// A pitch-two grid leaves one of four half-step residues open. Sweep
// those residues separately, even across a billion reserved slots.
function nearest(
  intervals: Exclusion[],
  min: number,
  max: number,
  threshold: number,
  ceiling: number,
) {
  const initial = max;
  intervals.sort((x, y) => x.lo - y.lo);
  for (const phase of [0, 0.5, 1, 1.5]) {
    const first = Number.isInteger(phase) ? min : Math.max(min, threshold + 0.5);
    let pos = phase + 2 * Math.ceil((first - phase) / 2);
    for (const { lo, hi, slot } of intervals) {
      if (lo > pos || pos >= max) {
        break;
      }
      if (hi >= pos && (slot === undefined || (slot - pos) % 2 !== 0)) {
        pos += 2 * (Math.floor((hi - pos) / 2) + 1);
      }
    }
    if (pos < max && (Number.isInteger(pos) || pos < ceiling)) {
      max = pos;
    }
  }
  return max < initial ? max : undefined;
}

function* intersect(
  budget: Comparison,
  region: Region,
  axis: Axis,
  a: number,
  b: number,
  low: number,
  high: number,
) {
  const u = axis === 'u' ? Math.min(a, b) : low,
    right = axis === 'u' ? Math.max(a, b) : high;
  const v = axis === 'v' ? Math.min(a, b) : low,
    bottom = axis === 'v' ? Math.max(a, b) : high;
  const shelves = region.rows;
  if (!shelves) {
    return;
  }
  for (let i = first(shelves, (row) => row.bottom < v); i < shelves.length; i++) {
    if (!budget.inspect()) {
      return;
    }
    const { top, items } = shelves[i]!;
    if (top > bottom) {
      break;
    }
    for (let j = first(items, (item) => far(item.box, 'u') < u); j < items.length; j++) {
      if (!budget.inspect()) {
        return;
      }
      const item = items[j]!;
      if (item.box.u > right) {
        break;
      }
      if (far(item.box, 'v') >= v) {
        yield item;
      }
    }
  }
}

// A longer approach to a clear lane can beat a perimeter route. Compare
// complete paths before committing the crossings of this alternative.
function directLane(
  a: End,
  b: End,
  paths: Region[][],
  lca: Region,
  path: Cost | undefined,
  budget: Comparison,
  doors?: LayoutContact[],
): Point[] | undefined {
  const axis = axisOf(a.side),
    other = across(axis);
  const p = a.vertex.point,
    q = b.vertex.point;
  if (axis !== axisOf(b.side) || p[other] === q[other]) {
    return;
  }
  const dir = sign(a.side),
    shrinking = a.side !== b.side;
  const delta = dir * (q[axis] - p[axis]);
  // A gap of one was already tested by the two half-step shortcut.
  if (shrinking && delta <= 1) {
    return;
  }
  // The longer approach cannot pass through the other endpoint, even
  // when that room would otherwise admit a crossing on the ray.
  if (!shrinking && delta !== 0) {
    const ahead = delta > 0 ? b : a;
    const at = delta > 0 ? p[other] : q[other];
    if (at >= ahead.box[other] && at <= far(ahead.box, other)) {
      return;
    }
  }
  const fixedA = confined(a, axis),
    fixedB = confined(b, axis);
  if (!shrinking && ((fixedA && delta >= 0) || (fixedB && delta <= 0))) {
    return;
  }
  const cross = Math.abs(p[other] - q[other]);
  // Opposing normals give a constant total length. Parallel ones
  // add two units per unit of advance. Clip the sweep by that cost.
  const limit = !shrinking && path ? (path.score - cross - 2 + delta) * 0.5 + 0.5 : Infinity;
  const first = shrinking && fixedB ? q[axis] - dir : !shrinking && delta > 0 ? q[axis] : p[axis];
  const next = first + dir * 0.5;
  const firstLane = Number.isInteger(next) ? first + dir : next;
  // The first possible score is a lower bound for all later lanes.
  const minimum = Math.abs(firstLane - p[axis]) + Math.abs(firstLane - q[axis]) + cross + 2;
  if (path && (minimum > path.score || (minimum === path.score && path.bends <= 2))) {
    return;
  }

  const visited = new Set(paths.flat());
  const tested =
    !Number.isInteger(next) &&
    next === p[axis] + dir * 0.5 &&
    next === q[axis] + sign(b.side) * 0.5;
  if (!tested) {
    const direct = check(firstLane, budget);
    if (direct) {
      return direct;
    }
  }
  if (fixedA || fixedB || budget.exhausted) {
    return;
  }
  const candidate = clearLane(a, b, lca, visited, firstLane, limit, budget);
  if (candidate !== undefined) {
    // Recheck the winning legs to capture their ordered doors. They
    // are contained in the three windows already examined above.
    return check(candidate);
  }

  function check(lane: number, projection?: Comparison): Point[] | undefined {
    if (
      lane <= lca.box[axis] ||
      lane >= far(lca.box, axis) ||
      (shrinking && dir * (q[axis] - lane) <= 0)
    ) {
      return;
    }
    const start = Math.abs(lane - p[axis]),
      end = Math.abs(lane - q[axis]);
    if ((fixedA && start > 0.5) || (fixedB && end > 0.5)) {
      return;
    }
    const score = start + end + cross + 2;
    if (path && (score > path.score || (score === path.score && path.bends <= 2))) {
      return;
    }
    const x = { ...p, [axis]: lane },
      y = { ...q, [axis]: lane };
    const first: LayoutContact[] | undefined = doors && [],
      last: LayoutContact[] | undefined = doors && [];
    if (
      (a.container || start > 0.5) &&
      !visible(p, x, a, undefined, lca, visited, first, projection)
    ) {
      return;
    }
    if (
      (b.container || end > 0.5) &&
      !visible(y, q, undefined, b, lca, visited, last, projection)
    ) {
      return;
    }
    const middle: LayoutContact[] | undefined = doors && [];
    if (!visible(x, y, undefined, undefined, lca, visited, middle, projection)) {
      return;
    }
    if (doors) {
      for (const list of [first!, middle!, last!]) {
        for (const door of list) {
          doors.push(door);
        }
      }
    }
    return [p, x, y, q];
  }
}

// A normal may need to turn before reaching a common lane. The first
// and last landings inside the room see different sides of its shelves.
// Clip the latter at the first obstruction, including reserved cells.
function* approaches(
  end: End,
  axis: Axis,
  lca: Region,
  visited: ReadonlySet<Region>,
  budget: Comparison,
  farFirst: boolean,
) {
  const p = end.vertex.point;
  if (axisOf(end.side) === axis) {
    yield p;
    return;
  }
  const other = across(axis),
    d = sign(end.side);
  const entered = end.container ? end.region.tile?.ports.get(end.port)?.to : undefined;
  const box = end.container ? entered?.box : end.region.box;
  const edge = box && (d > 0 ? far(box, other) : box[other]);
  const point = (at: number) => ({ ...p, [other]: at });
  let near = advance(p[other], d);
  // An open seam can be crossed, but a turn on it is forbidden.
  if (edge === near && (!end.container || entered?.region)) {
    near = advance(near, d);
  }
  if (
    near <= lca.box[other] ||
    near >= far(lca.box, other) ||
    ((end.container || Math.abs(near - p[other]) > 0.5) &&
      !visible(p, point(near), end, undefined, lca, visited, undefined, budget))
  ) {
    return;
  }
  if (!farFirst) {
    yield point(near);
  }
  if (edge !== undefined && d * (edge - near) > 0 && !budget.exhausted) {
    const stop = obstruction(end, lca, visited, edge, budget) ?? edge;
    const last = advance(stop, -d);
    if (!budget.exhausted && d * (last - near) > 0) {
      yield point(last);
    }
  }
  if (farFirst) {
    yield point(near);
  }
}

function pivot(end: End, point: Point, side: End['side']): Ray {
  return { ...end, vertex: { point }, side, roundedToPortal: false, pivoted: true };
}

// Aim toward the other turn. On a shared projection, facing
// ports favor the interior. Parallel exits favor the nearer rim.
function turnOrder(a: End, b: End, axis: Axis, box: Box) {
  const x = a.vertex.point[axis],
    y = b.vertex.point[axis];
  const nearLow = x - box[axis] <= far(box, axis) - x;
  const lowFirst = x === y ? nearLow === (a.side === b.side) : x > y;
  const sides = walls[axis];
  return lowFirst ? sides : [sides[1], sides[0]];
}

function joinTurns(
  a: End,
  b: End,
  paths: Region[][],
  lca: Region,
  path: Cost | undefined,
  budget: Comparison,
  shift: Point | undefined,
  doors?: LayoutContact[],
) {
  const p = a.vertex.point,
    q = b.vertex.point;
  // Facing ports on one line have no two-turn alternative when the
  // straight crossing is blocked. A four-turn shortcut through a gap
  // can still beat a four-turn detour along the rim.
  const normal = axisOf(a.side);
  const parallel = normal === axisOf(b.side);
  const facing =
    parallel &&
    a.side !== b.side &&
    p[across(normal)] === q[across(normal)] &&
    sign(a.side) * (q[normal] - p[normal]) > 0;
  if (!shift && parallel && !facing) {
    return;
  }
  // For blocked facing rays the last landings can clear overhanging
  // shelves without adding length on the common axis.
  const farFirst = facing && !!shift?.[normal];
  const bends = parallel ? 4 : 3;
  if (
    path &&
    ((!shift && (a.container || b.container)) ||
      path.bends < bends ||
      (path.bends === bends && !facing) ||
      path.score < Math.abs(p.u - q.u) + Math.abs(p.v - q.v) + bends)
  ) {
    return;
  }
  const visited = new Set(paths.flat());
  // Favor the axis with half steps, then the shorter sweep.
  const vFirst = shift ? !!shift.u : Math.abs(p.u - q.u) > Math.abs(p.v - q.v);
  const axes: Axis[] = vFirst ? ['v', 'u'] : ['u', 'v'];
  for (const axis of axes) {
    const other = across(axis);
    if (axisOf(a.side) === axis && axisOf(b.side) === axis) {
      continue;
    }
    for (const start of approaches(a, axis, lca, visited, budget, farFirst)) {
      for (const end of approaches(b, axis, lca, visited, budget, farFirst)) {
        if (budget.exhausted) {
          return;
        }
        if (start[other] === end[other]) {
          continue;
        }
        const directions =
          start === p ? [a.side] : end === q ? [b.side] : turnOrder(a, b, axis, lca.box);
        const base =
          Math.abs(start[other] - p[other]) +
          Math.abs(end[other] - q[other]) +
          Math.abs(end[other] - start[other]);

        const improves = (pos: number) => {
          const cost = base + bends + Math.abs(pos - start[axis]) + Math.abs(pos - end[axis]);
          return !path || cost < path.score || (cost === path.score && bends < path.bends);
        };
        for (const side of directions) {
          const left = start === p ? a : pivot(a, start, side),
            right = end === q ? b : pivot(b, end, side);
          const [from, to] = end === q ? ([right, left] as const) : ([left, right] as const);
          const origin = from.vertex.point[axis],
            d = sign(side);
          const first = advance(origin, d);
          if (!improves(first)) {
            continue;
          }
          const limit = path
            ? (path.score - base - bends + d * (to.vertex.point[axis] - origin)) * 0.5 + 0.5
            : Infinity;
          const lane = clearLane(from, to, lca, visited, first, limit, budget);
          if (lane === undefined || !improves(lane)) {
            continue;
          }
          const points = [p];
          if (start !== p) {
            points.push(start);
          }
          points.push({ ...start, [axis]: lane }, { ...end, [axis]: lane });
          if (end !== q) {
            points.push(end);
          }
          points.push(q);
          if (reenters(points, a, 0, 1) || reenters(points, b, points.length - 1, -1)) {
            continue;
          }
          if (checkLegs(points, a, b, lca, visited, doors)) {
            return points;
          }
        }
      }
    }
  }
}

// The central three legs form a simple path. Only an added port leg
// can meet a nonadjacent leg. Check both ends, including the closed
// rectangle of an addressed room even where it has a door.
function reenters(points: Point[], end: End, index: number, step: number) {
  const p = points[index]!,
    tip = points[index + step]!;
  const { box } = end;
  for (let i = index + 2 * step; points[i + step]; i += step) {
    const x = points[i]!,
      y = points[i + step]!;
    const hit = (u: number, v: number, right: number, bottom: number) =>
      Math.max(x.u, y.u) >= u &&
      Math.min(x.u, y.u) <= right &&
      Math.max(x.v, y.v) >= v &&
      Math.min(x.v, y.v) <= bottom;
    if (end.container && hit(box.u, box.v, far(box, 'u'), far(box, 'v'))) {
      return true;
    }
    if (
      hit(Math.min(p.u, tip.u), Math.min(p.v, tip.v), Math.max(p.u, tip.u), Math.max(p.v, tip.v))
    ) {
      return true;
    }
  }
  return false;
}

// Each unknown item either shares a known shelf or fits between
// shelves. Cover both possibilities without inspecting any sibling.
// The input has at most two boxes, one per endpoint.
function maskedRows(items: Item[], bounds: Box, size: number) {
  const known = rows(items);
  const right = far(bounds, 'u'),
    bottom = far(bounds, 'v');
  let top = bounds.v;
  function block(u: number, v: number, x: number, y: number) {
    // A unit object belongs to the grid. Even a hidden site on
    // these shelves must span at least two units in one dimension.
    if (x - u >= size && y - v >= size && (x - u > 1 || y - v > 1)) {
      items.push({ box: { u, v, spanU: x - u, spanV: y - v } });
    }
  }
  for (const [i, row] of known.entries()) {
    block(bounds.u, top, right, row.top - 1);
    top = row.bottom + 1;
    const next = known[i + 1];
    const floor = next ? next.top - 1 : bottom;
    // A taller neighbor may extend into the next possible row.
    // Stop at that row only if its full width will be closed below.
    const end = floor - top >= size ? top : floor;
    let left = bounds.u;
    for (const { box } of row.items) {
      block(left, row.top, box.u - 1, end);
      left = far(box, 'u') + 1;
    }
    block(left, row.top, right, end);
  }
  block(bounds.u, top, right, bottom);
  return rows(items);
}

function interior({ box, grid }: Region) {
  return {
    u: box.u + 1,
    v: box.v + 1,
    spanU: box.spanU - 2,
    spanV: (grid?.v ?? far(box, 'v')) - box.v - 2,
  };
}

function siteRows(a: End, b?: End) {
  const items: Item[] = [];
  for (const end of [a, b]) {
    if (!end || (end.box.spanU === 1 && end.box.spanV === 1)) {
      continue;
    }
    if (!items.length || end.box.u !== a.box.u || end.box.v !== a.box.v) {
      items.push({ box: end.box });
    }
  }
  // All unit sites, including the reserved tail, already belong to
  // the grid. Larger sites occupy shelves strictly above it.
  return items.length === a.region.siteCount
    ? rows(items)
    : maskedRows(items, interior(a.region), 1);
}

// The parent already holds a bounded shelf index when its children
// fit in one part. Open only the two endpoint paths. Every other
// rectangle, including an addressed room, stays opaque.
function branchRows(parent: Region, path: Item[]): Row[] {
  if (!parent.obstacles) {
    return maskedRows(path, parent.envelope ?? interior(parent), 3);
  }
  const view = parent.obstacles.slice();
  for (const item of path) {
    if (!item.region) {
      continue;
    }
    const i = first(view, (row) => row.top < item.box.v);
    const row = view[i]!;
    const items = row.items.slice();
    items[first(items, (child) => child.box.u < item.box.u)] = item;
    view[i] = { ...row, items };
  }
  return view;
}

// Reuse the same interval search on the two physical paths available
// to both a complete separated map and the exact pyramid anchors.
function separatedView(a: End, b: End, paths: Region[][], lca: Region) {
  if (a.temporary || b.temporary) {
    return;
  }
  const { u, v, box, grid } = lca;
  const room: Region = { u, v, box, depth: lca.depth, parent: undefined, grid: grid ?? null };
  if (!paths[0]!.length && !paths[1]!.length) {
    room.rows = siteRows(a, b);
    return { room, paths };
  }
  const items: Item[] = [];
  const branches = [a, b].map((end, i) => {
    const path = paths[i]!;
    const branch: Region[] = [];
    let parent: Region = room;
    for (let j = path.length - 1; j >= 0; j--) {
      // The parent of the next inner box owns the shelf even when
      // several coincident wrappers share its rectangle.
      const source = j ? path[j - 1]!.parent! : end.region;
      let item: Item;
      if (j === 0 && end.container) {
        item = { box: end.box };
      } else {
        const child: Region = { ...source, parent };
        if (j === 0) {
          child.rows = siteRows(end);
        }
        item = { box: child.box, region: child };
        branch.push(child);
      }
      if (parent === room) {
        items.push(item);
      } else {
        parent.rows = branchRows(parent, [item]);
      }
      if (item.region) {
        parent = item.region;
      }
    }
    return branch.reverse();
  });
  room.rows = branchRows(lca, items);
  return { room, paths: branches };
}

interface Cost {
  readonly score: number;
  readonly bends: number;
}
export function parallelPath(
  a: End,
  b: End,
  paths: Region[][],
  lca: Region,
  path: Cost | undefined,
  regions: number,
  shift: Point | undefined,
  accept: (points: Point[] | undefined, crossings?: LayoutContact[]) => Point[] | undefined,
  doors?: LayoutContact[],
): Point[] | undefined {
  if (!lca.rows) {
    if (!shift || path) {
      return;
    }
    const view = separatedView(a, b, paths, lca);
    if (!view) {
      return;
    }
    lca = view.room;
    paths = view.paths;
    const ray = accept(rayPath(a, b, paths, lca, doors));
    if (ray) {
      return ray;
    }
  } else if (!lca.rows.length && !shift) {
    return;
  }
  for (const end of [a, b]) {
    if (end.container && end.region.tile && !end.region.tile.ports.has(end.port)) {
      return;
    }
  }
  // When half steps disappear, prove a connection before comparing
  // shortcuts. Charge the additional work only to reached cells.
  let backup: Point[] | undefined;
  let crossings: LayoutContact[] | undefined;
  if (!path && shift) {
    const allowed = new Set(paths.flat());
    const route = reach(a, b, lca, allowed, paths);
    if (route) {
      crossings = doors && [];
      backup = accept(checkLegs(route.points, a, b, lca, allowed, crossings), crossings);
      if (backup) {
        path = route;
        regions += route.cells;
      }
    }
  }
  const budget = new Comparison(path ? regions : 0);
  const direct = accept(directLane(a, b, paths, lca, path, budget, doors));
  if (direct) {
    return direct;
  }
  if (!budget.exhausted) {
    const short = accept(joinTurns(a, b, paths, lca, path, budget, shift, doors));
    if (short) {
      return short;
    }
  }
  if (backup && doors && crossings) {
    for (const door of crossings) {
      doors.push(door);
    }
  }
  return backup;
}
