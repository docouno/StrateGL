import type { Box } from './graph.js';
import type { LayoutContact, Point, Port } from './model.js';
import type { Region } from './route-index.js';
import {
  across,
  axisOf,
  far,
  sign,
  sides,
  strip,
  type Axis,
  type Face,
  type Side,
  type Step,
  locate,
  through,
  type Tile,
} from './route-contacts.js';
import type { Vertex } from './route-network.js';
import { Field, link } from './route-network.js';

export interface End {
  readonly vertex: Vertex;
  readonly side: Side;
  readonly port: Port | undefined;
  readonly box: Box;
  readonly container: boolean;
  readonly temporary: boolean;
  readonly region: Region;
}

type Space = Region | Tile;

const keys = ['u', 'v'] as const;
function lane(value: number) {
  return !Number.isInteger(value);
}
function wall(box: Box, side: Side) {
  const axis = axisOf(side);
  return sign(side) > 0 ? far(box, axis) : box[axis];
}

function ring(field: Field, box: Box, inset: number) {
  for (const axis of keys) {
    const other = across(axis);
    const min = box[axis] + inset,
      max = far(box, axis) - inset;
    const near = box[other] + inset,
      end = far(box, other) - inset;
    if (lane(near)) {
      field.lane(axis, near, min, max);
    }
    if (lane(end)) {
      field.lane(axis, end, min, max);
    }
  }
}

function shelf(field: Field, parent: Box, item: Box) {
  ring(field, item, -0.5);
  const above = item.v - 0.5;
  if (lane(above)) {
    field.lane('u', above, parent.u + 0.5, far(parent, 'u') - 0.5);
  }
}

function grid(field: Field, region: Region, at: Point) {
  const g = region.grid;
  if (!g) {
    return;
  }
  const rect = region.box;
  const top = g.v - 0.5;
  if (lane(top)) {
    field.lane('u', top, rect.u + 0.5, far(rect, 'u') - 0.5);
  }
  for (const axis of keys) {
    const other = across(axis);
    const start = g[other] - 0.5;
    const count = other === 'u' ? g.columns : g.rows;
    const i = Math.max(0, Math.min(count, Math.floor((at[other] - start) / 2)));
    for (let n = i; n <= Math.min(count, i + 1); n++) {
      const fixed = start + 2 * n;
      if (lane(fixed)) {
        field.lane(axis, fixed, axis === 'u' ? rect.u + 0.5 : top, far(rect, axis) - 0.5);
      }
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
  if (!lane(start) || !lane(end)) {
    return;
  }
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
  if (!lane(at)) {
    return false;
  }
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

export class Lanes {
  private readonly fields = new Map<Space, Field>();
  private readonly doors: Passage[] = [];
  private readonly opened = new Set<Face | LayoutContact>();
  private readonly blocked = new Set<Tile>();
  private readonly points: Point[];

  constructor(private readonly ends: readonly End[]) {
    this.points = ends.map((end) => end.vertex.point);
    for (const e of ends) {
      if (e.container && e.region.tile) {
        this.blocked.add(e.region.tile);
      }
    }
  }

  private room(r: Space) {
    let field = this.fields.get(r);
    if (field) {
      return field;
    }
    this.fields.set(r, (field = new Field()));
    ring(field, r.box, 0.5);
    if ('depth' in r && r.envelope) {
      ring(field, r.envelope, -0.5);
    }
    if ('depth' in r) {
      for (const p of this.points) {
        grid(field, r, p);
      }
    }
    return field;
  }

  private tile(t: Tile, parent: Region) {
    if (t.region) {
      return this.room(t.region);
    }
    if (!t.outer) {
      return this.room(t);
    }
    const field = this.room(parent);
    ring(field, t.box, 0.5);
    return field;
  }

  private passage(parent: Region, t: Tile, face: Face) {
    if (this.blocked.has(face.to) || this.opened.has(face.contact ?? face)) {
      return;
    }
    this.opened.add(face.contact ?? face);
    const from = this.tile(t, parent),
      to = this.tile(face.to, parent);
    const { contact, side, start: low, end: high } = face;
    const pos = wall(t.box, side);
    const axis = axisOf(side);
    const d = sign(side) * 0.5;
    if (!contact) {
      for (const at of [low, high]) {
        if (through(t, face, at)) {
          extend(from, t.box, across(axis), pos - d, at);
          extend(to, face.to.box, across(axis), pos + d, at);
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
      low,
      high,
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
    for (const side of clear) {
      const axis = axisOf(side),
        other = across(axis),
        d = sign(side) * 0.5;
      this.doors.push({
        from: this.room(first),
        to: this.room(outer),
        axis,
        start: wall(first.box, side) - d,
        end: wall(outer.box, side) - d,
        low: first.box[other],
        high: far(first.box, other),
      });
    }
    return last;
  }

  private separated(parent: Region, child: Region, end: End) {
    const field = this.room(parent);
    const { box } = child;
    shelf(field, parent.box, box);
    for (const side of sides) {
      const axis = axisOf(side),
        other = across(axis);
      const pos = wall(box, side),
        d = sign(side) * 0.5;
      // Continue the endpoint lane across a narrow margin. As in gap(),
      // a hidden sibling would need three units plus both clearances.
      const rim = wall(parent.box, side) - d;
      const edge = pos + d;
      const width = Math.abs(rim - edge);
      if (width > 0 && width < 4 && lane(rim) && lane(edge)) {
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
    if (!lane(start) || !lane(end) || start === end) {
      return;
    }
    if (axis === 'v') {
      // No intervening row fits in the gap. The lane above the next row
      // spans the whole parent, even for diagonally opposite endpoints.
      for (const u of [a.u + 0.5, far(a, 'u') - 0.5]) {
        if (lane(u)) {
          field.lane(axis, u, start, end);
        }
      }
    }
    const low = Math.max(a[other], b[other]),
      high = Math.min(far(a, other), far(b, other));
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
    const path = strip(a, b, goal, this.blocked);
    if (!path) {
      return false;
    }
    this.tile(a, parent);
    this.include(parent, path);
    if (b) {
      this.tile(b, parent);
      if (path.length > 1) {
        const alt = strip(a, b, goal, this.blocked, 'v', path.length);
        if (alt) {
          this.include(parent, alt);
        }
        // A straight run along the rim can avoid two bends per door.
        // Bound both approaches by the length of the connected strip.
        if (path.some((step) => step.face.contact?.portal)) {
          const diagonal = strip(
            a,
            b,
            goal,
            this.blocked,
            goal.v < a.box.v ? 'v' : 'u',
            path.length,
            true,
          );
          if (diagonal) {
            this.include(parent, diagonal);
          }
          if (path.length > 2) {
            const back = strip(
              b,
              a,
              this.points[0]!,
              this.blocked,
              this.points[0]!.v < b.box.v ? 'v' : 'u',
              path.length,
              true,
            );
            if (back) {
              this.include(parent, back);
            }
          }
          for (const side of sides) {
            const left = this.exit(a, side, this.points[0]!, path.length);
            if (!left) {
              continue;
            }
            const right = this.exit(b, side, this.points[1]!, path.length);
            if (right) {
              this.include(parent, left);
              this.include(parent, right);
            }
          }
        }
      }
    }
    // Compare leaving the shelf on an unshared boundary with travelling
    // through it. Only intervals at the ends of the side can face the rim.
    for (const t of b ? [a, b] : [a]) {
      for (const side of sides) {
        const list = t.sides[side];
        const first = list[0],
          last = list.at(-1);
        if (first?.to.outer) {
          this.passage(parent, t, first);
        }
        if (last !== first && last?.to.outer) {
          this.passage(parent, t, last);
        }
      }
    }
    return true;
  }

  private exit(tile: Tile, side: Side, point: Point, budget: number) {
    const steps: Step[] = [];
    const key = across(axisOf(side));
    while (!tile.outer) {
      if (!budget--) {
        return;
      }
      const list = tile.sides[side];
      const face = list[Math.min(locate(list, point[key]), list.length - 1)];
      if (!face || this.blocked.has(face.to)) {
        return;
      }
      steps.push({ tile, face });
      tile = face.to;
    }
    return steps;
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
    const pos = wall(r.box, side) + sign(side) * 0.5;
    if (!t) {
      const field = this.room(parent);
      shelf(field, parent.box, r.box);
      if (!attach(end, field, side, pos)) {
        return;
      }
      return r;
    }
    const face = t.ports.get(end.port);
    if (!face || this.blocked.has(face.to)) {
      return;
    }
    const f = this.tile(face.to, parent);
    const axis = axisOf(side);
    const key = across(axis);
    const along = end.vertex.point[key];
    extend(f, face.to.box, key, pos, along);
    const inset = Math.min(along - face.to.box[key], far(face.to.box, key) - along);
    if (!face.contact?.portal && inset > 0 && inset < 1 && lane(pos)) {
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
        shelf(field, end.region.box, end.box);
        if (!attach(end, field, end.side, wall(end.box, end.side) + sign(end.side) * 0.5)) {
          return false;
        }
      } else if (!path.length) {
        if (!end.temporary || !attach(end, this.room(lca), 'vMin', lca.v + 0.5)) {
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
        } else if ('sides' in item && !this.contact(parent, item, undefined, this.points[1 - i]!)) {
          return false;
        }
      }
    }
    const [a, b] = incoming;
    if (a && 'sides' in a) {
      if (!this.contact(lca, a, b as Tile | undefined, this.points[1]!)) {
        return false;
      }
    } else if (a && b) {
      this.bridge(lca, a.box, b.box, true);
    } else if (!a && !this.ends.some((e) => e.container)) {
      this.bridge(lca, this.ends[0]!.box, this.ends[1]!.box, false);
    }
    for (const d of this.doors) {
      this.open(d);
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
