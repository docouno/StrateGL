import {
  layoutDiagram,
  type DiagramConnection,
  type DiagramSegment,
  type DiagramStep,
  type Footprint,
  type LayoutStrategy,
  type Port,
} from 'strategl/layout';
import { parseFlowchart, type Flowchart } from './mermaid-source.js';
import { paddedMeasure, port } from './plan-geometry.js';

type PlacedStep = Omit<DiagramStep, 'ports'> & { ports: Port[] };

const placeFlowchart: LayoutStrategy<{ graph: Flowchart; containerId: string }> = (
  { graph, containerId },
  { measure },
) => {
  const {
    prefix,
    decision,
    branches: [left, right],
    tail,
  } = graph;
  const padded = paddedMeasure(measure);
  const sizes = new Map<string, Footprint>();
  for (const { id, text, shape } of graph.steps.values()) {
    const [w, h] = padded(text);
    sizes.set(id, shape === 'diamond' ? [2 * w, 2 * h] : [Math.max(3, w), Math.max(1, h)]);
  }
  const labels = new Map(graph.branches.map(({ exit }) => [exit.id, padded(exit.label)]));
  const radius = sizes.get(decision)![0] / 2;
  const distance =
    0.5 +
    Math.max(
      ...[...left.steps, ...right.steps].map((id) => sizes.get(id)![0] / 2),
      ...[...labels.values()].map(([width]) => radius + width),
    );

  const placed = new Map<string, PlacedStep>();
  let top = 0;
  function layer(ids: [string | undefined, number][]) {
    const height = Math.max(...ids.map(([id]) => (id ? sizes.get(id)![1] : 0)));
    for (const [id, center] of ids) {
      if (!id) {
        continue;
      }
      const { text, shape } = graph.steps.get(id)!;
      const footprint = sizes.get(id)!;
      const [w, h] = footprint;
      placed.set(id, {
        id,
        text,
        shape,
        footprint,
        ports: [],
        u: center - w / 2,
        v: top + (height - h) / 2,
      });
    }
    top += height + 1;
  }
  for (const id of [...prefix, decision]) {
    layer([[id, 0]]);
  }
  // The join follows the longer chain. Empty slots stay on their own side.
  for (let i = 0; i < Math.max(left.steps.length, right.steps.length); i++) {
    layer([
      [left.steps[i], -distance],
      [right.steps[i], distance],
    ]);
  }
  for (const id of tail) {
    layer([[id, 0]]);
  }

  const steps = [...placed.values()];
  const segments: DiagramSegment[] = [];
  // Keep the entire sheet stable when unrelated definitions move in the source.
  const order = new Map(steps.map(({ id }, index) => [id, index]));
  const edges = graph.edges.toSorted((a, b) => order.get(a.from)! - order.get(b.from)!);
  const connections = edges.map((edge): DiagramConnection => {
    const source = placed.get(edge.from)!;
    const target = placed.get(edge.to)!;
    const [width, height] = source.footprint;
    const fork = edge.from === decision;
    const join = edge.to === tail[0];
    const onLeft = fork ? edge.id === left.exit.id : edge.from === left.steps.at(-1);
    const out = fork
      ? onLeft
        ? port('left', 'uMin', 0, height / 2)
        : port('right', 'uMax', width, height / 2)
      : port('out', 'vMax', width / 2, height);
    const inlet = join
      ? port(onLeft ? 'left' : 'right', 'vMin', target.footprint[0] / 2 + (onLeft ? -0.5 : 0.5), 0)
      : port('in', 'vMin', target.footprint[0] / 2, 0);
    source.ports.push(out);
    target.ports.push(inlet);
    const start = { u: source.u + out.u, v: source.v + out.v };
    const end = { u: target.u + inlet.u, v: target.v };
    const points = [start];
    if (fork) {
      points.push({ u: end.u, v: start.v });
    } else if (join) {
      const v = end.v - 0.5;
      points.push({ u: start.u, v }, { u: end.u, v });
    }
    points.push(end);
    const path: string[] = [];
    for (let i = 1; i < points.length; i++) {
      const id = edge.id + ':' + i;
      path.push(id);
      segments.push({ id, from: points[i - 1]!, to: points[i]! });
    }
    return {
      id: edge.id,
      directed: true,
      source: { entityId: edge.from, portId: out.id },
      target: { entityId: edge.to, portId: inlet.id },
      segments: path,
      ...(edge.label && {
        exit: {
          text: edge.label,
          u: (start.u + end.u) / 2,
          v: start.v - labels.get(edge.id)![1] / 2 - 0.25,
        },
      }),
    };
  });
  return { containerId, steps, segments, connections };
};

export function mermaidPlan(text: string, revision: number) {
  const graph = parseFlowchart(text);
  const diagram = layoutDiagram({ graph, containerId: 'mermaid:' + revision }, placeFlowchart, {
    geometryRevision: revision,
  });
  const [left, right] = graph.branches;
  return {
    kind: 'diagram' as const,
    preset: 'mermaid-flowchart' as const,
    text,
    revision,
    diagram,
    branches: [
      { step: left.exit.to, exit: left.exit.label },
      { step: right.exit.to, exit: right.exit.label },
    ] as const,
    paths: [left.path, right.path] as const,
  };
}

export type MermaidPlan = ReturnType<typeof mermaidPlan>;
