import type { AssemblyDetail, EngineStats, ViewMode } from 'strategl';

export const trajectoryNames = [
  'isometric-pan',
  'isometric-zoom',
  'plan-pan',
  'plan-zoom',
  'switch',
] as const;
export type TrajectoryName = (typeof trajectoryNames)[number];
export const stepCount = 120;

interface InstanceCounts {
  visibleInstances: number;
  submittedInstances: number;
  detailTransition: EngineStats['detailTransition'];
  deferredExpansions: number;
  requiredInstances: number | null;
}

// This benchmark measures a direct scene with no LOD limit.
function validCounts(sample: InstanceCounts): boolean {
  return (
    Number.isSafeInteger(sample.submittedInstances) &&
    sample.submittedInstances >= sample.visibleInstances &&
    sample.detailTransition === null &&
    sample.deferredExpansions === 0 &&
    sample.requiredInstances === null
  );
}

export interface WarmInit extends InstanceCounts {
  buildMs: number | null;
  packMs: number | null;
  setSceneMs: number | null;
  warmInitMs: number | null;
  chunkUploads: number;
}

export interface FrameSample extends InstanceCounts {
  frameId: number;
  submissionIntervalMs: number;
  frameTimeMs: number;
  cpuFramePrepMs: number;
  chunkUploads: number;
  detail: AssemblyDetail;
  mode: ViewMode;
}

export function isAssemblyDetail(detail: unknown): detail is AssemblyDetail {
  return detail === 'coarse' || detail === 'full';
}

export interface Distribution {
  p50: number;
  p95: number;
  max: number;
}

export function distribution(samples: number[]): Distribution | null {
  if (!samples.length) {
    return null;
  }
  const sorted = samples.toSorted((a, b) => a - b);
  return {
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1]!,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1]!,
    max: sorted[sorted.length - 1]!,
  };
}

export interface Trajectory {
  name: TrajectoryName;
  samples: FrameSample[];
  sampleCount: number;
  frameMs: Distribution | null;
  cpuPrepMs: Distribution | null;
}

export interface BenchmarkEnvironment {
  width: number;
  height: number;
  backingWidth: number;
  backingHeight: number;
  dpr: number;
  renderer: string | null;
  browser: string;
  platform: string;
  visible: boolean;
  screenWidth: number;
  screenHeight: number;
  colorDepth: number;
}

export const hardwareViewport = { width: 1280, height: 720, dpr: 2 } as const;

function matchesHardwareViewport(observed: BenchmarkEnvironment): boolean {
  const { width, height, dpr } = hardwareViewport;
  return (
    observed.screenWidth >= width &&
    observed.screenHeight >= height &&
    observed.width === width &&
    observed.height === height &&
    observed.dpr === dpr &&
    observed.backingWidth === width * dpr &&
    observed.backingHeight === height * dpr
  );
}

export const benchmarkProfile = {
  scene: 'prisms-10k',
  seed: 0,
  nodes: 10000,
  edges: 9900,
  landmarks: 1,
  theme: 'dark',
  monochrome: false,
  reducedMotion: true,
  previews: 0,
  highlights: 0,
  paddingCss: 24,
} as const;

export interface BenchmarkReport {
  status: 'invalid' | 'diagnostic';
  reasons: string[];
  startedAt: string;
  environment: BenchmarkEnvironment;
  profile: typeof benchmarkProfile;
  warmInit: WarmInit[];
  trajectories: Trajectory[];
}

export interface HardwareProfile {
  machine: string;
  cpu: string;
  gpu: string;
  hardwareAccelerationConfirmed: boolean;
  expectedRenderer: string;
  displayMode: string;
  refreshHz: number | null;
  buildSha: string;
  browserVersion: string;
  os: string;
}

interface ThresholdResult {
  name: string;
  measuredMs: number;
  limitMs: number;
  comparison: '<' | '<=';
  passed: boolean;
}

export interface HardwareVerdict {
  gates?: ThresholdResult[];
  status: 'pass' | 'fail' | 'invalid' | 'unverified';
  reasons: string[];
}

export function evaluateHardware(
  report: BenchmarkReport,
  operator: HardwareProfile,
): HardwareVerdict {
  if (report.status !== 'diagnostic') {
    return { status: 'invalid', reasons: report.reasons };
  }
  const { environment, warmInit, trajectories } = report;
  if (
    !environment.visible ||
    warmInit.length !== 3 ||
    warmInit.some(
      (run) =>
        !Number.isFinite(run.warmInitMs) ||
        !(run.warmInitMs! > 0) ||
        run.chunkUploads <= 0 ||
        !validCounts(run) ||
        run.visibleInstances !== benchmarkProfile.nodes + benchmarkProfile.landmarks,
    )
  ) {
    return { status: 'invalid', reasons: ['Incomplete warm initialization or invalid overview'] };
  }
  const gates: ThresholdResult[] = warmInit.map((run, i) => ({
    name: 'warm-init-' + (i + 1),
    measuredMs: run.warmInitMs!,
    limitMs: 150,
    comparison: '<',
    passed: run.warmInitMs! < 150,
  }));
  if (trajectories.length !== trajectoryNames.length) {
    return { status: 'invalid', reasons: ['Missing trajectories'] };
  }
  for (const [i, series] of trajectories.entries()) {
    if (
      series.name !== trajectoryNames[i] ||
      series.sampleCount !== stepCount ||
      series.samples.length !== stepCount ||
      series.samples.some(
        (s) =>
          !Number.isFinite(s.submissionIntervalMs) ||
          s.submissionIntervalMs <= 0 ||
          !Number.isFinite(s.frameTimeMs) ||
          s.frameTimeMs <= 0 ||
          !Number.isFinite(s.cpuFramePrepMs) ||
          s.cpuFramePrepMs < 0 ||
          s.chunkUploads !== 0 ||
          !isAssemblyDetail(s.detail) ||
          !validCounts(s) ||
          s.visibleInstances <= 0,
      )
    ) {
      return { status: 'invalid', reasons: [`Incomplete or invalid trajectory: ${series.name}`] };
    }
    const p95 = distribution(series.samples.map((s) => s.submissionIntervalMs))!.p95;
    gates.push({
      name: series.name,
      measuredMs: p95,
      limitMs: 16.6,
      comparison: '<=',
      passed: p95 <= 16.6,
    });
  }
  const qualifications: string[] = [];
  if (!matchesHardwareViewport(environment)) {
    qualifications.push(
      'Expected a display that fits a 1280 × 720 CSS viewport and a 2560 × 1440 drawing buffer at DPR 2',
    );
  }
  const renderer = environment.renderer?.trim();
  if (
    !renderer ||
    /swiftshader|llvmpipe|softpipe|software|basic render|\bwarp\b|lavapipe|unknown|masked/i.test(
      renderer,
    ) ||
    renderer !== operator.expectedRenderer.trim()
  ) {
    qualifications.push('Active hardware renderer identity could not be verified');
  }
  if (
    operator.hardwareAccelerationConfirmed !== true ||
    ![
      operator.machine,
      operator.cpu,
      operator.gpu,
      operator.displayMode,
      operator.buildSha,
      operator.browserVersion,
      operator.os,
    ].every((v) => v.trim()) ||
    operator.refreshHz === null ||
    !Number.isFinite(operator.refreshHz) ||
    operator.refreshHz <= 0
  ) {
    qualifications.push('Hardware acceleration, machine, display or build profile is unconfirmed');
  }
  if (qualifications.length) {
    return { status: 'unverified', reasons: qualifications, gates };
  }
  const failures = gates
    .filter((gate) => !gate.passed)
    .map(
      (gate) =>
        `${gate.name}: ${gate.measuredMs} ms (required ${gate.comparison} ${gate.limitMs} ms)`,
    );
  return { status: failures.length ? 'fail' : 'pass', reasons: failures, gates };
}
