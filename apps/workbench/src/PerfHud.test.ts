import { act, render, screen } from '@testing-library/react';
import { createElement, useState } from 'react';
import type { EdgeHighlight, EngineStats } from 'strategl';
import { afterEach, expect, it, vi } from 'vitest';
import { PerfHud } from './PerfHud';
import { PerfMonitor } from './perf-monitor.js';

function renderHud(monitor: PerfMonitor) {
  function Hud() {
    const [expanded, onExpandedChange] = useState(false);
    return createElement(PerfHud, { monitor, source: null, expanded, onExpandedChange });
  }
  return render(createElement(Hud));
}

function setup(pyramid: EngineStats['pyramid'] = null) {
  const host = document.createElement('div');
  const monitor = new PerfMonitor();
  const stats: EngineStats = {
    pyramid,
    backend: 'webgl2',
    state: 'ready',
    error: null,
    gpuRenderer: null,
    viewMode: 'plan',
    detail: 'full',
    visibleInstances: 100,
    submittedInstances: 150,
    detailTransition: null,
    edgeHighlight: null,
    requiredInstances: null,
    deferredExpansions: 0,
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
  async function frame(
    at: number,
    interval: number | null,
    idle: boolean,
    maxInstances: number | null = null,
    requiredInstances: number | null = null,
    detailTransition: EngineStats['detailTransition'] = null,
    edgeHighlight: EdgeHighlight | null = null,
  ) {
    current = {
      ...current,
      requiredInstances,
      detailTransition,
      edgeHighlight,
      detail: requiredInstances === null ? stats.detail : 'empty',
      visibleInstances: requiredInstances === null ? stats.visibleInstances : 0,
      submittedInstances: detailTransition
        ? detailTransition.submittedA + detailTransition.submittedB
        : requiredInstances === null
          ? stats.submittedInstances
          : 0,
      frameId: current.frameId + 1,
      frameAtMs: at,
      frameTimeMs: interval,
      idle: false,
    };
    monitor.frame(maxInstances);
    current = { ...current, idle };
    await Promise.resolve();
  }
  function pointer(type: string) {
    host.dispatchEvent(new PointerEvent(type, { pointerId: 4, button: 0 }));
  }
  function wheel(deltaY: number) {
    host.dispatchEvent(new WheelEvent('wheel', { deltaY }));
  }
  function publishDemand(budgetBlocked: number, failed = 0) {
    current = {
      ...current,
      pyramid: {
        state: 'ready',
        error: null,
        detail: {
          residentBytes: 1024,
          residentRecords: 32,
          reservedBytes: 0,
          reservedRecords: 0,
          pending: 0,
          evictions: 0,
          budgetBlocked,
          failed,
          lastError: null,
        },
      },
    };
  }
  return { monitor, frame, pointer, wheel, publishDemand };
}

afterEach(() => vi.useRealTimers());

it.each(['loading', 'error'] as const)(
  'keeps the map status during wheel and drag input in the %s state',
  (state) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { monitor, pointer, wheel } = setup(
      state === 'error' ? { state, error: new Error('Missing map') } : { state, error: null },
    );
    const activity = state === 'error' ? 'unavailable' : 'loading';
    expect(monitor.snapshot().activity).toBe(activity);
    wheel(-1);
    vi.advanceTimersByTime(120);
    expect(monitor.snapshot()).toMatchObject({ activity, frame: null, fps: null });
    pointer('pointerdown');
    pointer('pointermove');
    pointer('pointerup');
    expect(monitor.snapshot()).toMatchObject({ activity, frame: null, fps: null });
    monitor.detach();
  },
);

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

it('expires wheel samples at a zoom limit while wheel events keep arriving', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { monitor, frame, wheel } = setup();
  wheel(-1);
  await frame(10, null, true);
  wheel(-1);
  await frame(26, null, true);
  expect(monitor.snapshot().fps).toBe(62.5);

  for (let i = 0; i < 20; i++) {
    vi.advanceTimersByTime(35);
    wheel(-1);
    if (i >= 3) {
      expect(monitor.snapshot()).toMatchObject({ activity: 'idle', fps: 0, p95: null });
    }
  }

  wheel(1);
  await frame(726, null, true);
  expect(monitor.snapshot()).toMatchObject({ activity: 'drawing', fps: null, p95: null });
  wheel(1);
  await frame(742, null, true);
  expect(monitor.snapshot()).toMatchObject({ fps: 62.5, p95: 16 });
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

it('drops the previous graph metrics immediately when access is revoked', async () => {
  const { monitor, frame } = setup();
  await frame(10, null, true, 154, 158);
  const pending = frame(20, null, true, 154, 160);
  monitor.clearFrame();
  await pending;
  expect(monitor.snapshot()).toMatchObject({ frame: null, maxInstances: null, activity: 'ready' });
  monitor.detach();
});

it('announces an unsupported budget without opening the HUD and clears it on recovery', async () => {
  const { monitor, frame } = setup();
  const hud = renderHud(monitor);
  await act(() => frame(10, null, true, 154, 158));
  expect(screen.getByRole('status').textContent).toBe(
    'Overview needs 158 instances. Limit is 154.',
  );
  expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('false');
  await act(() => frame(20, null, true, 158));
  expect(screen.queryByRole('status')).toBeNull();
  hud.unmount();
  monitor.detach();
});

it('uses the final demand of each idle frame for the map data warning', async () => {
  const { monitor, frame, publishDemand } = setup();
  const hud = renderHud(monitor);
  publishDemand(0);
  for (const [index, budgetBlocked] of [0, 4, 0].entries()) {
    await act(() => {
      const completed = frame(10 + index * 16, null, true);
      // The engine updates demand after onFrame, then sleeps without another draw.
      publishDemand(budgetBlocked);
      return completed;
    });
    expect(monitor.snapshot()).toMatchObject({
      activity: 'idle',
      frame: { frameId: index + 1, pyramid: { detail: { budgetBlocked } } },
    });
    expect(screen.queryByRole('status')?.textContent).toBe(
      budgetBlocked ? 'Map data limits prevent loading some details.' : undefined,
    );
  }
  hud.unmount();
  monitor.detach();
});

it('shows per-view costs and ownership changes inside one HUD sampling interval', async () => {
  const { monitor, frame } = setup();
  const hud = renderHud(monitor);
  act(() => screen.getByRole('button').click());
  const metric = (name: string) => screen.getByText(name).nextElementSibling?.textContent;
  await act(() => frame(10, null, false, 154));
  await act(() => frame(26, 16, false, 154));

  const counts = { submittedA: 120, submittedB: 150 };
  await act(() => frame(42, 16, false, 154, null, { ...counts, active: 'a', weightB: 0.45 }));
  expect(metric('Limit per view')).toBe('154');
  expect(metric('Total submitted')).toBe('270');
  expect(metric('View A (active)')).toBe('120');
  expect(metric('View B')).toBe('150');
  expect(screen.queryByRole('status')).toBeNull();

  await act(() => frame(58, 16, false, 154, null, { ...counts, active: 'b', weightB: 0.55 }));
  expect(metric('View B (active)')).toBe('150');
  await act(() => frame(74, 16, false, 154));
  expect(screen.queryByText('View B (active)')).toBeNull();
  expect(metric('Submitted instances')).toBe('150');
  hud.unmount();
  monitor.detach();
});

it.each([true, false])(
  'switches from a failed read to a budget warning without a new frame (idle %s)',
  async (idle) => {
    const { monitor, frame, publishDemand } = setup();
    const hud = renderHud(monitor);
    await act(() => frame(10, null, idle));
    publishDemand(0, 1);
    await act(() => frame(26, 16, idle));
    expect(monitor.needsMapRetry()).toBe(true);
    expect(screen.getByRole('status').textContent).toBe(
      'Some details failed to load. Retry in Controls.',
    );

    // Retrying A clears the failure, but B occupies the one available slot.
    await act(() => {
      publishDemand(1);
      monitor.refreshFrame();
      return Promise.resolve();
    });
    expect(monitor.needsMapRetry()).toBe(false);
    expect(screen.getByRole('status').textContent).toBe(
      'Map data limits prevent loading some details.',
    );
    expect(monitor.snapshot()).toMatchObject({
      activity: idle ? 'idle' : 'drawing',
      fps: idle ? 0 : 62.5,
      frame: { frameId: 2, pyramid: { detail: { budgetBlocked: 1, pending: 0 } } },
    });

    await act(() => {
      publishDemand(0);
      monitor.refreshFrame();
      return Promise.resolve();
    });
    expect(screen.queryByRole('status')).toBeNull();

    await act(() => {
      publishDemand(0, 1);
      monitor.refreshFrame();
      monitor.clearFrame();
      return Promise.resolve();
    });
    expect(monitor.snapshot().frame).toBeNull();
    expect(monitor.needsMapRetry()).toBe(false);
    hud.unmount();
    monitor.detach();
  },
);

it('publishes route and visibility changes between performance samples', async () => {
  const { monitor, frame } = setup();
  await frame(10, null, false);
  await frame(26, 16, false);
  let time = 26;
  for (const edgeHighlight of [
    { edgeId: 'A', status: 'shown' },
    { edgeId: 'B', status: 'shown' },
    { edgeId: 'B', status: 'hidden' },
    null,
  ] as const) {
    time += 16;
    await frame(time, 16, false, 512, null, null, edgeHighlight);
    expect(monitor.snapshot().frame?.edgeHighlight).toEqual(edgeHighlight);
  }
  monitor.detach();
});

it('keeps the preset limit off benchmark frames during scene restoration', async () => {
  const { monitor, frame } = setup();
  await frame(10, null, true, 154);
  expect(monitor.snapshot().maxInstances).toBe(154);
  monitor.setQuiet(true);
  await frame(20, null, true);
  monitor.setQuiet(false);
  expect(monitor.snapshot().maxInstances).toBeNull();
  await frame(30, null, true, 32_000);
  expect(monitor.snapshot().maxInstances).toBe(32_000);
  monitor.detach();
});

it('does not revive stale benchmark frames as idle when clearFrame runs while quiet', async () => {
  const { monitor, frame } = setup();
  await frame(10, null, true, 154);
  monitor.setQuiet(true);
  await frame(20, null, true);
  monitor.clearFrame();
  monitor.setQuiet(false);
  expect(monitor.snapshot()).toMatchObject({
    activity: 'ready',
    frame: null,
    fps: null,
    maxInstances: null,
  });
  monitor.detach();
});

it('clears MAP UNAVAILABLE once pyramid becomes null before clearFrame()', () => {
  const host = document.createElement('div');
  const monitor = new PerfMonitor();
  let pyramid: EngineStats['pyramid'] = { state: 'error', error: new Error('Corrupt map') };
  const base: EngineStats = {
    edgeHighlight: null,
    pyramid,
    backend: 'webgl2',
    state: 'ready',
    error: null,
    gpuRenderer: null,
    viewMode: 'plan',
    detail: 'empty',
    visibleInstances: 0,
    submittedInstances: 0,
    detailTransition: null,
    requiredInstances: null,
    deferredExpansions: 0,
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
  monitor.attach({ getStats: () => ({ ...base, pyramid }) }, host);
  expect(monitor.snapshot().activity).toBe('unavailable');
  // Calling clearFrame() after switching away from precomputed (pyramid === null) clears unavailable.
  pyramid = null;
  monitor.clearFrame();
  expect(monitor.snapshot().activity).toBe('ready');
  monitor.detach();
});
