import type { Box } from './graph.js';
import type { LayoutBranch, LayoutContact, Point, Port } from './model.js';
import type { Endpoint, Region } from './route-index.js';

export const sides = ['uMin', 'uMax', 'vMin', 'vMax'] as const;
export type Side = Port['side'];
const opposite: Record<Side, Side> = { uMin: 'uMax', uMax: 'uMin', vMin: 'vMax', vMax: 'vMin' };
export type Axis = 'u' | 'v';
export const axisOf = (side: Side): Axis => (side === 'uMin' || side === 'uMax' ? 'u' : 'v');
export const across = (axis: Axis): Axis => (axis === 'u' ? 'v' : 'u');
export const far = (box: Box, axis: Axis): number =>
  axis === 'u' ? box.u + box.spanU : box.v + box.spanV;
export const sign = (side: Side): number => (side === 'uMax' || side === 'vMax' ? 1 : -1);

export interface Face {
  readonly side: Side;
  readonly start: number;
  readonly end: number;
  readonly to: Tile;
  readonly contact: LayoutContact | undefined;
}
export interface Tile {
  readonly box: Box;
  readonly region: Region | undefined;
  readonly sides: Record<Side, Face[]>;
  readonly outer: boolean;
  readonly ports: Map<Port | undefined, Face>;
}

function tile(box: Box, region?: Region, outer = false): Tile {
  return {
    box,
    region,
    outer,
    sides: { uMin: [], uMax: [], vMin: [], vMax: [] },
    ports: new Map(),
  };
}

export function locate(list: Face[], at: number): number {
  let lo = 0,
    hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid]!.end < at) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

// A continuous side can face several empty tiles. Their subdivision
// introduces no corner, unlike a room ending at the same coordinate.
function freeSplit(tile: Tile, side: Side, at: number): boolean {
  const key = across(axisOf(side));
  if (at <= tile.box[key] || at >= far(tile.box, key)) {
    return false;
  }
  const list = tile.sides[side];
  const i = locate(list, at);
  const a = list[i],
    b = list[i + 1];
  return a?.end === at && b?.start === at && !a.to.region && !b.to.region;
}

export function through(tile: Tile, face: Face, at: number): boolean {
  if (!face.contact && (at === face.start || at === face.end)) {
    return freeSplit(tile, face.side, at) || freeSplit(face.to, opposite[face.side], at);
  }
  if (!(at > face.start && at < face.end)) {
    return false;
  }
  // Only integral and half-integral world coordinates can be doors.
  // Subtracting the wall start first can round a near miss onto the center.
  return (
    !face.contact?.portal ||
    (Number.isInteger(2 * at) && at - face.start === (face.end - face.start) / 2)
  );
}

// At an exposed corner the normal can follow a tile edge. Both sides
// of that edge must be empty until the first turn. All cuts are integral
// and locate() includes the upper endpoint of each interval.
function clearCorner(tile: Tile, { side, to }: Face, at: number) {
  if (to.region) {
    return false;
  }
  const axis = axisOf(side);
  const key = across(axis);
  if (at > to.box[key] && at < far(to.box, key)) {
    return true;
  }
  const edge = at === to.box[key] ? (key === 'u' ? 'uMin' : 'vMin') : key === 'u' ? 'uMax' : 'vMax';
  const list = to.sides[edge];
  const pos = sign(side) > 0 ? far(tile.box, axis) + 1 : tile.box[axis];
  return !list[locate(list, pos)]?.to.region;
}

function indexPort(t: Tile, p: Port | undefined) {
  const side = p?.side ?? 'vMin';
  const key = across(axisOf(side));
  const offset = p?.[key] ?? t.box.spanU / 2;
  const pos = t.box[key] + offset;
  const list = t.sides[side];
  const face = list[locate(list, pos)];
  if (!face) {
    return;
  }
  // Compare in owner coordinates. Adding the world origin can round an
  // off-center port onto the midpoint without losing its fractional part.
  if (face.contact?.portal && offset !== face.start - t.box[key] + (face.end - face.start) / 2) {
    return;
  }
  const corner = pos === t.box[key] || pos === far(t.box, key);
  if (corner ? clearCorner(t, face, pos) : through(t, face, pos)) {
    t.ports.set(p, face);
  }
}

// Partition unused shelf space as well. A short room can face an enclosed
// pocket that is disconnected from the outer lane except through a room.
function partition(parent: Region, rooms: Region[]): Tile[] {
  const tiles: Tile[] = [];
  const { box } = parent;
  function empty(u: number, v: number, x: number, y: number) {
    if (x > u && y > v) {
      tiles.push(
        tile(
          { u, v, spanU: x - u, spanV: y - v },
          undefined,
          u === box.u || v === box.v || x === far(box, 'u') || y === far(box, 'v'),
        ),
      );
    }
  }
  rooms.sort((a, b) => a.v - b.v || a.u - b.u);
  const first = rooms[0]!;
  let top = first.v;
  let right = first.u;
  empty(box.u, box.v, far(box, 'u'), top);
  let i = 0;
  while (i < rooms.length) {
    let j = i;
    let bottom = top;
    while (j < rooms.length && rooms[j]!.v === top) {
      bottom = Math.max(bottom, far(rooms[j++]!.box, 'v'));
    }
    empty(box.u, top, first.u, bottom);
    for (; i < j; i++) {
      const region = rooms[i]!;
      const t = tile(region.box, region);
      region.tile = t;
      tiles.push(t);
      empty(region.u, far(region.box, 'v'), far(region.box, 'u'), bottom);
    }
    right = Math.max(right, far(rooms[i - 1]!.box, 'u'));
    empty(far(rooms[i - 1]!.box, 'u'), top, far(box, 'u'), bottom);
    top = bottom;
  }
  empty(box.u, top, far(box, 'u'), far(box, 'v'));
  parent.envelope = { u: first.u, v: first.v, spanU: right - first.u, spanV: top - first.v };
  return tiles;
}

/** Sweep opposite faces. Room-to-room intervals name the same captured
 * records that the ground renderer uses. Empty tiles have no walls. */
function connect(tiles: Tile[], key: Axis, contacts: Map<Region, Map<Region, LayoutContact>>) {
  const other = across(key);
  const before = tiles
    .slice()
    .sort((a, b) => far(a.box, key) - far(b.box, key) || a.box[other] - b.box[other]);
  const after = tiles.sort((a, b) => a.box[key] - b.box[key] || a.box[other] - b.box[other]);
  const out = key === 'u' ? 'uMax' : 'vMax';
  const into = key === 'u' ? 'uMin' : 'vMin';
  let i = 0,
    j = 0;
  while (i < before.length && j < after.length) {
    const a = before[i]!,
      b = after[j]!;
    const diff = far(a.box, key) - b.box[key];
    if (diff === 0) {
      const start = Math.max(a.box[other], b.box[other]);
      const stopA = far(a.box, other),
        stopB = far(b.box, other);
      const end = Math.min(stopA, stopB);
      if (start < end) {
        const contact = a.region && b.region ? contacts.get(a.region)!.get(b.region)! : undefined;
        a.sides[out].push({ side: out, to: b, start, end, contact });
        b.sides[into].push({ side: into, to: a, start, end, contact });
      }
      if (stopA <= stopB) {
        i++;
      }
      if (stopB <= stopA) {
        j++;
      }
    } else if (diff < 0) {
      i++;
    } else {
      j++;
    }
  }
}

export function prepareRouteContacts(
  branches: readonly LayoutBranch[],
  regions: ReadonlyMap<string, Region>,
  ends: ReadonlyMap<string, Endpoint>,
): void {
  for (const branch of branches) {
    if (branch.mode === 'separated') {
      continue;
    }
    const contacts = new Map<Region, Map<Region, LayoutContact>>();
    const rooms = new Set<Region>();
    for (const c of branch.contacts) {
      const a = regions.get(c.beforeId)!,
        b = regions.get(c.afterId)!;
      rooms.add(a);
      rooms.add(b);
      let list = contacts.get(a);
      if (!list) {
        contacts.set(a, (list = new Map<Region, LayoutContact>()));
      }
      list.set(b, c);
    }
    const parent = regions.get(branch.parentId)!;
    const tiles = partition(parent, Array.from(rooms));
    connect(tiles, 'u', contacts);
    connect(tiles, 'v', contacts);
  }
  for (const end of ends.values()) {
    if (!end.container) {
      continue;
    }
    const r = end.region,
      p = r.parent;
    if (p?.tile && p.u === r.u && p.v === r.v) {
      r.tile = p.tile;
    } else if (r.tile) {
      indexPort(r.tile, undefined);
    }
    if (r.tile && end.ports) {
      for (const port of end.ports.values()) {
        indexPort(r.tile, port);
      }
    }
  }
}

export interface Step {
  readonly tile: Tile;
  readonly face: Face;
}

export function unavailable(blocked: Set<Tile | LayoutContact>, face: Face): boolean {
  return blocked.has(face.to) || (!!face.contact && blocked.has(face.contact));
}

// The destination port can be thousands of intervals away from the
// shared side. Probe the end of the overlap, independent of that port.
function adjacent(tile: Tile, to: Tile) {
  for (const side of sides) {
    const axis = axisOf(side);
    if (
      sign(side) > 0 ? far(tile.box, axis) !== to.box[axis] : far(to.box, axis) !== tile.box[axis]
    ) {
      continue;
    }
    const other = across(axis);
    const overlap = Math.min(far(tile.box, other), far(to.box, other));
    if (overlap <= Math.max(tile.box[other], to.box[other])) {
      continue;
    }
    const list = tile.sides[side];
    const face = list[locate(list, overlap)];
    if (face?.to === to) {
      return face;
    }
  }
}

// A blocked addressed room can still be several steps away. Its
// projection is known before walking toward it from either endpoint.
function obstructed(tile: Tile, side: Side, goal: Point, blocked: Set<Tile | LayoutContact>) {
  const axis = axisOf(side),
    other = across(axis);
  const from = sign(side) > 0 ? far(tile.box, axis) : tile.box[axis];
  const low = Math.min(from, goal[axis]),
    high = Math.max(from, goal[axis]);
  const at = goal[other];
  if (at < tile.box[other] || at > far(tile.box, other)) {
    return false;
  }
  for (const item of blocked) {
    if (
      'box' in item &&
      item.box[axis] >= low &&
      far(item.box, axis) <= high &&
      item.box[other] <= at &&
      at <= far(item.box, other)
    ) {
      return true;
    }
  }
  return false;
}

// Look at the projected interval first. Keep the remaining intervals lazy
// so reaching a close neighbor does not enumerate a long, busy side.
function* exits(
  from: Tile,
  tile: Tile,
  goal: Point,
  to: Tile | undefined,
  first: Axis,
  blocked: Set<Tile | LayoutContact>,
) {
  if (to) {
    const face = adjacent(tile, to);
    if (face) {
      yield face;
    }
  } else {
    // The projected interval may be an interior neighbor even when
    // one end of this side already borders the outside lane.
    for (const side of sides) {
      const list = tile.sides[side];
      const rim = list[0]?.to.outer ? list[0] : list.at(-1);
      if (rim?.to.outer) {
        yield rim;
        return;
      }
    }
  }
  const order = sides
    .map((side) => {
      const list = tile.sides[side];
      const key = axisOf(side);
      const at = goal[across(key)];
      const index = Math.min(locate(list, at), list.length - 1);
      const score = sign(side) > 0 ? goal[key] - far(tile.box, key) : tile.box[key] - goal[key];
      return { side, list, index, score, preferred: (score >= 0 || !to) && key === first };
    })
    .sort((a, b) => Number(b.preferred) - Number(a.preferred) || b.score - a.score);
  // At a blocked approach, try the end toward the goal or opposite
  // ends if the goal projects onto the side. An inward walk can start
  // on the rim. A walk arriving there from inside should first try
  // reentry near the goal before following the rim to a distant corner.
  if (to && !to.outer && (tile === from || !tile.outer) && blocked.size) {
    const { side, list, index, score } = order[0]!;
    const near = list[index];
    if (
      score >= 0 &&
      near &&
      (unavailable(blocked, near) || obstructed(tile, side, goal, blocked))
    ) {
      const axis = axisOf(side);
      const toward = order.find((p) => axisOf(p.side) !== axis && p.score > 0);
      const dir = toward ? sign(toward.side) : first === axis ? -1 : 1;
      const next = unavailable(blocked, near) && list[index + dir];
      if (next) {
        yield next;
      }
      // The other addressed room can block the preferred turn.
      // Check the opposite direction before retreating along the row.
      for (const direction of [dir, -dir]) {
        const turn = order.find((p) => axisOf(p.side) !== axis && sign(p.side) === direction)!;
        const neighbor = turn.list[turn.index];
        if (neighbor && !unavailable(blocked, neighbor)) {
          yield neighbor;
          break;
        }
      }
    }
  }
  for (let i = 0; ; i++) {
    let more = false;
    for (const { list, index } of order) {
      const next = list[index + i];
      if (next) {
        more = true;
        yield next;
      }
      const prev = i > 0 ? list[index - i] : undefined;
      if (prev) {
        more = true;
        yield prev;
      }
    }
    if (!more) {
      return;
    }
  }
}

// Yield after each attempted transition, including rejected exits and
// backtracking around addressed rooms.
function* walk(
  from: Tile,
  to: Tile | undefined,
  goal: Point,
  blocked: Set<Tile | LayoutContact>,
  first: Axis,
  alternate: boolean = false,
): Generator<void, Step[] | undefined> {
  const seen = new Set<Tile>([from]);
  const path: Step[] = [];
  let tile = from;
  const stack = [exits(from, tile, goal, to, first, blocked)];
  let started = false;
  while (to ? tile !== to : !tile.outer) {
    if (started) {
      yield;
    }
    started = true;
    const iter = stack.at(-1)!;
    const next = iter.next();
    if (next.done) {
      if (!path.length) {
        return;
      }
      tile = path.pop()!.tile;
      stack.pop();
    } else if (!seen.has(next.value.to) && !unavailable(blocked, next.value)) {
      // The inward shortcut starts on an already connected rim.
      // Returning to it would only retrace the exterior approach.
      if (alternate && from.outer && next.value.to.outer) {
        return;
      }
      path.push({ tile, face: next.value });
      tile = next.value.to;
      seen.add(tile);
      const axis = alternate ? across(axisOf(next.value.side)) : first;
      stack.push(exits(from, tile, goal, to, axis, blocked));
    }
  }
  return path;
}

// A straight walk crosses a different tile at every step. Reuse it for
// both a bounded shortcut and a search for the nearest exposed side.
function* outward(
  tile: Tile,
  side: Side,
  point: Point,
  blocked: Set<Tile | LayoutContact>,
): Generator<void, Step[] | undefined> {
  const steps: Step[] = [];
  const key = across(axisOf(side));
  while (!tile.outer) {
    const list = tile.sides[side];
    const face = list[Math.min(locate(list, point[key]), list.length - 1)];
    if (!face || unavailable(blocked, face)) {
      return;
    }
    steps.push({ tile, face });
    tile = face.to;
    if (!tile.outer) {
      yield;
    }
  }
  return steps;
}

/** Give each walk one transition per turn. With a blocked approach,
 * one end may have a short path while both axis orders from the other
 * end lead away from the destination. */
export function strips(
  from: Tile,
  to: Tile | undefined,
  goal: Point,
  blocked: Set<Tile | LayoutContact>,
  budget: number = Infinity,
  back?: Point,
): Step[][] {
  const walks = [walk(from, to, goal, blocked, 'u'), walk(from, to, goal, blocked, 'v')];
  if (blocked.size) {
    if (!to) {
      for (const side of sides) {
        walks.push(outward(from, side, goal, blocked));
      }
    } else if (back) {
      walks.push(walk(to, from, back, blocked, 'u'), walk(to, from, back, blocked, 'v'));
    }
  }
  const paths: Step[][] = [];
  while (budget-- > 0) {
    for (const search of walks) {
      const result = search.next();
      if (!result.done) {
        continue;
      }
      if (!result.value) {
        // Only the first, exhaustive walk proves that no connection
        // exists. An axial probe may just have hit a blocked tile.
        if (search === walks[0] && !paths.length) {
          return [];
        }
        continue;
      }
      if (result.value.length <= 1) {
        return [result.value];
      }
      paths.push(result.value);
    }
    if (paths.length) {
      // A blocked approach can hide a much shorter lane opposite a
      // large tile. Give walks already at its far corner a final step.
      budget = blocked.size && to ? Math.min(budget, 1) : 0;
    }
  }
  return paths;
}

export function exit(
  tile: Tile,
  side: Side,
  point: Point,
  blocked: Set<Tile | LayoutContact>,
  budget: number,
): Step[] | undefined {
  return bounded(outward(tile, side, point, blocked), budget);
}

export function diagonal(
  from: Tile,
  to: Tile,
  goal: Point,
  blocked: Set<Tile | LayoutContact>,
  budget: number,
): Step[] | undefined {
  return bounded(walk(from, to, goal, blocked, goal.v < from.box.v ? 'v' : 'u', true), budget);
}

function bounded(steps: Generator<void, Step[] | undefined>, budget: number) {
  while (budget-- > 0) {
    const next = steps.next();
    if (next.done) {
      return next.value;
    }
  }
}
