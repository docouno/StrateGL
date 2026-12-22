import type { Box } from './graph.js';
import type { LayoutContact, LayoutLeaf, Point } from './model.js';
import type { Region } from './route-index.js';
import type { End } from './route-lanes.js';
import { across, axisOf, sign, far, locate, through, type Axis } from './route-contacts.js';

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

function first<T>(list: T[], before: (item: T) => boolean) {
  let lo = 0,
    hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (before(list[mid]!)) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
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
  const offset = pos - grid[key];
  if (offset < 0 || offset > 2 * n - 1 || offset % 2 > 1) {
    return false;
  }
  const limit = axis === 'u' ? grid.columns : grid.rows;
  let cell = Math.max(0, Math.floor((start - grid[axis]) / 2));
  const stop = grid[axis] + 2 * cell + 1;
  if (stop < start || (!startTurn && stop === start)) {
    cell++;
  }
  const next = grid[axis] + 2 * cell;
  return cell < limit && (next < end || (endTurn && next === end));
}

/** A complete map with contacts can inspect the rows intersected by the
 * ray. Use an explicit stack for nested rooms and preserve every crossing. */
function visible(
  a: Point,
  b: Point,
  from: End | undefined,
  to: End | undefined,
  lca: Region,
  visited?: ReadonlySet<Region>,
  doors?: LayoutContact[],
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
  const pending = [lca];
  const hits: { at: number; contact: LayoutContact }[] = [];
  while (pending.length) {
    const region = pending.pop()!;
    if (region.grid && hitsGrid(region.grid, axis, start, end, pos, startTurn, endTurn)) {
      return false;
    }
    const shelves = region.rows;
    if (!shelves) {
      continue;
    }
    for (let i = first(shelves, (row) => row.bottom < minV); i < shelves.length; i++) {
      const { top, items } = shelves[i]!;
      if (top > maxV) {
        break;
      }
      for (let j = first(items, (item) => far(item.box, 'u') < minU); j < items.length; j++) {
        const { box, region: r } = items[j]!;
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
        if (!r || pos <= box[key] || pos >= far(box, key)) {
          return false;
        }
        if (!r.tile && !visited?.has(r)) {
          return false;
        }
        if (r.tile) {
          for (const side of axis === 'u'
            ? (['uMin', 'uMax'] as const)
            : (['vMin', 'vMax'] as const)) {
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
        pending.push(r);
      }
    }
  }
  if (doors) {
    for (const { contact } of hits.sort((x, y) => (reverse ? y.at - x.at : x.at - y.at))) {
      doors.push(contact);
    }
  }
  return true;
}

// Obstacles have integer bounds. Clearance along the full face at
// distance one proves the half-unit extensions at both ends too.
export function clearSiteLane(end: End, shift: Point, next: number): boolean {
  const { region, side, box } = end;
  const axis = axisOf(side),
    other = across(axis);
  const at = next + shift[axis];
  const distance = sign(side) > 0 ? far(region.box, axis) - at : at - region.box[axis];
  if (distance <= 0) {
    return false;
  }
  // A second site needs a unit for itself and one for the wall inset.
  if (distance === 1) {
    return true;
  }
  if (!region.rows) {
    return false;
  }
  const point = (along: number) =>
    axis === 'u' ? { u: at, v: along + shift.v } : { u: along + shift.u, v: at };
  return visible(point(box[other]), point(far(box, other)), undefined, undefined, region);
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
      return separated(a, b, paths, key) ? [p, q] : undefined;
    }
    points = [p, q];
  }
  for (const e of [a, b]) {
    if (e.container && e.region.tile && !e.region.tile.ports.has(e.port)) {
      return;
    }
  }
  const visited = new Set(paths.flat());
  for (let i = 1; i < points.length; i++) {
    const from = i === 1 ? a : undefined,
      to = i === points.length - 1 ? b : undefined;
    // The first half-unit outside a site is clear by construction.
    const endpoint = from ?? to;
    if (points.length === 4 && endpoint && !endpoint.container) {
      continue;
    }
    if (!visible(points[i - 1]!, points[i]!, from, to, lca, visited, doors)) {
      if (doors) {
        doors.length = 0;
      }
      return;
    }
  }
  return points;
}
