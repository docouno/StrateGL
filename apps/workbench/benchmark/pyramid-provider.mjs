import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { buildDigest } from './driver.ts';

const shell =
  '<!doctype html><meta charset=utf-8><title>Precomputed map</title>' +
  '<script type="importmap">{"imports":{"strategl":"/index.mjs"}}</script>' +
  '<link rel="icon" href="data:,"><body style="margin:0"><main style="width:1280px;height:720px"></main>';

function descriptor({ version, partId, byteLength, recordCount }) {
  const values = [version.source, version.view, version.data, version.access, version.layout];
  const bytes = Buffer.alloc(32 + 2 * values.reduce((n, value) => n + value.length, 0));
  let offset = 0;
  for (const value of values) {
    offset = bytes.writeUInt32LE(value.length, offset);
    offset += bytes.write(value, offset, 'utf16le');
  }
  for (const n of [partId, byteLength, recordCount]) {
    offset = bytes.writeUInt32LE(n, offset);
  }
  assert.equal(offset, bytes.length);
  return bytes;
}

// Preload a bounded pair of responses for each edition. Disk I/O never runs
// in the request handler. The measured transfer uses ordinary loopback HTTP.
export async function serve(dir, host) {
  const { maxBytes, maxRecords } = host.limits;
  const files = new Map([
    ['/', Buffer.from(shell)],
    ['/client.mjs', await readFile(new URL('pyramid-client.mjs', import.meta.url))],
  ]);
  const dist = new URL('.', import.meta.resolve('strategl'));
  for (const name of await readdir(dist)) {
    if (name.endsWith('.mjs')) {
      files.set('/' + name, await readFile(new URL(name, dist)));
    }
  }
  const buildSha = buildDigest(
    new Map(
      [...files].map(([path, body]) => [path, createHash('sha256').update(body).digest('hex')]),
    ),
  );
  const io = {};
  let originals = 0;
  for (const phase of ['initial', 'replacement']) {
    const { root, start } = host[phase];
    assert.ok(start.byteLength <= maxBytes && start.recordCount <= maxRecords);
    const ref = descriptor(root);
    assert.equal(start.byteLength, ref.length + root.byteLength);
    assert.equal(start.recordCount, 6 + root.recordCount);
    const path = dir + '/' + phase + '.bin';
    const begin = performance.now();
    assert.equal((await stat(path)).size, root.byteLength);
    const packet = await readFile(path);
    io[phase] = {
      readMs: performance.now() - begin,
      bytes: packet.length,
      descriptorBytes: ref.length,
    };
    assert.equal(packet.length, root.byteLength);
    originals += packet.length + ref.length;
    files.set('/' + phase + '/ref', ref);
    files.set('/' + phase + '/' + root.partId, packet);
  }
  const requests = [];
  const server = createServer((request, response) => {
    const path = request.url;
    const body = files.get(path);
    const module = path.endsWith('.mjs');
    if (!module && path !== '/') {
      requests.push({ path, bytes: body?.length ?? 0 });
    }
    response.writeHead(body ? 200 : 404, {
      'content-type': module
        ? 'text/javascript'
        : path === '/'
          ? 'text/html'
          : 'application/octet-stream',
      'content-length': body?.length ?? 0,
      'cache-control': 'no-store',
    });
    response.end(body);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    buildSha,
    io,
    originals,
    requests,
    copyRoot(phase) {
      const bytes = files.get('/' + phase + '/' + host[phase].root.partId);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
