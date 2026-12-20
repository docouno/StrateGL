import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { buildDigest, engineModules } from './driver.ts';

const shell =
  '<!doctype html><meta charset=utf-8><title>Precomputed map</title>' +
  '<script type="importmap">{"imports":{"strategl/start":"/start.mjs"}}</script>' +
  '<link rel="icon" href="data:,"><body style="margin:0"><main style="width:1280px;height:720px"></main>';

// Preload a bounded pair of responses for each edition. Disk I/O never runs
// in the request handler. The measured transfer uses ordinary loopback HTTP.
async function startServer(dir, host) {
  const { maxBytes, maxRecords } = host.limits;
  const files = new Map([
    ['/client.mjs', await readFile(new URL('pyramid-client.mjs', import.meta.url))],
  ]);
  const dist = new URL('.', import.meta.resolve('strategl'));
  for (const name of await readdir(dist)) {
    if (name.endsWith('.mjs')) {
      files.set('/' + name, await readFile(new URL(name, dist)));
    }
  }
  // Template contents are inert until the measured opening starts.
  const read = (name) => files.get('/' + name).toString('utf8');
  const modules = engineModules(read, 'start.mjs');
  for (const name of engineModules(read)) {
    if (name !== 'index.mjs') {
      modules.add(name);
    }
  }
  const links = Array.from(modules, (name) => '<link rel="modulepreload" href="/' + name + '">');
  files.set('/', Buffer.from(shell + '<template>' + links.join('') + '</template>'));
  const hashes = new Map(
    [...files].map(([path, body]) => [path, createHash('sha256').update(body).digest('hex')]),
  );
  const buildSha = buildDigest(hashes);
  hashes.delete('/');
  hashes.delete('/client.mjs');
  const modulesSha = buildDigest(hashes);
  const io = {};
  let originals = 0;
  for (const phase of ['initial', 'replacement']) {
    const { root, start } = host[phase];
    assert.ok(start.byteLength <= maxBytes && start.recordCount <= maxRecords);
    const ref = Buffer.from(JSON.stringify(root), 'utf8');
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
    const isRef = path.endsWith('/ref');
    if (!module && path !== '/') {
      requests.push({ path, bytes: body?.length ?? 0 });
    }
    response.writeHead(body ? 200 : 404, {
      'content-type': module
        ? 'text/javascript'
        : path === '/'
          ? 'text/html'
          : isRef
            ? 'application/json'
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
    modulesSha,
    io,
    originals,
    requests,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

if (process.argv[2] === '--serve') {
  const dir = process.argv[3];
  const host = JSON.parse(await readFile(dir + '/host.json', 'utf8'));
  const server = await startServer(dir, host);
  registerProvider(server, { io: server.io, originals: server.originals });
}

export function registerProvider(server, properties) {
  process.on('message', (message) => {
    if (message.type === 'sample') {
      process.send({
        id: message.id,
        memoryUsage: process.memoryUsage(),
        highWaterRssKiB: process.resourceUsage().maxRSS,
      });
    } else if (message.type === 'resetRequests') {
      server.requests.length = 0;
      process.send({ id: message.id });
    } else if (message.type === 'getRequests') {
      process.send({ id: message.id, requests: [...server.requests] });
    } else if (message.type === 'control') {
      const result = server.control(message.command, message.partId);
      process.send({ id: message.id, result });
    } else if (message.type === 'close') {
      server.close();
      process.send({ id: message.id }, () => process.exit(0));
    }
  });
  process.send({
    type: 'ready',
    url: server.url,
    buildSha: server.buildSha,
    modulesSha: server.modulesSha,
    ...properties,
  });
}

// Run the HTTP provider in its own Node process so provider heap/RSS samples
// never include Playwright or the benchmark runner.
export async function serve(dir, host) {
  const { provider } = await startProvider(import.meta.url, ['--serve', dir]);
  return {
    ...provider,
    async copyRoot(phase) {
      const bytes = await readFile(dir + '/' + phase + '.bin');
      assert.equal(bytes.length, host[phase].root.byteLength);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);
    },
  };
}

export async function startProvider(url, args, options) {
  const child = fork(fileURLToPath(url), args, options);
  const pending = new Map();
  let nextId = 1;
  const ready = Promise.withResolvers();

  child.on('message', (message) => {
    if (message.type === 'ready') {
      ready.resolve(message);
      return;
    }
    const resolver = pending.get(message.id);
    if (resolver) {
      pending.delete(message.id);
      resolver.resolve(message);
    }
  });
  child.on('exit', (code, signal) => {
    const error = new Error(`Provider exited unexpectedly (code=${code}, signal=${signal})`);
    ready.reject(error);
    for (const resolver of pending.values()) {
      resolver.reject(error);
    }
    pending.clear();
  });

  async function ask(type, payload) {
    if (!child.connected) {
      throw new Error('Provider disconnected');
    }
    const id = nextId++;
    const deferred = Promise.withResolvers();
    pending.set(id, deferred);
    child.send({ type, id, ...payload });
    return deferred.promise;
  }

  const info = await ready.promise;
  const provider = {
    ...info,
    async sampleMemory() {
      const { memoryUsage, highWaterRssKiB } = await ask('sample');
      return { memoryUsage, highWaterRssKiB };
    },
    async resetRequests() {
      await ask('resetRequests');
    },
    async getRequests() {
      return (await ask('getRequests')).requests;
    },
    async close() {
      if (child.connected) {
        await ask('close').catch(() => {});
      }
      if (child.exitCode === null) {
        child.kill();
      }
    },
  };
  return { provider, control: (command, partId) => ask('control', { command, partId }) };
}
