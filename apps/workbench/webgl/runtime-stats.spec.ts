import { expect, test } from '@playwright/test';
import { rendered, runtimePage } from './runtime-fixture.js';

test('measures a continuous series and starts a fresh interval after idle', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    let time = 100;
    const gl = WebGL2RenderingContext.prototype;
    gl.drawArrays = new Proxy(Reflect.get(gl, 'drawArrays'), {
      apply(call, self, args): void {
        time += 40;
        Reflect.apply(call, self, args);
      },
    });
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
        if (id === 2) {
          queueMicrotask(() => lab.engine.setScene(lab.layout.packScene(lab.scene())));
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

test('publishes the latched GPU failure before reentrant disposal', async ({ page }) => {
  await runtimePage(page);
  const events = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    const gl = WebGL2RenderingContext.prototype;
    const getError = Reflect.get(gl, 'getError');
    const bufferData = Reflect.get(gl, 'bufferData');
    let armed = false;
    let allocationFailed = false;
    gl.bufferData = new Proxy(bufferData, {
      apply(call, self, args): void {
        allocationFailed ||= armed;
        Reflect.apply(call, self, args);
      },
    });
    gl.getError = function () {
      if (allocationFailed) {
        allocationFailed = false;
        return this.OUT_OF_MEMORY;
      }
      return getError.call(this);
    };
    const first = new Promise<number>((resolve) => {
      lab.mount({
        scene: lab.layout.packScene(lab.scene()),
        onFrame: resolve,
        interaction: {
          defaultSelection: ['test-0'],
          onSelectionChange() {
            lab.engine.dispose();
          },
        },
      });
    });
    await first;
    armed = true;
    lab.engine.setScene(lab.layout.packScene(lab.scene(0, 0)));
    return lab.states.map(({ event, stats }) => ({
      event,
      state: stats.state,
      error: stats.error?.message,
    }));
  });
  expect(events).toEqual([
    { event: 'ready', state: 'ready' },
    { event: 'failed', state: 'failed', error: expect.stringContaining('0x505') },
    { event: 'disposed', state: 'disposed', error: expect.stringContaining('0x505') },
  ]);
});
