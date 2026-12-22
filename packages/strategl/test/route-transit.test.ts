import { expect, it } from 'vitest';
import {
  createEdgeRouter,
  layoutGraph,
  type LayoutGraph,
  type PlacementMode,
  type Point,
  type GraphLayout,
} from '../src/layout.js';
import { checkGeometry, metrics, reference } from './route-oracle.js';

const tight = { minFreeSlots: 0, reserveRatio: 0 };
const root = { id: 'root', parentId: null };
function rooms(count: number) {
  return Array.from({ length: count }, (_, i) => ({ id: 'c' + i, parentId: 'root' }));
}
function connect(from: string, to: string, portId = 'port') {
  const source = { entityId: from, portId };
  const target = { entityId: to, portId };
  return [
    { id: 'go', directed: true, weight: 0, source, target },
    { id: 'back', directed: true, weight: 0, source: target, target: source },
  ];
}

function chain(mode: PlacementMode, solid: boolean, v: number, count = 3) {
  const children = rooms(count * count);
  const graph: LayoutGraph = {
    containers: [root, ...children],
    landmarks: [],
    nodes: children.flatMap<LayoutGraph['nodes'][number]>(({ id: containerId }, i) =>
      i > 0 && i < count - 1 && !solid
        ? Array.from({ length: 4 }, (_, j) => ({ containerId, id: containerId + '-' + j }))
        : [
            {
              id: 'n' + i,
              containerId,
              footprint: [3, 3],
              ports: [{ id: 'port', side: i ? 'uMin' : 'uMax', u: i ? 0 : 3, v, z: 0 }],
            },
          ],
    ),
    edges: connect('n0', 'n' + (count - 1)),
  };
  return layoutGraph(graph, { ...tight, placementMode: () => mode });
}
function route(layout: GraphLayout, limit: readonly [number, number], small = true) {
  const router = createEdgeRouter(layout);
  let forward: readonly Point[] = [];
  for (const edge of layout.scene.edges) {
    const r = router.route(edge.id);
    if (r.status !== 'routed') {
      throw new Error('Unreachable ' + edge.id);
    }
    const p = r.route.points;
    if (small) {
      checkGeometry(layout, edge, p);
    }
    if (edge.id === 'go') {
      forward = p;
    } else {
      expect(p).toEqual(forward.toReversed());
    }
    const [length, bends] = metrics(p);
    expect(length, JSON.stringify(p)).toBeLessThanOrEqual(limit[0]);
    expect(bends).toBeLessThanOrEqual(limit[1]);
  }
  return forward;
}

it('reaches the next separated shelf from either diagonal without circling the row', () => {
  const children = rooms(9);
  for (const from of [0, 2]) {
    const graph: LayoutGraph = {
      containers: [root, ...children],
      landmarks: [],
      nodes: children.map(({ id: containerId }, i) => ({
        id: 'n' + i,
        containerId,
        ports: [{ id: 'port', side: 'vMin', u: 0.5, v: 0, z: 0 }],
      })),
      edges: connect('n' + from, 'n4'),
    };
    const layout = layoutGraph(graph, { ...tight, gap: 2, padding: 2 });
    const path = route(layout, [11, 4]);
    expect(path[0]).toEqual({ u: 3.5 + 5 * from, v: 3 });
    expect(path.at(-1)).toEqual({ u: 8.5, v: 8 });
  }
});

it.each(['continuous', 'docked'] as const)(
  'compares a %s transit through the middle room with the outside lane',
  (mode) => {
    for (const solid of [true, false]) {
      for (const middle of [true, false]) {
        const layout = chain(mode, solid, middle ? 1.5 : 0.5);
        const limit: [number, number] =
          middle && !solid ? [7, 0] : [middle || (solid && mode === 'docked') ? 11 : 9, 4];
        expect(reference(layout, layout.scene.edges[0]!)).toBe(limit[0] + limit[1]);
        const points = route(layout, limit);
        if (!middle && solid && mode === 'docked') {
          expect(points.some((p) => p.v === 1.5)).toBe(true);
        }
      }
    }
  },
);

it.each(['continuous', 'docked'] as const)(
  'checks a %s ray across 127 transitions, including reserves',
  (mode) => {
    const p = route(chain(mode, false, 1.5, 128), [632, 0], false);
    expect(p).toEqual([
      { u: 6, v: 4.5 },
      { u: 638, v: 4.5 },
    ]);
  },
);

it.each(['continuous', 'docked', 'separated'] as const)(
  'respects %s restrictions inside a transit room',
  (inner) => {
    const w = inner === 'separated' ? 8 : 6;
    const children = rooms(9);
    const graph: LayoutGraph = {
      containers: [
        root,
        ...children,
        { id: 'left', parentId: 'c1' },
        { id: 'right', parentId: 'c1' },
      ],
      nodes: [
        ...children.flatMap<LayoutGraph['nodes'][number]>(({ id: containerId }, i) =>
          i === 1
            ? []
            : [
                {
                  id: 'n' + i,
                  containerId,
                  footprint: [w, 5],
                  ports: [{ id: 'port', side: i ? 'uMin' : 'uMax', u: i ? 0 : w, v: 0.5, z: 0 }],
                },
              ],
        ),
        ...['left', 'right'].map((containerId) => ({
          id: 'node-' + containerId,
          containerId,
          footprint: [1, 3] as const,
        })),
      ],
      edges: connect('n0', 'n2'),
      landmarks: [],
    };
    for (const outer of ['continuous', 'docked'] as const) {
      const layout = layoutGraph(graph, {
        ...tight,
        placementMode: ({ id }) => (id === 'c1' ? inner : outer),
      });
      if (inner === 'separated') {
        expect(
          layout.leaves
            .filter((l) => l.logicalContainerId === 'left' || l.logicalContainerId === 'right')
            .map((l) => [l.u, l.v]),
        ).toEqual([
          [13, 3],
          [18, 3],
        ]);
      }
      route(
        layout,
        outer === 'docked' ? [w + 10, 8] : inner === 'continuous' ? [10, 0] : [w + 6, 4],
      );
    }
  },
);

it('checks negative controls and agrees with exhaustive enumeration on a tiny network', () => {
  const graph: LayoutGraph = {
    containers: [root],
    nodes: [
      { id: 'a', containerId: 'root' },
      { id: 'b', containerId: 'root' },
    ],
    landmarks: [],
    edges: [{ id: 'go', directed: true, source: { entityId: 'a' }, target: { entityId: 'b' } }],
  };
  const layout = layoutGraph(graph, tight);
  const edge = graph.edges[0]!;
  expect(reference(layout, edge, true)).toBe(5);
  expect(reference(layout, edge)).toBe(5);
  const steps = (...coords: [number, number][]) => coords.map(([u, v]) => ({ u, v }));
  expect(() =>
    checkGeometry(layout, edge, steps([1.5, 1], [1.5, 0.5], [1, 0.5], [3.5, 0.5], [3.5, 1])),
  ).toThrow('repeated axis');
  const walls = chain('docked', false, 0.5);
  expect(() =>
    checkGeometry(
      walls,
      walls.scene.edges[0]!,
      steps([6, 3.5], [6.5, 3.5], [6.5, 2.5], [12.5, 2.5], [12.5, 3.5], [13, 3.5]),
    ),
  ).toThrow('boundary crossing');
  const reserve = layoutGraph(graph, { ...tight, minFreeSlots: 2 });
  expect(() =>
    checkGeometry(
      reserve,
      edge,
      steps(
        [1.5, 1],
        [1.5, 0.5],
        [2.5, 0.5],
        [2.5, 3.5],
        [4.5, 3.5],
        [4.5, 0.5],
        [3.5, 0.5],
        [3.5, 1],
      ),
    ),
  ).toThrow('crosses obstacle');
});

it('compares both axis orders, a diagonal and a short return from the rim', () => {
  const children = rooms(81);
  const graph = {
    containers: [root, ...children],
    nodes: children.map(({ id: containerId }, i) => ({ id: 'n' + i, containerId })),
    landmarks: [],
    edges: [],
  };
  for (const [mode, from, to, length, bends] of [
    ['continuous', 'n0', 'n79', 46, 4],
    ['docked', 'n8', 'n10', 27, 4],
    ['docked', 'n19', 'n59', 25, 24],
  ] as const) {
    const edges = connect(from, to).map((e) => ({
      ...e,
      source: { entityId: e.source.entityId },
      target: { entityId: e.target.entityId },
    }));
    route(layoutGraph({ ...graph, edges }, { ...tight, placementMode: () => mode }), [
      length,
      bends,
    ]);
  }
});

it('preserves both endpoint normals on the short turn inside a unit grid', () => {
  const graph: LayoutGraph = {
    containers: [root],
    nodes: Array.from({ length: 4 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'root',
      ports: [
        {
          id: 'port',
          side: i === 1 ? 'vMax' : 'uMax',
          u: i === 1 ? 0.5 : 1,
          v: i === 1 ? 1 : 0.5,
          z: 0,
        },
      ],
    })),
    landmarks: [],
    edges: connect('n1', 'n3'),
  };
  route(layoutGraph(graph, tight), [3, 3]);
});

it('rejects a ray grazing a third footprint and admits the true corner ports', () => {
  const layout = chain('continuous', true, 0);
  const edge = layout.scene.edges[0]!;
  expect(() =>
    checkGeometry(layout, edge, [
      { u: 6, v: 3 },
      { u: 13, v: 3 },
    ]),
  ).toThrow('crosses obstacle');
  route(layout, [8, 4]);
  expect(reference(layout, edge)).toBe(12);
});

it('includes the integer door of an even wall in the independent search', () => {
  const children = rooms(2);
  const graph: LayoutGraph = {
    containers: [root, ...children],
    landmarks: [],
    nodes: children.map(({ id: containerId }, i) => ({
      id: 'n' + i,
      containerId,
      footprint: [1, 4],
      ports: [{ id: 'port', side: i ? 'uMin' : 'uMax', u: i ? 0 : 1, v: 1.5, z: 0 }],
    })),
    edges: connect('n0', 'n1'),
  };
  const layout = layoutGraph(graph, { ...tight, placementMode: () => 'docked' });
  expect(reference(layout, layout.scene.edges[0]!)).toBe(7);
  expect(metrics(route(layout, [3, 4]))).toEqual([3, 4]);
});
