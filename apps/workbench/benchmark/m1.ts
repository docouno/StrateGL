import type { EngineStats, ScreenPoint, ViewMode } from 'strategl';
import type { distribution } from '../src/benchmark-report.js';

interface Profile {
  target?: 'device' | 'reference';
  dpr?: number;
  expectedAdapter?: string;
  gpu: string;
  hardwareAccelerationConfirmed: boolean;
  expectedRenderer: string;
  refreshHz: number | null;
  displayMode: string;
  machine: string;
  cpu: string;
}

type Adapter = ReturnType<typeof acceleration> & {
  glRenderer?: string;
  disqualifyingFlags: string[];
};

// Current Chromium groups both contexts under webgl. Preserve separate
// WebGL2 results when supplied and reject an explicit downgrade.
export function acceleration(features: Record<string, string> = {}) {
  const { webgl, webgl2, gpu_compositing } = features;
  return { webgl, webgl2, gpu_compositing };
}

// Match the model reported by the active context. A device in the machine's
// adapter list or the operator's declaration alone says nothing about routing.
function desktop3070(renderer: string) {
  return (
    /\bNVIDIA GeForce RTX 3070\b/i.test(renderer) &&
    !/\b(ti|laptop|mobile|max-q|notebook|virtual|basic render|warp)\b|swiftshader|llvmpipe|softpipe|software|lavapipe|unknown|masked|virgl/i.test(
      renderer,
    )
  );
}

function activeHardware(profile: Profile | null, adapter: Adapter, renderer: string | null) {
  return !!(
    profile?.hardwareAccelerationConfirmed === true &&
    profile.gpu &&
    profile.cpu &&
    profile.machine &&
    profile.displayMode &&
    profile.refreshHz &&
    Number.isFinite(profile.refreshHz) &&
    profile.refreshHz > 0 &&
    !adapter.disqualifyingFlags.length &&
    adapter.webgl === 'enabled' &&
    (adapter.webgl2 === undefined || adapter.webgl2 === 'enabled') &&
    adapter.gpu_compositing === 'enabled' &&
    renderer &&
    renderer === profile.expectedRenderer
  );
}

export function referenceHardware(
  profile: Profile | null,
  adapter: Adapter,
  renderer: string | null,
) {
  return !!(
    profile &&
    (profile.target === undefined || profile.target === 'reference') &&
    (profile.dpr === undefined || profile.dpr === 2) &&
    profile.gpu === 'NVIDIA GeForce RTX 3070' &&
    activeHardware(profile, adapter, renderer) &&
    adapter.glRenderer &&
    desktop3070(adapter.glRenderer) &&
    renderer &&
    desktop3070(renderer)
  );
}

// A device result describes only the recorded hardware and pixel density.
// Chromium may include a driver version in CDP but omit it in WebGL.
export function verifiedHardware(
  profile: Profile | null,
  adapter: Adapter,
  renderer: string | null,
) {
  if (profile?.target !== 'device') {
    return referenceHardware(profile, adapter, renderer);
  }
  const software =
    /swiftshader|llvmpipe|softpipe|software|lavapipe|virgl|virtual|basic render|\bwarp\b|unknown|masked/i;
  return !!(
    activeHardware(profile, adapter, renderer) &&
    (profile.dpr === 1 || profile.dpr === 2) &&
    adapter.glRenderer &&
    adapter.glRenderer === profile.expectedAdapter &&
    renderer &&
    adapter.glRenderer.includes(profile.gpu) &&
    renderer.includes(profile.gpu) &&
    !software.test(adapter.glRenderer) &&
    !software.test(renderer)
  );
}

interface Sample {
  submittedAtMs: number;
  stats: EngineStats;
  point: ScreenPoint;
  pitch: number;
  visible: boolean;
}

export function stageExit(status: string, diagnostic: boolean, answer?: string) {
  if (status === 'pass' || (diagnostic && status === 'unverified')) {
    return 0;
  }
  return !diagnostic && answer === 'unchanged' && (status === 'fail' || status === 'unverified')
    ? 3
    : 1;
}

export function measurementVerdict(stages: readonly string[], commandFailed: boolean) {
  const status = ['invalid', 'fail', 'unverified', 'pass'].find((value) => stages.includes(value));
  if (commandFailed && status === 'pass') {
    return {
      status: 'invalid',
      error:
        'The measurement command or its integrity checks failed despite passing stage reports.',
    };
  }
  return { status: status ?? 'invalid' };
}

export const motionViewLimit = 5000;

function withinViewLimit(count: number) {
  return Number.isSafeInteger(count) && count >= 0 && count <= motionViewLimit;
}

export function scoreSeries(
  { name, samples, mode }: { name: string; samples: Sample[]; mode: ViewMode },
  expected: string,
  renderer: string | null,
  steps: number,
  summarize: typeof distribution,
  dpr = 2,
) {
  if (
    name !== expected ||
    samples.length !== steps + 1 ||
    mode !== (name.startsWith('plan') ? 'plan' : 'isometric')
  ) {
    return { error: 'Incorrect trajectory or sample count' };
  }
  const frames: number[] = [];
  const submissions: number[] = [];
  let mixed = 0;
  let peak = 0;
  let uploads = 0;
  const held = name.includes('-held-');
  const zoom = name.endsWith('zoom');
  const close = (x: number, y: number) => Math.abs(x - y) < 0.0001;
  for (const [i, sample] of samples.entries()) {
    const { stats: s, point, pitch, visible } = sample;
    const blend = s.detailTransition;
    const displacement = Math.min(i, steps - i);
    const view = name === 'switch' && i % 2 ? 'plan' : mode;
    const pan = name !== 'switch' && !zoom;
    const baseZoom = held ? 20 : zoom ? 2 : 5;
    const planZoom = baseZoom / (mode === 'plan' ? 1 : 2);
    const expectedPitch = planZoom * (view === 'plan' ? 1 : Math.sqrt(1.25));
    if (
      !visible ||
      s.state !== 'ready' ||
      s.viewMode !== view ||
      s.gpuRenderer !== renderer ||
      s.dpr !== dpr ||
      s.requiredInstances !== null ||
      !Number.isSafeInteger(s.chunkUploads) ||
      s.chunkUploads < 0 ||
      !Number.isSafeInteger(s.submittedInstances) ||
      s.submittedInstances <= 0 ||
      !Number.isSafeInteger(s.visibleInstances) ||
      s.visibleInstances <= 0 ||
      (blend
        ? !withinViewLimit(blend.submittedA) ||
          !withinViewLimit(blend.submittedB) ||
          blend.submittedA + blend.submittedB !== s.submittedInstances
        : s.submittedInstances > motionViewLimit) ||
      !close(point.x, 640 + (pan ? displacement * 2 : 0)) ||
      !close(point.y, 360) ||
      !(pitch > 0) ||
      !close(pitch, expectedPitch * (zoom ? 1.04 ** displacement : 1))
    ) {
      return { error: 'Unexpected surface, pose or instance count at frame ' + i };
    }
    if (
      held &&
      (s.pyramid?.state !== 'ready' ||
        s.pyramid.detail.pending !== 1 ||
        (name.endsWith('trace')
          ? s.edgeHighlight?.edgeId !== 'to-B' || s.edgeHighlight.status !== 'portal'
          : s.edgeHighlight !== null))
    ) {
      return { error: 'Delayed route changed at frame ' + i };
    }
    if (
      blend &&
      blend.submittedA > 0 &&
      blend.submittedB > 0 &&
      blend.weightB > 0 &&
      blend.weightB < 1
    ) {
      mixed++;
    }
    peak = Math.max(peak, s.submittedInstances);
    uploads += s.chunkUploads;
    if (i === 0) {
      continue;
    }
    const previous = samples[i - 1]!;
    if (s.frameAtMs === null || previous.stats.frameAtMs === null) {
      return { error: 'Missing frame clock at frame ' + i };
    }
    const dt = s.frameAtMs - previous.stats.frameAtMs;
    const submitted = sample.submittedAtMs - previous.submittedAtMs;
    if (
      s.frameId !== previous.stats.frameId + 1 ||
      !Number.isFinite(s.frameAtMs) ||
      !Number.isFinite(previous.stats.frameAtMs) ||
      !Number.isFinite(submitted) ||
      dt <= 0 ||
      dt !== s.frameTimeMs ||
      submitted <= 0
    ) {
      return { error: 'Discontinuous samples at frame ' + i };
    }
    frames.push(dt);
    submissions.push(submitted);
  }
  // Zoom can cross new detail cuts in either direction. The untimed graph
  // probe checks the identity of those lazy uploads on a round trip.
  if (!zoom && uploads) {
    return { error: 'Resident geometry re-uploaded' };
  }
  return { frames: summarize(frames), submissions: summarize(submissions), mixed, peak, uploads };
}
