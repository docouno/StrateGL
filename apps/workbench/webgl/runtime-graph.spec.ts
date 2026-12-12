import { expect, test, type Page } from '@playwright/test';
import type { GraphInstallation, GraphSnapshot, GraphSource, GraphState } from 'strategl';
import { runtimePage } from './runtime-fixture.js';

async function start(page: Page, controlled = false, revokeOnReady = false) {
  await runtimePage(page);
  return page.evaluateHandle(
    ({ controlled, revokeOnReady }) => {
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
      let snapshot: GraphSnapshot | undefined;
      let installation: GraphInstallation;
      let worker: Worker;
      let release: (() => void) | undefined;
      let stopped = 0;
      const abort = new AbortController();
      const record = (event: GraphState) => {
        states.push(event);
        installation = event.installation;
        if (revokeOnReady && event.stage === 'ready') {
          lab.engine.revokeGraph();
        }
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
        ...(controlled ? { interaction: { selection: [], hover: null } } : {}),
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
        before,
        abort,
        source,
        options,
        engine,
        record,
      };
    },
    { controlled, revokeOnReady },
  );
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
    interaction.select('summit');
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
  await page.mouse.up();
  const next = await handle.evaluate(({ engine, stopped }) => {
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
    };
  });
  expect(next).toMatchObject({
    target: { id: 'summit', bounds: old.target.bounds, address: { kind: 'landmarks' } },
    point: { x: 320, y: 210 },
    selection: ['summit'],
    focus: 'summit',
    hover: 'summit',
    stopped: 1,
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

test('withdraws an overview and its targets on a terminal upload failure', async ({ page }) => {
  const handle = await overview(page);
  await handle.evaluate(({ engine, release }) => {
    const { gl } = window.runtimeLab;
    engine.interaction.select('summit');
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
    release!();
  });
  await expect.poll(() => handle.evaluate(({ engine }) => engine.getStats().state)).toBe('failed');
  expect(await page.evaluate(cleared)).toEqual(empty);
  expect(await handle.evaluate(({ states }) => states.at(-1)?.stage)).toBe('failed');
});

test('revocation from the ready callback suppresses the frame and cache callbacks', async ({
  page,
}) => {
  const handle = await start(page, false, true);
  await expect.poll(() => handle.evaluate(({ release }) => !!release)).toBe(true);
  const frames = await handle.evaluate(({ release }) => {
    release!();
    return window.runtimeLab.frames.length;
  });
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
