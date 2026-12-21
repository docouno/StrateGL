import { finite } from '../finite.js';

/** All times are monotonic milliseconds. Requests are delivered asynchronously. */
export interface FrameClock {
  now(): number;
  requestFrame(callback: () => void): number;
  cancelFrame(handle: number): void;
  setTimer(callback: () => void, delayMs: number): number;
  clearTimer(handle: number): void;
}

export interface FrameLoop {
  invalidate(this: void): void;
  setWakeAt(absoluteMs: number | null): void;
  dispose(): void;
}

const browserClock: FrameClock = {
  now: () => performance.now(),
  requestFrame: (callback) => window.requestAnimationFrame(callback),
  cancelFrame: (handle) => window.cancelAnimationFrame(handle),
  setTimer: (callback, delay) => window.setTimeout(callback, delay),
  clearTimer: (handle) => window.clearTimeout(handle),
};

export function createFrameLoop(
  onFrame: (nowMs: number) => void,
  clock: FrameClock = browserClock,
): FrameLoop {
  let disposed = false;
  let frame: number | null = null;
  let requesting = false;
  let timer: number | null = null;
  let deadline: number | null = null;
  let generation = 0;

  function clearWake(): void {
    generation++;
    deadline = null;
    if (timer !== null) {
      clock.clearTimer(timer);
      timer = null;
    }
  }

  function deliver(): void {
    if (disposed) {
      return;
    }
    frame = null;
    // A queued RAF timestamp can precede a wake that became due in this same turn.
    const time = clock.now();
    if (deadline !== null && deadline <= time) {
      clearWake();
    }
    onFrame(time);
  }

  function invalidate(): void {
    if (disposed || requesting || frame !== null) {
      return;
    }
    // The host can replace or dispose the scene before returning a handle.
    requesting = true;
    try {
      const handle = clock.requestFrame(deliver);
      if (disposed) {
        clock.cancelFrame(handle);
      } else {
        frame = handle;
      }
    } finally {
      requesting = false;
    }
  }

  function arm(time: number, at: number): void {
    if (at <= time) {
      clearWake();
      invalidate();
      return;
    }
    const token = ++generation;
    timer = clock.setTimer(
      () => {
        if (disposed || generation !== token) {
          return;
        }
        timer = null;
        arm(clock.now(), at);
      },
      Math.min(Math.ceil(at - time), 0x7fff_ffff),
    );
  }

  return {
    invalidate,
    setWakeAt(at) {
      if (disposed) {
        return;
      }
      if (at === null) {
        clearWake();
        return;
      }
      finite(at, 'wake deadline');
      const time = clock.now();
      if (at === deadline && at > time) {
        return;
      }
      clearWake();
      deadline = at;
      arm(time, at);
    },
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      clearWake();
      if (frame !== null) {
        clock.cancelFrame(frame);
      }
      frame = null;
    },
  };
}
