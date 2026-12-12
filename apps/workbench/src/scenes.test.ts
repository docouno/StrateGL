import { compileWorldPack, Prisms } from 'strategl';
import { expect, it, vi } from 'vitest';
import { buildPreset, fitScene, preparePreset, specimenTargets } from './scenes';

it('builds the 10k workload with reproducible ordered nodes, routes and a separate landmark', () => {
  const first = buildPreset('prisms-10k');
  const second = buildPreset('prisms-10k');
  expect(first).not.toBe(second);
  expect(first.nodes).toHaveLength(10000);
  expect(first.edges).toHaveLength(9900);
  expect(first.routes.map((route) => route.edgeId)).toEqual(first.edges.map((edge) => edge.id));
  expect(first.nodes.map((node) => [node.id, node.attributes])).toEqual(
    second.nodes.map((node) => [node.id, node.attributes]),
  );
  expect(first.landmarks.map((landmark) => landmark.id)).toEqual(['landmark']);
});

it('keeps the two summary regions on the nested grid with all 36 detail rows resident', () => {
  const { placed, snapshot, options } = preparePreset('spatial-summaries');
  expect(options.summaryRegions).toEqual(['A', 'B']);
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
  const placed = buildPreset('multi-footprint');
  const targets = specimenTargets(placed);
  expect(specimenTargets(placed)).toBe(targets);
  expect(targets.size).toBe(3);
  const live = world.specimens.filter((item) => targets.has(item.id));
  expect(live.map((item) => [item.stage, item.footprint, targets.get(item.id)])).toEqual([
    ['stage-5', [1, 1], 'node-1'],
    ['stage-5', [3, 1], 'node-3'],
    ['marker', [3, 2], 'landmark'],
  ]);

  const near = buildPreset('prisms-100');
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
