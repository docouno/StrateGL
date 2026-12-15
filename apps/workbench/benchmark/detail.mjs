import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { argv, env } from 'node:process';
import { chromium } from '@playwright/test';
import { buildDigest } from './driver.ts';
import { trackStorage } from './gl-memory.mjs';

function observe(memory) {
  const trace = (window.trace = { frames: [], commands: [], states: [] });
  window.__observeWorkbench = (event) => {
    switch (event.type) {
      case 'mount':
        window.readStats = () => event.engine.getStats();
        break;
      case 'scene':
        trace.scene = {
          preset: event.preset,
          nodes: event.nodes,
          maxInstances: event.maxInstances,
        };
        break;
      case 'state':
        trace.states.push(event.state);
        break;
      case 'frame': {
        const { origin, unit } = event;
        const pitch = Math.hypot(unit.x - origin.x, unit.y - origin.y);
        const heap = memory ? (performance.memory?.usedJSHeapSize ?? null) : undefined;
        trace.frames.push({ ...event, pitch, heap });
        break;
      }
    }
  };
}

// Work through ordinary surface events and inspect idle only after onFrame.
// No host round trips between the two commands of a reversal.
async function exercise({ motion, repetitions }) {
  const { frames, commands, scene } = window.trace;
  const canvas = document.querySelector('canvas');
  const surface = canvas.parentElement;
  surface.focus();
  const last = () => frames.at(-1);
  const tick = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const neighbors = scene.preset === 'lod-regions';
  const large = scene.preset === 'lod-flat-100k';
  const minimum = large ? 1 : 20;
  const fit = last().pitch;
  const viewport = {
    width: canvas.clientWidth,
    height: canvas.clientHeight,
    backingWidth: canvas.width,
    backingHeight: canvas.height,
    dpr: devicePixelRatio,
  };

  function record(input) {
    commands.push({ input, atMs: performance.now(), afterFrame: last().stats.frameId });
  }

  function send(input) {
    const common = { bubbles: true, cancelable: true };
    const event =
      typeof input === 'string'
        ? new KeyboardEvent('keydown', { ...common, key: input })
        : new WheelEvent('wheel', {
            ...common,
            clientX: viewport.width / 2,
            clientY: viewport.height / 2,
            deltaY: 500 * Math.log(last().pitch / input),
          });
    record(input);
    if (surface.dispatchEvent(event)) {
      throw new Error('Rejected input ' + input);
    }
  }

  let interruptions = 0;
  async function advance(untilWeight = 1) {
    const start = performance.now();
    for (;;) {
      await tick();
      const { state, idle } = window.readStats();
      if (document.hidden || state !== 'ready' || performance.now() - start > 30000) {
        throw new Error('Interrupted or stalled trial');
      }
      if (idle) {
        return;
      }
      const mix = last().stats.detailTransition;
      if (mix && mix.weightB >= untilWeight) {
        interruptions++;
        return;
      }
    }
  }

  async function sequence(...inputs) {
    for (const input of inputs) {
      send(input);
      await advance();
    }
  }

  async function cycle() {
    if (neighbors) {
      await sequence(4, 'End');
      if (last().focusedId !== 'r0' || last().selection[0] !== 'l1') {
        throw new Error('Lost selection or focus');
      }
      await sequence('ArrowRight', 'ArrowLeft', 'Home', ']', 2);
    } else if (large) {
      await sequence(3.05, 'ArrowRight', 'ArrowLeft', fit);
      return;
    } else {
      await sequence(0.5, 2.4, 5, 11.25, 5, 2.4, 0.5, 0.25);
    }
    for (const threshold of [0, 0.5]) {
      send(neighbors ? 4 : 5);
      await advance(threshold);
      await sequence(neighbors ? 2 : 0.25);
    }
  }

  // Warm the same scene with a single target before allocating the second color.
  if (neighbors) {
    await sequence('Home', ']', 4);
    for (let i = 0; i < 64 && last().focusedId !== 'l1'; i++) {
      await sequence(']');
    }
    await sequence('Enter', 'Home', ']', 2);
  } else if (!large) {
    await sequence(0.25);
  }
  await cycle();
  const single = window.glStorage?.(true);
  const singleFrames = frames.length;
  if (motion === 'allow') {
    const url = new URL(location.href);
    url.searchParams.set('motion', 'allow');
    record('motion=allow');
    history.pushState(null, '', url);
    window.dispatchEvent(new PopStateEvent('popstate'));
    await advance();
    if (!large && !neighbors) {
      await sequence(0.25);
    }
  }
  // A slow frame can skip the entire transition, including the lazy color allocation.
  function mixedSince(start) {
    let count = 0;
    for (let i = start; i < frames.length; i++) {
      if (frames[i].stats.detailTransition) {
        count++;
      }
    }
    return count;
  }

  const warmStart = frames.length;
  let warmRounds = 0;
  do {
    await cycle();
    warmRounds++;
  } while (motion === 'allow' && warmRounds < 5 && !mixedSince(warmStart));
  const warm = window.glStorage?.(true);
  const warmFrames = frames.length;
  interruptions = 0;
  let rounds = 0;
  let mixed = 0;
  do {
    const start = frames.length;
    await cycle();
    rounds++;
    mixed += mixedSince(start);
  } while (repetitions ? rounds < repetitions : rounds < 2 || (mixed < minimum && rounds < 5));

  const replay = window.glStorage?.();
  const storage = replay && {
    single,
    warm,
    replay,
    colorBytes: replay.textures - single.textures,
    peakBytes: Math.max(warm.peak, replay.peak),
    increaseBytes: Math.max(warm.peak, replay.peak) - single.bytes,
    heapPeakBytes: Math.max(...frames.slice(warmFrames).map((f) => f.heap)) || null,
  };
  return {
    ...window.trace,
    viewport,
    motion,
    rounds,
    minimum,
    interruptions,
    singleFrames,
    warmStart,
    warmFrames,
    storage,
  };
}

function summarize(run) {
  const { frames, scene, warmFrames, motion, storage } = run;
  if (
    motion === 'allow' &&
    !frames.slice(run.warmStart, warmFrames).some((f) => f.stats.detailTransition)
  ) {
    throw new Error(
      `${scene.preset} ${run.profile.mode} no mixed warmup frame, try a smaller detail_width`,
    );
  }
  const times = [];
  const submissions = [];
  let maxSubmitted = 0;
  for (let i = warmFrames; i < frames.length; i++) {
    const { stats, submittedAtMs } = frames[i];
    const { detailTransition: mix, submittedInstances: total } = stats;
    const maxSide = mix ? Math.max(mix.submittedA, mix.submittedB) : total;
    if (
      maxSide > scene.maxInstances ||
      stats.requiredInstances !== null ||
      (mix && (motion === 'reduce' || mix.submittedA + mix.submittedB !== total))
    ) {
      throw new Error('Invalid submission');
    }
    maxSubmitted = Math.max(maxSubmitted, total);
    if (!mix) {
      continue;
    }
    const next = frames[i + 1];
    if (!next || next.stats.frameId !== stats.frameId + 1 || next.stats.frameTimeMs === null) {
      throw new Error('Discontinuous transition');
    }
    times.push(next.stats.frameAtMs - stats.frameAtMs);
    submissions.push(next.submittedAtMs - submittedAtMs);
  }
  if (
    storage &&
    (storage.replay.generation ||
      storage.replay.bytes !== storage.warm.bytes ||
      storage.replay.peak > storage.warm.peak ||
      storage.colorBytes <= 0)
  ) {
    throw new Error('Unexpected storage growth, missing second color or context reset');
  }
  const p95 = (values) => values.sort((a, b) => a - b)[Math.ceil(0.95 * values.length) - 1] ?? null;
  return {
    count: frames.length - warmFrames,
    intervals: times.length,
    maxSubmitted,
    frameP95Ms: storage ? null : p95(times),
    submissionP95Ms: storage ? null : p95(submissions),
  };
}

const width = Number(env.DETAIL_WIDTH);
const viewport = { width, height: Math.round((width * 9) / 16) };
const browser = await chromium.launch({
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-precise-memory-info'],
});
const assets = new Map();
const report = {
  source: {
    commit: env.BENCHMARK_SHA,
    tree: env.BENCHMARK_TREE,
    dirty: env.BENCHMARK_DIRTY !== '0',
  },
  browser: browser.version(),
  startedAt: new Date().toISOString(),
  runs: [],
  failures: [],
};

async function trial(scene, mode, motion, memory, repetitions) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: Number(env.DETAIL_DPR) });
  page.on('pageerror', (error) => report.failures.push(error.message));
  await page.route('https://workbench.test/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    const file = pathname === '/' ? '/index.html' : pathname;
    if (pathname !== '/' && !/^\/assets\/[\w.-]+\.(js|css)$/.test(file)) {
      return route.fulfill({ status: 404 });
    }
    const body = await readFile(new URL('../dist' + file, import.meta.url));
    assets.set(file, createHash('sha256').update(body).digest('hex'));
    const contentType =
      pathname === '/' ? 'text/html' : file.endsWith('.js') ? 'text/javascript' : 'text/css';
    return route.fulfill({ body, contentType });
  });
  await page.addInitScript(observe, memory);
  if (memory) {
    await page.addInitScript(trackStorage);
  }
  try {
    await page.goto(`https://workbench.test/?scene=${scene}&mode=${mode}&motion=reduce&debug=none`);
    await page.waitForFunction(() => window.trace.frames.length && window.readStats().idle);
    const run = await page.evaluate(exercise, { motion, repetitions });
    run.profile = { pack: 'Prisms', mode, theme: 'dark', debug: 'none', memory };
    report.runs.push(run);
    run.summary = summarize(run);
    const { summary, rounds, interruptions, storage } = run;
    console.log(scene, mode, memory ? 'memory' : motion, {
      rounds,
      interruptions,
      ...summary,
      storage,
    });
    if (
      motion === 'allow' &&
      (summary.intervals < (memory ? 1 : run.minimum) ||
        (!memory && run.minimum > 1 && !interruptions))
    ) {
      report.failures.push(`${scene} ${mode} insufficient transitions, try a smaller detail_width`);
    }
    return rounds;
  } finally {
    await page.close();
  }
}

try {
  for (const scene of ['lod-regions', 'spatial-summaries', 'lod-flat-100k']) {
    for (const mode of ['plan', 'isometric']) {
      const rounds = await trial(scene, mode, 'allow', false);
      await trial(scene, mode, 'reduce', false, rounds);
      await trial(scene, mode, 'allow', true, rounds);
    }
  }
} catch (error) {
  report.failures.push(error.message);
} finally {
  await browser.close();
  report.source.buildSha = buildDigest(assets);
  await writeFile(argv[2], JSON.stringify(report, null, 2) + '\n');
}
if (report.failures.length) {
  throw new Error(report.failures.join('\n'));
}
