import { distribution, stepCount, trajectoryNames } from '../src/benchmark-report.ts';
import { verifiedHardware, scoreSeries } from './m1.ts';
import { summaryGraph } from '../webgl/summary-graph.ts';

// Playwright evaluates this function in the production package's page. Keep
// the command loop on the page so the driver never paces individual frames.
async function drive({ names, steps, small, hash, maxInstances }) {
  const host = document.querySelector('main');
  const version = {
    source: 'motion',
    view: 'all',
    data: hash,
    access: 'current',
    layout: 'prisms',
  };
  const lod = { maxInstances };
  const faults = [];
  let record;
  for (const type of ['visibilitychange', 'resize', 'blur', 'webglcontextlost']) {
    window.addEventListener(
      type,
      () => {
        record = undefined;
        faults.push(type);
      },
      type !== 'blur',
    );
  }
  let ready = false;
  const engine = window.api.mount(host, {
    graph: { input: window.input, version },
    lod,
    reducedMotion: false,
    onGraphState(event) {
      if (event.stage === 'failed') {
        faults.push(event.reason);
      }
      if (event.stage === 'ready') {
        ready = true;
        if (event.execution !== 'worker') {
          faults.push('Worker fallback');
        }
      }
    },
    onFrame() {
      record?.(performance.now());
    },
  });
  const canvas = host.querySelector('canvas');
  const gl = canvas.getContext('webgl2');

  const tick = () => new Promise((resolve) => requestAnimationFrame(resolve));
  async function settle(loaded = () => true) {
    const start = performance.now();
    for (;;) {
      await tick();
      const stats = engine.getStats();
      if (
        faults.length ||
        stats.error ||
        stats.pyramid?.error ||
        performance.now() - start > 30000
      ) {
        if (stats.error || stats.pyramid?.error) {
          throw stats.error ?? stats.pyramid.error;
        }
        throw new Error('Movement interrupted ' + JSON.stringify({ faults, stats }));
      }
      if (loaded() && stats.idle) {
        return;
      }
    }
  }

  const series = [];
  async function run(name, mode, delayed = false) {
    engine.setViewMode(mode);
    const zooming = name.endsWith('zoom');
    const pose = delayed
      ? { centerU: 11, centerV: 14, zoom: 20 }
      : { centerU: 120, centerV: 136, zoom: zooming ? 2 : 5 };
    engine.flyTo(pose, 0);
    await settle();
    const samples = [];
    const done = Promise.withResolvers();
    const timeout = setTimeout(() => done.reject(new Error('Stalled series ' + name)), 180000);
    const project = (u) => engine.project(u, pose.centerV, 0, { x: 0, y: 0 });
    record = (submittedAtMs) => {
      const stats = engine.getStats();
      const point = project(pose.centerU);
      const unit = project(pose.centerU + 1);
      const rect = canvas.getBoundingClientRect();
      samples.push({
        submittedAtMs,
        stats,
        point,
        pitch: Math.hypot(unit.x - point.x, unit.y - point.y),
        visible:
          window.displayInterrupted === false &&
          rect.left === 0 &&
          rect.top === 0 &&
          rect.width === 1280 &&
          rect.height === 720 &&
          rect.right <= innerWidth &&
          rect.bottom <= innerHeight &&
          gl.drawingBufferWidth === 1280 * devicePixelRatio &&
          gl.drawingBufferHeight === 720 * devicePixelRatio &&
          canvas.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
      });
      const step = samples.length;
      const forward = step <= steps / 2;
      if (step > steps) {
        record = undefined;
        done.resolve();
      } else if (name === 'switch') {
        engine.setViewMode(step % 2 ? 'plan' : 'isometric');
      } else if (zooming) {
        engine.zoomAt(640, 360, forward ? 1.04 : 1 / 1.04);
      } else {
        engine.panBy(forward ? 2 : -2, 0);
      }
    };
    // Request a fresh anchor without changing the intended first pose.
    engine.panBy(1, 0);
    engine.flyTo(pose, 0);
    try {
      await done.promise;
    } finally {
      clearTimeout(timeout);
    }
    await settle();
    series.push({ name, mode, pose, samples });
    console.info('Completed motion series ' + name);
  }

  await settle(() => ready);
  const renderer = engine.getStats().gpuRenderer;
  for (const name of names) {
    await run(name, name.startsWith('plan') ? 'plan' : 'isometric');
  }
  // Compare identical pans with one visible packet blocked. Its real part
  // holds the object names. Only the district title is available meanwhile.
  const { buildLayoutPyramid, openPyramidPart } = await import('strategl/layout');
  const limits = { maxBytes: 2097152, maxRecords: 32768 };
  const parts = new Map();
  const ends = new Map();
  const link = {
    id: 'to-B',
    directed: true,
    source: { entityId: 'n1' },
    target: { entityId: 'n14' },
  };
  const root = buildLayoutPyramid(
    { ...small, edges: [link] },
    {
      limits,
      version: { ...version, data: 'held' },
      onLocation: (id, terminal) => ends.set(id, terminal),
      labelFor(id) {
        if (id === 'B') {
          return { text: 'Север', priority: 1 };
        }
        if (id === 'n14') {
          return { text: 'باب A14', priority: 2 };
        }
      },
    },
    (ref, data) => parts.set(ref.partId, data),
  );
  const directory = openPyramidPart(
    parts.get(root.partId).slice(0),
    { kind: 'root', ref: root },
    limits,
  );
  const target = directory.children.find((entry) => entry.summary.id === 'B').ref.partId;
  const reads = [];
  const end = ({ entityId }) => ({ entityId, terminal: ends.get(entityId) });
  const source = {
    root,
    async loadPart(ref, signal) {
      reads.push(ref.partId);
      if (ref.partId === target) {
        await new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
      }
      return parts.get(ref.partId).slice(0);
    },
    async locate() {
      throw new Error('Unexpected location lookup');
    },
    async loadEntityEdges() {
      return {
        kind: 'edge',
        status: 'found',
        version: root.version,
        edgeId: link.id,
        edge: { ...link, source: end(link.source), target: end(link.target) },
      };
    },
  };
  engine.setScene({ source, limits, cache: limits }, { lod });
  await settle(() => engine.pyramid);
  engine.flyTo({ centerU: 11, centerV: 14, zoom: 20 }, 0);
  await settle(
    () => engine.pyramid && reads.includes(target) && engine.interaction.getTarget('n1'),
  );
  const map = engine.pyramid;
  const reply = await map.loadEntityEdges({ kind: 'edge', edgeId: link.id });
  if (reply.status !== 'found') {
    throw new Error('Missing edge');
  }
  for (const mode of ['plan', 'isometric']) {
    for (const trace of [false, true]) {
      map.setEdgeHighlight(trace ? reply.edge : null);
      await run(mode + '-held-' + (trace ? 'trace' : 'plain'), mode, true);
    }
  }
  const last = engine.getStats().frameId;
  await new Promise((resolve) => setTimeout(resolve, 500));
  const idle = engine.getStats().idle && last === engine.getStats().frameId;
  engine.dispose();
  return { renderer, series, faults, reads, target, idle };
}

export async function motion(page, fixture, report) {
  page.on('console', (message) => {
    if (message.text().startsWith('Completed motion series ')) {
      console.log(message.text());
    }
  });
  const result = await page.evaluate(drive, {
    names: trajectoryNames,
    maxInstances: report.maxInstances,
    steps: stepCount,
    small: summaryGraph(),
    hash: fixture.sha256,
  });
  const reasons = [...result.faults];
  const qualified = verifiedHardware(report.operator, report.gpu, result.renderer);
  const names = [
    ...trajectoryNames,
    'plan-held-plain',
    'plan-held-trace',
    'isometric-held-plain',
    'isometric-held-trace',
  ];
  if (
    !result.idle ||
    result.series.length !== names.length ||
    result.reads.filter((id) => id === result.target).length !== 1
  ) {
    reasons.push('Idle, held packet or series count mismatch');
  }
  for (const [i, series] of result.series.entries()) {
    const verdict = scoreSeries(
      series,
      names[i],
      result.renderer,
      stepCount,
      distribution,
      report.dpr,
    );
    Object.assign(series, verdict);
    if (verdict.error) {
      reasons.push(series.name + ': ' + verdict.error);
    }
  }
  const missingBlend = result.series.some((s) => s.name.endsWith('zoom') && !s.mixed);
  const status = reasons.length
    ? 'invalid'
    : !qualified || missingBlend
      ? 'unverified'
      : result.series.every((s) => s.frames.p95 <= 16.6)
        ? 'pass'
        : 'fail';
  if (!qualified) {
    reasons.push('Unverified device or display profile');
  }
  if (missingBlend) {
    reasons.push('Missing blended zoom frame');
  }
  return { ...result, fixture, reasons, status };
}
