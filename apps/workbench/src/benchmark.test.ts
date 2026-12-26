import { createViewportCamera, type Engine, type EngineStats } from 'strategl';
import { expect, it, vi } from 'vitest';
import { runBenchmark } from './benchmark.js';
import {
  benchmarkProfile,
  distribution,
  evaluateHardware,
  trajectoryNames,
  type BenchmarkReport,
  type HardwareProfile,
} from './benchmark-report.js';

const renderer = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3070)';
const workstation: HardwareProfile = {
  machine: 'Desktop workstation',
  cpu: 'Desktop CPU',
  gpu: 'GeForce RTX 3070',
  hardwareAccelerationConfirmed: true,
  expectedRenderer: renderer,
  displayMode: '2560 x 1440 at 200% scale',
  refreshHz: 120,
  browserVersion: 'Chromium',
  os: 'Linux',
  buildSha: '7ef3941',
};

function diagnostic(): BenchmarkReport {
  return {
    status: 'diagnostic',
    reasons: [],
    startedAt: '2026-01-01T10:00:00Z',
    profile: benchmarkProfile,
    environment: {
      width: 1280,
      height: 720,
      backingWidth: 2560,
      backingHeight: 1440,
      dpr: 2,
      renderer,
      screenWidth: 1920,
      screenHeight: 1080,
      colorDepth: 24,
      browser: 'Chromium',
      platform: 'Linux',
      visible: true,
    },
    warmInit: Array.from({ length: 3 }, () => ({
      buildMs: 20,
      packMs: 60,
      setSceneMs: 46,
      warmInitMs: 149.9,
      visibleInstances: 10001,
      submittedInstances: 10001,
      detailTransition: null,
      deferredExpansions: 0,
      requiredInstances: null,
      chunkUploads: 400,
    })),
    trajectories: trajectoryNames.map((name) => {
      const samples = Array.from({ length: 120 }, (_, i) => ({
        frameId: i + 1,
        submissionIntervalMs: 16.6,
        frameTimeMs: 16,
        cpuFramePrepMs: 1,
        visibleInstances: 10001,
        submittedInstances: 10001,
        detailTransition: null,
        deferredExpansions: 0,
        requiredInstances: null,
        chunkUploads: 0,
        detail: 'coarse' as const,
        mode: 'isometric' as const,
      }));
      return {
        name,
        samples,
        sampleCount: 120,
        frameMs: distribution(samples.map((s) => s.submissionIntervalMs)),
        cpuPrepMs: distribution(samples.map((s) => s.cpuFramePrepMs)),
      };
    }),
  };
}

it('gates each trajectory and warm initialization on a discrete GPU using unrounded measurements', () => {
  const report = diagnostic();
  expect(evaluateHardware(report, workstation).status).toBe('pass');
  for (const sample of report.trajectories[1]!.samples) {
    sample.submissionIntervalMs = 16.61;
  }
  expect(evaluateHardware(report, workstation)).toMatchObject({
    status: 'fail',
    reasons: [expect.stringContaining('isometric-zoom')],
  });
  report.warmInit[2]!.warmInitMs = 150;
  expect(evaluateHardware(report, workstation).reasons).toHaveLength(2);
});

it('accepts a measured integrated GPU under the same thresholds', () => {
  const report = diagnostic();
  const expectedRenderer = 'ANGLE (Intel, Intel Iris Xe Graphics)';
  report.environment.renderer = expectedRenderer;
  expect(
    evaluateHardware(report, { ...workstation, gpu: 'Iris Xe', expectedRenderer }).status,
  ).toBe('pass');
});

it.each<[string, (r: BenchmarkReport) => void]>([
  [
    'missing sample',
    (r) => {
      r.trajectories[4]!.samples.pop();
    },
  ],
  [
    'unchanged warm snapshot',
    (r) => {
      r.warmInit[0]!.chunkUploads = 0;
    },
  ],
  [
    'missing instance submissions',
    (r) => {
      r.trajectories[1]!.samples[0]!.submittedInstances = 0;
    },
  ],
  [
    'unexpected LOD limit',
    (r) => {
      r.warmInit[0]!.requiredInstances = 123;
    },
  ],
  [
    'hidden tab',
    (r) => {
      r.environment.visible = false;
    },
  ],
  [
    'incomplete initialization',
    (r) => {
      r.warmInit[0]!.warmInitMs = null;
    },
  ],
])('rejects invalid measurements: %s', (_name, mutate) => {
  const report = diagnostic();
  mutate(report);
  expect(evaluateHardware(report, workstation).status).toBe('invalid');
});

it.each<[string, Partial<BenchmarkReport['environment']>, Partial<HardwareProfile>]>([
  ['low DPR', { dpr: 1 }, {}],
  ['window larger than the display', { screenWidth: 800, screenHeight: 450 }, {}],
  ['clamped buffer', { backingWidth: 2559 }, {}],
  ['wrong adapter', {}, { expectedRenderer: 'Another GPU' }],
  ['missing GPU model', {}, { gpu: ' ' }],
  ['unconfirmed acceleration', {}, { hardwareAccelerationConfirmed: false }],
  ['unknown refresh rate', {}, { refreshHz: null }],
  ['software', { renderer: 'ANGLE SwiftShader' }, { expectedRenderer: 'ANGLE SwiftShader' }],
  ['unknown', { renderer: null }, {}],
])('records unqualified hardware: %s', (_name, environment, operator) => {
  const report = diagnostic();
  Object.assign(report.environment, environment);
  expect(evaluateHardware(report, { ...workstation, ...operator }).status).toBe('unverified');
});

async function runSimulatedFrames(
  timing: 'post-submit-delay' | 'slow-then-stalled',
  firstDetail: EngineStats['detail'] = 'coarse',
  blend: EngineStats['detailTransition'] = null,
) {
  const canvas = document.createElement('canvas');
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, canvas.width, canvas.height),
  );
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  let onFrame: ((at: number) => void) | null = null;
  let queued = false;
  let insideFrame = false;
  let step = 0;
  let at = performance.now();
  let count = 0;
  let uploads = 0;
  const stats: EngineStats = {
    pyramid: null,
    backend: 'webgl2',
    state: 'ready',
    error: null,
    gpuRenderer: renderer,
    viewMode: 'isometric',
    detail: 'coarse',
    visibleInstances: 0,
    submittedInstances: 0,
    detailTransition: null,
    edgeHighlight: null,
    deferredExpansions: 0,
    requiredInstances: null,
    dpr: 1,
    frameId: 0,
    frameAtMs: null,
    frameTimeMs: null,
    cpuFramePrepMs: 1,
    chunkUploads: 0,
    previewChunkUploads: 0,
    attributeUploadBytes: 0,
    idle: true,
  };
  const gpu = {
    NO_ERROR: 0,
    drawingBufferWidth: canvas.width,
    drawingBufferHeight: canvas.height,
    isContextLost: () => false,
    getError: () => (step === 120 ? 0x502 : 0),
  };
  vi.spyOn(canvas, 'getContext').mockReturnValue(gpu as WebGL2RenderingContext);

  function invalidate() {
    if (queued) {
      return;
    }
    queued = true;
    const continuous = insideFrame;
    const present = () => {
      queued = false;
      step = continuous ? step + 1 : 0;
      // Six slow submissions pass p95. Delaying the last draw adds a seventh
      // missed submission without affecting the start-of-frame intervals.
      at = Math.max(
        performance.now() + 1,
        at + ((step > 0 && step <= 6) || step === 120 ? 27 : 16),
      );
      Object.assign(stats, {
        frameId: stats.frameId + 1,
        viewMode: camera.mode,
        detail: step === 1 ? firstDetail : 'coarse',
        detailTransition: step === 1 ? blend : null,
        visibleInstances: count,
        submittedInstances: count,
        chunkUploads: uploads,
        frameTimeMs: continuous ? 16 : null,
        idle: false,
      });
      uploads = 0;
      insideFrame = true;
      onFrame?.(at);
      insideFrame = false;
      Object.assign(stats, { idle: !queued });
    };
    if (timing === 'post-submit-delay') {
      queueMicrotask(present);
    } else if (step !== 106) {
      window.setTimeout(present, 3500);
    }
  }
  const camera = createViewportCamera({
    widthCss: canvas.width,
    heightCss: canvas.height,
    invalidate,
  });
  const engine: Engine = {
    pyramid: null,
    placement: null,
    specimens: [],
    highlightedEdgeId: null,
    highlightedTargetIds: [],
    setEdgeHighlight: vi.fn(),
    setTargetHighlights: vi.fn(),
    setDiagramHighlight: vi.fn(),
    getPresentedTarget: vi.fn(() => null),
    getPresentedContainers: vi.fn(() => null),
    queryPresentedObjects: vi.fn(() => null),
    setGraph: vi.fn(),
    revokeGraph: vi.fn(),
    patchAttribute: vi.fn(),
    setWorldPack: vi.fn(),
    setLabels: vi.fn(),
    setLabelsVisible: vi.fn(),
    flyTo: vi.fn(),
    flyToEntity: vi.fn(),
    dispose: vi.fn(),
    zoomAt: (...args) => camera.zoomAt(...args),
    interaction: {
      installation: null,
      getTarget: vi.fn(),
      select: vi.fn(),
      subscribe: vi.fn(),
      sync: vi.fn(),
      selection: [],
      hoveredId: null,
      focusedId: null,
      focusRevision: 0,
      clearSelection: vi.fn(),
      setFocus: vi.fn(),
      setHover: vi.fn(),
    },
    setScene(scene) {
      if (!scene || !('schemaVersion' in scene)) {
        throw new Error('The benchmark requires a local scene');
      }
      count = scene.nodes.length + scene.landmarks.length;
      uploads++;
      invalidate();
      return null;
    },
    setPreviews: vi.fn(),
    setDebug: vi.fn(),
    setTheme: vi.fn(),
    setReducedMotion: vi.fn(),
    getStats: () => stats,
    getPresentedCamera: () => null,
    pickPresented: () => null,
    setViewMode: (...args) => camera.setViewMode(...args),
    fitBounds: (...args) => camera.fitBounds(...args),
    panBy: (...args) => camera.panBy(...args),
    project: (...args) => camera.project(...args),
  };
  const report = runBenchmark({
    engine,
    canvas,
    subscribeFrame(fn) {
      onFrame = fn;
      return () => {
        onFrame = null;
      };
    },
    subscribeState: () => () => {},
    signal: new AbortController().signal,
  });
  if (timing === 'slow-then-stalled') {
    await vi.runAllTimersAsync();
  }
  return { report: await report, silenceMs: performance.now() - at };
}

it.each(['mixed', 'summary', 'empty'] as const)(
  'rejects %s detail during measurement and in a recorded 10k trajectory',
  async (detail) => {
    const { report } = await runSimulatedFrames('post-submit-delay', detail);
    expect(report.status).toBe('invalid');
    expect(report.reasons).toEqual(['Unexpected detail at isometric-pan step 1']);
    expect(report.trajectories[0]!.sampleCount).toBe(0);

    const recorded = diagnostic();
    Object.assign(recorded.trajectories[1]!.samples[0]!, { detail });
    expect(evaluateHardware(recorded, workstation).status).toBe('invalid');
  },
);

it('rejects blended submissions in the direct benchmark and its report', async () => {
  const blend = { weightB: 0.25, active: 'a', submittedA: 10001, submittedB: 10001 } as const;
  const { report } = await runSimulatedFrames('post-submit-delay', 'coarse', blend);
  expect(report.status).toBe('invalid');
  expect(report.reasons).toEqual(['Unexpected detail transition']);

  const recorded = diagnostic();
  const sample = recorded.trajectories[1]!.samples[0]!;
  sample.detailTransition = blend;
  sample.submittedInstances = blend.submittedA + blend.submittedB;
  expect(evaluateHardware(recorded, workstation).status).toBe('invalid');
});

it('includes the last submission delay and detects a WebGL error after the last callback', async () => {
  const { report } = await runSimulatedFrames('post-submit-delay');
  const series = report.trajectories[0]!;
  expect(report.status).toBe('invalid');
  expect(report.reasons).toEqual(['WebGL error 0x502']);
  expect(report.warmInit).toHaveLength(3);
  expect(report.trajectories).toHaveLength(1);
  expect(series.sampleCount).toBe(120);
  expect(series.frameMs?.p95).toBeCloseTo(27, 8);
  const intervals = series.samples.map((sample) => sample.submissionIntervalMs);
  intervals[119] = 16;
  expect(distribution(intervals)?.p95).toBeCloseTo(16, 8);
  expect(distribution(series.samples.map((sample) => sample.frameTimeMs))?.p95).toBe(16);
});

it('keeps slow frames past three minutes and times out only after submissions stop', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const { report, silenceMs } = await runSimulatedFrames('slow-then-stalled');
    expect(silenceMs).toBe(180_000);
    expect(report.status).toBe('invalid');
    expect(report.reasons).toEqual(['Timed out waiting for the next benchmark frame']);
    expect(report.trajectories[0]).toMatchObject({
      name: 'isometric-pan',
      sampleCount: 106,
      frameMs: { p95: 3500 },
    });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
