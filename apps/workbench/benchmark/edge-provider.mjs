import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readdirSync, readSync } from 'node:fs';
import { createServer } from 'node:http';
import process from 'node:process';
import { pyramidEdgeHeaderCost, pyramidEdgeReplyCost } from 'strategl/layout';
import { buildDigest } from './driver.ts';
import { decodeRow, readEdges, words } from './edge-index.mjs';
import { registerProvider } from './pyramid-provider.mjs';

const directory = process.argv[2];
const host = JSON.parse(readFileSync(directory + '/host.json', 'utf8'));
const { limits, version } = host;
const ranges = JSON.parse(readFileSync(directory + '/ranges.json', 'utf8'));
const parts = openSync(directory + '/parts.bin', 'r');
const rows = openSync(directory + '/rows.bin', 'r');
const index = {};
for (const name of ['direct', 'offsets', 'slots', 'prices']) {
  const data = readFileSync(directory + '/' + name + '.bin');
  assert.equal(data.byteLength, host.storage[name]);
  index[name] =
    name === 'prices' ? data : new Uint32Array(data.buffer, data.byteOffset, data.byteLength / 4);
}

// Only addresses and byte prices are resident. Read each admitted body on demand.
const scratch = new Uint32Array(words);
function readRow(position) {
  const n = scratch.byteLength;
  assert.equal(readSync(rows, scratch, 0, n, n * position), n);
  return decodeRow(scratch);
}

const files = new Map();
const dist = new URL('.', import.meta.resolve('strategl'));
for (const name of readdirSync(dist)) {
  if (name.endsWith('.mjs')) {
    files.set('/' + name, readFileSync(new URL(name, dist)));
  }
}
files.set('/edge-client.mjs', readFileSync(new URL('edge-client.mjs', import.meta.url)));
files.set(
  '/',
  Buffer.from(
    '<!doctype html><meta charset=utf-8><title>Map edge probe</title>' +
      '<script type="importmap">{"imports":{"strategl":"/index.mjs"}}</script>' +
      '<link rel="icon" href="data:,"><body style="margin:0"><main style="width:8px;height:8px"></main>',
  ),
);
const buildSha = buildDigest(
  new Map(
    [...files].map(([name, data]) => [name, createHash('sha256').update(data).digest('hex')]),
  ),
);

function record(totals, logical, n) {
  const { bytes, records } = logical;
  assert(bytes <= limits.maxBytes && records <= limits.maxRecords && n <= limits.maxBytes);
  // No content coding. The client independently checks the decoded length.
  for (const [key, value] of Object.entries({ bytes, records, body: n })) {
    const metric = (totals[key] ??= { sum: 0, max: 0 });
    metric.sum += value;
    metric.max = Math.max(metric.max, value);
  }
}
const traffic = { packets: [], edges: {}, descriptor: 0 };
function respond(response, body, type) {
  response.writeHead(200, {
    'content-length': body.length,
    'cache-control': 'no-store',
    'content-type': type,
  });
  response.end(body);
}
const server = createServer(async (request, response) => {
  const path = request.url;
  if (files.has(path)) {
    return respond(response, files.get(path), path === '/' ? 'text/html' : 'text/javascript');
  }
  if (path === '/root') {
    const descriptor = Buffer.from(JSON.stringify(host.pyramid.root));
    traffic.descriptor += descriptor.length;
    return respond(response, descriptor, 'application/json');
  }
  const packet = /^\/part\/(\d+)$/.exec(path);
  if (packet) {
    const partId = Number(packet[1]);
    const [offset, length, records] = ranges[partId];
    assert(length <= limits.maxBytes && records <= limits.maxRecords);
    const data = Buffer.allocUnsafe(length);
    assert.equal(readSync(parts, data, 0, length, offset), length);
    traffic.packets.push({ partId, length, records });
    return respond(response, data, 'application/octet-stream');
  }
  const match = /^\/edges\/(direct|missing|middle|scan|repeat)$/.exec(path);
  assert(match && request.method === 'POST', 'Unexpected request ' + path);
  const counters = (traffic.edges[match[1]] ??= {
    attempts: 0,
    byId: 0,
    ranges: 0,
    slots: 0,
    prices: 0,
    bodies: 0,
    request: {},
    response: {},
  });
  counters.attempts++;
  const length = Number(request.headers['content-length']);
  assert(length > 0 && length <= limits.maxBytes);
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks);
  assert.equal(data.length, length);
  const query = JSON.parse(data.toString('utf8'));
  assert.deepEqual(query.version, version);
  assert.deepEqual(query.limits, limits);
  record(counters.request, pyramidEdgeHeaderCost(query), length);
  const reply = readEdges(index, readRow, query, counters);
  const body = Buffer.from(JSON.stringify(reply));
  record(counters.response, pyramidEdgeReplyCost(reply), body.length);
  respond(response, body, 'application/json');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
registerProvider(
  {
    url: 'http://127.0.0.1:' + server.address().port,
    buildSha,
    control(command) {
      assert.equal(command, 'traffic');
      return traffic;
    },
    close() {
      server.close();
      server.closeAllConnections();
      closeSync(rows);
      closeSync(parts);
    },
  },
  {},
);
