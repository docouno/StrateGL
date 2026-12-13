import { expect, test, type Page } from '@playwright/test';
import type { GraphInstallation, GraphSnapshot, GraphSource, GraphState } from 'strategl';
import { runtimePage } from './runtime-fixture.js';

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
    structuredClone(borrowed, { transfer: [borrowed.result.index.buffer] });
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
    new Uint8Array(damaged.result.index.buffer)[0] = 0;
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
    const worldPack = structuredClone(lab.api.Prisms);
    Object.assign(worldPack.assemblies[0]!.variants[0]!.stages[0]!, {
      boxes: Array.from({ length: 256 }, (_, i) => ({
        min: [0, 0, i / 256],
        max: [1, 1, (i + 1) / 256],
        material: 'accent',
      })),
    });
    // Let CPU preparation finish in one slice. Each subsequent GPU upload
    // costs more than the slice budget, regardless of the machine speed.
    performance.now = () => lab.trace.writes.length * 6;
    let atStartup = -1;
    let pages = 0;
    let tasks = 0;
    const done = new Promise<void>((resolve, reject) => {
      lab.mount({
        viewMode: 'plan',
        worldPack,
        lod: { maxInstances: 4096 },
        graph: {
          version: { source: 'db', view: 'all', data: 'v1', access: 'private', layout: 'grid' },
          input: {
            containers: [{ id: 'root', parentId: null }],
            nodes: Array.from({ length: 384 }, (_, i) => ({ id: 'n' + i, containerId: 'root' })),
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
            atStartup = pages;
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
          if (lab.trace.writes.at(-1)!.bytes > 256 * 1024) {
            pages++;
            if (!uploading) {
              uploading = true;
              tasks++;
              queueMicrotask(() => {
                uploading = false;
              });
            }
          }
        },
      }),
    });
    await done;
    return { atStartup, pages, tasks };
  });
  expect(result.atStartup).toBe(0);
  expect(result.pages).toBeGreaterThan(2);
  expect(result.tasks).toBeGreaterThan(2);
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

test('revocation invalidates preparation even when no graph is installed yet', async ({ page }) => {
  const handle = await overview(page);
  await handle.evaluate(({ engine }) => engine.revokeGraph());
  await expect(
    handle.evaluate(({ engine, source, options }) => {
      engine.setGraph(
        {
          ...source,
          get initialSnapshot(): GraphSnapshot {
            engine.revokeGraph();
            return {} as GraphSnapshot;
          },
        },
        options,
      );
    }),
  ).rejects.toThrow('Source changed');
  await page.evaluate(() => window.runtimeLab.ticks(3));
  expect(await page.evaluate(cleared)).toEqual(empty);
  expect(await handle.evaluate(({ states }) => states.at(-1)?.stage)).toBe('revoked');
});

for (const stage of ['revoked', 'cancelled'] as const) {
  test('stops reading accented containers and cache data when ' + stage, async ({ page }) => {
    const handle = await overview(page);
    const result = await handle.evaluate(({ engine, source, options }, stage) => {
      const reads: string[] = [];
      const abort = new AbortController();
      const containers = source.input.containers.map(({ id, parentId }) => ({
        parentId,
        get id() {
          reads.push(id);
          if (stage === 'revoked') {
            engine.revokeGraph();
          } else {
            abort.abort();
          }
          return id;
        },
      }));
      try {
        engine.setGraph(
          {
            ...source,
            input: { ...source.input, containers },
            signal: abort.signal,
            get initialSnapshot(): GraphSnapshot {
              reads.push('snapshot');
              return {} as GraphSnapshot;
            },
          },
          { ...options, containerAccents: new Map([['inner', '#ffffff']]) },
        );
        return { reads, rejected: false };
      } catch (error) {
        return { reads, rejected: error instanceof RangeError };
      }
    }, stage);
    expect(result).toEqual({ reads: ['root'], rejected: stage === 'revoked' });
    await expect.poll(() => handle.evaluate(({ states }) => states.at(-1)?.stage)).toBe(stage);
    expect(await page.evaluate(cleared)).toEqual(empty);
  });
}

test('cancels a replacement before reading released input or display options', async ({ page }) => {
  const handle = await overview(page);
  const events = await handle.evaluate(async ({ engine, source, options, states }) => {
    const start = states.length;
    const lateReads: string[] = [];
    let closed = 0;
    for (const step of ['before', 'budget', 'iterator', 'next', 'pair', 'row']) {
      const abort = new AbortController();
      const released = (): never => {
        lateReads.push(step);
        throw new Error('Read after cancellation at ' + step);
      };
      const accents = new Map([['root', '#ffffff']]);
      const containers = new Proxy(source.input.containers, {
        getOwnPropertyDescriptor(rows, key) {
          if (step === 'row' && key === '0') {
            abort.abort();
          }
          return Reflect.getOwnPropertyDescriptor(rows, key);
        },
        get(rows, key): unknown {
          return abort.signal.aborted ? released() : Reflect.get(rows, key);
        },
      });
      if (step === 'before') {
        abort.abort();
      }
      if (step === 'next') {
        const iterate = () => ({
          get next() {
            abort.abort();
            return Object.defineProperty(released, 'bind', { get: released });
          },
          return() {
            closed++;
            return { done: true };
          },
        });
        Object.defineProperty(iterate, 'call', { get: released });
        Object.defineProperty(accents, Symbol.iterator, { value: iterate });
      }
      if (step === 'iterator') {
        Object.defineProperty(accents, Symbol.iterator, {
          value: () => ({
            next: () => ({
              get done() {
                abort.abort();
                return false;
              },
              get value() {
                return released();
              },
            }),
            return() {
              closed++;
              return { done: true };
            },
          }),
        });
      }
      if (step === 'pair') {
        Object.defineProperty(accents, Symbol.iterator, {
          *value() {
            const pair = ['root', '#ffffff'];
            Object.defineProperty(pair, 0, {
              get() {
                abort.abort();
                return 'root';
              },
            });
            Object.defineProperty(pair, 1, { get: released });
            yield pair;
          },
        });
      }
      engine.setGraph(
        {
          ...source,
          signal: abort.signal,
          get input() {
            return abort.signal.aborted ? released() : { ...source.input, containers };
          },
        },
        {
          get lod() {
            if (step === 'budget') {
              abort.abort();
              return {
                get maxInstances() {
                  return released();
                },
              };
            }
            return options.lod;
          },
          get containerAccents() {
            return abort.signal.aborted ? released() : accents;
          },
        },
      );
      await Promise.resolve();
    }
    return { stages: states.slice(start).map((state) => state.stage), lateReads, closed };
  });
  expect(events).toEqual({ stages: Array(6).fill('cancelled'), lateReads: [], closed: 2 });
  expect(await page.evaluate(cleared)).toEqual(empty);
});

test('reads accented containers by index and stops before a cancelled cache lookup', async ({
  page,
}) => {
  const handle = await overview(page);
  await handle.evaluate(({ engine, source, options }) => {
    const containers = source.input.containers.slice();
    Object.defineProperty(containers, Symbol.iterator, { value: () => [][Symbol.iterator]() });
    engine.setGraph(
      { ...source, input: { ...source.input, containers } },
      { ...options, containerAccents: new Map([['root', '#ffffff']]) },
    );
  });
  await expect.poll(() => handle.evaluate(({ states }) => states.at(-1)?.stage)).toBe('ready');
  for (const field of ['version', 'layout'] as const) {
    const count = await handle.evaluate(({ engine, source, states, options }, field) => {
      const abort = new AbortController();
      const count = states.length;
      engine.setGraph(
        {
          ...source,
          signal: abort.signal,
          version: {
            ...source.version,
            get source() {
              if (field === 'version') {
                abort.abort();
              }
              return 'replacement';
            },
          },
          layout: {
            get origin() {
              if (field === 'layout') {
                abort.abort();
              }
              return { u: 1, v: 2 };
            },
          },
          get initialSnapshot(): GraphSnapshot {
            throw new Error('Already released');
          },
        },
        options,
      );
      return count;
    }, field);
    await expect
      .poll(() =>
        handle.evaluate(
          ({ states }, count) => states.slice(count).map((event) => event.stage),
          count,
        ),
      )
      .toEqual(['cancelled']);
    expect(await page.evaluate(cleared)).toEqual(empty);
  }
});

test('releasing a cache from its first getter stops reading the envelope', async ({ page }) => {
  const handle = await overview(page);
  const reads = await handle.evaluate(({ engine, source, options }) => {
    const reads: string[] = [];
    const initialSnapshot = {
      get format() {
        engine.revokeGraph();
        return 'strategl.graph.3' as const;
      },
      get version() {
        reads.push('version');
        return source.version;
      },
    } as GraphSnapshot;
    try {
      engine.setGraph({ ...source, initialSnapshot }, options);
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
    }
    return reads;
  });
  expect(reads).toEqual([]);
  expect(await page.evaluate(cleared)).toEqual(empty);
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

for (const revoke of [true, false]) {
  test(
    'discards a scene when an ID getter installs a ' + (revoke ? 'revoked' : 'live') + ' graph',
    async ({ page }) => {
      const handle = await overview(page, true);
      const during = await handle.evaluate(({ engine, source, options, hooks }, revoke) => {
        const lab = window.runtimeLab;
        const { interaction } = engine;
        const next = lab.layout.packScene(lab.scene());
        const { id } = next.nodes[0]!;
        let replaced = false;
        hooks.onGraphState = ({ stage, installation }) => {
          if (stage === 'loading') {
            try {
              interaction.sync({ installation, selection: [id] });
            } catch (error) {
              if (!(error instanceof RangeError)) {
                throw error;
              }
            }
          }
        };
        Object.defineProperty(next.nodes[0]!, 'id', {
          get() {
            if (!replaced && !interaction.getTarget('summit')) {
              replaced = true;
              engine.setGraph(source, options);
              if (revoke) {
                engine.revokeGraph();
              }
            }
            return id;
          },
        });
        try {
          engine.setScene(next);
        } catch (error) {
          if (!(error instanceof RangeError)) {
            throw error;
          }
        }
        return { replaced, target: interaction.getTarget(id) };
      }, revoke);
      expect(during).toEqual({ replaced: true, target: null });
      await expect
        .poll(() => handle.evaluate(({ states }) => states.at(-1)?.stage))
        .toBe(revoke ? 'revoked' : 'ready');
      expect(await handle.evaluate(({ engine }) => engine.interaction.selection)).toEqual([]);
    },
  );
}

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

for (const field of ['pose', 'bounds', 'options', 'entity'] as const) {
  test(
    'preserves the graph fit after replacement while reading camera ' + field,
    async ({ page }) => {
      const handle = await overview(page);
      const accepted = await handle.evaluate(({ engine, source, options }, field) => {
        const { bounds } = engine.interaction.getTarget('summit')!;
        engine.setViewMode(field === 'bounds' ? 'isometric' : 'plan');
        let offset = 0;
        const replace = () => {
          engine.revokeGraph();
          offset = -1_000_000;
          engine.setGraph(
            {
              ...source,
              layout: { origin: { u: offset, v: offset } },
              version: { ...source.version, layout: 'far' },
            },
            options,
          );
        };
        if (field === 'pose') {
          engine.flyTo({
            get centerU() {
              replace();
              return bounds.minU;
            },
            get centerV(): number {
              throw new Error('Read a released pose');
            },
            zoom: 8,
          });
        } else if (field === 'bounds') {
          engine.fitBounds({
            ...bounds,
            get minU() {
              const value = bounds.minU + offset;
              replace();
              return value;
            },
            get maxU() {
              return bounds.maxU + offset;
            },
          });
        } else if (field === 'options') {
          engine.fitBounds(bounds, {
            get durationMs() {
              replace();
              return -1;
            },
          });
        } else {
          return engine.flyToEntity('summit', {
            get paddingCss() {
              replace();
              return 5;
            },
            get durationMs(): number {
              throw new Error('Read released fit options');
            },
          });
        }
        return undefined;
      }, field);
      expect(accepted).toBe(field === 'entity' ? false : undefined);
      await expect
        .poll(() => handle.evaluate(({ states }) => states.at(-1)))
        .toMatchObject({ stage: 'ready', version: { layout: 'far' } });
      const stats = await handle.evaluate(({ engine }) => engine.getStats());
      expect(stats.visibleInstances).toBeGreaterThan(0);
      expect(stats.submittedInstances).toBeGreaterThan(0);
    },
  );
}

test('cancels a camera fit when a graph intervenes between identical scenes', async ({ page }) => {
  const handle = await overview(page);
  const result = await handle.evaluate(({ engine, source, options }) => {
    const lab = window.runtimeLab;
    const scene = lab.layout.packScene(lab.scene());
    engine.setScene(scene);
    const accepted = engine.flyToEntity('test-0', {
      get paddingCss() {
        engine.setGraph(source, options);
        engine.setScene(scene);
        return 10;
      },
    });
    return { accepted, center: engine.project(8, 8, 0, { x: 0, y: 0 }) };
  });
  expect(result).toEqual({ accepted: false, center: { x: 320, y: 210 } });
});

for (const action of ['setGraph', 'setScene', 'dispose'] as const) {
  test('stops reading a world pack and its released scene on ' + action, async ({ page }) => {
    const handle = await overview(page);
    const result = await handle.evaluate(({ engine, source, options }, action) => {
      const { api, layout, scene } = window.runtimeLab;
      const snapshot = layout.packScene(scene());
      engine.setScene(snapshot, action === 'setScene' ? undefined : options);
      const { schemaVersion } = snapshot;
      let released = false;
      const reads: string[] = [];
      Object.defineProperty(snapshot, 'schemaVersion', {
        get() {
          if (released) {
            reads.push('snapshot');
          }
          return schemaVersion;
        },
      });
      try {
        engine.setWorldPack({
          ...api.Prisms,
          get id() {
            if (action === 'setGraph') {
              engine.setGraph(source, options);
            } else if (action === 'setScene') {
              engine.setScene(layout.packScene(scene()));
            } else {
              engine.dispose();
            }
            released = true;
            return api.Prisms.id;
          },
          get field() {
            reads.push('pack');
            return api.Prisms.field;
          },
        });
      } catch (error) {
        return { released, reads, error: error instanceof Error && error.message };
      }
    }, action);
    expect(result).toEqual({
      released: true,
      reads: [],
      error: 'Scene changed during preparation',
    });
    if (action === 'setGraph') {
      await expect.poll(() => handle.evaluate(({ states }) => states.at(-1)?.stage)).toBe('ready');
    }
  });
}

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
