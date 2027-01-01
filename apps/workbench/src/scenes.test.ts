import { compileWorldPack, Prisms } from 'strategl';
import { createEdgeRouter, layoutGraph } from 'strategl/layout';
import { expect, it, vi } from 'vitest';
import { buildPreset, fitScene, preparePreset, specimenTargets } from './scenes';
import { placements } from './settings';
import { placementGraph } from './placement-graph';

it('keeps both street maps aligned across a chunk boundary with the same route and tower', () => {
  const sparse = preparePreset('labels-sparse');
  const dense = preparePreset('labels-dense');
  expect(dense.placed.corridors).toEqual(sparse.placed.corridors);
  expect(dense.placed.routes).toEqual(sparse.placed.routes);
  expect(dense.placed.placements).toEqual(expect.arrayContaining([...sparse.placed.placements]));
  for (const names of ['base', 'multilingual'] as const) {
    expect(dense.labels![names]).toEqual(expect.arrayContaining(sparse.labels![names]));
    expect(dense.labels![names]).toHaveLength(dense.placed.nodes.length + 2);
  }
  expect(sparse.snapshot.chunks.filter((c) => c.corridors.pathIndex.includes(0))).toHaveLength(2);
  expect(sparse.options.lod).toBeUndefined();
  expect(sparse.placed.nodes.find((n) => n.id === 'tower')?.attributes).toEqual({ metric: 1 });
});

it('gives region titles and exact items room without changing the neighbor workload', () => {
  const { placed, options, labels } = preparePreset('labels-regions');
  expect(placed).toEqual(buildPreset('lod-regions').placed);
  expect(options.lod?.maxInstances).toBe(2048);
  expect(
    labels!.base.filter((label) => label.kind === 'container').map((label) => label.id),
  ).toEqual(['P', 'L', 'R']);
  expect(labels!.base.find((label) => label.id === 'l0')?.text).toBe('Mill');
});

it.each(['labels-sparse', 'labels-dense', 'labels-regions'] as const)(
  'keeps owner identity and priority fixed across dictionaries for %s',
  (scene) => {
    const { base, multilingual } = preparePreset(scene).labels!;
    expect(multilingual).toHaveLength(base.length);
    for (const [i, { text, ...owner }] of base.entries()) {
      expect(multilingual[i]).toMatchObject(owner);
      expect(multilingual[i]!.text).not.toBe(text);
    }
  },
);

it('builds the 10k workload with reproducible ordered nodes, routes and a separate landmark', () => {
  const first = buildPreset('prisms-10k').placed;
  const second = buildPreset('prisms-10k').placed;
  expect(first).not.toBe(second);
  expect(first.nodes).toHaveLength(10000);
  expect(first.edges).toHaveLength(9900);
  expect(first.routes.map((route) => route.edgeId)).toEqual(first.edges.map((edge) => edge.id));
  expect(first.nodes.map((node) => [node.id, node.attributes])).toEqual(
    second.nodes.map((node) => [node.id, node.attributes]),
  );
  expect(first.landmarks.map((landmark) => landmark.id)).toEqual(['landmark']);
});

it('enables local detail over the entire nested grid and keeps all 36 rows resident', () => {
  const { placed, snapshot, options } = preparePreset('spatial-summaries');
  expect(options).toEqual({ lod: { maxInstances: 48_000 } });
  expect(
    snapshot.fragments.map(({ logicalContainerId, u, v, spanU, spanV }) => [
      logicalContainerId,
      u,
      v,
      spanU,
      spanV,
    ]),
  ).toEqual([
    ['R', 0, 0, 22, 28],
    ['A', 2, 17, 18, 9],
    ['A1', 3, 18, 9, 7],
    ['A2', 14, 18, 5, 5],
    ['B', 2, 2, 13, 11],
  ]);
  expect(snapshot.nodes.map((node) => node.id)).toEqual(
    Array.from({ length: 36 }, (_, i) => 'n' + i),
  );
  expect(
    ['A1', 'A2', 'B'].map((id) => snapshot.nodes.filter((node) => node.containerId === id).length),
  ).toEqual([9, 3, 24]);
  expect(
    snapshot.nodes.filter((node) => node.attributes.metric === 1).map((node) => node.id),
  ).toEqual(['n0', 'n9', 'n12']);
  expect(
    placed.placements
      .filter((p) => p.heightEnvelope !== 1)
      .map((p) => [p.entityId, p.heightEnvelope]),
  ).toEqual([
    ['n0', 4],
    ['n9', 3],
    ['n12', 3],
  ]);
  expect([...specimenTargets(placed).values()]).toEqual(['n0', 'n1']);
});

it.each(placements)('routes both levels of the placement graph in %s', (placement) => {
  const { placed, snapshot, options } = preparePreset('placement-modes', { placement });
  expect(options).toEqual({ routing: true, lod: { maxInstances: 512 } });
  expect([...specimenTargets(placed).values()]).toEqual([
    'tower',
    'inner-0',
    'gate',
    'bar',
    'marker',
  ]);
  const { input } = buildPreset('placement-modes', { placement });
  if (!('scene' in input)) {
    throw new Error('Expected the complete layout');
  }
  const router = createEdgeRouter(input);
  expect(router.route('Cross').status).toBe('routed');
  expect(router.route('Inner').status).toBe('routed');
  const west = snapshot.fragments.find((f) => f.logicalContainerId === 'west')!;
  const east = snapshot.fragments.find((f) => f.logicalContainerId === 'east')!;
  const wing = snapshot.fragments.find((f) => f.logicalContainerId === 'wing')!;
  expect(wing.bounds).toEqual(east.bounds);
  expect(east.u - (west.u + west.spanU)).toBe(placement === 'separated' ? 4 : 0);
  const [root, mixed] = snapshot.branches;
  expect(root).toMatchObject({ parentId: 'p:root', mode: placement });
  expect(mixed).toMatchObject({ parentId: 'p:west', mode: placement });
  if (placement === 'separated') {
    expect(root!.contacts).toEqual([]);
    expect(mixed!.contacts).toEqual([]);
    return;
  }
  expect(root!.contacts).toEqual([
    {
      beforeId: 'p:west',
      afterId: 'p:east',
      axis: 'u',
      at: 11,
      start: 2,
      end: 17,
      portal: placement === 'docked' ? { u: 11, v: 9.5 } : null,
    },
  ]);
  expect(mixed!.contacts).toEqual([
    {
      beforeId: 'b:west',
      afterId: 'p:inner',
      axis: 'v',
      at: 9,
      start: 1,
      end: 8,
      portal: placement === 'docked' ? { u: 4.5, v: 9 } : null,
    },
  ]);
});

it('retains the routed layout leaves in the snapshot and keeps it free of static paths', () => {
  const built = buildPreset('shared-corridors');
  const { placed, snapshot, options } = preparePreset('shared-corridors');
  expect(options).toEqual({ routing: true, lod: { maxInstances: 512 } });
  expect(placed.routes).toEqual([]);
  expect(snapshot.leaves.length).toBeGreaterThan(0);
  expect(snapshot.edgeSpans.startU).toHaveLength(0);
  expect(snapshot.edges.map(({ id }) => id)).toEqual(['A', 'B', 'Blocked']);
  expect('scene' in built.input && 'leaves' in built.input).toBe(true);
  if ('scene' in built.input) {
    const router = createEdgeRouter(built.input);
    for (const id of ['A', 'B']) {
      const result = router.route(id);
      expect(result.status).toBe('routed');
      if (result.status === 'routed') {
        // The two edges share the west exit, then use opposite free
        // sides of the shelf, each across a chunk boundary at v = 16.
        const points = result.route.points;
        expect(points.slice(0, 2)).toEqual([
          { u: 8, v: 9.5 },
          { u: 7.5, v: 9.5 },
        ]);
        const lane = id === 'A' ? 2.5 : 12.5;
        expect(
          points.some(
            (p, i) =>
              p.u === lane && p.v < 16 && points[i + 1]?.u === lane && points[i + 1]!.v > 16,
          ),
        ).toBe(true);
      }
    }
    expect(router.route('Blocked').status).toBe('blocked');
  }
});

it('leaves room for local and cross-chunk moves next to the named references', () => {
  const { placed, snapshot, options } = preparePreset('placement');
  const direct = preparePreset('placement', { lod: false });
  expect(direct.placed).toEqual(placed);
  expect(direct.options).toEqual({ labels: options.labels, routing: true });
  expect(options.lod).toEqual({ maxInstances: 2_048 });
  expect(options.labels?.map(({ id }) => id)).toEqual(['A', 'B', 'Gate', 'Pier']);
  expect(snapshot.leaves[0]?.grid).toEqual({ u: 1, v: 1, columns: 9, rows: 9, occupied: 65 });
  expect(placed.placements).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ entityId: 'A', u: 1, v: 1 }),
      expect.objectContaining({ entityId: 'B', u: 3, v: 1 }),
      expect.objectContaining({ entityId: 'Gate', u: 3, v: 13 }),
      expect.objectContaining({ entityId: 'Pier', u: 7, v: 13 }),
    ]),
  );
  expect(placed.placements.some(({ u, v }) => u === 5 && (v === 15 || v === 17))).toBe(false);
  expect(
    snapshot.chunks.find(({ cellU, cellV }) => cellU === 0 && cellV === 1)?.nodes.u,
  ).toHaveLength(0);
  const { input } = buildPreset('placement');
  if (!('scene' in input)) {
    throw new Error('Expected a grid layout');
  }
  const route = createEdgeRouter(input).route('Link');
  expect(route).toMatchObject({
    status: 'routed',
    edge: { source: { entityId: 'A', portId: 'out' } },
  });
  expect(route.status === 'routed' && route.route.points[0]).toEqual({ u: 1.5, v: 2 });
});

it.each([
  ['harbor-free', 0.5, ['A', 'B', 'E', 'N2']],
  ['harbor-occupied', 2, ['E', 'N2', 'A', 'B']],
] as const)('builds the %s grid before applying saved positions', (harbor, weight, firstRow) => {
  const original = preparePreset('placement').snapshot;
  const { placed, snapshot } = preparePreset('placement', { harbor });
  expect(snapshot.nodes.map(({ id }) => id).sort()).toEqual(
    original.nodes.map(({ id }) => (id === 'N3' ? 'E' : id)).sort(),
  );
  expect(snapshot.leaves[0]?.grid).toEqual({ u: 1, v: 1, columns: 9, rows: 9, occupied: 65 });
  const positions = new Map(placed.placements.map(({ entityId, u, v }) => [entityId, [u, v]]));
  firstRow.forEach((id, i) => expect(positions.get(id)).toEqual([1 + 2 * i, 1]));
  expect(positions.get('Gate')).toEqual([3, 13]);
  expect(positions.get('Pier')).toEqual([7, 13]);
  expect(placed.placements.some(({ u, v }) => u === 5 && v === 17)).toBe(false);
  expect(snapshot.nodes.find(({ id }) => id === 'A')?.attributes.metric).toBe(0.25);
  expect(snapshot.edges.find(({ id }) => id === 'Link')).toMatchObject({
    source: { entityId: 'A', portId: 'out' },
    target: { entityId: 'B' },
    directed: true,
  });
  expect(snapshot.edges.find(({ id }) => id === 'Arrival')).toMatchObject({
    source: { entityId: 'E' },
    target: { entityId: 'N2' },
    directed: true,
    weight,
  });
});

it('translates all placed geometry and fits the physical bounds of the active preset', () => {
  const near = preparePreset('prisms-100');
  const far = preparePreset('far-coords');
  expect(far.placed.origin).toEqual({ u: 1e6, v: -1e6 });
  expect(far.placed.nodes).toEqual(near.placed.nodes);
  expect(far.placed.edges).toEqual(near.placed.edges);
  expect(far.placed.placements.map((p) => ({ ...p, u: p.u - 1e6, v: p.v + 1e6 }))).toEqual(
    near.placed.placements,
  );
  const bounds = near.snapshot.fragments[0]!.bounds;
  const translated = {
    ...bounds,
    minU: bounds.minU + 1e6,
    maxU: bounds.maxU + 1e6,
    minV: bounds.minV - 1e6,
    maxV: bounds.maxV - 1e6,
  };
  const fitBounds = vi.fn();
  fitScene({ fitBounds }, far.snapshot);
  expect(fitBounds).toHaveBeenCalledWith(translated, { paddingCss: 24, durationMs: 0 });
});

it('matches growth, footprint and fallback to the first live entity for each preset', () => {
  const world = compileWorldPack(Prisms);
  const placed = buildPreset('multi-footprint').placed;
  const targets = specimenTargets(placed);
  expect(specimenTargets(placed)).toBe(targets);
  expect(targets.size).toBe(3);
  const live = world.specimens.filter((item) => targets.has(item.id));
  expect(live.map((item) => [item.stage, item.footprint, targets.get(item.id)])).toEqual([
    ['stage-5', [1, 1], 'node-1'],
    ['stage-5', [3, 1], 'node-3'],
    ['marker', [3, 2], 'landmark'],
  ]);

  const near = buildPreset('prisms-100').placed;
  const flatTargets = specimenTargets(near);
  expect(flatTargets.size).toBe(world.specimens.length);
  const first = near.nodes[0]!;
  const recipe = world.resolve({
    source: { type: 'node', footprint: first.footprint!, heightEnvelope: 3 },
    view: { mode: 'isometric' },
    attributes: first.attributes!,
  });
  const item = world.specimens.find(
    (s) => s.stage === recipe.stage && s.footprint[0] === first.footprint![0],
  )!;
  expect(flatTargets.get(item.id)).toBe(first.id);
});

it('lays out equal neighbors with a shared budget and two individually addressable peaks', () => {
  const { placed, options } = preparePreset('lod-regions');
  expect(options.lod?.maxInstances).toBe(154);
  expect(placed.fragments.slice(1)).toMatchObject([
    { logicalContainerId: 'L', u: 2, v: 2, spanU: 19, spanV: 21 },
    { logicalContainerId: 'R', u: 25, v: 2, spanU: 19, spanV: 21 },
  ]);
  expect(placed.nodes.filter((n) => n.footprint![0] === 3)).toHaveLength(10);
  expect(placed.placements.filter((p) => p.heightEnvelope === 4).map((p) => p.entityId)).toEqual([
    'l0',
    'r0',
  ]);
});

it('preserves the small neighbor and branches at every eighth level', () => {
  const { placed, options } = preparePreset('lod-uneven');
  expect(options.lod?.maxInstances).toBe(48_000);
  expect(placed.fragments.slice(1)).toMatchObject([
    { logicalContainerId: 'H', u: 2, v: 2, spanU: 201, spanV: 199 },
    { logicalContainerId: 'S', u: 2, v: 205, spanU: 5, spanV: 3 },
  ]);
  const deep = buildPreset('lod-deep').placed;
  expect(deep.containers).toHaveLength(64 + 8);
  expect(deep.nodes.filter((n) => n.containerId === 'c63')).toHaveLength(9);
  for (let i = 8; i <= 64; i += 8) {
    expect(deep.containers).toContainEqual({ id: 's' + i, parentId: 'c' + (i - 2) });
    expect(deep.nodes.filter((n) => n.containerId === 's' + i)).toHaveLength(4);
  }
});

it('packs the complete 100k grid under a smaller submission limit', () => {
  const { snapshot, options, specimenSource } = preparePreset('lod-flat-100k');
  expect(specimenSource.nodes).toHaveLength(2);
  expect(specimenSource.placements).toHaveLength(2);
  expect([...specimenTargets(specimenSource).values()]).toEqual(['n0', 'n1']);
  expect(options.lod?.maxInstances).toBe(32_000);
  expect(snapshot.chunks).toHaveLength(1764);
  expect(snapshot.fragments).toMatchObject([{ logicalContainerId: 'R', spanU: 665, spanV: 665 }]);
  expect(snapshot.nodes).toHaveLength(100_000);
  expect(snapshot.nodes.every((n, i) => n.containerId === 'R' && n.id === 'n' + i)).toBe(true);
}, 30_000);

it.each(placements)('keeps Cross independent of west under %s', (root) => {
  for (const west of placements) {
    const map = layoutGraph(placementGraph, {
      placementMode: ({ id }) => (id === 'west' ? west : root),
    });
    expect(map.scene.placements).toHaveLength(43);
    const router = createEdgeRouter(map);
    function measure(id: string) {
      const route = router.route(id);
      if (route.status !== 'routed') {
        throw new Error('Unreachable ' + id);
      }
      const points = route.route.points;
      const length = points
        .slice(1)
        .reduce(
          (sum, p, i) => sum + Math.abs(p.u - points[i]!.u) + Math.abs(p.v - points[i]!.v),
          0,
        );
      return [points[0], points.at(-1), length, points.length - 2];
    }
    expect(measure('Cross')).toEqual([
      { u: 5, v: 7.5 },
      { u: root === 'separated' ? 16 : 12, v: 3.5 },
      root === 'continuous' ? 11 : 15,
      root === 'docked' ? 6 : 4,
    ]);
    expect(measure('Inner')).toEqual([
      { u: 5.5, v: 6 },
      { u: 4.5, v: west === 'separated' ? 14 : 12 },
      west === 'continuous' ? 7 : 9,
      west === 'docked' ? 4 : 2,
    ]);
  }
});
