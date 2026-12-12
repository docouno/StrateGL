// Run in the pinned Playwright image. Only the local experiment is served.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { once } from 'node:events';

const { chromium } = createRequire(new URL('../../../apps/workbench/package.json', import.meta.url))('@playwright/test');
const modules = ['fixture', 'layout', 'partition', 'pyramid'];
const server = createServer((req, res) => {
  if (req.url === '/') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Layout</title>');
  if (req.url === '/probe.mjs') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(`
    import { generate } from './fixture.mjs';
    import { layout } from './layout.mjs';
    import { serialize } from './pyramid.mjs';
    let graph, snapshot;
    onmessage = async ({ data: { step, shape, method } }) => {
      const t = performance.now();
      if (step === 'input') graph = generate(shape, 100000, 9);
      if (step === 'layout') layout(graph, method);
      if (step === 'serialize') snapshot = serialize(graph);
      if (step === 'hash') {
        const bytes = await crypto.subtle.digest('SHA-256', snapshot.buffer);
        postMessage({ bytes: snapshot.buffer.byteLength, output: new Uint8Array(bytes).toHex() });
      } else postMessage({ ms: performance.now() - t });
    };
    postMessage('ready');
  `);
  if (!modules.some(name => req.url === '/' + name + '.mjs')) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'text/javascript' })
    .end(readFileSync(new URL('.' + req.url, import.meta.url)));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');

async function probe(shape, method) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto('http://127.0.0.1:' + server.address().port);
    await page.evaluate(() => new Promise((resolve, reject) => {
      window.worker = new Worker('/probe.mjs', { type: 'module' });
      worker.onmessage = () => resolve();
      worker.onerror = event => reject(Error(event.message));
    }));
    const cdp = await browser.newBrowserCDPSession();
    const { targetInfos } = await cdp.send('Target.getTargets');
    const { targetId } = targetInfos.find(t => t.type === 'worker');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: false });
    let id = 0;
    async function measure() {
      const response = new Promise(resolve => {
        function receive(event) {
          const message = JSON.parse(event.message);
          if (event.sessionId !== sessionId || message.id !== id) return;
          cdp.off('Target.receivedMessageFromTarget', receive);
          resolve(message);
        }
        cdp.on('Target.receivedMessageFromTarget', receive);
      });
      await cdp.send('Target.sendMessageToTarget', { sessionId,
        message: JSON.stringify({ id: ++id, method: 'Runtime.getHeapUsage' }) });
      const data = await response;
      if (!data.result) throw Error(JSON.stringify(data));
      const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
      const renderers = processInfo.filter(p => p.type === 'renderer');
      const rssKiB = Math.max(...renderers.map(p => {
        const status = readFileSync('/proc/' + p.id + '/status', 'utf8');
        return Number(status.match(/VmHWM:\s+(\d+)/)[1]);
      }));
      return { ...data.result, rssKiB, renderers: renderers.length };
    }
    const samples = { ready: await measure() };
    for (const step of ['input', 'layout', 'serialize', 'hash']) {
      const result = await page.evaluate(data => new Promise((resolve, reject) => {
        worker.onmessage = event => resolve(event.data);
        worker.onerror = event => reject(Error(event.message));
        worker.postMessage(data);
      }), { step, shape, method });
      samples[step] = step === 'hash' ? result : { ...result, ...await measure() };
    }
    console.log(JSON.stringify({ browser: browser.version(), shape, method, samples }));
  } finally {
    await browser.close();
  }
}

try {
  for (const shape of ['balanced', 'zipf', 'deep']) {
    for (const method of ['shelf', 'slice']) await probe(shape, method);
  }
} finally {
  server.close();
}
