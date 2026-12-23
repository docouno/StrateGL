import { slotGap } from './route-clearance.js';
import type { Box } from './graph.js';
import type { LayoutContact, Point, Port } from './model.js';
import type { Region } from './route-index.js';
import {
  across,
  axisOf,
  far,
  sign,
  sides,
  strips,
  diagonal,
  exit,
  type Axis,
  type Face,
  type Side,
  type Step,
  locate,
  through,
  unavailable,
  type Tile,
} from './route-contacts.js';
import { clearSiteLane } from './route-ray.js';
import { Field, link, type Terminal, Vertex } from './route-network.js';

export interface End extends Terminal {
  readonly side: Side;
  readonly port: Port | undefined;
  readonly box: Box;
  readonly container: boolean;
  readonly temporary: boolean;
  readonly region: Region;
}

type Space = Region | Tile;

const keys = ['u', 'v'] as const;
function wall(box: Box, side: Side) {
  const axis = axisOf(side);
  return sign(side) > 0 ? far(box, axis) : box[axis];
}

function ring(field: Field, box: Box, inset: number) {
  for (const axis of keys) {
    const other = across(axis);
    const min = box[axis] + inset,
      max = far(box, axis) - inset;
    field.lane(axis, box[other] + inset, min, max);
    field.lane(axis, far(box, other) - inset, min, max);
  }
}

function shelf(field: Field, parent: Box, item: Box) {
  ring(field, item, -0.5);
  field.lane('u', item.v - 0.5, parent.u + 0.5, far(parent, 'u') - 0.5);
}

function grid(field: Field, rect: Box, g: NonNullable<Region['grid']>, at: Point) {
  const top = g.v - 0.5;
  field.lane('u', top, rect.u + 0.5, far(rect, 'u') - 0.5);
  for (const axis of keys) {
    const other = across(axis);
    const start = g[other] - 0.5;
    const count = other === 'u' ? g.columns : g.rows;
    const i = Math.max(0, Math.min(count, Math.floor((at[other] - start) / 2)));
    const low = axis === 'u' ? rect.u + 0.5 : top,
      high = far(rect, axis) - 0.5;
    for (let n = i; n <= Math.min(count, i + 1); n++) {
      field.lane(axis, start + 2 * n, low, high);
    }
    // A port can line up with a gap without lying on its center.
    const offset = at[other] - g[other];
    if (offset < 2 * count - 1 && slotGap(offset)) {
      field.lane(axis, at[other], low, high);
    }
  }
}

function join(
  a: Field,
  b: Field,
  axis: Axis,
  start: number,
  end: number,
  at: number,
  contact?: LayoutContact,
  outside = false,
) {
  const first = a.land(axis, start, at);
  if (!first) {
    return;
  }
  const second = b.land(axis, end, at);
  if (second) {
    link(first, second, contact, outside);
  }
}

function attach(end: End, field: Field, side: Side, at: number, contact?: LayoutContact) {
  const axis = axisOf(side);
  const pos = end.vertex.point[across(axis)];
  const dest = field.land(axis, at, pos);
  if (!dest) {
    return false;
  }
  link(end.vertex, dest, contact);
  return true;
}

// A port or open seam can project past the half-cell inset of a tile.
// Extend the clear lane up to that projection on the same side.
function extend(field: Field, box: Box, key: Axis, pos: number, along: number) {
  const low = box[key] + 0.5,
    high = far(box, key) - 0.5;
  if (along < low || along > high) {
    field.lane(key, pos, Math.min(along, low), Math.max(along, high));
  }
}

/** Narrow gaps cannot conceal a third box with both of its clearances.
 * Use only dimensions guaranteed by both full and partial validation. */
function gap(a: Box, b: Box, axis: Axis, children: boolean) {
  const d = b[axis] - far(a, axis);
  return d > 0 && d < (children ? 5 : 3);
}

interface Passage {
  readonly from: Field;
  readonly to: Field;
  readonly axis: Axis;
  readonly start: number;
  readonly end: number;
  readonly low: number;
  readonly high: number;
  readonly contact?: LayoutContact | undefined;
  readonly outside?: boolean;
}

interface Strip {
  readonly field: Field;
  readonly axis: Axis;
  readonly min: number;
  readonly max: number;
  readonly low: number;
  readonly high: number;
}

export class Lanes {
  private strips?: Strip[];

  private readonly fields = new Map<Space, Field>();
  private seams?: Map<number, Map<number, Vertex>>;
  private readonly doors: Passage[] = [];
  private readonly opened = new Set<Face | LayoutContact>();
  private readonly blocked = new Set<Tile | LayoutContact>();
  private readonly points: Point[];
  private readonly goals: Point[];
  readonly ends: readonly End[];

  // Keep the shared contact index and the goals of the walks in world
  // coordinates. Shift only the queried lanes where half steps could
  // otherwise disappear between two representable turns.
  constructor(
    ends: readonly End[],
    private readonly shift: Point | undefined,
  ) {
    this.goals = ends.map((end) => end.vertex.point);
    this.ends = shift
      ? ends.map((end) => ({
          ...end,
          box: this.local(end.box),
          vertex: new Vertex(this.local(end.vertex.point)),
        }))
      : ends;
    this.points = shift ? this.ends.map((end) => end.vertex.point) : this.goals;
    for (const e of ends) {
      const tile = e.region.tile;
      if (!tile) {
        continue;
      }
      if (e.container) {
        this.blocked.add(tile);
      } else if (
        e.roundedToPortal &&
        wall(tile.box, e.side) - wall(e.box, e.side) === sign(e.side)
      ) {
        // The only approach to this door would revisit the first
        // landing. Look for another strip before committing to this one.
        const pos = e.vertex.point[across(axisOf(e.side))];
        const list = tile.sides[e.side];
        const face = list[locate(list, pos)];
        if (face?.contact?.portal && through(tile, face, pos)) {
          this.blocked.add(face.contact);
        }
      }
    }
  }

  get regionCount(): number {
    return this.fields.size;
  }

  private local<T extends Point>(p: T): T {
    return this.shift ? { ...p, u: p.u - this.shift.u, v: p.v - this.shift.v } : p;
  }

  // Keep the entire proven strip, not just its half-unit edges. Any
  // entering lane or landing can continue to a representable turn.
  private strip(field: Field, axis: Axis, start: number, end: number, low: number, high: number) {
    if (!this.shift || start === end) {
      return;
    }
    const min = Math.min(start, end),
      max = Math.max(start, end);
    (this.strips ??= []).push({ field, axis, min, max, low, high });
    const offset = this.shift[axis];
    if (min + offset - offset !== min) {
      field.lane(across(axis), min + 0.5, low, high);
    }
    if (max + offset - offset !== max) {
      field.lane(across(axis), max - 0.5, low, high);
    }
  }

  private extendStrip({ field, axis, min, max, low, high }: Strip) {
    for (const line of field[across(axis)]) {
      if (line.fixed < min || line.fixed > max) {
        continue;
      }
      for (const vertex of line.vertices) {
        const at = vertex.point[across(axis)];
        if (at >= low && at <= high) {
          field.lane(axis, at, min, max);
        }
      }
    }
    for (const line of field[axis].slice()) {
      if (line.fixed >= low && line.fixed <= high && line.min <= max && line.max >= min) {
        field.lane(axis, line.fixed, min, max);
      }
    }
  }

  private margin(field: Field, outer: Box, inner: Box) {
    for (const side of sides) {
      const axis = axisOf(side),
        other = across(axis),
        d = sign(side) * 0.5;
      this.strip(
        field,
        axis,
        wall(inner, side) + d,
        wall(outer, side) - d,
        outer[other] + 0.5,
        far(outer, other) - 0.5,
      );
    }
  }

  private room(r: Space) {
    let field = this.fields.get(r);
    if (field) {
      return field;
    }
    // Only the empty shelf tiles and the parent margin share cuts.
    const empty = !('depth' in r) || r.envelope;
    field = new Field(empty ? (this.seams ??= new Map()) : undefined);
    this.fields.set(r, field);
    const box = this.local(r.box);
    ring(field, box, 0.5);
    if ('depth' in r && r.envelope) {
      const inner = this.local(r.envelope);
      ring(field, inner, -0.5);
      if (this.shift) {
        this.margin(field, box, inner);
      }
    }
    if (this.shift && !('depth' in r)) {
      this.empty(field, box);
    }
    if ('depth' in r && r.grid) {
      const slots = this.local(r.grid);
      if (this.shift) {
        // All large sites lie above the grid. Include the reserved
        // tail in its hull even when only part of the leaf is loaded.
        const top = slots.v - 1;
        this.margin(
          field,
          { ...box, v: top, spanV: far(box, 'v') - top },
          { u: slots.u, v: slots.v, spanU: slots.columns * 2 - 1, spanV: slots.rows * 2 - 1 },
        );
      }
      for (const p of this.points) {
        grid(field, box, slots, p);
      }
    }
    return field;
  }

  private empty(field: Field, box: Box) {
    for (const axis of keys) {
      const other = across(axis);
      this.strip(
        field,
        axis,
        box[axis] + 0.5,
        far(box, axis) - 0.5,
        box[other] + 0.5,
        far(box, other) - 0.5,
      );
    }
  }

  private tile(t: Tile, parent: Region) {
    if (t.region) {
      return this.room(t.region);
    }
    if (!t.outer) {
      return this.room(t);
    }
    const field = this.room(parent);
    const box = this.local(t.box);
    ring(field, box, 0.5);
    if (this.shift) {
      this.empty(field, box);
    }
    return field;
  }

  private passage(parent: Region, t: Tile, face: Face) {
    if (unavailable(this.blocked, face) || this.opened.has(face.contact ?? face)) {
      return;
    }
    this.opened.add(face.contact ?? face);
    const from = this.tile(t, parent),
      to = this.tile(face.to, parent);
    const { contact, side } = face;
    const box = this.local(t.box);
    const pos = wall(box, side);
    const axis = axisOf(side);
    const other = across(axis);
    const offset = this.shift?.[other] ?? 0;
    const d = sign(side) * 0.5;
    if (!contact) {
      for (const cut of [face.start, face.end]) {
        if (through(t, face, cut)) {
          const at = cut - offset;
          extend(from, box, other, pos - d, at);
          extend(to, this.local(face.to.box), other, pos + d, at);
          join(from, to, axis, pos - d, pos + d, at, undefined, true);
        }
      }
    }
    this.doors.push({
      from,
      to,
      axis,
      start: pos - d,
      end: pos + d,
      low: face.start - offset,
      high: face.end - offset,
      contact,
      outside: !contact,
    });
  }

  // A run of nested shelves against the same corner has straight
  // clearance all the way through. Connect those faces once instead of
  // allocating the same four lanes and turns at every intermediate level.
  private run(path: Region[], start: number) {
    const first = path[start]!;
    if (first.tile || start + 2 >= path.length) {
      return start;
    }
    let clear: readonly Side[] = sides;
    let last = start;
    while (last + 1 < path.length) {
      const child = path[last]!,
        outer = path[last + 1]!;
      if (child.tile) {
        break;
      }
      const next: Side[] = [];
      for (const side of clear) {
        if (Math.abs(wall(outer.box, side) - wall(child.box, side)) === 1) {
          next.push(side);
        }
      }
      if (next.length < 2 || axisOf(next[0]!) === axisOf(next.at(-1)!)) {
        break;
      }
      clear = next;
      last++;
    }
    if (last < start + 2) {
      return start;
    }
    const outer = path[last]!;
    const innerBox = this.local(first.box),
      outerBox = this.local(outer.box);
    for (const side of clear) {
      const axis = axisOf(side),
        other = across(axis),
        d = sign(side) * 0.5;
      this.doors.push({
        from: this.room(first),
        to: this.room(outer),
        axis,
        start: wall(innerBox, side) - d,
        end: wall(outerBox, side) - d,
        low: innerBox[other],
        high: far(innerBox, other),
      });
    }
    return last;
  }

  private shelf(field: Field, parent: Box, box: Box, end?: End) {
    shelf(field, parent, box);
    if (!this.shift) {
      return;
    }
    for (const side of sides) {
      const axis = axisOf(side),
        other = across(axis);
      const delta = sign(side) * 0.5,
        at = wall(box, side) + delta;
      let rim = wall(parent, side) - delta;
      const span = Math.abs(rim - at);
      // A third child needs three units plus both clearances. A
      // site needs one unit. Beyond that only a full index can prove
      // clearance immediately outside a site.
      if (span >= (end ? 2 : 4)) {
        if (
          !end ||
          at + this.shift[axis] - this.shift[axis] === at ||
          !clearSiteLane(end, this.shift, at + delta, side)
        ) {
          continue;
        }
        rim = at + 2 * delta;
      }
      this.strip(field, axis, at, rim, box[other] - 0.5, far(box, other) + 0.5);
    }
  }

  private separated(parent: Region, child: Region, end: End) {
    const field = this.room(parent);
    const box = this.local(child.box);
    const outer = this.local(parent.box);
    this.shelf(field, outer, box);
    for (const side of sides) {
      const axis = axisOf(side),
        other = across(axis);
      const pos = wall(box, side),
        d = sign(side) * 0.5;
      // Continue the endpoint lane across a narrow margin. As in gap(),
      // a hidden sibling would need three units plus both clearances.
      const rim = wall(outer, side) - d;
      const edge = pos + d;
      const width = Math.abs(rim - edge);
      if (width > 0 && width < 4) {
        const at =
          end.vertex.point[other] + (axisOf(end.side) === other ? sign(end.side) * 0.5 : 0);
        if (at > box[other] && at < far(box, other)) {
          field.lane(axis, at, Math.min(edge, rim), Math.max(edge, rim));
        }
      }
      this.doors.push({
        from: this.room(child),
        to: field,
        axis,
        start: pos - d,
        end: edge,
        low: box[other],
        high: far(box, other),
      });
    }
  }

  // Include the ray at each end and both nearest clear lanes. The
  // perpendicular strips are known empty up to the neighboring shelf.
  private bridge(parent: Region, a: Box, b: Box, children: boolean) {
    const field = this.room(parent);
    const axis = a.v === b.v ? 'u' : 'v';
    const other = across(axis);
    if (a[axis] > b[axis]) {
      [a, b] = [b, a];
    }
    if (!gap(a, b, axis, children)) {
      return;
    }
    const start = far(a, axis) + 0.5,
      end = b[axis] - 0.5;
    if (start === end) {
      return;
    }
    if (axis === 'v') {
      // No intervening row fits in the gap. The lane above the next row
      // spans the whole parent, even for diagonally opposite endpoints.
      for (const u of [a.u + 0.5, far(a, 'u') - 0.5]) {
        field.lane(axis, u, start, end);
      }
    }
    const low = Math.max(a[other], b[other]),
      high = Math.min(far(a, other), far(b, other));
    // Between shelves only the upper box proves clearance down to
    // the next row. Within a shelf no other box can enter the gap.
    this.strip(
      field,
      axis,
      start,
      end,
      a[other] - 0.5,
      (axis === 'u' ? Math.max(far(a, other), far(b, other)) : far(a, other)) + 0.5,
    );
    if (low >= high) {
      return;
    }
    const add = (at: number) => {
      if (at >= low && at <= high) {
        field.lane(axis, at, start, end);
      }
    };
    for (const p of this.points) {
      add(p[other]);
      add(Math.floor(p[other]) - 0.5);
      add(Math.ceil(p[other]) + 0.5);
    }
    add(low + 0.5);
    add(high - 0.5);
  }

  private contact(parent: Region, a: Tile, b: Tile | undefined, goal: Point) {
    this.tile(a, parent);
    const left = this.rim(parent, a);
    if (b) {
      this.tile(b, parent);
    }
    const right = b ? this.rim(parent, b) : 0;
    // A known exterior connection pays for a shortcut search with the
    // same budget as the two extreme probes per side per end.
    const probes = 2 * sides.length * 2;
    // All exposed tiles share the parent inset.
    if (!b || a.outer || b.outer) {
      if (left && (!b || right)) {
        return true;
      }
      const toward = a.outer ? this.goals[0]! : goal;
      const paths = strips(a.outer && b ? b : a, undefined, toward, this.blocked);
      for (const path of paths) {
        this.include(parent, path);
        // The last room may open onto more than one side of the
        // parent. Compare those exits before following its full rim.
        const last = path.at(-1);
        if (last) {
          this.rim(parent, last.tile, true);
        }
      }
      // The first exit can be on the far side of a large obstacle.
      // Compare an inward walk from the actual exterior entrance.
      if (paths.length && b && this.blocked.size) {
        const back = a.outer
          ? diagonal(a, b, goal, this.blocked, probes)
          : diagonal(b, a, this.goals[0]!, this.blocked, probes);
        if (back) {
          this.include(parent, back);
        }
      }
      return paths.length > 0;
    }

    // A common free side already connects the endpoints. When an
    // addressed room blocks progress, different exposed sides also
    // give a way around it without walking an unrelated row.
    const connected = this.blocked.size ? left !== 0 && right !== 0 : (left & right) !== 0;
    const budget = connected ? probes : Infinity;
    const paths = strips(a, b, goal, this.blocked, budget, this.goals[0]);
    const first = paths[0];
    if (!first) {
      return connected;
    }
    for (const path of paths) {
      this.include(parent, path);
    }
    // A final step on a competing walk does not enlarge the exit probes.
    const limit = first.length;
    if (limit > 1 && (this.shift || first.some((step) => step.face.contact?.portal))) {
      // A straight run along the rim can avoid two bends per door.
      // Bound both approaches by the length of an actual connection.
      const forward = diagonal(a, b, goal, this.blocked, limit);
      if (forward) {
        this.include(parent, forward);
      }
      if (limit > 2 || this.shift) {
        const back = diagonal(b, a, this.goals[0]!, this.blocked, limit);
        if (back) {
          this.include(parent, back);
        }
      }
      for (const side of sides) {
        const start = exit(a, side, this.goals[0]!, this.blocked, limit);
        if (!start) {
          continue;
        }
        const end = exit(b, side, this.goals[1]!, this.blocked, limit);
        if (end) {
          this.include(parent, start);
          this.include(parent, end);
        }
      }
    }
    return true;
  }

  // A short room can face the rim through the empty remainder of a
  // shelf. Only open a pocket as an alternative if it really leads out.
  private rim(parent: Region, tile: Tile, direct = false): number {
    if (tile.outer) {
      return (1 << sides.length) - 1;
    }
    let mask = 0;
    for (let i = 0; i < sides.length; i++) {
      const list = tile.sides[sides[i]!];
      for (let j = 0; j < Math.min(2, list.length); j++) {
        const face = (j === 0 ? list[0] : list.at(-1))!;
        if (face.to.outer || (!direct && !face.to.region && this.rim(parent, face.to, true))) {
          this.passage(parent, tile, face);
          mask |= 1 << i;
        }
      }
    }
    return mask;
  }

  private include(parent: Region, path: Step[]) {
    // An excursion between two exterior tiles is covered by the same
    // connected parent inset, even if the row ends differ.
    const first = path.findIndex((step) => step.tile.outer);
    const last = path.findLastIndex((step) => step.face.to.outer);
    for (let i = 0; i < path.length; i++) {
      if (first >= 0 && first <= i && i <= last) {
        continue;
      }
      const { tile, face } = path[i]!;
      this.passage(parent, tile, face);
    }
  }
  private entrance(parent: Region, r: Region, end: End, other: Point): Space | undefined {
    const t = r.tile;
    if (!end.container || end.region.u !== r.u || end.region.v !== r.v) {
      if (t) {
        return t;
      }
      this.separated(parent, r, end);
      return r;
    }
    const side = end.side;
    const box = this.local(r.box);
    const pos = wall(box, side) + sign(side) * 0.5;
    if (!t) {
      const field = this.room(parent);
      this.shelf(field, this.local(parent.box), box);
      if (!attach(end, field, side, pos)) {
        return;
      }
      return r;
    }
    const face = t.ports.get(end.port);
    if (!face || unavailable(this.blocked, face)) {
      return;
    }
    const f = this.tile(face.to, parent);
    const axis = axisOf(side);
    const key = across(axis);
    const along = end.vertex.point[key];
    const next = this.local(face.to.box);
    extend(f, next, key, pos, along);
    const inset = Math.min(along - next[key], far(next, key) - along);
    if (!face.contact?.portal && inset > 0 && inset < 1) {
      // The first unit within the corner is clear. Let the two normals
      // meet there, even when the bend is short of the half-cell inset.
      const distance = sign(side) * (other[axis] - end.vertex.point[axis]);
      f.approach(axis, end.vertex, distance > 0.5 && distance < 1 ? other[axis] : pos);
      return face.to;
    }
    if (!attach(end, f, side, pos, face.contact)) {
      return;
    }
    return face.to;
  }

  build(paths: Region[][], lca: Region): boolean {
    const incoming: Space[] = [];
    for (let i = 0; i < 2; i++) {
      const end = this.ends[i]!;
      const path = paths[i]!;
      if (!end.container) {
        const field = this.room(path[0] ?? lca);
        this.shelf(field, this.local(end.region.box), end.box, end);
        const at = wall(end.box, end.side) + sign(end.side) * 0.5;
        if (!attach(end, field, end.side, at)) {
          return false;
        }
      } else if (!path.length) {
        if (!end.temporary || !attach(end, this.room(lca), 'vMin', this.local(lca.box).v + 0.5)) {
          return false;
        }
      }
      for (let j = 0; j < path.length; j++) {
        if (j > 0 || !end.container) {
          j = this.run(path, j);
        }
        const parent = path[j + 1] ?? lca;
        const item = this.entrance(parent, path[j]!, end, this.points[1 - i]!);
        if (!item) {
          return false;
        }
        if (parent === lca) {
          incoming.push(item);
        } else if ('sides' in item && !this.contact(parent, item, undefined, this.goals[1 - i]!)) {
          return false;
        }
      }
    }
    const [a, b] = incoming;
    if (a && 'sides' in a) {
      if (!this.contact(lca, a, b as Tile | undefined, this.goals[1]!)) {
        return false;
      }
    } else if (a && b) {
      this.bridge(lca, this.local(a.box), this.local(b.box), true);
    } else if (!a && !this.ends.some((e) => e.container)) {
      this.bridge(lca, this.ends[0]!.box, this.ends[1]!.box, false);
    }
    for (const d of this.doors) {
      this.open(d);
    }

    if (this.strips) {
      for (const strip of this.strips) {
        this.extendStrip(strip);
      }
    }
    for (const f of this.fields.values()) {
      f.compile();
    }
    return true;
  }

  private open(d: Passage) {
    const { low, high, from, to, axis, start, end, contact, outside } = d;
    const used: number[] = [];
    const cross = (at: number) => {
      if (at <= low || at >= high || used.includes(at)) {
        return;
      }
      used.push(at);
      join(from, to, axis, start, end, at, contact, outside);
    };
    if (contact?.portal) {
      const mid = low + (high - low) / 2;
      if (mid - low === (high - low) / 2) {
        cross(mid);
      }
      return;
    }
    const other = across(axis);
    cross(low + 0.5);
    cross(high - 0.5);
    for (const p of this.points) {
      cross(p[other]);
    }
    for (const field of [from, to]) {
      for (const line of field[axis]) {
        cross(line.fixed);
      }
    }
  }
}
