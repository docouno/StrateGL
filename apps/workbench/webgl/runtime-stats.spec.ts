import { expect, test } from '@playwright/test';
import { rendered, runtimePage } from './runtime-fixture.js';

test('measures a continuous series and starts a fresh interval after idle', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    let time = 100;
    Object.defineProperty(performance, 'now', {
      configurable: true,
      value: () => {
        const sample = time;
        time += 2;
        return sample;
      },
    });
    lab.mount({
      scene: lab.layout.packScene(lab.scene()),
      onFrame(id) {
        if (id < 3) {
          time = lab.engine.getStats().frameAtMs! + (id === 1 ? 17 : 90);
          lab.engine.panBy(1, 0);
        }
      },
    });
  });
  await rendered(page, 2);
  const series = await page.evaluate(() => {
    const lab = window.runtimeLab;
    const series = lab.frames.map(({ frameId, frameTimeMs, cpuFramePrepMs, idle }) => ({
      frameId,
      frameTimeMs,
      cpuFramePrepMs,
      idle,
    }));
    const first = lab.engine.getStats();
    const second = lab.engine.getStats();
    return { series, first, second };
  });
  expect(series.series).toEqual([
    { frameId: 1, frameTimeMs: null, cpuFramePrepMs: 2, idle: false },
    { frameId: 2, frameTimeMs: 17, cpuFramePrepMs: 2, idle: false },
    { frameId: 3, frameTimeMs: 90, cpuFramePrepMs: 2, idle: false },
  ]);
  expect(series.first).toEqual(series.second);
  expect(series.second.idle).toBe(true);
  await page.evaluate(() => window.runtimeLab.engine.panBy(1, 0));
  await rendered(page, 3);
  const resumed = await page.evaluate(() => window.runtimeLab.engine.getStats());
  expect(resumed).toMatchObject({ frameId: 4, frameTimeMs: null, cpuFramePrepMs: 2, idle: true });
});
