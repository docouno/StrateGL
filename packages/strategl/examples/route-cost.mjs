import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { release } from 'node:os';
import { createEdgeRouter, layoutGraph } from 'strategl/layout';

function fixture(series, size) {
  const containers = [{ id: 'root', parentId: null }];
  const nodes = [];
  const edges = [];
  function connect(id, from, to) {
    edges.push({ id, source: { entityId: from }, target: { entityId: to }, directed: true });
  }
  const depth = series === 'depth' || series === 'unary' ? size : 1;
  const ancestor = series === 'unrelated' ? 'common' : 'root';
  if (series === 'unrelated') {
    containers.push({ id: ancestor, parentId: 'root' }, { id: 'other', parentId: 'root' });
  }
  for (const id of ['a', 'b']) {
    let parentId = ancestor;
    for (let i = 0; i < depth; i++) {
      if (i > 0 && series === 'depth') {
        containers.push({ id: 'side' + id + i, parentId });
      }
      containers.push({ id: id + i, parentId });
      parentId = id + i;
    }
    nodes.push({ id, containerId: parentId });
  }
  connect('ab', 'a', 'b');
  connect('ba', 'b', 'a');
  for (let i = 0; i < size; i++) {
    if (series === 'unrelated') {
      nodes.push({ id: 'n' + i, containerId: 'other' });
      connect('e' + i, 'n' + i, 'n' + ((i + 1) % size));
    } else if (series === 'siblings') {
      containers.push({ id: 's' + i, parentId: ancestor });
    } else if (series === 'degree') {
      connect('e' + i, 'a', 'b');
    }
  }
  return { containers, nodes, landmarks: [], edges };
}

function consume(result) {
  let sum = 0;
  for (const p of result.route.points) {
    sum += p.u + p.v;
  }
  return sum;
}

function batches(get, batchSize) {
  const samples = [];
  let checksum = 0;
  for (let batch = -20; batch < 80; batch++) {
    const start = performance.now();
    for (let i = 0; i < batchSize; i++) {
      checksum += consume(get(i % 2 === 0 ? 'ab' : 'ba'));
    }
    if (batch >= 0) {
      samples.push(((performance.now() - start) * 1000) / batchSize);
    }
  }
  samples.sort((a, b) => a - b);
  return { medianUs: (samples[39] + samples[40]) / 2, p95Us: samples[75], checksum };
}

// Inspect the exact physical chain lengths outside the timed region. No mixed blocks here.
function links({ scene }) {
  const fragments = new Map(scene.fragments.map((f) => [f.logicalContainerId, f]));
  let total = 0;
  let zero = 0;
  let a = fragments.get(scene.nodes[0].containerId);
  let b = fragments.get(scene.nodes[1].containerId);
  function up(f) {
    const parent = fragments.get(f.spatialHostId);
    total++;
    if (f.u === parent.u && f.v === parent.v) {
      zero++;
    }
    return parent;
  }
  while (a !== b) {
    a = up(a);
    b = up(b);
  }
  return { total, zero };
}

function cell(series, size) {
  const memory = {};
  const ms = {};
  function sample(name) {
    globalThis.gc?.();
    memory[name] = process.memoryUsage();
  }
  function stage(name, run) {
    const start = performance.now();
    const result = run();
    ms[name] = performance.now() - start;
    sample(name);
    return result;
  }

  sample('base');
  const graph = stage('input', () => fixture(series, size));
  const placed = stage('layout', () => layoutGraph(graph));
  const router = stage('router', () => createEdgeRouter(placed));
  stage('first', () => consume(router.route('ab')));
  const batchSize =
    series === 'unary' ? 4 : series === 'depth' ? Math.max(8, Math.ceil(512 / size)) : 512;
  const warm = batches((id) => router.route(id), batchSize);
  sample('warm');
  const maxRSSKiB = process.resourceUsage().maxRSS;

  // Keep the input, layout and router live across samples. Measure result consumption separately.
  const counts = {
    containers: graph.containers.length,
    nodes: graph.nodes.length,
    edges: graph.edges.length,
    links: links(placed),
  };
  const pair = { ab: router.route('ab'), ba: router.route('ba') };
  const points = pair.ab.route.points;
  assert.deepEqual(pair.ba.route.points, points.toReversed());
  const relative = points.map((p) => [p.u - points[0].u, p.v - points[0].v]);
  const read = batches((id) => pair[id], batchSize);
  assert.equal(warm.checksum, read.checksum);
  console.log(JSON.stringify({ counts, relative, batchSize, ms, warm, read, memory, maxRSSKiB }));
}

const matrixSizes = {
  depth: [1, 8, 64, 512],
  unary: [20_000],
  unrelated: [0, 1_000, 10_000, 100_000],
  siblings: [100_000],
  degree: [100_000],
};

function matrix() {
  console.log(
    JSON.stringify({
      node: process.version,
      os: process.platform,
      arch: process.arch,
      release: release(),
    }),
  );
  let baseline;
  for (const [series, sizes] of Object.entries(matrixSizes)) {
    for (const size of sizes) {
      function run(...flags) {
        return JSON.parse(
          execFileSync(process.execPath, [...flags, import.meta.filename, series, String(size)], {
            encoding: 'utf8',
          }),
        );
      }
      const { counts, relative, batchSize, ms, warm, read, memory, maxRSSKiB } = run();
      const live = run('--expose-gc');
      assert.deepEqual(live.relative, relative);
      assert.deepEqual(live.counts, counts);
      if (series === 'unrelated') {
        baseline ??= relative;
        assert.deepEqual(relative, baseline);
      }
      console.log(
        JSON.stringify({
          series,
          size,
          counts,
          points: relative.length,
          batchSize,
          ms,
          warm,
          read,
          memory,
          maxRSSKiB,
          live: live.memory,
        }),
      );
    }
  }
}

if (process.argv.length === 2) {
  matrix();
} else {
  const [, , series, rawSize] = process.argv;
  const size = Number(rawSize);
  assert(
    process.argv.length === 4 && Object.hasOwn(matrixSizes, series),
    'Expected a series and size',
  );
  assert(
    rawSize.trim() && Number.isSafeInteger(size) && size >= (series === 'unrelated' ? 0 : 1),
    'Expected a positive integer size (zero is allowed for unrelated)',
  );
  cell(series, size);
}
