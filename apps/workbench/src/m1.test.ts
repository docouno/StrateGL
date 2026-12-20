// @vitest-environment node
import { expect, it, vi } from 'vitest';
import type { EngineStats } from 'strategl';
import {
  acceleration,
  measurementVerdict,
  stageExit,
  referenceHardware,
  verifiedHardware,
  scoreSeries,
} from '../benchmark/m1.js';
import { engineModules, monitorDisplay } from '../benchmark/driver.js';
import { distribution, stepCount } from './benchmark-report.js';

it('continues a physical sequence only after a completed, confirmed series', () => {
  expect(stageExit('pass', false, 'unchanged')).toBe(0);
  expect(stageExit('fail', false, 'unchanged')).toBe(3);
  expect(stageExit('unverified', false, 'unchanged')).toBe(3);
  expect(stageExit('unverified', false, 'unconfirmed')).toBe(1);
  expect(stageExit('unverified', false, 'changed')).toBe(1);
  expect(stageExit('invalid', false, 'unchanged')).toBe(1);
  expect(stageExit('unverified', true)).toBe(0);
});

it('rejects a failed integrity check even when every timing stage passed', () => {
  const passed = ['pass', 'pass', 'pass'];
  expect(measurementVerdict(passed, false).status).toBe('pass');
  expect(measurementVerdict(passed, true).status).toBe('invalid');
  expect(measurementVerdict(passed, true).error).toContain('integrity');
  expect(measurementVerdict(['pass', 'fail', 'pass'], true).status).toBe('fail');
  expect(measurementVerdict(['pass', 'unverified', 'pass'], true).status).toBe('unverified');
});

const gpu = 'NVIDIA GeForce RTX 3070';
const renderer = 'ANGLE (NVIDIA, ' + gpu + ' (0x2484) Direct3D11, D3D11)';
const profile = {
  machine: 'workstation',
  cpu: 'CPU',
  gpu,
  hardwareAccelerationConfirmed: true,
  expectedRenderer: renderer,
  refreshHz: 120,
  displayMode: '2560 x 1440',
};
const adapter = {
  glRenderer: renderer,
  ...acceleration({ webgl: 'enabled', gpu_compositing: 'enabled' }),
  disqualifyingFlags: [],
};

it('follows static engine chunks once across minified and formatted imports', () => {
  const files = new Map([
    ['index.mjs', 'import{a}from"./x-A.mjs";import{b}from"./b.mjs";import("./lazy.mjs");'],
    ['x-A.mjs', 'import { c } from "./shared.mjs";'],
    ['b.mjs', 'import "./shared.mjs";\nimport "./index.mjs";'],
    ['shared.mjs', 'export const c = 1;'],
  ]);
  const read = vi.fn((name: string) => files.get(name)!);
  expect([...engineModules(read)]).toEqual([...files.keys()]);
  expect(read).toHaveBeenCalledTimes(files.size);
});

it('rejects a visible page that starts without focus even if focus returns before drawing', () => {
  const target = new EventTarget();
  let focused = false;
  vi.stubGlobal('window', target);
  vi.stubGlobal(
    'document',
    Object.assign(new EventTarget(), { hidden: false, hasFocus: () => focused }),
  );
  try {
    monitorDisplay();
    focused = true;
    expect(target).toHaveProperty('displayInterrupted', true);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('waits for the empty window only until its first real activation', () => {
  const target = new EventTarget();
  let focused = false;
  const page = Object.assign(new EventTarget(), { hidden: true, hasFocus: () => focused });
  vi.stubGlobal('window', target);
  vi.stubGlobal('document', page);
  try {
    expect(monitorDisplay(true)).toBe(false);
    page.hidden = false;
    page.dispatchEvent(new Event('visibilitychange'));
    expect(target).toHaveProperty('displayInterrupted', null);
    focused = true;
    target.dispatchEvent(new Event('focus'));
    expect(target).toHaveProperty('displayInterrupted', false);
    target.dispatchEvent(new Event('blur'));
    expect(target).toHaveProperty('displayInterrupted', true);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('retains a focus loss even before the first activation poll', () => {
  const target = new EventTarget();
  let focused = false;
  vi.stubGlobal('window', target);
  vi.stubGlobal(
    'document',
    Object.assign(new EventTarget(), { hidden: false, hasFocus: () => focused }),
  );
  try {
    expect(monitorDisplay(true)).toBe(false);
    focused = true;
    target.dispatchEvent(new Event('focus'));
    focused = false;
    target.dispatchEvent(new Event('blur'));
    focused = true;
    target.dispatchEvent(new Event('focus'));
    expect(target).toHaveProperty('displayInterrupted', true);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('retains a monitor move even without a focus or size change', () => {
  const target = Object.assign(new EventTarget(), {
    screenX: -1920,
    screenY: 0,
    __m1WindowOrigin: [-1920, 0],
  });
  vi.stubGlobal('window', target);
  vi.stubGlobal(
    'document',
    Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true }),
  );
  try {
    monitorDisplay();
    expect(target).toHaveProperty('displayInterrupted', false);
    target.screenX = 0;
    expect(target).toHaveProperty('displayInterrupted', true);
    target.screenX = -1920;
    expect(target).toHaveProperty('displayInterrupted', true);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('retains a blur even if a visible window has already regained focus', () => {
  const target = new EventTarget();
  vi.stubGlobal('window', target);
  vi.stubGlobal(
    'document',
    Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true }),
  );
  try {
    monitorDisplay();
    expect(target).toHaveProperty('displayInterrupted', false);
    target.dispatchEvent(new Event('blur'));
    expect(target).toHaveProperty('displayInterrupted', true);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('checks the actual adapter, unmasked context, display and acceleration together', () => {
  expect(referenceHardware(profile, adapter, renderer)).toBe(true);
  for (const name of [
    'SwiftShader',
    'Intel',
    'NVIDIA GeForce RTX 3070 Ti',
    gpu + ' Laptop GPU',
    gpu + '0',
    gpu + ' (software)',
  ]) {
    const bad = renderer.replace(gpu, name);
    expect(
      referenceHardware(
        { ...profile, expectedRenderer: bad },
        { ...adapter, glRenderer: bad },
        bad,
      ),
    ).toBe(false);
    expect(referenceHardware(profile, { ...adapter, glRenderer: bad }, renderer)).toBe(false);
  }
  expect(referenceHardware(null, adapter, renderer)).toBe(false);
  expect(referenceHardware(profile, adapter, renderer + ' ')).toBe(false);
  expect(referenceHardware(profile, { ...adapter, webgl2: 'disabled' }, renderer)).toBe(false);
  expect(referenceHardware(profile, { ...adapter, webgl: 'disabled' }, renderer)).toBe(false);
  expect(referenceHardware(profile, { ...adapter, gpu_compositing: 'disabled' }, renderer)).toBe(
    false,
  );
  expect(
    referenceHardware(profile, { ...adapter, disqualifyingFlags: ['--headless'] }, renderer),
  ).toBe(false);
  for (const missing of [
    { refreshHz: null },
    { machine: '' },
    { gpu: 'NVIDIA' },
    { hardwareAccelerationConfirmed: false },
  ]) {
    expect(referenceHardware({ ...profile, ...missing }, adapter, renderer)).toBe(false);
  }
});

it('qualifies an integrated GPU against its own profile without certifying the reference machine', () => {
  const gpu = 'Intel(R) Iris(R) Xe Graphics';
  const context = 'ANGLE (Intel, ' + gpu + ', OpenGL 4.6)';
  const glRenderer = context + ' driver 123';
  const device = {
    ...profile,
    target: 'device' as const,
    dpr: 1,
    gpu,
    expectedRenderer: context,
    expectedAdapter: glRenderer,
  };
  const active = { ...adapter, glRenderer };
  expect(verifiedHardware(device, active, context)).toBe(true);
  expect(verifiedHardware({ ...device, dpr: 2 }, active, context)).toBe(true);
  expect(referenceHardware(device, active, context)).toBe(false);
  expect(verifiedHardware({ ...device, dpr: 3 }, active, context)).toBe(false);
  expect(verifiedHardware({ ...device, expectedAdapter: renderer }, active, context)).toBe(false);
  expect(verifiedHardware(device, active, renderer)).toBe(false);
  expect(verifiedHardware(device, { ...active, disqualifyingFlags: ['--headless'] }, context)).toBe(
    false,
  );
  expect(verifiedHardware(device, { ...active, gpu_compositing: 'disabled' }, context)).toBe(false);
  for (const software of ['SwiftShader', 'llvmpipe', 'Microsoft Basic Render Driver']) {
    const name = context + ' ' + software;
    expect(
      verifiedHardware(
        { ...device, expectedAdapter: name, expectedRenderer: name },
        { ...active, glRenderer: name },
        name,
      ),
    ).toBe(false);
  }
  expect(verifiedHardware(profile, adapter, renderer)).toBe(true);
  expect(referenceHardware({ ...profile, dpr: 1 }, adapter, renderer)).toBe(false);
});

function samples() {
  return Array.from({ length: stepCount + 1 }, (_, i) => ({
    stats: {
      frameId: i + 1,
      state: 'ready',
      frameAtMs: 100 + 17 * i,
      frameTimeMs: i ? 17 : null,
      gpuRenderer: renderer,
      dpr: 2,
      viewMode: 'plan',
      visibleInstances: 120,
      requiredInstances: null,
      submittedInstances: 200,
      chunkUploads: 0,
      detailTransition: null,
    } as EngineStats,
    submittedAtMs: 110 + 16 * i,
    visible: true,
    pitch: 5,
    point: { x: 640 + 2 * Math.min(i, stepCount - i), y: 360 },
  }));
}

function score(data: ReturnType<typeof samples>) {
  return scoreSeries(
    { name: 'plan-pan', mode: 'plan', samples: data },
    'plan-pan',
    renderer,
    stepCount,
    distribution,
  );
}

it('checks every motion frame against the measured device pixel ratio', () => {
  const data = samples();
  for (const sample of data) {
    sample.stats = { ...sample.stats, dpr: 1 };
  }
  const run = () =>
    scoreSeries(
      { name: 'plan-pan', mode: 'plan', samples: data },
      'plan-pan',
      renderer,
      stepCount,
      distribution,
      1,
    );
  expect(run().error).toBeUndefined();
  expect(score(data).error).toBeDefined();
  data[5]!.stats = { ...data[5]!.stats, dpr: 2 };
  expect(run().error).toBeDefined();
});

it('allows the full budget on each side of a transition but never pools the limits', () => {
  const data = samples();
  const set = (a: number, b: number) => {
    Object.assign(data[1]!.stats, {
      submittedInstances: a + b,
      detailTransition: { submittedA: a, submittedB: b, weightB: 0.5 },
    });
  };
  set(5000, 5000);
  expect(score(data)).toMatchObject({ mixed: 1, peak: 10000 });
  for (const [a, b] of [
    [6000, 1000],
    [1000, 5001],
    [-1, 200],
    [1.5, 2.5],
  ] as const) {
    set(a, b);
    expect(score(data).error).toBeTruthy();
  }
});

it('keeps every interval and separates frame starts from submissions', () => {
  const data = samples();
  expect(score(data)).toMatchObject({ frames: { p95: 17 }, submissions: { p95: 16 } });
  expect(score(data.slice(1)).error).toBeTruthy();
  for (const bad of [
    { frameId: 90 },
    { frameTimeMs: null },
    { gpuRenderer: null },
    { chunkUploads: 1 },
    { chunkUploads: -1 },
    { submittedInstances: 5001 },
    { submittedInstances: 10001 },
    { detailTransition: { submittedA: 8000, submittedB: 8000 }, submittedInstances: 16000 },
  ]) {
    const changed = samples();
    Object.assign(changed[1]!.stats, bad);
    expect(score(changed).error).toBeTruthy();
  }
  data[15]!.point.x++;
  expect(score(data).error).toBeTruthy();
});
