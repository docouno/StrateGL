import { expect, test } from '@playwright/test';
import { rendered, runtimePage } from './runtime-fixture.js';

test('submits retained coarse shells for a 10k overview and full geometry after zoom', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.mount({ scene: lab.layout.packScene(lab.layout.buildFlatScene({ nodeCount: 10_000 })) });
  });
  await rendered(page);
  const overview = await page.evaluate(() => {
    const { engine, trace } = window.runtimeLab;
    return {
      stats: engine.getStats(),
      triangles: trace.indexed.map(({ count }) => count / 3),
      instances: trace.indexed.reduce((sum, item) => sum + item.instances, 0),
    };
  });
  expect(overview.stats.visibleInstances).toBeGreaterThan(2_500);
  expect(overview.stats.detail).toBe('coarse');
  expect(overview.stats.chunkUploads).toBeGreaterThan(0);
  expect(overview.instances).toBe(10_001);
  expect(Math.max(...overview.triangles)).toBeLessThanOrEqual(12);

  const zoom = await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.resetTrace();
    const accepted = lab.engine.flyToEntity('node-5000', { paddingCss: 40, durationMs: 0 });
    return { accepted, id: lab.engine.getStats().frameId };
  });
  expect(zoom.accepted).toBe(true);
  await rendered(page, zoom.id);
  const closeup = await page.evaluate(() => {
    const { engine, trace, host } = window.runtimeLab;
    return {
      stats: engine.getStats(),
      volumeDraws: trace.indexed.length,
      writes: trace.writes.length,
      drawCount: trace.draws,
      aria: host.querySelectorAll('[data-strategl-a11y="root"]').length,
      entries: host.querySelectorAll('[role="treeitem"]').length,
    };
  });
  expect(closeup.stats.visibleInstances).toBeGreaterThan(0);
  expect(closeup.stats.visibleInstances).toBeLessThanOrEqual(2_000);
  expect(closeup.stats.detail).toBe('full');
  expect(closeup.stats.chunkUploads).toBe(0);
  expect(closeup.volumeDraws).toBeGreaterThan(0);
  expect(closeup.writes).toBe(0);
  expect(closeup.drawCount).toBeGreaterThan(0);
  expect(closeup.aria).toBe(1);
  expect(closeup.entries).toBe(2);

  const pan = await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.resetTrace();
    const id = lab.engine.getStats().frameId;
    lab.engine.panBy(25, -5);
    return id;
  });
  await rendered(page, pan);
  expect(
    await page.evaluate(() => ({
      chunks: window.runtimeLab.engine.getStats().chunkUploads,
      writes: window.runtimeLab.trace.writes.length,
      resolves: window.runtimeLab.trace.resolves,
    })),
  ).toEqual({ chunks: 0, writes: 0, resolves: 1 });
});

test('switches visible object submissions between one coarse box and full assembly parts', async ({
  page,
}) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.mount({ scene: lab.layout.packScene(lab.scene(0, 1)) });
  });
  await rendered(page);

  for (const [zoom, expectedDetail, expectedTriangles] of [
    [10, 'coarse', 12],
    [24, 'full', 36],
  ] as const) {
    const id = await page.evaluate((zoom) => {
      const { engine, resetTrace } = window.runtimeLab;
      resetTrace();
      const id = engine.getStats().frameId;
      engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom }, 0);
      return id;
    }, zoom);
    await rendered(page, id);
    const result = await page.evaluate(() => {
      const { trace, engine } = window.runtimeLab;
      return {
        stats: engine.getStats(),
        triangles: trace.indexed.reduce(
          (sum, { count, instances }) => sum + (count / 3) * instances,
          0,
        ),
        writes: trace.writes.length,
      };
    });
    expect(result.stats).toMatchObject({
      detail: expectedDetail,
      visibleInstances: 1,
      chunkUploads: 0,
    });
    expect(result.triangles).toBe(expectedTriangles);
    expect(result.writes).toBe(0);
  }
});

test('applies CSS-pixel hysteresis to submitted frames across DPRs', async ({ page }) => {
  for (const dpr of [1, 2]) {
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 900,
        height: 600,
        deviceScaleFactor: dpr,
        mobile: false,
      });
      await runtimePage(page);
      await page.evaluate(() => {
        const lab = window.runtimeLab;
        lab.mount({ scene: lab.layout.packScene(lab.scene()), viewMode: 'plan' });
      });
      await rendered(page);

      for (const { pitches, detail } of [
        { pitches: [8], detail: 'full' },
        { pitches: [7, 9], detail: 'full' },
        { pitches: [7.99], detail: 'coarse' },
        { pitches: [9.99], detail: 'coarse' },
        { pitches: [10], detail: 'full' },
      ]) {
        const id = await page.evaluate((pitches) => {
          const { engine } = window.runtimeLab;
          const id = engine.getStats().frameId;
          for (const zoom of pitches) {
            engine.flyTo({ centerU: 8, centerV: 8, zoom }, 0);
          }
          return id;
        }, pitches);
        await rendered(page, id);
        expect(await page.evaluate(() => window.runtimeLab.engine.getStats())).toMatchObject({
          detail,
          visibleInstances: 2,
          dpr,
          chunkUploads: 0,
          frameId: id + 1,
        });
      }
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
      await cdp.detach();
    }
  }
});

test('counts individual envelopes in visible chunks and switches at exact density boundaries', async ({
  page,
}) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    const base = lab.scene(0, 2_501);
    lab.mount({
      scene: lab.layout.packScene({
        ...base,
        fragments: [{ ...base.fragments[0]!, u: -16, spanU: 80, spanV: 52 }],
        placements: base.placements.map((p, index) => {
          if (index < 2_000) {
            return { ...p, u: 13, v: 13 };
          }
          return index < 2_500 ? { ...p, u: -10, v: 13 } : { ...p, u: 40, v: 40 };
        }),
      }),
      viewMode: 'plan',
    });
  });
  await rendered(page);

  for (const [centerU, centerV, visibleInstances, detail] of [
    [18, 12, 2_000, 'full'],
    [0, 26, 2_500, 'full'],
    [15, 26, 2_501, 'coarse'],
    [18, 26, 2_001, 'coarse'],
    [18, 12, 2_000, 'full'],
  ] as const) {
    const id = await page.evaluate(
      ({ centerU, centerV }) => {
        const { engine } = window.runtimeLab;
        const id = engine.getStats().frameId;
        engine.flyTo({ centerU, centerV, zoom: 12 }, 0);
        return id;
      },
      { centerU, centerV },
    );
    await rendered(page, id);
    expect(await page.evaluate(() => window.runtimeLab.engine.getStats())).toMatchObject({
      detail,
      visibleInstances,
      chunkUploads: 0,
    });
  }
});
