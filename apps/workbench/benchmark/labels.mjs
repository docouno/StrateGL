import { writeFile } from 'node:fs/promises';
import { argv, env } from 'node:process';
import { chromium } from '@playwright/test';
import { buildDigest } from './driver.ts';
import { serveBuild } from './serve-build.mjs';
import { trackStorage } from './gl-memory.mjs';

function observe() {
  const trace = (window.trace = { frames: [], requests: 0 });
  const request = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (callback) => {
    trace.requests++;
    return request(callback);
  };
  window.__observeWorkbench = (event) => {
    if (event.type === 'mount') {
      window.readStats = () => event.engine.getStats();
    } else if (event.type === 'scene') {
      const { preset, maxInstances, labels, nodes } = event;
      trace.scene = { preset, maxInstances, names: labels.length, nodes };
    } else if (event.type === 'frame') {
      const { origin, unit, stats, submittedAtMs } = event;
      const pitch = Math.hypot(unit.x - origin.x, unit.y - origin.y);
      trace.frames.push({ origin, pitch, stats, submittedAtMs, gl: window.glSubmission?.() });
      // Queue before the engine leaves onFrame, including for direct views
      // without animation. Waiting for idle here would break the time series.
      window.nextInput?.();
    }
  };
}

async function exercise() {
  const { scene, frames } = window.trace;
  const canvas = document.querySelector('canvas');
  const viewport = {
    width: canvas.clientWidth,
    height: canvas.clientHeight,
    backingWidth: canvas.width,
    backingHeight: canvas.height,
    dpr: devicePixelRatio,
  };
  const last = () => frames.at(-1);
  const base = last().pitch;
  const adaptive = scene.maxInstances !== null;
  const motion = adaptive ? 'allow' : 'reduce';
  const up = Array.from({ length: 10 }, (_, i) => base * (1 + (i + 1) / 24));
  // Reverse on the third command, then allow an entire detail change.
  const pitches = adaptive
    ? [4, 4.1, 2.2, 2, ...Array.from({ length: 14 }, (_, i) => 3.2 + i * 0.1), 2.3, 2]
    : [...up, ...up.slice(0, -1).reverse(), base];
  const inputs = [-1, 1].flatMap((side) =>
    pitches.map((pitch) => ({
      pitch,
      clientX: viewport.width / 2 + side * 64,
      clientY: viewport.height / 2,
    })),
  );
  async function waitIdle(after) {
    const start = performance.now();
    while (frames.length <= after || !window.readStats().idle) {
      if (
        document.hidden ||
        window.readStats().state !== 'ready' ||
        performance.now() - start > 30000
      ) {
        throw new Error('Interrupted or stalled trial');
      }
      await new Promise(requestAnimationFrame);
    }
    const before = window.readStats().frameId;
    const requests = window.trace.requests;
    await new Promise((resolve) => setTimeout(resolve, 200));
    const { frameId, idle } = window.readStats();
    if (!idle || frameId !== before || requests !== window.trace.requests) {
      throw new Error('Engine did not stay idle');
    }
    return { frameId, idle, quietMs: 200 };
  }

  async function cycle() {
    const start = frames.length;
    const commands = [];
    const initial = last();
    window.nextInput = () => {
      if (commands.length === inputs.length) {
        return;
      }
      const { pitch, clientX, clientY } = inputs[commands.length];
      const deltaY = 500 * Math.log(last().pitch / pitch);
      commands.push({ atMs: performance.now(), afterFrame: last().stats.frameId, deltaY });
      const wheel = new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
        deltaY,
      });
      if (canvas.parentElement.dispatchEvent(wheel)) {
        throw new Error('Rejected camera command');
      }
    };
    window.nextInput();
    const idle = await waitIdle(start + inputs.length - 1);
    delete window.nextInput;
    return {
      initial,
      commands,
      frames: frames.slice(start),
      durationMs: last().submittedAtMs - commands[0].atMs,
      idle,
      storage: window.glStorage?.(true),
    };
  }

  async function toggle(labels) {
    const url = new URL(location.href);
    url.searchParams.set('labels', labels);
    history.pushState(null, '', url);
    const start = frames.length;
    const at = performance.now();
    window.dispatchEvent(new PopStateEvent('popstate'));
    const dispatchMs = performance.now() - at;
    const idle = await waitIdle(start);
    return {
      dispatchMs,
      firstSubmissionMs: frames[start].submittedAtMs - at,
      idle,
      frames: frames.slice(start),
    };
  }

  const cold = frames.slice();
  const offWarm = await cycle();
  const off = await cycle();
  const first = await toggle(1);
  const onWarm = await cycle();
  const on = await cycle();
  // Repeat in reverse order so a backed-up renderer does not always
  // penalize the labeled half of the comparison.
  const onAgain = await cycle();
  const hide = await toggle(0);
  const offAgain = await cycle();
  const show = await toggle(1);
  return {
    scene,
    viewport,
    motion,
    inputs,
    cold,
    offWarm,
    off,
    first,
    onWarm,
    on,
    onAgain,
    hide,
    offAgain,
    show,
  };
}

function percentiles(values) {
  values.sort((a, b) => a - b);
  const rank = (p) => values[Math.ceil(p * values.length) - 1];
  return { p50: rank(0.5), p95: rank(0.95) };
}

function timing(...runs) {
  const samples = runs.flatMap(({ frames, commands }) =>
    frames.slice(1, commands.length).map((frame) => frame.stats),
  );
  return {
    intervals: samples.length,
    frameMs: percentiles(samples.map((s) => s.frameTimeMs)),
    cpuPrepMs: percentiles(samples.map((s) => s.cpuFramePrepMs)),
  };
}

function uploads(frames) {
  const totals = {};
  for (const kind of ['geometry', 'labels', 'msdf', 'material', 'target']) {
    totals[kind] = { calls: 0, bytes: 0, allocated: 0 };
  }
  for (const { gl } of frames) {
    for (const { kind, allocated, bytes } of gl.writes) {
      const entry = totals[kind];
      entry.allocated += allocated ?? 0;
      if (bytes > 0) {
        entry.calls++;
        entry.bytes += bytes;
      }
    }
  }
  return totals;
}

function check(run, baseline, replay) {
  const { scene, inputs, cold, offWarm, off, first, onWarm, on, onAgain, hide, offAgain, show } =
    run;
  const max = scene.maxInstances ?? Infinity;
  for (const cycle of [offWarm, off, onWarm, on, onAgain, offAgain]) {
    const { initial, commands, frames } = cycle;
    if (commands.length !== inputs.length || frames.length < inputs.length) {
      throw new Error('Missing commands or frames');
    }
    if (scene.maxInstances !== null && !frames.some(({ stats }) => stats.detailTransition)) {
      throw new Error('The adaptive scene never blended');
    }
    for (let i = 0; i < inputs.length; i++) {
      const { pitch, origin, stats } = frames[i];
      const ref = baseline.frames[i];
      if (
        Math.abs(pitch - inputs[i].pitch) > 1e-5 ||
        Math.hypot(origin.x - ref.origin.x, origin.y - ref.origin.y) > 1e-4 ||
        stats.frameId !== initial.stats.frameId + 1 + i ||
        (i && !(stats.frameTimeMs > 0)) ||
        !Number.isFinite(stats.cpuFramePrepMs)
      ) {
        throw new Error('Discontinuous frames or mismatched camera trace at command ' + i);
      }
    }
  }

  const totals = {};
  const phases = {
    cold,
    offWarm: offWarm.frames,
    off: off.frames,
    first: first.frames,
    onWarm: onWarm.frames,
    on: on.frames,
    onAgain: onAgain.frames,
    hide: hide.frames,
    offAgain: offAgain.frames,
    show: show.frames,
  };
  for (const [phase, frames] of Object.entries(phases)) {
    const active = ['first', 'onWarm', 'on', 'onAgain', 'show'].includes(phase);
    for (const { stats, gl } of frames) {
      const { detailTransition: mix, submittedInstances: total } = stats;
      if (
        stats.requiredInstances !== null ||
        (mix
          ? mix.submittedA + mix.submittedB !== total ||
            Math.max(mix.submittedA, mix.submittedB) > max
          : total > max) ||
        (replay && (gl.instances !== total || Boolean(gl.glyphs) !== active))
      ) {
        throw new Error('Invalid submission in ' + phase);
      }
      if (
        phase !== 'cold' &&
        (stats.chunkUploads || stats.attributeUploadBytes || stats.previewChunkUploads)
      ) {
        throw new Error('Repeated scene upload in ' + phase);
      }
    }
    if (!replay) {
      continue;
    }
    const t = (totals[phase] = uploads(frames));
    if (
      (phase !== 'cold' && (t.geometry.calls || t.material.calls)) ||
      t.msdf.calls !== Number(phase === 'first') ||
      (!active && t.labels.calls)
    ) {
      throw new Error('Unexpected GL transfer in ' + phase);
    }
  }
  if (replay) {
    if (!totals.cold.geometry.bytes || !totals.on.labels.bytes || on.storage.generation) {
      throw new Error('Incomplete GL replay');
    }
    if (scene.preset === 'labels-dense' && on.initial.stats.viewMode === 'isometric') {
      // The midpoint of Bay Springs is (16,8). Check a live pointer tip there.
      const anchored = on.frames.some(({ origin, pitch, gl }) => {
        const scale = pitch / Math.sqrt(1.25);
        return gl.pointers.some(
          ({ x, y }) => Math.hypot(x - origin.x - 8 * scale, y - origin.y - 12 * scale) < 1,
        );
      });
      if (!anchored) {
        throw new Error('Missing anchored fallback at Bay Springs');
      }
    }
    return totals;
  }
}

const assets = new Map();
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader'] });
const report = {
  source: {
    commit: env.BENCHMARK_SHA,
    tree: env.BENCHMARK_TREE,
    dirty: env.BENCHMARK_DIRTY !== '0',
  },
  browser: browser.version(),
  startedAt: new Date().toISOString(),
  cases: [],
  failures: [],
};
async function trial(scene, mode, replay) {
  const page = await browser.newPage({
    viewport: { width: 800, height: 500 },
    deviceScaleFactor: 1,
  });
  page.on('pageerror', (error) => report.failures.push(error.message));
  try {
    await serveBuild(page, assets);
    await page.addInitScript(observe);
    if (replay) {
      await page.addInitScript(trackStorage, true);
    }
    const motion = scene === 'labels-dense' ? 'reduce' : 'allow';
    await page.goto(
      `https://workbench.test/?scene=${scene}&mode=${mode}&motion=${motion}&debug=none&labels=0`,
    );
    await page.waitForFunction(() => window.trace.frames.length && window.readStats().idle);
    return await page.evaluate(exercise);
  } finally {
    await page.close();
  }
}

try {
  for (const scene of ['labels-dense', 'labels-regions']) {
    for (const mode of ['plan', 'isometric']) {
      const item = { scene, mode };
      report.cases.push(item);
      const measured = (item.measured = await trial(scene, mode, false));
      check(measured, measured.off, false);
      const off = timing(measured.off, measured.offAgain);
      const on = timing(measured.on, measured.onAgain);
      const delta = {};
      for (const key of ['frameMs', 'cpuPrepMs']) {
        delta[key] = { p50: on[key].p50 - off[key].p50, p95: on[key].p95 - off[key].p95 };
      }
      item.summary = { off, on, delta };
      const replay = (item.replay = await trial(scene, mode, true));
      item.uploads = check(replay, measured.off, true);
      const atlas = item.uploads.first.msdf;
      item.font = {
        format: 'RGBA8',
        peakTextureBytes: atlas.allocated,
        cpuPixelBytes: atlas.bytes,
        cpuGlyphBytes: 95 * 9 * Float32Array.BYTES_PER_ELEMENT,
        cpuPairBytes: 95 * 95 * Int16Array.BYTES_PER_ELEMENT,
      };
      console.log(scene, mode, item.summary, item.font, item.uploads.on);
    }
  }
} catch (error) {
  report.failures.push(error.message);
} finally {
  await browser.close();
  report.source.buildSha = buildDigest(assets);
  await writeFile(argv[2], JSON.stringify(report) + '\n');
}
if (report.failures.length) {
  throw new Error(report.failures.join('\n'));
}
