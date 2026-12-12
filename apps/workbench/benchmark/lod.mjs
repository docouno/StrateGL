// Hardware-only experiment. Run in apps/workbench with an installed desktop Chrome.
import { createHash } from 'node:crypto';
import { cpus } from 'node:os';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { argv } from 'node:process';
import { chromium } from '@playwright/test';
import { buildDigest } from './driver.ts';

const dir = argv[2];
if (!dir) {
  throw new Error('Supply an output directory');
}
await mkdir(dir, { recursive: true });
const browser = await chromium.launch({
  channel: 'chrome',
  headless: false,
  args: ['--force-device-scale-factor=2', '--ozone-platform=x11'],
});
const failures = [];
const assets = new Map();
const report = {
  chrome: browser.version(),
  cpu: cpus()[0].model,
  started: new Date().toISOString(),
  cells: [],
};

async function measure({ look, method, pitch }) {
  const { backend, canvas, prepare, frame } = window.lod;
  prepare(look);
  const gl = canvas.getContext('webgl2');
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  if (!ext || !backend.gpuRenderer || /swiftshader|llvmpipe|software/i.test(backend.gpuRenderer)) {
    throw new Error('Hardware GPU and timer required');
  }
  const tick = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const gpu = [],
    intervals = [],
    queries = [];
  let previous,
    extent = 0,
    rows = 0,
    deferred = 0;
  gl.getParameter(ext.GPU_DISJOINT_EXT);
  for (let i = -24; i < 120; i++) {
    await tick();
    if (
      document.hidden ||
      devicePixelRatio !== 2 ||
      innerWidth < 1280 ||
      innerHeight < 720 ||
      canvas.clientWidth !== 1280 ||
      canvas.clientHeight !== 720 ||
      gl.drawingBufferWidth !== 2560 ||
      gl.drawingBufferHeight !== 1440
    ) {
      throw new Error('Invalid viewport');
    }
    const q = i >= 0 ? gl.createQuery() : null;
    const phase = (i * Math.PI) / 60;
    const { a, b, clip } = frame(
      pitch * (1 + 0.02 * Math.sin(phase)),
      202 + Math.sin(phase) * 5,
      110,
      look,
      method,
      0.5 + 0.48 * Math.sin(phase),
      () => {
        if (q) {
          gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
        }
      },
    );
    if (q) {
      gl.endQuery(ext.TIME_ELAPSED_EXT);
    }
    const now = performance.now();
    if (!clip) {
      throw new Error('Missing transition');
    }
    if (q) {
      queries.push(q);
      intervals.push(Math.round((now - previous) * 1000) / 1000);
      const w = Math.min(1280, clip.x + clip.width) - Math.max(0, clip.x);
      const h = Math.min(720, clip.y + clip.height) - Math.max(0, clip.y);
      extent += (w * h) / (1280 * 720);
      rows = Math.max(rows, a.instances + b.instances);
      deferred = Math.max(deferred, b.deferred);
    }
    previous = now;
  }
  for (
    let i = 0;
    i < 120 && !gl.getQueryParameter(queries.at(-1), gl.QUERY_RESULT_AVAILABLE);
    i++
  ) {
    await tick();
  }
  for (const q of queries) {
    if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) {
      throw new Error('Incomplete query');
    }
    const ns = gl.getQueryParameter(q, gl.QUERY_RESULT);
    if (!(ns > 0)) {
      throw new Error('Empty GPU time');
    }
    gpu.push(Math.round(ns / 1000) / 1000);
    gl.deleteQuery(q);
  }
  if (
    gl.getParameter(ext.GPU_DISJOINT_EXT) ||
    gl.getError() ||
    gl.isContextLost() ||
    gpu.length !== 120
  ) {
    throw new Error('Invalid GPU run');
  }
  function p95(samples) {
    return [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1];
  }
  return {
    renderer: backend.gpuRenderer,
    ...look,
    method,
    pitch,
    area: Math.round((extent / 120) * 1000) / 1000,
    rows,
    deferred,
    gpu95: p95(gpu),
    interval95: p95(intervals),
    gpu,
    intervals,
  };
}

try {
  const { gpu } = await (await browser.newBrowserCDPSession()).send('SystemInfo.getInfo');
  if (gpu.featureStatus.webgl !== 'enabled' || gpu.featureStatus.gpu_compositing !== 'enabled') {
    throw new Error('Hardware compositing required');
  }
  report.adapter = gpu.auxAttributes.glRenderer;
  const page = await browser.newPage({ viewport: null });
  page.on('pageerror', (error) => failures.push(error.message));
  await page.route('https://workbench.test/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/favicon.ico') {
      return route.fulfill({ status: 204 });
    }
    if (pathname !== '/' && !/^\/assets\/[\w.-]+$/.test(pathname)) {
      throw new Error(pathname);
    }
    const file = pathname === '/' ? '/index.html' : pathname;
    const body = await readFile(new URL('../dist' + file, import.meta.url));
    assets.set(file, createHash('sha256').update(body).digest('hex'));
    await route.fulfill({
      body,
      contentType: file.endsWith('html')
        ? 'text/html'
        : file.endsWith('js')
          ? 'text/javascript'
          : 'text/css',
    });
  });
  const session = await page.context().newCDPSession(page);
  const { windowId } = await session.send('Browser.getWindowForTarget');
  await session.send('Browser.setWindowBounds', {
    windowId,
    bounds: { windowState: 'fullscreen' },
  });
  await page.goto('https://workbench.test/?spike=lod&single');
  await page.addStyleTag({ content: 'main.lod-single{width:1280px;height:720px;margin:auto}' });
  await page.waitForFunction(
    () => window.lod?.backend.state === 'ready' && innerWidth >= 1280 && innerHeight >= 720,
    undefined,
    { timeout: 8000 },
  );
  report.viewport = await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]);
  report.buildSha = buildDigest(assets);
  const smoke = argv.includes('--smoke');
  const methods = ['bbox', 'full', 'bayer', 'swap'];
  for (const mode of ['isometric', 'plan']) {
    for (const skin of ['prisms', 'roofs']) {
      for (const format of ['blocks', 'tile']) {
        const look = { mode, skin, format, theme: mode === 'isometric' ? 'dark' : 'light' };
        if (smoke && (format !== 'blocks' || skin !== 'prisms' || mode !== 'isometric')) {
          continue;
        }
        for (const pitch of [0.345, 3]) {
          for (const method of methods) {
            const cell = await page.evaluate(measure, { look, method, pitch });
            if (failures.length) {
              throw new Error(failures.join(', '));
            }
            report.cells.push(cell);
            console.log(mode, skin, format, pitch, method, cell.area, cell.gpu95, cell.interval95);
            await writeFile(dir + '/timings.json', JSON.stringify(report) + '\n');
          }
          methods.push(methods.shift());
        }
      }
    }
  }
} finally {
  await browser.close();
}
