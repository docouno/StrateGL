import { expect, test } from '@playwright/test';
import type { AbortSignalLike } from 'strategl';
import type { PyramidSource } from 'strategl/layout';
import {
  cleared,
  delivery,
  descriptor,
  pyramidPage,
  readState,
  ready,
  version,
} from './pyramid-fixture.js';
import { runtimePage } from './runtime-fixture.js';

test('a retained cancellation listener and stalled lookup release every revoked map', async ({
  page,
}) => {
  await pyramidPage(page);
  await ready(page);
  const proof = await page.evaluateHandle(async () => {
    const { engine, step, ticks } = window.runtimeLab;
    const { scene } = window.pyramidLab;
    const sources: WeakRef<PyramidSource>[] = [];
    const inputs: WeakRef<AbortSignalLike>[] = [];
    const lookups: WeakRef<AbortSignal>[] = [];
    const queued: (() => void)[] = [];
    const stalled = new Promise<null>(() => {});
    for (let i = 0; i < 12; i++) {
      const source: PyramidSource = {
        ...scene.source,
        loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
        locate(_id, signal) {
          lookups.push(new WeakRef(signal));
          return stalled;
        },
      };
      sources.push(new WeakRef(source));
      engine.setScene({ ...scene, source }, { lod: { maxInstances: 32_000 } });
      await ticks(1);
      step();
      const signal: AbortSignalLike = {
        aborted: false,
        addEventListener(_type, listener) {
          queued.push(listener);
        },
        removeEventListener() {},
      };
      inputs.push(new WeakRef(signal));
      const pending = engine.pyramid!.reveal('unknown', { signal });
      engine.setScene(null);
      if ((await pending) !== 'cancelled') {
        throw new Error('Expected a pending lookup at revocation');
      }
    }
    engine.dispose();
    return { sources, inputs, lookups, queued, stalled };
  });
  const session = await page.context().newCDPSession(page);
  await session.send('HeapProfiler.collectGarbage');
  await session.detach();
  expect(
    await proof.evaluate(({ sources, inputs, lookups, queued }) => {
      const live = (refs: WeakRef<object>[]) => refs.filter((ref) => ref.deref()).length;
      return {
        listeners: queued.length,
        requests: lookups.length,
        sources: live(sources),
        inputs: live(inputs),
        lookups: live(lookups),
      };
    }),
  ).toEqual({ listeners: 12, requests: 12, sources: 0, inputs: 0, lookups: 0 });
});

test('rejects invalid source options before reading accents or calling the host', async ({
  page,
}) => {
  await runtimePage(page);
  const proof = await page.evaluate(({ root, cache }) => {
    const { host, api } = window.runtimeLab;
    let calls = 0;
    let iterations = 0;
    const source: PyramidSource = {
      root,
      loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
      locate: () => Promise.resolve(null),
      loadPart() {
        calls++;
        return Promise.resolve(new ArrayBuffer(0));
      },
    };
    const scene = { source, cache, limits: { maxBytes: 2_097_152, maxRecords: 32_768 } };
    const containerAccents = {
      [Symbol.iterator]() {
        iterations++;
        throw new Error('The caller owns this map');
      },
    };
    const rejected = [
      { containerAccents },
      { routing: true },
      { labels: [] },
      { lod: undefined },
      { lod: { maxInstances: 0 } },
      { interaction: { defaultSelection: ['n0'] } },
      { interaction: { selection: ['n0'] } },
      { interaction: { defaultHover: 'n0' } },
      { interaction: { hover: 'n0' } },
      { interaction: null },
      { interaction: { onSelectionChange: 123 } },
      { accessibility: null },
      { accessibility: { label: '   ' } },
      { accessibility: { describeTarget: 42 } },
    ].map((extra) => {
      try {
        const engine = Reflect.apply(api.mount, null, [
          host,
          { scene, lod: { maxInstances: 32_000 }, ...extra },
        ]) as ReturnType<typeof api.mount>;
        engine.dispose();
        return false;
      } catch {
        return true;
      }
    });
    return { calls, iterations, rejected };
  }, delivery());
  expect(proof).toEqual({ calls: 0, iterations: 0, rejected: Array(14).fill(true) });
});

test('rejects each stale version and part address, then retries explicitly', async ({ page }) => {
  await pyramidPage(page);
  await ready(page);
  const initial = delivery();
  const proof = await page.evaluate(async (payload) => {
    const { engine, api, step, ticks } = window.runtimeLab;
    const { prepare, calls } = window.pyramidLab;
    const { root } = payload;
    const rejected = [
      () => engine.patchAttribute('n0', 'metric', 0),
      () => engine.setWorldPack(api.Prisms),
    ].map((edit) => {
      try {
        edit();
        return false;
      } catch {
        return true;
      }
    });
    const versions = Object.keys(root.version).map((field) => ({
      ...root,
      version: { ...root.version, [field]: 'x' },
    }));
    const lod = { maxInstances: 32_000 };
    const failures = [];
    for (const ref of [...versions, { ...root, partId: root.partId + 1 }]) {
      engine.setScene(prepare({ ...payload, root: ref }), { lod });
      await ticks(1);
      const stats = step();
      failures.push([
        stats.state,
        stats.pyramid?.state,
        stats.pyramid?.error instanceof Error,
        stats.submittedInstances,
      ]);
    }
    const before = calls.length;
    for (const budget of ['limits', 'cache']) {
      for (const axis of ['maxBytes', 'maxRecords'] as const) {
        const cost = payload.rootCache;
        const short = { ...cost, [axis]: cost[axis] - 1 };
        engine.setScene({ ...prepare(payload), [budget]: short }, { lod });
        await ticks(1);
        const stats = step();
        failures.push([
          stats.state,
          stats.pyramid?.state,
          stats.pyramid?.error instanceof Error,
          stats.submittedInstances,
        ]);
      }
    }
    return { rejected, failures, before, after: calls.length };
  }, initial);
  expect(proof.rejected).toEqual([true, true]);
  expect(proof.failures).toEqual(Array(10).fill(['ready', 'error', true, 0]));
  expect(proof.before).toBe(7);
  expect(proof.after).toBe(7);
  expect(await page.evaluate(readState)).toEqual({ ...cleared, status: 'error' });
  await page.evaluate(() =>
    window.runtimeLab.engine.setScene(window.pyramidLab.scene, { lod: { maxInstances: 32_000 } }),
  );
  await ready(page);
  expect(await page.evaluate(readState)).toMatchObject({ visible: true, root: 'R' });
});

test('reports an unsupported root and keeps an empty root selectable', async ({ page }) => {
  await pyramidPage(page, { maxInstances: 1 });
  await expect
    .poll(() => page.evaluate(() => window.runtimeLab.step().pyramid?.state))
    .toBe('error');
  expect(await page.evaluate(readState)).toEqual({ ...cleared, status: 'error' });
  expect(
    await page.evaluate(() => window.runtimeLab.engine.getStats().requiredInstances),
  ).toBeGreaterThan(1);
  const empty = delivery(
    {
      containers: [{ id: 'R', parentId: null }],
      nodes: [],
      edges: [],
      landmarks: [],
    },
    { ...version, data: '2' },
  );
  await page.evaluate((empty) => {
    const { engine } = window.runtimeLab;
    engine.setScene(window.pyramidLab.prepare(empty), { lod: { maxInstances: 32_000 } });
  }, empty);
  await ready(page);
  await page.mouse.click(320, 210);
  expect(await page.evaluate(readState)).toMatchObject({
    status: 'ready',
    selection: ['R'],
    root: 'R',
    visible: true,
  });
});

for (const controlled of [false, true]) {
  test(
    'revokes a held press, idle ARIA and captured interaction with controlled=' + controlled,
    async ({ page }) => {
      await pyramidPage(page, { controlled });
      await ready(page);
      const surface = page.getByRole('application');
      await surface.press('End');
      const old = await page.evaluateHandle(
        ({ controlled }) => {
          const { engine, step } = window.runtimeLab;
          const interaction = engine.interaction;
          if (controlled) {
            interaction.sync({ installation: engine.pyramid!, selection: ['n0'], hover: 'n0' });
          } else {
            interaction.select('n0');
            interaction.setHover('n0');
          }
          step();
          return { interaction, installation: engine.pyramid! };
        },
        { controlled },
      );
      expect(await page.evaluate(readState)).toMatchObject({
        focusedId: 'n0',
        active: 'n0 in A',
        selection: ['n0'],
        visible: true,
      });
      const top = await page.evaluate(() =>
        window.runtimeLab.engine.project(4.5, 19.5, 0, { x: 0, y: 0 }),
      );
      await page.mouse.move(top.x, top.y);
      await page.mouse.down();
      await page.locator('#sentinel').focus();
      await page.evaluate(() => window.runtimeLab.engine.setScene(null));
      expect(await page.evaluate(readState)).toEqual({ ...cleared, status: null });
      await page.evaluate(() =>
        window.runtimeLab.engine.setScene(window.pyramidLab.scene, {
          lod: { maxInstances: 32_000 },
        }),
      );
      await ready(page);
      await page.mouse.up();
      const attempts = await old.evaluate(({ interaction: stale, installation }) => {
        const { interaction } = window.runtimeLab.engine;
        const sync = stale.sync;
        return [
          () => sync({ installation, selection: ['n0'], hover: 'n0' }),
          () => stale.select('n0'),
          () => stale.setFocus('n0'),
          () => interaction.sync({ installation, selection: ['n0'], hover: 'n0' }),
          () => interaction.sync({ selection: ['n0'], hover: 'n0' }),
        ].map((attempt) => {
          try {
            attempt();
            return false;
          } catch {
            return true;
          }
        });
      });
      expect(attempts).toEqual(Array(5).fill(true));
      expect(await page.evaluate(readState)).toMatchObject({
        visible: true,
        root: 'R',
        selection: [],
        focusedId: null,
        active: null,
        live: '',
      });
      await page.getByRole('application').press('End');
      await page.keyboard.press('Enter');
      expect(await page.evaluate(() => window.pyramidLab.selections.at(-1))).toMatchObject({
        previous: [],
        next: ['n0'],
      });
      expect(
        await page.evaluate(() => {
          const { engine } = window.runtimeLab;
          return (
            engine.pyramid !== null &&
            engine.interaction.installation === engine.pyramid &&
            window.pyramidLab.selections.at(-1)?.installation === engine.pyramid
          );
        }),
      ).toBe(true);
      expect((await page.evaluate(readState)).selection).toEqual(controlled ? [] : ['n0']);
    },
  );
}

test('ignores a late success and rejection across A → B → A and after dispose', async ({
  page,
}) => {
  await pyramidPage(page);
  await ready(page);
  const proof = await page.evaluate(async ({ bytes, root }) => {
    const { engine, ticks, step, trace } = window.runtimeLab;
    const { scene, states } = window.pyramidLab;
    const signals: AbortSignal[] = [];
    const replies: { resolve(value: ArrayBuffer): void; reject(reason: Error): void }[] = [];
    const source: PyramidSource = {
      ...scene.source,
      root,
      loadPart(_, signal) {
        signals.push(signal);
        return new Promise((resolve, reject) => {
          replies.push({ resolve, reject });
        });
      },
    };
    const lod = { maxInstances: 32_000 };
    const a = { ...scene, source };
    const b = {
      ...scene,
      source: { ...source, root: { ...root, version: { ...root.version, source: 'b' } } },
    };
    engine.setScene(a, { lod });
    engine.setScene(b, { lod });
    engine.setScene(a, { lod });
    replies[2]!.resolve(Uint8Array.from(bytes).buffer);
    await ticks(1);
    step();
    function observe() {
      return {
        version: engine.interaction.getTarget('n0'),
        states: [...states],
        stats: engine.getStats(),
        calls: [trace.requests, trace.draws, trace.writes.length],
      };
    }
    const before = observe();
    replies[1]!.reject(new Error('Ignored by the revoked supplier'));
    replies[0]!.resolve(Uint8Array.from(bytes).buffer);
    await ticks(2);
    step();
    const late = observe();
    engine.setScene(a, { lod });
    engine.dispose();
    const ended = observe();
    replies[3]!.resolve(Uint8Array.from(bytes).buffer);
    await ticks(2);
    step();
    return {
      before,
      late,
      ended,
      disposed: observe(),
      primitiveReasons: signals.every((s) => typeof s.reason === 'string'),
      aborted: signals.map((s) => s.aborted),
    };
  }, delivery());
  expect(proof.before.version).toMatchObject({ id: 'n0', version });
  expect(proof.late).toEqual(proof.before);
  expect(proof.disposed).toEqual(proof.ended);
  expect(proof.primitiveReasons).toBe(true);
  expect(proof.aborted).toEqual([true, true, true, true]);
});

test('gives a nested installation from abort priority over the outer request', async ({ page }) => {
  await pyramidPage(page);
  await ready(page);
  await page.evaluate(
    (next) => {
      const { engine } = window.runtimeLab;
      const { scene, prepare } = window.pyramidLab;
      const lod = { maxInstances: 32_000 };
      const source: PyramidSource = {
        ...scene.source,
        loadPart(_, signal) {
          signal.addEventListener('abort', () => engine.setScene(prepare(next), { lod }), {
            once: true,
          });
          return new Promise(() => {});
        },
      };
      engine.setScene({ ...scene, source }, { lod });
      engine.setScene(scene, { lod });
    },
    delivery(undefined, { ...version, source: 'b' }),
  );
  await ready(page);
  expect(
    await page.evaluate(() => window.runtimeLab.engine.interaction.getTarget('n0')),
  ).toMatchObject({
    version: { ...version, source: 'b' },
  });
  expect(await page.evaluate(() => window.pyramidLab.calls.length)).toBe(2);
});

for (const event of ['onFrame', 'describeTarget'] as const) {
  test('stops presentation when ' + event + ' revokes the source', async ({ page }) => {
    await pyramidPage(page);
    await ready(page);
    await page.getByRole('application').focus();
    await page.evaluate((event) => {
      const { engine, step } = window.runtimeLab;
      const field = event === 'onFrame' ? 'onFrame' : 'onDescribe';
      window.pyramidLab[field] = () => {
        delete window.pyramidLab[field];
        engine.setScene(null);
      };
      engine.interaction.setFocus('n0');
      step();
    }, event);
    expect(await page.evaluate(readState)).toEqual({ ...cleared, status: null });
  });
}

test('restores only the current map and keeps a revoked surface empty during context loss', async ({
  page,
}) => {
  await pyramidPage(page);
  await ready(page);
  const lose = await page.evaluateHandle(() => {
    const { canvas, gl } = window.runtimeLab;
    const ext = gl.getExtension('WEBGL_lose_context')!;
    return async (lost: boolean) => {
      const event = lost ? 'webglcontextlost' : 'webglcontextrestored';
      const done = new Promise((resolve) =>
        canvas.addEventListener(event, resolve, { once: true }),
      );
      if (lost) {
        ext.loseContext();
      } else {
        ext.restoreContext();
      }
      await done;
    };
  });
  await lose.evaluate((toggle) => toggle(true));
  await page.evaluate(
    (next) => {
      window.runtimeLab.engine.setScene(window.pyramidLab.prepare(next), {
        lod: { maxInstances: 32_000 },
      });
    },
    delivery(undefined, { ...version, source: 'b' }),
  );
  expect(await page.evaluate(readState)).toEqual({ ...cleared, status: 'loading' });
  await lose.evaluate((toggle) => toggle(false));
  await ready(page);
  expect(
    await page.evaluate(() => window.runtimeLab.engine.interaction.getTarget('n0')),
  ).toMatchObject({
    version: { ...version, source: 'b' },
  });
  await lose.evaluate((toggle) => toggle(true));
  await page.evaluate(() => window.runtimeLab.engine.setScene(null));
  expect(await page.evaluate(readState)).toEqual({ ...cleared, status: null });
  await lose.evaluate((toggle) => toggle(false));
  await expect.poll(() => page.evaluate(() => window.runtimeLab.step().state)).toBe('ready');
  expect(await page.evaluate(readState)).toEqual({ ...cleared, status: null });
  expect(await page.evaluate(() => window.pyramidLab.calls.length)).toBe(2);
});

test('waits for a visible surface and cancels an already delivered replacement', async ({
  page,
}) => {
  await pyramidPage(page);
  await ready(page);
  await page.evaluate(async () => {
    const { host, ticks, engine, step } = window.runtimeLab;
    host.style.width = '0px';
    await ticks(2);
    engine.setScene(window.pyramidLab.scene, { lod: { maxInstances: 32_000 } });
    await ticks(2);
    step();
  });
  expect(await page.evaluate(readState)).toEqual({ ...cleared, status: 'loading' });
  await page.evaluate(() => {
    window.runtimeLab.engine.setScene(null);
    window.runtimeLab.host.style.width = '640px';
  });
  await page.evaluate(async () => {
    await window.runtimeLab.ticks(2);
    window.runtimeLab.step();
  });
  expect(await page.evaluate(readState)).toEqual({ ...cleared, status: null });
  expect(await page.evaluate(() => window.pyramidLab.states)).toEqual([
    'loading',
    'ready',
    'loading',
  ]);
  await page.evaluate(() =>
    window.runtimeLab.engine.setScene(window.pyramidLab.scene, { lod: { maxInstances: 32_000 } }),
  );
  await ready(page);
  expect(await page.evaluate(() => window.pyramidLab.calls.length)).toBe(3);
});

test('supports loading subscribe, frozen empty selection, explicit lod, WorldPack switch, and mount throw isolation', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  const proof = await page.evaluate(
    async ({ payload, overhead }) => {
      const { host, api, mount, pack, layout, step, ticks } = window.runtimeLab;
      async function waitReady(target: ReturnType<typeof api.mount>) {
        for (let i = 0; i < 60; i++) {
          await ticks(1);
          const stats = step();
          if (stats.pyramid?.state === 'ready' && target.getStats().state === 'ready') {
            return stats.pyramid.state;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return target.getStats().pyramid?.state ?? null;
      }
      const lod = { maxInstances: 32_000 };
      const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };

      // Throwing in onPyramidStateChange('loading') during mount must NOT invoke loadPart.
      let mountCalls = 0;
      let mountThrew = false;
      try {
        api.mount(host, {
          scene: {
            limits,
            cache: payload.cache,
            source: {
              root: payload.root,
              loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
              locate: () => Promise.resolve(null),
              loadPart() {
                mountCalls++;
                return Promise.resolve(Uint8Array.from(payload.bytes).buffer);
              },
            },
          },
          lod,
          onPyramidStateChange(status) {
            if (status.state === 'loading') {
              throw new Error('mount observer failed');
            }
          },
        });
      } catch (error) {
        mountThrew = (error as Error).message === 'mount observer failed';
      }

      // Subscribe immediately during loading; it must attach once ready and revoke on replacement.
      let resolvePart!: (buffer: ArrayBuffer) => void;
      const engine = mount({
        scene: {
          limits,
          cache: payload.cache,
          source: {
            root: payload.root,
            loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
            locate: () => Promise.resolve(null),
            loadPart() {
              return new Promise<ArrayBuffer>((resolve) => {
                resolvePart = resolve;
              });
            },
          },
        },
        lod,
      });
      const loadingSelection = engine.interaction.selection;
      const selectionFrozen = Object.isFrozen(loadingSelection);
      const sameLoadingSelection = engine.interaction.selection === loadingSelection;
      let notifications = 0;
      const unsub = engine.interaction.subscribe(() => {
        notifications++;
      });
      const oldInteraction = engine.interaction;

      const beforeReady = notifications;
      resolvePart(Uint8Array.from(payload.bytes).buffer);
      await waitReady(engine);
      const afterReady = notifications;
      engine.interaction.select('n0');
      const afterSelect = notifications;

      // Missing lod on setScene(pyramid) must throw synchronously (no lastBudget leak).
      let missingLodRejected = false;
      try {
        (engine as { setScene(scene: unknown): void }).setScene({
          limits,
          cache: payload.cache,
          source: {
            root: payload.root,
            loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
            locate: () => Promise.resolve(null),
            loadPart: () => Promise.resolve(Uint8Array.from(payload.bytes).buffer),
          },
        });
      } catch {
        missingLodRejected = true;
      }

      // Switch WorldPack cleanly on an active pyramid via setScene(pyramid, { lod, worldPack })
      // AND on an idle cleared engine via setScene(null) + setWorldPack(pack).
      const customPack = pack();
      const customGraph = {
        containers: [{ id: 'R', parentId: null }],
        nodes: [{ id: 'n0', containerId: 'R', attributes: { color: '#20b020', height: 1 } }],
        edges: [],
        landmarks: [],
      };
      let customBytes!: ArrayBuffer;
      const customRoot = layout.buildLayoutPyramid(
        customGraph,
        { limits, version: { ...payload.root.version, view: 'custom' }, worldPack: customPack },
        (_, buffer) => {
          customBytes = buffer;
        },
      );
      const customScene = {
        limits,
        cache: {
          maxBytes: customRoot.byteLength + overhead.maxBytes,
          maxRecords: customRoot.recordCount + overhead.maxRecords,
        },
        source: {
          root: customRoot,
          loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
          locate: () => Promise.resolve(null),
          loadPart: () => Promise.resolve(customBytes.slice(0)),
        },
      };
      engine.setScene(customScene, { lod, worldPack: customPack });
      const switchedState = await waitReady(engine);
      const oldSubRejected = (() => {
        try {
          oldInteraction.subscribe(() => {});
          return false;
        } catch {
          return true;
        }
      })();
      unsub();

      engine.setScene(null);
      const idleSelectionFrozen = Object.isFrozen(engine.interaction.selection);
      engine.setWorldPack(api.Prisms);
      engine.setScene(
        {
          limits,
          cache: payload.cache,
          source: {
            root: payload.root,
            loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
            locate: () => Promise.resolve(null),
            loadPart: () => Promise.resolve(Uint8Array.from(payload.bytes).buffer),
          },
        },
        { lod },
      );
      const restoredState = await waitReady(engine);
      engine.dispose();
      return {
        mountCalls,
        mountThrew,
        selectionFrozen,
        sameLoadingSelection,
        beforeReady,
        afterReady,
        afterSelect,
        missingLodRejected,
        switchedState,
        oldSubRejected,
        idleSelectionFrozen,
        restoredState,
      };
    },
    { payload: delivery(), overhead: descriptor({ ...version, view: 'custom' }) },
  );
  expect(proof).toEqual({
    mountCalls: 0,
    mountThrew: true,
    selectionFrozen: true,
    sameLoadingSelection: true,
    beforeReady: 0,
    afterReady: 1,
    afterSelect: 2,
    missingLodRejected: true,
    switchedState: 'ready',
    oldSubRejected: true,
    idleSelectionFrozen: true,
    restoredState: 'ready',
  });
});

test('aborts pending pyramid request and rotates interaction before onStateChange(failed) during revoke', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  const proof = await page.evaluate(async ({ root, cache }) => {
    const { host, api, layout, scene } = window.runtimeLab;
    const events: string[] = [];
    let pendingSignal: AbortSignal | null = null;
    let pendingInteraction: ReturnType<typeof api.mount>['interaction'] | null = null;
    let readyResolve!: () => void;
    const isReady = new Promise<void>((resolve) => {
      readyResolve = resolve;
    });
    let failedSnapshot: {
      abortedAtFail: boolean;
      rotatedAtFail: boolean;
      selectionReadableAtFail: boolean;
      oldRevokedAtFail: boolean;
    } | null = null;
    const engine = api.mount(host, {
      scene: layout.packScene(scene()),
      onStateChange(state) {
        if (state === 'ready') {
          readyResolve();
        }
        if (state === 'failed') {
          events.push('failed');
          let oldRevokedAtFail = false;
          try {
            pendingInteraction!.subscribe(() => {});
          } catch {
            oldRevokedAtFail = true;
          }
          failedSnapshot = {
            abortedAtFail: pendingSignal!.aborted,
            rotatedAtFail: engine.interaction !== pendingInteraction,
            selectionReadableAtFail: Object.isFrozen(engine.interaction.selection),
            oldRevokedAtFail,
          };
        }
      },
    });
    await isReady;
    engine.setScene(
      {
        limits: { maxBytes: 2_097_152, maxRecords: 32_768 },
        cache,
        source: {
          root,
          loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
          locate: () => Promise.resolve(null),
          loadPart(_ref, signal) {
            pendingSignal = signal;
            signal.addEventListener('abort', () => events.push('abort'));
            return new Promise<ArrayBuffer>(() => {});
          },
        },
      },
      { lod: { maxInstances: 32_000 } },
    );
    pendingInteraction = engine.interaction;
    const gl = host.querySelector('canvas')!.getContext('webgl2')!;
    // Inject a real GL_INVALID_ENUM so revoke()'s batchSceneChunks fails the backend.
    gl.enable(0);
    engine.setScene(null);
    engine.dispose();
    return { events, failedSnapshot };
  }, delivery());
  expect(proof).toEqual({
    events: ['abort', 'failed'],
    failedSnapshot: {
      abortedAtFail: true,
      rotatedAtFail: true,
      selectionReadableAtFail: true,
      oldRevokedAtFail: true,
    },
  });
});

test('handles mount throw without spurious disposed state, reentrant idle pack switch, detached install failure, and throwing loading subscriber', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  const proof = await page.evaluate(async ({ root, bytes, cache }) => {
    const { host, api, mount, pack, layout, scene, step, ticks } = window.runtimeLab;
    const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
    const lod = { maxInstances: 32_000 };

    // 1. Throwing inside onPyramidStateChange('loading') during mount must NOT fire onStateChange('disposed').
    const mountBackendStates: string[] = [];
    let mountThrew = false;
    try {
      api.mount(host, {
        scene: {
          limits,
          cache,
          source: {
            root,
            loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
            locate: () => Promise.resolve(null),
            loadPart: () => Promise.resolve(Uint8Array.from(bytes).buffer),
          },
        },
        lod,
        onStateChange: (state) => mountBackendStates.push(state),
        onPyramidStateChange() {
          throw new Error('mount-boom');
        },
      });
    } catch (error) {
      mountThrew = (error as Error).message === 'mount-boom';
    }

    // 2. Reentrant idle setWorldPack inside setScene(snapshot) and setWorldPack must not crash or overwrite newer pack.
    const packB = { ...pack(), id: 'pack-b' };
    const engine = mount({ scene: layout.packScene(scene()) });
    for (let i = 0; i < 60 && engine.getStats().state !== 'ready'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    engine.setScene(null);
    let reentrantSceneRejected = false;
    try {
      engine.setScene(layout.packScene(scene()), {
        lod: {
          get maxInstances() {
            engine.setWorldPack(packB);
            return 1000;
          },
        },
      });
    } catch (error) {
      reentrantSceneRejected = error instanceof RangeError;
    }
    const afterReentrantScene = {
      rejected: reentrantSceneRejected,
      state: engine.getStats().state,
      hasTarget: engine.interaction.getTarget('test-0') !== null,
    };
    const stalePackA = {
      ...pack(),
      get id() {
        engine.setWorldPack(api.Prisms);
        return 'pack-a';
      },
    };
    engine.setWorldPack(stalePackA);
    const reentrantPackBPreserved = engine.specimens.every((s) => s.assembly !== 'fixture');

    // 3. Throwing loading subscriber on first ready frame must still deliver onPyramidStateChange('ready').
    const pyramidStates: string[] = [];
    let resolveSub!: (buffer: ArrayBuffer) => void;
    engine.dispose();
    const subEngine = mount({
      scene: {
        limits,
        cache,
        source: {
          root,
          loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
          locate: () => Promise.resolve(null),
          loadPart: () =>
            new Promise<ArrayBuffer>((resolve) => {
              resolveSub = resolve;
            }),
        },
      },
      lod,
      onPyramidStateChange: (status) => pyramidStates.push(status.state),
    });
    subEngine.interaction.subscribe(() => {
      throw new Error('subscriber-boom');
    });
    resolveSub(Uint8Array.from(bytes).buffer);
    for (let i = 0; i < 60; i++) {
      await ticks(1);
      try {
        step();
      } catch {
        // Expected throw from loading subscriber on first presentation.
      }
      if (subEngine.getStats().pyramid?.state === 'ready') {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const readyDelivered = pyramidStates.includes('ready');
    subEngine.dispose();

    // 4. Async install() failure (surface moved to a windowless document) must transition pyramid to 'error'.
    const failStates: string[] = [];
    let resolveDetached!: (buffer: ArrayBuffer) => void;
    const detachedHost = document.body.appendChild(document.createElement('div'));
    detachedHost.style.width = '320px';
    detachedHost.style.height = '240px';
    const failEngine = api.mount(detachedHost, {
      scene: {
        limits,
        cache,
        source: {
          root,
          loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
          locate: () => Promise.resolve(null),
          loadPart: () =>
            new Promise<ArrayBuffer>((resolve) => {
              resolveDetached = resolve;
            }),
        },
      },
      lod,
      onPyramidStateChange: (status) => failStates.push(status.state),
    });
    document.implementation.createHTMLDocument('detached').body.append(detachedHost);
    resolveDetached(Uint8Array.from(bytes).buffer);
    for (let i = 0; i < 40 && failEngine.getStats().pyramid?.state === 'loading'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const detachedFinalState = failEngine.getStats().pyramid?.state ?? null;
    failEngine.dispose();

    // 5. Reentrant idle setWorldPack inside captureSource getter and inside revoke()'s abort listener.
    const reHost = document.body.appendChild(document.createElement('div'));
    reHost.style.width = '320px';
    reHost.style.height = '240px';
    const reEngine = api.mount(reHost, { scene: layout.packScene(scene()) });
    for (let i = 0; i < 60 && reEngine.getStats().state !== 'ready'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    reEngine.setScene(null);
    reEngine.setScene(
      {
        limits: {
          get maxBytes() {
            reEngine.setWorldPack(packB);
            return limits.maxBytes;
          },
          maxRecords: limits.maxRecords,
        },
        cache,
        source: {
          root,
          loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
          locate: () => Promise.resolve(null),
          loadPart: () => Promise.resolve(Uint8Array.from(bytes).buffer),
        },
      },
      { lod, worldPack: api.Prisms },
    );
    let idleSubRejected = false;
    try {
      reEngine.interaction.subscribe(() => {});
    } catch {
      idleSubRejected = true;
    }
    const capturePackPreserved =
      reEngine.specimens.some((s) => s.assembly === 'fixture') &&
      reEngine.getStats().pyramid === null &&
      idleSubRejected;

    // Reentrant setWorldPack from abort listener during setScene(snapshot) must not install stale snapshot.
    reEngine.setWorldPack(api.Prisms);
    reEngine.setScene(
      {
        limits,
        cache,
        source: {
          root,
          loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
          locate: () => Promise.resolve(null),
          loadPart(_ref, signal) {
            signal.addEventListener('abort', () => {
              reEngine.setWorldPack(packB);
            });
            return new Promise<ArrayBuffer>(() => {});
          },
        },
      },
      { lod },
    );
    reEngine.setScene(layout.packScene(scene()));
    const abortPackPreserved =
      reEngine.getStats().state === 'ready' &&
      reEngine.specimens.some((s) => s.assembly === 'fixture') &&
      reEngine.interaction.getTarget('test-0') === null;
    reEngine.dispose();

    // 6. Loading subscriber losing context during presentation.flush() synchronously clears presentedView(),
    //    yet onPyramidStateChange('ready') must still be delivered.
    const lostStates: string[] = [];
    let resolveLost!: (buffer: ArrayBuffer) => void;
    const lostEngine = mount({
      scene: {
        limits,
        cache,
        source: {
          root,
          loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
          locate: () => Promise.resolve(null),
          loadPart: () =>
            new Promise<ArrayBuffer>((resolve) => {
              resolveLost = resolve;
            }),
        },
      },
      lod,
      onPyramidStateChange: (status) => lostStates.push(status.state),
    });
    const lostGl = host.querySelector('canvas')!.getContext('webgl2')!;
    const loseExt = lostGl.getExtension('WEBGL_lose_context')!;
    let lostInsideFlush = false;
    lostEngine.interaction.subscribe(() => {
      loseExt.loseContext();
      lostInsideFlush = lostGl.isContextLost();
    });
    resolveLost(Uint8Array.from(bytes).buffer);
    for (let i = 0; i < 60 && !lostStates.includes('ready'); i++) {
      await ticks(1);
      step();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const readyAfterContextLoss = lostInsideFlush && lostStates.includes('ready');
    lostEngine.dispose();

    return {
      mountThrew,
      mountBackendStates,
      afterReentrantScene,
      reentrantPackBPreserved,
      readyDelivered,
      failStates,
      detachedFinalState,
      capturePackPreserved,
      abortPackPreserved,
      readyAfterContextLoss,
    };
  }, delivery());
  expect(proof).toEqual({
    mountThrew: true,
    mountBackendStates: [],
    afterReentrantScene: { rejected: true, state: 'ready', hasTarget: false },
    reentrantPackBPreserved: true,
    readyDelivered: true,
    failStates: ['loading', 'error'],
    detachedFinalState: 'error',
    capturePackPreserved: true,
    abortPackPreserved: true,
    readyAfterContextLoss: true,
  });
});

test('rejects active scene commands while a staged pyramid waits for its first frame', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  const proof = await page.evaluate(async ({ root, bytes, cache }) => {
    const { host, mount, step, ticks } = window.runtimeLab;
    const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
    let resolveLoad!: (buffer: ArrayBuffer) => void;
    const engine = mount({
      scene: {
        limits,
        cache,
        source: {
          root,
          loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
          locate: () => Promise.resolve(null),
          loadPart: () =>
            new Promise<ArrayBuffer>((resolve) => {
              resolveLoad = resolve;
            }),
        },
      },
      lod: { maxInstances: 32_000 },
    });
    // The renderer can become ready before the initial ResizeObserver delivery.
    // Wait for the viewport without advancing the staged opening frame.
    const measured = () => {
      const center = engine.project(0, 0, 0, { x: 0, y: 0 });
      return (
        engine.getStats().state === 'ready' &&
        host.clientWidth > 0 &&
        host.clientHeight > 0 &&
        center.x === host.clientWidth / 2 &&
        center.y === host.clientHeight / 2
      );
    };
    for (let i = 0; i < 120 && !measured(); i++) {
      await ticks(1);
    }
    if (!measured()) {
      throw new Error('Expected the initial viewport size before opening the pyramid');
    }

    const sampleBounds = { minU: 0, minV: 0, minZ: 0, maxU: 10, maxV: 10, maxHeightZ: 1 };
    const samplePreview = [
      {
        key: 'specimen',
        specimenId: engine.specimens[0]!.id,
        mode: 'plan' as const,
        rectCss: { x: 0, y: 0, width: 64, height: 64 },
      },
    ];
    const probeRejected = () =>
      [
        () => engine.panBy(12, 8),
        () => engine.zoomAt(100, 100, 1.5),
        () => engine.flyTo({ centerU: 1234, centerV: -567, zoom: 4 }, 0),
        () => engine.fitBounds(sampleBounds, { durationMs: 0 }),
        () => engine.setPreviews(samplePreview),
        () => engine.setDebug({ footprint: true }),
        () => engine.patchAttribute('n0', 'metric', 1),
      ].map((fn) => {
        try {
          fn();
          return null;
        } catch (error) {
          return error instanceof RangeError ? error.message : String(error);
        }
      });

    const poseBefore = engine.project(0, 0, 0, { x: 0, y: 0 });
    const beforeResolve = probeRejected();

    // Resolve loadPart so install() runs and queues the opening frame while still 'loading'.
    resolveLoad(Uint8Array.from(bytes).buffer);
    await ticks(4);
    const stagedStats = engine.getStats();
    const afterInstall = probeRejected();
    const poseAfterInstall = engine.project(0, 0, 0, { x: 0, y: 0 });

    // Present the opening frame -> state transitions to 'ready' and commands unlock.
    step();
    const readyState = engine.getStats().pyramid?.state ?? null;
    engine.panBy(4, 2);
    engine.zoomAt(100, 100, 1.25);
    engine.flyTo({ centerU: 10, centerV: 10, zoom: 8 }, 0);
    engine.fitBounds(sampleBounds, { durationMs: 0 });
    engine.setPreviews(samplePreview);
    engine.setDebug({ footprint: true });
    let readyPatchError: string | null = null;
    try {
      engine.patchAttribute('n0', 'metric', 1);
    } catch (error) {
      readyPatchError = error instanceof Error ? error.message : String(error);
    }
    step();
    const readyPose = engine.project(0, 0, 0, { x: 0, y: 0 });

    // Failed first frame preserves the pre-opening pose despite rejected staged commands.
    let resolveFail!: (buffer: ArrayBuffer) => void;
    engine.setScene(
      {
        limits,
        cache,
        source: {
          root,
          loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
          locate: () => Promise.resolve(null),
          loadPart: () =>
            new Promise<ArrayBuffer>((resolve) => {
              resolveFail = resolve;
            }),
        },
      },
      { lod: { maxInstances: 1 } },
    );
    resolveFail(Uint8Array.from(bytes).buffer);
    await ticks(4);
    const stagedFailIdle = engine.getStats().idle;
    let stagedFailFlyRejected = false;
    try {
      engine.flyTo({ centerU: 9999, centerV: 9999, zoom: 2 }, 0);
    } catch {
      stagedFailFlyRejected = true;
    }
    step();
    const failedState = engine.getStats().pyramid?.state ?? null;
    const poseAfterFail = engine.project(0, 0, 0, { x: 0, y: 0 });
    engine.dispose();

    return {
      beforeResolve,
      stagedLoading: stagedStats.pyramid?.state === 'loading',
      stagedQueued: stagedStats.idle === false,
      stagedPreviewUploads: stagedStats.previewChunkUploads,
      afterInstall,
      poseUnchangedDuringLoading:
        poseAfterInstall.x === poseBefore.x && poseAfterInstall.y === poseBefore.y,
      readyState,
      readyPatchError,
      stagedFailQueued: stagedFailIdle === false,
      stagedFailFlyRejected,
      failedState,
      poseRestoredAfterFail: poseAfterFail.x === readyPose.x && poseAfterFail.y === readyPose.y,
    };
  }, delivery());
  expect(proof).toEqual({
    beforeResolve: Array(7).fill('Engine has no active scene'),
    stagedLoading: true,
    stagedQueued: true,
    stagedPreviewUploads: 0,
    afterInstall: Array(7).fill('Engine has no active scene'),
    poseUnchangedDuringLoading: true,
    readyState: 'ready',
    readyPatchError: 'Pyramid scenes are immutable',
    stagedFailQueued: true,
    stagedFailFlyRejected: true,
    failedState: 'error',
    poseRestoredAfterFail: true,
  });
});

test('revokes active/loading pyramid on terminal backend failure and rejects replacement snapshots detached during abort', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  const proof = await page.evaluate(async ({ root, bytes, cache }) => {
    const { host, mount, layout, scene, step, ticks } = window.runtimeLab;
    const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
    const lod = { maxInstances: 32_000 };

    // 1. Terminal backend failure while staging the first visible pages
    // aborts loadPart, rotates interaction, hides canvas, clears pyramid state without emitting 'error'.
    let resolveLoading!: (buffer: ArrayBuffer) => void;
    let loadingSignal: AbortSignal | null = null;
    let loadingInteraction: ReturnType<typeof mount>['interaction'] | null = null;
    const pyramidStates: string[] = [];
    let failedSeen = false;
    let abortedAtFail = false;
    let rotatedAtFail = false;
    let pyramidNullAtFail = false;
    let canvasHiddenAtFail = false;
    const engine = mount({
      scene: {
        limits,
        cache,
        source: {
          root,
          loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
          locate: () => Promise.resolve(null),
          loadPart(_ref, signal) {
            loadingSignal = signal;
            return new Promise<ArrayBuffer>((resolve) => {
              resolveLoading = resolve;
            });
          },
        },
      },
      lod,
      onPyramidStateChange(status) {
        pyramidStates.push(status.state);
      },
      onStateChange(state) {
        if (state === 'failed') {
          failedSeen = true;
          abortedAtFail = loadingSignal?.aborted ?? false;
          rotatedAtFail = engine.interaction !== loadingInteraction;
          pyramidNullAtFail = engine.getStats().pyramid === null;
          canvasHiddenAtFail = host.querySelector('canvas')!.style.visibility === 'hidden';
        }
      },
    });
    loadingInteraction = engine.interaction;
    await ticks(2);
    const gl = host.querySelector('canvas')!.getContext('webgl2')!;
    // The first upload is deferred until the initial frame has selected its pages.
    gl.enable(0);
    resolveLoading(Uint8Array.from(bytes).buffer);
    for (let i = 0; i < 60 && !failedSeen; i++) {
      await ticks(1);
      step();
    }
    engine.dispose();

    // 2. Terminal backend failure while pyramid is ready revokes it and rejects subsequent setScene(pyramid).
    let signal2: AbortSignal | null = null;
    let interaction2: ReturnType<typeof mount>['interaction'] | null = null;
    const pyramidStates2: string[] = [];
    let failCheck2 = {
      aborted: false,
      rotated: false,
      pyramidNull: false,
      canvasHidden: false,
      statsPreserved: false,
    };
    let beforeFailSubmitted = 0;
    let beforeFailDetail = 'empty';
    const engine2 = mount({
      scene: {
        limits,
        cache,
        source: {
          root,
          loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
          locate: () => Promise.resolve(null),
          loadPart(_ref, signal) {
            signal2 = signal;
            return Promise.resolve(Uint8Array.from(bytes).buffer);
          },
        },
      },
      lod,
      onPyramidStateChange(status) {
        pyramidStates2.push(status.state);
      },
      onStateChange(state) {
        if (state === 'failed') {
          const stats = engine2.getStats();
          failCheck2 = {
            aborted: signal2?.aborted ?? false,
            rotated: engine2.interaction !== interaction2,
            pyramidNull: stats.pyramid === null,
            canvasHidden: host.querySelector('canvas')!.style.visibility === 'hidden',
            statsPreserved:
              beforeFailSubmitted > 0 &&
              stats.submittedInstances === beforeFailSubmitted &&
              beforeFailDetail !== 'empty' &&
              stats.detail === beforeFailDetail,
          };
        }
      },
    });
    for (let i = 0; i < 60 && engine2.getStats().pyramid?.state !== 'ready'; i++) {
      await ticks(1);
      step();
    }
    const readyStats = engine2.getStats();
    beforeFailSubmitted = readyStats.submittedInstances;
    beforeFailDetail = readyStats.detail;
    interaction2 = engine2.interaction;
    const gl2 = host.querySelector('canvas')!.getContext('webgl2')!;
    gl2.enable(0);
    engine2.setPreviews([
      {
        key: 'trigger',
        specimenId: engine2.specimens[0]!.id,
        mode: 'plan',
        rectCss: { x: 0, y: 0, width: 64, height: 64 },
      },
    ]);
    let setPyramidRejected = false;
    try {
      engine2.setScene(
        {
          limits,
          cache,
          source: {
            root,
            loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
            locate: () => Promise.resolve(null),
            loadPart: () => Promise.resolve(Uint8Array.from(bytes).buffer),
          },
        },
        { lod },
      );
    } catch {
      setPyramidRejected = true;
    }
    engine2.dispose();

    // 3. Detaching replacement snapshot buffers inside pyramid pending.abort() must throw RangeError.
    const replacement = layout.packScene(scene());
    const engine3 = mount({
      scene: {
        limits,
        cache,
        source: {
          root,
          loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
          locate: () => Promise.resolve(null),
          loadPart(_ref, signal) {
            signal.addEventListener('abort', () => {
              const buf = replacement.chunks[0]!.origin.buffer;
              structuredClone(buf, { transfer: [buf] });
            });
            return new Promise<ArrayBuffer>(() => {});
          },
        },
      },
      lod,
    });
    await ticks(2);
    let detachError = '';
    try {
      engine3.setScene(replacement);
    } catch (error) {
      detachError = error instanceof RangeError ? error.message : String(error);
    }
    engine3.dispose();

    return {
      failedSeen,
      abortedAtFail,
      rotatedAtFail,
      pyramidNullAtFail,
      canvasHiddenAtFail,
      pyramidStates,
      pyramidStates2,
      failCheck2,
      setPyramidRejected,
      detachError,
    };
  }, delivery());
  expect(proof).toEqual({
    failedSeen: true,
    abortedAtFail: true,
    rotatedAtFail: true,
    pyramidNullAtFail: true,
    canvasHiddenAtFail: true,
    pyramidStates: ['loading'],
    pyramidStates2: ['loading', 'ready'],
    failCheck2: {
      aborted: true,
      rotated: true,
      pyramidNull: true,
      canvasHidden: true,
      statsPreserved: true,
    },
    setPyramidRejected: true,
    detachError: 'Scene changed during preparation',
  });
});
