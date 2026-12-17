import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { trackStorage } from './gl-memory.mjs';

// Identify just this renderer before starting a replay. Stop tracing before
// any map or edge read, and retain no events or per-page memory samples.
async function rendererPid(browser, page) {
  const trace = await browser.newBrowserCDPSession();
  const ids = new Set();
  trace.on('Tracing.dataCollected', ({ value }) => {
    for (const event of value) {
      if (event.name === 'edge:renderer') {
        ids.add(event.pid);
      }
    }
  });
  await trace.send('Tracing.start', { categories: '-*,blink.user_timing' });
  await page.evaluate(() => performance.mark('edge:renderer'));
  const done = new Promise((resolve) => trace.once('Tracing.tracingComplete', resolve));
  await trace.send('Tracing.end');
  assert(!(await done).dataLossOccurred);
  await trace.detach();
  assert.equal(ids.size, 1);
  return [...ids][0];
}

export const intervalMs = 25;

async function meter(browser, page, provider) {
  const client = await page.context().newCDPSession(page);
  const pid = await rendererPid(browser, page);
  return async () => {
    const [status, js, host] = await Promise.all([
      readFile('/proc/' + pid + '/status', 'utf8'),
      client.send('Runtime.getHeapUsage'),
      provider.sampleMemory(),
    ]);
    const result = {
      rendererRss: Number(/^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1]) * 1024,
      rendererHighWaterRss: Number(/^VmHWM:\s+(\d+) kB$/m.exec(status)?.[1]) * 1024,
      jsHeap: js.usedSize,
      backing: js.backingStorageSize,
      providerHighWaterRss: host.highWaterRssKiB * 1024,
      ...host.memoryUsage,
    };
    assert(Object.values(result).every(Number.isFinite));
    return result;
  };
}

async function observe(probe, stats, action) {
  let pending, failure;
  const peak = (stats.peak = {});
  stats.samples = 0;
  async function sample() {
    const values = await probe();
    for (const [key, n] of Object.entries(values)) {
      peak[key] = Math.max(peak[key] ?? 0, n);
    }
    stats.samples++;
    return values;
  }
  stats.start = await sample();
  const timer = setInterval(() => {
    if (!pending && !failure) {
      pending = sample()
        .catch((error) => {
          failure = error;
        })
        .finally(() => {
          pending = undefined;
        });
    }
  }, intervalMs);
  try {
    await action();
  } finally {
    clearInterval(timer);
    await pending;
  }
  if (failure) {
    throw failure;
  }
  stats.end = await sample();
}

export function verifyScan(oracle, scan) {
  assert.equal(scan.pages, oracle.pages);
  assert.equal(scan.count, oracle.count);
  assert.equal(scan.digest, oracle.digest, 'Changed adjacency content or order');
  assert.deepEqual(
    scan.repeats.map((row) => row.page),
    [0, Math.floor(scan.pages / 2), scan.pages - 1],
  );
}

function verify(run, host) {
  const { open, highlight, reveal, lookup, scan, traffic } = run;
  const { edges, packets } = traffic;
  const balanced = host.shape === 'balanced';
  const { oracle, overview } = host;
  const selected = balanced ? oracle.last : oracle.middle;
  assert.equal(open.descriptorBytes, traffic.descriptor);
  assert.equal(open.initial.edgeHighlight, null);
  assert.equal(open.initial.viewMode, run.mode);
  assert.equal(open.initial.dpr, 1);
  assert.equal(open.pitch * overview.rootExtent >= 6, balanced);
  assert(overview.childExtents.every((extent) => open.pitch * extent < 6));
  assert.deepEqual(lookup.last, oracle.last);
  assert.deepEqual(lookup.middle, oracle.middle);
  assert.deepEqual(highlight.edgeHighlight, {
    edgeId: selected.id,
    status: balanced ? 'portal' : 'hidden',
  });
  assert.deepEqual(reveal.stats.edgeHighlight, { edgeId: selected.id, status: 'portal' });
  assert.equal(reveal.status, 'focused');
  assert.equal(reveal.focusedId, selected.target.entityId);
  assert.equal(reveal.address.source, 'object');
  assert.equal(reveal.address.partId, host.targetPath.at(-1).partId);
  assert.equal(reveal.locates, 0);
  assert(reveal.maxSubmitted <= host.maxInstances);
  if (run.memory) {
    assert(reveal.storage.peak > 0);
    assert.equal(reveal.disposed.bytes, 0);
  }

  assert.deepEqual(
    reveal.packets.map((p) => [p.partId, p.bytes]),
    packets.map((p) => [p.partId, p.length]),
  );
  assert.equal(packets[0].partId, host.pyramid.root.partId);
  const path = host.targetPath.map((entry) => entry.partId);
  const details = packets.slice(1);
  const address = details.slice(0, path.length);
  const visibility = details.slice(path.length);
  assert.deepEqual(
    address.map((p) => p.partId),
    path,
  );
  for (const [i, p] of details.entries()) {
    const still = Math.abs(reveal.packets[i + 1].pitch - open.pitch) < 1e-8;
    assert.equal(still, i < path.length, 'Unexpected read before terminal verification');
    if (!still) {
      assert(!path.includes(p.partId));
    }
  }
  function summarize(parts) {
    return {
      count: parts.length,
      bytes: parts.reduce((n, p) => n + p.length, 0),
      records: parts.reduce((n, p) => n + p.records, 0),
    };
  }
  run.detail = { address: summarize(address), visibility: summarize(visibility) };

  // A lookup probes one integer slot. A page probes two range boundaries
  // and a slot per row. Every row on these maps fits its page budget.
  const expected = { direct: [1, 1], missing: [1, 0], middle: [1, 1] };
  if (scan) {
    verifyScan(oracle, scan);
    expected.scan = [oracle.pages, oracle.count];
    expected.repeat = [3, scan.repeats.reduce((n, row) => n + row.rows, 0)];
  }
  assert.deepEqual(Object.keys(edges), Object.keys(expected));
  for (const [name, [attempts, bodies]] of Object.entries(expected)) {
    const row = edges[name];
    const page = name === 'scan' || name === 'repeat';
    assert.equal(row.attempts, attempts);
    assert.equal(row.byId, page ? 0 : 1);
    assert.equal(row.ranges, page ? 2 * attempts : 0);
    assert.equal(row.slots, page ? bodies : 0);
    assert.equal(row.prices, bodies);
    assert.equal(row.bodies, bodies);
    assert.equal(row.request.records.sum, 7 * attempts);
    assert.equal(row.response.records.sum, 7 * attempts + 3 * bodies);
    for (const side of ['request', 'response']) {
      assert.deepEqual(row[side].body, reveal.wire[name][side]);
    }
  }
}

export async function trial(browser, service, host, mode, memory) {
  const { provider, control } = service;
  const { limits, cache, maxInstances, overview, oracle, pageSize } = host;
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 1,
  });
  const run = { mode, elapsedMs: {} };
  const faults = [];
  try {
    const page = await context.newPage();
    page.on('pageerror', (error) => faults.push(error.message));
    if (memory) {
      await page.addInitScript(trackStorage);
    }
    await page.goto(provider.url);
    const probe = memory ? await meter(browser, page, provider) : undefined;
    if (memory) {
      run.memory = {};
    }
    async function measure(name, action) {
      async function time() {
        const started = performance.now();
        run[name] = await action();
        run.elapsedMs[name] = performance.now() - started;
      }
      if (probe) {
        await observe(probe, (run.memory[name] = {}), time);
      } else {
        await time();
      }
    }
    await measure('open', () =>
      page.evaluate(async (options) => (await import('./edge-client.mjs')).open(options), {
        mode,
        limits,
        cache,
        maxInstances,
        overview,
        pageSize,
        pages: oracle.pages,
        lastId: oracle.last.id,
        middleId: oracle.middle.id,
        missingId: host.shape === 'balanced' ? 'e' + host.edges : 'e0',
        balanced: host.shape === 'balanced',
      }),
    );
    await measure('lookup', () => page.evaluate(() => window.trial.lookup()));
    if (mode === 'plan') {
      await measure('scan', () => page.evaluate(() => window.trial.scan()));
    }
    await measure('highlight', () => page.evaluate(() => window.trial.highlight()));
    await measure('reveal', () => page.evaluate(() => window.trial.reveal()));
    run.traffic = (await control('traffic')).result;
    assert.deepEqual(faults, []);
    verify(run, host);
    return run;
  } finally {
    await context.close();
  }
}
