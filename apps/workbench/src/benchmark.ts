import type { Engine, EngineStats, RenderBackendState, ViewMode } from 'strategl';
import { packScene, type SceneSnapshot } from 'strategl/layout';
import { buildPreset, fitScene } from './scenes.js';
import {
  benchmarkProfile,
  distribution,
  isAssemblyDetail,
  stepCount,
  trajectoryNames,
  type BenchmarkEnvironment,
  type BenchmarkReport,
  type Trajectory,
  type TrajectoryName,
  type WarmInit,
} from './benchmark-report.js';

export type { BenchmarkReport } from './benchmark-report.js';

interface BenchmarkContext {
  engine: Engine;
  canvas: HTMLCanvasElement;
  subscribeFrame: (onFrame: (submittedAtMs: number) => void) => () => void;
  subscribeState: (onState: (state: RenderBackendState) => void) => () => void;
  signal: AbortSignal;
}

function asError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason));
}

function requireCondition(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function environmentFor(engine: Engine, canvas: HTMLCanvasElement): BenchmarkEnvironment {
  const box = canvas.getBoundingClientRect();
  return {
    width: box.width,
    height: box.height,
    backingWidth: canvas.width,
    backingHeight: canvas.height,
    dpr: window.devicePixelRatio,
    renderer: engine.getStats().gpuRenderer,
    browser: navigator.userAgent,
    platform: navigator.platform,
    visible: document.visibilityState === 'visible',
    screenWidth: screen.width,
    screenHeight: screen.height,
    colorDepth: screen.colorDepth,
  };
}

function checkEnvironment(
  environment: BenchmarkEnvironment,
  canvas: HTMLCanvasElement,
  stats: EngineStats,
) {
  requireCondition(stats.state === 'ready', 'Renderer is not ready');
  requireCondition(!document.hidden && document.hasFocus(), 'Benchmark tab is not active');
  requireCondition(
    window.innerWidth === environment.width &&
      window.innerHeight === environment.height &&
      window.devicePixelRatio === environment.dpr &&
      stats.dpr === environment.dpr &&
      canvas.width === environment.backingWidth &&
      canvas.height === environment.backingHeight &&
      screen.width === environment.screenWidth &&
      screen.height === environment.screenHeight &&
      screen.colorDepth === environment.colorDepth &&
      stats.gpuRenderer === environment.renderer,
    'Viewport, renderer or display changed',
  );
}

function checkInteraction(engine: Engine) {
  const { selection, hoveredId, focusedId } = engine.interaction;
  requireCondition(
    !selection.length && hoveredId === null && focusedId === null,
    'Graph interaction changed during measurement',
  );
}

function checkGL(gl: WebGL2RenderingContext, environment: BenchmarkEnvironment) {
  const code = gl.getError();
  requireCondition(
    code === gl.NO_ERROR && !gl.isContextLost(),
    `WebGL error 0x${code.toString(16)}`,
  );
  requireCondition(
    gl.drawingBufferWidth === environment.backingWidth &&
      gl.drawingBufferHeight === environment.backingHeight,
    'Drawing buffer size changed or was clamped',
  );
}

// Each movement is issued synchronously inside the previous frame callback. Await only
// between phases: returning to the event loop between commands would restart the engine from idle.
type Observe = (
  schedule: () => void,
  accept: (submittedAtMs: number, stats: EngineStats) => boolean,
) => Promise<void>;

const frameTimeoutMs = 180_000;

function observeFrames(
  context: BenchmarkContext,
  signal: AbortSignal,
  environment: BenchmarkEnvironment,
): Observe {
  let warmed = false;
  return async (schedule, accept) => {
    signal.throwIfAborted();
    let unsubscribe: (() => void) | undefined;
    let timer: number | undefined;
    let aborted: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        aborted = () => reject(asError(signal.reason));
        signal.addEventListener('abort', aborted, { once: true });
        let deadline = performance.now() + frameTimeoutMs;
        function checkProgress() {
          const remaining = deadline - performance.now();
          if (remaining <= 0) {
            reject(new Error('Timed out waiting for the next benchmark frame'));
          } else {
            timer = window.setTimeout(checkProgress, Math.ceil(remaining));
          }
        }
        timer = window.setTimeout(checkProgress, frameTimeoutMs);
        unsubscribe = context.subscribeFrame((submittedAtMs) => {
          try {
            signal.throwIfAborted();
            deadline = submittedAtMs + frameTimeoutMs;
            const stats = context.engine.getStats();
            checkEnvironment(environment, context.canvas, stats);
            checkInteraction(context.engine);
            requireCondition(stats.detailTransition === null, 'Unexpected detail transition');
            // The first warm-up frame may publish uploads requested before the run.
            if (warmed) {
              requireCondition(stats.previewChunkUploads === 0, 'Unexpected specimen upload');
            }
            warmed = true;
            if (accept(submittedAtMs, stats)) {
              resolve();
            }
          } catch (error) {
            reject(asError(error));
          }
        });
        schedule();
      });
    } finally {
      if (aborted) {
        signal.removeEventListener('abort', aborted);
      }
      window.clearTimeout(timer);
      unsubscribe?.();
    }
  };
}

async function smallScene(engine: Engine, observe: Observe) {
  const snapshot = packScene(buildPreset('prisms-100').input);
  await observe(
    () => {
      engine.setViewMode('isometric');
      engine.setScene(snapshot);
      fitScene(engine, snapshot);
    },
    (_at, stats) => {
      requireCondition(
        stats.visibleInstances === 101 && stats.viewMode === 'isometric',
        'Small overview was not presented',
      );
      return true;
    },
  );
  return snapshot;
}

async function warmInitialization(engine: Engine, observe: Observe, record: WarmInit) {
  let snapshot!: SceneSnapshot;
  let start = 0;
  const previous = engine.getStats().frameId;
  await observe(
    () => {
      start = performance.now();
      const { input } = buildPreset('prisms-10k');
      const built = performance.now();
      record.buildMs = built - start;
      snapshot = packScene(input);
      const packed = performance.now();
      record.packMs = packed - built;
      engine.setScene(snapshot);
      record.setSceneMs = performance.now() - packed;
      fitScene(engine, snapshot);
    },
    (at, stats) => {
      record.warmInitMs = at - start;
      record.chunkUploads = stats.chunkUploads;
      record.visibleInstances = stats.visibleInstances;
      record.submittedInstances = stats.submittedInstances;
      record.detailTransition = stats.detailTransition;
      record.deferredExpansions = stats.deferredExpansions;
      record.requiredInstances = stats.requiredInstances;
      requireCondition(
        snapshot.nodes.length === benchmarkProfile.nodes &&
          snapshot.edges.length === benchmarkProfile.edges &&
          snapshot.landmarks.length === benchmarkProfile.landmarks &&
          stats.visibleInstances === snapshot.nodes.length + snapshot.landmarks.length &&
          stats.frameId === previous + 1 &&
          stats.chunkUploads > 0 &&
          stats.viewMode === 'isometric' &&
          stats.detail === 'coarse',
        'First 10k frame did not submit the newly packed overview',
      );
      return true;
    },
  );
  return snapshot;
}

function trajectoryRecord(name: TrajectoryName): Trajectory {
  return { name, samples: [], sampleCount: 0, frameMs: null, cpuPrepMs: null };
}

function modeAt(name: TrajectoryName, step: number): ViewMode {
  if (name === 'switch') {
    return step % 2 ? 'plan' : 'isometric';
  }
  return name.startsWith('plan') ? 'plan' : 'isometric';
}

function closeEnough(measured: number, expected: number): boolean {
  return Math.abs(measured - expected) < 0.0001;
}

async function measureTrajectory(
  engine: Engine,
  observe: Observe,
  snapshot: SceneSnapshot,
  environment: BenchmarkEnvironment,
  series: Trajectory,
) {
  const { name, samples } = series;
  const { width, height } = environment;
  const pan = name.endsWith('pan');
  const zoom = name.endsWith('zoom');
  const point = { x: 0, y: 0 };
  const second = { x: 0, y: 0 };
  let initialX = 0,
    initialY = 0,
    initialDistance = 0;
  let frameId = -1,
    previousTime = 0;
  let sawFull = false;

  await observe(
    () => {
      engine.setViewMode(modeAt(name, 0));
      // A fit already at the target pose can be a no-op. Wake this exact overview for F0.
      engine.panBy(1, 0);
      fitScene(engine, snapshot);
    },
    (at, stats) => {
      const step = frameId === -1 ? 0 : samples.length + 1;
      requireCondition(
        stats.visibleInstances > 0 && stats.viewMode === modeAt(name, step),
        `Unexpected scene or projection at ${name} step ${step}`,
      );
      requireCondition(isAssemblyDetail(stats.detail), `Unexpected detail at ${name} step ${step}`);
      engine.project(0, 0, 0, point);
      engine.project(20, 0, 0, second);
      const distance = Math.hypot(second.x - point.x, second.y - point.y);
      if (!step) {
        requireCondition(
          stats.detail === 'coarse' &&
            stats.visibleInstances === benchmarkProfile.nodes + benchmarkProfile.landmarks,
          'Expected a complete overview before trajectory',
        );
        initialX = point.x;
        initialY = point.y;
        initialDistance = distance;
      } else {
        const interval = at - previousTime;
        requireCondition(
          stats.frameId === frameId + 1 &&
            Number.isFinite(interval) &&
            interval > 0 &&
            stats.frameTimeMs !== null &&
            Number.isFinite(stats.frameTimeMs) &&
            stats.frameTimeMs > 0 &&
            stats.cpuFramePrepMs !== null &&
            Number.isFinite(stats.cpuFramePrepMs) &&
            stats.cpuFramePrepMs >= 0,
          `Discontinuous frame at ${name} step ${step}`,
        );
        samples.push({
          frameId: stats.frameId,
          submissionIntervalMs: interval,
          frameTimeMs: stats.frameTimeMs,
          cpuFramePrepMs: stats.cpuFramePrepMs,
          visibleInstances: stats.visibleInstances,
          submittedInstances: stats.submittedInstances,
          detailTransition: stats.detailTransition,
          deferredExpansions: stats.deferredExpansions,
          requiredInstances: stats.requiredInstances,
          chunkUploads: stats.chunkUploads,
          detail: stats.detail,
          mode: stats.viewMode,
        });
        requireCondition(
          stats.chunkUploads === 0,
          `Retained chunks re-uploaded at ${name} step ${step}`,
        );
        const displacement = Math.min(step, stepCount - step);
        if (pan) {
          requireCondition(
            closeEnough(point.x, initialX + 2 * displacement) && closeEnough(point.y, initialY),
            'Pan did not move to the requested point',
          );
        }
        if (zoom) {
          requireCondition(
            closeEnough(distance, initialDistance * 1.04 ** displacement),
            'Zoom did not present the requested scale',
          );
        }
        sawFull ||= stats.detail === 'full';
      }
      if (step === stepCount) {
        requireCondition(!zoom || sawFull, 'Zoom did not reach Full detail');
        return true;
      }
      previousTime = at;
      frameId = stats.frameId;
      const forward = step < stepCount / 2;
      if (pan) {
        engine.panBy(forward ? 2 : -2, 0);
      } else if (zoom) {
        engine.zoomAt(width / 2, height / 2, forward ? 1.04 : 1 / 1.04);
      } else {
        engine.setViewMode(modeAt(name, step + 1));
      }
      return false;
    },
  );
}

export async function runBenchmark(context: BenchmarkContext): Promise<BenchmarkReport> {
  const { engine, canvas } = context;
  const environment = environmentFor(engine, canvas);
  const report: BenchmarkReport = {
    startedAt: new Date().toISOString(),
    status: 'diagnostic',
    reasons: [],
    profile: benchmarkProfile,
    environment,
    warmInit: [],
    trajectories: [],
  };
  const lifecycle = new AbortController();
  const signal = AbortSignal.any([context.signal, lifecycle.signal]);
  const observe = observeFrames(context, signal, environment);
  const abort = (message: string) => lifecycle.abort(new Error(message));
  const stop = context.subscribeState((state) => {
    if (state !== 'ready') {
      abort(`Renderer changed to ${state}`);
    }
  });
  try {
    signal.throwIfAborted();
    const listeners = { signal: lifecycle.signal };
    window.addEventListener('resize', () => abort('Viewport resized during benchmark'), listeners);
    window.addEventListener('blur', () => abort('Benchmark tab lost focus'), listeners);
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.hidden) {
          abort('Benchmark tab became hidden');
        }
      },
      listeners,
    );
    document.addEventListener(
      'fullscreenchange',
      () => abort('Display mode changed during benchmark'),
      listeners,
    );
    screen.orientation?.addEventListener(
      'change',
      () => abort('Display orientation changed'),
      listeners,
    );
    checkEnvironment(environment, canvas, engine.getStats());
    const gl = canvas.getContext('webgl2');
    requireCondition(gl, 'Scene WebGL 2 context is unavailable');
    checkGL(gl, environment);
    engine.setPreviews([]);
    engine.setDebug({});
    engine.setTheme('dark', false);
    engine.setReducedMotion(true);
    engine.interaction.clearSelection();
    engine.interaction.setFocus(null);
    engine.interaction.setHover(null);
    checkInteraction(engine);

    const small = await smallScene(engine, observe);
    await observe(
      () => {
        engine.setViewMode('plan');
        fitScene(engine, small);
      },
      (_at, stats) => {
        requireCondition(
          stats.viewMode === 'plan' && stats.visibleInstances === 101,
          'Plan warm-up failed',
        );
        return true;
      },
    );

    let snapshot!: SceneSnapshot;
    for (let i = 0; i < 3; i++) {
      await smallScene(engine, observe);
      requireCondition(
        engine.getStats().idle,
        'Small scene did not settle before warm initialization',
      );
      checkGL(gl, environment);
      const record: WarmInit = {
        buildMs: null,
        packMs: null,
        setSceneMs: null,
        warmInitMs: null,
        chunkUploads: 0,
        visibleInstances: 0,
        submittedInstances: 0,
        detailTransition: null,
        deferredExpansions: 0,
        requiredInstances: null,
      };
      report.warmInit.push(record);
      snapshot = await warmInitialization(engine, observe, record);
      checkGL(gl, environment);
    }
    for (const name of trajectoryNames) {
      const series = trajectoryRecord(name);
      report.trajectories.push(series);
      try {
        await measureTrajectory(engine, observe, snapshot, environment, series);
        checkGL(gl, environment);
      } finally {
        series.sampleCount = series.samples.length;
        series.frameMs = distribution(series.samples.map((s) => s.submissionIntervalMs));
        series.cpuPrepMs = distribution(series.samples.map((s) => s.cpuFramePrepMs));
      }
    }
    signal.throwIfAborted();
  } catch (error) {
    report.status = 'invalid';
    report.reasons.push(error instanceof Error ? error.message : String(error));
  } finally {
    stop();
    lifecycle.abort();
  }
  return report;
}
