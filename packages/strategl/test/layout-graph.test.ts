import { expect, it } from 'vitest';
import {
  compileWorldPack,
  createInteractionController,
  createViewportCamera,
  pick,
  Prisms,
} from '../src/index.js';
import {
  buildSpatialIndex,
  createEdgeRouter,
  type Container,
  layoutGraph,
  packScene,
  type LayoutGraph,
  type LayoutOptions,
  type Footprint,
} from '../src/layout.js';

const root = { id: 'root', parentId: null };
function flat(count = 0, sizes: Footprint[] = []): LayoutGraph {
  return {
    containers: [root],
    nodes: Array.from({ length: count }, (_, i) => ({ id: String(i), containerId: root.id })),
    landmarks: sizes.map((footprint, i) => ({
      id: 'm' + i,
      kind: 'marker',
      containerId: root.id,
      footprint,
    })),
    edges: [],
  };
}
const noReserve = { reserveRatio: 0, minFreeSlots: 0 };
const port = { id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 } as const;
const nested: LayoutGraph = {
  containers: [
    root,
    { id: 'wrap', parentId: 'root' },
    { id: 'other', parentId: 'root' },
    { id: 'inner', parentId: 'wrap' },
  ],
  nodes: [
    { id: 'direct', containerId: 'root' },
    { id: 'inside', containerId: 'inner', footprint: [3, 1] as const },
    { id: 'peer', containerId: 'other' },
  ].map((node) => ({ ...node, ports: [port], attributes: { metric: 0 } })),
  landmarks: [{ id: 'marker', kind: 'fixture', containerId: 'root', footprint: [3, 2] }],
  edges: [
    {
      id: 'cross',
      source: { entityId: 'direct', portId: 'entry' },
      target: { entityId: 'peer', portId: 'entry' },
      directed: true,
      weight: 2.5,
      metadata: { label: 'sample' },
    },
  ],
};

it('packs and picks original entities and deepest ground through both projections', () => {
  const { scene, leaves } = layoutGraph(nested);
  const block = leaves[0]!;
  expect(block).toMatchObject({
    id: 'b:root',
    logicalContainerId: 'root',
    spanU: 5,
    spanV: 6,
    grid: { u: block.u + 1, v: block.v + 4, columns: 2, rows: 1, occupied: 1 },
  });
  expect(leaves.map((l) => l.id)).toEqual(['b:root', 'p:inner', 'p:other']);
  expect(scene.placements[0]).toMatchObject({ entityId: 'direct', u: block.u + 1, v: block.v + 4 });
  expect(scene.placements[3]).toMatchObject({ entityId: 'marker', u: block.u + 1, v: block.v + 1 });
  expect(scene.corridors).toEqual([]);
  expect(scene.routes).toEqual([]);
  const snapshot = packScene(scene);
  const index = buildSpatialIndex(snapshot);
  const world = compileWorldPack(Prisms);
  const controller = createInteractionController({ snapshot });
  expect(controller.getTarget('b:root')).toBeNull();
  expect(index).toMatchObject({ entityCount: 4, fragmentCount: 4 });
  expect(snapshot.edges).toEqual(nested.edges);
  expect([...snapshot.edgeSpans.offsets]).toEqual([0, 0]);
  for (const mode of ['plan', 'isometric'] as const) {
    const camera = createViewportCamera({
      mode,
      centerU: 8,
      centerV: 8,
      widthCss: 1200,
      heightCss: 900,
      zoom: 32,
    });
    function at(u: number, v: number, z = 0) {
      const { x, y } = camera.project(u, v, mode === 'plan' ? 0 : z, { x: 0, y: 0 });
      return pick({ snapshot, index, world, camera, xCss: x, yCss: y });
    }
    for (const placed of scene.placements) {
      const node = [...nested.nodes, ...nested.landmarks].find((n) => n.id === placed.entityId)!;
      const [w, h] = node.footprint ?? [1, 1];
      const marker = node.id === 'marker';
      const target = {
        kind: marker ? 'landmark' : 'node',
        id: node.id,
        containerId: node.containerId,
        fragmentId: 'p:' + node.containerId,
      };
      expect(controller.getTarget(node.id)).toMatchObject(target);
      expect(at(placed.u + w / 2, placed.v + h / 2, marker ? 0.61 : 0.36)).toMatchObject(target);
    }
    expect(at(block.u + 3.5, block.v + 4.5)).toMatchObject({ kind: 'container', id: 'root' });
    const inner = leaves[1]!;
    expect(at(inner.u + 1.5, inner.v + 3.5)).toMatchObject({ kind: 'container', id: 'inner' });
  }
});

it('reserves only grid cells and omits the grid if no cells are requested', () => {
  expect(layoutGraph(flat()).leaves[0]).toMatchObject({
    spanU: 3,
    spanV: 3,
    grid: { columns: 1, rows: 1, occupied: 0 },
  });
  expect(layoutGraph(flat(), noReserve).leaves[0]).toMatchObject({
    spanU: 3,
    spanV: 3,
    grid: null,
  });
  const site = flat(0, [[3, 2]]);
  expect(layoutGraph(site).leaves[0]).toMatchObject({
    spanU: 5,
    spanV: 6,
    grid: { u: 1, v: 4, occupied: 0 },
  });
  expect(layoutGraph(site, noReserve).leaves[0]).toMatchObject({ spanU: 5, spanV: 4, grid: null });
  expect(layoutGraph(flat(12)).leaves[0]).toMatchObject({
    spanU: 9,
    spanV: 9,
    grid: { columns: 4, rows: 4, occupied: 12 },
  });
  expect(layoutGraph(flat(12), noReserve).leaves[0]!.grid).toMatchObject({ columns: 4, rows: 3 });
  expect(layoutGraph(flat(12), { reserveRatio: 1 }).leaves[0]!.grid).toMatchObject({
    columns: 5,
    rows: 5,
  });
  expect(layoutGraph(flat(1), { minFreeSlots: 5 }).leaves[0]!.grid).toMatchObject({
    columns: 3,
    rows: 2,
  });
  expect(layoutGraph(nested, noReserve).leaves[0]!.grid?.columns).toBe(1);
});

it('checks container ports against final dimensions and permits unnamed container endpoints', () => {
  const base = flat();
  const graph = {
    ...base,
    containers: [{ ...root, ports: [{ ...port, side: 'uMax' as const, u: 3 }] }],
    edges: [
      {
        id: 'self',
        source: { entityId: 'root', portId: 'entry' },
        target: { entityId: 'root' },
        directed: true,
      },
    ],
  };
  const first = layoutGraph(graph);
  expect(packScene(first.scene).edges).toEqual(graph.edges);
  expect(() => layoutGraph(graph, { minFreeSlots: 2 })).toThrow('root/entry');
  expect(layoutGraph(graph)).toEqual(first);
});

it('retains the endpoint name that passed the port check', () => {
  let reads = 0;
  const graph = {
    ...nested,
    edges: [
      {
        ...nested.edges[0]!,
        source: {
          entityId: 'direct',
          get portId() {
            return ++reads === 1 ? 'entry' : 'missing';
          },
        },
      },
    ],
  };
  const { scene } = layoutGraph(graph);
  expect(reads).toBe(1);
  expect(packScene(scene).edges).toEqual(nested.edges);
});

it('uses the checked layout values throughout the tree', () => {
  let uReads = 0;
  let reserveReads = 0;
  const actual = layoutGraph(nested, {
    origin: {
      get u() {
        return ++uReads === 1 ? 7 : NaN;
      },
      v: -2,
    },
    get minFreeSlots() {
      return ++reserveReads === 1 ? 100 : 0;
    },
  });
  expect(actual).toEqual(layoutGraph(nested, { origin: { u: 7, v: -2 }, minFreeSlots: 100 }));
  expect([uReads, reserveReads]).toEqual([1, 1]);
});

it('captures both origin coordinates before the next option reuses the point', () => {
  function options(u: number) {
    const point = { u, v: -2 };
    return {
      get origin() {
        return point;
      },
      get placementMode() {
        point.u = 0;
        point.v = 0;
        return () => 'docked' as const;
      },
    };
  }
  const expected = layoutGraph(nested, { origin: { u: 7, v: -2 }, placementMode: () => 'docked' });
  expect.soft(layoutGraph(nested, options(7))).toEqual(expected);
  expect(() => layoutGraph(nested, options(0.5))).toThrow('origin.u');
});

it('keeps 10,000 wrappers coincident and leaves the first branching profile unchanged', () => {
  const wrappers = Array.from({ length: 10000 }, (_, i) => ({
    id: 'w' + i,
    parentId: i ? 'w' + (i - 1) : null,
  }));
  const graph = {
    ...nested,
    containers: [
      { ...root, parentId: 'w9999' },
      ...nested.containers.slice(1),
      ...wrappers.reverse(),
    ],
  };
  for (const options of [{}, { padding: 6, gap: 7 }]) {
    const result = layoutGraph(graph, options);
    const base = layoutGraph(nested, options);
    const { spanU, spanV } = base.scene.fragments[0]!;
    expect(result.scene.fragments).toHaveLength(10004);
    expect(new Set(result.scene.fragments.map((f) => f.fragmentId)).size).toBe(10004);
    expect(
      result.scene.fragments
        .slice(0, 10001)
        .every((f) => f.u === 0 && f.v === 0 && f.spanU === spanU && f.spanV === spanV),
    ).toBe(true);
    expect(result.leaves).toEqual(base.leaves);
    expect(result.scene.placements).toEqual(base.scene.placements);
  }
});

it('rejects unsafe dimensions and chunk counts before allocating any cells', () => {
  const invalid: [string, unknown][] = [
    ['options', null],
    ['origin', { origin: null }],
    ['origin.u', { origin: { u: 0.5, v: 2 } }],
    ['world v', { origin: { u: 0, v: Number.MAX_SAFE_INTEGER } }],
    ['gap', { gap: 0 }],
    ['padding', { padding: null }],
    ['padding', { padding: 1.5 }],
    ['minFreeSlots', { minFreeSlots: -1 }],
    ['minFreeSlots', { minFreeSlots: 0.1 }],
    ['reserveRatio', { reserveRatio: NaN }],
    ['reserveRatio', { reserveRatio: null }],
    ['reserveRatio', { reserveRatio: -1 }],
    ['capacity', { reserveRatio: Number.MAX_VALUE }],
    ['width', { padding: Number.MAX_SAFE_INTEGER }],
    ['chunk count', { minFreeSlots: 1e12 }],
  ];
  for (const [field, options] of invalid) {
    expect(() => layoutGraph(nested, options as LayoutOptions)).toThrow(field);
  }
  expect(() => layoutGraph(flat(0, [[2 ** 30, 2 ** 30]]))).toThrow('chunk count');
  expect(layoutGraph(flat(0, [[0xffff_ffff, 1]])).leaves[0]!.spanU).toBe(0x1_0000_0001);
});

it('retains the nested example and its exact separated route by default', () => {
  const layout = layoutGraph(nested);
  expect(layout).toEqual(layoutGraph(nested, { placementMode: () => 'separated' }));
  expect(layout.branches).toEqual([{ parentId: 'p:root', mode: 'separated', contacts: [] }]);
  const result = createEdgeRouter(layout).route('cross');
  expect(result).toEqual({
    status: 'routed',
    edge: nested.edges[0],
    route: {
      edgeId: 'cross',
      points: [
        [3.5, 6],
        [3.5, 5.5],
        [2.5, 5.5],
        [2.5, 1.5],
        [0.5, 1.5],
        [0.5, 20.5],
        [2.5, 20.5],
        [2.5, 21.5],
        [3.5, 21.5],
        [3.5, 22],
      ].map(([u, v]) => ({ u, v })),
    },
  });
});

it('captures only real branch decisions, in source sibling order, after validating the tree', () => {
  const graph = {
    ...nested,
    containers: [
      { id: 'empty', parentId: 'other' },
      { id: 'other', parentId: 'root', ports: [port] },
      { id: 'inner', parentId: 'wrap' },
      { id: 'wrap', parentId: 'root' },
      { id: 'bottom', parentId: 'inner' },
      root,
    ],
  };
  let reads = 0;
  const calls: string[] = [];
  const layout = layoutGraph(graph, {
    get placementMode() {
      reads++;
      return (parent: Container) => {
        expect(Object.isFrozen(parent)).toBe(true);
        expect(Object.keys(parent).sort()).toEqual(['id', 'parentId']);
        calls.push(parent.id);
        return parent.id === 'root' ? ('docked' as const) : ('continuous' as const);
      };
    },
  });
  expect(layout.branches.map((b) => [b.parentId, b.mode])).toEqual([
    ['p:root', 'docked'],
    ['p:other', 'continuous'],
    ['p:inner', 'continuous'],
  ]);
  packScene(layout);
  createEdgeRouter(layout).route('cross');
  expect(reads).toBe(1);
  expect(calls).toEqual(['root', 'other', 'inner']);
  const reject = () => {
    throw new Error('selector failed');
  };
  expect(() =>
    layoutGraph({ ...graph, containers: graph.containers.slice(0, -1) }, { placementMode: reject }),
  ).toThrow(/parent|root/i);
  expect(() => layoutGraph(graph, { placementMode: reject })).toThrow('selector failed');
  for (const bad of [null, 'docked', 1]) {
    expect(() => layoutGraph(flat(), { placementMode: bad as never })).toThrow(/placementMode/);
  }
  const thenable = {
    get then() {
      throw new Error('Unexpected thenable access');
    },
  };
  for (const bad of [
    null,
    undefined,
    'gapless',
    thenable,
    Promise.resolve('continuous'),
    Promise.reject(new Error('async failure')),
  ]) {
    expect(() =>
      layoutGraph(graph, { placementMode: (p) => (p.id === 'inner' ? (bad as never) : 'docked') }),
    ).toThrow(/inner/);
  }
});

it('observes invalid promises without forwarding values or reading host methods', async () => {
  const graph = {
    ...flat(),
    containers: [root, { id: 'a', parentId: 'root' }, { id: 'b', parentId: 'root' }],
  };
  let reads = 0;
  function unexpected() {
    reads++;
    throw new Error('Unexpected access');
  }
  class HostPromise extends Promise<never> {}
  Reflect.defineProperty(HostPromise.prototype, 'catch', { get: unexpected });
  const result = {};
  const fulfilled = Promise.resolve(result);
  Object.defineProperty(result, 'then', { get: unexpected });
  for (const value of [result, fulfilled, HostPromise.reject(new Error('Rejected'))]) {
    expect(() => layoutGraph(graph, { placementMode: () => value as never })).toThrow(
      'Invalid placementMode for root',
    );
  }
  await Promise.resolve();
  expect(reads).toBe(0);
});

it('rejects a fixed container port displaced from its side by a change in placement', () => {
  const containers = [root, { id: 'a', parentId: 'root' }, { id: 'b', parentId: 'root' }];
  const graph = { ...flat(), containers };
  const { spanV } = layoutGraph(graph).scene.fragments[0]!;
  const ports = [{ ...port, side: 'vMax' as const, v: spanV }];
  const source = { ...graph, containers: [{ ...root, ports }, ...containers.slice(1)] };
  expect(layoutGraph(source).scene.fragments[0]!.ports).toEqual(ports);
  for (const mode of ['docked', 'continuous'] as const) {
    expect(() => layoutGraph(source, { placementMode: () => mode })).toThrow(/port/i);
    expect(() => layoutGraph(graph, { placementMode: () => mode, gap: 0 })).toThrow(/gap/);
  }
});
