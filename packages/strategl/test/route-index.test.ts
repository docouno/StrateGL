import { expect, it } from 'vitest';
import { createEdgeRouter, layoutGraph, type GraphLayout } from '../src/layout.js';
import { routeEdge } from '../src/layout/edge-router.js';
import { prepareRouteIndex, type Endpoint, type Region } from '../src/layout/route-index.js';

const root = { id: 'root', parentId: null };
const a = { id: 'a', containerId: 'root' };
const b = { id: 'b', containerId: 'root' };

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
    ...[{ occupied: 1 }, { columns: 0 }, { u: 2 }, { v: 1 }, { rows: 1e10 }].map((delta) => [
      { ...leaf, grid: { ...leaf.grid!, ...delta } },
    ]),
  ]) {
    invalid({ leaves: rows });
  }
  for (const placements of [
    [{ ...first!, u: second!.u }, second!, site!],
    [{ ...first!, u: 2 }, second!, site!],
    [first!, { ...second!, v: second!.v + 2 }, site!],
    [{ ...first!, baseZ: 1 }, second!, site!],
    [first!, second!, { ...site!, v: 2 }],
    [first!, second!, { ...site!, u: 0 }],
    [first!, second!, { ...site!, u: 1.5 }],
  ]) {
    invalid({ scene: { ...scene, placements } });
  }
  invalid({ scene: { ...scene, origin: { u: 1, v: 0 } } });
  invalid({ scene: { ...scene, routes: [{ edgeId: 'e', points: [] }] } });
  invalid({ scene: { ...scene, corridors: [{ id: 'p', points: [] }] } });
});

it('rejects touching siblings and false unary boundaries before a request', () => {
  const siblings = layoutGraph({
    containers: [root, { id: 's', parentId: 'root' }, { id: 't', parentId: 'root' }],
    nodes: [],
    landmarks: [],
    edges: [],
  });
  const { fragments } = siblings.scene;
  const u = fragments[1]!.u + fragments[1]!.spanU;
  const v = fragments[1]!.v;
  expect(() =>
    createEdgeRouter({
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
  const { routing: index } = prepareRouteIndex(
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
    'borrow',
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
  expect(reads).toEqual(['ab', 'a', 'p', 'b', 'p', 'up', 'up', 'up']);
  expect(() => observed.edges.get('other')).toThrow(/Unrelated/);
  expect(() => observed.ends.values()).toThrow(/scan/);
  expect(() => lca.parent).toThrow(/Above/);
});
