import type { Engine, EngineStats, RenderBackendState } from 'strategl';
type Status = RenderBackendState | 'loading' | 'unavailable';
export type Activity = Status | 'idle' | 'drawing' | 'measuring';
type Gesture = 'pointer' | 'wheel' | 'key';
type Source = Pick<Engine, 'getStats'>;

interface Reading {
  activity: Activity;
  maxInstances: number | null;
  frame: EngineStats | null;
  mapWarning: 'failed' | 'budget' | null;
  fps: number | null;
  p95: number | null;
}

const quietMs = 120;

export class PerfMonitor {
  private reading: Reading = {
    activity: 'pending',
    maxInstances: null,
    frame: null,
    mapWarning: null,
    fps: null,
    p95: null,
  };
  private maxInstances: number | null = null;
  private frameStats: EngineStats | null = null;
  private source: Source | null = null;
  private inputs: AbortController | null = null;
  private quiet = false;
  private clearedWhileQuiet = false;
  private readonly subscribers = new Set<() => void>();
  private readonly intervals: number[] = [];
  private previousAt: number | null = null;
  private gesture: Gesture | null = null;
  private inputPending = false;
  private released = false;
  private timer: number | undefined;
  private lastDisplayAt = -Infinity;

  readonly snapshot = (): Reading => this.reading;
  readonly needsMapRetry = (): boolean => this.reading.mapWarning === 'failed';
  readonly subscribe = (fn: () => void): (() => void) => {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  };

  attach(source: Source, host: HTMLElement): void {
    this.detach();
    this.source = source;
    this.inputs = new AbortController();
    const options = { passive: true, signal: this.inputs.signal };
    const pointers = new Set<number>();
    host.addEventListener(
      'pointerdown',
      (event) => {
        if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey) {
          return;
        }
        if (pointers.size === 0) {
          this.resetSamples();
        }
        pointers.add(event.pointerId);
      },
      options,
    );
    host.addEventListener(
      'pointermove',
      (event) => {
        if (pointers.has(event.pointerId)) {
          this.markInput('pointer');
        }
      },
      options,
    );
    const release = (event: PointerEvent) => {
      if (pointers.delete(event.pointerId) && pointers.size === 0 && this.gesture === 'pointer') {
        this.released = true;
        this.inputPending = true;
        if (source.getStats().idle) {
          this.showIdle();
        }
      }
    };
    host.addEventListener('pointerup', release, options);
    host.addEventListener('pointercancel', release, options);
    host.addEventListener('lostpointercapture', release, options);
    host.addEventListener(
      'wheel',
      (event) => {
        if (event.deltaY && !event.altKey && !event.metaKey && !event.shiftKey) {
          this.markInput('wheel');
        }
      },
      options,
    );
    host.addEventListener(
      'keydown',
      (event) => {
        if (event.defaultPrevented && /^(Arrow(Left|Right|Up|Down)|[+=-])$/.test(event.key)) {
          this.markInput('key');
        }
      },
      options,
    );
    const stats = source.getStats();
    if (stats.state === 'ready' && stats.frameId > 0) {
      this.frameStats = stats;
    }
    this.refresh(stats);
  }

  detach(): void {
    this.inputs?.abort();
    this.inputs = null;
    this.source = null;
    this.quiet = false;
    this.clearedWhileQuiet = false;
    this.state('disposed');
  }

  state(state: Status): void {
    this.endSeries();
    this.frameStats = null;
    this.maxInstances = null;
    if (this.quiet) {
      this.clearedWhileQuiet = true;
    }
    const map = state === 'ready' ? this.source?.getStats().pyramid : null;
    this.publish(
      map?.state === 'loading' ? 'loading' : map?.state === 'error' ? 'unavailable' : state,
    );
  }

  clearFrame(): void {
    this.state(this.source?.getStats().state ?? 'pending');
  }

  setQuiet(quiet: boolean): void {
    this.quiet = quiet;
    if (quiet) {
      this.clearedWhileQuiet = false;
    }
    this.endSeries();
    if (this.source) {
      const stats = this.source.getStats();
      if (!quiet && this.clearedWhileQuiet) {
        this.clearedWhileQuiet = false;
        this.frameStats = null;
        this.maxInstances = null;
        this.refresh(stats);
        return;
      }
      if (stats.state === 'ready' && stats.frameId > 0) {
        // Frames submitted while quiet belong to the unbounded benchmark.
        if (stats.frameId !== this.frameStats?.frameId) {
          this.maxInstances = null;
        }
        this.frameStats = stats;
      }
      this.refresh(stats);
    }
  }

  frame(maxInstances: number | null): void {
    const source = this.source;
    if (!source || this.quiet) {
      return;
    }

    const stats = source.getStats();
    const at = stats.frameAtMs;
    if (at === null || stats.state !== 'ready') {
      return;
    }
    // A drag or wheel burst can wake the engine separately for each input.
    // Bridge those frames only while fresh input belongs to this same gesture.
    if (this.previousAt !== null) {
      const interval = stats.frameTimeMs ?? (this.inputPending ? at - this.previousAt : null);
      if (interval === null) {
        this.intervals.length = 0;
      } else if (Number.isFinite(interval) && interval > 0) {
        this.intervals.push(interval);
        if (this.intervals.length > 60) {
          this.intervals.shift();
        }
      }
    }
    this.previousAt = at;
    this.maxInstances = maxInstances;
    this.frameStats = stats;
    this.inputPending = false;
    if (this.gesture) {
      this.scheduleQuiet();
    }

    this.refreshFrame();
  }

  // Demand is published after onFrame. A failed read or a retry can also
  // change the same frame's diagnostics while the renderer stays idle.
  refreshFrame(): void {
    const source = this.source;
    const stats = this.frameStats;
    if (!source || !stats || this.quiet) {
      return;
    }
    queueMicrotask(() => {
      if (this.source !== source || this.frameStats !== stats || this.quiet) {
        return;
      }
      const completed = source.getStats();
      if (completed.frameId === stats.frameId) {
        this.frameStats = completed;
        this.refresh(completed);
      }
    });
  }

  private markInput(gesture: Gesture): void {
    if (this.quiet) {
      return;
    }
    if (this.gesture !== gesture) {
      this.resetSamples();
    }
    this.gesture = gesture;
    this.inputPending = true;
    this.released = false;
    // Once armed, only a successful frame extends the deadline. The camera
    // can keep receiving inputs at a zoom limit without requesting a frame.
    if (this.timer === undefined) {
      this.scheduleQuiet();
    }
  }

  private scheduleQuiet(): void {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      if (this.source?.getStats().idle) {
        this.showIdle();
      }
    }, quietMs);
  }

  private endSeries(): void {
    window.clearTimeout(this.timer);
    this.timer = undefined;
    this.resetSamples();
  }

  private resetSamples(): void {
    this.intervals.length = 0;
    this.previousAt = null;
    this.gesture = null;
    this.released = false;
    this.inputPending = false;
  }

  private showIdle(): void {
    this.endSeries();
    // The backend can be idle while the map is still loading or has failed.
    if (!this.frameStats) {
      return;
    }
    if (this.reading.activity !== 'idle' || this.reading.frame !== this.frameStats) {
      this.publish('idle');
    }
  }

  private refresh(stats: EngineStats): void {
    if (stats.state !== 'ready') {
      this.publish(stats.state);
    } else if (stats.pyramid?.state === 'loading' || stats.pyramid?.state === 'error') {
      this.state(stats.pyramid.state === 'loading' ? 'loading' : 'unavailable');
    } else if (!this.frameStats) {
      this.publish(stats.state);
    } else if (this.quiet) {
      this.publish('measuring');
    } else if (stats.idle && (!this.gesture || this.released)) {
      this.showIdle();
    } else {
      this.publish('drawing');
    }
  }

  private publish(activity: Activity): void {
    const at = this.frameStats?.frameAtMs ?? 0;
    const samples = this.intervals;
    const map = this.frameStats?.pyramid;
    const detail = !this.quiet && map?.state === 'ready' ? map.detail : null;
    const mapWarning = detail?.failed ? 'failed' : detail?.budgetBlocked ? 'budget' : null;
    if (
      activity === 'drawing' &&
      this.reading.activity === activity &&
      this.reading.mapWarning === mapWarning &&
      // Reversals and route changes can complete within one HUD sampling interval.
      this.reading.frame?.detailTransition?.active === this.frameStats?.detailTransition?.active &&
      this.reading.frame?.edgeHighlight?.edgeId === this.frameStats?.edgeHighlight?.edgeId &&
      this.reading.frame?.edgeHighlight?.status === this.frameStats?.edgeHighlight?.status &&
      this.reading.fps !== null &&
      samples.length > 0 &&
      at - this.lastDisplayAt < 100
    ) {
      return;
    }

    const sum = samples.reduce((total, ms) => total + ms, 0);
    const fps = activity === 'idle' ? 0 : sum ? (1000 * samples.length) / sum : null;
    const p95 = samples.length
      ? [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1]!
      : null;
    this.lastDisplayAt = at;
    this.reading = {
      activity,
      maxInstances: this.maxInstances,
      frame: this.frameStats,
      mapWarning,
      fps,
      p95,
    };
    for (const fn of this.subscribers) {
      fn();
    }
  }
}
