import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import process, { argv, env, execPath, stdin, stdout } from 'node:process';
import { chromium } from '@playwright/test';
import { confirmDisplay, displayVerdict } from './driver.ts';
import { connectChromium, inspectChromium, readProfile } from './operator.mjs';
import { serve } from './pyramid-provider.mjs';
import { trial } from './pyramid-browser.mjs';

const matrix = [
  'balanced:36',
  'balanced:1000000',
  'wide:10000',
  'wide:100000',
  'wide:1000000',
  'flat:100000',
  'star:100000',
  'wide-star:1000000',
];
const cases = env.PYRAMID_CASES ? env.PYRAMID_CASES.split(',') : matrix;
const hardware = !!env.BENCHMARK_CDP;
const output = argv[2];
const reasons = new Set();
const report = {
  source: {
    commit: env.BENCHMARK_SHA,
    tree: env.BENCHMARK_TREE,
    dirty: env.BENCHMARK_DIRTY !== '0',
  },
  startedAt: new Date().toISOString(),
  profile: {
    viewport: '1280x720 CSS, DPR 2',
    worldPack: 'Prisms',
    reducedMotion: false,
    cache: 'Fresh browser context per trial, loopback HTTP no-store, driver caches untouched',
    clock: 'Empty shell before dynamic import to Chromium compositor presentation',
    memory:
      'Separate replay. CDP heap and backing storage, Node provider process sampled at 10 ms and phase boundaries. Renderer RSS from Chromium memory dumps. Logical WebGL allocation peaks.',
  },
  cases: {},
  gates: [],
  status: 'incomplete',
};
const save = () => writeFile(output + '/report.json', JSON.stringify(report, null, 2) + '\n');

async function measure(name) {
  const [shape, n] = name.split(':');
  const dir = output + '/' + shape + '-' + n;
  console.log('Preparing', name);
  execFileSync(
    execPath,
    ['--max-old-space-size=5632', '--expose-gc', 'benchmark/pyramid-host.mjs', dir, shape, n],
    { stdio: 'inherit' },
  );
  const host = JSON.parse(await readFile(dir + '/host.json', 'utf8'));
  const provider = await serve(dir, host);
  const runs = [];
  report.cases[name] = { host, io: provider.io, originalBytes: provider.originals, runs };
  const scored = name === 'balanced:1000000' || name === 'wide:1000000';
  const repetitions = scored ? 3 : 1;
  let browser;
  try {
    report.source.buildSha ??= provider.buildSha;
    assert.equal(provider.buildSha, report.source.buildSha, 'Client build changed during the run');
    browser = hardware
      ? await connectChromium(env.BENCHMARK_CDP)
      : await chromium.launch({
          args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-precise-memory-info'],
        });
    const flags = [];
    const gpu = await inspectChromium(browser, flags);
    const version = browser.version();
    report.gpu ??= gpu;
    report.browserVersion ??= version;
    assert.deepEqual(gpu, report.gpu, 'GPU configuration changed during the run');
    assert.equal(version, report.browserVersion, 'Browser version changed during the run');
    for (const reason of flags) {
      reasons.add(reason);
    }
    for (const mode of ['plan', 'isometric']) {
      for (let i = 0; i <= repetitions; i++) {
        const memory = i === repetitions;
        const id = mode + '-' + (memory ? 'memory' : i + 1);
        console.log(name, id);
        const run = await trial(browser, provider, host, hardware, mode, memory, dir + '/' + id);
        runs.push({ id, ...run });
        const { initial, replacement } = run.phases;
        if (!memory) {
          const elapsedMs = initial.presentation?.elapsedMs ?? null;
          const replacementMs = replacement.presentation?.elapsedMs ?? null;
          console.log({ elapsedMs, replacementMs });
          if (elapsedMs === null) {
            reasons.add('Missing first-frame presentation evidence');
          }
          if (replacementMs === null) {
            reasons.add('Missing replacement presentation evidence');
          }
          if (scored) {
            report.gates.push({
              name,
              id,
              elapsedMs,
              passed: elapsedMs !== null && elapsedMs < 100,
            });
            const renderer = initial.stats.gpuRenderer?.trim();
            if (
              !renderer ||
              /swiftshader|llvmpipe|softpipe|software|basic render|warp|lavapipe|unknown|masked|virgl|virtual/i.test(
                renderer,
              ) ||
              renderer !== report.operator?.expectedRenderer
            ) {
              reasons.add('Unverified hardware renderer');
            }
          }
        }
        await save();
      }
    }
  } finally {
    await provider.close();
    await browser?.close();
  }
}

try {
  assert.ok(
    cases.every((c) => matrix.includes(c)),
    'Choose pyramid_cases from ' + matrix,
  );
  assert.equal(new Set(cases).size, cases.length);
  if (!hardware) {
    reasons.add('Container diagnostics only');
  } else {
    const operator = (report.operator = await readProfile('/operator.json'));
    if (
      !operator.integratedLaptopConfirmed ||
      !operator.hardwareAccelerationConfirmed ||
      !operator.refreshHz ||
      !operator.machine ||
      !operator.cpu ||
      !operator.gpu ||
      !operator.displayMode
    ) {
      reasons.add('Confirm the integrated laptop GPU and display profile');
    }
  }
  for (const name of cases) {
    await measure(name);
  }
  if (report.gates.length !== 12 || cases.length !== matrix.length) {
    reasons.add('Partial matrix');
  }
  const wide = report.cases['wide:1000000'];
  const star = report.cases['wide-star:1000000'];
  if (wide && star) {
    for (const phase of ['initial', 'replacement']) {
      assert.deepEqual(wide.host[phase].parts, star.host[phase].parts);
      assert.deepEqual(wide.host[phase].start, star.host[phase].start);
    }
  }
  report.status = 'unverified';
  report.reasons = [...reasons];
  if (!reasons.size) {
    const failed = report.gates.filter((g) => !g.passed);
    const verdict = failed.length ? 'fail' : 'pass';
    const details = failed.map((g) => g.name + ' ' + g.id + ' exceeded or reached 100 ms');
    Object.assign(report, displayVerdict(verdict, details, 'unconfirmed'));
    await save();
    if (stdin.isTTY) {
      const confirmed = await confirmDisplay(
        stdin,
        stdout,
        report.operator.displayMode,
        report.operator.refreshHz,
      );
      Object.assign(report, displayVerdict(verdict, details, confirmed));
    }
  }
  console.log(report.status.toUpperCase(), ...report.reasons);
  if (hardware && report.status !== 'pass') {
    process.exitCode = 1;
  }
} catch (error) {
  report.status = 'invalid';
  report.reasons = [String(error)];
  throw error;
} finally {
  await save();
}
