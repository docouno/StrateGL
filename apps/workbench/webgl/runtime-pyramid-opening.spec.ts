import { expect, test } from '@playwright/test';
import { delivery, pyramidPage, readState, ready, version } from './pyramid-fixture.js';

test('fits the visible ground when a port exceeds the isometric zoom range', async ({ page }) => {
  const initial = delivery({
    containers: [
      { id: 'R', parentId: null, ports: [{ id: 'p', side: 'uMin', u: 0, v: 1, z: 1_000_000 }] },
    ],
    nodes: [{ id: 'n', containerId: 'R' }],
    edges: [],
    landmarks: [],
  });
  await pyramidPage(page, { initial, mode: 'isometric' });
  await ready(page);
  expect((await page.evaluate(readState)).instances).toBeGreaterThan(0);
  await page.mouse.click(320, 210);
  expect((await page.evaluate(readState)).selection).toHaveLength(1);
  expect(await page.evaluate(() => window.pyramidLab.calls.length)).toBe(1);
});

for (const mode of ['plan', 'isometric'] as const) {
  test('checks the advanced pose on the first ' + mode + ' frame', async ({ page }) => {
    await pyramidPage(page, { mode, motion: true });
    await ready(page);
    const result = await page.evaluate(async () => {
      const { engine, step } = window.runtimeLab;
      const { scene, calls } = window.pyramidLab;
      const before = engine.project(0, 0, 0, { x: 0, y: 0 });
      engine.setScene(scene);
      await Promise.resolve();
      engine.flyTo({ centerU: 1_000_000, centerV: 0, zoom: 32 }, 1);
      const stats = step(32);
      return {
        before,
        after: engine.project(0, 0, 0, { x: 0, y: 0 }),
        state: stats.pyramid?.state,
        draws: stats.submittedInstances,
        idle: stats.idle,
        reads: calls.length,
      };
    });
    expect(result.after).toEqual(result.before);
    expect(result.draws).toBeGreaterThan(0);
    expect(result).toMatchObject({ state: 'ready', idle: true, reads: 2 });
  });
}

test('fits after a projection switch and when the old view only touches the root', async ({
  page,
}) => {
  await pyramidPage(page);
  await ready(page);
  const proof = await page.evaluate(
    async (other) => {
      const { engine, step } = window.runtimeLab;
      const { calls, scene, prepare } = window.pyramidLab;
      const project = (u: number, v: number) => engine.project(u, v, 0, { x: 0, y: 0 });
      const origin = project(0, 0);
      engine.flyTo({ centerU: -10, centerV: 5, zoom: 32 }, 0);
      engine.setScene(scene);
      await Promise.resolve();
      step();
      const refitted = project(0, 0);
      engine.setScene(prepare(other));
      await Promise.resolve();
      engine.setViewMode('isometric');
      const stats = step();
      const { minU, maxU, minV, maxV } = engine.interaction.getTarget('R')!.bounds;
      return {
        origin,
        refitted,
        reads: calls.length,
        idle: stats.idle,
        corners: [
          project(minU, minV),
          project(minU, maxV),
          project(maxU, minV),
          project(maxU, maxV),
        ],
      };
    },
    delivery(undefined, { ...version, view: 'new' }),
  );
  expect(proof.refitted).toEqual(proof.origin);
  expect(proof).toMatchObject({ reads: 3, idle: true });
  for (const { x, y } of proof.corners) {
    expect(x).toBeGreaterThan(7);
    expect(x).toBeLessThan(633);
    expect(y).toBeGreaterThan(7);
    expect(y).toBeLessThan(413);
  }
});

test('a stale rejection cannot overwrite the installation started by its own conversion', async ({
  page,
}) => {
  await pyramidPage(page);
  await ready(page);
  await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const { scene } = window.pyramidLab;
    // Exercise malformed rejection reasons from untyped suppliers.
    const reason = {
      toString() {
        engine.setScene(scene);
        return 'stale';
      },
    } as unknown as Error;
    engine.setScene({
      limits: scene.limits,
      source: { root: scene.source.root, loadChildren: () => Promise.reject(reason) },
    });
  });
  await ready(page);
  expect(await page.evaluate(() => window.pyramidLab.states)).toEqual([
    'loading',
    'ready',
    'loading',
    'loading',
    'ready',
  ]);
  const error = await page.evaluate(async () => {
    const { engine, ticks } = window.runtimeLab;
    const { scene } = window.pyramidLab;
    const reason = Object.create(null) as Error;
    engine.setScene({
      limits: scene.limits,
      source: { root: scene.source.root, loadChildren: () => Promise.reject(reason) },
    });
    await ticks(1);
    return engine.getStats().pyramid?.error?.message;
  });
  expect(error).toBe('Pyramid source failed');
});

test('an abort listener cannot capture authority over the next installation', async ({ page }) => {
  await pyramidPage(page, { controlled: true });
  await ready(page);
  const proof = await page.evaluate(async () => {
    const { engine, step } = window.runtimeLab;
    const { calls, scene } = window.pyramidLab;
    let captured = engine.interaction;
    let aborted = false;
    calls[0]!.signal.addEventListener('abort', () => {
      aborted = true;
      captured = engine.interaction;
    });
    engine.setScene(scene);
    await Promise.resolve();
    step();
    let rejected = false;
    try {
      captured.sync({ selection: ['n0'] });
    } catch {
      rejected = true;
    }
    const before = engine.interaction.selection;
    engine.interaction.sync({ selection: ['n0'] });
    return {
      aborted,
      rejected,
      before,
      after: engine.interaction.selection,
      stale: captured.selection,
    };
  });
  expect(proof).toEqual({ aborted: true, rejected: true, before: [], after: ['n0'], stale: [] });
});

test('stale camera and preview options cannot mutate a new local scene', async ({ page }) => {
  await pyramidPage(page);
  await ready(page);
  const proof = await page.evaluate(async () => {
    const { engine, step, layout, scene } = window.runtimeLab;
    const center = () => engine.project(1_000_008, -999_992, 0, { x: 0, y: 0 });
    const replace = () => engine.setScene(layout.packScene(scene(1_000_000)));
    const bounds = engine.interaction.getTarget('R')!.bounds;
    const actions = [
      () =>
        engine.flyTo(
          {
            get centerU() {
              replace();
              return 0;
            },
            centerV: 0,
            zoom: 1,
          },
          0,
        ),
      () =>
        engine.fitBounds(
          {
            ...bounds,
            get minU() {
              replace();
              return 0;
            },
          },
          { durationMs: 0 },
        ),
      () =>
        engine.fitBounds(bounds, {
          get durationMs() {
            replace();
            return 0;
          },
        }),
      () =>
        engine.setPreviews([
          {
            get key() {
              replace();
              return 'old';
            },
            specimenId: 'absent',
            mode: 'plan',
            rectCss: { x: 0, y: 0, width: 120, height: 100 },
          },
        ]),
    ];
    const result = [];
    for (const act of actions) {
      engine.setScene(window.pyramidLab.scene, { lod: { maxInstances: 32_000 } });
      await Promise.resolve();
      step();
      act();
      const stats = step();
      result.push({
        center: center(),
        visible: stats.submittedInstances > 0,
        local: stats.pyramid === null,
      });
    }
    return result;
  });
  expect(proof).toEqual(Array(4).fill({ center: { x: 320, y: 210 }, visible: true, local: true }));
});

test('does not retarget an entity flight across a map replacement', async ({ page }) => {
  await pyramidPage(page);
  await ready(page);
  const proof = await page.evaluate(() => {
    const { engine, layout, step } = window.runtimeLab;
    const graph = {
      containers: [{ id: 'R', parentId: null }],
      nodes: [{ id: 'n0', containerId: 'R' }],
      edges: [],
      landmarks: [],
    };
    const next = layout.packScene(layout.layoutGraph(graph).scene);
    const previous = engine.interaction.getTarget('n0')?.storage;
    const accepted = engine.flyToEntity('n0', {
      get durationMs() {
        engine.setScene(next);
        return 0;
      },
    });
    step();
    return { previous, accepted, current: engine.interaction.getTarget('n0')?.storage };
  });
  expect(proof).toEqual({ previous: 'pyramid', accepted: false, current: 'snapshot' });
});
