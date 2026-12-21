import { expect, it, vi } from 'vitest';
import { createFrameLoop, createViewportCamera, type FrameClock } from '../src/index.js';

function manualClock() {
  let id = 0;
  let time = 0;
  const frames = new Map<number, () => void>();
  const timers = new Map<number, () => void>();
  const clock = {
    now: vi.fn(() => time),
    requestFrame: vi.fn((cb: () => void) => {
      frames.set(id, cb);
      return id++;
    }),
    cancelFrame: vi.fn((handle: number) => {
      frames.delete(handle);
    }),
    setTimer: vi.fn<FrameClock['setTimer']>((cb) => {
      timers.set(id, cb);
      return id++;
    }),
    clearTimer: vi.fn((handle: number) => {
      timers.delete(handle);
    }),
  } satisfies FrameClock;
  function take(queue: Map<number, () => void>) {
    const [handle, cb] = queue.entries().next().value!;
    queue.delete(handle);
    return cb;
  }
  return {
    clock,
    frames,
    timers,
    tick: (t: number) => {
      time = t;
    },
    frame: () => take(frames)(),
    timer: () => take(timers)(),
  };
}

it('starts idle and coalesces invalidations before and during delivery', () => {
  const m = manualClock();
  const draw = vi.fn(() => {
    if (draw.mock.calls.length === 1) {
      loop.invalidate();
      loop.invalidate();
    }
  });
  const loop = createFrameLoop(draw, m.clock);
  m.tick(500);
  expect([m.frames.size, m.timers.size, draw.mock.calls.length]).toEqual([0, 0, 0]);
  for (let i = 0; i < 10; i++) {
    loop.invalidate();
  }
  expect(m.clock.requestFrame).toHaveBeenCalledTimes(1);
  m.frame();
  expect(m.frames.size).toBe(1);
  m.frame();
  expect([m.frames.size, m.timers.size, draw.mock.calls.length]).toEqual([0, 0, 2]);
});

it('coalesces a nested request and cancels an outstanding handle on reentrant disposal', () => {
  const m = manualClock();
  const loop = createFrameLoop(vi.fn(), {
    ...m.clock,
    requestFrame(callback) {
      const handle = m.clock.requestFrame(callback);
      if (handle === 0) {
        loop.invalidate();
      } else {
        loop.dispose();
      }
      return handle;
    },
  });
  loop.invalidate();
  expect(m.frames.size).toBe(1);
  m.frame();
  loop.invalidate();
  expect(m.frames.size).toBe(0);
  expect(m.clock.cancelFrame).toHaveBeenCalledWith(1);
});

it('preserves a future deadline across an early frame and rearms premature timer delivery', () => {
  const m = manualClock(),
    draw = vi.fn();
  const loop = createFrameLoop(draw, m.clock);
  loop.setWakeAt(1000);
  loop.setWakeAt(1000);
  expect(m.clock.setTimer).toHaveBeenCalledTimes(1);
  m.tick(200);
  loop.invalidate();
  m.frame();
  expect([m.frames.size, m.timers.size]).toEqual([0, 1]);
  m.tick(999.5);
  m.timer();
  expect(m.clock.setTimer.mock.lastCall?.[1]).toBe(1);
  m.tick(5000);
  m.timer();
  m.frame();
  expect(draw.mock.calls).toEqual([[200], [5000]]);
  expect([m.frames.size, m.timers.size]).toEqual([0, 0]);
});

it('replaces, caps and clears single-shot timers, ignoring stale deliveries', () => {
  const m = manualClock(),
    loop = createFrameLoop(vi.fn(), m.clock);
  loop.setWakeAt(1000);
  const stale = m.timers.get(0)!;
  loop.setWakeAt(500);
  loop.setWakeAt(1e12);
  expect(m.clock.setTimer.mock.lastCall?.[1]).toBe(2147483647);
  expect(() => loop.setWakeAt(NaN)).toThrow();
  m.tick(2000);
  stale();
  expect([m.frames.size, m.timers.size]).toEqual([0, 1]);
  loop.setWakeAt(null);
  stale();
  expect(m.clock.clearTimer).toHaveBeenCalledTimes(3);
  expect([m.frames.size, m.timers.size]).toEqual([0, 0]);
  loop.setWakeAt(2);
  expect([m.frames.size, m.timers.size]).toEqual([1, 0]);
});

it.each(['timer', 'frame'])(
  'merges a due wake with an existing RAF when %s arrives first',
  (order) => {
    const m = manualClock();
    const draw = vi.fn((time: number) => {
      if (time === 33.9) {
        loop.setWakeAt(50);
      }
    });
    const loop = createFrameLoop(draw, m.clock);
    loop.invalidate();
    loop.setWakeAt(33.9);
    const stale = m.timers.values().next().value!;
    m.tick(33.9);
    if (order === 'timer') {
      m.timer();
    }
    // Native RAF can carry an older rendering timestamp than the delivery time.
    const [handle, frame] = m.frames.entries().next().value!;
    m.frames.delete(handle);
    m.clock.now.mockClear();
    (frame as (rafTimestamp: number) => void)(25.2);
    expect(m.clock.now).toHaveBeenCalledTimes(2); // delivery plus the new deadline inside draw
    stale();
    expect(draw.mock.calls).toEqual([[33.9]]);
    expect([m.frames.size, m.timers.size]).toEqual([0, 1]);
    m.tick(51);
    m.timer();
    m.frame();
    expect([m.frames.size, m.timers.size]).toEqual([0, 0]);
  },
);

it('delivers an immediately due deadline at the actual delivery time of a pending RAF', () => {
  const m = manualClock(),
    draw = vi.fn(),
    loop = createFrameLoop(draw, m.clock);
  loop.invalidate();
  m.tick(33.9);
  loop.setWakeAt(33.9);
  m.frame();
  expect(draw.mock.calls).toEqual([[33.9]]);
  expect(m.clock.requestFrame).toHaveBeenCalledTimes(1);
  expect([m.frames.size, m.timers.size]).toEqual([0, 0]);
});

it.each([false, true])(
  'cancels both resources and ignores stale work, inside callback=%s',
  (inside) => {
    const m = manualClock(),
      draw = vi.fn(() => {
        loop.invalidate();
        loop.dispose();
        loop.invalidate();
      });
    const loop = createFrameLoop(draw, m.clock);
    loop.invalidate();
    loop.setWakeAt(100);
    const frame = m.frames.values().next().value!,
      timer = m.timers.values().next().value!;
    if (inside) {
      m.frame();
    }
    loop.dispose();
    loop.dispose();
    m.tick(100);
    timer();
    frame();
    loop.setWakeAt(101);
    loop.invalidate();
    expect(m.clock.cancelFrame).toHaveBeenCalledTimes(1);
    expect(m.clock.clearTimer).toHaveBeenCalledTimes(1);
    expect([m.frames.size, m.timers.size, draw.mock.calls.length]).toEqual([0, 0, inside ? 1 : 0]);
  },
);

it.each([false, true])(
  'renders the reduced-motion destination once, preference changed during flight=%s',
  (during) => {
    const m = manualClock(),
      poses: number[] = [];
    const loop = createFrameLoop((t) => {
      if (camera.advance(t)) {
        loop.invalidate();
      }
      poses.push(camera.centerU);
    }, m.clock);
    const camera = createViewportCamera({ invalidate: loop.invalidate, now: m.clock.now });
    camera.setReducedMotion(!during);
    camera.flyTo({ centerU: 50, centerV: 0, zoom: 128 });
    if (during) {
      m.tick(50);
      m.frame();
      expect(poses[0]).toBeGreaterThan(0);
      camera.setReducedMotion(true);
    }
    m.tick(60);
    m.frame();
    expect(poses.filter((u) => u === 50)).toHaveLength(1);
    expect(poses).toHaveLength(during ? 2 : 1);
    camera.setReducedMotion(false);
    expect([m.frames.size, m.timers.size]).toEqual([0, 0]);
  },
);

it('consumes a repeated deadline immediately when its timer has not yet been delivered', () => {
  const m = manualClock(),
    draw = vi.fn(),
    loop = createFrameLoop(draw, m.clock);
  loop.setWakeAt(10.2);
  const stale = m.timers.values().next().value!;
  m.tick(10.3);
  loop.setWakeAt(10.2);
  expect([m.frames.size, m.timers.size]).toEqual([1, 0]);
  stale();
  m.frame();
  expect(draw.mock.calls).toEqual([[10.3]]);
  expect([m.frames.size, m.timers.size]).toEqual([0, 0]);
});
