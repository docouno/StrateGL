import { expect, it } from 'vitest';
import { compileWorldPack, Prisms } from '../src/index.js';
import {
  createEdgeRouter,
  layoutGraph,
  packScene,
  type Edge,
  type LayoutGraph,
  type LocalLayoutOptions,
  type PlacementMode,
  type Point,
  type Port,
} from '../src/layout.js';
import type { Face } from '../src/layout/route-contacts.js';
import { routeEdgePath } from '../src/layout/edge-router.js';
import { prepareRouteIndex, type Region } from '../src/layout/route-index.js';
import { checkGeometry, metrics } from './route-oracle.js';
import { prepareScene } from '../src/runtime/scene.js';

const root = { id: 'r', parentId: null };
const tight = { minFreeSlots: 0, reserveRatio: 0 };
const world = compileWorldPack(Prisms);

function edge(id: string, from: string, to: string, portId?: string): Edge {
  return {
    id,
    source: portId ? { entityId: from, portId } : { entityId: from },
    target: { entityId: to },
    directed: true,
    weight: 2,
    metadata: { label: id },
  };
}

function checkPaths(
  graph: LayoutGraph,
  mode: PlacementMode | NonNullable<LocalLayoutOptions['placementMode']>,
  blocked: readonly string[],
  options: { origin?: Point; padding?: number } = {},
) {
  const edges = graph.edges.flatMap((e) => [
    e,
    { ...e, id: e.id + '-reverse', source: e.target, target: e.source },
  ]);
  const layout = layoutGraph(
    { ...graph, edges },
    { ...tight, ...options, placementMode: typeof mode === 'function' ? mode : () => mode },
  );
  const router = createEdgeRouter(layout);
  const scene = prepareScene(packScene(layout), world, 'pair', { routing: true });
  const results = new Map<string, readonly Point[]>();
  for (const edge of graph.edges) {
    for (const id of [edge.id, edge.id + '-reverse']) {
      const result = router.route(id);
      const installed = routeEdgePath(scene.routing!, id);
      expect(result.edge).toEqual(edges.find((e) => e.id === id));
      if (blocked.includes(edge.id)) {
        expect(result.status, id).toBe('blocked');
        expect(result).not.toHaveProperty('route');
        expect(installed).not.toHaveProperty('route');
      } else {
        if (result.status !== 'routed') {
          throw new Error('Unexpected block for ' + id);
        }
        expect(installed.route).toEqual(result.route);
        checkGeometry(
          layout,
          edges.find((e) => e.id === id)!,
          result.route.points,
          graph,
        );
        if (id === edge.id) {
          results.set(id, result.route.points);
        } else {
          expect(result.route.points).toEqual(results.get(edge.id)!.toReversed());
        }
      }
    }
  }
  return results;
}

it.each(['continuous', 'docked'] as const)(
  'distinguishes entry into a %s neighbor from addressing its coincident wrapper',
  (mode) => {
    const ports: Port[] = [{ id: 'down', u: 1.5, v: 3, z: 1, side: 'vMax' }];
    const graph = {
      containers: [
        root,
        { id: 'first', parentId: 'r' },
        { id: 'second', parentId: 'r' },
        { id: 'a', parentId: 'first', ports },
        { id: 'b', parentId: 'second', ports },
      ],
      nodes: [{ id: 'n', containerId: 'b' }],
      landmarks: [],
      edges: [
        edge('into', 'a', 'n', 'down'),
        edge('outer', 'a', 'second', 'down'),
        { ...edge('inner', 'a', 'b', 'down'), target: { entityId: 'b', portId: 'down' } },
        edge('ancestor', 'second', 'n'),
      ],
    };
    expect(checkPaths(graph, mode, ['outer', 'inner', 'ancestor']).get('into')).toEqual([
      { u: 3.5, v: 5 },
      { u: 3.5, v: 6 },
    ]);
  },
);

it.each(['continuous', 'docked'] as const)(
  'crosses a %s row directly when only the unused left inset loses precision',
  (mode) => {
    for (const [u, width] of [
      [-(2 ** 52) - 3, 1],
      [2 ** 52, 2],
    ] as const) {
      const port: Port = { id: 'down', u: 1 + width / 2, v: 3, z: 0, side: 'vMax' };
      const graph: LayoutGraph = {
        containers: [root, { id: 'a', parentId: 'r', ports: [port] }, { id: 'b', parentId: 'r' }],
        nodes: [
          { id: 'm', containerId: 'a', footprint: [width, 1] },
          { id: 'n', containerId: 'b', footprint: [width, 1] },
        ],
        landmarks: [],
        edges: [edge('into', 'a', 'n', 'down')],
      };
      const x = u + 2 + port.u;
      expect(checkPaths(graph, mode, [], { origin: { u, v: 0 } }).get('into')).toEqual([
        { u: x, v: 5 },
        { u: x, v: 6 },
      ]);
    }
  },
);

function verticalWall(): LayoutGraph {
  return {
    containers: [
      root,
      {
        id: 'a',
        parentId: 'r',
        ports: [
          { id: 'center', side: 'uMax', u: 3, v: 2.5, z: 1 },
          { id: 'near', side: 'uMax', u: 3, v: 0.25, z: 1 },
          { id: 'corner', side: 'uMax', u: 3, v: 0, z: 1 },
          { id: 'free', side: 'vMax', u: 1, v: 5, z: 1 },
        ],
      },
      { id: 'b', parentId: 'r' },
    ],
    nodes: [
      { id: 'one', containerId: 'a', footprint: [1, 3] },
      { id: 'two', containerId: 'b', footprint: [1, 3] },
    ],
    landmarks: [],
    edges: [
      edge('inside', 'one', 'two'),
      edge('portal', 'a', 'two', 'center'),
      edge('quarter', 'a', 'two', 'near'),
      edge('corner', 'a', 'two', 'corner'),
      edge('free', 'a', 'two', 'free'),
    ],
  };
}

it('allows an exposed corner unless it also touches the other addressed room', () => {
  const graph = verticalWall();
  checkPaths(
    {
      ...graph,
      containers: [
        root,
        { id: 'a', parentId: 'r', ports: [{ id: 'top', side: 'vMin', u: 3, v: 0, z: 0 }] },
        { id: 'b', parentId: 'r', ports: [{ id: 'top', side: 'vMin', u: 0, v: 0, z: 0 }] },
      ],
      edges: [
        { ...edge('same', 'a', 'b', 'top'), target: { entityId: 'b', portId: 'top' } },
        edge('other', 'a', 'b', 'top'),
        edge('free', 'a', 'two', 'top'),
      ],
    },
    'continuous',
    ['same', 'other'],
  );
});

it.each(['continuous', 'docked'] as const)(
  'blocks corner normals that run along another %s room',
  (mode) => {
    // At a step in the skyline there is empty space across the short
    // side, but the normal at its endpoint grazes the longer neighbor.
    for (const id of ['A', 'Z']) {
      for (const vertical of [false, true]) {
        const ports: Port[] = [0.25, 0.5, 0.75].map((x) =>
          vertical
            ? { id: String(x), side: 'vMin', u: 3 + x, v: 0, z: 0 }
            : { id: String(x), side: 'uMax', u: 3, v: 4 + x, z: 0 },
        );
        const corner: Port = vertical
          ? { id: 'corner', side: 'uMax', u: 3, v: 4, z: 0 }
          : { id: 'corner', side: 'vMax', u: 0, v: 4, z: 0 };
        const edges = ports.map((p) => ({
          ...edge(p.id, id, 'B', vertical ? corner.id : p.id),
          target: { entityId: 'B', portId: vertical ? p.id : corner.id },
          weight: 0,
        }));
        const graph: LayoutGraph = {
          containers: [
            root,
            { id, parentId: 'r', ports: vertical ? [corner] : ports },
            { id: 'B', parentId: 'r', ports: vertical ? ports : [corner] },
          ],
          nodes: [
            { id: 'x', containerId: id, footprint: vertical ? [1, 2] : [1, 3] },
            { id: 'y', containerId: 'B', footprint: vertical ? [2, 1] : [1, 2] },
          ],
          landmarks: [],
          edges: [...edges, edge('grazes', vertical ? id : 'B', vertical ? 'y' : 'x', corner.id)],
        };
        checkPaths(
          graph,
          mode,
          graph.edges.map((e) => e.id),
        );
      }
    }
  },
);

it.each(['continuous', 'docked'] as const)(
  'keeps the normal of an exposed upper corner on either end of a %s row',
  (mode) => {
    const graph = verticalWall();
    const paths = checkPaths(
      {
        ...graph,
        containers: [
          root,
          { id: 'wrapper', parentId: 'r' },
          { id: 'a', parentId: 'wrapper', ports: [{ id: 'out', side: 'uMin', u: 0, v: 0, z: 0 }] },
          { id: 'b', parentId: 'r', ports: [{ id: 'out', side: 'uMax', u: 3, v: 0, z: 0 }] },
        ],
        edges: [
          edge('left', 'a', 'two', 'out'),
          edge('right', 'b', 'one', 'out'),
          { ...edge('both', 'a', 'b', 'out'), target: { entityId: 'b', portId: 'out' } },
        ],
      },
      mode,
      [],
    );
    expect(paths.get('left')!.slice(0, 2)).toEqual([
      { u: 2, v: 2 },
      { u: 1.5, v: 2 },
    ]);
    expect(paths.get('right')!.slice(0, 2)).toEqual([
      { u: 8, v: 2 },
      { u: 8.5, v: 2 },
    ]);
    // Neither addressed container can be used as a shortcut.
    for (const [id, points] of paths) {
      if (id !== 'right') {
        expectClear(points, 2, 2, 7);
      }
      if (id !== 'left') {
        expectClear(points, 5, 2, 7);
      }
    }
  },
);

it.each(['continuous', 'docked'] as const)(
  'keeps a bottom corner exit when its strip coincides with the left inset in %s',
  (mode) => {
    const paths = checkPaths(
      {
        containers: [
          root,
          {
            id: 'a',
            parentId: 'r',
            ports: [
              { id: 'out', side: 'uMin', u: 0, v: 3, z: 0 },
              { id: 'top', side: 'uMin', u: 0, v: 0, z: 0 },
            ],
          },
          { id: 'b', parentId: 'r' },
        ],
        nodes: [{ id: 'n', containerId: 'b' }],
        landmarks: [],
        edges: [edge('next', 'a', 'n', 'out'), edge('direct', 'a', 'n', 'top')],
      },
      mode,
      [],
      { padding: 1 },
    );
    const path = paths.get('next')!;
    expect(path.slice(0, 2)).toEqual([
      { u: 1, v: 4 },
      { u: 0.5, v: 4 },
    ]);
    expect(path.slice(-2)).toEqual([
      { u: 2.5, v: 4.5 },
      { u: 2.5, v: 5 },
    ]);
    expectClear(path, 1, 1, 4);
    expect(paths.get('direct')).toEqual([
      { u: 1, v: 1 },
      { u: 0.5, v: 1 },
      { u: 0.5, v: 4.5 },
      { u: 2.5, v: 4.5 },
      { u: 2.5, v: 5 },
    ]);
  },
);

it.each(['continuous', 'docked'] as const)(
  'avoids the closed wall when the far %s inset would round away',
  (mode) => {
    const origin = { u: 2 ** 52 - 6, v: 0 };
    const paths = checkPaths(
      {
        containers: [
          root,
          { id: 'a', parentId: 'r', ports: [{ id: 'out', side: 'uMin', u: 0, v: 3, z: 0 }] },
          { id: 'b', parentId: 'r' },
        ],
        nodes: [{ id: 'n', containerId: 'b' }],
        landmarks: [],
        edges: [edge('next', 'a', 'n', 'out')],
      },
      mode,
      [],
      { origin, padding: 2 },
    );
    expect(paths.get('next')!.map(({ u, v }) => [u - origin.u, v])).toEqual([
      [2, 5],
      [1.5, 5],
      [1.5, 5.5],
      [3.5, 5.5],
      [3.5, 6],
    ]);
  },
);

it.each(['separated', 'continuous', 'docked'] as const)(
  'checks the actual turns of a %s route when intermediate half steps round away',
  (mode) => {
    for (const side of ['uMin', 'uMax', 'vMin', 'vMax'] as const) {
      const horizontal = side.startsWith('u');
      const far = side.endsWith('Max');
      const height = horizontal ? 1 : 9;
      const size = horizontal ? 1 : height;
      const at = (normal: number, along: number) =>
        horizontal ? { u: normal, v: along } : { u: along, v: normal };
      const port: Port = { id: 'exit', side, z: 0, ...at(far ? size : 0, 0.5) };
      const graph: LayoutGraph = {
        containers: [
          root,
          { id: 'A', parentId: 'r' },
          { id: 'B', parentId: 'r', ports: [{ ...port, ...at(far ? size + 2 : 0, 0.5) }] },
        ],
        nodes: [
          { id: 'x', containerId: 'A', ports: [port], footprint: [1, height] },
          { id: 'y', containerId: 'B', footprint: [1, height] },
        ],
        landmarks: [],
        edges: [{ ...edge('turn', 'x', 'B', 'exit'), target: { entityId: 'B', portId: 'exit' } }],
      };
      const base = far ? -(2 ** 52) - size - 3 : 2 ** 52 - 1;
      const lane = base + (far ? size + 3.5 : 0.5);
      const target = mode === 'separated' ? 8.5 : 4.5;
      const paths = checkPaths(graph, mode, [], { origin: at(base, 0), padding: 1 });
      expect(paths.get('turn')).toEqual([
        at(base + (far ? 2 + size : 2), 2.5),
        at(lane, 2.5),
        at(lane, target),
        at(base + (far ? 3 + size : 1), target),
      ]);
      // One more step out loses the only possible turn on the target side.
      checkPaths(graph, mode, ['turn'], { origin: at(base + (far ? -1 : 1), 0), padding: 1 });
    }
  },
);

it.each(['separated', 'continuous', 'docked'] as const)(
  'continues %s port normals into the first representable margin',
  (mode) => {
    for (const side of ['uMin', 'uMax', 'vMin', 'vMax'] as const) {
      const horizontal = side.startsWith('u');
      const far = side.endsWith('Max');
      const point = (normal: number, along: number) =>
        horizontal ? { u: normal, v: along } : { u: along, v: normal };
      const port = (size: number): Port => ({
        id: 'exit',
        side,
        z: 0,
        ...point(far ? size : 0, size / 2),
      });
      const rooms = Array.from({ length: 4 }, (_, i) => ({
        id: 'c' + i,
        parentId: 'r',
        ports: [port(3)],
      }));
      const first = far ? (horizontal ? 1 : 2) : 0;
      const last = first + (horizontal ? 2 : 1);
      const graph: LayoutGraph = {
        containers: [root, ...rooms],
        nodes: rooms.map(({ id }, i) => ({ id: 'n' + i, containerId: id, ports: [port(1)] })),
        landmarks: [],
        edges: ['n', 'c'].map((k) => ({
          ...edge(k, k + first, k + last, 'exit'),
          target: { entityId: k + last, portId: 'exit' },
        })),
      };
      const step = mode === 'separated' ? 7 : 3;
      for (const padding of [1, 2, 5]) {
        const size = 2 * padding + step + 3;
        const origin = point(far ? -(2 ** 52) - size + 1 : 2 ** 52 - 1, 0);
        const paths = checkPaths(graph, mode, [], { origin, padding });
        const width = padding === 1 ? 0.5 : 1;
        expect(metrics(paths.get('c')!)).toEqual([step + 2 * width, 2]);
        expect(metrics(paths.get('n')!)).toEqual([step + 2 * width + 2, 2]);
      }
    }
  },
);

it.each(['continuous', 'docked'] as const)(
  'checks the next %s shelf lane when the nearest turn would round onto a footprint',
  (mode) => {
    const rooms = ['A', 'B', 'C'].map((id) => ({ id, parentId: 'r' }));
    for (const blocked of [true, false]) {
      const graph: LayoutGraph = {
        containers: [root, ...rooms],
        nodes: [
          { id: 'a', containerId: 'A', footprint: [2, 1] },
          { id: 'b', containerId: 'A', footprint: [2, 4] },
          {
            id: 'x',
            containerId: 'A',
            footprint: [3, 5],
            ports: [{ id: 'p', side: 'uMax', u: 3, v: 0, z: 0 }],
          },
          ...(blocked ? [{ id: 'obstacle', containerId: 'A', footprint: [1, 2] as const }] : []),
          { id: 'c', containerId: 'B', footprint: [1, 11] },
          {
            id: 'y',
            containerId: 'C',
            footprint: [9, 3],
            ports: [{ id: 'p', side: 'vMin', u: 9, v: 0, z: 0 }],
          },
        ],
        landmarks: [],
        edges: [{ ...edge('go', 'x', 'y', 'p'), target: { entityId: 'y', portId: 'p' } }],
      };
      for (const u of [0, 2 ** 52, -(2 ** 52) - 48]) {
        const lost = blocked && u !== 0;
        const paths = checkPaths(graph, mode, lost ? ['go'] : [], {
          origin: { u, v: 0 },
          padding: 3,
        });
        if (!lost) {
          expect(metrics(paths.get('go')!)).toEqual([11, 3]);
        }
      }
    }
  },
);

function expectClear(points: readonly Point[], left: number, top: number, bottom: number) {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    expect(
      Math.max(a.u, b.u) <= left ||
        Math.min(a.u, b.u) >= left + 3 ||
        Math.max(a.v, b.v) <= top ||
        Math.min(a.v, b.v) >= bottom,
    ).toBe(true);
  }
}

it('finds another strip when the first landing rounds onto an interior door', () => {
  const rooms = Array.from({ length: 9 }, (_, i) => ({ id: 'c' + i, parentId: 'r' }));
  const near = 0.5 + Number.EPSILON;
  const graph: LayoutGraph = {
    containers: [root, ...rooms],
    landmarks: [],
    nodes: rooms.map(({ id: containerId }, i) => ({
      id: 'n' + i,
      containerId,
      ports: [{ id: 'p', side: i === 4 ? 'vMin' : 'vMax', u: near, v: i === 4 ? 0 : 1, z: 0 }],
    })),
    edges: [{ ...edge('go', 'n4', 'n1', 'p'), target: { entityId: 'n1', portId: 'p' } }],
  };
  const path = checkPaths(graph, 'docked', []).get('go')!;
  expect(path.length).toBeGreaterThan(2);
  const layout = layoutGraph(graph, { ...tight, placementMode: () => 'docked' });
  expect(() => checkGeometry(layout, graph.edges[0]!, [path[0]!, path.at(-1)!])).toThrow(
    'boundary crossing',
  );
});

it('requires a turn before a rounded projection crosses a door beyond a separated inset', () => {
  const graph: LayoutGraph = {
    containers: [
      root,
      ...['a', 'b'].flatMap((id) => [
        { id: id + 'c', parentId: 'r' },
        { id: id + '1', parentId: id + 'c' },
        { id: id + '2', parentId: id + 'c' },
      ]),
    ],
    nodes: ['a', 'b'].flatMap<LayoutGraph['nodes'][number]>((id, i) => [
      {
        id,
        containerId: id + '1',
        footprint: [1, 6],
        ports: ['exact', 'near'].map((name, k) => ({
          id: name,
          side: i ? 'uMin' : 'uMax',
          u: i ? 0 : 1,
          v: 5.5 + k * 1e-8,
          z: 0,
        })),
      },
      { id: id + 'small', containerId: id + '2' },
    ]),
    landmarks: [],
    edges: ['exact', 'near'].flatMap((from) =>
      ['exact', 'near'].map((into) => ({
        ...edge(from + into, 'a', 'b', from),
        target: { entityId: 'b', portId: into },
        weight: 0,
      })),
    ),
  };
  const paths = checkPaths(graph, (p) => (p.id === 'r' ? 'docked' : 'separated'), [], {
    origin: { u: 0, v: 2 ** 30 },
    padding: 1,
  });
  for (const [id, path] of paths) {
    if (id === 'exactexact') {
      expect(metrics(path)).toEqual([4, 0]);
    } else {
      expect(path.length).toBeGreaterThan(2);
    }
  }
});

it('keeps a fractional normal near an open corner and blocks the same port on a wall', () => {
  const graph = verticalWall();
  const open = checkPaths(graph, 'continuous', ['corner']);
  const docked = checkPaths(graph, 'docked', ['corner', 'quarter']);
  expect(open.get('quarter')).toEqual([
    { u: 5, v: 2.25 },
    { u: 6.5, v: 2.25 },
    { u: 6.5, v: 3 },
  ]);
  expect(docked.get('portal')).toEqual(open.get('portal'));
  expect(docked.get('inside')).toEqual([
    { u: 3.5, v: 3 },
    { u: 3.5, v: 1.5 },
    { u: 6.5, v: 1.5 },
    { u: 6.5, v: 3 },
  ]);
  expect(docked.get('free')!.slice(0, 2)).toEqual([
    { u: 3, v: 7 },
    { u: 3, v: 7.5 },
  ]);
});

it.each(['uMin', 'uMax', 'vMin', 'vMax'] as const)(
  'uses the local port coordinate for a %s door even when world positions coincide',
  (side) => {
    const horizontal = side.startsWith('u');
    const far = side.endsWith('Max');
    const at = (normal: number, along: number) =>
      horizontal ? { u: normal, v: along } : { u: along, v: normal };
    const ports = (wall: boolean, end: boolean): Port[] => {
      const normal = end ? (wall ? 3 : 1) : 0;
      const middle = (horizontal ? 1.5 : 0.5) + Number(wall);
      return ['exact', 'near'].map((id, i) => ({
        id,
        side: horizontal ? (end ? 'uMax' : 'uMin') : end ? 'vMax' : 'vMin',
        ...at(normal, middle + i * 1e-8),
        z: 0,
      }));
    };
    const from = far ? 'A' : 'B',
      into = far ? 'y' : 'x';
    const node = far ? 'x' : 'y';
    const footprint = [1, horizontal ? 3 : 1] as const;
    const graph: LayoutGraph = {
      containers: [
        root,
        { id: 'A', parentId: 'r', ports: ports(true, true) },
        { id: 'B', parentId: 'r', ports: ports(true, false) },
      ],
      nodes: [
        { id: 'x', containerId: 'A', footprint, ports: ports(false, true) },
        { id: 'y', containerId: 'B', footprint, ports: ports(false, false) },
      ],
      landmarks: [],
      edges: [
        edge('wall', from, into, 'near'),
        ...['near', 'exact'].flatMap((portId) =>
          [from, node].map((id) => ({
            ...edge(id + portId, id, into, portId),
            target: { entityId: into, portId: 'exact' },
            weight: 0,
          })),
        ),
      ],
    };
    for (const shift of [0, 2 ** 30, -(2 ** 30), 2 ** 38]) {
      const options = { origin: at(0, shift), padding: 1 };
      const paths = checkPaths(graph, 'docked', ['wall', from + 'near'], options);
      expect(paths.get(from + 'exact')).toHaveLength(2);
      expect(paths.get(node + 'exact')).toHaveLength(2);
      expect(paths.get(node + 'near')!.length).toBeGreaterThan(2);
      checkPaths(graph, 'continuous', [], options);
    }
  },
);

it('preserves a normal on the chunk cut and rejects a rounded quarter before a promotion', () => {
  const graph = verticalWall();
  const origin = { u: -1_000_000, v: 1_000_000 };
  const path = checkPaths(graph, 'continuous', ['corner'], { padding: 13, origin });
  expect(path.get('quarter')![0]).toEqual({ u: origin.u + 16, v: origin.v + 13.25 });
  checkPaths(graph, 'continuous', ['corner', 'quarter'], {
    origin: { u: 0, v: 2 ** 51 },
  });
});

it.each(['continuous', 'docked'] as const)(
  'uses the matching half of a %s T junction even when it needs a third region',
  (mode) => {
    const graph: LayoutGraph = {
      containers: [
        root,
        {
          id: 'above',
          parentId: 'r',
          ports: [
            { id: 'left', side: 'vMax', u: 1.5, v: 3, z: 0 },
            { id: 'joint', side: 'vMax', u: 3, v: 3, z: 0 },
            { id: 'right', side: 'vMax', u: 4.5, v: 3, z: 0 },
          ],
        },
        { id: 'a', parentId: 'r' },
        { id: 'b', parentId: 'r' },
      ],
      nodes: [
        { id: 'left', containerId: 'a' },
        { id: 'right', containerId: 'b' },
      ],
      landmarks: [{ id: 'wide', containerId: 'above', kind: 'fixture', footprint: [4, 1] }],
      edges: [
        edge('first', 'above', 'left', 'left'),
        edge('second', 'above', 'right', 'right'),
        edge('wrong', 'above', 'right', 'left'),
        edge('ambiguous', 'above', 'left', 'joint'),
        edge('across', 'wide', 'right'),
      ],
    };
    const paths = checkPaths(graph, mode, ['ambiguous']);
    expect(metrics(paths.get('wrong')!)).toEqual(mode === 'docked' ? [6, 6] : [4, 2]);
    expect(paths.get('first')![0]).toEqual({ u: 3.5, v: 5 });
    expect(paths.get('second')![0]).toEqual({ u: 6.5, v: 5 });
    expect(paths.get('across')!.at(-2)).toEqual({ u: 6.5, v: 4.5 });
  },
);

it('crosses both doors in order when reaching a nonadjacent leaf', () => {
  const containers = Array.from({ length: 6 }, (_, i) => ({ id: 'c' + i, parentId: 'r' }));
  const paths = checkPaths(
    {
      containers: [root, ...containers],
      nodes: containers.map(({ id }, i) => ({ id: 'n' + i, containerId: id })),
      landmarks: [],
      edges: [edge('distant', 'n0', 'n4')],
    },
    'docked',
    [],
  );
  expect(paths.get('distant')!.at(-1)).toEqual({ u: 3.5, v: 9 });
});

it('looks up only the two branches, independent of unrelated walls', () => {
  function count(width: number, depth: number) {
    const children = Array.from({ length: width }, (_, i) => ({ id: 'c' + i, parentId: 'r' }));
    const containers = [root, ...children];
    const nodes = children.map(({ id }, i) => {
      let parentId = id;
      for (let d = 0; i < 2 && d < depth; d++) {
        const child = { id: id + '-' + d, parentId };
        containers.push(child);
        parentId = child.id;
      }
      return { id: 'n' + i, containerId: parentId, footprint: [1, 3] as const };
    });
    const index = prepareRouteIndex(
      layoutGraph(
        { containers, nodes, landmarks: [], edges: [edge('link', 'n0', 'n1')] },
        { ...tight, placementMode: () => 'docked' },
      ),
    );
    let visits = 0;
    for (const id of ['n0', 'n1']) {
      let region: Region | undefined = index.ends.get(id)!.region;
      while (region) {
        const parent: Region | undefined = region.parent;
        if (!parent) {
          break;
        }
        Object.defineProperty(region, 'parent', {
          get() {
            visits++;
            return parent;
          },
        });
        region = parent;
      }
    }
    const result = routeEdgePath(index, 'link');
    expect(result.route).toBeDefined();
    return { visits, points: result.route!.points };
  }
  for (const depth of [0, 4, 16]) {
    const baseline = count(2, depth);
    expect(baseline.visits).toBe(depth * 2 + 2);
    expect(count(1024, depth)).toEqual(baseline);
  }
});

it.each([
  [12, 'vMax'],
  [48, 'vMax'],
  [12, 'uMin'],
  [48, 'uMin'],
] as const)('resumes clearance checks on local shelves at depth %i from %s', (depth, side) => {
  // The fork shares its bounds with the root. A sideways search
  // reaches its rim, where ascent must stop even inside a wrapper.
  const containers = [root, { id: 'fork', parentId: root.id }];
  const nodes = ['a', 'b'].map((id) => {
    let parentId = 'fork';
    for (let i = 0; i < depth; i++) {
      if (i) {
        containers.push({ id: 'side' + id + i, parentId });
      }
      const child = { id: id + i, parentId };
      containers.push(child);
      parentId = child.id;
      if (i === 1) {
        containers.push({ id: 'wrap' + id, parentId });
        parentId = 'wrap' + id;
      }
    }
    const ports: Port[] = [
      { id: 'p', u: side === 'vMax' ? 1 : 0, v: side === 'vMax' ? 2 : 1, z: 0, side },
    ];
    return { id, containerId: parentId, footprint: [2, 2] as const, ports };
  });
  const go = {
    ...edge('go', 'a', 'b', 'p'),
    weight: 0,
    target: { entityId: 'b', portId: 'p' },
  };
  const back = { ...go, id: 'back', source: go.target, target: go.source };
  const graph = { containers, nodes, edges: [go, back], landmarks: [] };
  for (const v of [2 ** 52, -(2 ** 52) - 256]) {
    const layout = layoutGraph(graph, {
      ...tight,
      padding: 1,
      origin: { u: 0, v },
      placementMode: () => 'continuous',
    });
    const index = prepareRouteIndex(layout);
    let reads = 0,
      wrappers = 0;
    for (const { id } of containers) {
      const region = index.ends.get(id)!.region;
      const { rows, parent } = region;
      Object.defineProperty(region, 'rows', {
        get() {
          reads++;
          return rows;
        },
      });
      if (id.startsWith('wrap')) {
        Object.defineProperty(region, 'parent', {
          get() {
            wrappers++;
            return parent;
          },
        });
      }
    }
    function trace(e: Edge) {
      reads = wrappers = 0;
      const points = routeEdgePath(index, e.id).route!.points;
      checkGeometry(layout, e, points, graph);
      expect(metrics(points)).toEqual(side === 'vMax' ? [2 * depth + 6, 2] : [2 * depth + 9, 4]);
      // Only endpoint ancestry needs to visit coincident wrappers.
      expect(wrappers).toBe(2);
      expect(reads).toBeLessThanOrEqual((side === 'vMax' ? 10 : 20) * containers.length);
      return points;
    }
    expect(trace(go)).toEqual(trace(back).toReversed());
  }
});

it.each(['separated', 'continuous', 'docked'] as const)(
  'stops blocked %s links at their common ancestor inside coincident wrappers',
  (placementMode) => {
    const layout = layoutGraph(
      {
        containers: [
          root,
          { id: 'outside', parentId: 'r' },
          { id: 'wrapper', parentId: 'r' },
          { id: 'room', parentId: 'wrapper' },
          { id: 'leaf', parentId: 'room' },
        ],
        nodes: [{ id: 'n', containerId: 'leaf' }],
        landmarks: [],
        edges: [edge('loop', 'room', 'room'), edge('in', 'room', 'n'), edge('out', 'n', 'room')],
      },
      { placementMode: () => placementMode },
    );
    const index = prepareRouteIndex(layout);
    Object.defineProperty(index.ends.get('room')!.region, 'parent', {
      get() {
        throw new Error('Climbed above the common ancestor');
      },
    });
    for (const id of ['loop', 'in', 'out']) {
      expect(routeEdgePath(index, id).route).toBeUndefined();
    }
  },
);

it.each(['continuous', 'docked'] as const)(
  'leaves the %s courtyard open at a split between empty tiles',
  (mode) => {
    // The short upper rooms stop at v=6. Only the tall one reaches the next row at v=7.
    const footprints = [
      [1, 3],
      [1, 2],
      [1, 2],
      [10, 1],
    ] as const;
    const graph: LayoutGraph = {
      containers: [
        root,
        { id: 'a', parentId: 'r' },
        {
          id: 'b',
          parentId: 'r',
          ports: [
            { id: 'out', side: 'vMax', u: 1.5, v: 4, z: 0 },
            { id: 'corner', side: 'vMax', u: 3, v: 4, z: 0 },
          ],
        },
        { id: 'c', parentId: 'r' },
        {
          id: 'd',
          parentId: 'r',
          ports: [{ id: 'joint', side: 'vMin', u: 3, v: 0, z: 0 }],
        },
      ],
      nodes: footprints.map((footprint, i) => ({
        id: 'n' + i,
        containerId: 'abcd'[i]!,
        footprint,
        ...(i === 3 && { ports: [{ id: 'in', side: 'vMin', u: 5, v: 0, z: 0 }] }),
      })),
      landmarks: [],
      edges: [
        edge('toRoom', 'b', 'd', 'out'),
        edge('toNode', 'd', 'n2'),
        { ...edge('ray', 'b', 'n3', 'corner'), target: { entityId: 'n3', portId: 'in' } },
        edge('wall', 'd', 'n2', 'joint'),
      ],
    };
    const routes = checkPaths(graph, mode, ['wall']);
    expect(metrics(routes.get('toRoom')!)).toEqual([2.5, 2]);
    expect(routes.get('toNode')![0]).toEqual({ u: 8, v: 7 });
    expect(metrics(routes.get('ray')!)).toEqual([2, 0]);
  },
);

it('turns where the two fractional container normals meet inside a continuous neighbor', () => {
  // Approach each of the four rooms across both faces at the central junction.
  const offsets = [0.125, 0.25, 0.5, 0.75, 1].flatMap((n) => [-n, n]);
  for (const x of offsets) {
    for (const y of offsets) {
      const right = x > 0,
        below = y > 0;
      const ports: Port[] = [
        { id: 'a', side: below ? 'vMax' : 'vMin', u: right ? x : 3 + x, v: below ? 3 : 0, z: 0 },
        { id: 'b', side: right ? 'uMax' : 'uMin', u: right ? 3 : 0, v: below ? y : 3 + y, z: 0 },
      ];
      const rooms = Array.from({ length: 4 }, (_, i) => ({ id: 'c' + i, parentId: 'r', ports }));
      const source = 'c' + (Number(right) + 2 * Number(!below));
      const target = 'c' + (Number(!right) + 2 * Number(below));
      const paths = checkPaths(
        {
          containers: [root, ...rooms],
          nodes: rooms.map(({ id: containerId }, i) => ({ id: 'n' + i, containerId })),
          landmarks: [],
          edges: [
            { ...edge('turn', source, target, 'a'), target: { entityId: target, portId: 'b' } },
          ],
        },
        'continuous',
        [],
      );
      const turn = { u: 5 + x, v: 5 + y };
      if (Math.abs(x) === 1 && Math.abs(y) === 1) {
        // This intersection is an occupied corner. Both normals must turn earlier.
        expect(paths.get('turn')).not.toContainEqual(turn);
      } else if (Math.abs(x) < 1 && Math.abs(y) < 1) {
        expect(paths.get('turn')).toEqual([{ u: 5 + x, v: 5 }, turn, { u: 5, v: 5 + y }]);
      }
    }
  }
});

function trackVisits(row: Pick<Face, 'to'>[]) {
  const visited = new Set<Face['to']>();
  for (const { to } of row) {
    const sides = to.sides;
    Object.defineProperty(to, 'sides', {
      get() {
        visited.add(to);
        return sides;
      },
    });
  }
  return visited;
}

it.each(['continuous', 'docked'] as const)(
  'reaches a distant %s port without scanning an unrelated long row',
  (mode) => {
    function run(count: number, id: string, depth: number) {
      const rooms = Array.from({ length: count }, (_, i) => ({ id: 's' + i, parentId: 'r' }));
      const wide = Array.from({ length: depth + 1 }, (_, i) => ({ id: 'w' + i, parentId: 'r' }));
      const width = 3 * 2048 - 2;
      const go = { ...edge('go', id, 'a', 'last'), weight: 0 };
      const graph: LayoutGraph = {
        containers: [root, ...wide, ...rooms],
        nodes: [
          {
            id,
            containerId: 'w0',
            footprint: [width, 2 + depth],
            ports: [{ id: 'last', side: 'vMax', u: width - 0.5, v: 2 + depth, z: 0 }],
          },
          ...wide.slice(1).map((w, i) => ({
            id: 'item' + i,
            containerId: w.id,
            footprint: [width, 1 + depth - i] as const,
          })),
          { id: 'a', containerId: 's0' },
        ],
        landmarks: [],
        edges: [go, { ...go, id: 'back', source: go.target, target: go.source }],
      };
      const index = prepareRouteIndex(layoutGraph(graph, { ...tight, placementMode: () => mode }));
      const row = index.ends
        .get('w' + depth)!
        .region.tile!.sides.vMax.filter((face) => face.contact);
      expect(row.length).toBe(count);
      const visits = trackVisits(row.slice(1));
      const result = routeEdgePath(index, 'go');
      const back = routeEdgePath(index, 'back');
      expect(visits.size).toBeLessThanOrEqual(depth * 2);
      expect(result.doors).toHaveLength(Number(mode === 'docked' && !depth));
      expect(back.doors).toEqual(result.doors.toReversed());
      expect(result.route).toBeDefined();
      expect(back.route?.points).toEqual(result.route!.points.toReversed());
      return result.route!.points;
    }
    for (const [depth, length] of [
      [0, 6143],
      [1, 6149],
      [3, 6160],
    ] as const) {
      const short = run(4, '0', depth);
      // The docked detour uses the outside lane, one unit further left.
      expect(metrics(short)).toEqual([
        length + (depth && mode === 'docked' ? 2 : 0),
        depth ? 4 : 2,
      ]);
      for (const id of ['z', '0']) {
        expect(run(2048, id, depth)).toEqual(short);
      }
    }
  },
);

it.each(['continuous', 'docked'] as const)(
  'crosses an open subdivision in a %s row without retracing a wall normal',
  (mode) => {
    const footprints = [
      [4, 4],
      [1, 5],
      [3, 2],
      [3, 2],
    ] as const;
    for (const id of ['c0', 'z']) {
      const containers = [id, 'c1', 'c2', 'c3'].map((name, i) => ({
        id: name,
        parentId: 'r',
        ports: i === 0 ? [{ id: 'in', u: 6, v: 1, side: 'uMax' as const, z: 0 }] : [],
      }));
      const graph: LayoutGraph = {
        containers: [root, ...containers],
        nodes: containers.map(({ id: containerId }, i) => ({
          id: 'n' + i,
          containerId,
          footprint: footprints[i]!,
          ports: i === 1 ? [{ id: 'out', u: 1, v: 5, side: 'vMax', z: 0 }] : [],
        })),
        landmarks: [],
        edges: [{ ...edge('go', 'n1', id, 'out'), target: { entityId: id, portId: 'in' } }],
      };
      for (const padding of [1, 2]) {
        const points = checkPaths(graph, mode, [], { padding }).get('go')!;
        expect(metrics(points)).toEqual([14, 3]);
      }
    }
  },
);

it('shares a landing across two empty tiles while keeping the adjacent wall closed', () => {
  const footprints = [
    [1, 1],
    [6, 7],
    [1, 1],
    [6, 5],
    [5, 1],
    [2, 6],
  ] as const;
  for (const id of ['z', '0']) {
    const rooms = footprints.map((_, i) => ({
      id: i === 1 ? id : 'c' + i,
      parentId: 'r',
      ports: i === 1 ? [{ id: 'p', side: 'vMax' as const, u: 4, v: 9, z: 0 }] : [],
    }));
    const graph: LayoutGraph = {
      containers: [root, ...rooms],
      landmarks: [],
      nodes: rooms.map(({ id: containerId }, i) => ({
        id: 'n' + i,
        containerId,
        footprint: footprints[i]!,
        ports: i === 3 ? [{ id: 'p', side: 'vMax', u: 6, v: 5, z: 0 }] : [],
      })),
      edges: [{ ...edge('go', 'n3', id, 'p'), weight: 0, target: { entityId: id, portId: 'p' } }],
    };
    const points = checkPaths(graph, 'continuous', [], { padding: 1 }).get('go')!;
    const [length, bends] = metrics(points);
    expect(length + bends).toBeLessThanOrEqual(25);
    checkPaths(graph, 'docked', ['go'], { padding: 1 });
  }
});

it('keeps a representable continuous crossing at either precision boundary', () => {
  const high = 2 ** 52 - 3;
  const footprints = [
    [4, 4],
    [3, 5],
    [3, 2],
    [3, 2],
    [1, 5],
    [1, 5],
  ] as const;
  const rooms = footprints.map((_, i) => ({ id: 'c' + i, parentId: 'r' }));
  for (const id of ['a', 'z']) {
    const graph: LayoutGraph = {
      containers: [root, ...rooms],
      nodes: rooms.map(({ id: containerId }, i) => ({
        id: i === 1 ? id : 'n' + i,
        containerId,
        footprint: footprints[i]!,
        ports: [{ id: 'top', u: i === 1 ? 1 : 0, v: 0, side: 'vMin', z: 0 }],
      })),
      landmarks: [],
      edges: [{ ...edge('go', id, 'n3', 'top'), target: { entityId: 'n3', portId: 'top' } }],
    };
    const corner: LayoutGraph = {
      containers: [
        root,
        ...rooms.slice(0, 3),
        { id, parentId: 'r', ports: [{ id: 'out', side: 'uMax', u: 3, v: 0, z: 0 }] },
      ],
      nodes: ['c0', 'c1', 'c2', id].map((containerId, i) => ({
        id: 'n' + i,
        containerId,
        ports: [{ id: 'in', side: 'uMax', u: 1, v: 1, z: 0 }],
      })),
      landmarks: [],
      edges: [{ ...edge('go', id, 'n2', 'out'), target: { entityId: 'n2', portId: 'in' } }],
    };
    const path = checkPaths(graph, 'continuous', [], { origin: { u: high, v: 0 }, padding: 2 }).get(
      'go',
    )!;
    expect(metrics(path)).toEqual([22, 4]);
    const across = checkPaths(corner, 'continuous', [], {
      origin: { u: 0, v: high },
      padding: 1,
    }).get('go')!;
    expect(metrics(across)).toEqual([12, 4]);
  }
});

it.each(['continuous', 'docked'] as const)(
  'finds the common %s rim independently of the size and direction of a row',
  (mode) => {
    function run(count: number, id: string, container: boolean, origin: Point) {
      const rooms = Array.from({ length: count }, (_, i) => ({ id: 's' + i, parentId: 'r' }));
      const span = 3 * 512;
      const go = {
        ...edge('go', 'a', id, 'down'),
        weight: 0,
        target: { entityId: container ? id : id + '-item', portId: 'end' },
      };
      const graph: LayoutGraph = {
        containers: [
          root,
          { id: 'roof', parentId: 'r' },
          { id: 'start', parentId: 'r' },
          ...rooms,
          { id, parentId: 'r', ports: [{ id: 'end', side: 'uMax', u: 3, v: 1.5, z: 0 }] },
        ],
        nodes: [
          { id: 'top', containerId: 'roof', footprint: [span + 384 + 3 - 2, 2] },
          {
            id: 'a',
            containerId: 'start',
            footprint: [382, 1],
            ports: [{ id: 'down', side: 'vMax', u: 1.5, v: 1, z: 0 }],
          },
          ...rooms.map(({ id: containerId }, i) => ({
            id: 'f' + i,
            containerId,
            footprint: [span / count - 2, 1] as const,
          })),
          {
            id: id + '-item',
            containerId: id,
            ports: [{ id: 'end', side: 'uMax', u: 1, v: 0.5, z: 0 }],
          },
        ],
        landmarks: [],
        edges: [go, { ...go, id: 'back', source: go.target, target: go.source }],
      };
      const layout = layoutGraph(graph, { ...tight, origin, placementMode: () => mode });
      const index = prepareRouteIndex(layout);
      const row = index.ends.get('roof')!.region.tile!.sides.vMax.filter((f) => f.contact);
      expect(row).toHaveLength(count + 2);
      const visited = trackVisits(row.slice(1, -1));
      const result = routeEdgePath(index, 'go');
      const points = result.route!.points;
      expect(routeEdgePath(index, 'back').route!.points).toEqual(points.toReversed());
      expect(visited.size).toBeLessThanOrEqual(container ? 0 : 16);
      expect(result.doors).toHaveLength(0);
      checkGeometry(layout, go, points, graph);
      return points;
    }
    for (const container of [true, false]) {
      for (const origin of [
        { u: 0, v: 0 },
        { u: 2 ** 52 - 1926, v: 0 },
        { u: 0, v: 2 ** 52 - 10 },
      ]) {
        const points = run(32, '0', container, origin);
        for (const id of ['z', '0']) {
          expect(run(512, id, container, origin)).toEqual(points);
        }
      }
    }
  },
);

it.each(['u', 'v'] as const)('keeps a longer %s normal out of the addressed room', (axis) => {
  for (const first of ['a', 'z']) {
    const ids = [first, ...Array.from({ length: 8 }, (_, i) => 'c' + (i + 1))];
    const last = axis === 'v' ? 'c6' : 'c2';
    const graph: LayoutGraph = {
      containers: [
        root,
        ...ids.map((id, i) => {
          const offset = i === 0 ? 2 : 0.5;
          const port: Port =
            axis === 'v'
              ? { id: 'p', side: 'vMin', u: offset, v: 0, z: 0 }
              : { id: 'p', side: 'uMin', v: offset, u: 0, z: 0 };
          return { id, parentId: 'r', ports: [port] };
        }),
      ],
      nodes: ids.map((containerId) => ({ id: 'n' + containerId, containerId })),
      landmarks: [],
      edges: [
        { ...edge('go', last, first, 'p'), target: { entityId: first, portId: 'p' }, weight: 0 },
      ],
    };
    const points = checkPaths(graph, 'continuous', []).get('go')!;
    expect(metrics(points)).toEqual([10.5, 4]);
  }
});

it('continues past the end of a room before turning at a representable coordinate', () => {
  for (const id of ['a', 'z']) {
    const footprints = [
      [2, 1],
      [2, 4],
      [3, 4],
      [3, 3],
      [1, 3],
      [4, 5],
      [2, 4],
      [1, 1],
      [1, 1],
    ] as const;
    const rooms = footprints.map((_, i) => ({
      id: i === 1 ? id : 'c' + i,
      parentId: 'r',
      ports: i === 1 ? [{ id: 'out', side: 'vMax' as const, u: 2, v: 6, z: 0 }] : [],
    }));
    const graph: LayoutGraph = {
      containers: [root, ...rooms],
      landmarks: [],
      nodes: rooms.map(({ id: containerId }, i) => ({
        id: 'n' + i,
        containerId,
        footprint: footprints[i]!,
        ports: i === 5 ? [{ id: 'in', side: 'vMax', u: 2, v: 5, z: 0 }] : [],
      })),
      edges: [
        { ...edge('go', id, 'n5', 'out'), weight: 0, target: { entityId: 'n5', portId: 'in' } },
      ],
    };
    const paths = checkPaths(graph, 'continuous', [], {
      origin: { u: 0, v: -(2 ** 52) - 8 },
      padding: 1,
    });
    expect(metrics(paths.get('go')!)).toEqual([13, 2]);
  }
});

it.each(['continuous', 'docked'] as const)(
  'reaches the back of a neighboring %s room past a blocked projection',
  (mode) => {
    function run(count: number, id: string, reverse: boolean, split: number[], offset: number) {
      const along = Array.from({ length: offset }, (_, i) => ({ id: 'along' + i, parentId: 'r' }));
      const total = 105 + offset * 3;
      const cut = split.reduce((w, s) => w + s, 0);
      const roof = [total - cut, ...split].map((w, i) => ({
        id: 'top' + i,
        containerId: 'roof' + i,
        footprint: [w - 2, 63] as const,
      }));
      const rooms = Array.from({ length: count }, (_, i) => ({ id: 's' + i, parentId: 'r' }));
      const port: Port = {
        id: 'end',
        side: reverse ? 'uMin' : 'uMax',
        u: reverse ? 0 : 3,
        v: 31.5,
        z: 0,
      };
      const go = { ...edge('go', 'a', id), weight: 0, target: { entityId: id, portId: 'end' } };
      const graph: LayoutGraph = {
        containers: [
          root,
          ...roof.map(({ containerId: id }) => ({ id, parentId: 'r' })),
          ...rooms,
          { id: 'left', parentId: 'r' },
          ...(!reverse ? along : []),
          { id, parentId: 'r', ports: [port] },
          ...(reverse ? along : []),
          { id: 'right', parentId: 'r' },
          { id: 'floor', parentId: 'r' },
        ],
        nodes: [
          ...roof,
          ...rooms.map(({ id: containerId }, i) => ({
            id: 'f' + i,
            containerId,
            footprint: [96 / count - 2, 62] as const,
          })),
          ...along.map(({ id: containerId }) => ({
            id: 'n' + containerId,
            containerId,
            footprint: [1, 61] as const,
          })),
          { id: reverse ? 'c' : 'a', containerId: 'left', footprint: [1, 61] },
          { id: 'b', containerId: id, footprint: [1, 61] },
          { id: reverse ? 'a' : 'c', containerId: 'right', footprint: [1, 61] },
          { id: 'bottom', containerId: 'floor', footprint: [total - 2, 60] },
        ],
        landmarks: [],
        edges: [go, { ...go, id: 'back', source: go.target, target: go.source }],
      };
      const layout = layoutGraph(graph, { ...tight, placementMode: () => mode });
      const index = prepareRouteIndex(layout);
      const row = index.ends.get('roof0')!.region.tile!.sides.vMax.filter((f) => f.contact);
      expect(row).toHaveLength(count + 3 + offset - Math.floor(cut / 3));
      const visits = trackVisits(row.slice(0, count));
      const result = routeEdgePath(index, 'go');
      const points = result.route!.points;
      expect(routeEdgePath(index, 'back').route!.points).toEqual(points.toReversed());
      // The optional docked exit can check the first neighboring face.
      expect(visits.size).toBeLessThanOrEqual(mode === 'docked' ? 1 + split.length : 0);
      // Adjacent approaches can turn above the floor, saving two units.
      const splitLength = split.length === 2 && !offset ? 101 : 103;
      const [length, bends] =
        mode === 'continuous'
          ? ([39, 3] as const)
          : ([split.length ? splitLength : 41, 5] as const);
      expect(metrics(points)).toEqual([length + 3 * offset, bends]);
      expect(result.doors).toHaveLength(mode === 'docked' ? (split.length ? 1 : 3) : 0);
      checkGeometry(layout, go, points, graph);
      return points;
    }
    for (const offset of [0, 3]) {
      for (const split of [[], [4], [3, 3]]) {
        for (const reverse of [false, true]) {
          const expected = run(4, '0', reverse, split, offset);
          for (const id of ['z', '0']) {
            expect(run(32, id, reverse, split, offset)).toEqual(expected);
          }
        }
      }
    }
  },
);

it.each(['continuous', 'docked'] as const)(
  'avoids both addressed rooms after the first %s crossing',
  (mode) => {
    // At the right edge, enter the cap and descend into C. B blocks
    // the direct approach to A, while the source blocks the way above.
    // The lower room connects C to A regardless of the row to its left.
    function run(count: number, id: string) {
      const row = Array.from({ length: count }, (_, i) => 's' + i);
      const graph: LayoutGraph = {
        containers: [
          root,
          { id, parentId: 'r', ports: [{ id: 'p', side: 'uMax', u: 102, v: 32.5, z: 0 }] },
          ...['cap', ...row, 'A'].map((id) => ({ id, parentId: 'r' })),
          { id: 'B', parentId: 'r', ports: [{ id: 'p', side: 'uMin', u: 0, v: 32, z: 0 }] },
          { id: 'C', parentId: 'r' },
          { id: 'floor', parentId: 'r' },
        ],
        nodes: [
          { id: 'start', containerId: id, footprint: [100, 63] },
          { id: 'top', containerId: 'cap', footprint: [1, 63] },
          ...row.map((containerId) => ({
            id: 'n' + containerId,
            containerId,
            footprint: [96 / count - 2, 62] as const,
          })),
          ...['A', 'B', 'C'].map((containerId) => ({
            id: 'n' + containerId,
            containerId,
            footprint: [1, 62] as const,
          })),
          { id: 'bottom', containerId: 'floor', footprint: [103, 61] },
        ],
        landmarks: [],
        edges: [{ ...edge('go', id, 'B', 'p'), target: { entityId: 'B', portId: 'p' }, weight: 0 }],
      };
      const layout = layoutGraph(graph, { ...tight, placementMode: () => mode });
      const index = prepareRouteIndex(layout);
      const below = index.ends.get(id)!.region.tile!.sides.vMax;
      expect(below).toHaveLength(count + 2);
      const visited = trackVisits(below.slice(0, count));
      const points = routeEdgePath(index, 'go').route!.points;
      // The docked exit probes can reach the two nearest tiles to the left.
      for (const tile of visited) {
        expect(below.slice(count - 2, count).some((face) => face.to === tile)).toBe(true);
      }
      checkGeometry(layout, graph.edges[0]!, points, graph);
      const [length, turns] = metrics(points);
      expect(length + turns).toBeLessThanOrEqual(mode === 'continuous' ? 138.5 : 152.5);
      return points;
    }
    for (const id of ['0', 'z']) {
      expect(run(32, id)).toEqual(run(4, id));
    }
  },
);

it.each(['continuous', 'docked'] as const)(
  'bounds a blocked %s approach from either end of the edge',
  (mode) => {
    // All rows have the same width. Only the subdivision of the left
    // 96 units varies. Neither entrance nor its neighbors move.
    function run(
      count: number,
      reverse: boolean,
      shape: 'inside' | 'corner' | 'outside' | 'rim' | 'staggered' | 'reentry',
      offset = 0,
      origin = { u: offset ? 2 ** 52 - 108 + offset : 0, v: 0 },
    ) {
      const source = reverse ? 'z' : 'a';
      const target = 'm';
      const widths = [96, 3, 3, 3, 3];
      const divided = [...new Array<number>(count - 2).fill(90 / (count - 2)), 3, 3, 3, 3, 3, 3];
      const rim = shape === 'rim';
      const rows = {
        inside: [[102, 3, 3], divided, [108]],
        rim: [[105, 3], divided, [108]],
        staggered: [[105, 3], divided, [108]],
        outside: [widths, divided, widths],
        corner: [divided, [105, 3], [108]],
        reentry: [divided, [102, 3, 3], [102, 3, 3]],
      }[shape];
      const rooms = rows.flatMap((row, i) =>
        row.map((width, j) => {
          const height = 65 - i;
          const id = row === divided && j < count ? 's' + j : 'room' + i + '-' + j;
          const box = { id, parentId: 'r' };
          function end(id: string, side: Port['side'], u: number, v: number) {
            return { ...box, id, ports: [{ id: 'p', side, u, v, z: 0 }] };
          }
          let container: LayoutGraph['containers'][number] = box;
          if (shape === 'staggered') {
            if (i === 0 && j === 1) {
              container = end(source, 'vMax', 1, height);
            }
            if (i === 1 && j === count + 1) {
              container = end(target, 'uMin', 0, height / 2);
            }
          } else if (rim || shape === 'inside') {
            if (i === 0 && !j) {
              container = end(source, 'vMax', width - (rim ? 1 : 1.5), height);
            }
            if (i === 1 && j === count + (rim ? 3 : 2)) {
              container = end(target, 'uMax', width, height / 2);
            }
          } else if (shape === 'corner' || shape === 'reentry') {
            if (i === 0 && j === count + (shape === 'corner' ? 3 : 2)) {
              container = end(source, 'uMin', 0, height / 2);
            }
            if (i === 1 && !j) {
              container = end(target, 'uMax', width, height / 2);
            }
          } else if (i !== 1 && !j) {
            container = end(i ? target : source, 'vMin', width - 1.5, 0);
          }
          const node = {
            id: 'n' + id,
            containerId: container.id,
            footprint: [width - 2, height - 2] as const,
          };
          return { container, node };
        }),
      );
      const go = {
        ...edge('go', source, target, 'p'),
        weight: 0,
        target: { entityId: target, portId: 'p' },
      };
      const graph: LayoutGraph = {
        containers: [root, ...rooms.map((r) => r.container)],
        nodes: rooms.map((r) => r.node),
        edges: [go, { ...go, id: 'back', source: go.target, target: go.source }],
        landmarks: [],
      };
      const layout = layoutGraph(graph, { ...tight, origin, placementMode: () => mode });
      const index = prepareRouteIndex(layout);
      const row = Array.from({ length: count }, (_, i) => ({
        to: index.ends.get('s' + i)!.region.tile!,
      }));
      const visits = trackVisits(row);
      let reads = 0;
      // A ray or a clearance query can touch a room without following its contacts.
      if (shape === 'staggered') {
        for (let i = 0; i < count; i++) {
          const r = index.ends.get('s' + i)!.region,
            tile = r.tile!;
          Object.defineProperty(r, 'tile', {
            get() {
              reads++;
              return tile;
            },
          });
        }
      }
      // In the last case the bottom entrance opens directly into the
      // last fragment of the subdivided region. It can reach the rim
      // through the four small rooms on its right.
      const points = routeEdgePath(index, 'go').route!.points;
      expect(routeEdgePath(index, 'back').route!.points).toEqual(points.toReversed());
      checkGeometry(layout, go, points, graph);
      if (shape === 'reentry') {
        // From the top margin the walk can reenter beside the obstacle.
        // Docked exit probes can reach two more neighbors on the left.
        const near = row.slice(mode === 'continuous' ? -1 : -3);
        for (const tile of visits) {
          expect(near.some((face) => face.to === tile)).toBe(true);
        }
        expect(metrics(points)).toEqual(mode === 'continuous' ? [144.5, 8] : [203.5, 12]);
      } else {
        expect(visits.size).toBeLessThanOrEqual(shape === 'outside' ? 6 : 1);
      }
      if (shape === 'staggered') {
        // The large room above both ports saves a trip to the floor.
        // A shorter chain of contacts through the floor costs 105 + 5.
        expect(reads).toBe(0);
        expect(metrics(points)).toEqual([42, 5]);
      }
      if (shape === 'inside') {
        expect(metrics(points)).toEqual(mode === 'continuous' ? [102.5, 5] : [106.5, 9]);
      }
      if (rim) {
        // The last room opens on three sides. A turn at its right
        // edge avoids a detour around the entire shelf (102 + 5).
        // Moving the usable turn left adds at most two units per step.
        const [length, turns] = metrics(points);
        expect(length + turns).toBeLessThanOrEqual(107 + 2 * offset);
      }
      return points;
    }
    if (mode === 'continuous') {
      // Move the precision boundary to the floor, beyond the ports or
      // across both axes in the unrelated part of the row.
      for (const origin of [
        { u: 0, v: 0 },
        { u: 0, v: 2 ** 52 - 131 },
        { u: 0, v: 2 ** 52 - 70 },
        { u: -(2 ** 52) - 95, v: 2 ** 52 - 131 },
      ]) {
        for (const reverse of [false, true]) {
          expect(run(32, reverse, 'staggered', 0, origin)).toEqual(
            run(17, reverse, 'staggered', 0, origin),
          );
        }
      }
      // The port projects off the center of the common side. Move the
      // last representable half step across the neighboring rooms.
      for (const offset of [0, 4, 6, 9]) {
        for (const reverse of [false, true]) {
          expect(run(32, reverse, 'rim', offset)).toEqual(run(17, reverse, 'rim', offset));
        }
      }
    }
    for (const shape of ['inside', 'corner', 'outside', 'reentry'] as const) {
      for (const reverse of [false, true]) {
        expect(run(32, reverse, shape)).toEqual(run(17, reverse, shape));
      }
    }
  },
);

it('compares approaches to the outside without opening an unrelated row of rooms', () => {
  const height = 384;
  const width = 640;
  function run(id: string, count: number, right: number, v: number, step = 3) {
    const narrow = Array.from({ length: count }, (_, i) => 's' + i);
    const add = (id: string, w: number, h: number, port?: Port) => ({
      room: { id, parentId: 'r', ports: port ? [port] : [] },
      node: { id: 'n' + id, containerId: id, footprint: [w - 2, h - 2] as const },
    });
    const middle = width - height - step * right;
    const boxes = [
      add('left', height, height + 1),
      add(id, width - height - 4, height + 1, { id: 'p', side: 'vMin', u: 1, v: 0, z: 0 }),
      add('cap', 4, height + 1),
      add('corner', height / 2, height),
      ...narrow.map((name) => add(name, height / (2 * count), height)),
      add('b', middle, height - 1, { id: 'p', side: 'uMax', u: middle, v: 1, z: 0 }),
      ...Array.from({ length: right }, (_, i) => add('c' + i, step, height - 1)),
      add('floor', width, height - 2),
    ];
    const go = { ...edge('go', 'b', id, 'p'), weight: 0, target: { entityId: id, portId: 'p' } };
    const graph: LayoutGraph = {
      containers: [root, ...boxes.map(({ room }) => room)],
      nodes: boxes.map(({ node }) => node),
      edges: [go, { ...go, id: 'back', source: go.target, target: go.source }],
      landmarks: [],
    };
    const layout = layoutGraph(graph, {
      ...tight,
      origin: { u: 0, v },
      placementMode: () => 'continuous',
    });
    const index = prepareRouteIndex(layout);
    const seen = new Set<number>();
    for (const [i, name] of narrow.entries()) {
      const room = index.ends.get(name)!.region;
      const tile = room.tile!;
      Object.defineProperty(room, 'tile', {
        get() {
          seen.add(i);
          return tile;
        },
      });
    }
    const p = routeEdgePath(index, 'go').route!.points;
    expect(routeEdgePath(index, 'back').route!.points).toEqual(p.toReversed());
    checkGeometry(layout, go, p, graph);
    expect(p.every(({ u }) => u > height + 2)).toBe(true);
    // A chain longer than the optional inward walk requires widening
    // the clearance search. Its extent follows the approach on the
    // right, even when the ports are hundreds of units apart.
    const throughCap = right <= 16 && step === 3;
    expect(seen.size).toBeLessThanOrEqual(throughCap ? 0 : 2 * right);
    const [length, bends] = metrics(p);
    if (throughCap) {
      // The short way through the cap avoids a full trip to the floor.
      expect([length, bends]).toEqual([width + 3 * right - 5, 5]);
    } else {
      expect(length + bends).toBeLessThanOrEqual(width + step * right + 12);
    }
    return p;
  }
  const shift = 2 ** 52 - height - 4;
  for (const id of ['a', 'z']) {
    // A wide approach forces the clearance window past the entire
    // subdivision to the left. One border can face every room in it.
    expect(run(id, 64, 16, shift, 12)).toEqual(run(id, 32, 16, shift, 12));
    for (const right of [4, 6, 18]) {
      for (const v of right > 16 ? [shift] : [0, shift]) {
        expect(run(id, 64, right, v)).toEqual(run(id, 16, right, v));
      }
    }
  }
});
