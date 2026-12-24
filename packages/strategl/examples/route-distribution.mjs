import assert from 'node:assert/strict';
import { createEdgeRouter, layoutGraph, openSnapshot, packScene } from 'strategl/layout';
import { generate, weights } from '../../../docs/adr/packing/fixture.mjs';

const [shape = 'balanced', mode = 'separated', size = '10000', profile = 'quality'] =
  process.argv.slice(2);
const n = Number(size);
assert(['balanced', 'deep', 'zipf', 'flat'].includes(shape));
assert(['separated', 'continuous', 'docked'].includes(mode));
assert(['quality', 'time', 'memory'].includes(profile));
assert(Number.isSafeInteger(n) && n >= 1024);
const seed = 9;
const stages = {};
const retained = [];
function sample() {
  if (profile !== 'memory') {
    return;
  }
  globalThis.gc();
  const { heapUsed, rss, external, arrayBuffers } = process.memoryUsage();
  return { heapUsed, rss, external, arrayBuffers };
}
function run(key, fn) {
  const before = performance.now();
  const value = fn();
  const ms = performance.now() - before;
  retained.push(value);
  stages[key] = { ms, memory: sample() };
  return value;
}

function quantiles(samples) {
  samples.sort((a, b) => a - b);
  return [0.5, 0.95, 0.99, 1].map((q) => samples[Math.ceil(q * samples.length) - 1]);
}

const initial = sample();
const graph = run('input', () => {
  const g = generate(shape, n, seed);
  // A synthetic direct block belongs to its logical parent.
  return {
    containers: g.tree
      .filter((f) => !f.block)
      .map((f) => ({ id: 'c' + f.id, parentId: f.parent ? 'c' + f.parent.id : null })),
    nodes: Array.from(g.owner, (owner, i) => {
      const f = g.tree[owner];
      return {
        id: 'n' + i,
        containerId: 'c' + (f.block ? f.parent.id : owner),
        footprint: [g.width[i], g.height[i]],
        heightEnvelope: g.z[i],
      };
    }),
    landmarks: [],
    edges: Array.from(g.target, (target, i) => ({
      id: 'e' + i,
      source: { entityId: 'n' + Math.floor(i / 3) },
      target: { entityId: 'n' + target },
      directed: true,
      weight: weights[i % 3],
    })),
  };
});
const layout = run('layout', () => layoutGraph(graph, { placementMode: () => mode }));
const router = run('router', () => createEdgeRouter(layout));
const report = { shape, mode, n, seed, profile, initial, stages };
const distance = (a, b) => Math.abs(a.u - b.u) + Math.abs(a.v - b.v);
if (profile === 'quality') {
  const group = () => ({ length: [], turns: [], sections: [], stretch: [], worst: null });
  const local = group();
  const cross = group();
  for (const [i, edge] of graph.edges.entries()) {
    const result = router.route(edge.id);
    assert.equal(result.status, 'routed', edge.id);
    const points = result.route.points;
    const source = graph.nodes[Math.floor(i / 3)];
    const target = graph.nodes[Number(edge.target.entityId.slice(1))];
    const data = source.containerId === target.containerId ? local : cross;
    let length = 0,
      sections = 0;
    for (let k = 1; k < points.length; k++) {
      const a = points[k - 1],
        b = points[k];
      const axis = a.u === b.u ? 'v' : 'u';
      length += distance(a, b);
      // This generator uses origin zero and 16-unit square chunks.
      sections +=
        Math.ceil(Math.max(a[axis], b[axis]) / 16) - Math.floor(Math.min(a[axis], b[axis]) / 16);
    }
    const direct = distance(points[0], points.at(-1));
    assert(direct > 0);
    const stretch = length / direct;
    data.length.push(length);
    data.turns.push(points.length - 2);
    data.sections.push(sections);
    data.stretch.push(stretch);
    if (!data.worst || stretch > data.worst.stretch) {
      data.worst = { id: edge.id, length, direct, stretch };
    }
  }
  for (const [key, data] of Object.entries({ local, cross })) {
    if (data.length.length) {
      report[key] = {
        edges: data.length.length,
        length: quantiles(data.length),
        turns: quantiles(data.turns),
        sections: quantiles(data.sections),
        stretch: quantiles(data.stretch),
        atLeastFour: data.stretch.filter((x) => x >= 4).length,
        worst: data.worst,
      };
    }
  }
} else {
  assert.equal(run('cold', () => router.route('e2')).status, 'routed');
  const count = Math.min(graph.edges.length, 12000);
  const samples = new Float64Array(count);
  let worst = 0,
    points = 0,
    world = 0;
  for (let i = -Math.min(2000, count); i < count; i++) {
    const index = Math.floor(((i < 0 ? i + count : i) * graph.edges.length) / count);
    const { id } = graph.edges[index];
    const start = performance.now();
    const result = router.route(id);
    const us = (performance.now() - start) * 1000;
    assert.equal(result.status, 'routed', id);
    if (i < 0) {
      continue;
    }
    samples[i] = us;
    if (us > worst) {
      worst = us;
      report.slowest = id;
    }
    points += result.route.points.length;
    const line = result.route.points;
    for (let k = 1; k < line.length; k++) {
      world += distance(line[k], line[k - 1]);
    }
  }
  report.requests = { count, points, world, us: quantiles(samples), memory: sample() };
  const snapshot = run('pack', () => packScene(layout));
  report.chunks = snapshot.chunks.length;
  run('open', () => openSnapshot(snapshot));
  report.peakKiB = process.resourceUsage().maxRSS;
}
console.log(JSON.stringify({ ...report, retained: retained.length }));
