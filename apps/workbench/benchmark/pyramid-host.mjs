import assert from 'node:assert/strict';
import { closeSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { getHeapStatistics } from 'node:v8';
import { layoutGraph, openPyramidPart } from 'strategl/layout';
import { measureBuild, sampleInterval, writePyramid } from './pyramid-store.mjs';
import { fixture } from './pyramid-host-fixture.mjs';
import { reference } from './pyramid-host-reference.mjs';

const [, , directory, shape, rawSize] = process.argv;
const size = Number(rawSize);
const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const version = {
  source: shape.padEnd(9, '-') + '-' + size,
  view: 'prisms',
  access: 'all',
  layout: 'grid',
  data: '1',
};

const report = {
  limits,
  maxInstances: 32_000,
  shape,
  size,
  version,
  seed: 9,
  node: process.version,
  heapLimitBytes: getHeapStatistics().heap_size_limit,
};
mkdirSync(directory, { recursive: true });
function save() {
  writeFileSync(join(directory, 'host.json'), JSON.stringify(report, null, 2) + '\n');
}
save(); // Record the limits before generation or any read.

const sample = measureBuild(report);

function build(name, graph, version, file) {
  const { result, read } = writePyramid(file, graph, { limits, version }, sample);
  const {
    root,
    start,
    parts: { count },
  } = result;
  sample(name + 'Build');
  report[name] = result;
  save();

  return function verify(audit) {
    const before = performance.now();
    const buffer = read(root);
    result.rootReadMs = performance.now() - before;
    writeFileSync(join(directory, name + '.bin'), new Uint8Array(buffer));
    const expected = { kind: 'root', ref: root };
    assert.throws(
      () =>
        openPyramidPart(buffer.slice(0), expected, { ...limits, maxBytes: start.byteLength - 1 }),
      /maxBytes/,
    );
    assert.throws(
      () =>
        openPyramidPart(buffer.slice(0), expected, {
          ...limits,
          maxRecords: start.recordCount - 1,
        }),
      /maxRecords/,
    );
    const begin = performance.now();
    const part = openPyramidPart(buffer, expected, limits);
    result.index = { ...part.index };
    let reads = 0;
    function child(entry) {
      if (++reads % sampleInterval === 0) {
        sample();
      }
      return openPyramidPart(read(entry.ref), { kind: 'child', entry }, limits);
    }
    Object.assign(result, audit(part, child, graph.nodes, count, name === 'replacement'));
    result.auditMs = performance.now() - begin;
    sample(name + 'Audit');
    save();
  };
}

function publish(name, graph, version) {
  const path = join(directory, 'spool');
  const file = openSync(path, 'wx+');
  try {
    // On Linux the descriptor stays usable. Even abrupt termination releases
    // the archive, and at most one publication occupies temporary disk space.
    unlinkSync(path);
    const verify = build(name, graph, version, file);
    globalThis.gc();

    // The local oracle always uses the initial attributes. Recreate it after
    // each build to avoid retaining either scene during precomputation.
    const start = performance.now();
    const layout = layoutGraph(original);
    report[name].localPlacementMs = performance.now() - start;
    sample(name + 'Placement');
    const audit = reference(layout);
    globalThis.gc();
    verify(audit);
  } finally {
    closeSync(file);
  }
}

sample('start');
const begin = performance.now();
const original = fixture(shape, size, report.seed);
report.generateMs = performance.now() - begin;
report.edges = original.edges.length;
sample('generated');
publish('initial', original, version);
globalThis.gc();

const first = original.nodes[0];
const changed = { ...original, nodes: original.nodes.slice() };
changed.nodes[0] = { ...first, attributes: { ...first.attributes, metric: 0 } };
publish('replacement', changed, { ...version, data: '2' });
sample('complete');
save();
