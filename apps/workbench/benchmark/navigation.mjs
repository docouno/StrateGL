import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { argv, env } from 'node:process';
import { chromium } from '@playwright/test';
import { createViewportCamera } from 'strategl';
import { pageDriver, viewport, dpr } from './navigation-page.mjs';
import { startMeasurements } from './navigation-metrics.mjs';
import { serveNavigation } from './navigation-provider.mjs';

const matrix = ['deep:1000000', 'wide:1000000', 'flat:100000'];
const output = argv[2];
const cases = env.NAVIGATION_CASES ? env.NAVIGATION_CASES.split(',') : matrix;
const report = {
  source: {
    commit: env.BENCHMARK_SHA,
    tree: env.BENCHMARK_TREE,
    dirty: env.BENCHMARK_DIRTY !== '0',
  },
  profile: {
    viewport,
    dpr,
    worldPack: 'Prisms',
    reducedMotion: false,
    device: 'SwiftShader, functional diagnostics only',
    storage: 'One loopback HTTP provider per map, one fresh Workbench page per projection',
    series:
      'Per projection metrics.json.gz contains raw frames, GPU writes, requests and memory samples',
  },
  startedAt: new Date().toISOString(),
  cases: {},
  status: 'incomplete',
};
const save = () => writeFile(output + '/report.json', JSON.stringify(report, null, 2) + '\n');

function path(target) {
  return target.steps.map((entry) => entry.ref.partId);
}

// The root's far inset contains only ground. It releases both sides of
// the previous transition without speculatively bringing back a branch.
function inset({ targets }) {
  const { maxU, maxV } = targets.A.steps[0].summary.bounds;
  return { centerU: maxU - 0.4, centerV: maxV - 0.4, zoom: 4096 };
}

function checkReads(mode, target, result, missing, locate) {
  const { start, reads, requests } = result;
  const route = path(target);
  const addresses = requests.filter((request) => request.operation === 'locate');
  assert.deepEqual(
    addresses.map((request) => request.id),
    locate ? [target.id] : [],
  );
  assert.ok(requests.every((request) => request.status === 'sent'));
  assert.deepEqual(
    reads.filter((r) => route.includes(r.partId)).map((r) => r.partId),
    missing,
  );
  const parts = requests.filter((r) => r.operation === 'part');
  assert.deepEqual(parts.map((r) => r.partId).sort(), reads.map((r) => r.partId).sort());
  for (const [i, read] of reads.entries()) {
    if (i < missing.length) {
      assert.equal(read.partId, missing[i]);
      assert.deepEqual(read.pose, start, 'Camera moved before terminal verification');
    } else {
      const row = parts.find((r) => r.partId === read.partId);
      const camera = createViewportCamera({
        mode,
        widthCss: viewport.width,
        heightCss: viewport.height,
        ...read.pose,
      });
      assert.notDeepEqual(read.pose, start, 'Unexpected sibling while locating the target');
      assert.ok(camera.intersectsBounds(row.bounds, 1e-5), 'Read outside the new view');
      assert.ok(camera.cellPitchCss(row.extent) >= 5.1 - 1e-5);
    }
  }
  return {
    id: target.id,
    missing,
    locate,
    reads,
    focus: result.focus,
    pose: result.end,
    neighbors: parts.filter((r) => !route.includes(r.partId)).map((r) => r.seq),
  };
}

async function addresses({ page, ui, measure, provider, mode, trips }) {
  const { initial, regrouped, shape } = provider.host;
  const { A, B, D } = initial.targets;
  const remote = shape === 'deep' ? D : B;
  const resident = new Set([initial.root.partId]);

  // Start with just the root in both projections, regardless of which
  // regions fit the automatic opening pose on the first installation.
  await ui.fly(inset(initial));
  const opening = await ui.reopen(initial.profile);
  assert.equal(opening.pyramid.detail.residentBytes, initial.start.byteLength);
  assert.equal(opening.pyramid.detail.residentRecords, initial.start.recordCount);
  await page.evaluate(() => (window.journey.cover = true));
  async function visit(name, target, { hint, locate = false, warm = false }) {
    const missing = path(target).filter((ref) => !resident.has(ref));
    if (warm) {
      assert.deepEqual(missing, []);
    }
    const result = await measure(name, () => ui.go(target, hint), { warm, path: missing });
    trips[name] = checkReads(mode, target, result, missing, locate);
    for (const read of result.reads) {
      resident.add(read.partId);
    }
    assert.equal((await ui.idle()).pyramid.detail.evictions, 0);
  }
  await visit('coldHint', A, { hint: A.location });
  await visit('coldLookup', remote, { locate: true });
  for (let i = 1; i <= 3; i++) {
    await visit('warmA' + i, A, { warm: true });
    await visit('warmB' + i, remote, { warm: true });
  }
  trips.roof = await ui.roof('remote', remote.object, path(remote).at(-1));
  assert.equal(trips.roof.hit.address.source, 'object');
  if (regrouped) {
    const next = regrouped.targets.A;
    assert.equal(next.id, A.id);
    assert.notEqual(next.terminal, A.terminal);
    assert.notEqual(next.staleTerminalObject, A.id);
    await ui.fly(inset(initial));
    await ui.reopen(regrouped.profile);
    resident.clear();
    resident.add(regrouped.root.partId);
    await visit('staleHint', next, { hint: A.location, locate: true });
    trips.regrouped = await ui.roof('regrouped', next.object, path(next).at(-1));
  }
}

function bytes(initial, targets) {
  const parts = new Map();
  for (const target of targets) {
    for (const { ref } of target.steps.slice(1)) {
      parts.set(ref.partId, ref.byteLength);
    }
  }
  return [...parts.values()].reduce((sum, size) => sum + size, initial.start.byteLength);
}

function center(mode, { u, v, spanU, spanV, height }, scale) {
  const iso = mode === 'isometric';
  const shift = iso ? height * Math.sqrt(1.5) : 0;
  return {
    centerU: u + spanU / 2 - shift,
    centerV: v + spanV / 2 - shift,
    zoom: iso ? scale * 2 : scale,
  };
}

async function eviction({ page, ui, measure, provider, mode, trips }) {
  const { initial, shape } = provider.host;
  const { A, B, C, D } = initial.targets;
  // Use two similarly sized paths so the victim has the same visible
  // neighbors before and after pressure. A sibling of A can share almost
  // its entire path, leaving room for unrelated branches on just one trip.
  const candidates = [B, C, D].sort((a, b) => bytes(initial, [A, a]) - bytes(initial, [A, b]));
  const victim = candidates.at(-2);
  const pressure = candidates.at(-1);
  const maxBytes = bytes(initial, [A, pressure]);
  const cache = { ...initial.profile.cache, maxBytes };
  const away = inset(initial);
  await ui.fly(away);
  await ui.reopen({ ...initial.profile, cache });
  const atA = center(mode, A.object, 2048);
  async function showPinned() {
    await ui.fly(atA);
    await page.evaluate((id) => window.journey.engine.interaction.setFocus(id), A.id);
    const settled = await ui.idle();
    assert.equal(settled.detailTransition, null);
    assert.deepEqual(await page.evaluate(() => window.journey.engine.interaction.selection), [
      A.id,
    ]);
    const shown = await ui.getTarget(A.id);
    assert.deepEqual(shown.address, {
      source: 'object',
      version: A.location.version,
      partId: path(A).at(-1),
      row: A.row,
    });
    return { frame: settled.frameId, shown, pose: await ui.checkPose(atA) };
  }
  const pin = await measure(
    'pin',
    async () => {
      await ui.go(A, A.location);
      await page.keyboard.press('Enter');
      await page.evaluate((id) => (window.journey.pin = id), A.id);
      return showPinned();
    },
    { path: path(A) },
  );
  const before = (await provider.getRequests()).length;
  await ui.fly(away);
  const warm = await measure('beforePressure', () => ui.go(victim, victim.location), {
    path: path(victim),
  });
  const keyboard = await ui.traverse();
  async function displace() {
    await ui.fly(away);
    if (shape === 'flat') {
      // Blur without a new focus intent. Only the camera requests C.
      await ui.button('Controls').focus();
      await ui.fly(center(mode, pressure.object, 2048));
    } else {
      await ui.go(pressure, pressure.location);
    }
    const state = (await ui.idle()).pyramid.detail;
    assert.equal(state.residentBytes, maxBytes);
    assert.ok(state.evictions > 0);
    assert.equal((await ui.getTarget(A.id))?.address.source, 'object');
    assert.equal((await ui.getTarget(pressure.id))?.address.source, 'object');
    assert.equal(await ui.getTarget(victim.id), null);
    await ui.fly(away);
    return state;
  }
  const state = await measure('pressure', displace, {
    path: shape === 'flat' ? [] : path(pressure),
  });
  if (shape === 'flat') {
    await measure('restoreByCamera', async () => {
      await ui.fly(center(mode, victim.object, 2048));
      await ui.fly(warm.end);
    });
    assert.deepEqual(
      await ui.traverse(),
      keyboard,
      'Focus, ARIA or traversal changed after eviction',
    );
    await measure('displaceAgain', displace);
  }
  const retained = new Set([...path(A), ...path(pressure)]);
  const missing = path(victim).filter((ref) => !retained.has(ref));
  assert.ok(missing.length);
  const result = await measure('afterEviction', () => ui.go(victim, victim.location), {
    path: missing,
  });
  assert.deepEqual(await ui.traverse(), keyboard);
  await ui.fly(away);
  const pinnedReturn = await measure('pinnedReturn', showPinned);
  await page.evaluate(() => (window.journey.pin = null));
  const reads = (await provider.getRequests()).slice(before);
  assert.ok(!reads.some((r) => path(A).includes(r.partId)), 'Reloaded the selected branch');
  trips.eviction = {
    cache,
    pinned: A.id,
    pin,
    pinnedReturn,
    victim: victim.id,
    pressure: pressure.id,
    state,
    keyboard,
    automaticReturn: shape === 'flat',
    after: checkReads(mode, victim, result, missing, false),
  };
}

async function descent({ ui, page, provider, mode, trips }) {
  const { initial } = provider.host;
  const { A, B } = initial.targets;
  const { steps } = A;
  const terminal = steps.at(-1);
  const last = terminal.ref.partId;
  const carrier = terminal.parentPartId;
  const { peak, fragment, cells } = terminal.summary;
  const away = inset(initial);
  await ui.fly(away);
  await ui.reopen(initial.profile);

  // The host gates one addressed part at a time. This also distinguishes
  // adjacent primary boundaries with nearly identical pitch thresholds.
  const journey = (trips.depth = { levels: [] });
  for (let i = 1; i < steps.length; i++) {
    const { ref, summary, parentPartId } = steps[i];
    console.log(mode, 'depth', i, summary.id);
    await provider.hold(ref.partId);
    await page.evaluate(() => (window.journey.reads = []));
    if (i > 1) {
      await provider.release(steps[i - 1].ref.partId);
    }
    const pose = center(mode, peak, 6 + 0.5 * i);
    await ui.fly(pose, 1);
    await page.waitForFunction(
      (partId) => window.journey.reads.some((r) => r.partId === partId),
      ref.partId,
    );
    await ui.idle(1);
    const current = await ui.getTarget(summary.id);
    assert.equal(current?.partId, parentPartId, 'Missing primary ' + summary.id);
    assert.ok(
      (await provider.getRequests()).some((r) => r.partId === ref.partId && r.status === 'pending'),
    );
    const proof = await ui.roof('depth-' + i, peak, parentPartId, 1);
    assert.deepEqual(proof.hit.address, {
      source: 'peak',
      version: A.location.version,
      partId: parentPartId,
      row: steps[i - 1].children.findIndex((child) => child.ref.partId === ref.partId),
    });
    journey.levels.push({ primary: current, pose, proof });
  }

  // Point at the highest non-peak support run, plus a clear strip across
  // the primary's lower boundary. The near runs are relative to its origin.
  const cell = cells.filter((c) => c.blockCount).sort((a, b) => b.blockHeight - a.blockHeight)[0];
  const [u, v, width, height] = cell.runs;
  const block = {
    u: fragment.u + u + width / 2,
    v: fragment.v + v + height / 2,
    z: cell.blockHeight,
  };
  const gap = { u: fragment.u + fragment.spanU - 2.5, v: fragment.v + fragment.spanV - 0.5, z: 0 };
  const pose = center(mode, A.object, 7);
  await ui.fly(pose, 1);
  journey.neighbor = await ui.roof('neighbor', B.object, path(B).at(-1), 1);
  journey.block = await ui.sample('block', block, terminal.summary.id, carrier, 1);
  journey.gap = await ui.sample('gap', gap, terminal.summary.id, carrier, 1);
  journey.seam = await ui.sample(
    'seam',
    { ...gap, v: gap.v + 1 },
    steps.at(-2).summary.id,
    steps.at(-3).ref.partId,
    1,
  );
  assert.notDeepEqual(journey.block.rgb, journey.gap.rgb);

  const mid = center(mode, A.object, 2);
  await ui.fly(mid);
  const delivered = async () => (await provider.getRequests()).filter((r) => r.partId === last);
  assert.equal(
    (await delivered()).at(-1)?.status,
    'aborted',
    'Reversing zoom did not cancel the part',
  );
  await provider.release(last);
  await provider.fail(last);
  const failed = await ui.fly(pose);
  assert.equal(failed.pyramid.state, 'ready');
  assert.equal(failed.pyramid.detail.failed, 1);
  assert.equal(failed.pyramid.detail.lastError.partId, last);
  journey.fallback = await ui.sample('fallback', block, terminal.summary.id, carrier);
  await ui.controls(true);
  await ui.button('Retry details').click();
  await page.waitForFunction(() => window.journey.engine.getStats().pyramid.detail.failed === 0);
  await ui.idle();
  journey.exact = await ui.roof('exact', A.object, last);
  assert.equal(journey.exact.hit.address.source, 'object');
  journey.attempts = (await delivered()).slice(-3).map((r) => r.status);
  assert.deepEqual(journey.attempts, ['aborted', 'failed', 'sent']);

  if (mode === 'isometric') {
    // At this scale the ground below the highest roof is outside the viewport.
    await ui.fly(center(mode, peak, 80));
    journey.onlyRoof = await ui.roof('only-roof', peak, last);
  }
  await ui.fly(pose);
}

async function depth(setup) {
  const { ui, page, provider, mode, trips, measure } = setup;
  const { A, B } = provider.host.initial.targets;
  await measure('depth', () => descent(setup));
  const journey = trips.depth;
  const mid = center(mode, A.object, 2);
  for (const [name, target, scale] of [
    ['reversal', A, 7],
    ['redirect', B, 80],
  ]) {
    const pose = center(mode, target.object, scale);
    journey[name] = await measure(name, () => ui.interrupt(name, mid, pose, target));
  }

  const { steps } = A;
  const { peak } = steps.at(-1).summary;
  const camera = createViewportCamera({
    mode,
    widthCss: viewport.width,
    heightCss: viewport.height,
  });
  camera.fitBounds(steps[0].summary.bounds, { paddingCss: 8, durationMs: 0 });
  // Return far enough to close the first child. Fitting the map to the
  // surface can leave several levels of large containers expanded.
  const scaleFactor = mode === 'plan' ? 1 : 2 / Math.sqrt(1.25);
  const overview = {
    zoom: Math.min(camera.zoom, (scaleFactor * 4.8) / steps[1].summary.extent),
    centerU: camera.centerU,
    centerV: camera.centerV,
  };
  await measure('return', async () => {
    await ui.fly(center(mode, A.object, 7));
    await page.evaluate((id) => window.journey.engine.interaction.setFocus(id), peak.id);
    journey.return = [];
    for (let i = steps.length - 1; i > 0; i--) {
      // Equal extents close together. Otherwise stay just below the closing
      // threshold for this part and above the threshold for its parent.
      const step = steps[i];
      const extent = step.summary.extent;
      const parent = steps[i - 1].summary.extent;
      if (parent === extent) {
        continue;
      }
      const between = 5.1 / ((extent + parent) / 2);
      const zoom = scaleFactor * Math.max(5.05 / extent, between);
      const at = center(mode, peak, mode === 'plan' ? zoom : zoom / 2);
      await page.evaluate(() => window.journey.engine.interaction.clearSelection());
      await ui.fly(at);
      // The top can be smaller than one physical pixel on the way out.
      // Probe the same carrier as on descent at the exact projected center.
      const state = await ui.aim(viewport.width / 2, viewport.height / 2);
      const proof = await ui.clickAt(viewport.width / 2, viewport.height / 2, state.frameId);
      assert.equal(proof.hit.id, peak.id);
      assert.equal(proof.hit.partId, step.parentPartId, 'Did not return to ' + step.summary.id);
      assert.deepEqual(proof.hit.address, journey.levels[i - 1].proof.hit.address);
      journey.return.push({ pose: at, instances: state.submittedInstances, proof });
    }
    const end = await ui.fly(overview);
    journey.overview = { pose: overview, frame: end.frameId, instances: end.submittedInstances };
    assert.ok(end.submittedInstances > 0);
  });
}

async function budgets({ ui, provider, mode, trips }) {
  const { initial } = provider.host;
  const { A } = initial.targets;
  const { profile, start } = initial;
  const { peak } = A.steps[0].summary;
  trips.budgets = {};
  for (const [axis, limit] of [
    ['maxBytes', start.byteLength],
    ['maxRecords', start.recordCount],
  ]) {
    await ui.fly(inset(initial));
    const cache = { ...profile.cache, [axis]: limit };
    await ui.reopen({ ...profile, cache });
    const result = await ui.go(A, A.location, 'budget');
    assert.deepEqual(result.requests, []);
    const state = await ui.fly(center(mode, peak, 4));
    assert.ok(state.pyramid.detail.budgetBlocked > 0);
    assert.equal(state.pyramid.detail.residentBytes, start.byteLength);
    assert.equal(state.pyramid.detail.residentRecords, start.recordCount);
    trips.budgets[axis] = {
      cache,
      detail: state.pyramid.detail,
      peak: await ui.roof(axis, peak, initial.root.partId),
    };
  }
  await ui.fly(inset(initial));
  const maxInstances = 512;
  await ui.reopen({ ...profile, maxInstances });
  const constrained = await ui.fly(center(mode, peak, 3.5));
  assert.ok(constrained.submittedInstances > 0 && constrained.submittedInstances <= maxInstances);
  assert.ok(constrained.deferredExpansions > 0);
  const owner = await ui.getTarget(peak.id);
  trips.budgets.instances = {
    maxInstances,
    constrained,
    peak: await ui.roof('instances', peak, owner.partId),
  };
}

async function trial(browser, provider, mode, directory, run) {
  await mkdir(directory, { recursive: true });
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: dpr,
    serviceWorkers: 'block',
    reducedMotion: 'no-preference',
  });
  const page = await context.newPage();
  // Capturing the compositor on software GL can outlast the default
  // Playwright timeout. The report retains the full measured intervals.
  page.setDefaultTimeout(180_000);
  const faults = [];
  page.on('pageerror', (error) => faults.push(error.message));
  await provider.resetRequests();
  const metrics = await startMeasurements({ browser, context, page, provider, directory });
  try {
    const ui = await pageDriver(page, provider, mode, directory);
    // Measure the first interactive submission. The initial fit may still
    // be refining many regions when the user directs the camera elsewhere.
    await page.waitForFunction(() => window.journey.opening);
    run.opening = await page.evaluate(() => window.journey.opening);
    assert.equal(run.opening.pyramid.detail.pending, 0);
    assert.equal(run.opening.pyramid.detail.residentBytes, provider.host.initial.start.byteLength);
    assert.equal(run.opening.viewMode, mode);
    assert.equal(run.opening.dpr, dpr);
    run.surface = await page.locator('.graph-host canvas').evaluate((canvas) => {
      const gl = canvas.getContext('webgl2');
      return [
        canvas.clientWidth,
        canvas.clientHeight,
        gl.drawingBufferWidth,
        gl.drawingBufferHeight,
      ];
    });
    assert.deepEqual(run.surface, [
      viewport.width,
      viewport.height,
      viewport.width * dpr,
      viewport.height * dpr,
    ]);
    const measure = (name, action, options) => {
      console.log(mode, name);
      return metrics.phase(name, action, options);
    };
    const setup = { page, ui, measure, provider, mode, trips: run.trips };
    await addresses(setup);
    await eviction(setup);
    if (provider.host.shape === 'deep') {
      await depth(setup);
      await measure('budgets', () => budgets(setup));
    }
    const checks = await page.evaluate((id) => {
      const { engine, faults } = window.journey;
      const stats = engine.getStats();
      const revoked = engine.pyramid;
      engine.setScene(null);
      revoked.retry();
      const cleared =
        engine.getStats().pyramid === null &&
        engine.pyramid === null &&
        !engine.interaction.getTarget(id) &&
        !engine.interaction.selection.length &&
        !engine.interaction.focusedId &&
        !engine.interaction.hoveredId &&
        !document.querySelector('[aria-activedescendant]');
      engine.dispose();
      return { faults, idle: stats.idle, cleared };
    }, provider.host.initial.profile.peakId);
    assert.deepEqual(checks, { faults: [], idle: true, cleared: true });
    assert.deepEqual(faults, []);
    run.metrics = await metrics.stop();
    run.edgeRequests = (await provider.getRequests()).filter((r) => r.operation === 'edges').length;
    assert.equal(run.edgeRequests, 0);
  } catch (error) {
    run.faults = faults;
    run.state = await page.evaluate(() => window.journey?.engine?.getStats()).catch(() => null);
    run.lastCommand = await page.evaluate(() => window.journey?.result).catch(() => null);
    await writeFile(directory + '/requests.json', JSON.stringify(await provider.getRequests()));
    throw error;
  } finally {
    await metrics.close();
    await context.close();
  }
}

async function runCase(name) {
  const [shape, n] = name.split(':');
  const directory = output + '/' + shape + '-' + n;
  console.log('Preparing', name);
  const provider = await serveNavigation(directory, shape, Number(n));
  let browser;
  try {
    report.source.buildSha ??= provider.buildSha;
    assert.equal(provider.buildSha, report.source.buildSha);
    const runs = {};
    report.cases[name] = { host: provider.host, runs };
    browser = await chromium.launch({
      args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-precise-memory-info'],
    });
    report.browser = browser.version();
    for (const mode of ['plan', 'isometric']) {
      const run = (runs[mode] = { trips: {} });
      await trial(browser, provider, mode, directory + '/' + mode, run);
      await save();
    }
  } finally {
    await browser?.close();
    await provider.close();
  }
}

try {
  assert.equal(new Set(cases).size, cases.length);
  assert.ok(cases.every((name) => matrix.includes(name) || /^(deep|wide|flat):10000$/.test(name)));
  for (const name of cases) {
    await runCase(name);
  }
  report.status = matrix.every((name) => cases.includes(name)) ? 'passed' : 'partial';
  console.log('Navigation', report.status);
} catch (error) {
  report.status = 'failed';
  report.reason = String(error);
  throw error;
} finally {
  await save();
}
