import { expect, it } from 'vitest';
import { layoutGraph, packScene, type Edge, type LayoutGraph } from '../src/layout.js';
import { prepareGraph } from '../src/layout/graph.js';
import { encodeEdges } from '../src/layout/edges.js';
import { drain } from '../src/layout/steps.js';
import { localLinks, weightedOrder } from '../src/layout/weighted-order.js';

type Link = readonly [from: number, to: number, weight?: number];

function leaf(n: number, links: Link[]): LayoutGraph {
  return {
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: n }, (_, i) => ({ id: String(i), containerId: 'root' })),
    landmarks: [],
    edges: links.map(([a, b, weight], i): Edge => ({
      id: 'e' + (i + 1),
      source: { entityId: String(a) },
      target: { entityId: String(b) },
      directed: true,
      ...(weight === undefined ? {} : { weight }),
    })),
  };
}

// Slow independent reference: sum all original edges for each remaining
// candidate. The lowest unused rank starts a new path when none is linked.
function reference(ids: number[], links: Link[]): number[] {
  const available = new Set(ids);
  const walk: number[] = [];
  while (available.size) {
    const current = walk.at(-1);
    let next = -1;
    let best = -1;
    for (const candidate of available) {
      let total = 0;
      for (const [a, b, w = 1] of links) {
        if ((a === current && b === candidate) || (a === candidate && b === current)) {
          total += w;
        }
      }
      if (total > best) {
        next = candidate;
        best = total;
      }
    }
    walk.push(next);
    available.delete(next);
  }
  return walk;
}

function order(graph: LayoutGraph): number[] {
  const edges = drain(encodeEdges(graph));
  const { order, owners } = drain(prepareGraph({ ...graph, edges }));
  drain(weightedOrder(order, drain(localLinks(owners, edges))));
  const rows = [...graph.nodes, ...graph.landmarks];
  return order[0]!.members.map((rank) => Number(rows[rank]!.id));
}

function fork(weak: number): LayoutGraph {
  return leaf(
    16,
    Array.from({ length: 15 }, (_, i) => [
      Math.max(0, i - 1),
      i + 1,
      i + 1 === weak || i === weak ? 1 : 10,
    ]),
  );
}

it('combines parallel links in both directions and breaks ties by source rank', () => {
  expect(
    order(
      leaf(5, [
        [0, 2, 1.5],
        [1, 0, 1],
        [0, 1, 1],
        [2, 0, 0.5],
      ]),
    ),
  ).toEqual([0, 1, 2, 3, 4]);
  expect(
    order(
      leaf(5, [
        [0, 2, 1.5],
        [1, 0, 1],
        [0, 1, 1],
        [2, 0, 0.75],
      ]),
    ),
  ).toEqual([0, 2, 1, 3, 4]);
});

it.each([8, 9, 16, 25, 37, 66])('matches exhaustive candidate scoring on %i vertices', (n) => {
  const ids = Array.from({ length: n }, (_, i) => i);
  const links: Link[] = [
    [0, n - 1, 512.25],
    [0, n - 1, 0.5],
    [n - 1, 0],
    [1, 1, 1024],
    [0, 2, 0],
    ...ids.map((i): Link => [i, (i * 7 + 3) % n, [0.25, 1, 0, 512, 1.5][i % 5]!]),
    ...ids.filter((i) => i % 3 === 0).map((i): Link => [i, 0]),
  ];
  for (const edges of [
    [],
    links,
    links.slice(0, 7),
    ids
      .slice(1)
      .reverse()
      .map((i): Link => [0, i]),
  ]) {
    const expected = reference(ids, edges);
    expect(order(leaf(n, edges))).toEqual(expected);
    expect(
      order(
        leaf(
          n,
          edges.map(([a, b, w]): Link => (w === undefined ? [b, a] : [b, a, w])),
        ),
      ),
    ).toEqual(expected);
  }
});

it('ignores external, container, self and zero links during traversal and slot assignment', () => {
  const base = fork(6);
  const extra: Edge[] = ['root', 'outside', '0', '15'].map((entityId, i) => ({
    id: 'extra' + i,
    source: { entityId: '0' },
    target: { entityId },
    directed: false,
    weight: i === 3 ? 0 : 10000,
  }));
  const mixed = {
    containers: [...base.containers, { id: 'child', parentId: 'root' }],
    nodes: [...base.nodes.slice(0, -1), { id: 'outside', containerId: 'child' }],
    landmarks: [{ id: '15', kind: 'marker', containerId: 'root', footprint: [3, 2] as const }],
    edges: [...extra, ...base.edges],
  };
  expect(order(mixed)).toEqual(order(base));
  const { scene } = layoutGraph(mixed);
  expect(scene.placements).toEqual(layoutGraph({ ...mixed, edges: base.edges }).scene.placements);
  expect(packScene(scene).edges).toEqual(mixed.edges);
});

it.each([2, 10])('rejects overflow on %i vertices', (n) => {
  expect(() =>
    order(
      leaf(n, [
        [0, 1, Number.MAX_VALUE],
        [1, 0, Number.MAX_VALUE],
      ]),
    ),
  ).toThrow('weight');
});

it('changes physical slots by weight alone without reordering any table', () => {
  const a = leaf(7, [
    [0, 1, 3],
    [0, 6, 2],
    [0, 2, 1],
  ]);
  const b = leaf(7, [
    [0, 1, 1],
    [0, 6, 2],
    [0, 2, 1],
  ]);
  const first = layoutGraph(a),
    second = layoutGraph(b);
  expect(layoutGraph(a)).toEqual(first);
  expect(first.leaves).toEqual(second.leaves);
  expect(first.leaves[0]).toMatchObject({
    spanU: 7,
    spanV: 7,
    grid: { columns: 3, rows: 3, occupied: 7 },
  });
  for (const [input, layout, neighbor] of [
    [a, first, 1],
    [b, second, 6],
  ] as const) {
    const { placements, edges, nodes } = layout.scene;
    expect(nodes).toEqual(input.nodes);
    expect(edges).toEqual(input.edges);
    expect(packScene(layout.scene).edges).toEqual(input.edges);
    expect(placements.map((p) => p.entityId)).toEqual(nodes.map((n) => n.id));
    expect(placements[0]).toMatchObject({ u: 1, v: 1 });
    expect(placements[neighbor]).toMatchObject({ u: 3, v: 1 });
  }
});

it('starts a new walk after decimal-weight edges without carrying residual scores', () => {
  const links: Link[] = [
    ...Array.from({ length: 9 }, (_, i): Link => [0, i + 1, 0.1]),
    [10, 11, 2],
    ...Array.from({ length: 13 }, (_, i): Link => [Math.max(12, i + 11), i + 13, 1]),
  ];
  const graph = leaf(26, links);
  const expected = reference(
    graph.nodes.map((_, i) => i),
    links,
  );
  expect(order(graph)).toEqual(expected);
  expect(expected.slice(10, 14)).toEqual([10, 11, 12, 13]);
});
