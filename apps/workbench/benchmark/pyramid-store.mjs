import assert from 'node:assert/strict';
import { fsyncSync, readSync, writeSync } from 'node:fs';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { buildLayoutPyramid } from 'strategl/layout';

export const sampleInterval = 256;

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

function check(ref, limits, opening) {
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
export function writePyramid(file, graph, options, sample) {
  const { limits } = options;
  const offsets = new Float64Array(2 * (graph.containers.length + graph.nodes.length));
  const bytes = new Uint32Array(offsets.length);
  const records = new Uint32Array(offsets.length);
  let length = 0;
  let count = 0;
  let writeMs = 0;
  let firstEmitMs;
  const started = performance.now();
  let resumed = started;
  let remainingPacketsMs = 0;
  const root = buildLayoutPyramid(graph, options, (ref, buffer) => {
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
    check(ref, limits, false);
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
  const start = check(root, limits, true);
  const parts = {
    count,
    byteLength: distribution(bytes.slice(0, count)),
    recordCount: distribution(records.slice(0, count)),
  };
  assert.equal(parts.byteLength.total, length);
  assert(parts.byteLength.min > 0 && parts.recordCount.min > 0);
  const result = {
    root,
    start,
    parts,
    firstEmitMs,
    remainingPacketsMs,
    buildSerializeAndWriteMs,
    writeMs,
    flushMs,
  };

  function refFor(partId) {
    assert(Number.isInteger(partId) && partId >= 0 && partId < count);
    return {
      version: root.version,
      partId,
      byteLength: bytes[partId],
      recordCount: records[partId],
    };
  }

  function read(ref) {
    check(ref, limits, ref.partId === root.partId);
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

  return { result, read, refFor, offsetFor: (partId) => offsets[partId] };
}

export function measureBuild(report) {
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

  return sample;
}
