import { expect, test, type Page } from '@playwright/test';
import type { GraphInstallation, GraphSnapshot, GraphSource, GraphState } from 'strategl';
import { monitorDisplay } from '../benchmark/driver.js';
import { rendered, runtimePage } from './runtime-fixture.js';

test('prepares the first color target between layout dispatch and backend readiness', async ({
  page,
}) => {
  await runtimePage(page);
  const order = await page.evaluateHandle(() => {
    const lab = window.runtimeLab;
    const events: string[] = [];
    const prototype = WebGL2RenderingContext.prototype;
    const extension: (this: WebGL2RenderingContext, name: string) => unknown = Reflect.get(
      prototype,
      'getExtension',
    );
    Object.defineProperty(prototype, 'getExtension', {
      configurable: true,
      value(this: WebGL2RenderingContext, name: string) {
        if (name === 'EXT_color_buffer_float') {
          events.push('target');
        }
        return extension.call(this, name);
      },
    });
    const check: WebGL2RenderingContext['checkFramebufferStatus'] = Reflect.get(
      prototype,
      'checkFramebufferStatus',
    );
    prototype.checkFramebufferStatus = function (target) {
      events.push('validated');
      return check.call(this, target);
    };
    lab.mount({
      onStateChange(state) {
        if (state === 'ready') {
          events.push('ready');
        }
      },
      graph: {
        version: { source: 'db', view: 'map', data: '1', access: 'a', layout: 'grid' },
        input: {
          containers: [{ id: 'root', parentId: null }],
          nodes: [{ id: 'a', containerId: 'root' }],
          edges: [],
          landmarks: [],
        },
        workerFactory() {
          events.push('worker');
          return new Worker('/layout-worker.mjs', { type: 'module' });
        },
      },
      lod: { maxInstances: 4096 },
    });
    events.push('mounted');
    return events;
  });
  await rendered(page);
  expect(await order.jsonValue()).toEqual(['mounted', 'worker', 'target', 'validated', 'ready']);
});

async function start(page: Page, controlled = false) {
  await runtimePage(page);
  return page.evaluateHandle((controlled) => {
    const lab = window.runtimeLab;
    const options = { lod: { maxInstances: 4096 } };
    const source: GraphSource = {
      input: {
        containers: [
          { id: 'root', parentId: null },
          { id: 'inner', parentId: 'root' },
        ],
        nodes: Array.from({ length: 60 }, (_, i) => ({
          id: 'cell-' + i,
          containerId: 'inner',
          heightEnvelope: 1,
        })),
        landmarks: [{ id: 'summit', kind: 'tower', containerId: 'inner', heightEnvelope: 8 }],
        edges: [
          {
            id: 'line',
            source: { entityId: 'cell-1' },
            target: { entityId: 'summit' },
            directed: true,
            weight: 2,
          },
        ],
      },
      version: { source: 'db', view: 'filter', data: 'v1', access: 'private', layout: 'grid' },
    };
    const states: GraphState[] = [];
    const hooks: { onGraphState?: (event: GraphState) => void; onTerminate?: () => void } = {};
    let snapshot: GraphSnapshot | undefined;
    let installation: GraphInstallation;
    let worker: Worker;
    let release: (() => void) | undefined;
    let stopped = 0;
    const clicks: string[] = [];
    const abort = new AbortController();
    const record = (event: GraphState) => {
      states.push(event);
      installation = event.installation;
      hooks.onGraphState?.(event);
    };
    const arm = () => {
      worker = new Worker('/layout-worker.mjs', { type: 'module' });
      // Hold delivery only. The large-input matrix separately stops placement.
      worker.addEventListener(
        'message',
        (event) => {
          const data = event.data as { delivery?: { phase: string } };
          if (!release && data.delivery?.phase === 'complete') {
            event.stopImmediatePropagation();
            release = () => {
              worker.dispatchEvent(new MessageEvent('message', { data }));
            };
          }
        },
        { capture: true },
      );
      const terminate = worker.terminate.bind(worker);
      worker.terminate = () => {
        stopped++;
        terminate();
        hooks.onTerminate?.();
      };
      return worker;
    };
    const observer = (cache: GraphSnapshot) => {
      snapshot = cache;
    };
    const engine = lab.mount({
      ...options,
      graph: { ...source, workerFactory: arm, signal: abort.signal, onSnapshot: observer },
      onGraphState: record,
      accessibility: { describeTarget: (target) => 'visible-' + target.id },
      viewMode: 'plan',
      interaction: {
        ...(controlled ? { selection: [], hover: null } : {}),
        onSelectionChange(event) {
          if (event.source === 'pointer' && event.target) {
            clicks.push(event.target.id);
          }
        },
      },
    });
    engine.setTheme('light');
    engine.setViewMode('isometric');
    engine.setViewMode('plan');
    const before = [engine.interaction.getTarget('summit'), engine.flyToEntity('summit')];
    return {
      get worker() {
        return worker;
      },
      get snapshot() {
        return snapshot;
      },
      get stopped() {
        return stopped;
      },
      get installation() {
        return installation;
      },
      get release() {
        return release;
      },
      states,
      hooks,
      clicks,
      before,
      abort,
      source,
      options,
      engine,
      record,
    };
  }, controlled);
}

async function overview(page: Page, controlled = false) {
  const handle = await start(page, controlled);
  await expect
    .poll(() =>
      handle.evaluate(({ states, release }) => ({
        stage: states.at(-1)?.stage,
        held: !!release,
        diagnostics: states.filter((state) => state.stage === 'failed'),
      })),
    )
    .toEqual({ stage: 'overview', held: true, diagnostics: [] });
  return handle;
}

function cleared() {
  const lab = window.runtimeLab;
  const { interaction } = lab.engine;
  return {
    hidden: getComputedStyle(lab.canvas).visibility,
    selection: [...interaction.selection],
    focus: interaction.focusedId,
    hover: interaction.hoveredId,
    target: interaction.getTarget('summit'),
    labels: lab.host.outerHTML.includes('summit'),
    active: lab.host.querySelector('[aria-activedescendant]') !== null,
  };
}
const empty = {
  hidden: 'hidden',
  selection: [],
  focus: null,
  hover: null,
  target: null,
  labels: false,
  active: false,
};

test('keeps the active projection, focus, selection and a held press across the address change', async ({
  page,
}) => {
  const handle = await overview(page);
  const old = await handle.evaluate(({ engine, before }) => {
    const { interaction } = engine;
    const target = interaction.getTarget('summit')!;
    interaction.select('root');
    interaction.setFocus('summit');
    const { minU, minV, maxU, maxV } = target.bounds;
    engine.flyTo({ centerU: (minU + maxU) / 2, centerV: (minV + maxV) / 2, zoom: 36 }, 0);
    const rejected = [
      () => engine.patchAttribute('summit', 'metric', 1),
      () => engine.setWorldPack(window.runtimeLab.api.Prisms),
      () => interaction.select('cell-8'),
    ].map((fn) => {
      try {
        fn();
        return false;
      } catch {
        return true;
      }
    });
    return { before, target, hidden: interaction.getTarget('cell-8'), rejected };
  });
  expect(old).toMatchObject({
    before: [null, false],
    target: { kind: 'landmark', address: null, containerId: 'inner', fragmentIndex: 1 },
    hidden: null,
    rejected: [true, true, true],
  });
  await page.evaluate(() => window.runtimeLab.ticks(3));
  await page.mouse.move(320, 210);
  await page.mouse.down();
  await handle.evaluate(({ release }) => release!());
  await expect.poll(() => handle.evaluate(({ states }) => states.at(-1)?.stage)).toBe('ready');
  expect(await handle.evaluate(({ engine }) => engine.interaction.selection)).toEqual(['root']);
  await page.mouse.up();
  const next = await handle.evaluate(({ engine, stopped, clicks }) => {
    const { interaction } = engine;
    const target = interaction.getTarget('summit')!;
    const { minU, minV, maxU, maxV } = target.bounds;
    return {
      target,
      point: engine.project((minU + maxU) / 2, (minV + maxV) / 2, 0, { x: 0, y: 0 }),
      selection: interaction.selection,
      focus: interaction.focusedId,
      hover: interaction.hoveredId,
      stopped,
      clicks,
    };
  });
  expect(next).toMatchObject({
    target: { id: 'summit', bounds: old.target.bounds, address: { kind: 'landmarks' } },
    point: { x: 320, y: 210 },
    selection: ['summit'],
    focus: 'summit',
    hover: 'summit',
    stopped: 1,
    clicks: ['summit'],
  });
});

for (const outcome of ['cancelled', 'failed'] as const) {
  test(
    'retains the last valid overview when ' + outcome + ' and isolates the next installation',
    async ({ page }) => {
      const handle = await overview(page, true);
      const retained = await handle.evaluate((state, outcome) => {
        const { engine, installation, abort, worker } = state;
        engine.interaction.sync({ installation, selection: ['summit'], hover: 'summit' });
        window.runtimeLab.canvas.parentElement!.focus();
        engine.interaction.setFocus('summit');
        if (outcome === 'cancelled') {
          abort.abort();
        } else {
          worker.dispatchEvent(new Event('error'));
        }
        state.release!();
        return {
          stopped: state.stopped,
          event: state.states.at(-1),
          target: engine.interaction.getTarget('summit'),
        };
      }, outcome);
      expect(retained).toMatchObject({
        stopped: 1,
        event: { stage: outcome, execution: 'worker' },
        target: { id: 'summit', address: null },
      });
      await page.evaluate(() => window.runtimeLab.ticks(3));
      expect(await page.evaluate(cleared)).toMatchObject({
        selection: ['summit'],
        focus: 'summit',
        hidden: 'visible',
        labels: true,
      });
      const revoked = await handle.evaluate((state) => {
        const { engine, installation } = state;
        engine.revokeGraph();
        let rejected = false;
        try {
          engine.interaction.sync({ installation, selection: ['summit'] });
        } catch {
          rejected = true;
        }
        return { rejected, keys: Object.keys(state.states.at(-1)!).sort() };
      });
      expect(revoked).toEqual({ rejected: true, keys: ['installation', 'stage'] });
      expect(await page.evaluate(cleared)).toEqual(empty);
      await handle.evaluate(({ engine, source, options }) =>
        engine.setGraph(structuredClone(source), options),
      );
      await expect.poll(() => handle.evaluate(({ states }) => states.at(-1)?.stage)).toBe('ready');
      expect(
        await handle.evaluate(({ engine, installation, states }) => {
          const old = states[0]!.installation;
          const selection = ['summit'];
          const stale = [
            () => engine.interaction.sync({ selection }),
            () => engine.interaction.sync({ installation: old, selection }),
          ];
          const rejected = stale.map((fn) => {
            try {
              fn();
              return false;
            } catch {
              return true;
            }
          });
          const cleared = engine.interaction.selection.length === 0;
          engine.interaction.sync({ installation, selection });
          const selected = engine.interaction.selection;
          const lab = window.runtimeLab;
          engine.setScene(lab.layout.packScene(lab.scene()));
          try {
            engine.interaction.sync({ installation, selection });
          } catch {
            rejected.push(true);
          }
          return { cleared, rejected, selected, next: engine.interaction.selection };
        }),
      ).toEqual({ cleared: true, rejected: [true, true, true], selected: ['summit'], next: [] });
    },
  );
}

test('reuses a verified private copy and rejects stale or damaged caches before showing any frame', async ({
  page,
}) => {
  const handle = await overview(page);
  await handle.evaluate(({ release }) => release!());
  await expect.poll(() => handle.evaluate((state) => !!state.snapshot)).toBe(true);
  const result = await handle.evaluate(async (state) => {
    const { source, options, snapshot } = state;
    const lab = window.runtimeLab;
    const previous = state.installation;
    state.engine.dispose();
    const events: GraphState[] = [];
    let workers = 0;
    function open(copy: GraphSnapshot, sourceOverride: GraphSource = source) {
      return {
        ...sourceOverride,
        initialSnapshot: copy,
        workerFactory: () => {
          workers++;
          throw new Error('No worker');
        },
      };
    }
    const borrowed = structuredClone(snapshot!);
    const current = lab.mount({
      ...options,
      graph: open(borrowed),
      onGraphState: (event) => events.push(event),
    });
    const borrowedPayload = borrowed as unknown as { payload: { index: { buffer: ArrayBuffer } } };
    structuredClone(borrowed, { transfer: [borrowedPayload.payload.index.buffer] });
    async function ready() {
      for (let i = 0; i < 200; i++) {
        const event = events.at(-1);
        if (event?.stage === 'ready' || event?.stage === 'failed') {
          return event;
        }
        await lab.ticks(1);
      }
      throw new Error('Missing graph publication');
    }
    const first = await ready();
    const tokenChanged = previous !== first.installation;
    const fallback = [];
    const damaged = structuredClone(snapshot!);
    const damagedPayload = damaged as unknown as { payload: { index: { buffer: ArrayBuffer } } };
    new Uint8Array(damagedPayload.payload.index.buffer)[0] = 0;
    const stale = { ...source, version: { ...source.version, access: 'revoked' } };
    for (const candidate of [open(damaged), open(snapshot!, stale), open(borrowed)]) {
      events.length = 0;
      current.setGraph(candidate, options);
      const target = current.interaction.getTarget('summit');
      const final = await ready();
      fallback.push({
        target,
        stage: final.stage,
        execution: final.execution,
        stages: events
          .filter((e) => e.stage !== 'revoked' && e.execution === 'snapshot')
          .map((e) => e.stage),
        diagnostic: events.some((e) => e.stage === 'loading' && !!e.reason),
      });
    }
    return { first, workers, tokenChanged, fallback };
  });
  expect(result).toMatchObject({
    first: { stage: 'ready', execution: 'snapshot' },
    workers: 3,
    tokenChanged: true,
    fallback: Array(3).fill({
      target: null,
      stage: 'ready',
      execution: 'main',
      stages: ['loading'],
      diagnostic: true,
    }),
  });
});

test('keeps graph uploads sliced after delayed shader compilation', async ({ page }) => {
  await runtimePage(page);
  const result = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    lab.faults.holdPrograms = true;
    // Let CPU preparation finish in one slice. Each subsequent GPU upload
    // batch exceeds the slice budget, regardless of machine speed.
    performance.now = () => lab.trace.writes.length * 6;
    let ready = false;
    let afterReadyPages = 0;
    let afterReadyTasks = 0;
    const done = new Promise<void>((resolve, reject) => {
      lab.mount({
        viewMode: 'plan',
        lod: { maxInstances: 4096 },
        graph: {
          version: { source: 'db', view: 'all', data: 'v1', access: 'private', layout: 'grid' },
          input: {
            containers: [{ id: 'root', parentId: null }],
            // Large root span produces ~196 root ground tiles (>3 upload batches of 64).
            nodes: [{ id: 'n0', containerId: 'root', footprint: [768, 768] }],
            landmarks: [],
            edges: [],
          },
          workerFactory() {
            const worker = new Worker('/layout-worker.mjs', { type: 'module' });
            const terminate = worker.terminate.bind(worker);
            worker.terminate = () => {
              terminate();
              lab.ticks(3).then(() => {
                lab.faults.holdPrograms = false;
              }, reject);
            };
            return worker;
          },
        },
        onStateChange(state) {
          if (state === 'ready') {
            ready = true;
          }
        },
        onGraphState(event) {
          if (event.stage === 'ready') {
            resolve();
          } else if (event.stage === 'failed') {
            reject(new Error(event.reason));
          }
        },
      });
    });
    let uploading = false;
    Object.defineProperty(lab.gl, 'bufferData', {
      value: new Proxy(lab.gl.bufferData.bind(lab.gl), {
        apply(target, receiver, args: unknown[]) {
          Reflect.apply(target, receiver, args);
          if (ready && lab.trace.writes.at(-1)!.bytes > 0) {
            afterReadyPages++;
            if (!uploading) {
              uploading = true;
              afterReadyTasks++;
              queueMicrotask(() => {
                uploading = false;
              });
            }
          }
        },
      }),
    });
    await done;
    return { afterReadyPages, afterReadyTasks };
  });
  expect(result.afterReadyPages).toBeGreaterThan(100);
  expect(result.afterReadyTasks).toBeGreaterThan(2);
});

test('revocation beats context replay and release of the original worker response', async ({
  page,
}) => {
  const handle = await overview(page);
  await handle.evaluate(async ({ engine, release }) => {
    const { gl, canvas } = window.runtimeLab;
    const ext = gl.getExtension('WEBGL_lose_context')!;
    const lost = new Promise<void>((resolve) =>
      canvas.addEventListener('webglcontextlost', () => resolve(), { once: true }),
    );
    ext.loseContext();
    await lost;
    engine.revokeGraph();
    release!();
    await window.runtimeLab.ticks(2);
    ext.restoreContext();
  });
  await expect.poll(() => handle.evaluate(({ engine }) => engine.getStats().state)).toBe('ready');
  await page.evaluate(() => window.runtimeLab.ticks(3));
  expect(await page.evaluate(cleared)).toEqual(empty);
  expect(await handle.evaluate(({ states }) => states.at(-1)?.stage)).toBe('revoked');
});

test('announces the final frame once after context loss while releasing overview pages', async ({
  page,
}) => {
  const handle = await overview(page);
  const interruption = await handle.evaluate(async (state) => {
    const { gl, canvas } = window.runtimeLab;
    const ext = gl.getExtension('WEBGL_lose_context')!;
    const before = state.engine.getStats().frameId;
    const lost = new Promise<void>((done) =>
      canvas.addEventListener('webglcontextlost', () => done(), { once: true }),
    );
    const release = gl.deleteBuffer.bind(gl);
    Object.defineProperty(gl, 'deleteBuffer', {
      value(buffer: WebGLBuffer | null) {
        release(buffer);
        if (state.engine.getStats().frameId > before) {
          Object.defineProperty(gl, 'deleteBuffer', { value: release });
          ext.loseContext();
        }
      },
    });
    state.release!();
    await lost;
    const result = { stage: state.states.at(-1)?.stage, saved: !!state.snapshot };
    // Let the browser finish dispatching the cancelable loss event.
    await window.runtimeLab.ticks(1);
    ext.restoreContext();
    return result;
  });
  expect(interruption).toEqual({ stage: 'overview', saved: false });
  await expect.poll(() => handle.evaluate((state) => !!state.snapshot)).toBe(true);
  await handle.evaluate(({ engine }) => engine.panBy(1, 0));
  await page.evaluate(() => window.runtimeLab.ticks(3));
  expect(await handle.evaluate(({ states }) => states.map((event) => event.stage))).toEqual([
    'loading',
    'overview',
    'ready',
  ]);
  expect(
    await handle.evaluate(({ engine }) => engine.interaction.getTarget('summit')),
  ).toMatchObject({
    kind: 'landmark',
    address: { kind: 'landmarks' },
  });
});

test('unwinds staged uploads before a terminating worker replaces the scene and pack', async ({
  page,
}) => {
  const handle = await overview(page);
  const result = await handle.evaluate(({ engine, source, options }) => {
    const { api, gl, layout, scene } = window.runtimeLab;
    const next = layout.packScene(scene());
    const before = engine.getStats().frameId;
    return new Promise<number>((resolve, reject) => {
      engine.setGraph(
        {
          ...source,
          workerFactory() {
            const worker = new Worker('/layout-worker.mjs', { type: 'module' });
            worker.addEventListener('message', (event) => {
              const data = event.data as { delivery?: { phase: string } };
              if (data.delivery?.phase === 'complete') {
                event.stopImmediatePropagation();
              }
            });
            const terminate = worker.terminate.bind(worker);
            worker.terminate = () => {
              terminate();
              try {
                engine.setScene(next);
                engine.setWorldPack({ ...api.Prisms, id: 'alternate' });
                resolve(before);
              } catch (error) {
                reject(error instanceof Error ? error : new Error('Replacement failed'));
              }
            };
            return worker;
          },
        },
        options,
      );
      const upload = gl.bufferData.bind(gl);
      Object.defineProperty(gl, 'bufferData', {
        value: new Proxy(upload, {
          apply(target, receiver, args: unknown[]) {
            Object.defineProperty(gl, 'bufferData', { value: upload });
            Reflect.apply(target, receiver, args);
            // Force a task boundary between upload and publication.
            const now = performance.now.bind(performance);
            performance.now = () => now() + 10;
            queueMicrotask(() => {
              performance.now = now;
              engine.revokeGraph();
            });
          },
        }),
      });
    });
  });
  await expect
    .poll(() => handle.evaluate(({ engine }) => engine.getStats().frameId))
    .toBeGreaterThan(result);
  expect(await page.evaluate(() => getComputedStyle(window.runtimeLab.canvas).visibility)).toBe(
    'visible',
  );
});

test('withdraws an overview and its targets on a terminal upload failure', async ({ page }) => {
  const handle = await overview(page);
  await handle.evaluate(({ engine }) => engine.interaction.select('summit'));
  await expect.poll(() => handle.evaluate(({ engine }) => engine.getStats().idle)).toBe(true);
  const failure = await handle.evaluateHandle(({ engine, release, hooks }) => {
    const { gl } = window.runtimeLab;
    const updates: string[][] = [];
    engine.interaction.subscribe(() => updates.push([...engine.interaction.selection]));
    hooks.onGraphState = (event) => {
      if (event.stage === 'failed') {
        throw new Error('test failure observer');
      }
    };
    let writes = 0;
    Object.defineProperty(gl, 'bufferData', {
      value: new Proxy(gl.bufferData.bind(gl), {
        apply(target, receiver, args: unknown[]) {
          if (++writes === 4) {
            throw new Error('Injected upload failure');
          }
          Reflect.apply(target, receiver, args);
        },
      }),
    });
    const before = engine.getStats();
    release!();
    return { updates, before };
  });
  await expect.poll(() => handle.evaluate(({ engine }) => engine.getStats().state)).toBe('failed');
  expect(await page.evaluate(cleared)).toEqual(empty);
  expect(await handle.evaluate(({ states }) => states.at(-1)?.stage)).toBe('failed');
  expect(await failure.evaluate(({ updates }) => updates.at(-1))).toEqual([]);
  const previous = await failure.evaluate(({ before }) => before);
  expect(previous.visibleInstances).toBeGreaterThan(0);
  expect(await handle.evaluate(({ engine }) => engine.getStats())).toMatchObject({
    frameId: previous.frameId,
    visibleInstances: previous.visibleInstances,
    submittedInstances: previous.submittedInstances,
  });
  expect(await page.evaluate(() => window.runtimeLab.states.at(-1)?.event)).toBe('failed');
  await expect(
    handle.evaluate(({ engine }) => {
      const lab = window.runtimeLab;
      engine.setScene(lab.layout.packScene(lab.scene()));
    }),
  ).rejects.toThrow('Render backend failed');
  expect(await handle.evaluate(({ engine }) => engine.interaction.getTarget('test-0'))).toBeNull();
});

for (const stage of ['draw', 'restore'] as const) {
  test('withdraws a replacing scene on a terminal failure during ' + stage, async ({ page }) => {
    const handle = await overview(page);
    await handle.evaluate(async ({ engine }, stage) => {
      const { gl, canvas, scene, layout } = window.runtimeLab;
      const next = layout.packScene(scene());
      function fail(): never {
        throw new Error('Injected replacement failure');
      }
      if (stage === 'restore') {
        const ext = gl.getExtension('WEBGL_lose_context')!;
        const lost = new Promise<void>((done) =>
          canvas.addEventListener('webglcontextlost', () => done(), { once: true }),
        );
        ext.loseContext();
        await lost;
        engine.setScene(next);
        Object.defineProperty(gl, 'bufferData', { value: fail });
        await window.runtimeLab.ticks(1);
        ext.restoreContext();
      } else {
        engine.setScene(next);
        Object.defineProperty(gl, 'drawElementsInstanced', { value: fail });
      }
    }, stage);
    await expect
      .poll(() => handle.evaluate(({ engine }) => engine.getStats().state))
      .toBe('failed');
    expect(await page.evaluate(cleared)).toEqual(empty);
    expect(
      await handle.evaluate(({ engine }) => engine.interaction.getTarget('test-0')),
    ).toBeNull();
    await expect(
      handle.evaluate(({ engine }) => engine.interaction.select('test-0')),
    ).rejects.toThrow();
    await expect(
      handle.evaluate(({ engine }) => engine.interaction.setFocus('test-0')),
    ).rejects.toThrow();
  });
}

for (const from of ['overview', 'placed scene'] as const) {
  test('keeps failed uploads out of the target catalog after the ' + from, async ({ page }) => {
    const handle = await overview(page);
    const result = await handle.evaluate(({ engine }, from) => {
      const lab = window.runtimeLab;
      const next = lab.layout.packScene(lab.scene());
      if (from === 'placed scene') {
        engine.setScene(lab.layout.packScene(lab.scene(0, 1)));
      }
      engine.interaction.select(from === 'overview' ? 'summit' : 'test-0');
      const updates: { selection: string[]; published: boolean }[] = [];
      engine.interaction.subscribe(() => {
        updates.push({
          selection: [...engine.interaction.selection],
          published: engine.interaction.getTarget('test-1') !== null,
        });
      });
      Object.defineProperty(lab.gl, 'bufferData', {
        value() {
          throw new Error('Injected replacement failure');
        },
      });
      engine.setScene(next);
      return {
        state: engine.getStats().state,
        target: engine.interaction.getTarget('test-0'),
        updates,
      };
    }, from);
    expect(result).toEqual({
      state: 'failed',
      target: null,
      updates: [{ selection: [], published: false }],
    });
    expect(await page.evaluate(cleared)).toEqual(empty);
  });
}

test('revocation from the ready callback suppresses the frame and cache callbacks', async ({
  page,
}) => {
  const handle = await overview(page);
  const frames = await handle.evaluate(({ engine, hooks, release }) => {
    return new Promise<number>((resolve) => {
      hooks.onGraphState = ({ stage }) => {
        if (stage === 'ready') {
          resolve(window.runtimeLab.frames.length);
          engine.revokeGraph();
        }
      };
      release!();
    });
  });
  expect(frames).toBeGreaterThan(0);
  await expect.poll(() => handle.evaluate(({ states }) => states.at(-1)?.stage)).toBe('revoked');
  await page.evaluate(() => window.runtimeLab.ticks(3));
  expect(await page.evaluate(cleared)).toEqual(empty);
  expect(
    await handle.evaluate(({ snapshot }) => [!!snapshot, window.runtimeLab.frames.length]),
  ).toEqual([false, frames]);
});

test('disposing the overview terminates the worker and ignores late completion', async ({
  page,
}) => {
  const handle = await overview(page);
  const result = await handle.evaluate(async (state) => {
    const { engine, release, states } = state;
    const before = states.length;
    engine.dispose();
    engine.dispose();
    release!();
    await window.runtimeLab.ticks(3);
    return {
      stopped: state.stopped,
      more: states.length - before,
      saved: !!state.snapshot,
      attached: window.runtimeLab.canvas.isConnected,
      label: window.runtimeLab.host.outerHTML.includes('summit'),
    };
  });
  expect(result).toEqual({ stopped: 1, more: 0, saved: false, attached: false, label: false });
});

test('replays the active graph at the latest pose after a temporary context loss', async ({
  page,
}) => {
  const handle = await overview(page);
  const before = await handle.evaluate(async ({ engine }) => {
    const { canvas, gl, ticks } = window.runtimeLab;
    engine.interaction.select('summit');
    engine.panBy(17, 9);
    await ticks(2);
    const point = engine.project(0, 0, 0, { x: 0, y: 0 });
    const ext = gl.getExtension('WEBGL_lose_context')!;
    const lost = new Promise<void>((resolve) =>
      canvas.addEventListener('webglcontextlost', () => resolve(), { once: true }),
    );
    ext.loseContext();
    await lost;
    await ticks(2);
    ext.restoreContext();
    return point;
  });
  await expect.poll(() => handle.evaluate(({ engine }) => engine.getStats().state)).toBe('ready');
  await page.evaluate(() => window.runtimeLab.ticks(3));
  expect(await handle.evaluate(({ engine }) => engine.project(0, 0, 0, { x: 0, y: 0 }))).toEqual(
    before,
  );
  expect(await page.evaluate(cleared)).toMatchObject({
    selection: ['summit'],
    hidden: 'visible',
    target: { id: 'summit', address: null },
  });
  await handle.evaluate(({ release }) => release!());
  await expect.poll(() => handle.evaluate(({ states }) => states.at(-1)?.stage)).toBe('ready');
  expect(await handle.evaluate(({ engine }) => engine.project(0, 0, 0, { x: 0, y: 0 }))).toEqual(
    before,
  );
  expect(await page.evaluate(cleared)).toMatchObject({
    selection: ['summit'],
    hidden: 'visible',
    target: { id: 'summit', address: { kind: 'landmarks' } },
  });
});

test('does not retarget a held gesture or a queued result across A, B and another A', async ({
  page,
}) => {
  const handle = await overview(page);
  await handle.evaluate(({ engine }) => {
    const { minU, minV, maxU, maxV } = engine.interaction.getTarget('summit')!.bounds;
    engine.flyTo({ centerU: (minU + maxU) / 2, centerV: (minV + maxV) / 2, zoom: 36 }, 0);
  });
  await page.evaluate(() => window.runtimeLab.ticks(2));
  await page.mouse.move(320, 210);
  await page.mouse.down();
  const old = await handle.evaluate(({ engine, source, options, states, release }) => {
    engine.setGraph({ ...source, version: { ...source.version, view: 'B' } }, options);
    engine.setGraph(source, options);
    release!();
    return states.length;
  });
  await expect.poll(() => handle.evaluate(({ states }) => states.at(-1)?.stage)).toBe('ready');
  await page.mouse.up();
  await page.evaluate(() => window.runtimeLab.ticks(3));
  expect(
    await handle.evaluate(({ engine, states }, old) => {
      const current = states.slice(old);
      return {
        valid: current.every(
          (event) =>
            event.installation === current[0]!.installation &&
            event.installation !== states[0]!.installation &&
            event.stage !== 'revoked' &&
            event.version.view === 'filter',
        ),
        selection: engine.interaction.selection,
      };
    }, old),
  ).toEqual({ valid: true, selection: [] });
});

test('reports an impossible budget and accepts an authorized replacement after a pre-aborted job', async ({
  page,
}) => {
  const handle = await overview(page);
  await handle.evaluate(({ engine, source, options }) => {
    engine.setGraph({ ...source, signal: AbortSignal.abort() }, options);
  });
  await expect.poll(() => handle.evaluate(({ states }) => states.at(-1)?.stage)).toBe('cancelled');
  expect(await page.evaluate(cleared)).toEqual(empty);
  await handle.evaluate(({ engine, source }) =>
    engine.setGraph(source, { lod: { maxInstances: 1 } }),
  );
  await expect.poll(() => handle.evaluate(({ states }) => states.at(-1)?.stage)).toBe('ready');
  const stats = await handle.evaluate(({ engine }) => engine.getStats());
  expect(stats.requiredInstances).toBeGreaterThan(1);
  expect(stats.submittedInstances).toBe(0);
  await page.mouse.click(320, 210);
  expect(await page.evaluate(cleared)).toMatchObject({
    selection: [],
    focus: null,
    hover: null,
    active: false,
  });
});

test('rejects invalid scene and graph options without withdrawing the displayed graph', async ({
  page,
}) => {
  const handle = await overview(page);
  await handle.evaluate(({ engine }) => engine.interaction.select('summit'));
  await expect(
    handle.evaluate(({ engine }) => {
      const { layout, scene } = window.runtimeLab;
      engine.setScene(layout.packScene(scene()), { lod: { maxInstances: 0 } });
    }),
  ).rejects.toThrow();
  await expect(
    handle.evaluate(({ engine, source, options }) => {
      engine.setGraph(source, { ...options, containerAccents: null! });
    }),
  ).rejects.toThrow();
  await expect(
    handle.evaluate(({ engine, source, options }) => {
      engine.setGraph({ ...source, signal: null! }, options);
    }),
  ).rejects.toThrow();
  expect(await page.evaluate(cleared)).toMatchObject({
    hidden: 'visible',
    selection: ['summit'],
    target: { id: 'summit' },
  });
  await handle.evaluate(({ release }) => release!());
  await expect.poll(() => handle.evaluate(({ states }) => states.at(-1)?.stage)).toBe('ready');
});

test('publishes one reset when the worker repeats the revocation during teardown', async ({
  page,
}) => {
  const handle = await overview(page);
  const result = await handle.evaluate(({ engine, hooks, states }) => {
    engine.interaction.select('summit');
    const updates: string[][] = [];
    engine.interaction.subscribe(() => updates.push([...engine.interaction.selection]));
    let repeated = 0;
    hooks.onTerminate = () => {
      repeated++;
      engine.revokeGraph();
    };
    engine.revokeGraph();
    return {
      updates,
      repeated,
      revoked: states.filter((event) => event.stage === 'revoked').length,
    };
  });
  expect(result).toEqual({ updates: [[]], repeated: 1, revoked: 1 });
  expect(await page.evaluate(cleared)).toEqual(empty);
});

for (const writer of ['engine', 'handle', 'handle on a shallow copy'] as const) {
  test('rejects a scene edited during worker teardown by another ' + writer, async ({ page }) => {
    const handle = await overview(page);
    const candidate = await handle.evaluateHandle(({ engine, hooks, options }, writer) => {
      const { api, layout } = window.runtimeLab;
      const snapshot = layout.packScene(
        layout.layoutGraph({
          containers: [{ id: 'root', parentId: null }],
          nodes: [{ id: 'peak', containerId: 'root' }],
          edges: [],
          landmarks: [],
        }).scene,
      );
      engine.interaction.select('summit');
      const updates: string[][] = [];
      engine.interaction.subscribe(() => updates.push([...engine.interaction.selection]));
      hooks.onTerminate = () => {
        if (writer !== 'engine') {
          const target = writer === 'handle' ? snapshot : { ...snapshot };
          layout.openSnapshot(target).patchAttribute('peak', 'metric', 1);
          return;
        }
        const container = document.body.appendChild(document.createElement('div'));
        const other = api.mount(container, { scene: snapshot });
        try {
          other.patchAttribute('peak', 'metric', 1);
        } finally {
          other.dispose();
          container.remove();
        }
      };
      let rejected = false;
      try {
        engine.setScene(snapshot, options);
      } catch (error) {
        rejected =
          error instanceof RangeError && error.message === 'Scene changed during preparation';
      }
      return { snapshot, options, engine, rejected, updates };
    }, writer);
    expect(
      await candidate.evaluate(({ rejected, updates, snapshot, engine }) => ({
        rejected,
        updates,
        revision: snapshot.chunks[0]!.attributeRevision,
        target: engine.interaction.getTarget('peak'),
      })),
    ).toEqual({ rejected: true, updates: [[]], revision: 1, target: null });
    expect(await page.evaluate(cleared)).toEqual(empty);
    expect(
      await candidate.evaluate(({ engine, snapshot, options }) => {
        engine.setScene(snapshot, options);
        return engine.patchAttribute('peak', 'metric', 1);
      }),
    ).toBeNull();
    await expect
      .poll(() => handle.evaluate(({ engine }) => engine.getStats().detail))
      .not.toBe('empty');
  });
}

for (const action of ['setGraph', 'revokeGraph', 'setScene'] as const) {
  test(
    action + ' clears targets before worker teardown and preserves any nested installation',
    async ({ page }) => {
      const handle = await overview(page, true);
      const during = await handle.evaluate(
        ({ engine, installation, options, source, hooks }, action) => {
          const { interaction } = engine;
          const lab = window.runtimeLab;
          lab.canvas.parentElement!.focus();
          interaction.sync({ installation, selection: ['summit'], hover: 'summit' });
          interaction.setFocus('summit');
          let result;
          hooks.onTerminate = () => {
            let accepted = false;
            try {
              interaction.sync({ installation, selection: [] });
              accepted = true;
            } catch {
              // The old installation must already be inaccessible.
            }
            result = {
              accepted,
              selected: interaction.selection,
              focus: interaction.focusedId,
              target: interaction.getTarget('summit'),
              label: lab.host.outerHTML.includes('summit'),
            };
            engine.setGraph(
              { ...source, version: { ...source.version, access: 'nested' } },
              options,
            );
          };
          if (action === 'setGraph') {
            engine.setGraph(source, options);
          } else if (action === 'setScene') {
            engine.setScene(lab.layout.packScene(lab.scene()));
          } else {
            engine.revokeGraph();
          }
          return result;
        },
        action,
      );
      expect(during).toEqual({
        accepted: false,
        selected: [],
        focus: null,
        target: null,
        label: false,
      });
      await expect
        .poll(() => handle.evaluate(({ states }) => states.at(-1)))
        .toMatchObject({
          stage: 'ready',
          version: { access: 'nested' },
        });
      expect(
        await handle.evaluate(({ engine, installation }) => {
          engine.interaction.sync({ installation, selection: ['summit'] });
          return engine.interaction.selection;
        }),
      ).toEqual(['summit']);
    },
  );
}

test('loads, publishes and saves independently of observers throwing after commit', async ({
  page,
}) => {
  const handle = await overview(page);
  await handle.evaluate(({ release }) => release!());
  await expect.poll(() => handle.evaluate((state) => !!state.snapshot)).toBe(true);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const result = await handle.evaluateHandle(({ engine, snapshot, source, options }) => {
    engine.dispose();
    const seen: string[] = [];
    let saved = false;
    const lab = window.runtimeLab;
    const next = lab.mount({
      ...options,
      graph: {
        ...source,
        initialSnapshot: snapshot!,
        onSnapshot() {
          saved = true;
        },
      },
      onFrame() {
        seen.push('frame');
      },
      onGraphState(event) {
        seen.push(event.stage);
        if (event.stage === 'ready') {
          throw new Error('test ready');
        }
      },
    });
    const unsubscribe = next.interaction.subscribe(() => {
      if (next.interaction.getTarget('summit')) {
        unsubscribe();
        throw new Error('test subscriber');
      }
    });
    return {
      seen,
      get saved() {
        return saved;
      },
    };
  });
  await expect.poll(() => result.evaluate((r) => r.saved)).toBe(true);
  expect((await result.evaluate((r) => r.seen)).slice(0, 3)).toEqual(['loading', 'ready', 'frame']);
  await expect.poll(() => errors).toEqual(['test subscriber']);
  expect(
    await handle.evaluate(async ({ source, options, snapshot }) => {
      const lab = window.runtimeLab;
      lab.engine.dispose();
      return new Promise<string | undefined>((resolve) =>
        lab.mount({
          ...options,
          graph: { ...source, initialSnapshot: snapshot! },
          onGraphState(event) {
            if (event.stage === 'loading') {
              throw new Error('test loading');
            }
            if (event.stage === 'failed') {
              resolve(event.reason);
            }
          },
        }),
      );
    }),
  ).toBe('test loading');
});

test('fits a tall graph in the mode selected between preparation and the first frame', async ({
  page,
}) => {
  const handle = await overview(page);
  await handle.evaluate(({ engine, source, options }) => {
    const lab = window.runtimeLab;
    lab.holdFrames(true);
    engine.setGraph(
      {
        ...source,
        input: {
          ...source.input,
          landmarks: [{ ...source.input.landmarks[0]!, heightEnvelope: 100 }],
        },
      },
      options,
    );
  });
  await expect.poll(() => handle.evaluate(({ engine }) => engine.getStats().idle)).toBe(false);
  await handle.evaluate(({ engine }) => {
    engine.setViewMode('isometric');
    window.runtimeLab.holdFrames(false);
  });
  await expect.poll(() => handle.evaluate(({ states }) => states.at(-1)?.stage)).toBe('ready');
  const top = await handle.evaluate(({ engine }) => {
    const { minU, minV, maxHeightZ } = engine.interaction.getTarget('summit')!.bounds;
    return engine.project(minU, minV, maxHeightZ, { x: 0, y: 0 });
  });
  expect(top.y).toBeGreaterThanOrEqual(7.99);
  expect(top.y).toBeLessThan(420);
});

test('follows a pending initial fit but preserves an explicit graph pose on scene replacement', async ({
  page,
}) => {
  const handle = await overview(page);
  const result = await handle.evaluate(async ({ engine, source, options }) => {
    const lab = window.runtimeLab;
    const point = (u: number, v: number) => engine.project(u, v, 0, { x: 0, y: 0 });
    const pose = () => [point(0, 0), point(1, 1)];
    engine.flyTo({ centerU: 3, centerV: 4, zoom: 15 }, 0);
    const before = pose();
    engine.setScene(lab.layout.packScene(lab.scene()));
    await lab.ticks(2);
    const after = pose();
    engine.setGraph(source, options);
    engine.setScene(lab.layout.packScene(lab.scene(10_000)));
    await lab.ticks(2);
    return { before, after, centered: point(10_008, -9_992) };
  });
  expect(result.after).toEqual(result.before);
  expect(result.centered).toEqual({ x: 320, y: 210 });
});

test('captures only declared world pack data on mount and replacement', async ({ page }) => {
  await runtimePage(page);
  const result = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    const scene = lab.layout.packScene(lab.scene());
    const worldPack = { ...lab.api.Prisms, debug: () => 'host method' };
    const engine = lab.mount({ scene, worldPack });
    engine.setWorldPack({ ...worldPack, id: 'alternate' });
    await lab.ticks(2);
    return engine.interaction.getTarget('test-0')?.id;
  });
  expect(result).toBe('test-0');
});

test('supports EngineOptions.workerFactory inheritance, override, class-backed GraphSource, pre-aborted signal, and installation tokens', async ({
  page,
}) => {
  await runtimePage(page);
  const result = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    const input = {
      containers: [{ id: 'root', parentId: null }],
      nodes: [{ id: 'n0', containerId: 'root' }],
      landmarks: [],
      edges: [],
    };
    const version = { source: 's', view: 'v', data: '1', access: 'a', layout: 'l' };
    let defaultCalls = 0;
    let overrideCalls = 0;
    const defaultFactory = () => {
      defaultCalls++;
      throw new Error('use main');
    };
    const overrideFactory = () => {
      overrideCalls++;
      throw new Error('use override main');
    };
    const privateTags = new WeakMap<object, string>();
    class ClassBackedSource {
      savedTag: string | null = null;
      factoryTag: string | null = null;
      constructor() {
        privateTags.set(this, 'bound-class');
      }
      get input() {
        return input;
      }
      get version() {
        return version;
      }
      workerFactory = () => {
        const tag = privateTags.get(this);
        if (!tag) {
          throw new Error('Lost this binding in workerFactory');
        }
        this.factoryTag = tag;
        return defaultFactory();
      };
      onSnapshot = () => {
        const tag = privateTags.get(this);
        if (!tag) {
          throw new Error('Lost this binding in onSnapshot');
        }
        this.savedTag = tag;
      };
    }
    const classSource = new ClassBackedSource();
    const events: { stage: string; sameAsReturned?: boolean }[] = [];
    let allMatchedCurrent = true;
    let currentReturned: unknown;
    const engine = lab.mount({
      workerFactory: defaultFactory,
      graph: classSource,
      lod: { maxInstances: 1000 },
      onGraphState(state) {
        allMatchedCurrent &&=
          state.stage === 'revoked' || state.installation === engine.interaction.installation;
        events.push({
          stage: state.stage,
          ...(currentReturned ? { sameAsReturned: state.installation === currentReturned } : {}),
        });
      },
    });
    const mountInstall = engine.interaction.installation;
    await new Promise<void>((resolve) => {
      const check = () => {
        if (events.some((e) => e.stage === 'ready') && classSource.savedTag !== null) {
          resolve();
        } else {
          setTimeout(check, 10);
        }
      };
      check();
    });
    const defaultCallsAfterMount = defaultCalls;
    const classFactoryTag = classSource.factoryTag;
    const classSavedTag = classSource.savedTag;

    events.length = 0;
    const overrideToken = engine.setGraph(
      { input, version: { ...version, data: '2' }, workerFactory: overrideFactory },
      { lod: { maxInstances: 1000 } },
    );
    currentReturned = overrideToken;
    const overrideInstallMatches = engine.interaction.installation === overrideToken;
    await new Promise<void>((resolve) => {
      const check = () => {
        if (events.some((e) => e.stage === 'ready')) {
          resolve();
        } else {
          setTimeout(check, 10);
        }
      };
      check();
    });
    const defaultCallsAfterOverride = defaultCalls;
    const overrideCallsAfterOverride = overrideCalls;

    events.length = 0;
    const inheritedToken = engine.setGraph(
      { input, version: { ...version, data: '2b' } },
      { lod: { maxInstances: 1000 } },
    );
    currentReturned = inheritedToken;
    const inheritedInstallMatches = engine.interaction.installation === inheritedToken;
    await new Promise<void>((resolve) => {
      const check = () => {
        if (events.some((e) => e.stage === 'ready')) {
          resolve();
        } else {
          setTimeout(check, 10);
        }
      };
      check();
    });
    const defaultCallsAfterInherited = defaultCalls;

    events.length = 0;
    const abortedToken = engine.setGraph(
      { input, version: { ...version, data: '3' }, signal: AbortSignal.abort() },
      { lod: { maxInstances: 1000 } },
    );
    currentReturned = abortedToken;
    await new Promise((resolve) => setTimeout(resolve, 30));
    const cancelledEvent = events.find((e) => e.stage === 'cancelled');
    return {
      hasMountInstall: mountInstall !== null,
      allMatchedCurrent,
      defaultCallsAfterMount,
      classFactoryTag,
      classSavedTag,
      overrideInstallMatches,
      defaultCallsAfterOverride,
      overrideCallsAfterOverride,
      inheritedInstallMatches,
      defaultCallsAfterInherited,
      defaultCallsAfterAbort: defaultCalls,
      cancelledMatchesReturned: cancelledEvent?.sameAsReturned ?? false,
    };
  });
  expect(result).toEqual({
    hasMountInstall: true,
    allMatchedCurrent: true,
    defaultCallsAfterMount: 1,
    classFactoryTag: 'bound-class',
    classSavedTag: 'bound-class',
    overrideInstallMatches: true,
    defaultCallsAfterOverride: 1,
    overrideCallsAfterOverride: 1,
    inheritedInstallMatches: true,
    defaultCallsAfterInherited: 2,
    defaultCallsAfterAbort: 2,
    cancelledMatchesReturned: true,
  });
});

test('rejects setScene when worker teardown detaches the replacement snapshot buffers', async ({
  page,
}) => {
  const handle = await overview(page);
  const result = await handle.evaluate(({ engine, hooks, options }) => {
    const { layout } = window.runtimeLab;
    const snapshot = layout.packScene(
      layout.layoutGraph({
        containers: [{ id: 'root', parentId: null }],
        nodes: [{ id: 'peak', containerId: 'root' }],
        edges: [],
        landmarks: [],
      }).scene,
    );
    hooks.onTerminate = () => {
      structuredClone(snapshot, { transfer: layout.getTransferList(snapshot) });
    };
    let message = '';
    try {
      engine.setScene(snapshot, options);
    } catch (error) {
      message = error instanceof RangeError ? error.message : String(error);
    }
    return { message, target: engine.interaction.getTarget('peak') };
  });
  expect(result).toEqual({ message: 'Scene changed during preparation', target: null });
});

test('rejects a renamed object during graph teardown even before labels are supplied', async ({
  page,
}) => {
  const handle = await overview(page);
  const result = await handle.evaluate(({ engine, hooks }) => {
    const { layout, scene } = window.runtimeLab;
    const next = layout.packScene(scene());
    hooks.onTerminate = () => {
      Object.assign(next.nodes[0]!, { id: 'renamed' });
    };
    try {
      engine.setScene(next);
    } catch (error) {
      return [(error as Error).message, engine.interaction.getTarget('test-0')];
    }
    return 'accepted';
  });
  expect(result).toEqual(['Scene changed during preparation', null]);
});

test('rechecks corridor names after the previous graph worker stops', async ({ page }) => {
  const handle = await overview(page);
  const result = await handle.evaluate(({ engine, hooks }) => {
    const { layout, scene } = window.runtimeLab;
    const corridorIds = ['road'];
    const next = {
      ...layout.packScene({
        ...scene(),
        corridors: [
          {
            id: 'road',
            points: [
              { u: 0, v: 5 },
              { u: 15, v: 5 },
            ],
          },
        ],
      }),
      corridorIds,
    };
    hooks.onTerminate = () => {
      corridorIds[0] = 'other';
    };
    try {
      engine.setScene(next, {
        labels: [{ kind: 'corridor', id: 'road', text: 'Way', priority: 1 }],
      });
    } catch (error) {
      return [error instanceof RangeError, corridorIds[0], engine.interaction.getTarget('test-0')];
    }
    return 'accepted';
  });
  expect(result).toEqual([true, 'other', null]);
});

test('hashes compiled WorldPack snapshot independently of post-mount host mutations', async ({
  page,
}) => {
  await runtimePage(page);
  const execution = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    const input = {
      containers: [{ id: 'root', parentId: null }],
      nodes: [{ id: 'n0', containerId: 'root' }],
      landmarks: [],
      edges: [],
    };
    const version = { source: 's', view: 'v', data: '1', access: 'a', layout: 'l' };
    const mutablePack = Object.assign(structuredClone(lab.api.Prisms), {
      debug: () => 'host method',
    });
    let saved: unknown;
    const engine1 = lab.mount({
      worldPack: mutablePack,
      workerFactory: () => {
        throw new Error('main');
      },
      graph: {
        input,
        version,
        onSnapshot(snapshot) {
          saved = snapshot;
        },
      },
      lod: { maxInstances: 1000 },
    });
    // Mutate raw host WorldPack immediately after mount.
    Object.assign(mutablePack, { id: 'mutated-after-mount' });
    await new Promise<void>((resolve) => {
      const check = () => (saved ? resolve() : setTimeout(check, 10));
      check();
    });
    engine1.dispose();

    let restoredExec: string | undefined;
    const engine2 = lab.mount({
      worldPack: lab.api.Prisms,
      workerFactory: () => {
        throw new Error('main');
      },
      graph: {
        input,
        version,
        initialSnapshot: saved as never,
      },
      lod: { maxInstances: 1000 },
      onGraphState(state) {
        if (state.stage === 'ready') {
          restoredExec = state.execution;
        }
      },
    });
    await new Promise<void>((resolve) => {
      const check = () => (restoredExec ? resolve() : setTimeout(check, 10));
      check();
    });
    engine2.dispose();
    return restoredExec;
  });
  expect(execution).toBe('snapshot');
});

test('handles reentrant setScene(null) from worker.terminate() without throwing or leaking borrowed snapshots', async ({
  page,
}) => {
  const handle = await overview(page);
  const result = await handle.evaluate(({ engine, hooks }) => {
    const { layout } = window.runtimeLab;
    const replacement = layout.packScene(
      layout.layoutGraph({
        containers: [{ id: 'root', parentId: null }],
        nodes: [{ id: 'n0', containerId: 'root' }],
        landmarks: [],
        edges: [],
      }).scene,
    );
    const events: string[] = [];
    hooks.onTerminate = () => {
      events.push('terminate');
      engine.setScene(null);
    };
    engine.setScene(replacement);
    // Replacement was aborted by reentrant setScene(null); mounting it again must succeed (not leaked in borrowed).
    engine.setScene(replacement);
    const mountedId = engine.interaction.getTarget('n0')?.id ?? null;
    engine.dispose();
    return { events, mountedId };
  });
  expect(result).toEqual({ events: ['terminate'], mountedId: 'n0' });
});

test('emits revoked when setScene(null) clears an active progressive graph', async ({ page }) => {
  await runtimePage(page);
  const stages = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    const stages: string[] = [];
    const engine = lab.mount({
      workerFactory: () => {
        throw new Error('main');
      },
      graph: {
        input: {
          containers: [{ id: 'root', parentId: null }],
          nodes: [{ id: 'n0', containerId: 'root' }],
          landmarks: [],
          edges: [],
        },
        version: { source: 's', view: 'v', data: '1', access: 'a', layout: 'l' },
      },
      lod: { maxInstances: 1000 },
      onGraphState(event) {
        stages.push(event.stage);
      },
    });
    await new Promise<void>((resolve) => {
      const check = () => (stages.includes('ready') ? resolve() : setTimeout(check, 10));
      check();
    });
    engine.setScene(null);
    engine.dispose();
    return stages;
  });
  expect(stages).toContain('revoked');
});

test('handles reentrant setScene(snapshot) inside pyramid abort during setGraph without crash or borrowed leak', async ({
  page,
}) => {
  await runtimePage(page);
  const result = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    const { layout } = lab;
    const input = {
      containers: [{ id: 'root', parentId: null }],
      nodes: [{ id: 'n0', containerId: 'root' }],
      landmarks: [],
      edges: [],
    };
    const parts = new Map<number, ArrayBuffer>();
    const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
    const root = layout.buildLayoutPyramid(
      input,
      {
        version: { source: 's', view: 'v', data: '1', access: 'a', layout: 'l' },
        limits,
      },
      (ref, part) => {
        parts.set(ref.partId, part);
      },
    );
    const replacement = layout.packScene(layout.layoutGraph(input).scene);
    const graphEvents: string[] = [];
    const engine = lab.mount({
      scene: {
        limits,
        cache: limits,
        source: {
          root,
          loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
          locate: () => Promise.resolve(null),
          loadPart(_ref, signal) {
            signal.addEventListener('abort', () => {
              engine.setScene(replacement);
            });
            return new Promise<ArrayBuffer>(() => {});
          },
        },
      },
      lod: { maxInstances: 4096 },
      onGraphState(event) {
        graphEvents.push(event.stage);
      },
    });
    await lab.ticks(2);
    // Switching from loading pyramid -> setGraph aborts loadPart, which reentrantly installs replacement.
    engine.setGraph(
      {
        input,
        version: { source: 's', view: 'v', data: '2', access: 'a', layout: 'l' },
        workerFactory: () => {
          throw new Error('main');
        },
      },
      { lod: { maxInstances: 4096 } },
    );
    await lab.ticks(2);
    const targetWhileMounted = engine.interaction.getTarget('n0')?.id ?? null;
    const hasInstallation = engine.interaction.installation !== null;
    engine.setScene(null);
    // Verify replacement was NOT leaked in borrowed set.
    engine.setScene(replacement);
    const targetAfterRemount = engine.interaction.getTarget('n0')?.id ?? null;
    engine.dispose();
    return { targetWhileMounted, hasInstallation, targetAfterRemount, graphEvents };
  });
  expect(result).toEqual({
    targetWhileMounted: 'n0',
    hasInstallation: false,
    targetAfterRemount: 'n0',
    graphEvents: [],
  });
});

test('disposing during a mid-upload GL error does not crash or emit post-disposal state changes', async ({
  page,
}) => {
  await runtimePage(page);
  const outcome = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    const input = {
      containers: [{ id: 'root', parentId: null }],
      nodes: Array.from({ length: 64 }, (_, i) => ({ id: 'n' + i, containerId: 'root' })),
      landmarks: [],
      edges: [],
    };
    const states: string[] = [];
    const graphStages: string[] = [];
    let hookFired = false;
    let disposed = false;
    let postDisposalState = false;
    let disposeError: string | null = null;
    let disposedBeforeReady = false;
    const engine = lab.mount({
      graph: {
        input,
        version: { source: 's', view: 'v', data: '1', access: 'a', layout: 'l' },
        workerFactory: () => {
          throw new Error('main');
        },
      },
      lod: { maxInstances: 4096 },
      onStateChange(state) {
        states.push(state);
        if (disposed && state !== 'disposed') {
          postDisposalState = true;
        }
      },
      onGraphState(event) {
        graphStages.push(event.stage);
      },
    });
    const gl = lab.gl;
    const origBufferData = gl.bufferData.bind(gl);
    const origBufferDataDesc = Object.getOwnPropertyDescriptor(gl, 'bufferData');
    const restoreBufferData = () => {
      if (origBufferDataDesc) {
        Object.defineProperty(gl, 'bufferData', origBufferDataDesc);
      }
    };
    Object.defineProperty(gl, 'bufferData', {
      configurable: true,
      writable: true,
      value: (...args: Parameters<WebGL2RenderingContext['bufferData']>) => {
        origBufferData(...args);
        if (!hookFired && states.includes('ready') && graphStages.includes('loading')) {
          hookFired = true;
          restoreBufferData();
          disposedBeforeReady = !graphStages.includes('ready');
          // Inject a real GL error mid-batch and synchronously dispose while batchSceneChunks is on stack.
          gl.enable(0);
          disposed = true;
          try {
            engine.dispose();
          } catch (error) {
            disposeError = String(error);
          }
        }
      },
    });
    try {
      for (let i = 0; i < 60 && !hookFired; i++) {
        await lab.ticks(1);
      }
      await lab.ticks(2);
    } finally {
      restoreBufferData();
    }
    return {
      hasGl: gl !== null,
      hookFired,
      disposedBeforeReady,
      disposeError,
      postDisposalState,
      states,
      endState: engine.getStats().state,
    };
  });
  expect(outcome.hasGl).toBe(true);
  expect(outcome.hookFired).toBe(true);
  expect(outcome.disposedBeforeReady).toBe(true);
  expect(outcome.disposeError).toBeNull();
  expect(outcome.postDisposalState).toBe(false);
  expect(outcome.states).toEqual(['ready', 'disposed']);
  expect(outcome.endState).toBe('disposed');
});

test('delivers failed graph state on GPU error during mode-switch teardown, keeps setScene/patchAttribute consistent across reentrancy, and flushes revokeGraph', async ({
  page,
}) => {
  await runtimePage(page);
  const outcome = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    const input = {
      containers: [{ id: 'root', parentId: null }],
      nodes: [
        { id: 'n0', containerId: 'root' },
        { id: 'n1', containerId: 'root' },
      ],
      landmarks: [],
      edges: [],
    };
    const patchBufferData = (
      gl: WebGL2RenderingContext,
      fn: (...args: Parameters<WebGL2RenderingContext['bufferData']>) => void,
    ): (() => void) => {
      const desc = Object.getOwnPropertyDescriptor(gl, 'bufferData');
      Object.defineProperty(gl, 'bufferData', {
        configurable: true,
        writable: true,
        value: fn,
      });
      return () => {
        if (desc) {
          Object.defineProperty(gl, 'bufferData', desc);
        }
      };
    };
    // 1. Cleared engine -> setGraph(B) with accumulated GL error during mode-switch teardown.
    const events1: string[] = [];
    const engine1 = lab.mount({
      scene: lab.layout.packScene(lab.layout.layoutGraph(input).scene),
      onStateChange(state) {
        events1.push('backend:' + state);
      },
      onGraphState(event) {
        events1.push('graph:' + event.stage);
      },
    });
    await lab.ticks(2);
    engine1.setScene(null);
    const gl1 = lab.gl;
    gl1.enable(0);
    engine1.setGraph(
      {
        input,
        version: { source: 's', view: 'v', data: '1', access: 'a', layout: 'l' },
        workerFactory: () => {
          throw new Error('main');
        },
      },
      { lod: { maxInstances: 4096 } },
    );
    await lab.ticks(2);
    engine1.dispose();

    // 2. Throwing pending pyramid abort during mode-switch GPU teardown still delivers graph:failed & backend:failed and propagates error.
    const events2: string[] = [];
    let loadStarted = false;
    let abortThrew = false;
    const pyramidLimits = { maxBytes: 2_097_152, maxRecords: 32_768 };
    const pyramidRoot = lab.layout.buildLayoutPyramid(
      input,
      {
        version: { source: 'p', view: 'v', data: '1', access: 'a', layout: 'l' },
        limits: pyramidLimits,
      },
      () => {},
    );
    const engine2 = lab.mount({
      scene: {
        source: {
          root: pyramidRoot,
          loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
          locate: () => Promise.resolve(null),
          loadPart() {
            loadStarted = true;
            return new Promise<ArrayBuffer>(() => {});
          },
        },
        limits: pyramidLimits,
        cache: pyramidLimits,
      },
      lod: { maxInstances: 4096 },
      onStateChange(state) {
        events2.push('backend:' + state);
      },
      onGraphState(event) {
        events2.push('graph:' + event.stage);
      },
    });
    await lab.ticks(2);
    const gl2 = lab.gl;
    gl2.enable(0);
    const origAbortDesc = Object.getOwnPropertyDescriptor(AbortController.prototype, 'abort')!;
    const restoreAbort = () => {
      Object.defineProperty(AbortController.prototype, 'abort', origAbortDesc);
    };
    Object.defineProperty(AbortController.prototype, 'abort', {
      configurable: true,
      writable: true,
      value(this: AbortController, reason?: unknown) {
        restoreAbort();
        Reflect.apply(origAbortDesc.value as (reason?: unknown) => void, this, [reason]);
        abortThrew = true;
        throw new Error('abort boom');
      },
    });
    let caught: string | null = null;
    try {
      engine2.setGraph(
        {
          input,
          version: { source: 's', view: 'v', data: '3', access: 'a', layout: 'l' },
          workerFactory: () => ({
            postMessage() {},
            addEventListener() {},
            removeEventListener() {},
            terminate() {},
          }),
        },
        { lod: { maxInstances: 4096 } },
      );
    } catch (error) {
      caught = error instanceof Error ? error.message : String(error);
    } finally {
      restoreAbort();
    }
    await lab.ticks(2);
    engine2.dispose();

    // 3. Reentrant selection during upload, attribute updates during publication
    // and no second access to host geometry when synchronizing highlights.
    const baseScene = lab.layout.packScene(lab.layout.layoutGraph(input).scene);
    const input2 = {
      containers: [{ id: 'root', parentId: null }],
      nodes: [
        { id: 'n0', containerId: 'root' },
        { id: 'n1', containerId: 'root' },
        { id: 'only2', containerId: 'root' },
      ],
      landmarks: [],
      edges: [],
    };
    const nextSceneRaw = lab.layout.packScene(lab.layout.layoutGraph(input2).scene);
    const nextScene = { ...nextSceneRaw };
    let reenteredSelect = false;
    let patchedInCallback = false;
    const engine3 = lab.mount({
      scene: baseScene,
      interaction: {
        defaultSelection: ['n0'],
        onSelectionChange(event) {
          if (
            !patchedInCallback &&
            event.previous.includes('only2') &&
            !event.next.includes('only2') &&
            engine3.interaction.getTarget('n0')
          ) {
            patchedInCallback = true;
            engine3.patchAttribute('n0', 'metric', 0.9);
          }
        },
      },
    });
    await lab.ticks(2);
    const gl3 = lab.gl;
    const origBuf3 = gl3.bufferData.bind(gl3);
    const restoreNextBuf = patchBufferData(gl3, (...args) => {
      origBuf3(...args);
      if (!reenteredSelect) {
        reenteredSelect = true;
        engine3.interaction.select('root');
      }
    });
    try {
      engine3.setScene(nextScene);
    } finally {
      restoreNextBuf();
    }
    const only2Target = engine3.interaction.getTarget('only2')?.id ?? null;
    const selectedAfter = [...engine3.interaction.selection];

    // Selecting 'only2' and switching back to baseScene triggers onSelectionChange during presentation.setScene -> patchAttribute('n0', 'metric', 0.9).
    engine3.interaction.select('only2');
    engine3.setScene(baseScene);

    // A second read during highlight upload would enqueue an unbounded
    // sequence of selection updates. Bound this probe even on a regression.
    engine3.interaction.select('n0');
    let reads = 0;
    const captured = {
      ...nextSceneRaw,
      get chunks() {
        if (++reads > 1 && reads < 16) {
          engine3.interaction.select(reads % 2 === 0 ? 'n1' : 'n0');
        }
        return nextSceneRaw.chunks;
      },
    };
    engine3.setScene(captured);
    const selectedOnce = [...engine3.interaction.selection];
    const remountedTarget = engine3.interaction.getTarget('only2')?.id ?? null;
    engine3.dispose();

    // 4. Reentrant setWorldPack inside worker.terminate() during revokeGraph still delivers revoked and flushes subscribers.
    const events4: string[] = [];
    const sub4: number[] = [];
    let termSwitchedPack = false;
    const engine4 = lab.mount({
      graph: {
        input,
        version: { source: 's', view: 'v', data: '4', access: 'a', layout: 'l' },
        workerFactory: () => ({
          postMessage() {},
          addEventListener() {},
          removeEventListener() {},
          terminate() {
            if (!termSwitchedPack) {
              termSwitchedPack = true;
              engine4.setWorldPack(lab.api.Prisms);
            }
          },
        }),
      },
      lod: { maxInstances: 4096 },
      onGraphState(event) {
        events4.push(event.stage);
      },
    });
    await lab.ticks(2);
    engine4.interaction.subscribe(() => sub4.push(engine4.interaction.selection.length));
    engine4.revokeGraph();
    engine4.dispose();

    // 5. Reentrant setGraph(B) inside setPreviews getter skips stale previews, and setScene(null) inside worker.terminate() still delivers revoked.
    const events5: string[] = [];
    let swappedInPreviews = false;
    let clearedInTerminate = false;
    const engine5 = lab.mount({
      graph: {
        input,
        version: { source: 's', view: 'v', data: '5a', access: 'a', layout: 'l' },
        workerFactory: () => ({
          postMessage() {},
          addEventListener() {},
          removeEventListener() {},
          terminate() {},
        }),
      },
      lod: { maxInstances: 4096 },
      onGraphState(event) {
        events5.push(event.stage);
      },
    });
    await lab.ticks(2);
    // The catalog lookup must run only if the graph survives preview capture.
    const specimenId = '__stale_missing_specimen__';
    const rectCss = { x: 10, y: 10, width: 120, height: 110 };
    engine5.setPreviews([
      {
        key: 'stale',
        specimenId,
        mode: 'plan',
        get rectCss() {
          if (!swappedInPreviews) {
            swappedInPreviews = true;
            engine5.setGraph(
              {
                input,
                version: { source: 's', view: 'v', data: '5b', access: 'a', layout: 'l' },
                workerFactory: () => ({
                  postMessage() {},
                  addEventListener() {},
                  removeEventListener() {},
                  terminate() {
                    if (!clearedInTerminate) {
                      clearedInTerminate = true;
                      engine5.setScene(null);
                    }
                  },
                }),
              },
              { lod: { maxInstances: 4096 } },
            );
          }
          return rectCss;
        },
      },
    ]);
    let previewError: string | null = null;
    try {
      engine5.setPreviews([{ key: 'ctrl', specimenId, mode: 'plan', rectCss }]);
    } catch (error) {
      previewError = error instanceof Error ? error.message : String(error);
    }
    await lab.ticks(2);
    engine5.setScene(null);
    engine5.dispose();

    return {
      hasGl1: gl1 !== null,
      hasGl2: gl2 !== null,
      events1: events1.filter((e) => e.endsWith('failed')),
      events2: events2.filter((e) => e.endsWith('failed')),
      loadStarted,
      abortThrew,
      caught,
      reenteredSelect,
      patchedInCallback,
      only2Target,
      selectedAfter,
      reads,
      selectedOnce,
      remountedTarget,
      termSwitchedPack,
      events4,
      sub4Count: sub4.length,
      swappedInPreviews,
      clearedInTerminate,
      previewError,
      events5,
    };
  });
  expect(outcome.hasGl1).toBe(true);
  expect(outcome.hasGl2).toBe(true);
  expect(outcome.events1).toEqual(['graph:failed', 'backend:failed']);
  expect(outcome.loadStarted).toBe(true);
  expect(outcome.abortThrew).toBe(true);
  expect(outcome.caught).toBe('abort boom');
  expect(outcome.events2).toEqual(['graph:failed', 'backend:failed']);
  expect(outcome.reenteredSelect).toBe(true);
  expect(outcome.patchedInCallback).toBe(true);
  expect(outcome.only2Target).toBe('only2');
  expect(outcome.selectedAfter).toEqual(['root']);
  expect(outcome.reads).toBe(1);
  expect(outcome.selectedOnce).toEqual(['n0']);
  expect(outcome.remountedTarget).toBe('only2');
  expect(outcome.termSwitchedPack).toBe(true);
  expect(outcome.events4).toContain('revoked');
  expect(outcome.sub4Count).toBeGreaterThanOrEqual(1);
  expect(outcome.swappedInPreviews).toBe(true);
  expect(outcome.clearedInTerminate).toBe(true);
  expect(outcome.previewError).toMatch(/Unknown preview specimen/);
  expect(outcome.events5).toContain('revoked');
});

async function openingProbes(page: Page, move: boolean) {
  await runtimePage(page);
  const url = 'https://runtime.test/benchmark/open-page.mjs';
  await page.route(url, (route) =>
    route.fulfill({ path: 'benchmark/open-page.mjs', contentType: 'text/javascript' }),
  );
  await page.evaluate(monitorDisplay, false);
  return page.evaluate(async (move) => {
    const { api } = window.runtimeLab;
    const host = document.createElement('main');
    host.style.cssText = 'position:fixed;inset:0';
    document.body.append(host);
    const input = {
      containers: [{ id: 'c0', parentId: null }],
      nodes: Array.from({ length: 2000 }, (_, i) => ({
        id: 'n' + i,
        containerId: 'c0',
        heightEnvelope: i === 0 ? 32 : 1,
      })),
      edges: [],
      landmarks: [],
    };
    let engine: ReturnType<typeof api.mount>;
    const seeds: (string | null)[] = [];
    function mount(...[container, options]: Parameters<typeof api.mount>) {
      engine = api.mount(container, {
        ...options,
        interaction: {
          ...options.interaction,
          onHoverChange(event) {
            seeds.push(event.next?.id ?? null);
            options.interaction?.onHoverChange?.(event);
          },
        },
        onFrame(id) {
          const root = engine.interaction.getTarget('c0')!.bounds;
          const { x, y } = engine.project(root.maxU - 0.25, root.maxV - 0.25, 0, { x: 0, y: 0 });
          host.querySelector('canvas')!.dispatchEvent(
            new PointerEvent('pointermove', {
              bubbles: true,
              pointerId: 1,
              pointerType: 'mouse',
              clientX: x,
              clientY: y,
            }),
          );
          const xBefore = window.screenX;
          if (move) {
            Object.defineProperty(window, 'screenX', { configurable: true, value: xBefore + 1920 });
          }
          options.onFrame!(id);
          if (move) {
            Object.defineProperty(window, 'screenX', { configurable: true, value: xBefore });
          }
        },
      });
      return engine;
    }
    const screen = Object.assign(window, {
      __m1WindowOrigin: [window.screenX, window.screenY],
      input,
      api: { mount },
    });
    const { start } = await import('../benchmark/open-page.mjs');
    const report = await start({
      hash: 'seed',
      viewMode: 'plan',
      maxInstances: 200000,
      peak: 'n0',
    });
    engine!.dispose();
    return {
      seeds,
      visible: report.frames.map((f) => f.surface.visible),
      interrupted: Reflect.get(screen, 'displayInterrupted') === true,
      errors: report.errors,
      hits: report.frames.map((f) => [f.ground?.hit?.id, f.tower?.hit?.id]),
    };
  }, move);
}

test('remembers a move during the frame even after returning to the same display', async ({
  page,
}) => {
  const result = await openingProbes(page, true);
  expect(result.visible[0]).toBe(false);
  expect(result.interrupted).toBe(true);
});

test('opening probes resolve both targets after hovering the same ground', async ({ page }) => {
  const results = await openingProbes(page, false);
  expect(results.interrupted).toBe(false);
  expect(results.errors).toEqual([]);
  expect(results.seeds).toContain('c0');
  expect(results.hits.length).toBeGreaterThan(0);
  for (const pair of results.hits) {
    expect(pair).toEqual(['c0', 'n0']);
  }
});

test('retains target highlights from the presented overview through complete delivery', async ({
  page,
}) => {
  const handle = await overview(page);
  await handle.evaluate(({ engine }) => {
    const { minU, minV, maxU, maxV } = engine.interaction.getTarget('summit')!.bounds;
    engine.flyTo({ centerU: (minU + maxU) / 2, centerV: (minV + maxV) / 2, zoom: 36 }, 0);
    engine.setTargetHighlights(['summit', 'cell-8']);
  });
  const read = () =>
    handle.evaluate(({ engine, states }) => {
      const frame = engine.getPresentedCamera();
      if (!frame || !engine.getStats().idle) {
        return null;
      }
      const target = engine.getPresentedTarget(frame.frameId, 'summit');
      const objects = engine.queryPresentedObjects(frame.frameId, {
        x: 0,
        y: 0,
        width: frame.widthCss,
        height: frame.heightCss,
      });
      const hit = engine.pickPresented(frame.frameId, 320, 210);
      return {
        stage: states.at(-1)?.stage,
        representation: target?.kind !== 'container' ? target?.representation : null,
        queried: objects?.find((object) => object.id === 'summit')?.representation,
        picked: hit?.kind === 'landmark' ? hit.id : null,
        highlights: engine.highlightedTargetIds,
        selection: engine.interaction.selection,
        edge: engine.highlightedEdgeId,
      };
    });
  const stable = { highlights: ['summit', 'cell-8'], selection: [], edge: null, picked: 'summit' };
  await expect
    .poll(read)
    .toEqual({ ...stable, stage: 'overview', representation: 'peak', queried: 'peak' });
  await handle.evaluate(({ release }) => release!());
  await expect
    .poll(read)
    .toEqual({ ...stable, stage: 'ready', representation: 'exact', queried: 'exact' });
  await handle.evaluate(({ engine }) => engine.revokeGraph());
  expect(await handle.evaluate(({ engine }) => engine.highlightedTargetIds)).toEqual([]);
});
