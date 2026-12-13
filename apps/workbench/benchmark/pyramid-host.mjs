import assert from 'node:assert/strict';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { getHeapStatistics } from 'node:v8';
import { buildLayoutPyramid, layoutGraph, openPyramidPart } from 'strategl/layout';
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

const sampleInterval = 8192;
const memory = (report.memory = {
  method:
    'Node process, byte samples at phase boundaries and per packet interval. RSS high-water mark in KiB on Linux.',
  sampleInterval,
  samples: 0,
  sampledMaxBytes: {},
  phases: {},
});

function sample(phase) {
  const values = process.memoryUsage();
  memory.samples++;
  for (const [key, value] of Object.entries(values)) {
    memory.sampledMaxBytes[key] = Math.max(value, memory.sampledMaxBytes[key] ?? 0);
  }
  memory.highWaterRssKiB = process.resourceUsage().maxRSS;
  if (phase) {
    memory.phases[phase] = { ...values, highWaterRssKiB: memory.highWaterRssKiB };
  }
}

function distribution(rows) {
  rows.sort();
  const percentile = (p) => rows[Math.ceil(p * rows.length) - 1];
  return {
    total: rows.reduce((a, b) => a + b, 0),
    min: rows[0],
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: rows.at(-1),
  };
}

// Read the wire directory independently to include index, padding and repeated
// rows in the accounting. No private builders or validators in this probe.
const sections = [
  'strings',
  'entries',
  'summaries',
  'fragments',
  'portals',
  'points',
  'leaves',
  'grids',
  'objects',
  'attributes',
  'ports',
  'cells',
  'runs',
  'indexRef',
  'sizes',
  'index',
];

function breakdown(buffer, ref) {
  const view = new DataView(buffer);
  assert.equal(view.getUint32(16, true), sections.length);
  const bytes = 56 + sections.length * 12;
  const rows = 1 + sections.length;
  const tables = { metadata: { byteLength: bytes, recordCount: rows } };
  let used = bytes;
  let records = rows;
  for (const [i, name] of sections.entries()) {
    const byteLength = view.getUint32(56 + i * 12 + 4, true);
    const recordCount = view.getUint32(56 + i * 12 + 8, true);
    tables[name] = { byteLength, recordCount };
    used += byteLength;
    records += recordCount;
  }
  assert(used <= buffer.byteLength);
  assert.equal(records, ref.recordCount);
  tables.padding = { byteLength: buffer.byteLength - used, recordCount: 0 };
  return tables;
}

function check(ref, opening) {
  // Five length-prefixed UTF-16LE strings and three Uint32 fields.
  const descriptor = opening
    ? Object.values(ref.version).reduce((n, value) => n + 4 + 2 * value.length, 12)
    : 0;
  const byteLength = ref.byteLength + descriptor;
  const recordCount = ref.recordCount + (opening ? 6 : 0);
  assert(byteLength <= limits.maxBytes && recordCount <= limits.maxRecords, 'Host budget exceeded');
  return { byteLength, recordCount };
}

// One temporary, append-only range store per version. Offsets and sizes never
// cross the host boundary. An emitted buffer can be released immediately.
function build(name, graph, version, file) {
  const offsets = new Float64Array(2 * (graph.containers.length + size));
  const bytes = new Uint32Array(offsets.length);
  const records = new Uint32Array(offsets.length);
  let length = 0;
  let count = 0;
  let writeMs = 0;
  let firstEmitMs;
  const started = performance.now();
  let resumed = started;
  let remainingPacketsMs = 0;
  const root = buildLayoutPyramid(graph, { limits, version }, (ref, buffer) => {
    // The first synchronous callback follows all placement and one encoded
    // packet. Subsequent intervals include summary reduction and serialization.
    const interval = performance.now() - resumed;
    if (count) {
      remainingPacketsMs += interval;
    } else {
      firstEmitMs = interval;
    }
    const { partId, byteLength, recordCount } = ref;
    assert.equal(bytes[partId], 0);
    assert.equal(buffer.byteLength, byteLength);
    check(ref, false);
    bytes[partId] = byteLength;
    records[partId] = recordCount;
    offsets[partId] = length;
    const before = performance.now();
    const data = new Uint8Array(buffer);
    for (let done = 0; done < byteLength;) {
      const n = writeSync(file, data, done, byteLength - done);
      assert(n > 0);
      done += n;
    }
    writeMs += performance.now() - before;
    length += byteLength;
    if (++count % sampleInterval === 0) {
      sample();
    }
    resumed = performance.now();
  });
  const buildSerializeAndWriteMs = performance.now() - started;
  const flushStart = performance.now();
  fsyncSync(file);
  const flushMs = performance.now() - flushStart;
  sample(name + 'Build');
  const start = check(root, true);
  const parts = {
    count,
    byteLength: distribution(bytes.slice(0, count)),
    recordCount: distribution(records.slice(0, count)),
  };
  assert.equal(parts.byteLength.total, length);
  assert(parts.byteLength.min > 0 && parts.recordCount.min > 0);
  const result = (report[name] = {
    root,
    start,
    parts,
    firstEmitMs,
    remainingPacketsMs,
    buildSerializeAndWriteMs,
    writeMs,
    flushMs,
  });
  save();

  function read(ref) {
    check(ref, ref === root);
    const { byteLength, partId } = ref;
    assert.equal(bytes[partId], byteLength);
    assert.equal(records[partId], ref.recordCount);
    const data = new Uint8Array(byteLength);
    for (let done = 0; done < byteLength;) {
      const n = readSync(file, data, done, byteLength - done, offsets[partId] + done);
      assert(n > 0);
      done += n;
    }
    return data.buffer;
  }

  return function verify(audit) {
    const before = performance.now();
    const buffer = read(root);
    result.rootReadMs = performance.now() - before;
    result.sections = breakdown(buffer, root);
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
