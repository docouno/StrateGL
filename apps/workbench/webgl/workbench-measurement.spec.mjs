import { EventEmitter } from 'node:events';
import { Buffer } from 'node:buffer';
import { writeFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';
import {
  finishTrace,
  guardDisplay,
  measurementDpr,
  preparePage,
} from '../benchmark/m1-browser.mjs';
import {
  checkMemoryReplay,
  checkMapPresentation,
  checkMapReplay,
} from '../benchmark/m1-evidence.mjs';
import { readProfile } from '../benchmark/operator.mjs';
import { serveInput } from '../benchmark/opening-provider.mjs';
import { dumpMapMemory } from '../benchmark/pyramid-browser.mjs';
import { memoryWindow } from '../benchmark/pyramid-trace.ts';

test('only retries an explicitly declined dump in the same map phase', async ({ page }) => {
  const dump = (...answers) => ({
    async dump() {
      const success = answers.shift();
      if (success instanceof Error) {
        throw success;
      }
      return { success };
    },
  });
  expect(await dumpMapMemory(dump(true), page, 'initial')).toBe(1);
  expect(await dumpMapMemory(dump(false, true), page, 'replacement')).toBe(2);
  const marks = await page.evaluate(() => performance.getEntriesByType('mark').map((e) => e.name));
  expect(marks).toContain('memory:replacement:retry');
  expect(marks).not.toContain('memory:initial:retry');
  await expect(dumpMapMemory(dump(false, false, true), page, 'check')).rejects.toThrow(
    'declined twice',
  );
  await expect(dumpMapMemory(dump(undefined, true), page, 'check')).rejects.toThrow(
    'Missing memory',
  );
  await expect(dumpMapMemory(dump(new Error('Disconnected'), true), page, 'check')).rejects.toThrow(
    'Disconnected',
  );
});

test('keeps the larger peak but requires a renderer dump after the retry', () => {
  const at = (ts, name) => ({ ts, name, pid: 4 });
  const peak = (ts, bytes) => ({
    ...at(ts, 'dump'),
    args: { dumps: { process_totals: { peak_resident_set_size: bytes } } },
  });
  const events = [
    at(1, 'initial:start'),
    at(2, 'memory:check:start'),
    peak(3, 'ff'),
    at(4, 'memory:check:retry'),
    at(6, 'memory:check:end'),
  ];
  expect(() => memoryWindow(events, 'check', 2)).toThrow('renderer');
  expect(() => memoryWindow([...events, { ...peak(5, 'bb'), pid: 3 }], 'check', 2)).toThrow(
    'renderer',
  );
  expect(memoryWindow([...events, peak(5, 'aa')], 'check', 2).rendererPeakRssBytes).toBe(255);
});

test('serves exactly one graph over loopback and closes the listener after the trial', async () => {
  const body = Buffer.alloc(1024 * 1024 + 1, 237);
  const input = await serveInput(body);
  const url = input.origin + '/input';
  try {
    const response = await fetch(url);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(Buffer.from(await response.arrayBuffer()).equals(body)).toBe(true);
    expect((await fetch(input.origin + '/other')).status).toBe(404);
    expect((await fetch(url, { method: 'POST' })).status).toBe(404);
  } finally {
    input.close();
  }
  await expect(fetch(url)).rejects.toThrow();
});

test('accepts a pinned desktop point and keeps diagnostics separate from physical profiles', async () => {
  const path = test.info().outputPath('operator.json');
  const device = {
    target: 'device',
    machine: 'laptop',
    cpu: 'CPU',
    gpu: 'GPU',
    expectedRenderer: 'GPU',
    expectedAdapter: 'GPU',
    hardwareAccelerationConfirmed: true,
    displayMode: 'native',
    refreshHz: 60,
    dpr: 1,
    displayPoint: [-600, 480],
  };
  const read = async (overrides) => {
    await writeFile(path, JSON.stringify({ ...device, ...overrides }));
    return readProfile(path);
  };
  expect(await read({})).toEqual(device);
  expect(measurementDpr(device, '2')).toBe(1);
  expect(measurementDpr(null, '1')).toBe(1);
  expect(measurementDpr(null)).toBe(2);
  expect(() => measurementDpr(null, '3')).toThrow();
  for (const bad of [
    { displayPoint: [1] },
    { displayPoint: ['1', 1] },
    { expectedAdapter: '' },
    { target: 'typo' },
    { target: 'reference' },
    { dpr: 1.5 },
  ]) {
    await expect(read(bad)).rejects.toThrow();
  }
});

test('moves the dedicated window before fullscreen and never simulates focus', async () => {
  const calls = [];
  const session = {
    async send(method, params) {
      calls.push([method, params]);
      return { windowId: 17 };
    },
  };
  const page = {
    async bringToFront() {
      throw new Error('Already focused');
    },
    once(event, callback) {
      expect(event).toBe('close');
      callback();
    },
    async exposeFunction() {},
    async addInitScript(_, wait) {
      expect(wait).toBeUndefined();
      calls.push(['watch']);
    },
    async goto() {
      calls.push(['navigate']);
    },
    context: () => ({ newCDPSession: async () => session }),
    async waitForFunction(_, options) {
      expect(options.point).toEqual([-800, 400]);
    },
    async evaluate() {
      return true;
    },
  };
  await preparePage(page, 'http://127.0.0.1/', { displayPoint: [-800, 400] }, 1);
  expect(calls.slice(0, 5)).toEqual([
    ['Emulation.setFocusEmulationEnabled', { enabled: false }],
    ['watch'],
    ['navigate'],
    ['Emulation.setFocusEmulationEnabled', { enabled: false }],
    ['Browser.getWindowForTarget', undefined],
  ]);
  expect(calls.slice(5).map(([, p]) => p.bounds)).toEqual([
    { windowState: 'normal' },
    { left: -1440, top: 40, width: 1280, height: 720 },
    { windowState: 'fullscreen' },
  ]);
});

test('selects an inactive empty tab once and stops if activation fails', async () => {
  const calls = [];
  const page = {
    context: () => ({
      newCDPSession: async () => ({
        async send(method, params) {
          expect(method).toBe('Emulation.setFocusEmulationEnabled');
          expect(params.enabled).toBe(false);
          calls.push('native');
        },
      }),
    }),
    async evaluate(_, wait) {
      expect(wait).toBe(true);
      calls.push('check');
      return false;
    },
    async bringToFront() {
      calls.push('select');
    },
    async waitForFunction(_, arg, options) {
      expect(arg).toBeUndefined();
      expect(options.timeout).toBe(5000);
      calls.push('wait');
      throw new Error('No activation');
    },
  };
  await expect(preparePage(page, 'about:blank', {}, 1)).rejects.toThrow('No activation');
  expect(calls).toEqual(['native', 'check', 'select', 'wait']);
});

test('never reclaims focus lost during the empty document load', async ({ page }) => {
  await page.route('http://127.0.0.1/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<script>window.dispatchEvent(new Event("blur"))</script>',
    }),
  );
  page.bringToFront = async () => {
    throw new Error('Attempted to reclaim focus');
  };
  await expect(preparePage(page, 'http://127.0.0.1/', {}, 1)).rejects.toThrow(
    'Display interrupted during activation.',
  );
});

test('a blur while waiting for stable dimensions cancels placement', async ({ page }) => {
  const wait = page.waitForFunction.bind(page);
  page.waitForFunction = async (...args) => {
    await page.evaluate(() => {
      window.dispatchEvent(new Event('blur'));
    });
    return wait(...args);
  };
  await expect(preparePage(page, 'about:blank', null, 1)).rejects.toThrow(/interrupted|closed/i);
});

test('removing a focused surface keeps the window guard armed', async ({ page }) => {
  await guardDisplay(page, 10000);
  await page.evaluate(() => {
    const surface = document.createElement('div');
    surface.tabIndex = 0;
    document.body.append(surface);
    surface.focus();
    surface.remove();
  });
  expect(await page.evaluate(() => document.hasFocus())).toBe(true);
  const closed = page.waitForEvent('close', { timeout: 3000 });
  await page
    .evaluate(() => {
      window.dispatchEvent(new Event('blur'));
    })
    .catch(() => {});
  await closed;
});

for (const event of ['blur', 'visibilitychange', 'timeout']) {
  test('closes a measurement suspended between frames on ' + event, async ({ page }) => {
    await guardDisplay(page, event === 'timeout' ? 500 : 10000);
    const closed = page.waitForEvent('close', { timeout: 3000 });
    const pending = page.evaluate((name) => {
      window.requestAnimationFrame = () => 0;
      if (name !== 'timeout') {
        (name === 'blur' ? window : document).dispatchEvent(new Event(name));
      }
      return new Promise((resolve) => requestAnimationFrame(resolve));
    }, event);
    await Promise.all([closed, expect(pending).rejects.toThrow()]);
  });
}

test('requires the memory replay and both map presentations when rechecking evidence', () => {
  expect(() => checkMapReplay({})).toThrow('map memory evidence');
  const memory = {
    dumpComplete: true,
    page: { frames: [{}] },
    errors: [],
    peakRss: [{ page: true, bytes: 42 }],
  };
  checkMemoryReplay(memory);
  expect(() => checkMemoryReplay(null)).toThrow('memory replay');
  expect(() => checkMemoryReplay({ ...memory, peakRss: [] })).toThrow('high-water');
  expect(() => checkMemoryReplay({ ...memory, dumpComplete: false })).toThrow('memory replay');
  const presentation = {
    elapsedMs: 3,
    startUs: 1000,
    submittedUs: 2000,
    presentedUs: 4000,
    rendererPid: 3,
    animationId: 'frame',
    sequence: { source_id: 4294967297, sequence_number: 14 },
  };
  const phase = { frameId: 2, marksUs: { start: 1000, 'draw:2': 2000 }, presentation };
  const check = (value) => checkMapPresentation({ ...phase, presentation: value });
  check(presentation);
  expect(() => checkMapPresentation({ ...phase, frameId: 3 })).toThrow('presentation');
  expect(() =>
    checkMapPresentation({ ...phase, marksUs: { ...phase.marksUs, start: 3000 } }),
  ).toThrow('presentation');
  for (const sequence of [
    undefined,
    {},
    { source_id: 3 },
    { sequence_number: 14 },
    { source_id: 3, sequence_number: 0.5 },
    { source_id: Number.MAX_SAFE_INTEGER + 1, sequence_number: 14 },
  ]) {
    expect(() => check({ ...presentation, sequence })).toThrow('presentation');
  }
  expect(() => check({ ...presentation, submittedUs: 5000 })).toThrow('presentation');
  expect(() => check(undefined)).toThrow('presentation');
  expect(() => check({ ...presentation, elapsedMs: 1 })).toThrow('presentation');
});

test('finishes traces even when events arrive early and abandons a disconnected stream', async () => {
  for (const event of ['Tracing.tracingComplete', 'close', 'timeout']) {
    const session = new EventEmitter();
    session.send = async (method) => {
      expect(method).toBe('Tracing.end');
      if (event !== 'timeout') {
        session.emit(event, { stream: 'id' });
      }
    };
    const result = finishTrace(session, 100);
    if (event === 'Tracing.tracingComplete') {
      await expect(result).resolves.toEqual({ stream: 'id' });
    } else {
      await expect(result).rejects.toThrow(/disconnected|Timed out/);
    }
    expect(session.eventNames()).toEqual([]);
  }
});

test('bounds the map startup even if the engine import never resolves', async ({ page }) => {
  const faults = [];
  page.on('pageerror', (error) => faults.push(error.message));
  await page.route('https://map.test/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/client.mjs') {
      await route.fulfill({ path: 'benchmark/pyramid-client.mjs', contentType: 'text/javascript' });
    } else if (url.pathname === '/starter.mjs') {
      await route.fulfill({
        contentType: 'text/javascript',
        body: `export function mountAsync(element,options,signal){
          window.pendingSignal=signal;
          return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));
        }`,
      });
    } else {
      await route.fulfill({
        contentType: 'text/html',
        body: '<script type="importmap">{"imports":{"strategl/start":"/starter.mjs"}}</script><main></main>',
      });
    }
  });
  await page.goto('https://map.test/');
  await page.clock.install();
  await page.evaluate(async () => {
    const { start } = await import('./client.mjs');
    const data = new Response('{}', { headers: { 'content-length': '2' } });
    window.finished = start({ limits: { maxBytes: 64 } }, data).then(
      () => null,
      (e) => e.message,
    );
  });
  await page.waitForFunction(() => !!window.pendingSignal);
  await page.evaluate(() => document.dispatchEvent(new PointerEvent('pointerdown')));
  await page.clock.fastForward(31000);
  expect(await page.evaluate(() => window.finished)).toBe('No selectable frame');
  expect(faults).toEqual([]);
});
