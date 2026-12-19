import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import { reference } from './oracle.mjs';

const root = await import('/probe/bundle/index.mjs');
const { layoutGraph } = await import('/probe/bundle/layout.mjs');
await import('/probe/bundle/worker.mjs');
const world = root.compileWorldPack(root.Prisms);
const fixtures = JSON.parse(await readFile('/inputs/manifest.json', 'utf8'));
const filter = new RegExp(process.env.OPENING_CASES ?? '');
const scripts = new Map();
for (const name of await readdir('/probe/bundle')) {
  scripts.set(name, await readFile('/probe/bundle/' + name));
}
for (const name of ['browser.mjs', 'probe.mjs']) {
  scripts.set(name, await readFile(new URL(name, import.meta.url)));
}
scripts.set(
  'custom.mjs',
  'import { installLayoutWorker } from "./worker.mjs"; installLayoutWorker();',
);
const cases = [];
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader'] });
const viewport = { width: 1280, height: 720 };

async function run(input, version, mode, path, expected, edgeCount) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: path === 'custom' ? 2 : 1 });
  const errors = [];
  const workers = [];
  page.on('pageerror', (error) => {
    errors.push(error.message);
    console.error(error);
  });
  page.on('worker', (worker) => workers.push(new URL(worker.url()).pathname));
  await page.route('https://opening.test/**', (route) => {
    const file = new URL(route.request().url()).pathname.slice(1);
    if (!file) {
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><style>body,html{width:100%;height:100%;margin:0}</style>',
      });
    }
    if (file === 'input.json') {
      return route.fulfill({ contentType: 'application/json', body: input });
    }
    if (!scripts.has(file)) {
      return route.abort();
    }
    return route.fulfill({ contentType: 'text/javascript', body: scripts.get(file) });
  });
  async function wait(stage) {
    await page.waitForFunction(
      (wanted) => {
        const current = globalThis.states.at(-1)?.stage;
        if (current === 'failed') {
          throw new Error(globalThis.states.at(-1).reason);
        }
        return (
          current === wanted && globalThis.opening.log.held && globalThis.engine.getStats().idle
        );
      },
      stage,
      { timeout: 55_000 },
    );
    return page.evaluate(() => globalThis.check());
  }
  try {
    await page.goto('https://opening.test/');
    await page.evaluate(
      async (args) => (await import('/browser.mjs')).open(...args),
      [path, version, mode],
    );
    const initial = await wait('overview');
    assert.equal(initial.states.at(-1).execution, path === 'main' ? 'main' : 'worker');
    assert.deepEqual(
      workers,
      path === 'main' ? [] : [path === 'worker' ? '/layout-worker.mjs' : '/custom.mjs'],
    );
    assert.equal(initial.stats.dpr, path === 'custom' ? 2 : 1);
    assert.equal(initial.stats.detail, 'summary');
    assert.equal(initial.stats.viewMode, mode);
    assert.equal(initial.stats.requiredInstances, null);
    const { winner, id } = expected.root;
    assert.equal(initial.peak.id, winner.id);
    assert.equal(initial.peak.address, null);
    assert.equal(initial.root.id, id);
    assert.equal(initial.hidden, null);
    assert.equal(initial.log.held, true);
    assert.equal(initial.log.resumed, undefined);
    const { members, slots, worker, trees } = initial.log.plan;
    assert.ok(members > 1 && members === slots);
    assert.equal(worker, path !== 'main');
    assert.equal(trees, 1);
    const early = await page.evaluate(() => globalThis.inspect());
    assert.deepEqual(early, { root: expected.root, primaries: expected.primaries });
    const coverage = await page.evaluate(
      async (mode) => (await import('/browser.mjs')).coverage(mode),
      mode,
    );
    assert.equal(coverage.supports, expected.root.supports);

    // A far block can span gaps. Probe the centre of an actual nonpeak footprint.
    const { hiddenProbe, ...geometry } = expected;
    const target = () =>
      page.evaluate((id) => globalThis.engine.interaction.getTarget(id), hiddenProbe.id);
    assert.equal(await target(), null);
    assert.equal(
      await page.evaluate((id) => globalThis.engine.flyToEntity(id), hiddenProbe.id),
      false,
    );
    const point = await page.evaluate(({ u, v }) => globalThis.point(u, v), hiddenProbe);
    await page.mouse.click(point.x, point.y);
    const region = await wait('overview');
    assert.deepEqual(region.selection, [id]);
    assert.equal(region.hover, id);
    assert.equal(await target(), null);
    await page.getByRole('application').focus();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    const key = await wait('overview');
    assert.equal(key.focus, winner.id);
    assert.ok(key.active.includes(winner.id));
    assert.deepEqual(key.selection, [winner.id]);
    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    assert.equal((await wait('overview')).focus, id);
    await page.evaluate(
      ({ winner, mode }) => {
        const lift = mode === 'plan' ? 0 : winner.height * Math.sqrt(1.5);
        const { engine } = globalThis;
        engine.flyTo(
          {
            centerU: winner.u + winner.spanU / 2 - lift,
            centerV: winner.v + winner.spanV / 2 - lift,
            zoom: mode === 'plan' ? 10 : 20,
          },
          0,
        );
        engine.zoomAt(640, 360, 3);
        engine.panBy(12, 8);
      },
      { winner, mode },
    );
    await wait('overview');
    await page.mouse.click(652, 368);
    await page.keyboard.press('End');
    const moved = await wait('overview');
    assert.equal(moved.peak.id, winner.id);
    assert.equal(moved.focus, winner.id);
    assert.equal(moved.hover, winner.id);
    assert.deepEqual(moved.selection, [winner.id]);
    assert.deepEqual(moved.events, [
      ['pointer', id],
      ['keyboard', winner.id],
      ['keyboard', id],
      ['pointer', winner.id],
    ]);
    assert.equal(moved.log.resumed, undefined);
    const pixel = await topPixel(page);
    const zoomProbe = path === 'custom' && version.source === 'balanced-10000';
    await page.evaluate((track) => {
      if (track) {
        globalThis.opening.chunkIds = [];
      }
      globalThis.opening.release();
    }, zoomProbe);
    const final = await wait('ready');
    assert.deepEqual(final.pose, moved.pose);
    assert.equal(final.focus, winner.id);
    assert.deepEqual(final.peak.bounds, moved.peak.bounds);
    assert.deepEqual(final.selection, [winner.id]);
    assert.ok(final.peak.address);
    assert.deepEqual(final.events, moved.events);
    assert.equal(final.log.resumed, true);
    assert.equal(final.trees, worker ? 0 : 3);
    if (worker) {
      assert.equal(final.log.complete.trees, 3);
      for (const stage of ['input', 'overview', 'complete']) {
        const { transferred, detached, transfers, copied } = final.log[stage];
        assert.ok(transferred > 0 && detached === transfers, stage);
        if (stage !== 'input') {
          assert.equal(copied, 0);
        }
      }
    } else {
      // The local path retains two ranks and a weight per edge (16 bytes/edge).
      assert.equal(final.log.input.buffers, 3);
      assert.equal(final.log.input.allocated, 16 * edgeCount);
      for (const stage of ['input', 'overview', 'complete']) {
        assert.equal(final.log[stage].transferred, 0, stage);
      }
    }
    for (const state of final.states) {
      assert.ok(state.same);
      assert.deepEqual(state.key, version);
    }
    // Drop the previous cut as well as the highlights. A zoomed-in part
    // can otherwise remain expanded inside the selector's hysteresis band.
    await page.mouse.move(-1, -1);
    await page.evaluate(() => {
      const { engine, opening } = globalThis;
      engine.interaction.clearSelection();
      engine.interaction.setFocus(null);
      engine.interaction.setHover(null);
      const { maxU, maxV } = opening.deliveries.overview.root.bounds;
      engine.flyTo({ centerU: maxU + 1024, centerV: maxV + 1024, zoom: 10 }, 0);
    });
    const outside = await wait('ready');
    assert.equal(outside.stats.submittedInstances, 0);
    assert.equal(outside.stats.visibleInstances, 0);
    await page.evaluate(() =>
      globalThis.engine.fitBounds(globalThis.opening.deliveries.overview.root.bounds, {
        paddingCss: 8,
        durationMs: 0,
      }),
    );
    const returned = await wait('ready');
    assert.deepEqual(returned.pose, initial.pose);
    assert.deepEqual(returned.selection, []);
    assert.equal(returned.hover, null);
    assert.equal(returned.focus, null);
    assert.equal(returned.stats.requiredInstances, null);
    assert.equal(returned.stats.detailTransition, null);
    assert.ok(returned.stats.submittedInstances > 0);
    assert.deepEqual(await page.evaluate(() => globalThis.inspect()), geometry);
    // The complete graph keeps its pages resident until disposal. A new
    // detail cut may upload pages even on the way back. Count each ID once.
    let residency;
    if (zoomProbe) {
      residency = await page.evaluate(async () => {
        const { engine, opening } = globalThis;
        const tick = () => new Promise((resolve) => globalThis.requestAnimationFrame(resolve));
        engine.setReducedMotion(false);
        engine.flyTo({ centerU: 120, centerV: 136, zoom: 2 }, 0);
        await tick();
        const initial = opening.chunkIds.length;
        const frames = [];
        for (let i = 0; i < 120; i++) {
          engine.zoomAt(640, 360, i < 60 ? 1.04 : 1 / 1.04);
          await tick();
          const stats = engine.getStats();
          frames.push({ id: stats.frameId, uploads: stats.chunkUploads });
        }
        return { initial, frames, ids: opening.chunkIds };
      });
      assert.equal(new Set(residency.frames.map((f) => f.id)).size, 120);
      assert(residency.initial > 0 && residency.ids.length > residency.initial);
      assert.equal(
        residency.ids.length - residency.initial,
        residency.frames.reduce((n, f) => n + f.uploads, 0),
      );
      assert.equal(
        new Set(residency.ids).size,
        residency.ids.length,
        'Resident page uploaded twice',
      );
    }
    assert.deepEqual(errors, []);
    return {
      residency,
      version,
      mode,
      path,
      dpr: initial.stats.dpr,
      viewport,
      pose: initial.pose,
      expected,
      coverage,
      pixel,
      overviewRows: initial.stats.submittedInstances,
      focusedRows: final.stats.submittedInstances,
      readyRows: returned.stats.submittedInstances,
      readyVisible: returned.stats.visibleInstances,
      readyDetail: returned.stats.detail,
      execution: final.states.at(-1).execution,
      clientIndexBuilds: final.trees,
      ...final.log,
    };
  } finally {
    await page
      .evaluate(() => {
        globalThis.opening?.release();
        globalThis.engine?.dispose();
      })
      .catch(() => {});
    await page.close();
  }
}

// Decode a small compositor screenshot independently of CPU picking.
async function topPixel(page) {
  const png = await page.screenshot({ clip: { x: 650, y: 366, width: 4, height: 4 } });
  const rgb = await page.evaluate(async (encoded) => {
    const file = new Blob([Uint8Array.fromBase64(encoded)], { type: 'image/png' });
    const bitmap = await globalThis.createImageBitmap(file);
    const ctx = new globalThis.OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    const pixel = ctx.getImageData(bitmap.width / 2, bitmap.height / 2, 1, 1).data;
    bitmap.close();
    return Array.from(pixel).slice(0, 3);
  }, png.toString('base64'));
  assert.ok(Math.max(...rgb) > 60, 'Expected a visible peak above the dark field');
  return rgb;
}

try {
  for (const fixture of fixtures) {
    const name = fixture.file.replace(/\.json$/, '');
    let input;
    let expected;
    for (const mode of ['plan', 'isometric']) {
      for (const path of ['worker', 'custom', 'main']) {
        const key = [name, mode, path].join('/');
        if (!filter.test(key)) {
          continue;
        }
        console.log('Opening', key);
        if (!expected) {
          input = await readFile('/inputs/' + fixture.file);
          assert.equal(createHash('sha256').update(input).digest('hex'), fixture.sha256);
          expected = reference(layoutGraph(JSON.parse(input)), world);
        }
        if (expected.hiddenProbe === null) {
          assert.ok(expected.root.count < 2);
          console.log('Skipping', key, 'because the root has no hidden member');
          continue;
        }
        const version = {
          source: name,
          view: 'root',
          data: fixture.sha256,
          access: 'all',
          layout: 'prisms',
        };
        const report = await run(input, version, mode, path, expected, fixture.edges);
        cases.push(report);
        await writeFile('/probe/report.json', JSON.stringify(cases, null, 2));
        console.log(
          'Passed',
          key,
          report.overviewRows,
          'rows,',
          report.plan.members,
          'pending IDs',
        );
      }
    }
  }
  assert.ok(cases.length, 'No matching opening cases with a hidden member');
} finally {
  await browser.close();
}
