import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import process, { argv } from 'node:process';
import { checkCoverage, reportTests } from '../webgl/coverage.ts';
import { distribution, stepCount, trajectoryNames } from '../src/benchmark-report.ts';
import { measurementVerdict, motionViewLimit, verifiedHardware, scoreSeries } from './m1.ts';
import { openingReference } from './open-coverage.ts';
import { buildDigest } from './driver.ts';
import { matrix } from './pyramid-inputs.mjs';
import { checkMemoryReplay, checkMapPresentation, checkMapReplay } from './m1-evidence.mjs';

const [, , commit, tree, failed] = argv;
const timingsOnly = argv[5] === '--timings-only';
const root = '/results/';
const text = (path) => readFile(root + path, 'utf8');
const inventory = (await text('assets.sha256'))
  .trimEnd()
  .split('\n')
  .map((line) => [line.slice(66), line.slice(0, 64)]);
function digest(prefix, filter) {
  const files = inventory.filter(([name]) => name.startsWith(prefix) && filter.test(name));
  assert(files.length, 'Empty asset inventory');
  return buildDigest(new Map(files.map(([name, hash]) => [name.slice(prefix.length), hash])));
}
const modules = digest('packages/strategl/dist', /\.mjs$/);
const workbench = digest('apps/workbench/dist/', /\.(html|js|css|svg|woff2)$/);
const report = {
  source: { commit, tree, modules, workbench, files: 'assets.sha256' },
  command: timingsOnly ? 'make measure-m1' : 'make verify-m1',
  raw: {},
  stages: {},
  checks: {},
  errors: [],
  hardware: 'unverified',
  visual: 'pending',
  status: 'incomplete',
};
async function read(stage, prefix = 'run.') {
  const directories = (await readdir(root + stage)).filter((name) => name.startsWith(prefix));
  assert.equal(directories.length, 1, stage + ' requires one run');
  const path = stage + '/' + directories[0] + '/report.json';
  report.raw[stage] = path;
  return JSON.parse(await text(path));
}
const checks = report.checks;
const modes = ['plan', 'isometric'];
const inputs = [
  'balanced-10000',
  ...['flat', 'balanced', 'zipf'].flatMap((shape) => [shape + '-50000', shape + '-100000']),
];
const timings = ['opening', 'motion', 'pyramid'];

// Keep the evidence for unaffected stages even if a command failed or one
// file is missing. Only a consistent, complete set can qualify the build.
async function collect(name, prefix, verify) {
  if (timingsOnly && !timings.includes(name)) {
    return;
  }
  try {
    const data = await read(name, prefix);
    if (data.source) {
      assert.deepEqual(
        { commit: data.source.commit, tree: data.source.tree, dirty: data.source.dirty },
        { commit, tree, dirty: false },
        'Different or dirty source',
      );
    }
    if (timings.includes(name)) {
      assert(data.source);
      assert.equal(data.buildSha ?? data.source.modulesSha, modules, 'Library changed');
      const { operator, gpu, browserVersion: browser } = data;
      if (operator) {
        report.requestedProfile ??= operator;
      }
      assert(operator !== undefined && gpu && browser, data.error ?? 'Missing device metadata');
      const { dpr } = data;
      assert([1, 2].includes(dpr));
      if (operator) {
        assert.equal(dpr, operator.dpr ?? 2);
      }
      const device = { operator, gpu, browser, dpr };
      report.device ??= device;
      assert.deepEqual(device, report.device, 'Device changed');
      assert(['pass', 'fail', 'unverified'].includes(data.status), data.error ?? data.status);
    }
    await verify(data);
    report.stages[name] = timings.includes(name) ? data.status : 'pass';
  } catch (error) {
    report.stages[name] = 'invalid';
    report.errors.push(name + ': ' + String(error));
  }
}

function verified(stage, confirmation, renderer) {
  assert.equal(confirmation.displayConfirmation, 'unchanged');
  assert.equal(confirmation.entireFrameConfirmed, true);
  assert(verifiedHardware(stage.operator, stage.gpu, renderer), 'Unverified GPU');
}

await collect('webgl', 'run.', async (webgl) => {
  const tests = reportTests(webgl, 'run');
  const discovery = report.raw.webgl.replace(/report\.json$/, 'discovery.json');
  checkCoverage(reportTests(JSON.parse(await text(discovery)), 'list'), tests);
  for (const [name, file] of Object.entries({
    journey: 'workbench-m1',
    ports: 'runtime-pyramid-trace',
    ownership: 'runtime-pyramid-labels',
    access: 'runtime-navigation-lifetime',
    restore: 'runtime-restore',
    motion: 'runtime-transition-visual',
    reduced: 'runtime-transition-input',
    labels: 'labels-map',
    collisions: 'labels-placement',
    precision: 'volume-precision',
    dpr: 'runtime-lod-regions',
    residency: 'workbench-map-labels',
    delayed: 'runtime-pyramid-edge-lifetime',
    picking: 'picking',
    attributes: 'runtime-patches',
  })) {
    const group = tests.filter(
      (test) => test.file.endsWith('/' + file + '.spec.ts') || test.file === file + '.spec.ts',
    );
    assert(group.length, 'No WebGL proof for ' + name);
    checks[name] = { status: 'pass', tests: group.map((t) => t.label) };
  }
  report.webglTests = tests.length;
});
await collect('held', 'matrix.', (held) => {
  const expected = [...inputs, 'deep-100000'].flatMap((source) =>
    modes.flatMap((mode) =>
      ['worker', 'main', 'custom'].map((path) => [source, mode, path].join('/')),
    ),
  );
  assert.deepEqual(
    held.map((r) => [r.version.source, r.mode, r.path].join('/')).sort(),
    expected.sort(),
  );
  const probes = held.filter((r) => r.version.source === 'balanced-10000' && r.path === 'custom');
  checks.zoomResidency = probes.map(({ mode, residency: { initial, ids, frames } }) => {
    assert.equal(new Set(ids).size, ids.length);
    assert(initial > 0 && ids.length > initial && frames.length === stepCount);
    return { status: 'pass', mode, initial, newPages: ids.length - initial };
  });
  checks.delayedPlacement = { status: 'pass', instrumented: true, cases: held.length };
});
await collect('navigation', 'run.', (navigation) => {
  assert.equal(navigation.source.buildSha, workbench, 'Workbench changed');
  assert.equal(navigation.status, 'passed');
  const cases = ['deep:1000000', 'wide:1000000', 'flat:100000'];
  for (const name of cases) {
    for (const mode of modes) {
      assert(navigation.cases[name].runs[mode]);
    }
  }
  checks.navigation = { status: 'pass', cases };
});
await collect('opening', 'benchmark.', (opening) => {
  const expected = inputs.flatMap((input) =>
    modes.flatMap((mode) =>
      (input === 'balanced-10000'
        ? ['cold', 'warm-1', 'warm-2', 'warm-3']
        : ['worker', 'main']
      ).map((trial) => [input, mode, trial].join('/')),
    ),
  );
  assert.deepEqual(opening.cells.map((c) => c.id).sort(), expected.sort());
  assert.deepEqual(
    opening.diagnostics.map((d) => d.failure),
    ['factory', 'timeout', 'recovery'],
  );
  assert(opening.diagnostics.every((d) => d.sample.errors.length === 0));
  const status = ['fail', 'unverified', 'pass'].find((s) =>
    opening.cells.some((c) => c.status === s),
  );
  assert(opening.cells.every((c) => ['pass', 'fail', 'unverified'].includes(c.status)));
  assert.equal(opening.status, status);
  checks.opening = opening.cells.map((c) => {
    const [input, mode, trial] = c.id.split('/');
    const limit = trial === 'cold' ? 300 : trial.startsWith('warm') ? 150 : 250;
    const { fixture, time } = c;
    assert.equal(fixture.shape + '-' + fixture.n, input);
    openingReference(fixture, mode);
    assert.equal(c.viewMode, mode);
    assert.equal(c.limitMs, limit);
    assert.deepEqual(time.errors, []);
    assert.deepEqual(time.selection, [c.peak]);
    assert(time.page.frames.length > 0);
    for (const { surface, stats } of [...time.page.frames, ...(c.memory?.page.frames ?? [])]) {
      assert.equal(stats.dpr, opening.dpr);
      assert.equal(surface.dpr, opening.dpr);
      assert.equal(surface.backingWidth, 1280 * opening.dpr);
      assert.equal(surface.backingHeight, 720 * opening.dpr);
    }
    const ms = time.presentation?.durationMs;
    if (c.status !== 'unverified') {
      if (!trial.startsWith('warm-')) {
        checkMemoryReplay(c.memory);
      }
      assert(Number.isFinite(ms) && ms > 0);
      assert.equal(c.status, ms < limit ? 'pass' : 'fail');
      for (const frame of [...time.page.frames, ...(c.memory?.page.frames ?? [])]) {
        verified(opening, c, frame.stats.gpuRenderer);
      }
    }
    return {
      id: c.id,
      seed: fixture.seed,
      ms,
      belowMs: limit,
      target250: c.target250,
      status: c.status,
      reasons: c.reasons,
    };
  });
});
await collect('motion', 'benchmark.', (movement) => {
  const m = movement.motion;
  assert.equal(movement.maxInstances, motionViewLimit);
  const names = [
    ...trajectoryNames,
    ...modes.flatMap((mode) => [mode + '-held-plain', mode + '-held-trace']),
  ];
  assert.equal(m.status, movement.status);
  openingReference(m.fixture, 'plan');
  assert.equal(m.fixture.n, 10000);
  assert(m.idle && !m.faults.length && m.reads.filter((id) => id === m.target).length === 1);
  assert.equal(m.series.length, names.length);
  const series = m.series.map((s, i) => {
    const result = scoreSeries(s, names[i], m.renderer, stepCount, distribution, movement.dpr);
    assert(!result.error, result.error);
    assert.deepEqual(s.frames, result.frames);
    assert.deepEqual(s.submissions, result.submissions);
    return { name: s.name, intervals: s.samples.length - 1, ...result };
  });
  if (m.status !== 'unverified') {
    verified(movement, m, m.renderer);
    assert(series.every((s) => !s.name.endsWith('zoom') || s.mixed));
    assert.equal(m.status, series.every((s) => s.frames.p95 <= 16.6) ? 'pass' : 'fail');
  }
  checks.movement = { status: m.status, seed: m.fixture.seed, reasons: m.reasons, series };
});
await collect('pyramid', 'run.', (pyramid) => {
  const { gates, status, reasons, cases } = pyramid;
  const expected = [];
  assert.deepEqual(Object.keys(cases).sort(), [...matrix].sort());
  for (const name of matrix) {
    const scored = name === 'balanced:1000000' || name === 'wide:1000000';
    assert.equal(cases[name].runs.length, scored ? 8 : 4);
    for (const mode of modes) {
      for (const trial of scored ? [1, 2, 3, 'memory'] : [1, 'memory']) {
        const id = mode + '-' + trial;
        const run = cases[name].runs.find((r) => r.id === id);
        const { phases, memory } = run;
        assert.equal(memory, trial === 'memory');
        if (memory) {
          checkMapReplay(run);
        }
        for (const phase of [phases.initial, phases.replacement]) {
          assert.equal(phase.stats.dpr, pyramid.dpr);
          assert.deepEqual(phase.viewport, [
            1280,
            720,
            pyramid.dpr,
            1280 * pyramid.dpr,
            720 * pyramid.dpr,
          ]);
        }
        if (status !== 'unverified') {
          if (!memory) {
            for (const phase of [phases.initial, phases.replacement]) {
              checkMapPresentation(phase.presentation);
            }
          }
          verified(pyramid, pyramid, phases.initial.stats.gpuRenderer);
          verified(pyramid, pyramid, phases.replacement.stats.gpuRenderer);
        }
        if (scored && trial !== 'memory') {
          const elapsedMs = phases.initial.presentation?.elapsedMs ?? null;
          expected.push({ name, id, elapsedMs, passed: elapsedMs > 0 && elapsedMs < 100 });
        }
      }
    }
  }
  assert.deepEqual(gates, expected);
  if (status !== 'unverified') {
    assert.equal(status, gates.every((g) => g.passed) ? 'pass' : 'fail');
  }
  checks.pyramid = { status, gates, reasons };
});
const outcome = measurementVerdict(
  timings.map((name) => report.stages[name]),
  failed !== '0',
);
const inputError = (await readdir(root)).includes('input-error.txt');
if (inputError) {
  report.errors.push((await text('input-error.txt')).trim());
} else if (outcome.error) {
  report.errors.push(outcome.error);
}
const verdict = inputError ? 'invalid' : outcome.status;
report.target = report.requestedProfile
  ? (report.requestedProfile.target ?? 'reference')
  : 'diagnostic';
report.measurement = verdict;
if (checks.opening && checks.movement && checks.pyramid) {
  const observed = (values, withinLimit) => ({
    total: values.length,
    measured: values.filter(Number.isFinite).length,
    withinLimit: values.filter((value) => Number.isFinite(value) && withinLimit(value)).length,
  });
  report.observed = {
    opening: observed(
      checks.opening.map((c) => (c.ms > 0 ? c.ms / c.belowMs : null)),
      (x) => x < 1,
    ),
    motion: observed(
      checks.movement.series.map((s) => s.frames.p95),
      (x) => x <= 16.6,
    ),
    pyramid: observed(
      checks.pyramid.gates.map((g) => (g.elapsedMs > 0 ? g.elapsedMs : null)),
      (x) => x < 100,
    ),
  };
  console.log('Observed timings', report.observed);
}
// Results from other machines and synthetic displays cannot qualify the reference run.
report.hardware = report.target === 'reference' ? verdict : 'unverified';
report.status = report.errors.length
  ? 'invalid'
  : timingsOnly
    ? verdict
    : report.hardware === 'pass'
      ? 'awaiting visual review'
      : report.hardware;
await writeFile(root + 'report.json', JSON.stringify(report, null, 2) + '\n');
console.log(report.target, report.status, ...report.errors);
if (['fail', 'invalid', 'incomplete'].includes(report.status)) {
  process.exitCode = 1;
}
