import type { EngineStats } from 'strategl';
import { afterEach, expect, it, vi } from 'vitest';
import { PerfMonitor } from './perf-monitor.js';

function setup() {
  const host = document.createElement('div');
  const monitor = new PerfMonitor();
  const stats: EngineStats = {
    backend: 'webgl2',
    state: 'ready',
    error: null,
    gpuRenderer: null,
    viewMode: 'plan',
    detail: 'full',
    visibleInstances: 100,
    dpr: 1,
    frameId: 0,
    frameAtMs: null,
    frameTimeMs: null,
    cpuFramePrepMs: null,
    chunkUploads: 0,
    previewChunkUploads: 0,
    attributeUploadBytes: 0,
    idle: true,
  };
  let current = stats;
  monitor.attach({ getStats: () => current }, host);
  async function frame(at: number, interval: number | null, idle: boolean) {
    current = {
      ...current,
      frameId: current.frameId + 1,
      frameAtMs: at,
      frameTimeMs: interval,
      idle: false,
    };
    monitor.frame();
    current = { ...current, idle };
    await Promise.resolve();
  }
  function pointer(type: string) {
    host.dispatchEvent(new PointerEvent(type, { pointerId: 4, button: 0 }));
  }
  return { monitor, frame, pointer };
}

afterEach(() => vi.useRealTimers());

it('measures separate drag frames until input goes quiet, including while held', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { monitor, frame, pointer } = setup();
  await frame(100, null, true);
  pointer('pointerdown');
  pointer('pointermove');
  await frame(4000, null, true);
  expect(monitor.snapshot().fps).toBeNull();
  pointer('pointermove');
  pointer('pointermove');
  await frame(4016, null, true);
  expect(monitor.snapshot()).toMatchObject({ activity: 'drawing', fps: 62.5, p95: 16 });
  vi.advanceTimersByTime(120);
  expect(monitor.snapshot()).toMatchObject({ activity: 'idle', fps: 0, p95: null });

  pointer('pointermove');
  await frame(5000, null, true);
  expect(monitor.snapshot().fps).toBeNull();
  pointer('pointermove');
  await frame(5010, null, true);
  expect(monitor.snapshot().fps).toBe(100);
  pointer('pointerup');
  expect(monitor.snapshot().activity).toBe('idle');
  monitor.detach();
});

it('uses nearest rank and only the latest sixty intervals of the running series', async () => {
  const { monitor, frame } = setup();
  let at = 30;
  await frame(at, null, false);
  for (let i = 0; i < 61; i++) {
    const interval = i < 4 ? 175 : 125;
    at += interval;
    await frame(at, interval, false);
  }
  expect(monitor.snapshot().p95).toBe(125);
  expect(monitor.snapshot().fps).toBeCloseTo(60000 / (57 * 125 + 3 * 175));
  await frame(at + 125, 125, true);
  expect(monitor.snapshot().activity).toBe('idle');
  monitor.detach();
});

it('ignores a queued idle update after context loss or detach', async () => {
  const { monitor, frame } = setup();
  const pending = frame(20, null, true);
  monitor.state('lost');
  await pending;
  expect(monitor.snapshot()).toMatchObject({ activity: 'lost', frame: null });

  monitor.state('ready');
  const restored = frame(40, null, true);
  monitor.detach();
  await restored;
  expect(monitor.snapshot()).toMatchObject({ activity: 'disposed', frame: null });
});
