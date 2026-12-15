import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { buildDigest } from './driver.ts';
import { trackStorage } from './gl-memory.mjs';
import { trackLabelMemory, checkMemory, checkMsdf } from './label-memory.mjs';

// Each stop has the same 16 plaques and three clear corridors. The first
// glyph and first run each appear once on the ground and once on screen.
// The whole catalog stays authorized as the camera moves by one stop.
async function traverse() {
  const { mount } = await import('strategl');
  const { packScene } = await import('strategl/layout');
  const stops = 34;
  const nodes = [];
  const placements = [];
  const corridors = [];
  const labels = [];
  const center = (i) => 32 + 64 * i;
  for (let stop = 0; stop < stops; stop++) {
    const base = center(stop);
    const han = String.fromCharCode(0x4e00 + stop * 8);
    const latin = 'é' + String(stop * 8).padStart(3, '0');
    for (const [i, text] of [han, latin, 'Київ 7'].entries()) {
      const id = 'road-' + stop + '-' + i;
      const u = base + (i - 1) * 8;
      corridors.push({
        id,
        points: [
          { u: u - 3.5, v: 26 },
          { u: u + 3.5, v: 26 },
        ],
      });
      labels.push({ kind: 'corridor', id, text, priority: 30 - i });
    }
    for (let i = 0; i < 16; i++) {
      const id = 'node-' + stop + '-' + i;
      const key = stop * 8 + (i % 8);
      const text = i < 8 ? String.fromCharCode(0x4e00 + key) : 'é' + String(key).padStart(3, '0');
      nodes.push({ id, containerId: 'root' });
      placements.push({
        entityId: id,
        fragmentId: 'floor',
        baseZ: 0,
        heightEnvelope: 1,
        u: base - 9 + (i % 4) * 6,
        v: 6 + Math.floor(i / 4) * 5,
      });
      labels.push({ kind: 'node', id, text, priority: 16 - i });
    }
  }
  const scene = packScene({
    origin: { u: 0, v: 0 },
    nodes,
    placements,
    corridors,
    landmarks: [],
    edges: [],
    routes: [],
    containers: [{ id: 'root', parentId: null }],
    fragments: [
      {
        fragmentId: 'floor',
        logicalContainerId: 'root',
        spatialHostId: 'root',
        role: 'primary',
        u: 0,
        v: 0,
        spanU: stops * 64,
        spanV: 32,
      },
    ],
  });
  const frames = [];
  const host = document.querySelector('main');
  const engine = mount(host, {
    scene,
    viewMode: 'plan',
    onFrame() {
      const stats = engine.getStats();
      const gl = window.glSubmission();
      if (gl.instances !== stats.submittedInstances) {
        throw new Error('Unaccounted stress submission');
      }
      frames.push({ stats, gl, reads: window.labelMemory.reads() });
    },
  });
  const fly = (stop) => engine.flyTo({ centerU: center(stop), centerV: 16, zoom: 24 }, 0);
  let seen = 0;
  async function next(phase, stop) {
    const start = performance.now();
    while (frames.length === seen || !engine.getStats().idle) {
      if (performance.now() - start > 10000 || engine.getStats().state === 'failed') {
        throw new Error(
          engine.getStats().error?.message ??
            'Stalled stress phase ' + phase + ' ' + JSON.stringify(engine.getStats()),
        );
      }
      await new Promise(requestAnimationFrame);
    }
    if (frames.length !== ++seen) {
      throw new Error('Extra submission in ' + phase);
    }
    Object.assign(frames.at(-1), { phase, stop });
  }
  await next('empty', null);
  engine.setLabels(labels);
  fly(0);
  await next('cold', 0);
  engine.panBy(1, 0);
  await next('warm', 0);
  for (let i = 1; i < stops; i++) {
    fly(i);
    await next('advance', i);
  }
  fly(stops - 2);
  await next('resident', stops - 2);
  fly(0);
  await next('evicted', 0);
  // 京 was seen at stop 21 and is still resident. Only the new run
  // should cost a raster and an upload, even though both names change.
  const updated = labels.map((label) => {
    if (label.id === 'node-0-7') {
      return { ...label, text: '京' };
    }
    if (label.id === 'node-0-15') {
      return { ...label, text: 'é999' };
    }
    return label;
  });
  engine.setLabels(updated);
  await next('partial', 0);
  const canvas = host.querySelector('canvas');
  const ext = canvas.getContext('webgl2').getExtension('WEBGL_lose_context');
  const lost = new Promise((resolve) =>
    canvas.addEventListener('webglcontextlost', resolve, { once: true }),
  );
  ext.loseContext();
  await lost;
  engine.setLabels(labels.filter((label) => label.kind === 'corridor'));
  await new Promise(requestAnimationFrame);
  ext.restoreContext();
  await next('restore', 0);
  engine.panBy(1, 0);
  await next('restoredWarm', 0);
  engine.setLabels([]);
  await next('clear', 0);
  const cpu = window.labelMemory.report();
  engine.dispose();
  const disposed = window.glSubmission();
  return { stops, labels, frames, cpu, disposed };
}

export function verifyStress({ frames, cpu, disposed, labels }) {
  const transfers = { sdf: 0, runs: 0 };
  const expected = new Map();
  const masks = new Map(cpu.masks);
  const evictions = { sdf: 0, runs: 0 };
  const slots = { sdf: new Set(), runs: new Set() };
  let reads = 0;
  for (const { phase, stop, gl, reads: current } of frames) {
    const afterLoss = ['restore', 'restoredWarm', 'clear'].includes(phase);
    const empty = ['empty', 'clear'].includes(phase);
    const first = phase === 'cold' || phase === 'restore';
    const names = labels
      .slice(stop * 19, stop * 19 + (afterLoss ? 2 : 19))
      .filter((_, i) => i !== 2);
    const full = ['advance', 'cold', 'evicted'].includes(phase);
    const calls = {
      sdf: full ? 8 : Number(phase === 'restore'),
      runs: full ? 8 : Number(phase === 'partial' || phase === 'restore'),
    };
    if (
      gl.generation !== Number(afterLoss) ||
      gl.ground !== (empty ? 0 : 7) ||
      gl.counts.msdf !== (empty ? 0 : 5) ||
      gl.counts.pointers !== (empty || afterLoss ? 0 : 16) ||
      gl.counts.plaques !== gl.counts.pointers ||
      gl.samples.length !== (empty ? 0 : names.length) ||
      gl.writes.filter((w) => w.kind === 'msdf').length !== Number(first) ||
      current - reads !== (phase === 'restore' ? 0 : calls.sdf + calls.runs) ||
      (phase !== 'empty' && phase !== 'restore' && gl.writes.some((w) => w.kind === 'geometry'))
    ) {
      throw new Error('Invalid stress submission in ' + phase + ' ' + JSON.stringify(gl.counts));
    }
    if (first) {
      checkMsdf(
        gl.writes.find((w) => w.kind === 'msdf'),
        cpu,
        gl.generation,
      );
    }
    reads = current;
    for (const [i, sample] of gl.samples.entries()) {
      const { id, text } = names[i];
      const key =
        phase !== 'partial' ? text : id === 'node-0-7' ? '京' : id === 'node-0-15' ? 'é999' : text;
      sample.text = key;
      if (
        !masks.has(key) ||
        sample.mask !== masks.get(key) ||
        sample.kind !== (key.startsWith('é') ? 'runs' : 'sdf') ||
        (expected.has(key) && expected.get(key) !== sample.hash)
      ) {
        throw new Error('Wrong content for ' + key + ' in ' + phase);
      }
      expected.set(key, sample.hash);
    }
    for (const kind of ['sdf', 'runs']) {
      const writes = gl.writes.filter((w) => w.kind === kind && w.bytes);
      if (
        writes.length !== calls[kind] ||
        gl.writes.filter((w) => w.kind === kind && w.allocated).length !== Number(first)
      ) {
        throw new Error(
          'Unexpected ' + kind + ' transfer count in ' + phase + ': ' + writes.length,
        );
      }
      for (const write of writes) {
        const sample = gl.samples.find(
          (row) =>
            row.kind === kind && row.x === write.x && row.y === write.y && row.hash === write.hash,
        );
        if (
          !sample ||
          sample.mask !== write.mask ||
          write.replaced.includes(write.hash) ||
          write.bytes !== (kind === 'sdf' ? 4096 : 32768)
        ) {
          throw new Error('Stale or repeated atlas write in ' + phase);
        }
        write.text = sample.text;
        write.reason = phase === 'restore' ? 'restore' : write.replaced.length ? 'reuse' : 'new';
        if (phase === 'advance' || phase === 'evicted') {
          evictions[kind] += write.replaced.length;
        }
        transfers[kind] += write.bytes;
        for (let x = write.x; x < write.x + write.width; x += 64) {
          slots[kind].add(write.y * 1024 + x);
        }
      }
    }
  }
  if (
    slots.sdf.size !== 256 ||
    slots.runs.size !== 256 ||
    evictions.sdf !== 24 ||
    evictions.runs !== 152 ||
    Object.values(disposed.atlas).some(Boolean) ||
    new Set(masks.values()).size !== expected.size ||
    new Set(expected.values()).size !== expected.size
  ) {
    throw new Error('Did not prove both page limits, unique rasters, replacement and release');
  }
  const memory = checkMemory(cpu, frames[1].gl, true);
  // Same cold case as the library allocation test, including the temporary RGB decode.
  if (memory.cpuPeak !== 7377928) {
    throw new Error('Stress CPU peak disagrees with library accounting: ' + memory.cpuPeak);
  }
  return {
    transfers,
    evictions,
    memory,
    uniqueNames: expected.size,
    peakKeys: { sdf: slots.sdf.size, runs: slots.runs.size / 2 },
    peakCodeUnits: { sdf: slots.sdf.size, runs: (slots.runs.size / 2) * 4 },
  };
}

export async function stress(browser, failures) {
  const viewport = { width: 1360, height: 768 };
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  page.on('pageerror', (error) => failures.push(error.message));
  const assets = new Map();
  try {
    await page.route('https://stress.test/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (/^\/[\w-]+\.mjs$/.test(path)) {
        const body = await readFile('../../packages/strategl/dist' + path);
        assets.set(path, createHash('sha256').update(body).digest('hex'));
        return route.fulfill({ contentType: 'text/javascript', body });
      }
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html lang="en"><title>Atlas residency</title>
          <script type="importmap">{"imports":{"strategl":"/index.mjs","strategl/layout":"/layout.mjs"}}</script>
          <style>body{margin:0}main{position:fixed;inset:0;font-family:Inter,"Segoe UI",system-ui,sans-serif}</style>
          <main></main>`,
      });
    });
    await page.addInitScript(trackLabelMemory, true);
    await page.addInitScript(trackStorage, true);
    await page.goto('https://stress.test/');
    const run = await page.evaluate(traverse);
    return { viewport, buildSha: buildDigest(assets), ...run };
  } finally {
    await page.close();
  }
}
