import { expect } from 'vitest';
import type { Edge, EdgeEnd, GraphLayout, LayoutGraph, Point, Port } from '../src/layout.js';

interface Box extends Point {
  spanU: number;
  spanV: number;
}

const right = (box: Box) => box.u + box.spanU;
const bottom = (box: Box) => box.v + box.spanV;

// An addressed container can itself be the common ancestor. Unary wrappers
// occupy exactly the same bounds, so containment includes the boundary.
function contains(box: Box, child: Box) {
  return (
    child.u >= box.u &&
    child.v >= box.v &&
    right(child) <= right(box) &&
    bottom(child) <= bottom(box)
  );
}

function coincides(a: Box, b: Box) {
  return equal(a, b) && a.spanU === b.spanU && a.spanV === b.spanV;
}

function touches(a: Point, b: Point, c: Point, d: Point) {
  return (
    Math.max(a.u, b.u) >= Math.min(c.u, d.u) &&
    Math.max(c.u, d.u) >= Math.min(a.u, b.u) &&
    Math.max(a.v, b.v) >= Math.min(c.v, d.v) &&
    Math.max(c.v, d.v) >= Math.min(a.v, b.v)
  );
}

function equal(a: Point, b: Point) {
  return a.u === b.u && a.v === b.v;
}

const packed = (v: number) => Math.fround(v) + Math.fround(v - Math.fround(v));

// Map origins and chunk boundaries are integral. Locate the containing
// world unit first, before translation can round a point into the next one.
function chunkStart(world: number, origin: number) {
  const unit = Math.floor(world);
  return origin + 16 * Math.floor((unit - origin) / 16);
}

// Reconstruct the physical tree, including coincident wrappers and direct
// blocks, without consulting the index, links or supplied contacts.
function space({ scene, leaves, branches }: GraphLayout, edge: Edge, input: LayoutGraph) {
  const objects = [...input.nodes, ...input.landmarks].map((n) => {
    const [spanU, spanV] = n.footprint ?? [1, 1];
    const placement = scene.placements.find((p) => p.entityId === n.id)!;
    return { ...placement, spanU, spanV, ports: n.ports };
  });
  const primary = new Map(scene.fragments.map((f) => [f.logicalContainerId, f]));
  function endpoint({ entityId, portId }: EdgeEnd) {
    const box = objects.find((o) => o.entityId === entityId) ?? primary.get(entityId)!;
    const port =
      portId === undefined
        ? { side: 'vMin' as const, u: box.spanU / 2, v: 0 }
        : box.ports!.find((p) => p.id === portId)!;
    const point = { u: box.u + port.u, v: box.v + port.v };
    // Test the tangential coordinate independently of the opposite port.
    // A fractional offset must survive both translation and chunk packing.
    const key = port.side.startsWith('u') ? 'v' : 'u';
    const world = point[key];
    const origin = scene.origin[key];
    const base = chunkStart(world, origin);
    const lost =
      !Number.isInteger(port[key]) &&
      (Number.isInteger(world) ||
        Math.abs(world - box[key] - port[key]) > 2 ** -24 ||
        Number.isInteger(packed(world - base)));
    return { box, port, side: port.side, point, lost };
  }
  const source = endpoint(edge.source);
  const target = endpoint(edge.target);
  const collapsed =
    !equal(source.point, target.point) &&
    (['u', 'v'] as const).every((key) => {
      const a = source.point[key];
      const b = target.point[key];
      const origin = scene.origin[key];
      const base = chunkStart(Math.min(a, b), origin);
      return packed(a - base) === packed(b - base);
    });
  const obstacles: Box[] = [...objects];
  for (const { grid } of leaves) {
    if (!grid) {
      continue;
    }
    for (let i = grid.occupied; i < grid.rows * grid.columns; i++) {
      const row = Math.floor(i / grid.columns);
      const col = i % grid.columns;
      obstacles.push({
        u: grid.u + 2 * (row % 2 ? grid.columns - 1 - col : col),
        v: grid.v + 2 * row,
        spanU: 1,
        spanV: 1,
      });
    }
  }
  const walls: {
    axis: 'u' | 'v';
    at: number;
    start: number;
    end: number;
    alignedStart: boolean;
    alignedEnd: boolean;
    closed: boolean;
  }[] = [];
  const ancestors: Box[] = [];
  const rooms: Box[] = [...scene.fragments];
  for (const branch of branches) {
    const owner = scene.fragments.find((f) => f.fragmentId === branch.parentId)!;
    const children: Box[] = input.containers
      .filter((c) => c.parentId === owner.logicalContainerId)
      .map((c) => primary.get(c.id)!);
    const block = leaves.find((f) => f.id === 'b:' + owner.logicalContainerId);
    if (block) {
      children.push(block);
      rooms.push(block);
    }
    for (const a of children) {
      if (contains(a, source.box) && contains(a, target.box)) {
        ancestors.push(a);
      } else if (
        branch.mode === 'separated' &&
        !contains(a, source.box) &&
        !contains(a, target.box)
      ) {
        obstacles.push(a);
      }
      if (branch.mode === 'separated') {
        continue;
      }
      for (const b of children) {
        const closed = branch.mode === 'docked';
        if (right(a) === b.u && Math.max(a.v, b.v) < Math.min(bottom(a), bottom(b))) {
          walls.push({
            axis: 'u',
            at: b.u,
            start: Math.max(a.v, b.v),
            end: Math.min(bottom(a), bottom(b)),
            alignedStart: a.v === b.v,
            alignedEnd: bottom(a) === bottom(b),
            closed,
          });
        }
        if (bottom(a) === b.v && Math.max(a.u, b.u) < Math.min(right(a), right(b))) {
          walls.push({
            axis: 'v',
            at: b.v,
            start: Math.max(a.u, b.u),
            end: Math.min(right(a), right(b)),
            alignedStart: a.u === b.u,
            alignedEnd: right(a) === right(b),
            closed,
          });
        }
      }
    }
  }
  if (primary.has(edge.source.entityId)) {
    obstacles.push(source.box);
  }
  if (primary.has(edge.target.entityId)) {
    obstacles.push(target.box);
  }
  ancestors.push(primary.get(input.containers.find((c) => c.parentId === null)!.id)!);
  const lca = ancestors.sort((a, b) => a.spanU - b.spanU)[0]!;
  function legal(a: Point, b: Point) {
    if (collapsed) {
      return 'collapsed chunk endpoints';
    }
    if (source.lost || target.lost) {
      return 'lost port offset';
    }
    if (
      Math.min(a.u, b.u) < lca.u ||
      Math.min(a.v, b.v) < lca.v ||
      Math.max(a.u, b.u) > right(lca) ||
      Math.max(a.v, b.v) > bottom(lca)
    ) {
      return 'left common ancestor';
    }
    for (const box of obstacles) {
      const left = Math.max(box.u, Math.min(a.u, b.u));
      const rightEdge = Math.min(right(box), Math.max(a.u, b.u));
      const top = Math.max(box.v, Math.min(a.v, b.v));
      const bottomEdge = Math.min(bottom(box), Math.max(a.v, b.v));
      if (left > rightEdge || top > bottomEdge) {
        continue;
      }
      // Closed footprints allow a single point of contact at their own port.
      if (
        left !== rightEdge ||
        top !== bottomEdge ||
        !(
          (coincides(box, source.box) && equal(a, source.point)) ||
          (coincides(box, target.box) && equal(b, target.point))
        )
      ) {
        return 'crosses obstacle';
      }
    }
    for (const { axis, at, start, end, alignedStart, alignedEnd, closed } of walls) {
      const other = axis === 'u' ? 'v' : 'u';
      if (
        Math.min(a[axis], b[axis]) > at ||
        Math.max(a[axis], b[axis]) < at ||
        Math.min(a[other], b[other]) > end ||
        Math.max(a[other], b[other]) < start
      ) {
        continue;
      }
      // The normal can extend the seam only where both rooms end.
      // Otherwise it would graze the longer room.
      if (
        a[axis] === b[axis] &&
        (equal(a, source.point) || equal(b, target.point)) &&
        ((alignedEnd && Math.min(a[other], b[other]) === end) ||
          (alignedStart && Math.max(a[other], b[other]) === start))
      ) {
        continue;
      }
      const along = a[other];
      const half = (end - start) / 2;
      if (
        a[axis] === b[axis] ||
        along <= start ||
        along >= end ||
        // A rounded world midpoint cannot stand in for a missing half step.
        (closed &&
          (along !== start + half || Number.isInteger(along) !== Number.isInteger(half))) ||
        (closed &&
          equal(a, source.point) &&
          source.port[other] !== start - source.box[other] + half) ||
        (closed &&
          equal(b, target.point) &&
          target.port[other] !== start - target.box[other] + half) ||
        (a[axis] === at && !equal(a, source.point)) ||
        (b[axis] === at && !equal(b, target.point))
      ) {
        return 'boundary crossing';
      }
    }
    // A free edge can be crossed, but it does not supply a turn.
    // A direct block has the same physical boundary as a child primary.
    if (
      !equal(b, target.point) &&
      rooms.some(
        (f) =>
          ((b.u === f.u || b.u === right(f)) && b.v >= f.v && b.v <= bottom(f)) ||
          ((b.v === f.v || b.v === bottom(f)) && b.u >= f.u && b.u <= right(f)),
      )
    ) {
      return 'turn on boundary';
    }
    const axis = a.u === b.u ? 'v' : 'u';
    const low = Math.min(a[axis], b[axis]);
    const high = Math.max(a[axis], b[axis]);
    // Both turns can clear a room while the segment runs along its side.
    for (const f of rooms) {
      const onSide =
        axis === 'v' ? a.u === f.u || a.u === right(f) : a.v === f.v || a.v === bottom(f);
      if (onSide && high > f[axis] && low < (axis === 'v' ? bottom(f) : right(f))) {
        return 'along boundary';
      }
    }
    return cutFailure(a[axis], b[axis], scene.origin[axis]);
  }
  return { source, target, legal, lca, walls };
}

function direction(a: Point, b: Point): Port['side'] {
  return b.u < a.u ? 'uMin' : b.u > a.u ? 'uMax' : b.v < a.v ? 'vMin' : 'vMax';
}

// The GPU endpoints come from the rounded cut parameters. Reconstruct
// each one from its nearer end in the current chunk, in both directions.
function sample(from: number, to: number, t: number) {
  const near = t <= 0.5 ? from : to;
  const far = t <= 0.5 ? to : from;
  return near + Math.min(t, 1 - t) * (far - near);
}

function distinct(a: number, b: number) {
  return Math.fround(b - a) > 0 && packed(a) < packed(b);
}

// Walk every clipped interval independently of the production range and
// cutter. A single chunk still has two packed endpoints to distinguish.
function cutFailure(start: number, end: number, origin: number) {
  const low = Math.min(start, end);
  const high = Math.max(start, end);
  let forward = 0;
  let reverse = 1;
  for (let base = chunkStart(low, origin); base < high; base += 16) {
    const right = Math.min(high, base + 16);
    const f = (right - low) / (high - low);
    const r = (high - right) / (high - low);
    if (f <= forward || r >= reverse || (right < high && (f === 1 || r === 0))) {
      return 'lost chunk cut';
    }
    const a = low - base;
    const b = high - base;
    if (
      !distinct(sample(a, b, forward), sample(a, b, f)) ||
      !distinct(sample(b, a, reverse), sample(b, a, r))
    ) {
      return 'collapsed chunk span';
    }
    forward = f;
    reverse = r;
  }
  return '';
}

export function checkGeometry(
  layout: GraphLayout,
  edge: Edge,
  points: readonly Point[],
  input: LayoutGraph = layout.scene,
) {
  const { source, target, legal } = space(layout, edge, input);
  expect(points.length).toBeGreaterThan(1);
  expect(points[0]).toEqual(source.point);
  expect(points.at(-1)).toEqual(target.point);
  expect(direction(points[0]!, points[1]!), 'port normal').toBe(source.side);
  expect(direction(points.at(-1)!, points.at(-2)!), 'port normal').toBe(target.side);
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!,
      b = points[i]!;
    if (!Number.isFinite(b.u) || !Number.isFinite(b.v) || (a.u === b.u) === (a.v === b.v)) {
      throw new Error('invalid span');
    }
    const reason = legal(a, b);
    if (reason) {
      throw new Error(edge.id + ' ' + reason + ' ' + JSON.stringify([a, b]));
    }
    if (i > 1 && (points[i - 2]!.u === a.u) === (a.u === b.u)) {
      throw new Error('repeated axis');
    }
    for (let j = 1; j < i - 1; j++) {
      if (
        j === 1 &&
        i === points.length - 1 &&
        edge.source.entityId === edge.target.entityId &&
        equal(source.point, target.point) &&
        source.side !== target.side
      ) {
        continue;
      }
      if (touches(points[j - 1]!, points[j]!, a, b)) {
        throw new Error('self contact ' + JSON.stringify(points));
      }
    }
  }
}

export function metrics(points: readonly Point[]) {
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    length += Math.abs(points[i]!.u - points[i - 1]!.u) + Math.abs(points[i]!.v - points[i - 1]!.v);
  }
  return [length, points.length - 2] as const;
}

// A finite reference network for small maps. Every half-cell center and
// every port or door projection is a possible turn. An arc can span many doors.
export function reference(layout: GraphLayout, edge: Edge, exhaustive = false) {
  const { source, target, lca, legal, walls } = space(layout, edge, layout.scene);
  if (
    equal(source.point, target.point) &&
    (source.side === target.side || !('entityId' in source.box) || !('entityId' in target.box))
  ) {
    return Infinity;
  }
  const axes = (start: number, size: number, key: 'u' | 'v') => [
    ...new Set([
      source.point[key],
      target.point[key],
      ...walls
        .filter((w) => w.closed && w.axis !== key)
        .map((w) => w.start + (w.end - w.start) / 2),
      ...Array.from({ length: size }, (_, i) => {
        // After a half step collapses, enumerate the actual integer
        // lines instead of rounding successive turns to even numbers.
        const line = start + i;
        return Number.isInteger(line + 0.5) ? line : line + 0.5;
      }),
    ]),
  ];
  const us = axes(lca.u, lca.spanU, 'u');
  const vs = axes(lca.v, lca.spanV, 'v');
  type Step = {
    point: Point;
    horizontal: boolean;
    length: number;
    bends: number;
    seen: Set<string>;
  };
  const open: Step[] = [
    {
      point: source.point,
      horizontal: source.side.startsWith('v'),
      length: 0,
      bends: -1,
      seen: new Set(),
    },
  ];
  const best = new Map<string, number>();
  let score = Infinity;
  while (open.length) {
    if (!exhaustive) {
      open.sort((a, b) => b.length + b.bends - a.length - a.bends);
    }
    const { point: p, horizontal, length, bends, seen } = open.pop()!;
    // At a corner loop the final arrival has the same state key as the
    // seeded departure. Only an actual arrival can complete the route.
    if (bends >= 0 && equal(p, target.point)) {
      score = Math.min(score, length + bends);
      continue;
    }
    const key = [p.u, p.v, horizontal].join('/');
    if (
      length + bends >= score ||
      seen.has(key) ||
      (!exhaustive && (best.get(key) ?? Infinity) <= length + bends)
    ) {
      continue;
    }
    best.set(key, length + bends);
    const next = new Set(seen).add(key);
    for (const value of horizontal ? vs : us) {
      const q = horizontal ? { u: p.u, v: value } : { u: value, v: p.v };
      if (
        equal(p, q) ||
        (bends < 0 && direction(p, q) !== source.side) ||
        (equal(q, target.point) && direction(q, p) !== target.side) ||
        legal(p, q)
      ) {
        continue;
      }
      open.push({
        point: q,
        horizontal: !horizontal,
        length: length + Math.abs(p.u - q.u) + Math.abs(p.v - q.v),
        bends: bends + 1,
        seen: next,
      });
    }
  }
  return score;
}
