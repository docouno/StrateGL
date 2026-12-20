import { expect, test } from '@playwright/test';
import {
  delivery,
  fullDelivery,
  pyramidPage,
  readState,
  ready,
  version,
} from './pyramid-fixture.js';

test('presents the selectable root before reading any detail and sleeps with reads pending', async ({
  page,
}) => {
  const initial = fullDelivery();
  const hold = initial.parts
    .map(({ ref }) => ref.partId)
    .filter((id) => id !== initial.root.partId);
  await pyramidPage(page, { initial, hold });
  await ready(page);
  const opening = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const { calls } = window.pyramidLab;
    const stats = step();
    const detail = stats.pyramid?.state === 'ready' ? stats.pyramid.detail : null;
    return {
      detail,
      states: calls.map(({ presented }) => presented),
      unchanged: step(500).frameId === stats.frameId,
      idle: engine.getStats().idle,
      target: engine.interaction.getTarget('n0'),
    };
  });
  expect(opening).toMatchObject({
    detail: {
      residentBytes: initial.rootCache.maxBytes,
      residentRecords: initial.rootCache.maxRecords,
      pending: 2,
      budgetBlocked: 0,
    },
    states: [false, true, true],
    unchanged: true,
    idle: true,
    target: { id: 'n0', address: { source: 'peak', partId: initial.root.partId } },
  });
  const surface = page.getByRole('application');
  await surface.press('End');
  await surface.press('Enter');
  expect(await page.evaluate(readState)).toMatchObject({
    active: 'n0 in A',
    selection: ['n0'],
    status: 'ready',
  });
});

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

test('preserves a visible roof above the ground and fits again when it disappears', async ({
  page,
}) => {
  const tower = (metric: number) =>
    delivery(
      {
        containers: [{ id: 'R', parentId: null }],
        nodes: [{ id: 'n', containerId: 'R', heightEnvelope: 64, attributes: { metric } }],
        edges: [],
        landmarks: [],
      },
      { ...version, data: String(metric) },
      { minFreeSlots: 0 },
    );
  await pyramidPage(page, { initial: tower(1), mode: 'isometric' });
  await ready(page);
  const result = await page.evaluate(async (short) => {
    const { engine, step, pixel } = window.runtimeLab;
    const { scene, prepare, calls } = window.pyramidLab;
    const z = Math.fround(0.995 * 64);
    const center = 1.5 - Math.sqrt(1.5) * z;
    const roof = () => engine.project(1.5, 1.5, z, { x: 0, y: 0 });
    engine.flyTo({ centerU: center, centerV: center, zoom: 128 }, 0);
    step();
    const before = { point: roof(), color: pixel(320, 210) };
    // At this pose only the tower needs to be drawn.
    engine.setScene(scene, { lod: { maxInstances: 1 } });
    await window.runtimeLab.ticks(1);
    const first = step();
    const after = { point: roof(), color: pixel(320, 210) };
    engine.setScene(prepare(short), { lod: { maxInstances: 32_000 } });
    await window.runtimeLab.ticks(1);
    const second = step();
    return {
      before,
      after,
      states: [first.pyramid?.state, second.pyramid?.state],
      ground: engine.project(1.5, 1.5, 0, { x: 0, y: 0 }),
      reads: calls.length,
    };
  }, tower(0));
  expect(result.states).toEqual(['ready', 'ready']);
  expect(result.after).toEqual(result.before);
  expect(result.before.color).toEqual([136, 136, 136, 255]);
  expect(result.ground.y).toBeLessThan(420);
  expect(result.reads).toBe(3);
});

test('reports the cost at a visible roof even when the budget rejects the cut', async ({
  page,
}) => {
  const initial = delivery(
    {
      containers: [{ id: 'R', parentId: null }],
      nodes: ['n0', 'n1'].map((id) => ({
        id,
        containerId: 'R',
        heightEnvelope: 64,
        attributes: { metric: 1 },
      })),
      edges: [],
      landmarks: [],
    },
    version,
    { minFreeSlots: 0, reserveRatio: 0 },
  );
  await pyramidPage(page, { initial, mode: 'isometric' });
  await ready(page);
  const proof = await page.evaluate(async () => {
    const { engine, step, pixel } = window.runtimeLab;
    const { scene, calls } = window.pyramidLab;
    const center = 1.5 - Math.sqrt(1.5) * 64 * Math.fround(0.995);
    engine.flyTo({ centerU: center, centerV: center, zoom: 128 }, 0);
    step();
    const before = pixel(320, 210);
    engine.setScene(scene, { lod: { maxInstances: 1 } });
    await window.runtimeLab.ticks(1);
    const failed = step();
    engine.setScene(scene, { lod: { maxInstances: 2 } });
    await window.runtimeLab.ticks(1);
    const retry = step();
    return {
      state: failed.pyramid?.state,
      minimum: failed.requiredInstances,
      submitted: retry.submittedInstances,
      retry: retry.pyramid?.state,
      before,
      after: pixel(320, 210),
      reads: calls.length,
    };
  });
  expect(proof).toMatchObject({
    state: 'error',
    minimum: 2,
    submitted: 2,
    retry: 'ready',
    reads: 3,
  });
  expect(proof.after).toEqual(proof.before);
});

for (const mode of ['plan', 'isometric'] as const) {
  test('discards an unpresented fit after a budget error in ' + mode, async ({ page }) => {
    const map = (count: number, offset: number) =>
      delivery(
        {
          containers: [{ id: 'R', parentId: null }],
          nodes: Array.from({ length: count }, (_, i) => ({
            id: 'n' + i,
            containerId: 'R',
            attributes: { metric: Number(count === 1) },
          })),
          edges: [],
          landmarks: [],
        },
        { ...version, data: String(count), layout: String(offset) },
        { minFreeSlots: 0, origin: { u: offset, v: offset } },
      );
    await pyramidPage(page, { mode, maxInstances: 6, initial: map(1, 0) });
    await ready(page);
    const result = await page.evaluate(
      async (large) => {
        const { engine, step } = window.runtimeLab;
        const { scene, prepare, calls } = window.pyramidLab;
        const origin = () => engine.project(0, 0, 0, { x: 0, y: 0 });
        engine.flyTo({ centerU: 3, centerV: 1, zoom: 32 }, 0);
        const frame = step().frameId;
        const before = origin();
        const lod = { maxInstances: 6 };
        engine.setScene(prepare(large), { lod });
        await window.runtimeLab.ticks(1);
        const failed = step();
        engine.setScene(scene, { lod });
        await window.runtimeLab.ticks(1);
        return {
          frame,
          before,
          failed: failed.frameId,
          state: failed.pyramid?.state,
          required: failed.requiredInstances,
          retry: step().pyramid?.state,
          after: origin(),
          reads: calls.length,
        };
      },
      map(16, 1_000_000),
    );
    expect(result).toMatchObject({ state: 'error', retry: 'ready', reads: 3 });
    expect(result.required).toBeGreaterThan(6);
    expect(result.failed).toBe(result.frame);
    expect(result.after).toEqual(result.before);
  });

  test(
    'cancels an active flight and rejects staged camera moves before the first ' + mode + ' frame',
    async ({ page }) => {
      await pyramidPage(page, { mode, motion: true });
      await ready(page);
      const result = await page.evaluate(async () => {
        const { engine, step } = window.runtimeLab;
        const { scene, calls } = window.pyramidLab;
        const before = engine.project(0, 0, 0, { x: 0, y: 0 });
        engine.flyTo({ centerU: 1_000_000, centerV: 0, zoom: 32 }, 100);
        engine.setScene(scene, { lod: { maxInstances: 32_000 } });
        await window.runtimeLab.ticks(1);
        let stagedError: string | null = null;
        try {
          engine.flyTo({ centerU: 1_000_000, centerV: 0, zoom: 32 }, 1);
        } catch (error) {
          stagedError = error instanceof RangeError ? error.message : String(error);
        }
        const stats = step(32);
        return {
          before,
          after: engine.project(0, 0, 0, { x: 0, y: 0 }),
          stagedError,
          state: stats.pyramid?.state,
          draws: stats.submittedInstances,
          idle: stats.idle,
          reads: calls.length,
        };
      });
      expect(result.after).toEqual(result.before);
      expect(result.draws).toBeGreaterThan(0);
      expect(result).toMatchObject({
        stagedError: 'Engine has no active scene',
        state: 'ready',
        idle: true,
        reads: 2,
      });
    },
  );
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
      const lod = { maxInstances: 32_000 };
      engine.flyTo({ centerU: -10, centerV: 5, zoom: 32 }, 0);
      engine.setScene(scene, { lod });
      await window.runtimeLab.ticks(1);
      step();
      const refitted = project(0, 0);
      engine.setScene(prepare(other), { lod });
      await window.runtimeLab.ticks(1);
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
    const lod = { maxInstances: 32_000 };
    // Exercise malformed rejection reasons from untyped suppliers.
    const reason = {
      toString() {
        engine.setScene(scene, { lod });
        return 'stale';
      },
    } as unknown as Error;
    engine.setScene(
      {
        ...scene,
        source: { ...scene.source, loadPart: () => Promise.reject(reason) },
      },
      { lod },
    );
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
    engine.setScene(
      {
        ...scene,
        source: { ...scene.source, loadPart: () => Promise.reject(reason) },
      },
      { lod: { maxInstances: 32_000 } },
    );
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
    engine.setScene(scene, { lod: { maxInstances: 32_000 } });
    await window.runtimeLab.ticks(1);
    step();
    let rejected = false;
    try {
      captured.sync({ installation: engine.pyramid!, selection: ['n0'] });
    } catch {
      rejected = true;
    }
    const before = engine.interaction.selection;
    engine.interaction.sync({ installation: engine.pyramid!, selection: ['n0'] });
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
      await window.runtimeLab.ticks(1);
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

for (const mode of ['plan', 'isometric'] as const) {
  test('keeps the ground under the pointer inside a long field in ' + mode, async ({ page }) => {
    const gap = mode === 'plan' ? 2 ** 33 : 2 ** 20;
    const initial = delivery(
      {
        containers: [
          { id: 'R', parentId: null },
          { id: 'A', parentId: 'R' },
          { id: 'B', parentId: 'R' },
        ],
        nodes: [],
        edges: [],
        landmarks: [],
      },
      version,
      { gap },
    );
    await pyramidPage(page, { initial, mode });
    await ready(page);
    const colors = await page.evaluate(
      async ({ gap, mode }) => {
        const { engine, pixel, step } = window.runtimeLab;
        engine.flyTo({ centerU: 3.5, centerV: gap / 2 + 5, zoom: mode === 'plan' ? 64 : 8192 }, 0);
        engine.setScene(window.pyramidLab.scene, { lod: { maxInstances: 32_000 } });
        await window.runtimeLab.ticks(1);
        const stats = step();
        return {
          state: stats.pyramid?.state,
          center: pixel(320, 210),
          above: pixel(320, 100),
          edge: pixel(32, 210),
        };
      },
      { gap, mode },
    );
    expect(colors.state).toBe('ready');
    expect(colors.center).toEqual([21, 30, 42, 255]);
    expect(colors.above).toEqual(colors.center);
    expect(colors.edge).toEqual(mode === 'plan' ? [11, 16, 24, 255] : colors.center);
    await page.mouse.click(320, 210);
    expect((await page.evaluate(readState)).selection).toEqual(['R']);
  });

  for (const wide of [false, true]) {
    test(
      'keeps the middle of a long ' + (wide ? 'U' : 'V') + ' face selectable in ' + mode,
      async ({ page }) => {
        const span = wide ? 2 ** 31 : 2 ** 30;
        const initial = delivery(
          {
            containers: [{ id: 'R', parentId: null }],
            nodes: [{ id: 'n', containerId: 'R', footprint: wide ? [span, 1] : [1, span] }],
            edges: [],
            landmarks: [],
          },
          version,
          { minFreeSlots: 0 },
        );
        await pyramidPage(page, { initial, mode });
        await ready(page);
        const samples = await page.evaluate(
          async ({ wide, span, mode }) => {
            const { engine, step, pixel } = window.runtimeLab;
            const lift = mode === 'plan' ? 0 : Math.sqrt(1.5) * Math.fround(0.36);
            const middle = 1 + span / 2;
            engine.flyTo(
              {
                centerU: (wide ? middle : 1.5) - lift,
                centerV: (wide ? 1.5 : middle) - lift,
                zoom: mode === 'plan' ? 4096 : 8192,
              },
              0,
            );
            engine.setScene(window.pyramidLab.scene, { lod: { maxInstances: 32_000 } });
            await window.runtimeLab.ticks(1);
            step();
            // All three points lie within the center texels of the lit indicator.
            return [pixel(80, 90), pixel(320, 210), pixel(560, 330)];
          },
          { wide, span, mode },
        );
        const color = mode === 'plan' ? [144, 144, 144, 255] : [136, 136, 136, 255];
        expect(samples).toEqual([color, color, color]);
        await page.mouse.click(320, 210);
        expect((await page.evaluate(readState)).selection).toEqual(['n']);
      },
    );
  }

  test(
    'preserves the displayed pose across overlapping replacements in ' + mode,
    async ({ page }) => {
      await pyramidPage(page, { mode });
      await ready(page);
      const proof = await page.evaluate(
        async (next) => {
          const { engine, step } = window.runtimeLab;
          const { scene, prepare, calls } = window.pyramidLab;
          const point = () => engine.project(0, 0, 0, { x: 0, y: 0 });
          engine.flyTo({ centerU: 3, centerV: 1, zoom: 32 }, 0);
          step();
          const before = point();
          const lod = { maxInstances: 32_000 };
          const results = [];
          for (const loaded of [false, true]) {
            engine.setScene(prepare(next), { lod });
            if (loaded) {
              await window.runtimeLab.ticks(1);
            }
            engine.setScene(scene, { lod });
            await window.runtimeLab.ticks(1);
            results.push({ state: step().pyramid?.state, point: point() });
          }
          return { before, results, reads: calls.length };
        },
        delivery(undefined, { ...version, data: '2' }),
      );
      expect(proof.reads).toBe(5);
      expect(proof.results).toEqual(Array(2).fill({ state: 'ready', point: proof.before }));
    },
  );

  test(
    'keeps the pose when retrying the same map after a read error in ' + mode,
    async ({ page }) => {
      await pyramidPage(page, { mode });
      await ready(page);
      const result = await page.evaluate(async () => {
        const { engine, step } = window.runtimeLab;
        const { scene } = window.pyramidLab;
        const point = () => engine.project(0, 0, 0, { x: 0, y: 0 });
        engine.flyTo({ centerU: 3, centerV: 1, zoom: 32 }, 0);
        step();
        const before = point();
        const lod = { maxInstances: 32_000 };
        engine.setScene(
          {
            ...scene,
            source: {
              ...scene.source,
              loadPart: () => Promise.reject(new Error('retry')),
            },
          },
          { lod },
        );
        await window.runtimeLab.ticks(1);
        const failed = engine.getStats().pyramid?.state;
        engine.setScene(scene, { lod });
        await window.runtimeLab.ticks(1);
        return { before, failed, ready: step().pyramid?.state, after: point() };
      });
      expect(result.failed).toBe('error');
      expect(result.ready).toBe('ready');
      expect(result.after).toEqual(result.before);
    },
  );
}

test('reads the new root even if the loading observer throws', async ({ page }) => {
  await pyramidPage(page);
  await ready(page);
  const proof = await page.evaluate(async () => {
    const { engine, step } = window.runtimeLab;
    const lab = window.pyramidLab;
    lab.onState = (state) => {
      if (state === 'loading') {
        throw new Error('test observer');
      }
    };
    let threw = false;
    try {
      engine.setScene(lab.scene, { lod: { maxInstances: 32_000 } });
    } catch (error) {
      threw = (error as Error).message === 'test observer';
    }
    await window.runtimeLab.ticks(1);
    return { threw, reads: lab.calls.length, state: step().pyramid?.state };
  });
  expect(proof).toEqual({ threw: true, reads: 2, state: 'ready' });
});

for (const { heights, height, unit, target, price, minimum } of [
  // Only the block reaches this part of the viewport.
  { heights: [23, 28, 29], height: 9.18, unit: true, target: 'R', price: 2, minimum: 2 },
  { heights: [20, 28, 28, 29], height: 9.12, unit: false, target: 'R', price: 4, minimum: 4 },
  // Only the exact roof reaches it. Growing cuts must leave 2% of the retry budget free.
  { heights: [28, 23, 29], height: 10.08, unit: true, target: 'n0', price: 3, minimum: 4 },
  { heights: [28, 20, 28, 29], height: 10.08, unit: false, target: 'n0', price: 4, minimum: 4 },
  {
    heights: [28, ...Array<number>(48).fill(23), 29],
    height: 10.08,
    unit: true,
    target: 'n0',
    price: 50,
    minimum: 52,
  },
]) {
  test(
    (target === 'R' ? 'keeps a visible block' : 'preserves a visible Coarse roof') +
      ' across budget changes with ' +
      heights.length +
      ' objects',
    async ({ page }) => {
      const map = (metric: number) =>
        delivery(
          {
            containers: [{ id: 'R', parentId: null }],
            nodes: heights.map((heightEnvelope, i) => ({
              id: 'n' + i,
              containerId: 'R',
              heightEnvelope,
              footprint: unit ? [1, 1] : [2, 2],
              attributes: { metric: i ? 0 : metric },
            })),
            edges: [],
            landmarks: [],
          },
          { ...version, data: String(metric) },
          { minFreeSlots: 0, reserveRatio: 0 },
        );
      await pyramidPage(page, {
        initial: map(unit && target === 'R' ? 0 : 0.2),
        mode: 'isometric',
      });
      await ready(page);
      const budgets = [1, 2, 3, 4, minimum - 1, minimum, 32_000, minimum];
      const results = await page.evaluate(
        async ({ next, unit, height, budgets }) => {
          const { engine, step, pixel } = window.runtimeLab;
          const { prepare } = window.pyramidLab;
          const ground = unit ? 1.2 : 1.5;
          const center = ground - Math.sqrt(1.5) * height;
          engine.flyTo({ centerU: center, centerV: center, zoom: unit ? 8192 : 1024 }, 0);
          step();
          const poses = [];
          for (const maxInstances of budgets) {
            engine.setScene(prepare(next), { lod: { maxInstances } });
            await window.runtimeLab.ticks(1);
            const stats = step();
            poses.push({
              state: stats.pyramid?.state,
              minimum: stats.requiredInstances,
              price: stats.submittedInstances,
              deferred: stats.deferredExpansions,
              point: engine.project(ground, ground, height, { x: 0, y: 0 }),
              color: pixel(320, 210),
            });
          }
          return poses;
        },
        { next: map(0), unit, height, budgets },
      );
      for (const [i, budget] of budgets.entries()) {
        const result = results[i]!;
        if (budget < minimum) {
          expect(result).toMatchObject({ state: 'error', minimum, price: 0 });
        } else {
          expect(result).toMatchObject({
            state: 'ready',
            minimum: null,
            price,
            deferred: 0,
            point: { x: 320, y: 210 },
            color: results.at(-1)!.color,
          });
        }
      }
      expect(await page.evaluate(() => window.pyramidLab.calls.length)).toBe(1 + budgets.length);
      await page.mouse.click(320, 210);
      expect((await page.evaluate(readState)).selection).toEqual([target]);
    },
  );
}

test('starts the root read before querying the color target and waits for the map to draw', async ({
  page,
}) => {
  const initial = delivery();
  await page.addInitScript(() => {
    const reads: number[] = [];
    Object.defineProperty(window, 'readsAtColorQuery', { value: reads });
    const proto = WebGL2RenderingContext.prototype;
    const extension: (this: WebGL2RenderingContext, name: string) => unknown = Reflect.get(
      proto,
      'getExtension',
    );
    Object.defineProperty(proto, 'getExtension', {
      configurable: true,
      value(this: WebGL2RenderingContext, name: string) {
        if (name === 'EXT_color_buffer_float' && window.pyramidLab) {
          reads.push(window.pyramidLab.calls.length);
        }
        return extension.call(this, name);
      },
    });
  });
  await pyramidPage(page, { initial, hold: [initial.root.partId] });
  await page.waitForFunction(() => window.runtimeLab.engine.getStats().state === 'ready');
  expect(
    await page.evaluate(() => {
      const { calls } = window.pyramidLab;
      const stats = window.runtimeLab.step();
      return {
        readsAtQuery: Reflect.get(window, 'readsAtColorQuery') as number[],
        reads: calls.length,
        frame: stats.frameId,
        state: stats.pyramid?.state,
      };
    }),
  ).toEqual({ readsAtQuery: [1], reads: 1, frame: 0, state: 'loading' });
  await page.evaluate((id) => window.pyramidLab.release(id), initial.root.partId);
  await ready(page);
  expect(await page.evaluate(readState)).toMatchObject({
    root: 'R',
    visible: true,
    status: 'ready',
  });
  expect(
    await page.evaluate(
      (id) => window.pyramidLab.calls.filter((c) => c.ref.partId === id).length,
      initial.root.partId,
    ),
  ).toBe(1);
});
