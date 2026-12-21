import { expect, it } from 'vitest';
import { createEdgeRouter, layoutGraph, packScene, type GraphLayout } from '../src/layout.js';
import { routeEdge } from '../src/layout/edge-router.js';
import { prepareRouteIndex, type Endpoint, type Region } from '../src/layout/route-index.js';
import { validateSceneSnapshot } from '../src/layout/validate-snapshot.js';

const root = { id: 'root', parentId: null };
const a = { id: 'a', containerId: 'root' };
const b = { id: 'b', containerId: 'root' };

function unitLayout(count: number, minFreeSlots = 1) {
  return layoutGraph(
    {
      containers: [root],
      nodes: Array.from({ length: count }, (_, i) => ({ id: String(i), containerId: 'root' })),
      landmarks: [],
      edges: [{ id: 'e', source: { entityId: '0' }, target: { entityId: '1' }, directed: true }],
    },
    { minFreeSlots },
  );
}

function move(layout: GraphLayout, id: string, u: number, v: number): GraphLayout {
  const { scene } = layout;
  const placements = scene.placements.map((row) => (row.entityId === id ? { ...row, u, v } : row));
  return { ...layout, scene: { ...scene, placements } };
}

it.each([
  { count: 4, columns: 3, rows: 2, v: 3, cellV: 0 },
  { count: 100, columns: 11, rows: 10, v: 19, cellV: 1 },
])(
  'routes through a gap and reuses it with $count objects',
  ({ count, columns, rows, v, cellV }) => {
    const base = unitLayout(count);
    expect(base.leaves[0]!.grid).toEqual({ u: 1, v: 1, columns, rows, occupied: count });
    expect(base.scene.placements[0]).toMatchObject({ u: 1, v: 1 });
    const sparse = move(base, '0', 1, v);
    for (const layout of [sparse, move(sparse, '1', 1, 1)]) {
      const result = createEdgeRouter(layout).route('e');
      expect(result.status).toBe('routed');
      if (result.status === 'routed') {
        expect(result.route.points[0]).toEqual({ u: 1.5, v });
      }
      const snapshot = structuredClone(packScene(layout));
      const { targets, routing } = validateSceneSnapshot(snapshot, {
        collectTargets: true,
        buildRouting: true,
      });
      expect(routing!.ends.get('0')).toMatchObject({ u: 1, v });
      expect(snapshot.chunks[targets!.entityChunks[0]!]).toMatchObject({ cellU: 0, cellV });
      expect(routing!.ends.get('1')).toMatchObject({
        u: layout.scene.placements[1]!.u,
        v: layout.scene.placements[1]!.v,
      });
    }
  },
);

it('validates a few occupied sites without allocating the whole grid', () => {
  const base = unitLayout(2, 2 ** 34);
  const grid = base.leaves[0]!.grid!;
  const u = grid.u + 2 * (grid.columns - 1);
  const v = grid.v + 2 * (grid.rows - 1);
  expect(grid.columns * grid.rows).toBeGreaterThan(2 ** 34);
  expect(prepareRouteIndex(move(base, '0', u, v)).ends.get('0')).toMatchObject({ u, v });
});

it('rejects duplicate, off-grid and miscounted sparse rows before and after transfer', () => {
  const sparse = move(unitLayout(4), '0', 1, 3);
  const leaf = sparse.leaves[0]!;
  const reject = (layout: GraphLayout) => {
    expect(() => packScene(layout)).toThrow();
    expect(() => createEdgeRouter(layout)).toThrow(RangeError);
  };
  for (const occupied of [3, 5]) {
    const leaves = [{ ...leaf, grid: { ...leaf.grid!, occupied } }];
    reject({ ...sparse, leaves });
    expect(() =>
      validateSceneSnapshot(
        { ...packScene(sparse), leaves },
        { collectTargets: true, buildRouting: true },
      ),
    ).toThrow(RangeError);
  }
  for (const u of [1, 1.5, 2, 7, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    reject(move(sparse, '1', u, 3));
    const snapshot = structuredClone(packScene(sparse));
    const cols = snapshot.chunks[0]!.nodes;
    const row = cols.entityIndex.indexOf(1);
    cols.u[row] = u;
    cols.v[row] = 3;
    expect(() =>
      validateSceneSnapshot(snapshot, { collectTargets: true, buildRouting: true }),
    ).toThrow(RangeError);
  }
});

it('requires a separated physical layout with intact slots and safe lanes', () => {
  const layout = layoutGraph({
    containers: [root],
    nodes: [a, b, { ...a, id: 'site', footprint: [3, 2] }],
    landmarks: [],
    edges: [],
  });
  const { scene, leaves } = layout;
  const leaf = leaves[0]!;
  const [first, second, site] = scene.placements;
  const invalid = (patch: Partial<GraphLayout>) =>
    expect(() => createEdgeRouter({ ...layout, ...patch })).toThrow();
  for (const rows of [
    [],
    [leaf, leaf],
    [{ ...leaf, id: 'missing' }],
    [{ ...leaf, u: 1 }],
    [{ ...leaf, grid: null }],
    [{ ...leaf, grid: undefined }],
    ...[
      { occupied: 1 },
      { occupied: -1 },
      { occupied: 1.5 },
      { columns: 0 },
      { u: 2 },
      { v: 1 },
      { rows: 1e10 },
    ].map((delta) => [{ ...leaf, grid: { ...leaf.grid!, ...delta } }]),
  ]) {
    invalid({ leaves: rows as GraphLayout['leaves'] });
  }
  for (const placements of [
    [{ ...first!, u: second!.u }, second!, site!],
    [{ ...first!, u: 2 }, second!, site!],
    [first!, { ...second!, v: second!.v + 4 }, site!],
    [first!, { ...second!, u: first!.u + 4 }, site!],
    [{ ...first!, baseZ: 1 }, second!, site!],
    [first!, second!, { ...site!, v: 2 }],
    [first!, second!, { ...site!, u: 0 }],
    [first!, second!, { ...site!, u: 1.5 }],
  ]) {
    invalid({ scene: { ...scene, placements } });
  }
  invalid({
    scene: {
      ...scene,
      nodes: [a, b, { ...a, id: 'site', footprint: [1.5, 2] }],
    },
  });
  invalid({
    scene: {
      ...scene,
      edges: [
        {
          id: 'neg',
          source: { entityId: 'a' },
          target: { entityId: 'b' },
          directed: true,
          weight: -1,
        },
      ],
    },
  });
  invalid({ scene: { ...scene, origin: { u: 1, v: 0 } } });
  invalid({ scene: { ...scene, routes: [{ edgeId: 'e', points: [] }] } });
  invalid({ scene: { ...scene, corridors: [{ id: 'p', points: [] }] } });
  for (const bad of [
    null,
    undefined,
    42,
    {},
    { scene: null, leaves: [] },
    { scene: { ...scene, origin: null }, leaves },
  ]) {
    expect(() => createEdgeRouter(bad as unknown as GraphLayout)).toThrow(RangeError);
  }
});

it('rejects empty mixed blocks, wrong block addresses, extra unary leaves and multiple roots', () => {
  const mixed = layoutGraph({
    containers: [root, { id: 'c', parentId: 'root' }],
    nodes: [a],
    landmarks: [],
    edges: [],
  });
  const rootLeaf = mixed.leaves.find((l) => l.logicalContainerId === 'root')!;
  const childLeaf = mixed.leaves.find((l) => l.logicalContainerId === 'c')!;
  expect(() =>
    createEdgeRouter({
      ...mixed,
      leaves: [{ ...rootLeaf, id: 'p:root' }, childLeaf],
    }),
  ).toThrow(/mixed block/);
  expect(() =>
    createEdgeRouter({
      ...mixed,
      scene: { ...mixed.scene, nodes: [], placements: [] },
      leaves: [
        { ...rootLeaf, grid: rootLeaf.grid && { ...rootLeaf.grid, occupied: 0 } },
        childLeaf,
      ],
    }),
  ).toThrow(/Empty mixed block/);
  const unary = layoutGraph({
    containers: [root, { id: 'c', parentId: 'root' }],
    nodes: [],
    landmarks: [],
    edges: [],
  });
  expect(() =>
    createEdgeRouter({
      ...unary,
      leaves: [{ ...unary.leaves[0]!, id: 'b:root', logicalContainerId: 'root' }, ...unary.leaves],
    }),
  ).toThrow();
  const twoRoots = layoutGraph({
    containers: [root, { id: 'c', parentId: 'root' }],
    nodes: [],
    landmarks: [],
    edges: [],
  });
  expect(() =>
    createEdgeRouter({
      ...twoRoots,
      scene: {
        ...twoRoots.scene,
        containers: [root, { id: 'c', parentId: null }],
        fragments: [
          twoRoots.scene.fragments[0]!,
          { ...twoRoots.scene.fragments[1]!, spatialHostId: 'c' },
        ],
      },
    }),
  ).toThrow(/one routing root|origin/);
});

it('captures leaves, grids and edges once against mutating getters', () => {
  const layout = layoutGraph({
    containers: [root, { id: 'c', parentId: 'root' }],
    nodes: [a, { id: 'b', containerId: 'c' }],
    landmarks: [],
    edges: [{ id: 'ab', source: { entityId: 'a' }, target: { entityId: 'b' }, directed: true }],
  });
  const rootBlock = { ...layout.leaves[0]! };
  const origU = rootBlock.u;
  let uReads = 0;
  Object.defineProperty(rootBlock, 'u', {
    enumerable: true,
    get() {
      return ++uReads === 1 ? origU : 99999;
    },
  });
  const gridLeaf = { ...layout.leaves[1]!, grid: { ...layout.leaves[1]!.grid! } };
  const origGridU = gridLeaf.grid.u;
  let guReads = 0;
  Object.defineProperty(gridLeaf.grid, 'u', {
    enumerable: true,
    get() {
      return ++guReads === 1 ? origGridU : 0;
    },
  });
  const edgeObj = { ...layout.scene.edges[0]! };
  const origSource = edgeObj.source;
  let sourceReads = 0;
  Object.defineProperty(edgeObj, 'source', {
    enumerable: true,
    get() {
      return ++sourceReads === 1 ? origSource : { entityId: 'missing' };
    },
  });
  let edgesReads = 0;
  const mutatingScene = {
    ...layout.scene,
    get edges() {
      return ++edgesReads === 1 ? [edgeObj] : [];
    },
  };
  const router = createEdgeRouter({
    ...layout,
    scene: mutatingScene,
    leaves: [rootBlock, gridLeaf],
  });
  expect(uReads).toBe(1);
  expect(guReads).toBe(1);
  expect(sourceReads).toBe(1);
  expect(edgesReads).toBe(1);
  const res = router.route('ab');
  expect(res.status).toBe('routed');
  expect(res.edge).toBe(edgeObj);
  expect(sourceReads).toBe(1);
});

it('rejects touching siblings and false unary boundaries before a request', () => {
  const siblings = layoutGraph(
    {
      containers: [root, { id: 's', parentId: 'root' }, { id: 't', parentId: 'root' }],
      nodes: [],
      landmarks: [],
      edges: [],
    },
    { minFreeSlots: 0, reserveRatio: 0 },
  );
  const { fragments } = siblings.scene;
  const u = fragments[1]!.u + fragments[1]!.spanU;
  const v = fragments[1]!.v;
  expect(() =>
    createEdgeRouter({
      ...siblings,
      scene: {
        ...siblings.scene,
        fragments: [fragments[0]!, fragments[1]!, { ...fragments[2]!, u, v }],
      },
      leaves: [siblings.leaves[0]!, { ...siblings.leaves[1]!, u, v }],
    }),
  ).toThrow(/lane/);
  const unary = layoutGraph({
    containers: [root, { id: 's', parentId: 'root' }],
    nodes: [],
    landmarks: [],
    edges: [],
  });
  expect(() =>
    createEdgeRouter({
      ...unary,
      scene: {
        ...unary.scene,
        fragments: [{ ...unary.scene.fragments[0]!, spanU: 5 }, unary.scene.fragments[1]!],
      },
    }),
  ).toThrow(/unary/);
});

it('reads one edge, two owners, two ports and only the two chains below the LCA', () => {
  const ports = [{ id: 'p', u: 0, v: 0, z: 0, side: 'uMin' } as const];
  const edge = {
    id: 'ab',
    source: { entityId: 'a', portId: 'p' },
    target: { entityId: 'b', portId: 'p' },
    directed: true,
  };
  const index = prepareRouteIndex(
    layoutGraph({
      containers: [
        root,
        { id: 'lca', parentId: 'root' },
        { id: 's', parentId: 'lca' },
        { id: 't', parentId: 'lca' },
        { id: 'inner', parentId: 's' },
        { id: 'other', parentId: 'lca' },
      ],
      nodes: [
        { ...a, ports, containerId: 'inner' },
        { ...b, ports, containerId: 't' },
        { ...a, id: 'c', containerId: 'other' },
      ],
      landmarks: [],
      edges: [edge, { ...edge, id: 'other', target: { entityId: 'c' } }],
    }),
  );
  const reads: string[] = [];
  function watch<T>(map: ReadonlyMap<string, T>, allowed: string[]) {
    return new Proxy(map, {
      get(target, key) {
        if (key !== 'get') {
          throw new Error('Unexpected scan');
        }
        return (id: string) => {
          if (!allowed.includes(id)) {
            throw new Error('Unrelated read');
          }
          reads.push(id);
          return target.get(id);
        };
      },
    });
  }
  const ends = new Map<string, Endpoint>();
  const parents: Region[] = [];
  for (const id of ['a', 'b']) {
    const end = index.ends.get(id)!;
    ends.set(id, { ...end, ports: watch(end.ports!, ['p']) });
    for (let r: Region | undefined = end.region; r; r = r.parent) {
      parents.push(r);
    }
  }
  const lca = index.ends.get('lca')!.region;
  for (const r of new Set(parents)) {
    const parent = r.parent;
    Object.defineProperty(r, 'parent', {
      get() {
        if (r.depth <= lca.depth) {
          throw new Error('Above LCA');
        }
        reads.push('up');
        return parent;
      },
    });
  }
  const observed = { ...index, edges: watch(index.edges, ['ab']), ends: watch(ends, ['a', 'b']) };
  expect(routeEdge(observed, 'ab').status).toBe('routed');
  expect(reads).toEqual(['ab', 'a', 'b', 'p', 'p', 'up', 'up', 'up']);
  expect(() => observed.edges.get('other')).toThrow(/Unrelated/);
  expect(() => observed.ends.values()).toThrow(/scan/);
  expect(() => lca.parent).toThrow(/Above/);
});
