import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { finishTrace, measurementContext, preparePage } from './m1-browser.mjs';
import { trackStorage } from './gl-memory.mjs';
import { memoryWindow, presentation } from './pyramid-trace.ts';
import { blockSamples, checkCapture, clientRecords } from './pyramid-proof.ts';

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
  const collect = ({ value }) => {
    for (const event of value) {
      if (
        names.has(event.name) ||
        /^(initial|replacement|memory):/.test(event.name) ||
        event.args?.dumps?.process_totals
      ) {
        events.push(event);
      }
    }
  };
  trace.on('Tracing.dataCollected', collect);
  const categories = '-*,blink.user_timing,benchmark,devtools.timeline';
  await trace.send('Tracing.start', {
    categories: memory ? categories + ',disabled-by-default-memory-infra' : categories,
  });
  return {
    dump: () => trace.send('Tracing.requestMemoryDump', { levelOfDetail: 'light' }),
    async stop() {
      try {
        const { dataLossOccurred } = await finishTrace(trace);
        assert.ok(!dataLossOccurred, 'Incomplete trace');
        return events.sort((a, b) => a.ts - b.ts);
      } finally {
        trace.off('Tracing.dataCollected', collect);
        await trace.detach().catch(() => {});
      }
    },
  };
}

// Chromium can decline an individual dump. Keep the same trace and page,
// repeat only the snapshot request and retain the original high-water mark.
export async function dumpMapMemory(trace, page, phase) {
  const first = await trace.dump();
  if (first.success === true) {
    return 1;
  }
  assert.equal(first.success, false, 'Missing memory dump status for ' + phase);
  await delay(50);
  await page.evaluate((name) => {
    performance.mark('memory:' + name + ':retry');
  }, phase);
  assert.equal((await trace.dump()).success, true, 'Memory dump declined twice for ' + phase);
  return 2;
}

// Keep the interval and the phase boundaries on the same Node clock. A slow
// renderer can delay a reply. Never queue more probes behind that reply or
// attribute it to a later phase.
async function measureMemory(page, client, trace, provider, phase, action) {
  const samples = [];
  let providerHighWaterRssKiB = 0;
  const startMs = performance.now();
  await page.evaluate((name) => {
    window.glStorage(true);
    performance.mark('memory:' + name + ':start');
  }, phase);
  async function sample() {
    const requestedMs = performance.now();
    const [clientBytes, providerSample] = await Promise.all([
      client.send('Runtime.getHeapUsage'),
      provider.sampleMemory(),
    ]);
    providerHighWaterRssKiB = Math.max(providerHighWaterRssKiB, providerSample.highWaterRssKiB);
    samples.push({
      requestedMs,
      atMs: performance.now(),
      clientBytes,
      providerBytes: providerSample.memoryUsage,
    });
  }
  await sample();
  let pending;
  let error;
  const timer = setInterval(() => {
    if (!pending && !error) {
      pending = sample()
        .catch((cause) => {
          error = cause;
        })
        .finally(() => {
          pending = undefined;
        });
    }
  }, 10);
  let value;
  try {
    value = await action();
  } finally {
    clearInterval(timer);
    await pending;
  }
  if (error) {
    throw error;
  }
  await sample();
  const endMs = performance.now();
  const dumpAttempts = await dumpMapMemory(trace, page, phase);
  const gl = await page.evaluate((name) => {
    performance.mark('memory:' + name + ':end');
    return window.glStorage();
  }, phase);
  const peak = (key) =>
    Object.fromEntries(
      Object.keys(samples[0][key]).map((name) => [
        name,
        Math.max(...samples.map((s) => s[key][name])),
      ]),
    );
  return {
    value,
    storage: {
      startMs,
      endMs,
      samples,
      gl,
      providerHighWaterRssKiB,
      dumpAttempts,
      clientSampledPeakBytes: peak('clientBytes'),
      providerSampledPeakBytes: peak('providerBytes'),
    },
  };
}

async function checkScreenshot(page, png, proof, part) {
  const blocks = blockSamples(
    part,
    proof.corners,
    proof.pitch >= 6,
    proof.stats.dpr === 1 && proof.stats.viewMode === 'plan',
  );
  proof.unsampledBlocks = blocks.map(
    (region) => region.filter((point) => point.noPixelCenter).length,
  );
  // Decode the saved compositor capture after timing. This never touches
  // the map's WebGL buffer or requests more data from the supplier.
  const pixels = await page.evaluate(
    async ({ capture, point, blocks, dpr }) => {
      const data = Uint8Array.fromBase64(capture);
      const decoder = new ImageDecoder({ type: 'image/png', data });
      const { image } = await decoder.decode();
      try {
        const { codedWidth: width, codedHeight: height } = image;
        const rgba = new Uint8Array(width * height * 4);
        await image.copyTo(rgba, { format: 'RGBA' });
        function rgb({ x, y }) {
          const u = Math.floor(x * dpr);
          const v = Math.floor(y * dpr);
          if (u < 0 || v < 0 || u >= width || v >= height) {
            throw new Error('Sample outside the captured frame');
          }
          const offset = 4 * (v * width + u);
          return [...rgba.subarray(offset, offset + 3)];
        }
        return {
          peak: rgb(point),
          blocks: blocks.map((points) => points.filter((p) => !p.noPixelCenter).map(rgb)),
        };
      } finally {
        image.close();
        decoder.close();
      }
    },
    { capture: png.toString('base64'), point: proof.point, blocks, dpr: proof.stats.dpr },
  );
  proof.point.rgb = pixels.peak;
  proof.blockCoverage = checkCapture(
    proof.stats.viewMode,
    pixels.peak,
    pixels.blocks,
    proof.stats.dpr,
  );
}

async function examine(page, client, proof, data, capture, maxInstances, dpr) {
  const { click, root, overview } = data;
  assert.equal(proof.reads, 1);
  assert.deepEqual(proof.viewport, [1280, 720, dpr, 1280 * dpr, 720 * dpr]);
  const { frameId, stats } = proof;
  assert.equal(stats.dpr, dpr);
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
  if (capture) {
    await capture();
  }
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
  return { ...proof, corners: check.corners, pitch: check.pitch, point: { x, y }, ...result };
}

export async function trial(browser, provider, host, operator, dpr, mode, memory, path) {
  const { limits, maxInstances } = host;
  const context = await measurementContext(browser, operator, dpr);
  const result = { mode, memory, phases: {} };
  const faults = [];
  await provider.resetRequests();
  const captures = new Map();
  let trace;
  try {
    const page = await context.newPage();
    page.on('pageerror', (error) => faults.push(error.message));
    if (memory) {
      await page.addInitScript(trackStorage);
    }
    const client = await preparePage(page, provider.url, operator, dpr);
    result.platform = await page.evaluate(async () => {
      const info = await navigator.userAgentData?.getHighEntropyValues([
        'platform',
        'platformVersion',
      ]);
      return info ? info.platform + ' ' + info.platformVersion : navigator.platform;
    });
    trace = await record(browser, memory);
    if (memory) {
      result.storage = {
        clock:
          'Node monotonic milliseconds for samples and boundaries, trace microseconds for renderer dumps',
        phases: {},
      };
    }
    function run(name, action) {
      if (!memory) {
        return action();
      }
      return measureMemory(page, client, trace, provider, name, action).then(
        ({ value, storage }) => {
          result.storage.phases[name] = storage;
          return value;
        },
      );
    }
    for (const phase of ['initial', 'replacement']) {
      // Isolate opening by admitting exactly the root and its external descriptor.
      const { byteLength: maxBytes, recordCount: maxRecords } = host[phase].start;
      const cache = { maxBytes, maxRecords };
      const proof = await run(phase, () =>
        page.evaluate(
          async ({ phase, options }) => {
            const start = performance.mark(phase + ':start');
            if (phase === 'initial') {
              document.head.append(document.querySelector('template').content);
              const [client, ref] = await Promise.all([
                import('./client.mjs'),
                fetch('/initial/ref'),
              ]);
              performance.mark('initial:modulesAndRef');
              const proof = await client.start(options, ref);
              const resources = performance.getEntriesByType('resource');
              if (resources.some((entry) => entry.startTime < start.startTime)) {
                throw new Error('Resource loaded before the opening clock');
              }
              return proof;
            }
            return window.trial.replace(options.cache);
          },
          { phase, options: { mode, limits, maxInstances, cache } },
        ),
      );
      assert.equal(proof.stats.viewMode, mode, 'Unexpected pyramid projection');
      const detail = proof.stats.pyramid.detail;
      assert.equal(detail.residentBytes, maxBytes);
      assert.equal(detail.residentRecords, maxRecords);
      assert.equal(detail.pending, 0);
      const capture = async () => {
        const png = await page.screenshot({
          path: path + '-' + phase + '.png',
          clip: { x: 0, y: 0, width: 1280, height: 720 },
        });
        captures.set(phase, png);
      };
      result.phases[phase] = await run(phase + 'Check', () =>
        examine(page, client, proof, host[phase], memory ? null : capture, maxInstances, dpr),
      );
    }
    result.revocation = await run('revokeAndDispose', () =>
      page.evaluate((id) => window.trial.revoke(id), host.replacement.click.id),
    );
    assert.ok(result.revocation.cleared && !result.revocation.interrupted);
    assert.deepEqual(result.revocation.requests, [host.initial.root, host.replacement.root]);
    const currentTrace = trace;
    trace = null;
    const events = await currentTrace.stop();
    await writeFile(path + '.json.gz', gzipSync(JSON.stringify({ traceEvents: events })));
    result.requests = await provider.getRequests();
    // Offline reference only. Reopen a private copy of the root after the browser
    // has finished and all process and transfer measurements are complete.
    const { openPyramidPart } = await import('strategl/layout');
    const expected = [];
    for (const [phase, proof] of Object.entries(result.phases)) {
      const { root, index } = host[phase];
      const descriptorBytes = provider.io[phase].descriptorBytes;
      expected.push(
        { path: '/' + phase + '/ref', bytes: descriptorBytes },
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
      const packet = await provider.copyRoot(phase);
      const part = openPyramidPart(packet, { kind: 'root', ref: root }, limits);
      if (memory) {
        const storage = result.storage.phases[phase];
        storage.records = clientRecords(part, proof.stats.chunkUploads);
        assert.deepEqual(storage.records.index, {
          levels: index.levelCount,
          nodes: index.nodeCount,
          leaves: index.leafCount,
        });
        storage.payloadBytes = {
          providerOriginals: provider.originals,
          transferred: descriptorBytes + root.byteLength,
          descriptor: descriptorBytes,
          packet: root.byteLength,
          sharedIndex: index.byteLength,
        };
      } else {
        await checkScreenshot(page, captures.get(phase), proof, part);
      }
    }
    assert.deepEqual(result.requests, expected);
    if (memory) {
      for (const [phase, storage] of Object.entries(result.storage.phases)) {
        Object.assign(storage, memoryWindow(events, phase, storage.dumpAttempts));
      }
      assert.equal(result.revocation.disposed.bytes, 0);
    }
    if (operator) {
      assert.equal(
        await page.evaluate(() => window.displayInterrupted),
        false,
        'Display interrupted.',
      );
    }
    assert.deepEqual(faults, []);
    return result;
  } finally {
    await trace?.stop().catch(() => {});
    await context.close();
  }
}
