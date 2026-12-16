import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import process from 'node:process';
import { buildDigest } from './driver.ts';
import { coverageTree } from './navigation-metrics-coverage.mjs';
import { prepareMaps } from './navigation-provider-data.mjs';
import { registerProvider, startProvider } from './pyramid-provider.mjs';

const types = new Map([
  ['html', 'text/html'],
  ['js', 'text/javascript'],
  ['css', 'text/css'],
  ['svg', 'image/svg+xml'],
  ['woff2', 'font/woff2'],
]);

// Retain the production Workbench shell and exactly one small descriptor per
// edition. The static example's parts and ID index never serve as a fallback.
async function workbench(host) {
  const files = new Map();
  const hashes = new Map();
  for (const name of await readdir('dist', { recursive: true })) {
    const type = types.get(name.split('.').at(-1));
    if (!type) {
      continue;
    }
    const body = await readFile('dist/' + name);
    files.set('/' + name, { body, type });
    hashes.set(name, createHash('sha256').update(body).digest('hex'));
  }
  const html = files.get('/index.html').body.toString();
  const marker = /(<script id="precomputed-root" type="application\/json">)[^<]*(<\/script>)/;
  assert(marker.test(html), 'Missing Workbench map descriptor');
  function page(edition) {
    const text = html.replace(
      marker,
      (_, start, end) => start + JSON.stringify(host[edition].profile) + end,
    );
    return { body: Buffer.from(text), type: 'text/html' };
  }
  files.set('/', page('initial'));
  files.set('/index.html', files.get('/'));
  if (host.regrouped) {
    files.set('/regrouped', page('regrouped'));
  }
  return { files, buildSha: buildDigest(hashes) };
}

function locate(map, id, limits) {
  const { version } = map.store.result.root;
  const terminal = map.locations.get(id);
  const known = terminal !== undefined;
  const byteLength = known
    ? [id, ...Object.values(version)].reduce((n, s) => n + 4 + 2 * s.length, 4)
    : 4;
  const recordCount = known ? 7 : 1;
  assert(byteLength <= limits.maxBytes && recordCount <= limits.maxRecords);
  const body = Buffer.from(JSON.stringify(known ? { version, id, terminal } : null));
  assert(body.length <= limits.maxBytes);
  return { byteLength, recordCount, body };
}

function respond(response, status, body = Buffer.alloc(0), type = 'application/octet-stream') {
  response.writeHead(status, {
    'content-length': body.length,
    'cache-control': 'no-store',
    'content-type': type,
  });
  response.end(body);
}

async function listen(host, maps) {
  const { files, buildSha } = await workbench(host);
  const requests = [];
  const held = new Map();
  const failNext = new Set();
  const failed = new Set();
  let seq = 0;
  const server = createServer((request, response) => {
    const startedMs = performance.now();
    const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1');
    const page = pathname === '/' && searchParams.get('regroup') === '1' ? '/regrouped' : pathname;
    const asset = files.get(page);
    if (asset) {
      return respond(response, 200, asset.body, asset.type);
    }

    if (/^\/maps\/[^/]+\/edges\//.test(pathname)) {
      requests.push({ seq: ++seq, operation: 'edges', status: 'unexpected', pathname });
      return respond(response, 400);
    }
    const path = /^\/maps\/(initial|regrouped)\/(?:(\d+)\.bin|location\/([^/]+)\.json)$/.exec(
      pathname,
    );
    if (!path || !maps[path[1]]) {
      return respond(response, 404);
    }
    const [, edition, number, encoded] = path;
    const map = maps[edition];
    const partId = number === undefined ? null : Number(number);
    if (partId !== null && partId >= map.store.result.parts.count) {
      return respond(response, 404);
    }
    let id = null;
    if (encoded) {
      try {
        id = decodeURIComponent(encoded);
      } catch {
        return respond(response, 400);
      }
      if (4 + 2 * id.length > host.limits.maxBytes) {
        return respond(response, 413);
      }
    }
    const record = {
      seq: ++seq,
      edition,
      operation: id === null ? 'part' : 'locate',
      partId,
      id,
      startedMs,
      elapsedMs: null,
      status: 'pending',
      retry: failed.delete(pathname),
      byteLength: 0,
      recordCount: 0,
      transportBytes: 0,
    };
    requests.push(record);
    const waiting = held.get(partId);
    response.once('close', () => {
      waiting?.delete(sendPart);
      if (!response.writableFinished) {
        record.status = 'aborted';
        record.elapsedMs = performance.now() - startedMs;
      }
    });
    response.once('finish', () => {
      record.status = response.statusCode === 200 ? 'sent' : 'failed';
      record.elapsedMs = performance.now() - startedMs;
      if (record.status === 'failed') {
        failed.add(pathname);
      }
    });

    if (id !== null) {
      const { byteLength, recordCount, body } = locate(map, id, host.limits);
      Object.assign(record, { byteLength, recordCount, transportBytes: body.length });
      return respond(response, 200, body, 'application/json');
    }

    const ref = map.store.refFor(partId);
    Object.assign(record, map.describe(partId), {
      byteLength: ref.byteLength,
      recordCount: ref.recordCount,
    });
    function sendPart() {
      if (response.destroyed) {
        return;
      }
      if (failNext.delete(partId)) {
        return respond(response, 503);
      }
      const body = Buffer.from(map.store.read(ref));
      record.transportBytes = body.length;
      respond(response, 200, body);
    }
    if (waiting) {
      waiting.add(sendPart);
    } else {
      sendPart();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    requests,
    buildSha,
    url: 'http://127.0.0.1:' + server.address().port,
    control(command, partId) {
      if (command === 'coverage') {
        return Object.fromEntries(
          Object.entries(maps).map(([edition, map]) => [
            edition,
            coverageTree(
              map.store,
              host.limits,
              requests.filter((r) => r.edition === edition),
            ),
          ]),
        );
      } else if (command === 'hold') {
        if (!held.has(partId)) {
          held.set(partId, new Set());
        }
      } else if (command === 'release') {
        const waiting = held.get(partId);
        held.delete(partId);
        if (waiting) {
          for (const send of waiting) {
            send();
          }
        }
      } else {
        assert.equal(command, 'fail');
        failNext.add(partId);
      }
    },
    close() {
      server.close();
      server.closeAllConnections();
      for (const map of Object.values(maps)) {
        map.close();
      }
    },
  };
}

if (process.argv[2] === '--navigate') {
  const [, , , directory, shape, size] = process.argv;
  const { maps, host } = prepareMaps(directory, shape, Number(size));
  registerProvider(await listen(host, maps), { host });
}

export async function serveNavigation(directory, shape, size) {
  const { provider, control } = await startProvider(
    import.meta.url,
    ['--navigate', directory, shape, String(size)],
    { execArgv: ['--max-old-space-size=5632', '--expose-gc'] },
  );
  return {
    ...provider,
    coverage: async () => (await control('coverage')).result,
    hold: (partId) => control('hold', partId),
    release: (partId) => control('release', partId),
    fail: (partId) => control('fail', partId),
  };
}
