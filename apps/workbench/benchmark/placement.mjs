import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { argv, env } from 'node:process';
import { chromium } from '@playwright/test';
import { buildDigest } from './driver.ts';

const smoke = env.PLACEMENT_SMOKE === '1';
const warm = smoke ? 1 : 5;
const samples = smoke ? 1 : 30;
const production = new Map();
const esmBytes = {};
const harness = new Map();
const report = {
  source: {
    commit: env.BENCHMARK_SHA,
    tree: env.BENCHMARK_TREE,
    dirty: env.BENCHMARK_DIRTY !== '0',
  },
  startedAt: new Date().toISOString(),
  image: env.PLAYWRIGHT_IMAGE,
  smoke,
  warm,
  samples,
  trials: [],
};

async function serve(route) {
  const { pathname } = new URL(route.request().url());
  if (pathname === '/') {
    return route.fulfill({
      contentType: 'text/html',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: `<!doctype html><meta charset="utf-8">
        <script type="importmap">{"imports":{"strategl":"/index.mjs","strategl/layout":"/layout.mjs"}}</script>
        <style>body{margin:0}main{width:352px;height:224px}</style>
        <main></main>`,
    });
  }
  if (!/^\/[\w-]+\.mjs$/.test(pathname)) {
    return route.fulfill({ status: 404 });
  }
  const benchmark = /^\/placement-(page|scene|gl)\.mjs$/.test(pathname);
  const base = benchmark ? '.' : '../../../packages/strategl/dist';
  const body = await readFile(new URL(base + pathname, import.meta.url));
  const files = benchmark ? harness : production;
  if (!benchmark) {
    esmBytes[pathname] = body.byteLength;
  }
  const digest = createHash('sha256').update(body).digest('hex');
  assert.equal(files.get(pathname) ?? digest, digest, 'Build changed during replay');
  files.set(pathname, digest);
  await route.fulfill({ contentType: 'text/javascript', body });
}

// Use native down/up at the submitted point. Moving there first can trigger
// a hover frame and mask an incorrect first hit.
async function click(client, { x, y }) {
  for (const type of ['mousePressed', 'mouseReleased']) {
    await client.send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: 'left',
      buttons: type === 'mousePressed' ? 1 : 0,
      clickCount: 1,
    });
  }
}

async function edit(page, run) {
  const client = await page.context().newCDPSession(page);
  for (const lane of ['within', 'across']) {
    const { from, to } = await run.evaluate((api, lane) => api.configure(lane), lane);
    for (let pair = -1; pair < warm + samples; pair++) {
      const cancel = pair === -1;
      const last = pair === warm + samples - 1;
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await run.evaluate((api) => api.arm());
      await page.mouse.move(to.x, to.y);
      await run.evaluate((api, cancel) => api.preview(cancel), cancel);
      await page.mouse.up();
      if (cancel) {
        await run.evaluate((api) => api.cancelled());
        continue;
      }
      await run.evaluate((api, last) => api.moved(last), last);
      if (last) {
        await click(client, to);
      }
      await run.evaluate((api, last) => api.restored(last), last);
      if (last) {
        await click(client, from);
      }
    }
    await run.evaluate((api) => api.commands());
  }
  await client.detach();
}

async function hover(page, run, count) {
  const cases = [
    { id: '0', k: 0 },
    { id: 'edge', k: 0 },
  ];
  if (count === 100000 || smoke) {
    for (const k of smoke ? [1, 100] : [1, 100, 10000, 99000]) {
      cases.push({ id: '0', k });
    }
  }
  await page.mouse.move(358, 230);
  for (const test of cases) {
    const p = await run.evaluate((api, test) => api.aim(test), test);
    for (const pass of ['cold', 'warm']) {
      await page.mouse.move(p.x, p.y);
      await run.evaluate((api, args) => api.held(args), { ...test, pass });
      await page.mouse.move(358, 230);
      await run.evaluate((api) => api.leave());
    }
  }
}

async function trial(browser, profile, diagnostic, control) {
  const page = await browser.newPage({
    viewport: { width: 360, height: 232 },
    deviceScaleFactor: 1,
  });
  const faults = [];
  page.on('pageerror', (error) => faults.push(error.message));
  try {
    await page.route('https://placement.test/**', serve);
    await page.goto('https://placement.test/');
    // Park the default headless cursor in the outer margin so a delayed browser
    // pointermove at (0, 0) cannot race with mount() and perturb hover parity.
    await page.mouse.move(358, 230);
    const run = await page.evaluateHandle(
      async (config) => (await import('./placement-page.mjs')).open(config),
      { ...profile, warm, samples, diagnostic, control },
    );
    if (control) {
      await run.evaluate((api) => api.navigate());
    } else {
      await edit(page, run);
      if (
        diagnostic &&
        profile.mode === 'plan' &&
        !profile.adaptive &&
        profile.shape === 'field' &&
        !profile.pins &&
        !profile.automatic &&
        profile.operation === 'move'
      ) {
        await hover(page, run, profile.count);
      }
    }
    return await run.evaluate((api) => api.close());
  } finally {
    await page.close();
    assert.deepEqual(faults, []);
  }
}

function distribution(values) {
  assert.equal(values.length, samples);
  assert(values.every((n) => Number.isFinite(n) && n >= 0));
  const sorted = values.slice().sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    max: sorted.at(-1),
  };
}

function checkLocal(row, lane) {
  const { gl, name, chunkUploads } = row;
  assert.equal(gl.retiredGround + gl.groundBytes, 0, 'Replaced unrelated ground');
  const origins = ['-15.5,-8.5', '0.5,-8.5'];
  if (lane) {
    assert.deepEqual(gl.visible, origins, 'Unexpected visible chunk origins');
  }
  if (name === 'preview' || name === 'pan' || name === 'switch') {
    assert.equal(chunkUploads + gl.volumeBytes, 0, 'Rewrote geometry during ' + name);
    if (name === 'preview') {
      assert(gl.overlayBytes > 0);
    }
  } else {
    assert(chunkUploads > 0 && gl.volumeBytes > 0, 'Missing geometry update');
    const changed = lane === 'across' ? origins : [origins[0]];
    assert.deepEqual(gl.changed, changed, 'Unexpected changed visible chunk origins');
  }
}

function compare(timed, replay) {
  assert.deepEqual(timed.first.targets, replay.first.targets);
  for (const field of ['id', 'name', 'savedBytes', 'chunkUploads']) {
    assert.equal(timed[field], replay[field], field);
  }
  for (const field of [
    'revision',
    'viewMode',
    'route',
    'visibleInstances',
    'submittedInstances',
    'detail',
    'hover',
  ]) {
    assert.equal(timed.first[field], replay.first[field], field);
  }
}

function summarize(a, b, lane) {
  assert.equal(a.length, warm + samples);
  assert.equal(b.length, a.length);
  const results = {};
  for (const key of Object.keys(a[0])) {
    for (const [i, pair] of a.entries()) {
      const timed = pair[key];
      const replay = b[i][key];
      compare(timed, replay);
      checkLocal(replay, lane);
    }
    const metric = (read) =>
      distribution(a.slice(warm).map((pair, i) => read(pair[key], b[warm + i][key])));
    results[key] = {
      ms: Object.fromEntries(
        Object.keys(a[0][key].ms).map((name) => [name, metric((row) => row.ms[name])]),
      ),
      chunkUploads: metric((_, row) => row.chunkUploads),
      ...Object.fromEntries(
        ['uploadBytes', 'volumePages', 'volumeBytes', 'overlayBytes', 'allocBytes'].map((name) => [
          name,
          metric((_, row) => row.gl[name]),
        ]),
      ),
    };
  }
  return results;
}

const visible = new Map();
const series = new Map();
const work = new Map();
function verify({ profile, latency, replay, disabled }) {
  const key = [profile.operation, profile.mode, profile.adaptive, profile.shape].join('/');
  assert.deepEqual(replay.metadata, latency.metadata);
  assert.deepEqual(replay.normalized, latency.normalized);
  assert.deepEqual(replay.participants, latency.participants);
  assert.deepEqual(
    series.get(key) ?? latency.normalized,
    latency.normalized,
    'Different local workload: ' + key,
  );
  series.set(key, latency.normalized);
  assert.deepEqual(replay.environment, latency.environment);
  compare(latency.mount, replay.mount);
  assert.equal(latency.views.length, 4);
  assert.equal(replay.views.length, latency.views.length);
  latency.views.forEach((op, i) => {
    compare(op, replay.views[i]);
    checkLocal(replay.views[i]);
  });
  assert.equal(replay.clicks.length, 4);
  const hit = ({ id, chunk, row }) => [id, chunk, row];
  assert.deepEqual(replay.clicks.map(hit), latency.clicks.map(hit));
  const count = latency.mount.first.visibleInstances;
  assert.equal(visible.get(profile.mode) ?? count, count, 'Different visible population');
  visible.set(profile.mode, count);
  // A full installation is an actual negative control for the transfer guard.
  assert.throws(() => checkLocal(replay.mount, 'across'), /Replaced unrelated ground/);
  const summary = {};
  if (disabled) {
    compare(disabled.latency.mount, disabled.replay.mount);
    assert.equal(disabled.latency.mount.first.visibleInstances, count);
    summary.pan = summarize(disabled.latency.pan, disabled.replay.pan);
  }
  for (const [lane, rows] of Object.entries(latency.lanes)) {
    const diag = replay.lanes[lane];
    compare(rows.held, diag.held);
    compare(rows.cancel, diag.cancel);
    summary[lane] = {
      commands: summarize(rows.commands, diag.commands, lane),
      drags: summarize(rows.drags, diag.drags, lane),
    };
  }
  // A larger unrelated population may change mount and save costs. It must
  // not require additional pages or bytes in the measured operations.
  const signature = Object.fromEntries(
    ['within', 'across'].map((lane) => {
      const { drags, commands } = summary[lane];
      return [
        lane,
        [drags, commands].map((rows) =>
          Object.values(rows).map((row) => [
            row.chunkUploads.max,
            row.volumePages.max,
            row.volumeBytes.max,
            row.uploadBytes.max,
          ]),
        ),
      ];
    }),
  );
  assert.deepEqual(work.get(key) ?? signature, signature, 'Different page costs: ' + key);
  work.set(key, signature);
  return summary;
}

function* operations(count, shape, mode, adaptive) {
  const sweep =
    shape === 'field' && !adaptive && mode === 'plan' && count === (smoke ? 100 : 10000);
  // Smoke covers every path. At scale, compare direct plan with adaptive
  // isometric swaps and keep every free-slot configuration.
  if (smoke || mode === (adaptive ? 'isometric' : 'plan')) {
    const mixed = smoke ? [0, 50] : [0, 100, 5000];
    for (const size of sweep ? mixed : [0]) {
      yield { operation: 'swap', pins: size, automatic: size };
    }
  }
  const manual = smoke ? [0, 100] : [0, 1, 100, 10000];
  for (const pins of sweep ? manual : [0]) {
    yield { operation: 'move', pins, automatic: 0 };
  }
}

function* profiles() {
  for (const count of smoke ? [100] : [100, 10000, 100000]) {
    for (const adaptive of [false, true]) {
      for (const mode of ['plan', 'isometric']) {
        for (const shape of smoke ? [adaptive ? 'branch' : 'field'] : ['field', 'branch']) {
          for (const edit of operations(count, shape, mode, adaptive)) {
            yield {
              count,
              adaptive,
              mode,
              shape,
              ...edit,
              seed: 41,
              budget: adaptive ? 48000 : null,
              pack: 'Prisms',
              labels: false,
              edge: 'link',
            };
          }
        }
      }
    }
  }
}

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader'] });
report.browser = browser.version();
try {
  for (const profile of profiles()) {
    const entry = { profile };
    report.trials.push(entry);
    console.log(
      'Placement',
      profile.shape,
      profile.count,
      profile.mode,
      profile.adaptive ? 'adaptive' : 'direct',
      profile.operation,
      profile.pins,
      'pins',
      profile.automatic,
      'automatic',
    );
    if (
      profile.operation === 'move' &&
      !profile.pins &&
      ((profile.count === 100 && profile.shape === (profile.adaptive ? 'branch' : 'field')) ||
        (profile.shape === 'field' && profile.mode === 'plan' && !profile.adaptive))
    ) {
      entry.disabled = {
        latency: await trial(browser, profile, false, true),
        replay: await trial(browser, profile, true, true),
      };
    }
    entry.latency = await trial(browser, profile, false, false);
    entry.replay = await trial(browser, profile, true, false);
    entry.summary = verify(entry);
    const { preview, [profile.operation]: edit, undo } = entry.summary.across.drags;
    console.log(
      'Across chunk p95 ms (preview, ' + profile.operation + ', undo)',
      [preview, edit, undo].map((s) => s.ms.toFrame.p95),
      'max upload bytes',
      edit.uploadBytes.max,
    );
  }
} catch (error) {
  report.failure = error.message;
  throw error;
} finally {
  await browser.close();
  report.source.buildSha = buildDigest(production);
  report.source.esmBytes = esmBytes;
  report.source.browserHarnessSha = buildDigest(harness);
  await writeFile(argv[2], JSON.stringify(report) + '\n');
}
