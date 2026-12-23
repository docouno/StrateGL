import { expect, it } from 'vitest';
import {
  createEdgeRouter,
  layoutGraph,
  type LayoutGraph,
  type PlacementMode,
  type Point,
  type Port,
  type GraphLayout,
} from '../src/layout.js';
import { prepareRouteIndex } from '../src/layout/route-index.js';
import { routeEdgePath } from '../src/layout/edge-router.js';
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

it.each(['continuous', 'docked'] as const)(
  'uses a clear lane between large footprints in the middle %s room',
  (mode) => {
    for (const horizontal of [false, true]) {
      const children = rooms(horizontal ? 3 : 9);
      const width = horizontal ? 3 : 1;
      const face = (outward: boolean): Port =>
        horizontal
          ? { id: 'port', side: outward ? 'vMax' : 'vMin', u: 2, v: outward ? 3 : 0, z: 0 }
          : { id: 'port', side: outward ? 'uMax' : 'uMin', u: outward ? 1 : 0, v: 2, z: 0 };
      for (const first of [0, 1]) {
        for (const last of [0, 1]) {
          const graph: LayoutGraph = {
            containers: [root, ...children],
            landmarks: [],
            nodes: children.flatMap(({ id: containerId }) =>
              [0, 1].map((j) => ({
                id: containerId + '-' + j,
                containerId,
                footprint: [width, 3] as const,
                ports: [face(j === 0)],
              })),
            ),
            edges: connect('c0-' + first, (horizontal ? 'c2-' : 'c6-') + last),
          };
          for (const offset of [0, 2 ** 52]) {
            const origin = horizontal ? { u: offset, v: 0 } : { u: 0, v: offset };
            const layout = layoutGraph(graph, { ...tight, placementMode: () => mode, origin });
            expect(metrics(route(layout, [11, 2]))).toEqual([11, 2]);
            const index = prepareRouteIndex(layout);
            const doors = routeEdgePath(index, 'go').doors;
            expect(doors).toHaveLength(mode === 'docked' ? 2 : 0);
            expect(routeEdgePath(index, 'back').doors).toEqual(doors.toReversed());
          }
          const middle = horizontal ? 'c1' : 'c3';
          const nodes = graph.nodes.filter((n) => n.containerId !== middle);
          nodes.push({ id: 'solid', containerId: middle, footprint: [3, horizontal ? 7 : 3] });
          const solid = layoutGraph({ ...graph, nodes }, { ...tight, placementMode: () => mode });
          expect(metrics(route(solid, [19, 6]))[0]).toBeGreaterThan(11);
        }
      }
    }
  },
);

it('probes just the rows and columns crossed by the lane in a large room', () => {
  const size = 16;
  const children = rooms(9);
  for (const horizontal of [true, false]) {
    const ports: Port[] = horizontal
      ? [{ id: 'port', side: 'vMax', u: 2, v: 3, z: 0 }]
      : [{ id: 'port', side: 'uMax', u: 3, v: 2, z: 0 }];
    const graph: LayoutGraph = {
      containers: [root, ...children],
      landmarks: [],
      nodes: children.flatMap(({ id: containerId }) =>
        Array.from({ length: size * size }, (_, i) => ({
          id: containerId + '-' + i,
          containerId,
          footprint: [3, 3] as const,
          ports,
        })),
      ),
      edges: connect('c0-0', horizontal ? 'c2-0' : 'c6-0'),
    };
    const layout = layoutGraph(graph, { ...tight, placementMode: () => 'continuous' });
    const index = prepareRouteIndex(layout);
    const rows = index.ends.get(horizontal ? 'c1-0' : 'c3-0')!.region.rows!;
    expect(rows).toHaveLength(size);
    const visited = new Set();
    for (const row of rows) {
      for (const item of row.items) {
        const box = item.box;
        Object.defineProperty(item, 'box', {
          get() {
            visited.add(item);
            return box;
          },
        });
      }
    }
    const result = routeEdgePath(index, 'go');
    expect(metrics(result.route!.points)).toEqual([2 * (4 * size + 1) + 1, 2]);
    // A binary search plus the following item in each intersected row.
    expect(visited.size).toBeLessThanOrEqual(size * (Math.log2(size) + 2));
  }
});

it('discards the doors of a clear ray whose reverse cut would disappear', () => {
  const children = rooms(9);
  const graph: LayoutGraph = {
    containers: [root, ...children],
    landmarks: [],
    nodes: children.flatMap(({ id: containerId }) =>
      [0, 1].map((i) => ({
        id: containerId + '-' + i,
        containerId,
        footprint: [17, 3] as const,
        ports: [
          {
            id: 'port',
            side: 'vMax' as const,
            u: containerId === 'c0' ? 12.999999999999998 : 8,
            v: 3,
            z: 0,
          },
        ],
      })),
    ),
    edges: connect('c2-0', 'c0-0'),
  };
  const layout = layoutGraph(graph, { ...tight, placementMode: () => 'docked' });
  const points = route(layout, [42, 6]);
  const start = points[0]!,
    end = points.at(-1)!;
  expect(() =>
    checkGeometry(layout, layout.scene.edges[0]!, [
      start,
      { u: start.u, v: 6.5 },
      { u: end.u, v: 6.5 },
      end,
    ]),
  ).toThrow('lost chunk cut');
  const index = prepareRouteIndex(layout);
  const go = routeEdgePath(index, 'go');
  expect(go.doors.map((d) => d.beforeId)).toEqual(['p:c1', 'p:c0']);
  expect(routeEdgePath(index, 'back').doors).toEqual(go.doors.toReversed());
});

it('retains the through route across opposite sides of a large field', () => {
  const size = 19;
  const children = rooms(size * size);
  const a = Math.floor(size / 2) * size;
  const graph: LayoutGraph = {
    containers: [root, ...children],
    landmarks: [],
    nodes: children.map(({ id: containerId }, i) => ({ id: 'n' + i, containerId })),
    edges: connect('n' + a, 'n' + (a + 2 * size - 1)).map((e) => ({
      ...e,
      source: { entityId: e.source.entityId },
      target: { entityId: e.target.entityId },
    })),
  };
  const layout = layoutGraph(graph, { ...tight, placementMode: () => 'continuous' });
  expect(metrics(route(layout, [3 * size + 1, 4]))).toEqual([3 * size + 1, 4]);
});

it.each(['continuous', 'docked'] as const)(
  'checks a single turn through two %s crossings from an object or a room',
  (mode) => {
    for (const horizontal of [true, false]) {
      const children = rooms(horizontal ? 3 : 9);
      const far = horizontal ? 'c2' : 'c6';
      for (const reverse of [false, true]) {
        const from = reverse ? far : 'c0',
          to = reverse ? 'c0' : far;
        const port = (room: boolean): Port =>
          horizontal
            ? {
                id: 'port',
                side: reverse ? 'uMin' : 'uMax',
                u: reverse ? 0 : room ? 5 : 3,
                v: room ? 4.5 : 3.5,
                z: 0,
              }
            : {
                id: 'port',
                side: reverse ? 'vMin' : 'vMax',
                v: reverse ? 0 : room ? 5 : 3,
                u: room ? 2.5 : 1.5,
                z: 0,
              };
        const target: Port = horizontal
          ? { id: 'port', side: 'vMax', u: 2, v: 3, z: 0 }
          : { id: 'port', side: 'uMax', u: 1, v: 2, z: 0 };
        for (const room of [true, false]) {
          const graph: LayoutGraph = {
            containers: [root, ...children.map((c) => ({ ...c, ports: [port(true)] }))],
            nodes: children.flatMap<LayoutGraph['nodes'][number]>(({ id: containerId }) =>
              containerId === from
                ? [
                    {
                      id: 'item',
                      containerId,
                      footprint: [3, horizontal ? 7 : 3],
                      ports: [port(false)],
                    },
                  ]
                : [0, 1].map((j) => ({
                    id: containerId + '-' + j,
                    containerId,
                    footprint: [horizontal ? 3 : 1, 3],
                    ports: [target],
                  })),
            ),
            landmarks: [],
            edges: connect(room ? from : 'item', to + '-0'),
          };
          for (const offset of [0, 2 ** 52]) {
            const layout = layoutGraph(graph, {
              ...tight,
              origin: horizontal ? { u: offset, v: 0 } : { u: 0, v: offset },
              placementMode: () => mode,
            });
            const limit: [number, number] = [9.5 - Number(room) + (reverse ? -1 : 0), 1];
            const points = route(layout, limit);
            expect(metrics(points)).toEqual(limit);
            const index = prepareRouteIndex(layout);
            const doors = routeEdgePath(index, 'go').doors;
            expect(doors).toHaveLength(mode === 'docked' ? 2 : 0);
            expect(routeEdgePath(index, 'back').doors).toEqual(doors.toReversed());
          }
        }
      }
    }
  },
);
it.each(['continuous', 'docked'] as const)(
  'uses an offset lane with longer approaches through %s rooms',
  (mode) => {
    const up = (u: number): Port => ({ id: 'port', side: 'vMin', u, v: 0, z: 0 });
    const down: Port = { id: 'port', side: 'vMax', u: 2, v: 3, z: 0 };
    for (const [w, h] of [
      [4, 3],
      [5, 3],
      [5, 2],
    ] as const) {
      if (mode === 'docked' && h !== 3) {
        continue;
      }
      const graph: LayoutGraph = {
        containers: [root, ...rooms(3)],
        nodes: [
          { id: 'a', containerId: 'c0', footprint: [1, 4] },
          { id: 'source', containerId: 'c0', footprint: [w, 2], ports: [up(3)] },
          { id: 'middle', containerId: 'c1', footprint: [w, h] },
          { id: 'lower', containerId: 'c1', footprint: [w, 6 - h] },
          ...(w === 4
            ? [
                { id: 'target', containerId: 'c2', footprint: [4, 3] as const, ports: [down] },
                { id: 'bottom', containerId: 'c2', footprint: [4, 3] as const },
              ]
            : [
                { id: 'x', containerId: 'c2', footprint: [2, 2] as const },
                { id: 'y', containerId: 'c2', footprint: [2, 5] as const },
                { id: 'target', containerId: 'c2', footprint: [5, 1] as const, ports: [up(1)] },
              ]),
        ],
        landmarks: [],
        edges: connect('source', 'target'),
      };
      for (const u of [0, 2 ** 52, -(2 ** 52) - 48]) {
        const layout = layoutGraph(graph, {
          ...tight,
          origin: { u, v: 0 },
          placementMode: () => mode,
        });
        const length = w === 4 ? 13 : 16 + 2 * (3 - h);
        const points = route(layout, [length, 2]);
        expect(metrics(points)).toEqual([length, 2]);
        const index = prepareRouteIndex(layout);
        const doors = routeEdgePath(index, 'go').doors;
        expect(doors).toHaveLength(mode === 'docked' ? 2 : 0);
        expect(routeEdgePath(index, 'back').doors).toEqual(doors.toReversed());
      }
    }
  },
);

it.each(['continuous', 'docked'] as const)(
  'uses an interior vertical lane through %s rooms from both sides',
  (mode) => {
    for (const right of [false, true]) {
      for (const opposed of [false, true]) {
        const children = rooms(9);
        const graph: LayoutGraph = {
          containers: [root, ...children],
          landmarks: [],
          edges: connect('start', 'end'),
          nodes: children.flatMap(({ id: containerId }, i) =>
            [0, 1].map((column) => {
              // The short site leaves the approach clear below it.
              const start = i === 0 && column === Number(!right);
              const end = i === 6 && column === Number(right === opposed);
              const width = i === 0 ? (start ? 2 : 4) : 3;
              const outward = i === 0 ? right : right !== opposed;
              const port: Port = {
                id: 'port',
                side: outward ? 'uMax' : 'uMin',
                u: outward ? width : 0,
                v: 6,
                z: 0,
              };
              return {
                id: start ? 'start' : end ? 'end' : containerId + '-' + column,
                containerId,
                footprint: [width, i === 0 && !start ? 2 : 13] as const,
                ports: start || end ? [port] : [],
              };
            }),
          ),
        };
        for (const v of [0, 2 ** 52, -(2 ** 52) - 128]) {
          const layout = layoutGraph(graph, {
            ...tight,
            origin: { u: 0, v },
            placementMode: () => mode,
          });
          const points = route(layout, [32, 2]);
          expect(metrics(points)).toEqual([32, 2]);
          expect(points[1]!.u).toBe(6.5);
        }
      }
    }
  },
);

it.each([5, 64])(
  'sweeps staggered gaps in %i rows without losing the only clear crossing',
  (count) => {
    const width = count + 3,
      height = 4 * count - 1;
    function site(
      room: number,
      id: string,
      u: number,
      v: number,
      port?: number,
    ): LayoutGraph['nodes'][number] {
      return {
        id,
        containerId: 'c' + room,
        footprint: [u, v],
        ports: port ? [{ id: 'port', side: 'vMin', u: port, v: 0, z: 0 }] : [],
      };
    }
    for (const name of ['A', 'Z']) {
      const graph: LayoutGraph = {
        containers: [root, ...rooms(4)],
        nodes: [
          site(0, 'left', 1, height - 3),
          site(0, name, width, 2, width - 1),
          ...[1, 2].flatMap((room) =>
            Array.from({ length: count }, (_, i) =>
              // Past the first row the right shelf moves down by a unit.
              // Its last row gives that unit back, keeping both walls aligned.
              site(
                room,
                's' + room + '-' + i,
                width,
                3 + (room === 1 ? 0 : Number(i === 1) - Number(i === count - 1)),
              ),
            ),
          ),
          site(3, 'short', 2, 1),
          site(3, 'right', width - 3, height - 3),
          site(3, 'C', width, 2, 1),
        ],
        edges: connect(name, 'C'),
        landmarks: [],
      };
      for (const u of [2 ** 52, -(2 ** 52) - 8 * count - 64]) {
        // With a one-unit outer margin there is no representable turn
        // along the rim. A wider one also admits an alternative.
        for (const padding of [1, 2]) {
          const layout = layoutGraph(graph, {
            ...tight,
            padding,
            origin: { u, v: 0 },
            placementMode: () => 'continuous',
          });
          const points = route(layout, [10 * count + 1, 6]);
          if (padding === 1 || count === 5) {
            expect(metrics(points)).toEqual([10 * count + 1, 2]);
            expect(points[1]!.v).toBe(padding + 4.5);
          } else {
            const [length, bends] = metrics(points);
            expect(length + bends).toBeLessThan(10 * count + 3);
          }
        }
      }
    }
  },
);

it.each(['u', 'v'] as const)(
  'reaches a free margin through another room after losing half steps on %s',
  (axis) => {
    for (const size of [3, 5]) {
      const children = rooms(size * size);
      for (const high of [false, true]) {
        const v = high ? 3 : 0;
        const port: Port =
          axis === 'u'
            ? { id: 'port', side: high ? 'vMax' : 'vMin', u: 2, v, z: 0 }
            : { id: 'port', side: high ? 'uMax' : 'uMin', u: v, v: 2, z: 0 };
        const graph: LayoutGraph = {
          containers: [root, ...children],
          nodes: children.map(({ id: containerId }, i) => ({
            id: 's' + i,
            containerId,
            footprint: [3, 3],
            ports: [port],
          })),
          edges: connect('s' + (axis === 'u' ? 1 : size), 's' + (size + 1)),
          landmarks: [],
        };
        for (const offset of [2 ** 52, -(2 ** 52) - 64]) {
          const layout = layoutGraph(graph, {
            ...tight,
            padding: size - 1,
            origin: { u: 0, v: 0, [axis]: offset },
            placementMode: () => 'continuous',
          });
          // A turn one unit beyond the row reaches both ports in at most
          // nine units on either side, five across and two half steps.
          const points = route(layout, [24, 4]);
          expect(
            points.some(
              (p) => p[axis] - offset < size - 1 || p[axis] - offset > size - 1 + size * 5,
            ),
          ).toBe(true);
        }
      }
    }
  },
);

it.each(['continuous', 'docked'] as const)(
  'turns onto a lane between two shelves across %s rooms',
  (mode) => {
    const side = (left: boolean): Port => ({
      id: 'port',
      side: left ? 'uMax' : 'uMin',
      u: left ? 1 : 0,
      v: 2.5,
      z: 0,
    });
    const top = (u: number): Port => ({ id: 'port', side: 'vMin', u, v: 0, z: 0 });
    function site(
      containerId: string,
      id: string,
      width: number,
      height: number,
      port?: Port,
    ): LayoutGraph['nodes'][number] {
      return { id, containerId, footprint: [width, height], ports: port ? [port] : [] };
    }
    for (const left of [false, true]) {
      for (const right of [false, true]) {
        const turns = Number(left) + Number(right);
        if (!turns) {
          continue;
        }
        for (const name of ['A', 'Z']) {
          const graph: LayoutGraph = {
            containers: [root, ...rooms(3)],
            nodes: [
              site('c0', left ? name : 'al', 1, 4, side(true)),
              site('c0', 'ar', 2, 1),
              site('c0', left ? 'ab' : name, 4, 2, top(3)),
              site('c1', 'bt', 4, 3),
              site('c1', 'bb', 4, 3),
              site('c2', 'cl', 2, 1),
              site('c2', right ? 'C' : 'cr', 1, 4, side(false)),
              site('c2', right ? 'cb' : 'C', 4, 2, top(1)),
            ],
            edges: connect(name, 'C'),
            landmarks: [],
          };
          for (const u of [0, 2 ** 52, -(2 ** 52) - 64, 2 ** 52 - 8]) {
            const layout = layoutGraph(graph, {
              ...tight,
              origin: { u, v: 0 },
              placementMode: () => mode,
            });
            const limit: [number, number] = [13 + 1.5 * turns, 2 + turns];
            const points = route(layout, limit);
            expect(metrics(points)).toEqual(limit);
            const index = prepareRouteIndex(layout);
            const doors = routeEdgePath(index, 'go').doors;
            expect(doors).toHaveLength(mode === 'docked' ? 2 : 0);
            expect(routeEdgePath(index, 'back').doors).toEqual(doors.toReversed());
          }
        }
      }
    }
  },
);

it('extends both approaches past overhanging shelves before turning onto a lower crossing', () => {
  const node = (
    room: number,
    id: string,
    width: number,
    height: number,
    side?: 'uMin' | 'uMax',
  ): LayoutGraph['nodes'][number] => ({
    id,
    containerId: 'c' + room,
    footprint: [width, height],
    ports: side ? [{ id: 'port', side, u: side === 'uMin' ? 0 : width, v: 5.5, z: 0 }] : [],
  });
  const graph: LayoutGraph = {
    containers: [root, ...rooms(3)],
    nodes: [
      node(0, 'A', 1, 6, 'uMax'),
      node(0, 'a1', 2, 4),
      node(0, 'a2', 2, 1),
      node(0, 'a3', 7, 4),
      node(1, 'b1', 7, 3),
      node(1, 'b2', 7, 7),
      node(2, 'c1x', 2, 1),
      node(2, 'c2x', 2, 4),
      node(2, 'C', 1, 6, 'uMin'),
      node(2, 'c3', 7, 4),
    ],
    edges: connect('A', 'C'),
    landmarks: [],
  };
  for (const u of [2 ** 52, -(2 ** 52) - 64]) {
    const layout = layoutGraph(graph, {
      ...tight,
      origin: { u, v: 0 },
      placementMode: () => 'continuous',
    });
    const points = route(layout, [27, 4]);
    expect(metrics(points)).toEqual([27, 4]);
  }
});

it('excludes the addressed room before choosing the nearest crossing', () => {
  const sizes = [
    [2, 1],
    [1, 5],
    [2, 5],
    [3, 5],
    [3, 5],
    [1, 5],
    [3, 2],
    [4, 5],
    [2, 5],
  ] as const;
  for (const name of ['A', 'Z']) {
    const graph: LayoutGraph = {
      containers: [
        root,
        ...rooms(9).map((child, i) =>
          i === 6
            ? { ...child, ports: [{ id: 'port', side: 'vMax' as const, u: 2.5, v: 4, z: 0 }] }
            : child,
        ),
      ],
      nodes: sizes.map((footprint, i) => ({
        id: i === 5 ? name : 'n' + i,
        containerId: 'c' + i,
        footprint,
        ports: i === 5 ? [{ id: 'port', side: 'vMin', u: 0, v: 0, z: 0 }] : [],
      })),
      edges: connect(name, 'c6'),
      landmarks: [],
    };
    const layout = layoutGraph(graph, {
      ...tight,
      padding: 1,
      origin: { u: 0, v: 2 ** 52 - 8 },
      placementMode: () => 'continuous',
    });
    // At u=11.5 the ray would run inside the addressed room. The
    // parallel lane at u=10.5 stays on the near side of its wall.
    route(layout, [12.5, 4]);
  }
});

function site(
  room: number,
  id: string,
  spanU: number,
  spanV: number,
  port?: readonly [Port['side'], number, number],
): LayoutGraph['nodes'][number] {
  return {
    containerId: 'c' + room,
    id,
    footprint: [spanU, spanV],
    ports: port ? [{ id: 'port', side: port[0], u: port[1], v: port[2], z: 0 }] : [],
  };
}

function checkDoors(layout: GraphLayout, expected: number) {
  const index = prepareRouteIndex(layout);
  const doors = routeEdgePath(index, 'go').doors;
  expect(doors).toHaveLength(expected);
  expect(routeEdgePath(index, 'back').doors).toEqual(doors.toReversed());
}

it.each(['continuous', 'docked'] as const)(
  'turns from the open margin into a %s room below a short shelf',
  (mode) => {
    for (const extra of [false, true]) {
      for (const id of ['A', 'Z']) {
        const graph: LayoutGraph = {
          containers: [root, ...rooms(2)],
          nodes: [
            site(0, id, 5, 7, ['vMax', 1, 7]),
            site(0, 'Ar', 3, 3),
            site(1, 'B', 5, 4, ['vMax', 3, 4]),
            site(1, 'Br', 2, extra ? 3 : 7),
            ...(extra ? [site(1, 'Bb', 2, 4)] : []),
          ],
          edges: connect(id, 'B'),
          landmarks: [],
        };
        for (const u of [2 ** 52, -(2 ** 52) - 64]) {
          const layout = layoutGraph(graph, {
            ...tight,
            padding: 2,
            origin: { u, v: 0 },
            placementMode: () => mode,
          });
          // A closed wall forces the horizontal crossing below the shorter room.
          // A continuous contact admits a lane one unit higher.
          const docked = mode === 'docked';
          const points = route(layout, [
            (docked ? 15 : 13) + (extra ? 4 : 0),
            !extra && !docked ? 2 : 4,
          ]);
          expect(Math.max(...points.map((p) => p.v))).toBe(
            (docked ? 11.5 : 10.5) + (extra ? 2 : 0),
          );
          checkDoors(layout, 0);
        }
      }
    }
  },
);

it.each(['continuous', 'docked'] as const)(
  'combines both shelf approaches with an internal %s crossing',
  (mode) => {
    for (const sideways of [false, true]) {
      for (const id of ['A', 'Z']) {
        const graph: LayoutGraph = {
          containers: [root, ...rooms(3)],
          nodes: [
            site(0, id, 3, 3, ['vMin', 2, 0]),
            site(0, 'Ab', 5, 3),
            site(1, 'Bt', 5, 3),
            site(1, 'Bb', 5, 3),
            ...(sideways
              ? [site(2, 'Cl', 2, 1), site(2, 'C', 2, 4, ['uMin', 0, 2.5]), site(2, 'Cb', 5, 2)]
              : [site(2, 'Ct', 5, 3), site(2, 'C', 3, 3, ['vMax', 2, 3])]),
          ],
          edges: connect(id, 'C'),
          landmarks: [],
        };
        for (const u of [2 ** 52, -(2 ** 52) - 64]) {
          const layout = layoutGraph(graph, {
            ...tight,
            padding: 1,
            origin: { u, v: 0 },
            placementMode: () => mode,
          });
          // The side clearances round onto the walls. Only the gap between the
          // two large sites in the middle room remains open at both doors.
          const limit = sideways ? ([20.5, 5] as const) : ([27, 6] as const);
          expect(metrics(route(layout, limit))).toEqual(limit);
          checkDoors(layout, mode === 'docked' ? 2 : 0);
        }
      }
    }
  },
);

it('connects each chamber through its own pair of offset clearances', () => {
  const width = 9;
  const children = rooms(width * width);
  const graph: LayoutGraph = {
    containers: [root, ...children],
    nodes: children.flatMap(({ id }, i) => [
      site(i, id + '-left', 2, 1),
      site(i, id + '-center', 3, 6, i === width ? ['uMax', 3, 4.5] : ['uMin', 0, 4.5]),
      site(i, id + '-right', 2, 1),
      site(i, id + '-base', 9, 2),
    ]),
    edges: connect('c' + width + '-center', 'c' + (2 * width - 1) + '-center'),
    landmarks: [],
  };
  for (const u of [2 ** 52, -(2 ** 52) - 128]) {
    const layout = layoutGraph(graph, {
      ...tight,
      padding: 1,
      origin: { u, v: 0 },
      placementMode: () => 'docked',
    });
    // Horizontal walls have no representable door. Each intervening room
    // adds its width, two vertical legs of two units and four bends.
    const count = width - 2;
    const limit = [8 + 15 * count, 4 * count] as const;
    expect(metrics(route(layout, limit))).toEqual(limit);
    checkDoors(layout, width - 1);
  }
});

it.each(['continuous', 'docked'] as const)(
  'keeps both coincident %s rooms closed on a shifted turn',
  (mode) => {
    for (const u of [2 ** 52, -(2 ** 52) - 64]) {
      for (const a of [false, true]) {
        for (const b of [false, true]) {
          const graph: LayoutGraph = {
            containers: [
              root,
              ...rooms(2).flatMap(({ id }, i): LayoutGraph['containers'] => {
                const wrapped = i ? b : a;
                const port: Port = i
                  ? { id: 'port', side: 'uMax', u: 6, v: 5, z: 0 }
                  : { id: 'port', side: 'uMin', u: 0, v: 4, z: 0 };
                return [
                  ...(wrapped ? [{ id: 'w' + id, parentId: 'root' }] : []),
                  { id, parentId: wrapped ? 'w' + id : 'root', ports: [port] },
                ];
              }),
            ],
            nodes: [site(0, 'n0', 6, 7), site(1, 'n1', 4, 3)],
            edges: connect('c0', 'c1'),
            landmarks: [],
          };
          const layout = layoutGraph(graph, {
            ...tight,
            origin: { u, v: 0 },
            padding: 2,
            placementMode: () => mode,
          });
          // Crossing at v=10.5 would enter the bottom of c0 on the way back.
          // Both addresses require a turn below the second room.
          expect(metrics(route(layout, [21, 4]))).toEqual([21, 4]);
        }
      }
    }
  },
);

it.each(['continuous', 'docked'] as const)(
  'uses the same obstacle for both addresses of a %s middle room',
  (mode) => {
    const port: Port = {
      id: 'port',
      side: 'uMax',
      u: 7,
      v: mode === 'continuous' ? 3.5 : 4.5,
      z: 0,
    };
    const graph: LayoutGraph = {
      containers: [
        root,
        { id: 'c0', parentId: 'root' },
        { id: 'outer', parentId: 'root', ports: [port] },
        { id: 'c1', parentId: 'outer', ports: [port] },
        { id: 'c2', parentId: 'root' },
      ],
      nodes: [
        site(0, 'A', 3, 3, ['vMin', 2, 0]),
        site(0, 'Ar', 5, 3),
        site(1, 'Bt', 5, 3),
        site(1, 'Bb', 5, 3),
        site(2, 'Cl', 2, 1),
        site(2, 'C', 2, 4),
        site(2, 'Cb', 5, 2),
      ],
      edges: [
        ...connect('c1', 'A'),
        ...connect('outer', 'A').map((e) => ({ ...e, id: e.id + '-outer' })),
      ],
      landmarks: [],
    };
    for (const u of [2 ** 52, -(2 ** 52) - 64]) {
      for (const padding of [1, 2]) {
        const layout = layoutGraph(graph, {
          ...tight,
          origin: { u, v: 0 },
          padding,
          placementMode: () => mode,
        });
        const router = createEdgeRouter(layout);
        const paths = graph.edges.map((edge) => {
          const result = router.route(edge.id);
          expect(result.edge).toEqual(edge);
          if (result.status === 'routed') {
            checkGeometry(layout, edge, result.route.points, graph);
            return result.route.points;
          }
        });
        expect(!!paths[0]).toBe(padding === 2);
        expect(paths[0]).toEqual(paths[1]?.toReversed());
        expect(paths.slice(2)).toEqual(paths.slice(0, 2));
      }
    }
  },
);

it.each(['continuous', 'docked'] as const)(
  'leaves a short %s shelf along a fractional port normal at either end of the gap',
  (mode) => {
    for (const v of [2 ** 52, -(2 ** 52) - 64]) {
      for (const u of [0.25, 2.75]) {
        const graph: LayoutGraph = {
          containers: [
            root,
            ...rooms(4).map((child, i) =>
              i === 1
                ? { ...child, ports: [{ id: 'port', side: 'vMax' as const, u, v: 4, z: 0 }] }
                : child,
            ),
          ],
          nodes: [
            site(0, 'n0', 1, 4, ['uMin', 0, 0]),
            site(1, 'B', 1, 2),
            site(2, 'C', 1, 2),
            site(3, 'D', 1, 2),
          ],
          edges: connect('c1', 'n0'),
          landmarks: [],
        };
        const layout = layoutGraph(graph, {
          ...tight,
          origin: { u: 0, v },
          padding: 2,
          placementMode: () => mode,
        });
        const points = route(layout, [12 + u, 5]);
        expect(points[1]!.v).toBeGreaterThan(points[0]!.v);
      }
    }
  },
);

it.each(['continuous', 'docked'] as const)(
  'preserves an exact %s projection past the last half step on an open side',
  (mode) => {
    for (const v of [2 ** 52, 2 ** 52 - 4, -(2 ** 52) - 64]) {
      const options = { ...tight, origin: { u: 0, v }, placementMode: () => mode };
      // The first leg crosses u in (8.5, 9) where the upper and lower
      // shelves meet. It cannot turn at a half step along v.
      const shelf: LayoutGraph = {
        containers: [
          root,
          ...rooms(4).map((child, i) =>
            i === 2
              ? { ...child, ports: [{ id: 'port', side: 'vMax' as const, u: 1.5, v: 4, z: 0 }] }
              : child,
          ),
        ],
        nodes: [
          site(0, 'a', 1, 4),
          site(1, 'b', 2, 3),
          site(2, 'c', 1, 2),
          site(3, 'd', 3, 1, ['vMin', 2.75, 0]),
        ],
        edges: connect('d', 'c2'),
        landmarks: [],
      };
      route(layoutGraph(shelf, { ...options, padding: 2 }), [18, 6]);

      // Two successive open sides end at u = 15. The same normal
      // crosses both before the first bend in the room above.
      for (const u of [1.5, 1.75, 1.875]) {
        const pair: LayoutGraph = {
          containers: [root, ...rooms(4)],
          nodes: [
            site(0, 'a', 2, 1, ['vMin', u, 0]),
            site(1, 'b', 3, 6),
            site(2, 'c', 7, 5),
            site(3, 'd', 1, 2),
            site(3, 'e', 9, 1, ['vMin', 4.75, 0]),
          ],
          edges: connect('a', 'e'),
          landmarks: [],
        };
        const layout = layoutGraph(pair, { ...options, padding: 1, minFreeSlots: 1 });
        route(layout, [15.25 + u, 4]);
      }
    }
  },
);

function expectBlocked(layout: GraphLayout) {
  const router = createEdgeRouter(layout);
  for (const { id } of layout.scene.edges) {
    expect(router.route(id).status).toBe('blocked');
  }
}

it.each(['u', 'v'] as const)(
  'distinguishes a port just off a door from its center along %s',
  (axis) => {
    // Both walls start at -2. Subtracting that offset can erase the
    // difference between the port and the door at 0 or 0.5.
    const horizontal = axis === 'u';
    // Immediately below zero the port would round onto the far edge of
    // the previous chunk, so exercise both offsets at the half step.
    for (const delta of horizontal ? [0, -Number.EPSILON, Number.EPSILON] : [0, Number.EPSILON]) {
      const offset = (horizontal ? 1.5 : 1) + delta;
      const graph: LayoutGraph = {
        containers: [root, ...rooms(2)],
        nodes: horizontal
          ? [site(0, 'a', 1, 3, ['uMax', 1, offset]), site(1, 'b', 1, 3, ['uMin', 0, offset])]
          : [site(0, 'a', 2, 2, ['vMax', offset, 2]), site(1, 'b', 2, 2, ['vMin', offset, 0])],
        landmarks: [],
        edges: connect('a', 'b'),
      };
      for (const shift of [0, 2 ** 52, -(2 ** 52) - 64]) {
        const options = { ...tight, padding: 14, origin: { u: -16, v: -16, [axis]: shift } };
        const open = layoutGraph(graph, { ...options, placementMode: () => 'continuous' });
        const straight = route(open, [2, 0]);
        const layout = layoutGraph(graph, { ...options, placementMode: () => 'docked' });
        if (!delta) {
          expect(route(layout, [2, 0])).toEqual(straight);
          continue;
        }
        expect(() => checkGeometry(layout, graph.edges[0]!, straight)).toThrow('boundary crossing');
        if (shift) {
          // The unit margin before the wall has no representable turn.
          expectBlocked(layout);
        } else {
          expect(route(layout, [3, 4])).toHaveLength(6);
        }
      }
    }
  },
);

it.each(['u', 'v'] as const)(
  'keeps the normal along %s through the open gap in a transit grid',
  (axis) => {
    // Before the last row of the grid there is no representable turn.
    // Both edges of the gap touch occupied slots.
    const vertical = axis === 'v';
    const origin = { u: 0, v: 0, [axis]: -(2 ** 52) - 10 };
    const side = vertical ? 'vMax' : 'uMax';
    const port: Port = { id: 'port', side, u: vertical ? 1 : 5, v: vertical ? 5 : 1, z: 0 };
    const count = vertical ? 3 : 9;
    const children = rooms(count).map((child, i) =>
      i === 2 ? { ...child, ports: [port] } : child,
    );
    // Addressing the room closes its interior, forcing a search
    // through the free margin to its far side.
    for (const target of ['C', 'c2']) {
      for (const x of [1, 1.125, 1.5, 1.875, 2]) {
        const graph: LayoutGraph = {
          containers: [root, ...children],
          nodes: [
            site(0, 'A', 3, 3, vertical ? ['vMax', x, 3] : ['uMax', 3, x]),
            ...Array.from({ length: 4 }, (_, j) => site(1, 'slot' + j, 1, 1)),
            site(2, 'C', 3, 3, vertical ? ['vMax', 1, 3] : ['uMax', 3, 1]),
            ...Array.from({ length: count - 3 }, (_, j) => site(j + 3, 'fill' + j, 3, 3)),
          ],
          edges: connect('A', target),
          landmarks: [],
        };
        const layout = layoutGraph(graph, {
          ...tight,
          origin,
          padding: 1,
          placementMode: () => 'continuous',
        });
        if (Number.isInteger(x)) {
          expectBlocked(layout);
        } else {
          const points = route(layout, [(target === 'C' ? 13 : 15) + x, 4]);
          expect(points[1]![axis] - origin[axis]).toBeGreaterThan(10);
        }
      }
    }
  },
);

it.each(['continuous', 'docked'] as const)(
  'crosses a row of reserved %s slots only between their closed footprints',
  (mode) => {
    for (const v of [2 ** 52, -(2 ** 52) - 64]) {
      for (const u of [1, 1.25, 1.75, 2]) {
        const graph: LayoutGraph = {
          containers: [root, ...rooms(2)],
          nodes: [site(0, 'A', 2, 1, ['vMin', 0, 0]), site(1, 'B', 2, 1, ['vMax', u, 1])],
          edges: connect('B', 'A'),
          landmarks: [],
        };
        const layout = layoutGraph(graph, {
          ...tight,
          minFreeSlots: 2,
          padding: 2,
          origin: { u: 0, v },
          placementMode: () => mode,
        });
        if (Number.isInteger(u)) {
          expectBlocked(layout);
        } else {
          const points = route(layout, [(mode === 'continuous' ? 19 : 21) + u, 4]);
          expect(points[1]).toEqual({ u: 3 + u, v: v + 13 });
        }
      }
    }
  },
);

it('keeps a sub-cell port strictly inside a gap when subtracting the grid origin would round it away', () => {
  for (const v of [0, 2 ** 52, -(2 ** 52) - 64]) {
    for (const u of [0, 2 ** -53, 1 - 2 ** -52, 1]) {
      const layout = layoutGraph(
        {
          containers: [root, ...rooms(3)],
          nodes: [
            site(0, 'za', 2, 5),
            site(0, 'a', 2, 5, ['vMax', u, 5]),
            ...Array.from({ length: 9 }, (_, i) => site(1, 'slot' + i, 1, 1)),
            site(2, 'zc', 2, 5),
            site(2, 'c', 2, 5, ['vMin', u, 0]),
          ],
          landmarks: [],
          edges: connect('a', 'c'),
        },
        { ...tight, origin: { u: -16, v }, padding: 12, placementMode: () => 'continuous' },
      );
      // The middle grid starts at -3. Its closed columns end at 0 and start at 1.
      expect(layout.leaves[1]!.grid?.u).toBe(-3);
      if (!Number.isInteger(u)) {
        expect(route(layout, [9, 0])).toEqual([
          { u, v: v + 18 },
          { u, v: v + 27 },
        ]);
      } else if (v === 0) {
        expect(route(layout, [10, 4]).length).toBeGreaterThan(2);
      } else {
        expectBlocked(layout);
      }
    }
  }
});
