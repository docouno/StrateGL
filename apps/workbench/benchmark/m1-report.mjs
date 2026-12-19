import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import process, { argv } from 'node:process';
import { reportTests } from '../webgl/coverage.ts';
import { buildDigest } from './driver.ts';

const [, , commit, tree, failed] = argv;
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
  command: 'make verify-m1',
  raw: {},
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
try {
  const tests = reportTests(await read('webgl'), 'run');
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
  const held = await read('held', 'matrix.');
  assert.equal(held.length, 48);
  assert.equal(new Set(held.map((r) => [r.version.source, r.mode, r.path].join('/'))).size, 48);
  checks.delayedPlacement = { status: 'pass', instrumented: true, cases: held.length };
  const navigation = await read('navigation');
  const opening = await read('opening', 'benchmark.');
  const movement = await read('motion', 'benchmark.');
  const pyramid = await read('pyramid');
  for (const stage of [navigation, opening, movement, pyramid]) {
    assert.equal(stage.source.tree, tree, 'Different source tree');
    assert.equal(stage.source.commit, commit, 'Different commit');
    assert.equal(stage.source.dirty, false, 'Dirty source');
  }
  assert.equal(navigation.source.buildSha, workbench, 'Workbench changed');
  for (const sha of [opening.buildSha, movement.buildSha, pyramid.source.modulesSha]) {
    assert.equal(sha, modules, 'Library changed');
  }
  assert.equal(navigation.status, 'passed');
  checks.navigation = { status: 'pass', cases: Object.keys(navigation.cases) };
  assert.equal(opening.cells.length, 32);
  assert.equal(opening.diagnostics.length, 3);
  checks.opening = opening.cells.map((c) => ({
    id: c.id,
    seed: c.fixture.seed,
    ms: c.time.presentation?.durationMs,
    belowMs: c.limitMs,
    target250: c.target250,
    status: c.status,
    reasons: c.reasons,
  }));
  checks.pyramid = { status: pyramid.status, gates: pyramid.gates, reasons: pyramid.reasons };
  assert.equal(pyramid.gates.length, 12);
  checks.movement = {
    status: movement.status,
    seed: movement.motion.fixture.seed,
    reasons: movement.motion.reasons,
    series: movement.motion.series.map(({ samples, ...series }) => ({
      ...series,
      intervals: samples.length - 1,
    })),
  };
  const stages = [opening, movement, pyramid];
  for (const stage of stages) {
    assert.deepEqual(stage.operator, opening.operator, 'Operator changed');
    assert.equal(stage.browserVersion, opening.browserVersion, 'Browser changed');
    assert.deepEqual(stage.gpu, opening.gpu, 'GPU changed');
  }
  report.device = { operator: opening.operator, gpu: opening.gpu, browser: opening.browserVersion };
  report.hardware = ['invalid', 'fail', 'unverified', 'pass'].find((status) =>
    stages.some((s) => s.status === status),
  );
  report.status =
    failed === '0' && report.hardware === 'pass' ? 'awaiting visual review' : report.hardware;
  if (failed !== '0' && report.hardware === 'pass') {
    report.status = 'invalid';
  }
} catch (error) {
  report.errors.push(String(error));
  report.status = 'invalid';
}
await writeFile(root + 'report.json', JSON.stringify(report, null, 2) + '\n');
console.log(report.status, ...report.errors);
if (['fail', 'invalid', 'incomplete'].includes(report.status)) {
  process.exitCode = 1;
}
