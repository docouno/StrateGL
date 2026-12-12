import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import process from 'node:process';
import { hardwareViewport } from '../src/benchmark-report.ts';
import { trackStorage } from './gl-memory.mjs';
import { presentation } from './pyramid-trace.ts';

async function open(page, url, hardware) {
  await page.goto(url);
  await page.bringToFront();
  const client = await page.context().newCDPSession(page);
  if (hardware) {
    await client.send('Emulation.setFocusEmulationEnabled', { enabled: false });
    const { windowId } = await client.send('Browser.getWindowForTarget');
    await client
      .send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'fullscreen' } })
      .catch(() => {});
  }
  await page.waitForFunction(
    ({ width, height, dpr }) =>
      !document.hidden &&
      innerWidth >= width &&
      innerHeight >= height &&
      screen.width >= width &&
      screen.height >= height &&
      devicePixelRatio === dpr,
    hardwareViewport,
    { timeout: process.stdin.isTTY ? 120000 : 5000 },
  );
  return client;
}

// Save only the benchmark's categories and process totals. Never persist
// command lines, unrelated URLs or allocator dumps from a connected browser.
async function record(browser, memory) {
  const events = [];
  const trace = await browser.newBrowserCDPSession();
  const names = new Set([
    'AnimationFrame',
    'AnimationFrame::Presentation',
    'PipelineReporter',
    'FireAnimationFrame',
  ]);
  trace.on('Tracing.dataCollected', ({ value }) => {
    for (const event of value) {
      if (
        names.has(event.name) ||
        /^(initial|replacement):/.test(event.name) ||
        event.args?.dumps?.process_totals
      ) {
        events.push(event);
      }
    }
  });
  const categories = '-*,blink.user_timing,benchmark,devtools.timeline';
  await trace.send('Tracing.start', {
    categories: memory ? categories + ',disabled-by-default-memory-infra' : categories,
  });
  return {
    dump: () => trace.send('Tracing.requestMemoryDump', { levelOfDetail: 'light' }),
    async stop() {
      const done = new Promise((resolve) => trace.once('Tracing.tracingComplete', resolve));
      await trace.send('Tracing.end');
      const { dataLossOccurred } = await done;
      await trace.detach();
      assert.ok(!dataLossOccurred, 'Incomplete trace');
      return events.sort((a, b) => a.ts - b.ts);
    },
  };
}

function sampleMemory(client) {
  const samples = [];
  async function sample() {
    const clientBytes = await client.send('Runtime.getHeapUsage');
    const providerBytes = process.memoryUsage();
    samples.push({ atMs: performance.now(), clientBytes, providerBytes });
  }
  const timer = setInterval(() => sample().catch(() => {}), 10);
  return {
    sample,
    stop() {
      clearInterval(timer);
      const peak = (key) =>
        Object.fromEntries(
          Object.keys(samples[0]?.[key] ?? {}).map((name) => [
            name,
            Math.max(...samples.map((s) => s[key][name])),
          ]),
        );
      return {
        samples,
        clientSampledPeakBytes: peak('clientBytes'),
        providerSampledPeakBytes: peak('providerBytes'),
        providerHighWaterRssKiB: process.resourceUsage().maxRSS,
      };
    },
  };
}

async function screenshot(page, path, point) {
  const png = await page.screenshot({ path, clip: { x: 0, y: 0, width: 1280, height: 720 } });
  // Inspect the compositor capture, without touching the map's WebGL buffer.
  const rgb = await page.evaluate(
    async ({ capture, point }) => {
      const data = Uint8Array.fromBase64(capture);
      const decoder = new ImageDecoder({ type: 'image/png', data });
      const { image } = await decoder.decode();
      const rect = {
        x: Math.floor(point.x * devicePixelRatio),
        y: Math.floor(point.y * devicePixelRatio),
        width: 1,
        height: 1,
      };
      const rgba = new Uint8Array(4);
      await image.copyTo(rgba, { format: 'RGBA', rect });
      image.close();
      decoder.close();
      return [...rgba.subarray(0, 3)];
    },
    { capture: png.toString('base64'), point },
  );
  // A Prisms peak is neutral at the indicator, turquoise on a plan face,
  // or near-white on a coarse roof. The summary blocks have a blue tint.
  const [red, green, blue] = rgb;
  const neutral = Math.min(...rgb) >= 110 && Math.max(...rgb) - Math.min(...rgb) < 20;
  const accent = green > 140 && green > red + 40 && green >= blue;
  assert.ok(neutral || accent, 'No visible peak at ' + JSON.stringify({ point, rgb }));
  return rgb;
}

async function examine(page, client, proof, data, path, maxInstances) {
  const { click, root, overview } = data;
  assert.equal(proof.reads, 1);
  assert.deepEqual(proof.viewport, [1280, 720, 2, 2560, 1440]);
  const { frameId, stats } = proof;
  assert.equal(stats.frameId, frameId);
  assert.ok(
    stats.detail !== 'empty' &&
      !stats.detailTransition &&
      stats.requiredInstances === null &&
      stats.submittedInstances > 0 &&
      stats.submittedInstances <= maxInstances,
  );
  const check = await page.evaluate(
    ({ overview, click }) => window.trial.check({ overview, click }),
    { overview, click },
  );
  assert.ok(check.root && !check.interrupted);
  for (const { x, y } of check.corners) {
    assert.ok(x >= -1e-8 && y >= -1e-8 && x <= 1280 + 1e-8 && y <= 720 + 1e-8, 'Clipped root');
  }
  if (check.pitch >= 6) {
    assert.ok(check.children, 'Missing child target');
  }
  assert.ok(check.target?.id === click.id && check.target.storage === 'pyramid');
  const count = check.pitch >= 6 ? overview.children.length : 1;
  assert.equal(stats.visibleInstances, count, 'Incomplete overview');
  // Aim and sample at the same physical pixel center, derived from the
  // original placement. No hit-area expansion or search for a nearby ID.
  const center = (value) => (Math.floor(value * stats.dpr) + 0.5) / stats.dpr;
  const x = center(check.screenPoint.x);
  const y = center(check.screenPoint.y);
  assert.ok(x >= 0 && y >= 0 && x < 1280 && y < 720);
  const rgb = path ? await screenshot(page, path, { x, y }) : undefined;
  // Do not move the mouse first. A hover or resize could replace the frame
  // being tested. Native pointerdown and the confirmed click must agree.
  await Promise.all(
    ['mousePressed', 'mouseReleased'].map((type) =>
      client.send('Input.dispatchMouseEvent', {
        type,
        x,
        y,
        button: 'left',
        buttons: type === 'mousePressed' ? 1 : 0,
        clickCount: 1,
      }),
    ),
  );
  const result = await page.evaluate(() => window.trial.click());
  assert.equal(result?.pressed, frameId, 'The map changed before the click');
  assert.equal(result.released, frameId, 'The map changed during the click');
  assert.deepEqual(result.pressedAt, { x, y });
  assert.equal(result.hit?.id, click.id);
  assert.equal(result.hit?.storage, 'pyramid');
  if (stats.viewMode === 'isometric') {
    assert.equal(result.hit.face, 'top');
    assert.ok(Math.abs(result.hit.worldPoint.z - click.z) < 1e-5);
  } else {
    assert.equal(result.hit.worldPoint.z, 0);
  }
  assert.equal(result.hit?.partId, root.partId);
  assert.deepEqual(result.hit?.version, root.version);
  await page.waitForFunction(() => window.trial.stats().idle);
  return { ...proof, corners: check.corners, pitch: check.pitch, point: { x, y, rgb }, ...result };
}

export async function trial(browser, provider, host, hardware, mode, memory, path) {
  const { limits, maxInstances } = host;
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: hardware ? null : { width: 1280, height: 720 },
    ...(hardware ? {} : { deviceScaleFactor: 2 }),
  });
  const result = { mode, memory, phases: {} };
  const faults = [];
  provider.requests.length = 0;
  let trace, sampler;
  try {
    const page = await context.newPage();
    page.on('pageerror', (error) => faults.push(error.message));
    if (memory) {
      await page.addInitScript(trackStorage);
    }
    const client = await open(page, provider.url, hardware);
    result.platform = await page.evaluate(async () => {
      const info = await navigator.userAgentData?.getHighEntropyValues([
        'platform',
        'platformVersion',
      ]);
      return info ? info.platform + ' ' + info.platformVersion : navigator.platform;
    });
    trace = await record(browser, memory);
    if (memory) {
      sampler = sampleMemory(client);
    }
    await sampler?.sample();
    for (const phase of ['initial', 'replacement']) {
      const proof = await page.evaluate(
        async ({ phase, options }) => {
          performance.mark(phase + ':start');
          if (phase === 'initial') {
            return (await import('./client.mjs')).start(options);
          }
          return window.trial.replace();
        },
        { phase, options: { mode, limits, maxInstances } },
      );
      if (memory) {
        await sampler.sample();
        proof.gl = await page.evaluate(() => window.glStorage());
        assert.ok((await trace.dump()).success);
      }
      result.phases[phase] = await examine(
        page,
        client,
        proof,
        host[phase],
        memory ? null : path + '-' + phase + '.png',
        maxInstances,
      );
    }
    result.revocation = await page.evaluate(
      (id) => window.trial.revoke(id),
      host.replacement.click.id,
    );
    assert.ok(result.revocation.cleared && !result.revocation.interrupted);
    assert.deepEqual(result.revocation.requests, [host.initial.root, host.replacement.root]);
    await sampler?.sample();
    result.storage = sampler?.stop();
    sampler = null;
    const events = await trace.stop();
    trace = null;
    await writeFile(path + '.json.gz', gzipSync(JSON.stringify({ traceEvents: events })));
    result.requests = [...provider.requests];
    const expected = [];
    for (const [phase, proof] of Object.entries(result.phases)) {
      const { root, start } = host[phase];
      expected.push(
        { path: '/' + phase + '/ref', bytes: start.byteLength - root.byteLength },
        { path: '/' + phase + '/' + root.partId, bytes: root.byteLength },
      );
      const marks = Object.fromEntries(
        events
          .filter((e) => e.name.startsWith(phase + ':'))
          .map((e) => [e.name.slice(phase.length + 1), e.ts]),
      );
      proof.marksUs = marks;
      proof.transferMs = (marks.received - marks.request) / 1000;
      proof.presentation = presentation(events, phase, proof.frameId);
    }
    assert.deepEqual(result.requests, expected);
    if (memory) {
      const renderer = events.find((e) => e.name === 'initial:start')?.pid;
      const peaks = events
        .filter((e) => e.pid === renderer && e.args?.dumps?.process_totals)
        .map((e) => parseInt(e.args.dumps.process_totals.peak_resident_set_size, 16));
      result.storage.rendererPeakRssBytes = Math.max(...peaks);
      assert.ok(result.storage.rendererPeakRssBytes > 0);
      assert.equal(result.revocation.disposed.bytes, 0);
    }
    assert.deepEqual(faults, []);
    return result;
  } finally {
    sampler?.stop();
    await trace?.stop().catch(() => {});
    await context.close();
  }
}
