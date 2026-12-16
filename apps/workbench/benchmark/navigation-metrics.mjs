import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { distribution } from '../src/benchmark-report.ts';
import { trackStorage } from './gl-memory.mjs';
import {
  checkCoverage,
  packetAvailability,
  releasePage,
  residentPages,
} from './navigation-metrics-coverage.mjs';
import { observeNavigation } from './navigation-metrics-page.mjs';
import { memoryWindow } from './pyramid-trace.ts';

function peaks(samples) {
  const max = {};
  for (const sample of samples) {
    for (const [key, value] of Object.entries(sample)) {
      if (typeof value === 'number') {
        max[key] = Math.max(max[key] ?? 0, value);
      }
    }
  }
  return max;
}

// Instrument the browser in the same process as the trip, but measure the
// map provider in its own Node process. Avoid overlapping CDP probes.
async function monitor(browser, client, provider) {
  const trace = await browser.newBrowserCDPSession();
  const events = [];
  trace.on('Tracing.dataCollected', ({ value }) => {
    for (const { name, pid, ts, args } of value) {
      const peak = args?.dumps?.process_totals?.peak_resident_set_size;
      if (peak) {
        events.push({
          name,
          pid,
          ts,
          args: { dumps: { process_totals: { peak_resident_set_size: peak } } },
        });
      } else if (name === 'initial:start' || name.startsWith('memory:navigation:')) {
        events.push({ name, pid, ts });
      }
    }
  });
  await trace.send('Tracing.start', {
    categories: '-*,blink.user_timing,disabled-by-default-memory-infra',
  });

  const samples = [];
  let pending;
  let error;
  async function sample() {
    const requestedMs = performance.now();
    const [browserBytes, host] = await Promise.all([
      client.send('Runtime.getHeapUsage'),
      provider.sampleMemory(),
    ]);
    samples.push({
      requestedMs,
      receivedMs: performance.now(),
      browserBytes,
      hostBytes: host.memoryUsage,
      hostHighWaterRssKiB: host.highWaterRssKiB,
    });
  }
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
  }, 20);

  let running = true;
  async function close() {
    if (!running) {
      return;
    }
    running = false;
    clearInterval(timer);
    await pending;
    const complete = new Promise((resolve) => trace.once('Tracing.tracingComplete', resolve));
    try {
      await trace.send('Tracing.end');
      const { dataLossOccurred } = await complete;
      assert.ok(!dataLossOccurred, 'Incomplete memory trace');
    } finally {
      await trace.detach();
      await client.detach();
    }
  }

  return {
    close,
    async finish(page) {
      clearInterval(timer);
      await pending;
      if (error) {
        throw error;
      }
      await sample();
      assert.ok(
        (await trace.send('Tracing.requestMemoryDump', { levelOfDetail: 'light' })).success,
      );
      await page.evaluate(() => performance.mark('memory:navigation:end'));
      await close();
      return { samples, events };
    },
  };
}

function checkFrames(windows, profiles, trees, host) {
  // Retain physical buffer identity across phase boundaries. A replacement
  // with a fresh handle would otherwise escape a check for writes in place.
  const geometry = new Map();
  const packets = packetAvailability(windows);
  const selected = windows.find((w) => w.name === 'pin')?.installation;
  let owner;
  let pinned;
  const proof = { sides: 0, focused: 0, pinned: null };
  const warm = new Map();
  let released = 0;
  let releasedRoot = false;
  let previous;
  for (const window of windows) {
    let cursor = 0;
    function inspectWrites(end) {
      while (cursor < end) {
        const op = window.writes[cursor++];
        const { method, handle } = op;
        if (!isGeometry(handle)) {
          continue;
        }
        if (method === 'deleteBuffer') {
          const protection = releasePage(geometry, handle.id, op.installation, pinned);
          releasedRoot ||= !!protection?.permanent;
          released++;
        } else {
          assert.equal(method, 'bufferData', 'Patched resident geometry');
          assert.ok(!geometry.has(handle.id), 'Rewrote a resident buffer');
          geometry.set(handle.id, { handle, anchors: op.anchors });
        }
      }
    }

    for (const { installation, cache } of [window, ...window.requests, ...window.frames]) {
      if (!cache) {
        continue;
      }
      const { maxBytes, maxRecords } = profiles.get(installation).cache;
      assert.ok(cache.bytes <= maxBytes && cache.records <= maxRecords, 'Cache limit exceeded');
      assert.ok(cache.pending <= 4, 'Too many active reads');
    }
    for (const request of window.requests) {
      if (request.partId === null) {
        continue;
      }
      if (!request.cache) {
        assert.equal(request.partId, profiles.get(request.installation).root.partId);
      } else {
        const { pending, reservedBytes, reservedRecords } = request.cache;
        assert.ok(pending && reservedBytes && reservedRecords, 'Missing reservation at fetch');
      }
    }
    const commands = new Set();
    for (const reveal of window.reveals) {
      assert.ok(Number.isFinite(reveal.elapsedMs), 'Missing keyboard submit timestamp');
      if (reveal.result === 'focused') {
        const frame = window.frames.find((f) => f.frameId === reveal.frameId);
        assert.ok(frame?.cache, 'No presented map for the focused command');
        assert.equal(frame.focusedId, reveal.id, 'Focused the wrong target');
        commands.add(frame);
      }
    }

    for (const frame of window.frames) {
      inspectWrites(frame.throughWrite);
      const { installation, cache, views, transition, overlay, weight, submitted } = frame;
      if (cache) {
        const { maxInstances, root } = profiles.get(installation);
        const available = packets(frame);
        const tree = trees[root.version.layout];
        const { targets } = host[root.version.layout];
        if (
          previous?.installation !== installation ||
          previous.storage.generation !== frame.storage.generation
        ) {
          // A page can outlive its installation without ever being drawn again.
          for (const { handle } of geometry.values()) {
            assert.equal(
              handle.installation,
              installation,
              'Retained geometry across installations',
            );
          }
          owner = residentPages(
            tree,
            frame.mode,
            selected === installation ? targets.A : null,
            geometry,
          );
        } else if (released) {
          assert.ok(!releasedRoot, 'Deleted a page of the resident root');
          assert.ok(
            cache.evictions > previous.cache.evictions,
            'Released resident geometry before eviction at frame ' + frame.frameId,
          );
        }
        releasedRoot = false;
        released = 0;
        assert.equal(views.length, transition ? 2 : 1);
        assert.equal(weight, transition?.weightB ?? null);
        const a = views[0].instances + (transition?.active === 'a' ? overlay.instances : 0);
        const b = (views[1]?.instances ?? 0) + (transition?.active === 'b' ? overlay.instances : 0);
        assert.equal(a + b, submitted, 'WebGL and public instance counts disagree');
        assert.ok(Math.max(a, b) <= maxInstances);
        const pin =
          (window.name === 'pin' || window.name === 'pinnedReturn') &&
          frame === window.frames.at(-1) &&
          !transition;
        // Only the active side supplies focus. Between commands a primary
        // can take over, and the camera can leave a focused object behind.
        const target = Object.values(targets).find((t) => t.id === frame.focusedId);
        const activeIndex = transition?.active === 'b' ? 1 : 0;
        for (const [i, view] of views.entries()) {
          const focused = i === activeIndex ? target : null;
          const terminal = checkCoverage(frame, view, geometry, tree, owner, focused, available);
          proof.sides++;
          if (i === activeIndex && commands.has(frame)) {
            assert.ok(terminal, 'Missing exact command target at frame ' + frame.frameId);
            proof.focused++;
          }
          if (pin) {
            assert.equal(frame.focusedId, targets.A.id);
            assert.ok(geometry.get(terminal)?.owner, 'Pinned object outside the selected branch');
            if (window.name === 'pin') {
              pinned = terminal;
            } else {
              assert.equal(terminal, pinned, 'Reloaded the selected branch');
              proof.pinned = [terminal];
              for (const [id, page] of geometry) {
                if (page.owner && id !== terminal) {
                  proof.pinned.push(id);
                }
              }
              pinned = null;
            }
          }
        }
        if (transition) {
          assert.ok(
            views.every((view) => view.instances > 0),
            'Blended an empty side',
          );
          assert.equal(a, transition.submittedA);
          assert.equal(b, transition.submittedB);
          const active =
            weight === 0.5 ? (previous.transition?.active ?? 'a') : weight < 0.5 ? 'a' : 'b';
          assert.equal(transition.active, active);
        }
        previous = frame;
      }
    }
    inspectWrites(window.writes.length);
    if (window.warm) {
      assert.equal(window.requests.length, 0, window.name + ' read a resident part or location');
      assert.ok(!window.frames.some((f) => f.chunkUploads), window.name + ' uploaded a chunk');
      assert.ok(
        !window.writes.some(({ handle }) => isGeometry(handle)),
        window.name + ' changed resident GPU buffers',
      );
      const last = window.frames.at(-1);
      assert.ok(
        window.idle && last?.focusedId && !last.transition,
        window.name + ' has not settled',
      );
      const key = window.installation + ':' + last.focusedId;
      const repeat = {
        drawn: last.views[0].buffers.filter((id) => geometry.has(id)),
        residentBytes: window.cache.residentBytes,
        residentRecords: window.cache.residentRecords,
        liveBuffers: window.liveBuffers,
        bufferBytes: window.storage.buffers,
      };
      assert.ok(repeat.drawn.length, window.name + ' drew no geometry');
      if (warm.has(key)) {
        assert.deepEqual(repeat, warm.get(key), window.name + ' changed the settled working set');
      }
      warm.set(key, repeat);
    }
  }
  assert.ok(previous, 'Missing a presented map');
  const end = windows.at(-1);
  assert.equal(end.liveBuffers, 0, 'WebGL buffers still live after disposal');
  assert.equal(end.storage.bytes, 0, 'WebGL storage still live after disposal');
  assert.ok(proof.pinned, 'Missing the selected return trip');
  return proof;
}

function isGeometry({ kind }) {
  return kind === 'ground' || kind === 'volume' || kind === 'perimeter';
}

function summary(windows, requests) {
  const frames = windows.flatMap((w) => w.frames);
  const reveals = windows.flatMap((w) => w.reveals);
  const writes = windows.flatMap((w) => w.writes);
  const interval = (key) => distribution(frames.map((f) => f[key]).filter(Number.isFinite));
  const uploads = writes.filter((op) => op.method !== 'deleteBuffer');
  const counts = {
    locate: 0,
    path: 0,
    visible: 0,
    root: 0,
    aborted: 0,
    failed: 0,
    retries: 0,
    transportBytes: 0,
    packetBytes: 0,
    packetRecords: 0,
    clientAborts: windows.reduce((n, w) => n + w.aborts.length, 0),
  };
  for (const request of requests) {
    counts[request.role]++;
    counts.transportBytes += request.transportBytes;
    if (request.status === 'aborted') {
      counts.aborted++;
    }
    if (request.status === 'failed') {
      counts.failed++;
    }
    if (request.retry) {
      counts.retries++;
    }
    if (request.operation === 'part' && request.status === 'sent') {
      counts.packetBytes += request.byteLength;
      counts.packetRecords += request.recordCount;
    }
  }
  return {
    frames: frames.length,
    mixed: frames.filter((frame) => frame.transition).length,
    activeIntervals: frames.filter((frame) => frame.startIntervalMs !== null).length,
    startIntervalMs: interval('startIntervalMs'),
    submissionIntervalMs: interval('submissionIntervalMs'),
    cpuFramePrepMs: interval('cpuFramePrepMs'),
    toFocusMs: distribution(reveals.filter((r) => r.result === 'focused').map((r) => r.elapsedMs)),
    providerWaitMs: distribution(
      requests.map((request) => request.elapsedMs).filter(Number.isFinite),
    ),
    fetchMs: distribution(
      windows.flatMap((w) =>
        w.transfers
          .filter((entry) => entry.encodedBodySize > 0)
          .map((entry) => entry.responseEnd - entry.startTime),
      ),
    ),
    counts,
    cachePeaks: peaks(
      windows.flatMap((w) =>
        [w, ...w.requests, ...w.frames].map((row) => row.cache).filter(Boolean),
      ),
    ),
    gpu: {
      peakBytes: peaks(windows.map((w) => w.storage)).peak,
      endBytes: windows.at(-1).storage.bytes,
      liveBuffers: windows.at(-1).liveBuffers,
      uploadedBytes: uploads.reduce((sum, op) => sum + op.bytes, 0),
      geometryUploads: uploads.filter((op) => isGeometry(op.handle)).length,
      uploads: uploads.length,
      deleted: writes.length - uploads.length,
      chunkUploads: frames.reduce((sum, f) => sum + f.chunkUploads, 0),
    },
  };
}

export async function startMeasurements({ browser, context, page, provider, directory }) {
  await page.addInitScript({ content: '(' + trackStorage + ')();(' + observeNavigation + ')();' });
  const windows = [];
  const first = (await provider.getRequests()).at(-1)?.seq ?? 0;
  let through = first;
  const memory = await monitor(browser, await context.newCDPSession(page), provider);
  let fromMs = performance.now();

  async function drain(name = null, { warm = false, path = [] } = {}) {
    const [encoded, requests] = await Promise.all([
      page.evaluate(() => window.__takeNavigationMeasurements()),
      provider.getRequests(),
    ]);
    const untilMs = performance.now();
    const window = JSON.parse(encoded);
    const newRequests = requests.filter((request) => request.seq > through);
    through = newRequests.at(-1)?.seq ?? through;
    windows.push({
      name,
      warm,
      path,
      fromMs,
      untilMs,
      seq: newRequests.map((r) => r.seq),
      ...window,
    });
    fromMs = untilMs;
  }

  return {
    close: memory.close,
    async phase(name, action, options) {
      await drain();
      const result = await action();
      await drain(name, options);
      return result;
    },
    async stop() {
      await drain();
      const { events, samples } = await memory.finish(page);
      const profiles = new Map(
        windows.flatMap((w) => w.profiles.map((profile) => [profile.installation, profile])),
      );
      const requests = (await provider.getRequests()).filter((r) => r.seq > first);
      const bySeq = new Map(requests.map((r) => [r.seq, r]));
      for (const w of windows) {
        for (const seq of w.seq) {
          const request = bySeq.get(seq);
          const { limits } = profiles.get(w.installation);
          assert.ok(
            request.byteLength <= limits.maxBytes && request.recordCount <= limits.maxRecords,
            'Part or location exceeded its declared limits',
          );
          request.role =
            request.operation !== 'part'
              ? request.operation
              : request.parentPartId === null
                ? 'root'
                : w.path.includes(request.partId)
                  ? 'path'
                  : 'visible';
        }
      }
      const trees = await provider.coverage();
      await writeFile(
        directory + '/metrics.json.gz',
        gzipSync(JSON.stringify({ windows, requests, samples, events, trees })),
      );
      const coverage = checkFrames(windows, profiles, trees, provider.host);
      assert.ok(samples.every((s) => Number.isFinite(s.browserBytes.backingStorageSize)));
      return {
        method:
          'Instrumented submissions. Independent peaks, 20 ms samples skipping busy probes. Renderer high-water RSS from Chromium trace. WebGL logical storage includes shared targets.',
        coverage,
        renderer: windows.flatMap((w) => w.frames).find((f) => f.renderer)?.renderer,
        ...summary(windows, requests),
        phases: windows
          .filter((w) => w.name !== null)
          .map((w) => ({
            name: w.name,
            warm: w.warm,
            idle: w.idle,
            ...summary(
              [w],
              w.seq.map((seq) => bySeq.get(seq)),
            ),
          })),
        memory: {
          samples: samples.length,
          browserPeakBytes: peaks(samples.map((s) => s.browserBytes)),
          providerPeakBytes: peaks(samples.map((s) => s.hostBytes)),
          providerHighWaterRssKiB: peaks(samples).hostHighWaterRssKiB,
          ...memoryWindow(events, 'navigation'),
        },
      };
    },
  };
}
