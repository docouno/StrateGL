import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { deserialize } from 'node:v8';
import { openPyramidPart } from 'strategl/layout';
import { buildIndex, pageSize } from './edge-index.mjs';
import { fixture } from './pyramid-host-fixture.mjs';
import { measureBuild, writePyramid } from './pyramid-store.mjs';

const [, , directory, shape] = process.argv;
const balanced = shape === 'balanced';
const size = 1_000_000;
const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const cache = { maxBytes: 33_554_432, maxRecords: 1_048_576 };
const version = { source: shape, view: 'prisms', access: 'all', layout: 'grid', data: '9' };
const report = { shape, size, seed: 9, limits, cache, version, maxInstances: 32_000, pageSize };
const sample = measureBuild(report);

function input() {
  if (!balanced) {
    assert.equal(shape, 'star');
    return fixture(shape, size, report.seed);
  }
  // The study process supplied the original columns, including unmodified heights.
  const g = deserialize(readFileSync(directory + '/../input.bin'));
  const hash = createHash('sha256').update(JSON.stringify(g.tree));
  for (const column of [g.owner, g.target, g.width, g.height, g.z]) {
    hash.update(column);
  }
  report.inputSha = hash.digest('hex');
  assert.equal(report.inputSha, 'c45ecaa14ad52fb6ec8e08d6adc88cc12173d87d36b26c2e666762604f9b66ca');
  assert.equal(g.tree.length, 4681);
  assert.equal(g.n, size);
  const containers = g.tree.map(([parent], i) => ({
    id: 'c' + i,
    parentId: parent === undefined ? null : 'c' + parent,
  }));
  const nodes = Array.from(g.owner, (owner, i) => ({
    id: 'n' + i,
    containerId: containers[owner].id,
    footprint: [g.width[i], g.height[i]],
    heightEnvelope: g.z[i],
  }));
  const ends = nodes.map(({ id }) => ({ entityId: id }));
  const edges = Array.from(g.target, (target, i) => ({
    id: 'e' + i,
    source: ends[Math.floor(i / 3)],
    target: ends[target],
    directed: true,
    weight: g.weights[i % 3],
  }));
  return { containers, nodes, edges, landmarks: [] };
}

// Independent, sequential traversal of the graph before the index exists.
// Hash a fixed-size window at a time so the browser needs no copy of the list.
function oracle(graph, terminals) {
  const window = [];
  let digest = '',
    count = 0,
    last,
    middle;
  function flush() {
    digest = createHash('sha256')
      .update(digest + JSON.stringify(window))
      .digest('hex');
    window.length = 0;
  }
  const endpoint = ({ entityId }) => ({ entityId, terminal: terminals[Number(entityId.slice(1))] });
  for (const edge of graph.edges) {
    if (edge.source.entityId !== 'n0' && edge.target.entityId !== 'n0') {
      continue;
    }
    const { id, directed } = edge;
    const source = endpoint(edge.source),
      target = endpoint(edge.target);
    last = { id, directed, source, target };
    if (id === 'e500000') {
      middle = last;
    }
    window.push([
      id,
      directed,
      source.entityId,
      source.terminal,
      null,
      target.entityId,
      target.terminal,
      null,
    ]);
    count++;
    if (window.length === pageSize) {
      flush();
    }
  }
  if (window.length) {
    flush();
  }
  assert.equal(count, balanced ? 199652 : 999999);
  assert.deepEqual(
    [last.id, last.source.entityId, last.target.entityId],
    balanced ? ['e2999990', 'n999996', 'n0'] : ['e999999', 'n0', 'n1'],
  );
  if (!balanced) {
    assert.equal(middle.target.entityId, 'n500000');
  }
  return { count, digest, last, middle, pages: Math.ceil(count / pageSize) };
}

function pathToTarget(store, row) {
  const { root } = store.result;
  let part = openPyramidPart(store.read(root), { kind: 'root', ref: root }, limits);
  const { u, v, spanU, spanV } = part.summary.fragment;
  report.overview = {
    centerU: u + spanU / 2,
    centerV: v + spanV / 2,
    rootExtent: part.summary.extent,
    childExtents: part.children.map((p) => p.summary.extent),
  };
  const path = [];
  while (part.childCount) {
    const entry = part.children.find(
      (p) => p.firstTerminal <= row.terminal && row.terminal < p.endTerminal,
    );
    assert(entry);
    path.push({ id: entry.summary.id, partId: entry.ref.partId });
    part = openPyramidPart(store.read(entry.ref), { kind: 'child', entry }, limits);
  }
  assert(part.objects.some((o) => o.id === row.entityId));
  if (balanced) {
    assert.deepEqual(
      path.map((p) => p.id),
      ['c1', 'c2', 'c3', 'c4'],
    );
  }
  return path;
}

mkdirSync(directory);
sample('start');
const start = performance.now();
const graph = input();
report.generateMs = performance.now() - start;
report.edges = graph.edges.length;
assert.equal(report.edges, balanced ? 3_000_000 : 999_999);
sample('generated');
const terminals = new Uint32Array(size).fill(0xffffffff);
const file = openSync(directory + '/parts.bin', 'wx+');
try {
  const store = writePyramid(
    file,
    graph,
    {
      limits,
      version,
      onLocation(id, terminal) {
        if (id.startsWith('n')) {
          terminals[Number(id.slice(1))] = terminal;
        }
      },
    },
    sample,
  );
  assert(!terminals.includes(0xffffffff));
  report.pyramid = store.result;
  const ranges = Array.from({ length: store.result.parts.count }, (_, i) => {
    const { byteLength, recordCount } = store.refFor(i);
    return [store.offsetFor(i), byteLength, recordCount];
  });
  writeFileSync(directory + '/ranges.json', JSON.stringify(ranges));
  sample('pyramid');
  const begin = performance.now();
  report.oracle = oracle(graph, terminals);
  report.targetPath = pathToTarget(
    store,
    balanced ? report.oracle.last.target : report.oracle.middle.target,
  );
  report.referenceMs = performance.now() - begin;
  sample('reference');
} finally {
  closeSync(file);
}
const indexStart = performance.now();
const index = buildIndex(graph.edges, terminals);
report.storage = {};
for (const [name, column] of Object.entries(index)) {
  writeFileSync(directory + '/' + name + '.bin', column);
  report.storage[name] = column.byteLength;
}
report.indexAndWriteMs = performance.now() - indexStart;
sample('complete');
report.elapsedMs = performance.now() - start;
writeFileSync(directory + '/host.json', JSON.stringify(report, null, 2) + '\n');
console.log(
  shape,
  report.edges,
  'edges,',
  report.oracle.pages,
  'pages,',
  report.memory.highWaterRssKiB,
  'KiB build peak',
);
