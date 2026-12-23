import type { LayoutContact, Point } from './model.js';
import { across, type Axis } from './route-contacts.js';

interface Visit {
  readonly node: Vertex;
  readonly axis: Axis;
  readonly score: number;
  readonly turn: Point;
  readonly throughDoor: boolean;
  readonly bends: number;
  readonly outside: number;
  readonly previous: Visit | undefined;
  readonly contact: LayoutContact | undefined;
}

interface Link {
  readonly axis: Axis;
  readonly dest: Vertex;
  readonly contact: LayoutContact | undefined;
  readonly outside: boolean;
}

export class Vertex {
  readonly links: Link[] = [];
  horizontal?: Visit;
  vertical?: Visit;
  constructor(readonly point: Point) {}
}

export function link(a: Vertex, b: Vertex, contact?: LayoutContact, outside = false): void {
  if (a.point.u === b.point.u && a.point.v === b.point.v) {
    return;
  }
  const axis = a.point.u === b.point.u ? 'v' : 'u';
  a.links.push({ axis, dest: b, contact, outside });
  b.links.push({ axis, dest: a, contact, outside });
}

interface Lane {
  readonly fixed: number;
  min: number;
  max: number;
  readonly vertices: Vertex[];
}

function includes(line: Lane, value: number) {
  return line.min <= value && value <= line.max;
}

/** A local arrangement, bounded by two incoming physical branches and
 * the adjacent transitions. Intersect only lanes in this rectangle. */
export class Field {
  readonly u: Lane[] = [];
  readonly v: Lane[] = [];
  private readonly landings: Vertex[] = [];

  constructor(private readonly seams: Map<number, Map<number, Vertex>> | undefined) {}

  approach(axis: Axis, vertex: Vertex, normal: number): void {
    const start = vertex.point[axis];
    this[axis].push({
      fixed: vertex.point[across(axis)],
      min: Math.min(start, normal),
      max: Math.max(start, normal),
      vertices: [vertex],
    });
  }

  lane(axis: Axis, fixed: number, min: number, max: number): void {
    if (min > max) {
      return;
    }
    const list = this[axis];
    const vertices: Vertex[] = [];
    for (let i = list.length - 1; i >= 0; i--) {
      const other = list[i]!;
      if (other.fixed !== fixed || min > other.max || max < other.min) {
        continue;
      }
      if (other.min <= min && other.max >= max) {
        return;
      }
      min = Math.min(min, other.min);
      max = Math.max(max, other.max);
      vertices.push(...other.vertices);
      list.splice(i, 1);
    }
    list.push({ fixed, min, max, vertices });
  }

  private at(u: number, v: number) {
    // At an integral cut two empty tiles can reach the same landing.
    // Share that vertex without intersecting the rest of their lanes.
    if (this.seams && (Number.isInteger(u) || Number.isInteger(v))) {
      let column = this.seams.get(u);
      if (!column) {
        this.seams.set(u, (column = new Map<number, Vertex>()));
      }
      let node = column.get(v);
      if (!node) {
        column.set(v, (node = new Vertex({ u, v })));
      }
      return node;
    }
    for (const node of this.landings) {
      if (node.point.u === u && node.point.v === v) {
        return node;
      }
    }
    const node = new Vertex({ u, v });
    this.landings.push(node);
    return node;
  }

  // The landing is on a perpendicular lane, including the end of one.
  land(axis: Axis, normal: number, along: number): Vertex | undefined {
    const lines = this[across(axis)];
    for (const line of lines) {
      if (line.fixed === normal && includes(line, along)) {
        const node = axis === 'u' ? this.at(normal, along) : this.at(along, normal);
        line.vertices.push(node);
        return node;
      }
    }
  }

  compile(): void {
    for (const h of this.u) {
      for (const v of this.v) {
        if (includes(h, v.fixed) && includes(v, h.fixed)) {
          const node = this.at(v.fixed, h.fixed);
          h.vertices.push(node);
          v.vertices.push(node);
        }
      }
    }
    for (const key of ['u', 'v'] as const) {
      for (const { vertices } of this[key]) {
        for (let i = 1; i < vertices.length; i++) {
          const node = vertices[i]!;
          let j = i;
          while (j > 0 && vertices[j - 1]!.point[key] > node.point[key]) {
            vertices[j] = vertices[j - 1]!;
            j--;
          }
          vertices[j] = node;
        }
        for (let i = 1; i < vertices.length; i++) {
          link(vertices[i - 1]!, vertices[i]!);
        }
      }
    }
  }
}

function better(a: Visit, b: Visit): boolean {
  return (
    (a.score - b.score ||
      a.bends - b.bends ||
      a.outside - b.outside ||
      a.turn.u - b.turn.u ||
      a.turn.v - b.turn.v) < 0
  );
}

// A monotone radix heap. Scores are finite and nonnegative, so their
// binary64 bit patterns compare in the same order. Redistributing a bin
// strictly decreases the highest differing bit of every item in it.
class Queue {
  private readonly word = new DataView(new ArrayBuffer(8));
  private readonly bins: Visit[][] = [];
  private high = 0;
  private low = 0;
  private ready: Visit[] = [];
  size = 0;

  add(visit: Visit) {
    this.word.setFloat64(0, visit.score);
    const high = this.word.getUint32(0) ^ this.high;
    const bin = high ? 64 - Math.clz32(high) : 32 - Math.clz32(this.word.getUint32(4) ^ this.low);
    if (bin === 0) {
      this.ready.push(visit);
    } else {
      (this.bins[bin] ??= []).push(visit);
    }
    this.size++;
  }

  remove() {
    if (!this.ready.length) {
      let index = 1;
      while (!this.bins[index]?.length) {
        index++;
      }
      const items = this.bins[index]!;
      let min = Infinity;
      for (const item of items) {
        min = Math.min(min, item.score);
      }
      this.word.setFloat64(0, min);
      this.high = this.word.getUint32(0);
      this.low = this.word.getUint32(4);
      this.size -= items.length;
      for (const item of items) {
        this.add(item);
      }
      items.length = 0;
    }
    this.size--;
    return this.ready.pop()!;
  }
}

function key(axis: Axis) {
  return axis === 'u' ? 'horizontal' : 'vertical';
}

export interface Terminal {
  readonly vertex: Vertex;
  readonly roundedToPortal: boolean;
}

/** Settle one state per point and arrival axis. Run backwards so equal
 * suffixes can be resolved by their first different turn. */
export function solve(
  start: Terminal,
  end: Terminal,
  valid?: (a: Point, b: Point, axis: Axis) => boolean,
): Visit | undefined {
  const source = start.vertex,
    target = end.vertex;
  const pending = new Queue();
  const first: Visit = {
    node: target,
    turn: target.point,
    throughDoor: false,
    axis: 'u',
    score: 0,
    bends: 0,
    outside: 0,
    previous: undefined,
    contact: undefined,
  };
  pending.add(first);
  while (pending.size) {
    const current = pending.remove();
    const { node } = current;
    if (current !== first && node[key(current.axis)] !== current) {
      continue;
    }
    if (node === source) {
      return current;
    }
    for (const { dest, axis, contact, outside } of node.links) {
      if (dest === target || dest === current.previous?.node) {
        continue;
      }
      const bend = Number(current !== first && current.axis !== axis);
      const throughDoor = !!contact?.portal || (!bend && current.throughDoor);
      if (throughDoor && end.roundedToPortal && !bend && current.bends === 0) {
        continue;
      }
      // Disallow the same projection at the first landing, before a
      // straight arrival can suppress the legal perpendicular approach.
      if (
        throughDoor &&
        start.roundedToPortal &&
        dest.links.some((next) => next.dest === source && next.axis === axis)
      ) {
        continue;
      }
      const score = current.score + Math.abs(node.point[axis] - dest.point[axis]) + bend;
      const k = key(axis);
      const old = dest[k];
      if (old && old.score < score) {
        continue;
      }
      const other = axis === 'u' ? dest.vertical : dest.horizontal;
      if (other && other.score + 1 < score) {
        continue;
      }
      const turn = bend ? node.point : current.turn;
      if (valid && !valid(turn, dest.point, axis)) {
        continue;
      }
      const next: Visit = {
        node: dest,
        axis,
        score,
        turn,
        throughDoor,
        bends: current.bends + bend,
        outside: current.outside + Number(outside),
        previous: current,
        contact,
      };
      if (old && !better(next, old)) {
        continue;
      }
      dest[k] = next;
      pending.add(next);
    }
  }
}

export function unfold(start: Visit, doors?: LayoutContact[]): Point[] {
  const points = [start.node.point];
  for (let step: Visit | undefined = start; step?.previous; step = step.previous) {
    if (step.contact?.portal) {
      doors?.push(step.contact);
    }
    const next = step.previous;
    if (!next.previous || next.axis !== step.axis) {
      points.push(next.node.point);
    }
  }
  return points;
}
