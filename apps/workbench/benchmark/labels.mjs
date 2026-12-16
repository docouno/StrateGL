import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { argv, env } from 'node:process';
import { chromium } from '@playwright/test';
import { buildDigest } from './driver.ts';
import { serveBuild } from './serve-build.mjs';
import { trackStorage } from './gl-memory.mjs';
import { trackLabelMemory, checkMemory, checkMsdf } from './label-memory.mjs';
import { stress, verifyStress } from './label-stress.mjs';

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
      trace.scene = {
        preset,
        maxInstances,
        names: labels.length,
        labels,
        nodes,
        codeUnits: labels.reduce((sum, label) => sum + label.text.length, 0),
      };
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

async function exercise(loadFont) {
  const { scene, frames } = window.trace;
  const canvas = document.querySelector('canvas');
  const viewport = {
    width: canvas.clientWidth,
    height: canvas.clientHeight,
    backingWidth: canvas.width,
    backingHeight: canvas.height,
    dpr: devicePixelRatio,
    family: getComputedStyle(canvas.parentElement).fontFamily,
    language: document.documentElement.lang,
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
  let font;
  if (loadFont) {
    // The Workbench stack starts with Inter. Supply a known local face for
    // this family after the last quiet interval, outside the paired bursts.
    const start = frames.length;
    const face = new FontFace('Inter', 'url(/late.ttf)', { display: 'swap' });
    document.fonts.add(face);
    const requested = performance.now();
    await face.load();
    const ready = performance.now();
    const idle = await waitIdle(start);
    font = {
      loadMs: ready - requested,
      firstSubmissionMs: frames[start].submittedAtMs - ready,
      cpuPrepMs: frames[start].stats.cpuFramePrepMs,
      idle,
      frames: frames.slice(start),
    };
  }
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
    font,
    cpu: window.labelMemory?.report(),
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
  for (const kind of ['geometry', 'labels', 'msdf', 'sdf', 'runs', 'material', 'target']) {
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

// The camera trace is deterministic, but the same input can land on a
// different side of a transition under instrumentation. Compare only like
// views, retaining command order because placement has hysteresis.
function compareSubmissions(measured, replay) {
  const compared = {};
  for (const phase of ['off', 'offAgain', 'on', 'onAgain']) {
    let count = 0;
    for (let i = 0; i < measured.inputs.length; i++) {
      const { stats: a } = measured[phase].frames[i];
      const { stats: b, gl } = replay[phase].frames[i];
      const mix = a.detailTransition;
      if (
        mix?.active !== b.detailTransition?.active ||
        a.detail !== b.detail ||
        a.visibleInstances !== b.visibleInstances
      ) {
        continue;
      }
      if (
        a.submittedInstances !== gl.instances ||
        (mix && mix.submittedA !== b.detailTransition.submittedA)
      ) {
        throw new Error('Timed submission differs from replay in ' + phase + ' at command ' + i);
      }
      count++;
    }
    if (!count) {
      throw new Error('No matching submissions in ' + phase);
    }
    compared[phase] = count;
  }
  return compared;
}

function check(run, baseline, replay, multilingual) {
  const { scene, inputs, cold, offWarm, off, first, onWarm, on, onAgain, hide, offAgain, show } =
    run;
  if (scene.labels.some(({ text }) => text === 'Київ 7') !== multilingual) {
    throw new Error('Unexpected dictionary');
  }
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
    ...(run.font && { font: run.font.frames }),
  };
  for (const [phase, frames] of Object.entries(phases)) {
    const active = ['first', 'onWarm', 'on', 'onAgain', 'show', 'font'].includes(phase);
    for (const { stats, gl } of frames) {
      const { detailTransition: mix, submittedInstances: total } = stats;
      if (
        stats.requiredInstances !== null ||
        (mix
          ? mix.submittedA + mix.submittedB !== total ||
            Math.max(mix.submittedA, mix.submittedB) > max
          : total > max) ||
        (replay &&
          (gl.instances !== total ||
            Boolean(gl.glyphs) !== active ||
            gl.counts.pointers !== gl.counts.plaques))
      ) {
        throw new Error('Invalid submission in ' + phase);
      }
      if (replay && mix) {
        const overlay = total - gl.blend.a - gl.blend.b;
        if (
          gl.ground ||
          overlay < gl.glyphs + 2 * gl.pointers.length ||
          gl.blend.a + (mix.active === 'a' ? overlay : 0) !== mix.submittedA
        ) {
          throw new Error('Unaccounted blended overlay in ' + phase);
        }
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
      (!active && (t.labels.calls || t.msdf.calls || t.sdf.calls || t.runs.calls)) ||
      (!multilingual && (t.sdf.allocated || t.runs.allocated))
    ) {
      throw new Error('Unexpected GL transfer in ' + phase);
    }
  }
  if (replay) {
    if (!totals.cold.geometry.bytes || !totals.on.labels.bytes || on.storage.generation) {
      throw new Error('Incomplete GL replay');
    }
    const seen = new Set();
    for (const [phase, frames] of Object.entries(phases)) {
      if (phase === 'hide') {
        for (const entry of seen) {
          if (entry.startsWith('runs/')) {
            seen.delete(entry);
          }
        }
      }
      for (const { gl } of frames) {
        for (const write of gl.writes) {
          if (write.kind === 'msdf') {
            checkMsdf(write, run.cpu, 0);
          }
          if (write.hash === undefined) {
            continue;
          }
          // No evictions at these sizes. A new pose may reveal a new key.
          // Hiding the entire set revokes run data, leaving shared glyphs.
          const key = write.kind + '/' + write.hash;
          if (seen.has(key)) {
            throw new Error('Duplicate atlas transfer ' + key + ' in ' + phase);
          }
          seen.add(key);
        }
      }
    }
    const calls = (kind) =>
      Object.values(totals).reduce((sum, phase) => sum + phase[kind].calls, 0);
    if (
      calls('msdf') !== 1 ||
      Boolean(calls('sdf')) !== multilingual ||
      Boolean(calls('runs')) !== multilingual ||
      (run.font && !totals.font.runs.calls)
    ) {
      throw new Error('Missing or repeated atlas uploads: ' + JSON.stringify(totals));
    }
    if (scene.preset === 'labels-dense' && on.initial.stats.viewMode === 'isometric') {
      // The central corridor midpoint is (16,8). Check a live pointer tip there.
      const anchored = on.frames.some(({ origin, pitch, gl }) => {
        const scale = pitch / Math.sqrt(1.25);
        return gl.pointers.some(
          ({ x, y }) => Math.hypot(x - origin.x - 8 * scale, y - origin.y - 12 * scale) < 1,
        );
      });
      if (!anchored) {
        throw new Error('Missing anchored fallback at the central corridor');
      }
    }
    return totals;
  }
}

const assets = new Map();
const localFont = await readFile('/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf');
const fontSha = createHash('sha256').update(localFont).digest('hex');
if (fontSha !== '395fa5ab8d40c8eba390ced528744ea75a7f69aabf3e68b6f925ca0e39a27370') {
  throw new Error('Unexpected delayed font');
}
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader'] });
const report = {
  source: {
    commit: env.BENCHMARK_SHA,
    tree: env.BENCHMARK_TREE,
    dirty: env.BENCHMARK_DIRTY !== '0',
  },
  command: 'make benchmark-labels',
  image: env.PLAYWRIGHT_IMAGE,
  fontSha,
  browser: browser.version(),
  startedAt: new Date().toISOString(),
  cases: [],
  failures: [],
};
async function trial(scene, mode, replay, multilingual) {
  const page = await browser.newPage({
    viewport: { width: 800, height: 500 },
    deviceScaleFactor: 1,
  });
  page.on('pageerror', (error) => report.failures.push(error.message));
  try {
    await serveBuild(page, assets);
    await page.route('https://workbench.test/late.ttf', (route) =>
      route.fulfill({ contentType: 'font/ttf', body: localFont }),
    );
    await page.addInitScript(observe);
    if (replay) {
      await page.addInitScript(trackLabelMemory);
      await page.addInitScript(trackStorage, true);
    }
    const motion = scene === 'labels-dense' ? 'reduce' : 'allow';
    await page.goto(
      `https://workbench.test/?scene=${scene}&mode=${mode}&motion=${motion}&debug=none&labels=0` +
        (multilingual ? '&names=multilingual' : ''),
    );
    await page.waitForFunction(() => window.trace.frames.length && window.readStats().idle);
    return await page.evaluate(exercise, multilingual && scene === 'labels-dense');
  } finally {
    await page.close();
  }
}

try {
  report.stress = await stress(browser, report.failures);
  report.stress.summary = verifyStress(report.stress);
  console.log('Atlas stress', report.stress.summary);
  for (const multilingual of [true, false]) {
    for (const scene of ['labels-dense', 'labels-regions']) {
      for (const mode of ['plan', 'isometric']) {
        const item = { scene, mode, names: multilingual ? 'multilingual' : 'base' };
        report.cases.push(item);
        const measured = (item.measured = await trial(scene, mode, false, multilingual));
        const reference = report.cases.find((c) => c.scene === scene && c.mode === mode).measured
          .off;
        check(measured, reference, false, multilingual);
        const off = timing(measured.off, measured.offAgain);
        const on = timing(measured.on, measured.onAgain);
        const delta = {};
        for (const key of ['frameMs', 'cpuPrepMs']) {
          delta[key] = { p50: on[key].p50 - off[key].p50, p95: on[key].p95 - off[key].p95 };
        }
        item.summary = { off, on, delta };
        const replay = (item.replay = await trial(scene, mode, true, multilingual));
        item.uploads = check(replay, measured.off, true, multilingual);
        item.compared = compareSubmissions(measured, replay);
        item.font = checkMemory(replay.cpu, replay.show.frames.at(-1).gl, multilingual);
        console.log(scene, mode, item.names, item.summary, item.font, item.uploads.on);
      }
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
