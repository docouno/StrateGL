import { check } from '../guards.js';
import type { DiagramEnd, DiagramLayout, DiagramStep } from './diagram-model.js';
import type { Point, Port } from './model.js';
import { unique } from './validation.js';

interface Junction {
  rays: number;
  groups: number[];
  owner?: DiagramStep;
  port?: Port;
  arrow?: boolean;
}

interface Link {
  readonly from: Junction;
  readonly to: Junction;
  readonly ray: number;
}

export interface DiagramTopology {
  readonly links: readonly Link[];
  readonly paths: ReadonlyMap<string, readonly number[]>;
  readonly arrows: ReadonlySet<number>;
}

// At most four axial rays meet at a point. Only consecutive pieces of an
// authored path can join two rays. Coincident endpoints alone cannot.
const sides = { uMin: 1, uMax: 2, vMin: 4, vMax: 8 };

function join(joint: Junction, pair: number): void {
  const groups = joint.groups;
  for (let i = groups.length - 1; i >= 0; i--) {
    if (groups[i]! & pair) {
      pair |= groups[i]!;
      groups.splice(i, 1);
    }
  }
  groups.push(pair);
}

export function connectDiagram(layout: DiagramLayout): DiagramTopology {
  const { containerId, steps, segments, connections } = layout;
  const owners = new Map<string, DiagramStep>();
  const ports = new Map<DiagramStep, Map<string, Port>>();
  for (const step of steps) {
    check(step.id !== containerId, `Step conflicts with container ${containerId}`);
    unique(owners, step.id, step, 'step');
    ports.set(step, new Map(step.ports.map((p) => [p.id, p])));
  }

  const joints = new Map<string, Junction>();
  function attach(point: Point, ray: number, id: string): Junction {
    const key = `${point.u},${point.v}`;
    let joint = joints.get(key);
    if (!joint) {
      joint = { rays: 0, groups: [] };
      joints.set(key, joint);
    }
    check((joint.rays & ray) === 0, `Overlapping segment ${id}`);
    joint.rays |= ray;
    return joint;
  }

  const indices = new Map<string, number>();
  const links = segments.map(({ id, from, to }, i) => {
    unique(indices, id, i, 'segment');
    check((from.u === to.u) !== (from.v === to.v), `Expected nonzero axial segment ${id}`);
    const ray =
      from.u === to.u
        ? to.v > from.v
          ? sides.vMax
          : sides.vMin
        : to.u > from.u
          ? sides.uMax
          : sides.uMin;
    const opposite = ray <= 2 ? 3 ^ ray : 12 ^ ray;
    return { from: attach(from, ray, id), to: attach(to, opposite, id), ray, opposite };
  });

  function bind(ref: DiagramEnd, joint: Junction, point: Point, ray: number, id: string) {
    const owner = owners.get(ref.entityId);
    const port = owner && ports.get(owner)!.get(ref.portId);
    check(
      owner !== undefined && port !== undefined,
      `Unknown port ${ref.entityId}/${ref.portId} of ${id}`,
    );
    check(
      owner.u + port.u === point.u && owner.v + port.v === point.v && sides[port.side] === ray,
      `Wrong endpoint or side at ${owner.id}/${port.id} of ${id}`,
    );
    check(
      joint.rays === ray && (!joint.port || joint.port === port),
      `Ambiguous endpoint of ${id}`,
    );
    joint.owner = owner;
    joint.port = port;
  }

  const paths = new Map<string, number[]>();
  const arrows = new Set<number>();
  const uses = new Uint32Array(segments.length);
  for (const connection of connections) {
    const { id, directed, source, target } = connection;
    const visited = new Set<Junction>();
    const path: number[] = [];
    unique(paths, id, path, 'connection');
    for (const name of connection.segments) {
      const index = indices.get(name);
      check(index !== undefined, `Unknown segment ${name} of ${id}`);
      const { from, to, ray } = links[index]!;
      if (!path.length) {
        bind(source, from, segments[index]!.from, ray, id);
        visited.add(from);
      } else {
        const previous = links[path[path.length - 1]!]!;
        check(previous.to === from, `Discontinuity at ${name} of ${id}`);
        join(from, previous.opposite | ray);
      }
      check(!visited.has(to), `Loop at ${name} of ${id}`);
      visited.add(to);
      uses[index]!++;
      path.push(index);
    }
    const last = path[path.length - 1]!;
    const { to, opposite } = links[last]!;
    bind(target, to, segments[last]!.to, opposite, id);
    check(to.arrow === undefined || to.arrow === directed, `Inconsistent marker at end of ${id}`);
    to.arrow = directed;
    if (directed) {
      arrows.add(last);
    }
  }
  for (const { id, exit } of connections) {
    if (exit) {
      check(uses[paths.get(id)![0]!] === 1, `Shared first segment of labeled exit ${id}`);
    }
  }
  for (let i = 0; i < links.length; i++) {
    const { from, to } = links[i]!;
    const id = segments[i]!.id;
    check(uses[i] !== 0, `Unused segment ${id}`);
    check(from.groups.length <= 1 && to.groups.length <= 1, `Independent paths meet at ${id}`);
  }
  return { links, paths, arrows };
}
