import { drain } from './steps.js';
import type { LayoutLeaf, Point } from './model.js';
import type { Region } from './route-index.js';
import type { End } from './route-lanes.js';
import {
  across,
  axisOf,
  sign,
  far,
  sides,
  locate,
  through,
  type Axis,
  type Side,
} from './route-contacts.js';
import { link, solve, unfold, Vertex } from './route-network.js';

type Grid = NonNullable<LayoutLeaf['grid']>;

// A cell is a connected set of turn positions. Shelves split the free
// space into rectangles. Intersecting slot lanes form a single cell too.
// A side cut is valid through stop (inclusive) and either blocks, leads to
// a cell or permits a straight crossing only. A pitch restricts the crossing
// to the gaps between consecutive slots without visiting each slot.
type Cell = { owner: Region; low: Point; high: Point; grid?: Grid };
type Cut = { stop: number; pass?: Region | undefined; skip?: number; pitch?: number; cell?: Cell };
const at = (p: Point, key: Axis, v: number) => ({ ...p, [key]: v });
const sideOf = (axis: Axis, d: number): Side =>
  axis === 'u' ? (d < 0 ? 'uMin' : 'uMax') : d < 0 ? 'vMin' : 'vMax';
const extent = (cell: Cell, key: Axis, d: number) => (d > 0 ? cell.high : cell.low)[key];

// Find the next representable grid line even when a half-step
// would round back onto the point or the port uses a decimal offset.
export function advance(value: number, dir: number): number {
  const base = Math.floor(2 * dir * value) / 2;
  return dir * (base + 0.5 > base ? base + 0.5 : base + 1);
}

// Every point strictly between two slots is clear. Preserve the exact
// tangent of an incoming port, using the next center only to skip a slot.
function pitch(low: number, base: number) {
  if (slotGap(low - base)) {
    return low;
  }
  const floor = Math.max(low, -(2 ** 52) + 0.5);
  const next = base + Math.max(0, 2 * Math.ceil((floor - base - 1.5) / 2)) + 1.5;
  return Number.isInteger(next) ? Infinity : next;
}

export function slotGap(offset: number): boolean {
  return offset % 2 > 1;
}

export function first<T>(list: T[], before: (item: T) => boolean): number {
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

// Consecutive nested walls with no representable turn between them
// form one straight crossing. Each level belongs to at most one run
// per side on its physical branch.
type Run = { chain: Region[]; cursor: [number, number] };
type Runs = Map<Region, Partial<Record<Side, Run>>>;
const wall = (r: Region, side: Side) =>
  sign(side) < 0 ? r.box[axisOf(side)] : far(r.box, axisOf(side));
function wallRuns(paths: Region[][], ends: End[]): Runs {
  const byRegion: Runs = new Map();
  for (const [i, path] of paths.entries()) {
    // An addressed room is an obstacle. A contact face needs its
    // own crossing check, even when both walls share a coordinate.
    const end = ends[i]!;
    const start = end.container && path[0] === end.region ? 1 : 0;
    for (const side of sides) {
      let run: Run | undefined;
      for (let j = path.length - 2; j >= start; j--) {
        const inner = path[j]!,
          outer = path[j + 1]!;
        if (
          inner.tile ||
          outer.tile ||
          advance(wall(inner, side), sign(side)) !== wall(outer, side)
        ) {
          run = undefined;
          continue;
        }
        if (!run) {
          run = { chain: [outer], cursor: [0, 0] };
          byRegion.set(outer, { ...byRegion.get(outer), [side]: run });
        }
        run.chain.push(inner);
        byRegion.set(inner, { ...byRegion.get(inner), [side]: run });
      }
    }
  }
  return byRegion;
}

// Outward, every remaining face contains the current interval. Inward,
// the nested intervals shrink monotonically. Each end sweeps the face
// with its own cursor and splits the interval only at a change of depth.
function jump(run: Run, r: Region, side: Side, d: number, pos: number, scan: 0 | 1): Cut {
  const key = across(axisOf(side));
  const { chain } = run;
  let stop = far(r.box, key);
  let chosen = chain[0]!;
  if (d !== sign(side)) {
    let pointer = run.cursor[scan];
    const inside = (x: Region) => x.box[key] < pos && pos < far(x.box, key);
    while (pointer > 0 && !inside(chain[pointer]!)) {
      pointer--;
    }
    while (chain[pointer + 1] && inside(chain[pointer + 1]!)) {
      pointer++;
    }
    run.cursor[scan] = pointer;
    chosen = chain[pointer]!;
    const next = chain[pointer + 1];
    stop = next && pos <= next.box[key] ? next.box[key] : far(chosen.box, key);
  }
  return { stop: advance(stop, -1), pass: chosen.parent!, skip: wall(chosen, side) };
}

// A physical shelf may stand in for several coincident wrappers.
// Keep the ascent within the common ancestor of the two ends.
export function above(region: Region, root: Region): Region {
  const parent = region.parent!;
  const outer = parent.outer ?? parent;
  return outer.depth < root.depth ? root : outer;
}

// Locate a single crossed interval by descending the shelf index.
// The two rows or boxes sharing a coordinate may both constrain a cut.
function partition(
  root: Region,
  r: Region,
  allowed: ReadonlySet<Region>,
  ends: End[],
  p: Point,
  axis: Axis,
  d: number,
  entry: boolean,
  runs: Runs,
  scan: 0 | 1,
): Cut {
  const other = across(axis);
  for (;;) {
    const box = r.box;
    // On a boundary, the enclosing shelf decides whether the wall
    // can be crossed. Only strict interior probes stay in this region.
    if (p.u <= box.u || p.u >= far(box, 'u') || p.v <= box.v || p.v >= far(box, 'v')) {
      if (r === root) {
        return { stop: Infinity };
      }
      r = above(r, root);
      continue;
    }
    let left = advance(box.u, 1),
      right = advance(far(box, 'u'), -1),
      top = advance(box.v, 1),
      bottom = advance(far(box, 'v'), -1);
    const grid = r.grid;
    if (grid) {
      const u = grid.u + grid.columns * 2 - 1,
        v = grid.v + grid.rows * 2 - 1;
      if (p.v < grid.v) {
        bottom = advance(grid.v, -1);
      } else if (p.v > v) {
        top = advance(v, 1);
      } else {
        top = grid.v;
        bottom = v;
        if (p.u < grid.u) {
          right = advance(grid.u, -1);
        } else if (p.u > u) {
          left = advance(u, 1);
        } else {
          const high = { u, v },
            low = { u: grid.u, v: grid.v };
          const stop = high[other];
          const along = pitch(grid[other], grid[other]) <= high[other],
            cross = pitch(grid[axis], grid[axis]) <= high[axis];
          // A port between slots may already lie in a transverse gap.
          if (entry && slotGap(p[axis] - grid[axis])) {
            if (!along) {
              return {
                stop,
                cell: { owner: r, low: at(low, axis, p[axis]), high: at(high, axis, p[axis]) },
              };
            }
            return { stop, cell: { owner: r, low, high, grid } };
          }
          if (!along) {
            return { stop };
          }
          if (!cross) {
            return { stop, pass: r, skip: d > 0 ? high[axis] : low[axis], pitch: grid[other] };
          }
          return { stop, cell: { owner: r, low, high, grid }, pitch: grid[other] };
        }
      }
    }
    let child: Region | undefined;
    const rows = r.rows ?? [];
    let i = first(rows, (row) => row.bottom < p.v);
    if (i) {
      top = Math.max(top, advance(rows[i - 1]!.bottom, 1));
    }
    if (i < rows.length && rows[i]!.top > p.v) {
      bottom = Math.min(bottom, advance(rows[i]!.top, -1));
    }
    for (; i < rows.length && rows[i]!.top <= p.v; i++) {
      const row = rows[i]!;
      if (p.v === row.top || p.v === row.bottom) {
        top = bottom = p.v;
      } else {
        top = advance(row.top, 1);
        bottom = advance(row.bottom, -1);
      }
      const items = row.items;
      let j = first(items, (item) => far(item.box, 'u') < p.u);
      if (j) {
        left = Math.max(left, advance(far(items[j - 1]!.box, 'u'), 1));
      }
      if (j < items.length && items[j]!.box.u > p.u) {
        right = Math.min(right, advance(items[j]!.box.u, -1));
      }
      for (; j < items.length && items[j]!.box.u <= p.u; j++) {
        const { box: b, region } = items[j]!;
        // The empty strip below a short item owns its shared endpoints
        // only where the neighbor also ends above. Break ties to the left.
        if (p.v > far(b, 'v')) {
          const west = items[j - 1]?.box,
            east = items[j + 1]?.box;
          const l =
            west && far(west, 'u') === b.u && far(west, 'v') >= far(b, 'v') ? advance(b.u, 1) : b.u;
          const h =
            east && far(b, 'u') === east.u && far(east, 'v') > far(b, 'v')
              ? advance(east.u, -1)
              : far(b, 'u');
          // The endpoint tie applies only on the boundary. A decimal
          // port can project into the strip before its first half step.
          if ((p.u === b.u && p.u < l) || (p.u === far(b, 'u') && p.u > h)) {
            continue;
          }
          left = Math.max(left, l);
          right = Math.min(right, h);
          top = Math.max(top, advance(far(b, 'v'), 1));
          continue;
        }
        const stop = far(b, other),
          pos = p[other];
        if (
          !region ||
          ends.some((e) => e.container && e.region === region) ||
          (!region.tile && !allowed.has(region))
        ) {
          return { stop };
        }
        if (pos === b[other] || pos === stop) {
          return { stop: pos };
        }
        const side =
          p[axis] === b[axis]
            ? sideOf(axis, -1)
            : p[axis] === far(b, axis)
              ? sideOf(axis, 1)
              : undefined;
        if (!side) {
          child = region;
          break;
        }
        const tile = region.tile;
        if (!tile) {
          const run = runs.get(region)?.[side];
          if (run) {
            return jump(run, region, side, d, pos, scan);
          }
          return { stop: advance(stop, -1), pass: r };
        }
        const list = tile.sides[side],
          face = list[locate(list, pos)];
        if (!face) {
          return { stop: pos };
        }
        if (face.start === pos || face.end === pos) {
          return { stop: pos, pass: through(tile, face, pos) ? r : undefined };
        }
        if (face.contact?.portal) {
          const center = face.start + (face.end - face.start) * 0.5;
          if (pos < center) {
            return { stop: advance(center, -1) };
          }
          if (pos === center) {
            return { stop: pos, pass: through(tile, face, pos) ? r : undefined };
          }
          return { stop: advance(face.end, -1) };
        }
        return { stop: advance(face.end, -1), pass: r };
      }
      if (child) {
        break;
      }
    }
    if (child) {
      r = child;
      continue;
    }
    const cell = { owner: r, low: { u: left, v: top }, high: { u: right, v: bottom } };
    return { stop: cell.high[other], cell };
  }
}

interface Passage {
  axis: Axis;
  d: number;
  lo: number;
  hi: number;
  pitch: number | undefined;
  point: Point;
  cell: Cell;
}

interface Arrival extends Passage {
  previous?: Arrival;
}

function same(a: Point, b: Point) {
  return a.u === b.u && a.v === b.v;
}

function aim(curr: Passage, origin: Point) {
  const key = across(curr.axis);
  let pos = Math.max(curr.lo, Math.min(curr.hi, origin[key]));
  if (curr.pitch !== undefined && !slotGap(pos - curr.pitch)) {
    pos = curr.lo;
  }
  return at(curr.point, key, pos);
}

/** Continue only through reachable, representable cells. Bounds and
 * obstacles are integral, so between consecutive cuts an available half
 * step or integer represents every equivalent turn. A wall constrains the
 * tangent interval but cannot itself supply a turn. */
export function reach(
  a: End,
  b: End,
  lca: Region,
  allowed: ReadonlySet<Region>,
  paths: Region[][],
  boundedRows: boolean,
): { points: Point[]; score: number; bends: number; cells: number } | undefined {
  const ends = [a, b];
  const collapsed = wallRuns(paths, ends);
  function* enter(
    owner: Region,
    p: Point,
    axis: Axis,
    d: number,
    limit: number,
    slot: number | undefined,
    goal?: Passage,
    scan: 0 | 1 = 0,
  ) {
    const other = across(axis);
    let lo = slot === undefined ? p[other] : pitch(p[other], slot),
      hi = limit,
      next = p[axis];
    while (lo <= hi) {
      next = advance(next, d);
      const point = at(at(p, axis, next), other, lo);
      yield;
      const cut = partition(lca, owner, allowed, ends, point, axis, d, !goal, collapsed, scan);
      // A cut classifies the exact probe. Its last lattice coordinate
      // can precede a fractional port inside the same open interval.
      hi = Math.min(hi, Math.max(lo, cut.stop));
      if (cut.pitch !== undefined) {
        if (slot !== undefined && (slot - cut.pitch) % 2) {
          return { hi };
        }
        slot = cut.pitch;
        lo = pitch(lo, slot);
        if (lo > hi) {
          return { hi };
        }
        // A terminal in an isolated slot lane is reachable only by
        // crossing that exact lane, not another gap in the progression.
        if (goal && cut.skip !== undefined) {
          const x = goal.point[other],
            y = goal.point[axis];
          if (x >= lo && x <= hi && d * (y - next) >= 0 && d * (cut.skip - y) >= 0) {
            return {
              hi,
              pass: {
                lo: x,
                hi: x,
                axis,
                d,
                pitch: slot,
                cell: goal.cell,
                point: at(point, other, x),
              },
            };
          }
        }
      }
      if (cut.cell) {
        const pass = { cell: cut.cell, point: at(point, other, lo), lo, hi, axis, d, pitch: slot };
        return { pass, hi };
      }
      if (!cut.pass) {
        return { hi };
      }
      owner = cut.pass;
      next = cut.skip ?? next;
    }
    return { hi };
  }
  function terminal(e: End) {
    const p = e.vertex.point,
      axis = axisOf(e.side);
    return drain(enter(lca, p, axis, sign(e.side), p[across(axis)], undefined)).pass;
  }
  const source = terminal(a),
    target = terminal(b);
  if (!source || !target) {
    return;
  }
  if (same(source.cell.low, target.cell.low)) {
    return connect(a, b, source, target, 1);
  }
  // First clip to the approaches. The next expansion may need the far
  // end of a long clear corridor. Use the nearest interior exit of the
  // two known cells on each axis, without opening a whole row just
  // because the ports are far apart.
  const bounds = (key: Axis) => {
    const low = Math.floor(Math.min(source.point[key], target.point[key])),
      high = Math.ceil(Math.max(source.point[key], target.point[key]));
    let distance = Infinity;
    for (const { cell } of [source, target]) {
      const before = advance(cell.low[key], -1),
        after = advance(cell.high[key], 1);
      if (before < low && before > lca.box[key]) {
        distance = Math.min(distance, low - before);
      }
      if (after > high && after < far(lca.box, key)) {
        distance = Math.min(distance, after - high);
      }
    }
    const margin = distance === Infinity ? 0 : Math.min(Math.ceil(distance), high - low);
    // If even one half step disappears, grow from the nearest
    // representable coordinate.
    const precise = Math.max(Math.abs(low), Math.abs(high)) + margin < 2 ** 52;
    return { low, high, margin: precise ? margin : 0 };
  };
  const range = { u: bounds('u'), v: bounds('v') };
  function* search(start: End, finish: End, entry: Passage, goal: Passage) {
    let cells = 1;
    const seen = new Map<number, Set<number>>([[entry.cell.low.u, new Set([entry.cell.low.v])]]);
    type Border = { curr: Arrival; side: Side; low: number; high: number };
    let queue: Border[] = [];
    function expand(curr: Arrival) {
      for (const side of sides) {
        const key = across(axisOf(side));
        queue.push({ curr, side, low: curr.cell.low[key], high: curr.cell.high[key] });
      }
    }
    expand(entry);
    // Defer only clipped intervals. Never repeat an entire prefix.
    for (let radius = 0; queue.length; radius = Math.max(1, radius * 2)) {
      const deferred: Border[] = [];
      // Only a view restricted to the two branches can sweep a
      // complete face without reading unrelated rows. Keep the
      // expanding window when an actual shelf can have many siblings.
      const slack = (k: Axis) => {
        if (boundedRows && collapsed.size) {
          return Infinity;
        }
        return radius ? radius + range[k].margin : 0;
      };
      const low = (k: Axis) => range[k].low - slack(k);
      const high = (k: Axis) => range[k].high + slack(k);
      for (const border of queue) {
        const { curr, side } = border,
          { cell } = curr;
        const axis = axisOf(side),
          other = across(axis),
          d = sign(side);
        const from = extent(cell, axis, d),
          next = advance(from, d);
        let cursor = Math.max(border.low, low(other));
        const limit = Math.min(border.high, high(other));
        if (next < low(axis) || next > high(axis) || cursor > limit) {
          deferred.push(border);
          continue;
        }
        if (cursor > border.low) {
          deferred.push({ ...border, high: advance(cursor, -1) });
        }
        while (cursor <= limit) {
          const p = at(at(cell.low, axis, from), other, cursor);
          const { pass, hi } = yield* enter(
            cell.owner,
            p,
            axis,
            d,
            limit,
            cell.grid?.[other],
            goal,
            finish === a ? 1 : 0,
          );
          if (pass) {
            const { u, v } = pass.cell.low;
            let rows = seen.get(u);
            if (!rows) {
              seen.set(u, (rows = new Set()));
            }
            if (!rows.has(v)) {
              rows.add(v);
              cells++;
              const arrival = { ...pass, point: aim(pass, curr.point), previous: curr };
              if (same(pass.cell.low, goal.cell.low)) {
                return connect(start, finish, arrival, goal, cells);
              }
              expand(arrival);
            }
          }
          cursor = advance(hi, 1);
        }
        if (cursor <= border.high) {
          deferred.push({ ...border, low: cursor });
        }
      }
      queue = deferred;
    }
  }

  // A single border can face an arbitrarily fine subdivision. Alternate
  // individual cuts, including blocked cuts, until either end connects.
  const forward = search(a, b, source, target),
    reverse = search(b, a, target, source);
  for (;;) {
    const f = forward.next();
    if (f.done) {
      return f.value;
    }
    const r = reverse.next();
    if (r.done) {
      r.value?.points.reverse();
      return r.value;
    }
  }
}

// Project the crossings from both ends of this chain. Within an
// empty rectangle both elbows are legal. Let the existing path solver
// choose the shorter sequence, then check its exact spans and doors.
function connect(a: End, b: End, last: Arrival, target: Passage, cells: number) {
  const start = { roundedToPortal: a.roundedToPortal, vertex: new Vertex(a.vertex.point) },
    finish = { roundedToPortal: b.roundedToPortal, vertex: new Vertex(b.vertex.point) };
  let vertex = finish.vertex;
  function add(p: Point) {
    if (same(vertex.point, p)) {
      return;
    }
    const next = new Vertex(p);
    link(vertex, next);
    vertex = next;
  }
  function join(p: Point, grid?: Grid) {
    const q = vertex.point;
    if (same(p, q)) {
      return;
    }
    if (grid) {
      const row = slotGap(p.v - grid.v),
        line = slotGap(q.v - grid.v);
      if (row !== line) {
        add(row ? { u: q.u, v: p.v } : { u: p.u, v: q.v });
      } else {
        const k = row ? 'u' : 'v';
        const other = across(k);
        if (q[other] !== p[other]) {
          const x = pitch(grid[k], grid[k]);
          add(at(q, k, x));
          add(at(p, k, x));
        }
      }
    } else if (p.u !== q.u && p.v !== q.v) {
      const dest = new Vertex(p);
      for (const tip of [
        { u: p.u, v: q.v },
        { u: q.u, v: p.v },
      ]) {
        const via = new Vertex(tip);
        link(vertex, via);
        link(via, dest);
      }
      vertex = dest;
      return;
    }
    add(p);
  }
  for (const forward of [false, true]) {
    vertex = finish.vertex;
    add(target.point);
    let curr = last;
    while (curr.previous) {
      const { axis, d, cell, previous } = curr;
      const out = forward ? curr.point : aim(curr, vertex.point);
      join(out, cell.grid);
      add(at(out, axis, extent(previous.cell, axis, d)));
      curr = previous;
    }
    join(curr.point, curr.cell.grid);
    link(vertex, start.vertex);
  }
  const path = solve(start, finish);
  if (path) {
    return { points: unfold(path), score: path.score, bends: path.bends, cells };
  }
}
