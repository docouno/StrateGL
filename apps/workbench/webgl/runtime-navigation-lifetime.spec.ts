import { expect, test, type Page } from '@playwright/test';
import type { AbortSignalLike } from 'strategl';
import type { PyramidSource } from 'strategl/layout';
import { layoutGraph } from 'strategl/layout';
import {
  cleared,
  fullDelivery,
  pyramidPage,
  readState,
  ready,
  version,
} from './pyramid-fixture.js';
import { summaryGraph } from './summary-graph.js';

function mapData(updated = false) {
  const graph = summaryGraph();
  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      if (node.id === 'n13') {
        return { ...node, heightEnvelope: 2, attributes: { metric: Number(updated) } };
      }
      return updated && node.id === 'n12' ? { ...node, attributes: { metric: 0 } } : node;
    }),
  };
}

// Start far enough out that no detail is requested. Delay the terminal of B
// and individual addresses independently, even after the consumer has gone away.
async function delayed(page: Page, options: { controlled?: boolean; motion?: boolean } = {}) {
  const graph = mapData();
  const data = fullDelivery(graph);
  await pyramidPage(page, { ...options, initial: data, cache: data.rootCache });
  await ready(page);
  const position = layoutGraph(graph).scene.placements.find((item) => item.entityId === 'n13')!;
  const probe = await page.evaluateHandle(
    ({ data, position }) => {
      const { engine, layout, step, ticks, trace } = window.runtimeLab;
      const { prepare, calls, states } = window.pyramidLab;
      const far = { centerU: 11, centerV: 14, zoom: 0.2 };
      const near = { centerU: position.u + 0.5, centerV: position.v + 0.5, zoom: 128 };
      const options = { lod: { maxInstances: 32_000 } };
      const scene = prepare(data);
      const root = layout.openPyramidPart(
        Uint8Array.from(data.bytes).buffer,
        { kind: 'root', ref: data.root },
        scene.limits,
      );
      const terminal = root.children.find((child) => child.summary.id === 'B')!.ref;
      const parts: {
        signal: AbortSignal;
        buffer: ArrayBuffer;
        send(outcome?: 'ok' | 'reject' | 'corrupt'): void;
      }[] = [];
      const addresses: { signal: AbortSignal; send(fail: boolean): void }[] = [];
      const lookups: string[] = [];
      const source: PyramidSource = {
        root: data.root,
        loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
        async locate(id, signal) {
          lookups.push(id);
          const value = await scene.source.locate(id, signal);
          if (id !== 'n14' && id !== 'n1' && id !== 'absent') {
            return value;
          }
          return new Promise((resolve, reject) => {
            addresses.push({
              signal,
              send: (fail) => (fail ? reject(new Error('late address')) : resolve(value)),
            });
          });
        },
        async loadPart(ref, signal) {
          const buffer = await scene.source.loadPart(ref, signal);
          if (ref.partId !== terminal.partId) {
            return buffer;
          }
          return new Promise<ArrayBuffer>((resolve, reject) => {
            parts.push({
              signal,
              buffer,
              send(outcome = 'ok') {
                if (outcome === 'reject') {
                  reject(new Error('late detail'));
                } else {
                  resolve(outcome === 'corrupt' ? new ArrayBuffer(4) : buffer);
                }
              },
            });
          });
        },
      };
      function move(pose: typeof far) {
        engine.flyTo(pose, 0);
        step();
      }
      async function draw() {
        await ticks(1);
        step(200);
        await ticks(1);
      }
      function onNextDraw(interrupt: () => void) {
        const { gl } = window.runtimeLab;
        const drawElements = gl.drawElementsInstanced.bind(gl);
        Object.defineProperty(gl, 'drawElementsInstanced', {
          configurable: true,
          value(...args: Parameters<typeof drawElements>) {
            Object.defineProperty(gl, 'drawElementsInstanced', {
              configurable: true,
              value: drawElements,
            });
            interrupt();
            drawElements(...args);
          },
        });
      }
      function observe(id = 'n13') {
        const { frameId, pyramid } = engine.getStats();
        return {
          frameId,
          pyramid,
          target: engine.interaction.getTarget(id),
          focus: engine.interaction.focusedId,
          origin: engine.project(0, 0, 0, { x: 0, y: 0 }),
          calls: calls.length,
          notifications: states.length,
          requests: trace.requests,
          writes: trace.writes.length,
        };
      }
      move(far);
      step(200);
      engine.setScene({ ...scene, source }, options);
      return {
        parts,
        addresses,
        lookups,
        terminal,
        move,
        near,
        far,
        draw,
        onNextDraw,
        observe,
        options,
      };
    },
    { data, position },
  );
  await ready(page);
  return probe;
}

test('cancels a lookup through a foreign signal and a structural wrapper', async ({ page }) => {
  const probe = await delayed(page);
  const proof = await probe.evaluate(async ({ addresses, draw }) => {
    const { engine, ticks } = window.runtimeLab;
    const frame = document.body.appendChild(document.createElement('iframe'));
    const foreign = frame.contentWindow as Window & typeof globalThis;
    const external = new foreign.AbortController();
    external.signal.addEventListener('abort', (event) => event.stopImmediatePropagation());
    const local = new AbortController();
    const wrapped: AbortSignalLike = {
      get aborted() {
        return local.signal.aborted;
      },
      addEventListener: local.signal.addEventListener.bind(local.signal),
      removeEventListener: local.signal.removeEventListener.bind(local.signal),
    };
    Object.setPrototypeOf(wrapped, AbortSignal.prototype);
    const results = [];
    for (const [controller, signal] of [
      [external, external.signal],
      [local, wrapped],
    ] as const) {
      const command = engine.pyramid!.reveal('n14', { signal });
      await ticks(1);
      controller.abort();
      const lookup = addresses.at(-1)!;
      lookup.send(true);
      await draw();
      results.push({ cancelled: lookup.signal.aborted, outcome: await command });
    }
    frame.remove();
    return results;
  });
  expect(proof).toEqual([
    { cancelled: true, outcome: 'cancelled' },
    { cancelled: true, outcome: 'cancelled' },
  ]);
});

test('reads signal errors before deciding which command owns the diagnostic', async ({ page }) => {
  const probe = await delayed(page);
  const proof = await probe.evaluate(async ({ draw, observe }) => {
    const nav = window.runtimeLab.engine.pyramid!;
    const start = (error: Error) =>
      nav.reveal('n13', {
        signal: {
          aborted: false,
          addEventListener() {
            throw error;
          },
          removeEventListener() {},
        },
      });
    const unreadable = Proxy.revocable(new Error(), {});
    unreadable.revoke();
    const first = await start(unreadable.proxy);
    let newer: Promise<string> | undefined;
    const second = await start(
      Object.defineProperty(new Error(), 'message', {
        get() {
          newer = nav.reveal('R');
          return 'stale diagnostic';
        },
      }),
    );
    await draw();
    return { first, second, result: await newer, state: observe().pyramid };
  });
  expect(proof).toMatchObject({
    first: 'error',
    second: 'cancelled',
    result: 'focused',
    state: { state: 'ready', detail: { lastError: null } },
  });
});

test('invalid and pre-aborted lookups preserve a pending address until real cancellation', async ({
  page,
}) => {
  const probe = await delayed(page);
  const proof = await probe.evaluate(async ({ addresses, parts, observe, draw, lookups }) => {
    const { engine, ticks } = window.runtimeLab;
    const nav = engine.pyramid!;
    const completed: string[] = [];
    const launch = () => nav.reveal('n14').then((result) => completed.push(result));
    const first = launch();
    await ticks(1);
    const location = {
      id: 'missing',
      version: window.pyramidLab.scene.source.root.version,
      terminal: 0,
    };
    const stale = { ...location.version, data: 'old' };
    const invalidTargets: unknown[] = [
      { ...location, version: false },
      { ...location, version: {} },
      { ...location, version: { ...stale, data: '' } },
      { version: stale },
      { ...location, id: '' },
      { ...location, id: 1 },
      { ...location, terminal: '1' },
      { ...location, terminal: -1 },
      { ...location, terminal: 0.5 },
      { ...location, version: stale, terminal: '1' },
    ];
    function detached(error: unknown) {
      return error instanceof TypeError && error.stack === error.toString();
    }
    const badId = await nav.reveal('').catch(detached);
    const badSignal = await nav.reveal(location.id, { signal: {} as AbortSignal }).catch(detached);
    const rejected = [];
    for (const target of invalidTargets) {
      rejected.push(await nav.reveal(target as typeof location).catch(detached));
    }
    const skipped = await nav.reveal('n13', { signal: AbortSignal.abort() });
    const stillWaiting = !addresses[0]!.signal.aborted && completed.length === 0;
    const second = launch();
    await ticks(1);
    engine.panBy(4, 3);
    const aborted = addresses.map(({ signal }) => signal.aborted);
    await Promise.all([first, second]);
    await draw();
    const before = observe();
    addresses[0]!.send(false);
    addresses[1]!.send(true);
    await draw();
    return {
      badId,
      badSignal,
      invalidTargets: rejected.every((result) => result === true),
      lookups,
      primitiveReasons: addresses.every(({ signal }) => typeof signal.reason === 'string'),
      skipped,
      stillWaiting,
      aborted,
      completed,
      reads: parts.length,
      before,
      after: observe(),
    };
  });
  expect(proof).toMatchObject({
    badId: true,
    badSignal: true,
    invalidTargets: true,
    lookups: ['n14', 'n14'],
    primitiveReasons: true,
    skipped: 'cancelled',
    stillWaiting: true,
    aborted: [true, true],
    completed: ['cancelled', 'cancelled'],
    reads: 0,
  });
  expect(proof.after).toEqual(proof.before);
});

async function waitForRestoredFrame(page: Page, frameId: number) {
  await expect
    .poll(() => page.evaluate(() => window.runtimeLab.step(200).frameId))
    .toBeGreaterThan(frameId);
}

for (const stage of ['queued lookup', 'budget refusal'] as const) {
  test('cancels a reveal before webglcontextlost during ' + stage, async ({ page }) => {
    const data = fullDelivery();
    await pyramidPage(page, { initial: data, cache: data.rootCache });
    await ready(page);
    await page.getByRole('application').press('Home');
    const proof = await page.evaluate(
      async ({ stage, location }) => {
        const { engine, gl } = window.runtimeLab;
        const lab = window.pyramidLab;
        const navigation = engine.pyramid!;
        let command: Promise<string> | undefined;
        if (stage === 'queued lookup') {
          lab.onDescribe = () => {
            delete lab.onDescribe;
            command = navigation.reveal('n1');
          };
          engine.interaction.setFocus('n0');
        } else {
          // The root-only cache rejects this path synchronously. The reveal still
          // has to consume its result in a microtask.
          command = navigation.reveal(location);
        }
        gl.getExtension('WEBGL_lose_context')!.loseContext();
        return { outcome: await command, lookups: lab.locates.length };
      },
      { stage, location: data.locations.find(({ id }) => id === 'n13')! },
    );
    expect(proof).toEqual({ outcome: 'cancelled', lookups: 0 });
  });
}

for (const reply of [
  'address',
  'missing address',
  'address error',
  'part',
  'part error',
] as const) {
  test('ignores a late ' + reply + ' before webglcontextlost', async ({ page }) => {
    const probe = await delayed(page);
    const proof = await probe.evaluate(async ({ addresses, parts, terminal, observe }, reply) => {
      const { engine, canvas, gl, ticks } = window.runtimeLab;
      const extension = gl.getExtension('WEBGL_lose_context')!;
      const part = reply === 'part' || reply === 'part error';
      // n1 needs two new reads. For n13, wait for the terminal request.
      const id = part ? 'n13' : reply === 'missing address' ? 'absent' : 'n1';
      const { frameId, pyramid, origin, focus, target } = observe(id);
      const command = engine.pyramid!.reveal(id);
      await ticks(1);
      const calls = observe().calls;
      const lost = new Promise((resolve) =>
        canvas.addEventListener('webglcontextlost', resolve, { once: true }),
      );
      extension.loseContext();
      // The reply's promise reactions run before the browser delivers the loss event.
      const nativeLoss = gl.isContextLost();
      if (part) {
        parts[0]!.send(reply === 'part error' ? 'reject' : 'ok');
      } else {
        addresses[0]!.send(reply === 'address error');
      }
      await lost;
      const outcome = await command;
      const retained = !part || parts[0]!.buffer.byteLength === terminal.byteLength;
      await ticks(1);
      extension.restoreContext();
      return {
        id,
        frameId,
        nativeLoss,
        outcome,
        retained,
        expected: { pyramid, origin, focus, target, calls },
      };
    }, reply);
    expect(proof).toMatchObject({ nativeLoss: true, outcome: 'cancelled', retained: true });
    await waitForRestoredFrame(page, proof.frameId);
    const after = await probe.evaluate(({ observe }, id) => observe(id), proof.id);
    expect(after).toMatchObject(proof.expected);
  });
}

test('stops scheduling visible siblings when the first read loses WebGL', async ({ page }) => {
  const data = fullDelivery();
  await pyramidPage(page, { initial: data, cache: data.rootCache });
  await ready(page);
  const loss = await page.evaluate(async (cache) => {
    const { engine, canvas, gl, step, ticks } = window.runtimeLab;
    const { scene, calls } = window.pyramidLab;
    const extension = gl.getExtension('WEBGL_lose_context')!;
    const lost = new Promise((resolve) =>
      canvas.addEventListener('webglcontextlost', resolve, { once: true }),
    );
    let first = true;
    const source: PyramidSource = {
      ...scene.source,
      loadPart(ref, signal) {
        const result = scene.source.loadPart(ref, signal);
        if (first && ref.partId !== scene.source.root.partId) {
          first = false;
          extension.loseContext();
        }
        return result;
      },
    };
    engine.setScene({ ...scene, source, cache }, { lod: { maxInstances: 32_000 } });
    await ticks(1);
    const { frameId } = step();
    await lost;
    const reads = calls.filter(({ presented }) => presented).map(({ signal }) => signal.aborted);
    await ticks(1);
    extension.restoreContext();
    return { frameId, reads, pyramid: engine.getStats().pyramid };
  }, data.cache);
  expect(loss.reads).toEqual([true]);
  expect(loss.pyramid).toMatchObject({
    detail: { residentBytes: data.rootCache.maxBytes, pending: 0, lastError: null },
  });
  await waitForRestoredFrame(page, loss.frameId);
  const fresh = await page.evaluate(() =>
    window.pyramidLab.calls
      .filter(({ presented, signal }) => presented && !signal.aborted)
      .map(({ ref }) => ref.partId),
  );
  expect(new Set(fresh).size).toBe(2);
});

for (const stage of ['pending lookup', 'submitted focus'] as const) {
  test('settles a reveal on context loss with a ' + stage, async ({ page }) => {
    const probe = await delayed(page);
    const focused = stage === 'submitted focus';
    const held = await probe.evaluateHandle(async ({ move, near, parts, addresses }, focused) => {
      const { engine, canvas, gl, step, ticks } = window.runtimeLab;
      const { calls, focus } = window.pyramidLab;
      // The visible read in B can publish n13 while the address in A is still pending.
      move(near);
      await ticks(1);
      let detached = 0;
      const command = engine.pyramid!.reveal(focused ? 'n13' : 'n1', {
        signal: {
          aborted: false,
          addEventListener() {},
          removeEventListener() {
            detached++;
          },
        },
      });
      await ticks(1);
      parts[0]!.send();
      await ticks(1);
      const extension = gl.getExtension('WEBGL_lose_context')!;
      const original = gl.isContextLost.bind(gl);
      gl.isContextLost = () => {
        const row = engine.interaction.getTarget('n13');
        if (row?.storage === 'pyramid' && row.kind === 'node' && row.address.source === 'object') {
          gl.isContextLost = original;
          extension.loseContext();
          if (focused) {
            // Also exercise a loss handler reentering the submitting frame.
            canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
          }
        }
        return original();
      };
      step(200);
      const immediate = { detached, aborted: addresses[0]?.signal.aborted ?? null };
      const reads = calls.length;
      addresses[0]?.send(false);
      if (!original()) {
        throw new Error('Expected context loss after publishing the terminal');
      }
      await new Promise((resolve) =>
        canvas.addEventListener('webglcontextlost', resolve, { once: true }),
      );
      const state = engine.getStats().state;
      const events = focus.map(({ next, source }) => [next?.id, source]);
      const outcome = await Promise.race([command, Promise.resolve('pending')]);
      return {
        extension,
        proof: { immediate, state, outcome, events, lateReads: calls.length - reads },
      };
    }, focused);
    const proof = await held.evaluate((held) => held.proof);
    expect(proof).toEqual({
      immediate: { detached: 1, aborted: focused ? null : true },
      state: 'lost',
      outcome: focused ? 'focused' : 'cancelled',
      events: focused ? [['n13', 'programmatic']] : [],
      lateReads: 0,
    });
    expect(await page.evaluate(readState)).toMatchObject({
      focusedId: focused ? 'n13' : null,
      active: focused ? 'n13 in B' : null,
    });
    const frame = await held.evaluate(({ extension }) => {
      extension.restoreContext();
      return window.runtimeLab.engine.getStats().frameId;
    });
    await waitForRestoredFrame(page, frame);
    expect(await page.evaluate(() => window.pyramidLab.focus.length)).toBe(proof.events.length);
  });
}

test('publishes the active descendant before abort and signal cleanup can reenter', async ({
  page,
}) => {
  await pyramidPage(page, { initial: fullDelivery() });
  await ready(page);
  await page.getByRole('application').press('Home');
  const proof = await page.evaluate(async () => {
    const { engine, host, step, ticks } = window.runtimeLab;
    const { interaction } = engine;
    const navigation = engine.pyramid!;
    const lab = window.pyramidLab;
    const surface = host.querySelector('[role="application"]')!;
    function active() {
      const id = surface.getAttribute('aria-activedescendant');
      return [interaction.focusedId, id && document.getElementById(id)?.getAttribute('aria-label')];
    }
    const snapshots: ReturnType<typeof active>[] = [];
    for (let i = 0; i < 8; i++) {
      await ticks(1);
      const { idle, pyramid } = step(200);
      if (idle && pyramid?.state === 'ready' && !pyramid.detail.pending) {
        break;
      }
    }
    const external = new AbortController();
    const signal: AbortSignalLike = {
      get aborted() {
        return external.signal.aborted;
      },
      addEventListener: external.signal.addEventListener.bind(external.signal),
      removeEventListener(type, listener) {
        external.signal.removeEventListener(type, listener);
        snapshots.push(active());
        interaction.setFocus('R');
      },
    };
    const pending = navigation.reveal('unlisted', { signal });
    lab.locates.at(-1)!.signal.addEventListener('abort', () => snapshots.push(active()));
    let another: Promise<string> | undefined;
    lab.onDescribe = () => {
      delete lab.onDescribe;
      another = navigation.reveal('also-unlisted');
    };
    surface.dispatchEvent(new KeyboardEvent('keydown', { key: 'End' }));
    surface.dispatchEvent(new KeyboardEvent('keyup', { key: 'End' }));
    const cancelled = await pending;
    const nested = await another;

    const seeking = navigation.reveal('n13', { signal });
    // The draw has already committed the command when its name is requested.
    lab.onDescribe = () => {
      delete lab.onDescribe;
      external.abort();
    };
    await ticks(1);
    step(200);
    return {
      cancelled,
      nested,
      result: await seeking,
      aborted: external.signal.aborted,
      snapshots,
      final: active(),
    };
  });
  expect(proof).toEqual({
    cancelled: 'cancelled',
    nested: 'cancelled',
    result: 'focused',
    aborted: true,
    snapshots: [
      ['n11', 'n11 in A2'],
      ['R', 'R'],
      ['n13', 'n13 in B'],
    ],
    final: ['R', 'R'],
  });
});

test('revocation from a label formatter detaches the completed command before returning', async ({
  page,
}) => {
  await pyramidPage(page, { initial: fullDelivery() });
  await ready(page);
  await page.getByRole('application').press('Home');
  const proof = await page.evaluate(async () => {
    const { engine, ticks, step } = window.runtimeLab;
    const lab = window.pyramidLab;
    const sequence: string[] = [];
    const command = engine.pyramid!.reveal('n13', {
      signal: {
        aborted: false,
        addEventListener() {},
        removeEventListener() {
          sequence.push('detached');
        },
      },
    });
    lab.onDescribe = () => {
      delete lab.onDescribe;
      engine.setScene(null);
      sequence.push('revoked');
    };
    for (let i = 0; i < 8 && engine.pyramid; i++) {
      await ticks(1);
      step(200);
    }
    return { result: await command, sequence };
  });
  expect(proof).toEqual({ result: 'focused', sequence: ['detached', 'revoked'] });
});

for (const fail of [false, true]) {
  test(
    fail
      ? 'revokes both contour owners before a failed observer can dispose the engine'
      : 'releases the previous highlight during a reentrant map replacement',
    async ({ page }) => {
      const probe = await delayed(page);
      const proof = await probe.evaluate(async ({ move, near, parts, draw }, fail) => {
        const { engine, ticks, trace, gl } = window.runtimeLab;
        const lab = window.pyramidLab;
        move(near);
        await ticks(1);
        engine.interaction.setFocus('B');
        await draw();
        const events: string[] = [];
        const root = lab.calls.filter((call) => !call.presented).at(-1)!.signal;
        root.addEventListener('abort', () => events.push('abort'));
        const command = engine.pyramid!.reveal('n13');
        await ticks(1);
        parts[0]!.send();
        let atRevoke = -1;
        lab.onFailure = () => {
          events.push('failed');
          engine.dispose();
        };
        lab.onDescribe = () => {
          delete lab.onDescribe;
          // The visible terminal is replacing B's contour in this very frame.
          if (fail) {
            gl.enable(0);
          }
          engine.setScene(null);
          atRevoke = trace.deletedBuffers;
        };
        await draw();
        return { result: await command, events, atRevoke, after: trace.deletedBuffers };
      }, fail);
      expect(proof.result).toBe('focused');
      expect(proof.events).toEqual(fail ? ['abort', 'failed'] : ['abort']);
      expect(proof.atRevoke).toBeGreaterThan(0);
      expect(proof.after).toBe(proof.atRevoke);
    },
  );
}

test('does not publish an invalid map after a terminal backend failure', async ({ page }) => {
  await pyramidPage(page);
  await ready(page);
  const proof = await page.evaluate(() => {
    const { engine, gl, states } = window.runtimeLab;
    const { scene, states: changes } = window.pyramidLab;
    gl.enable(0);
    engine.setScene(
      { ...scene, cache: { maxBytes: 1, maxRecords: 1 } },
      { lod: { maxInstances: 32_000 } },
    );
    return { backend: states.at(-1)?.event, map: engine.getStats().pyramid, changes };
  });
  expect(proof).toEqual({ backend: 'failed', map: null, changes: ['loading', 'ready'] });
});

test('keeps useful replies when a theme change interrupts a draw with a live context', async ({
  page,
}) => {
  const probe = await delayed(page);
  const proof = await probe.evaluate(async ({ move, near, parts, addresses, draw, onNextDraw }) => {
    const { engine, canvas, gl, step, ticks } = window.runtimeLab;
    move(near);
    const command = engine.pyramid!.reveal('n1');
    await ticks(1);
    const before = engine.getStats().frameId;
    engine.setTheme('dark', true);
    onNextDraw(() => engine.setTheme('light', false));
    const interrupted =
      step().frameId === before && getComputedStyle(canvas).visibility === 'hidden';
    // Both replies belong to the same installation, even while the canvas is hidden.
    addresses[0]!.send(false);
    parts[0]!.send();
    await draw();
    return {
      interrupted,
      lost: gl.isContextLost(),
      accepted: parts[0]!.buffer.byteLength === 0,
      outcome: await Promise.race([command, Promise.resolve('pending')]),
      focus: engine.interaction.focusedId,
    };
  });
  expect(proof).toEqual({
    interrupted: true,
    lost: false,
    accepted: true,
    outcome: 'focused',
    focus: 'n1',
  });
});

test('clearing focus during a warm reveal preserves the pages used by the draw', async ({
  page,
}) => {
  const probe = await delayed(page, { motion: true });
  const result = await probe.evaluate(async ({ draw, far, move, parts, onNextDraw }) => {
    const { engine, ticks, canvas, step } = window.runtimeLab;
    const nav = engine.pyramid!;
    const warm = nav.reveal('n13');
    await ticks(1);
    parts[0]!.send();
    await draw();
    await draw();
    const first = await warm;
    move(far);
    await draw();
    engine.interaction.setFocus('R');
    await draw();
    const before = engine.getStats().frameId;
    const command = nav.reveal('n13');
    await ticks(1);
    onNextDraw(() => engine.interaction.setFocus(null));
    const interrupted = step().frameId === before;
    await draw();
    return {
      first,
      interrupted,
      outcome: await command,
      state: engine.getStats().state,
      recovered:
        engine.getStats().frameId > before && getComputedStyle(canvas).visibility === 'visible',
      focus: engine.interaction.focusedId,
      reads: parts.length,
    };
  });
  expect(result).toEqual({
    first: 'focused',
    interrupted: true,
    outcome: 'cancelled',
    state: 'ready',
    recovered: true,
    focus: null,
    reads: 1,
  });
});

test('cancels a terminal request at keyboard intent and again inside the first draw', async ({
  page,
}) => {
  const probe = await delayed(page);
  const surface = page.getByRole('application');
  await surface.focus();
  const issued = await probe.evaluateHandle(async () => {
    const { engine, ticks } = window.runtimeLab;
    const result = engine.pyramid!.reveal('n13');
    await ticks(1);
    return { result };
  });
  await page.keyboard.press('Home');
  expect(await probe.evaluate(({ parts }) => parts[0]!.signal.aborted)).toBe(true);
  expect(await probe.evaluate(({ parts }) => typeof parts[0]!.signal.reason)).toBe('string');
  expect(await issued.evaluate(({ result }) => result)).toBe('cancelled');
  const proof = await probe.evaluate(async ({ parts, draw, observe, onNextDraw }) => {
    const { engine, ticks, step, canvas } = window.runtimeLab;
    step();
    const abort = new AbortController();
    const outcome: string[] = [];
    const command = engine
      .pyramid!.reveal('n13', { signal: abort.signal })
      .then((result) => outcome.push(result));
    await ticks(1);
    parts[1]!.send();
    await ticks(1);
    const staged = { target: observe().target, focus: observe().focus, results: [...outcome] };
    onNextDraw(() => abort.abort());
    const frame = engine.getStats().frameId;
    const rejected = step();
    const hidden = getComputedStyle(canvas).visibility === 'hidden';
    await draw();
    await command;
    const before = observe();
    parts[0]!.send();
    await draw();
    return {
      staged,
      outcome,
      interrupted: abort.signal.aborted,
      uncommitted: rejected.frameId === frame && hidden,
      recovered: before.frameId > frame && getComputedStyle(canvas).visibility === 'visible',
      before,
      after: observe(),
    };
  });
  expect(proof.staged).toEqual({ target: null, focus: 'R', results: [] });
  expect(proof.interrupted).toBe(true);
  expect(proof.uncommitted).toBe(true);
  expect(proof.recovered).toBe(true);
  expect(proof.outcome).toEqual(['cancelled']);
  expect(proof.before.focus).toBe('R');
  expect(proof.after).toEqual(proof.before);
});

for (const outcome of ['ok', 'reject'] as const) {
  test(
    'keeps the successful retry after a stale ' + outcome + ' for the same part',
    async ({ page }) => {
      const probe = await delayed(page);
      const result = await probe.evaluate(
        async ({ move, near, far, parts, terminal, observe, draw }, outcome) => {
          const { engine, ticks, step } = window.runtimeLab;
          const nav = engine.pyramid!;
          move(near);
          await ticks(1);
          const pending = engine.getStats();
          move(far);
          const aborted = parts[0]!.signal.aborted;
          move(near);
          await ticks(1);
          parts[1]!.send('corrupt');
          await draw();
          const failed = observe();
          const fallback = engine.interaction.getTarget('B');
          const idle = step(180).idle;
          const attempts = parts.length;
          nav.retry();
          await draw();
          parts[2]!.send();
          await draw();
          const fresh = observe();
          parts[0]!.send(outcome);
          await draw();
          return {
            terminal,
            pending,
            aborted,
            failed,
            fallback,
            idle,
            attempts,
            fresh,
            stillOwned: parts[0]!.buffer.byteLength,
            late: observe(),
          };
        },
        outcome,
      );
      expect(result.pending.pyramid).toMatchObject({
        state: 'ready',
        detail: {
          pending: 1,
          reservedBytes: result.terminal.byteLength,
          reservedRecords: result.terminal.recordCount,
        },
      });
      expect(result.aborted).toBe(true);
      expect(result.failed).toMatchObject({
        target: null,
        pyramid: {
          state: 'ready',
          error: null,
          detail: {
            failed: 1,
            pending: 0,
            lastError: { operation: 'part', partId: result.terminal.partId },
          },
        },
      });
      expect(result.fallback).toMatchObject({ kind: 'container', id: 'B' });
      expect(result.idle).toBe(true);
      expect(result.attempts).toBe(2);
      expect(result.fresh).toMatchObject({
        target: { address: { source: 'object', partId: result.terminal.partId } },
        pyramid: {
          detail: { failed: 0, pending: 0, reservedBytes: 0, reservedRecords: 0, lastError: null },
        },
      });
      expect(result.late).toEqual(result.fresh);
      expect(result.stillOwned).toBe(result.terminal.byteLength);
      await page.mouse.click(320, 210);
      expect((await page.evaluate(readState)).selection).toEqual(['n13']);
    },
  );
}

for (const key of ['source', 'view', 'data', 'access', 'layout', 'A-B-A'] as const) {
  test('drops stale navigation after changing ' + key, async ({ page }) => {
    const probe = await delayed(page);
    const next = key === 'A-B-A' ? version : { ...version, [key]: 'other' };
    const replacement = fullDelivery(mapData(key === 'data'), next);
    const intermediate =
      key === 'A-B-A' ? fullDelivery(mapData(), { ...version, source: 'other' }) : null;
    const previous = await probe.evaluateHandle(
      async ({ parts, options }, { replacement, intermediate }) => {
        const { engine, ticks } = window.runtimeLab;
        const { prepare } = window.pyramidLab;
        const old = engine.pyramid!;
        const first = old.reveal('n13');
        await ticks(1);
        const command = old.reveal('n13');
        await ticks(1);
        if (intermediate) {
          engine.setScene(prepare(intermediate), options);
        }
        engine.setScene(prepare(replacement), options);
        return {
          old,
          cancelled: await Promise.all([first, command]),
          aborted: parts.map(({ signal }) => signal.aborted),
        };
      },
      { replacement, intermediate },
    );
    expect(await previous.evaluate(({ cancelled, aborted }) => ({ cancelled, aborted }))).toEqual({
      cancelled: ['cancelled', 'cancelled'],
      aborted: [true, true],
    });
    await ready(page);
    if (key === 'data') {
      expect(
        await page.evaluate(() => window.runtimeLab.engine.interaction.getTarget('n13')),
      ).toMatchObject({
        address: { source: 'peak', version: next },
      });
    }
    const proof = await probe.evaluate(async ({ observe, parts, draw }, previous) => {
      const { engine } = window.runtimeLab;
      const current = engine.pyramid!;
      const command = current.reveal('n13');
      await draw();
      await draw();
      const result = await command;
      const fresh = observe();
      previous.old.retry();
      const stale = await previous.old.reveal('n13');
      parts[0]!.send();
      parts[1]!.send('reject');
      await draw();
      return { fresh, result, stale, late: observe(), stable: engine.pyramid === current };
    }, previous);
    expect(proof).toMatchObject({
      result: 'focused',
      stale: 'cancelled',
      stable: true,
      fresh: {
        focus: 'n13',
        target: { version: next, address: { source: 'object', version: next } },
      },
    });
    expect(proof.late).toEqual(proof.fresh);
  });
}

for (const replacement of ['snapshot', 'graph'] as const) {
  test(
    'keeps the installation made inside abort while switching to ' + replacement,
    async ({ page }) => {
      const probe = await delayed(page);
      const result = await probe.evaluate(
        async ({ parts, options }, { replacement, next, input }) => {
          const { engine, ticks, layout, canvas, scene } = window.runtimeLab;
          const command = engine.pyramid!.reveal('n13');
          await ticks(1);
          const during: boolean[] = [];
          parts[0]!.signal.addEventListener(
            'abort',
            () => {
              during.push(
                engine.pyramid === null,
                engine.getStats().pyramid === null,
                engine.interaction.getTarget('R') === null,
                getComputedStyle(canvas).visibility === 'hidden',
              );
              engine.setScene(window.pyramidLab.prepare(next), options);
            },
            { once: true },
          );
          if (replacement === 'graph') {
            engine.setGraph({ input, version: next.root.version }, options);
          } else {
            engine.setScene(layout.packScene(scene()));
          }
          parts[0]!.send('reject');
          return { result: await command, during };
        },
        {
          replacement,
          next: fullDelivery(mapData(), { ...version, access: 'new' }),
          input: summaryGraph(),
        },
      );
      expect(result).toEqual({ result: 'cancelled', during: [true, true, true, true] });
      await ready(page);
      expect(
        await page.evaluate(() => window.runtimeLab.engine.interaction.getTarget('R')),
      ).toMatchObject({
        storage: 'pyramid',
        version: { ...version, access: 'new' },
      });
    },
  );
}

async function holdVisibleReads(page: Page) {
  const initial = fullDelivery();
  await pyramidPage(page, {
    initial,
    hold: initial.parts
      .filter(({ ref }) => ref.partId !== initial.root.partId)
      .map(({ ref }) => ref.partId),
  });
  await ready(page);
  const surface = page.getByRole('application');
  await surface.focus();
  return surface;
}

for (const timing of ['before', 'after', 'read error'] as const) {
  test(
    timing === 'read error'
      ? 'detaches the reveal listener before a signal read error triggers disposal'
      : 'dispose inside addEventListener ' + timing + ' attaching the listener',
    async ({ page }) => {
      const surface = await holdVisibleReads(page);
      const proof = await surface.evaluate(async (element, timing) => {
        const { engine } = window.runtimeLab;
        const lab = window.pyramidLab;
        const listeners = new Set<() => void>();
        let atError: number | undefined;
        let atReadAbort: number | undefined;
        let atBlur: number | undefined;
        if (timing === 'read error') {
          lab.onState = () => {
            const state = engine.getStats().pyramid;
            if (state?.state === 'ready' && state.detail.lastError) {
              delete lab.onState;
              atError = listeners.size;
              engine.dispose();
            }
          };
        }
        lab.calls[1]!.signal.addEventListener('abort', () => {
          atReadAbort = listeners.size;
        });
        element.addEventListener('blur', () => {
          atBlur = listeners.size;
          for (const listener of listeners) {
            listener();
          }
        });
        const command = engine.pyramid!.reveal('n1', {
          signal: {
            get aborted() {
              if (timing === 'read error' && listeners.size) {
                throw new Error('Cannot read aborted after registration');
              }
              return atBlur !== undefined;
            },
            addEventListener(_type, listener) {
              if (timing === 'before') {
                engine.dispose();
              }
              listeners.add(listener);
              if (timing === 'after') {
                engine.dispose();
              }
            },
            removeEventListener(_type, listener) {
              listeners.delete(listener);
            },
          },
        });
        return {
          atError,
          atReadAbort,
          atBlur,
          remaining: listeners.size,
          lookups: lab.locates.length,
          outcome: await command,
        };
      }, timing);
      expect(proof).toEqual({
        atError: timing === 'read error' ? 0 : undefined,
        atReadAbort: 0,
        atBlur: 0,
        remaining: 0,
        lookups: 0,
        outcome: timing === 'read error' ? 'error' : 'cancelled',
      });
    },
  );
}

for (const trigger of [
  'direct',
  'after revoke',
  'lookup abort',
  'read abort',
  'unsubscribe',
  'unsubscribe during failed revoke',
  'lookup abort after backend failure',
  'describeTarget',
] as const) {
  test('dispose cancels work before blur and focusout (' + trigger + ')', async ({ page }) => {
    const surface = await holdVisibleReads(page);
    const proof = await page.evaluate(async (trigger) => {
      const { engine, canvas, host } = window.runtimeLab;
      const { calls, locates } = window.pyramidLab;
      const surface = host.querySelector('[role="application"]')!;
      const listeners = new Set<() => void>();
      // Both visible reads are held. Revoke before the lookup can settle.
      const command = engine.pyramid!.reveal('n1', {
        signal: {
          aborted: false,
          addEventListener(_type, listener) {
            listeners.add(listener);
          },
          removeEventListener(_type, listener) {
            listeners.delete(listener);
            if (trigger === 'unsubscribe' || trigger === 'unsubscribe during failed revoke') {
              dispose();
            }
          },
        },
      });
      const lookup = locates[0]!.signal;
      function inspect(type: string) {
        return {
          type,
          visible: canvas.checkVisibility({ visibilityProperty: true }),
          state: engine.getStats().state,
          liveSignals: calls.filter(({ signal }) => !signal.aborted).length,
          locating: !lookup.aborted,
          listening: listeners.size > 0,
        };
      }
      const events = [inspect('before')];
      const previous = engine.interaction;
      let rotatedAtFailure: boolean | undefined;
      window.pyramidLab.onFailure = () => {
        rotatedAtFailure = previous !== engine.interaction;
        events.push(inspect('failed'));
      };
      const atAbort: { lookup?: number; read?: number } = {};
      let hiddenAtAbort = false;
      function dispose() {
        engine.dispose();
        events.push(inspect('returned'));
      }
      lookup.addEventListener('abort', () => {
        atAbort.lookup = listeners.size;
        hiddenAtAbort = !canvas.checkVisibility({ visibilityProperty: true });
        if (trigger === 'lookup abort' || trigger === 'lookup abort after backend failure') {
          dispose();
        }
      });
      calls[1]!.signal.addEventListener('abort', () => {
        atAbort.read = listeners.size;
        if (trigger === 'read abort') {
          dispose();
        }
      });
      for (const type of ['blur', 'focusout']) {
        surface.addEventListener(type, () => events.push(inspect(type)));
      }
      if (trigger === 'describeTarget') {
        // The focus change cancels the command but queues cleanup until ARIA is published.
        window.pyramidLab.onDescribe = () => {
          delete window.pyramidLab.onDescribe;
          dispose();
        };
        engine.interaction.setFocus('A');
      } else if (trigger === 'lookup abort after backend failure') {
        window.runtimeLab.gl.enable(0);
        engine.setPreviews([
          {
            key: 'preview',
            specimenId: engine.specimens[0]!.id,
            mode: 'plan',
            rectCss: { x: 0, y: 0, width: 64, height: 64 },
          },
        ]);
      } else if (trigger !== 'direct') {
        if (trigger === 'unsubscribe during failed revoke') {
          window.runtimeLab.gl.enable(0);
        }
        engine.setScene(null);
      }
      if (trigger === 'direct' || trigger === 'after revoke') {
        dispose();
      }
      return {
        events,
        atAbort,
        rotatedAtFailure,
        hiddenAtAbort,
        removed: !surface.isConnected && !canvas.isConnected,
        outcome: await command,
      };
    }, trigger);
    const failed =
      trigger === 'unsubscribe during failed revoke' ||
      trigger === 'lookup abort after backend failure';
    const stopped = {
      visible: false,
      state: 'disposed',
      liveSignals: 0,
      locating: false,
      listening: false,
    };
    expect(proof).toEqual({
      events: [
        {
          type: 'before',
          visible: true,
          state: 'ready',
          liveSignals: 3,
          locating: true,
          listening: true,
        },
        ...(failed ? [{ ...stopped, type: 'failed', state: 'failed' }] : []),
        { type: 'blur', ...stopped },
        { type: 'focusout', ...stopped },
        { type: 'returned', ...stopped },
      ],
      atAbort: { lookup: 0, read: 0 },
      rotatedAtFailure: failed ? true : undefined,
      hiddenAtAbort: true,
      removed: true,
      outcome: 'cancelled',
    });
    await page.evaluate(() => {
      window.runtimeLab.mount({ scene: window.pyramidLab.scene, lod: { maxInstances: 32_000 } });
    });
    await ready(page);
    await expect(surface).toHaveCount(1);
  });
}

for (const phase of ['idle', 'transition', 'context loss'] as const) {
  test(
    'revocation survives late replies and WebGL restoration during ' + phase,
    async ({ page }) => {
      const probe = await delayed(page, { controlled: true, motion: true });
      const surface = page.getByRole('application');
      await surface.press('End');
      await page.evaluate(() => {
        const { engine, step } = window.runtimeLab;
        engine.interaction.sync({ installation: engine.pyramid!, selection: ['n0'], hover: 'n0' });
        step();
        step(200);
      });
      expect(await page.evaluate(readState)).toMatchObject({
        focusedId: 'n0',
        selection: ['n0'],
        active: 'n0 in R',
      });
      await page.locator('#sentinel').focus();
      const held = await probe.evaluateHandle(async ({ parts, move, far }, phase) => {
        const { engine, step, gl, canvas, host, ticks } = window.runtimeLab;
        const extension = gl.getExtension('WEBGL_lose_context')!;
        async function toggle(lost: boolean) {
          const name = lost ? 'webglcontextlost' : 'webglcontextrestored';
          const done = new Promise((resolve) =>
            canvas.addEventListener(name, resolve, { once: true }),
          );
          if (lost) {
            extension.loseContext();
          } else {
            extension.restoreContext();
          }
          await done;
        }
        if (phase !== 'idle') {
          move({ ...far, zoom: 0.5 });
          step(90);
        }
        const old = engine.pyramid!;
        const command = old.reveal('n13');
        await ticks(1);
        const during: boolean[] = [];
        parts[0]!.signal.addEventListener(
          'abort',
          () => {
            during.push(
              engine.pyramid === null,
              engine.getStats().pyramid === null,
              engine.interaction.getTarget('R') === null,
              engine.interaction.selection.length === 0,
              engine.interaction.focusedId === null,
              getComputedStyle(canvas).visibility === 'hidden',
              !host.querySelector('[aria-activedescendant], [role="treeitem"][aria-label]'),
              !host.querySelector('[role="status"]')?.textContent,
            );
          },
          { once: true },
        );
        return { toggle, command, old, during };
      }, phase);
      const before = await page.evaluate(() => window.runtimeLab.engine.getStats());
      expect(before.pyramid).toMatchObject({ state: 'ready', detail: { pending: 1 } });
      if (phase === 'idle') {
        expect(before.idle).toBe(true);
      } else {
        expect(before.detailTransition).toMatchObject({ active: 'a', weightB: 0.5 });
      }
      await expect(surface).not.toBeFocused();
      if (phase === 'context loss') {
        await held.evaluate(({ toggle }) => toggle(true));
        expect(await held.evaluate(({ command }) => command)).toBe('cancelled');
      }
      await page.evaluate(() => window.runtimeLab.engine.setScene(null));
      expect(await page.evaluate(readState)).toEqual({ ...cleared, status: null });
      if (phase !== 'context loss') {
        expect(await held.evaluate(({ during }) => during)).toEqual(Array(8).fill(true));
        await held.evaluate(({ toggle }) => toggle(true));
      }
      const result = await held.evaluate(async ({ old, command }) => {
        old.retry();
        return [await command, await old.reveal('n0')];
      });
      expect(result).toEqual(['cancelled', 'cancelled']);
      await probe.evaluate(({ parts }) => parts[0]!.send());
      await held.evaluate(({ toggle }) => toggle(false));
      await expect.poll(() => page.evaluate(() => window.runtimeLab.step(200).state)).toBe('ready');
      expect(await page.evaluate(readState)).toEqual({ ...cleared, status: null });
    },
  );
}

test('a failed address or insufficient cache never moves the overview or changes focus', async ({
  page,
}) => {
  await pyramidPage(page);
  await ready(page);
  await page.getByRole('application').press('Home');
  const proof = await page.evaluate(async () => {
    const { engine, step } = window.runtimeLab;
    const { locates, calls, scene } = window.pyramidLab;
    const navigation = engine.pyramid!;
    const pose = () => engine.project(0, 0, 0, { x: 0, y: 0 });
    step();
    const before = pose();
    const missing = await navigation.reveal('absent');
    // The root's primary row is already known to start at terminal zero.
    const invalid = await navigation.reveal({
      id: 'R',
      terminal: 1,
      version: scene.source.root.version,
    });
    const outside = await navigation.reveal({
      id: 'n13',
      terminal: 0xffff_ffff,
      version: scene.source.root.version,
    });
    const diagnostic = engine.getStats().pyramid;
    const budget = await navigation.reveal('n13');
    navigation.retry();
    return {
      before,
      missing,
      invalid,
      outside,
      diagnostic,
      budget,
      lookups: locates.map(({ id }) => id),
      state: step().pyramid,
      reads: calls.length,
      after: pose(),
    };
  });
  expect(proof).toMatchObject({
    missing: 'missing',
    invalid: 'error',
    outside: 'error',
    diagnostic: { state: 'ready', detail: { lastError: { operation: 'locate', partId: null } } },
    budget: 'budget',
    lookups: ['absent', 'n13'],
    state: { state: 'ready', detail: { pending: 0, lastError: null } },
    reads: 1,
  });
  expect(proof.after).toEqual(proof.before);
  expect(await page.evaluate(readState)).toMatchObject({
    focusedId: 'R',
    active: 'R',
    visible: true,
  });
});

test('revoking from a detail error callback cannot resume the failed attempt', async ({ page }) => {
  const probe = await delayed(page);
  const proof = await probe.evaluate(async ({ move, near, parts, draw }) => {
    const { engine, ticks } = window.runtimeLab;
    const lab = window.pyramidLab;
    const old = engine.pyramid!;
    move(near);
    await ticks(1);
    let revoked = false;
    lab.onState = () => {
      const current = engine.getStats().pyramid;
      if (current?.state === 'ready' && current.detail.failed) {
        delete lab.onState;
        engine.setScene(null);
        revoked = true;
        old.retry();
      }
    };
    parts[0]!.send('corrupt');
    await draw();
    return { revoked, count: parts.length, stale: await old.reveal('n13') };
  });
  expect(proof).toEqual({ revoked: true, count: 1, stale: 'cancelled' });
  expect(await page.evaluate(readState)).toEqual({ ...cleared, status: null });
});

test('reveals a primary from its parent without waiting for its contents', async ({ page }) => {
  const data = fullDelivery();
  const address = data.locations.find(({ id }) => id === 'A1')!;
  // Opening A must suffice to focus A1 even when zoom also makes the
  // contents of A1 eligible for a visible read.
  await pyramidPage(page, {
    initial: data,
    hold: data.parts
      .filter(({ ref }) => ref.partId !== data.root.partId)
      .map(({ ref }) => ref.partId),
    motion: true,
  });
  await ready(page);
  const proof = await page.evaluate(
    async ({ data, address }) => {
      const { engine, layout, step, ticks } = window.runtimeLab;
      const { scene, calls, locates, release, focus } = window.pyramidLab;
      const root = layout.openPyramidPart(
        Uint8Array.from(data.bytes).buffer,
        { kind: 'root', ref: data.root },
        scene.limits,
      );
      const carrier = root.children.find(({ summary }) => summary.id === 'A')!.ref.partId;
      const navigation = engine.pyramid!;
      const start = engine.interaction.getTarget('A1');
      const hint = { ...address, version: { ...address.version } };
      const pending = navigation.reveal(hint);
      hint.version.layout = 'changed';
      hint.terminal++;
      release(carrier);
      await ticks(2);
      step(0);
      await ticks(1);
      step(200);
      const result = await pending;
      const confirmed = engine.interaction.getTarget('A1');
      const warm = navigation.reveal('A1');
      await ticks(1);
      step(200);
      return {
        start,
        result,
        warm: await warm,
        carrier: confirmed?.storage === 'pyramid' && confirmed.partId === carrier,
        count: calls.filter(({ ref }) => ref.partId === carrier).length,
        locates: locates.length,
        child: engine.interaction.getTarget('n1'),
        focus: engine.interaction.focusedId,
        events: focus.map(({ next, source }) => [next?.id, source]),
      };
    },
    { data, address },
  );
  expect(proof).toEqual({
    start: null,
    result: 'focused',
    warm: 'focused',
    carrier: true,
    count: 1,
    locates: 0,
    child: null,
    focus: 'A1',
    events: [['A1', 'programmatic']],
  });
});

test('commits pyramid opening on post-draw context loss and settles deferred controlled hover declines', async ({
  page,
}) => {
  const graph = mapData();
  const data = fullDelivery(graph);
  await pyramidPage(page, { controlled: true, initial: data, cache: data.rootCache });
  await ready(page);

  // 1. Pyramid opening with immediate post-draw context loss transitions once to ready (no duplicate loading)
  // and attaches engine.interaction before subscribers.
  // 2. Declining a deferred pyramid hover with an unchanged sync({ installation, hover }) settles
  // the pointer sample cleanly instead of re-proposing on subsequent stationary frames.
  const openingLossProof = await page.evaluate(async (data) => {
    const { api, host, step, ticks } = window.runtimeLab;
    const { prepare } = window.pyramidLab;
    const box = document.createElement('div');
    box.style.position = 'fixed';
    box.style.left = '0';
    box.style.top = '0';
    box.style.width = '360px';
    box.style.height = '260px';
    box.style.zIndex = '100';
    host.parentElement!.append(box);
    const states: string[] = [];
    const proposals: (string | null)[] = [];
    let interactionReadableInSub = false;
    let declineTarget = false;
    const scene = prepare(data);
    const local = api.mount(box, {
      scene,
      lod: { maxInstances: 32_000 },
      interaction: {
        hover: null,
        onHoverChange(event) {
          const id = event.next?.id ?? null;
          proposals.push(id);
          const installation = event.installation!;
          if (declineTarget) {
            local.interaction.sync({ installation, hover: 'A' });
          } else {
            local.interaction.sync({ installation, hover: id });
          }
        },
      },
      onPyramidStateChange(next) {
        states.push(next.state);
      },
    });
    const canvas = box.querySelector('canvas')!;
    const surface = canvas.parentElement!;
    const gl = canvas.getContext('webgl2')!;
    const ext = gl.getExtension('WEBGL_lose_context')!;
    for (let i = 0; i < 60 && local.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(2);
    // Wait for root part load so the next step() runs the opening frame.
    const realDraw = gl.drawArrays.bind(gl);
    let drewOpening = false;
    Object.defineProperty(gl, 'drawArrays', {
      configurable: true,
      value(...args: Parameters<typeof realDraw>) {
        drewOpening = true;
        return realDraw(...args);
      },
    });
    const realLost = gl.isContextLost.bind(gl);
    let lostCalls = 0;
    let lostOnOpening = false;
    Object.defineProperty(gl, 'isContextLost', {
      configurable: true,
      value() {
        if (drewOpening && !lostOnOpening) {
          lostCalls++;
          if (lostCalls === 3) {
            lostOnOpening = true;
            delete (gl as unknown as Record<string, unknown>).drawArrays;
            delete (gl as unknown as Record<string, unknown>).isContextLost;
            ext.loseContext();
          }
        }
        return realLost();
      },
    });
    local.interaction.subscribe(() => {
      try {
        interactionReadableInSub = local.interaction.getTarget('A') !== null;
      } catch {
        interactionReadableInSub = false;
      }
    });
    for (let i = 0; i < 20 && !drewOpening; i++) {
      await ticks(1);
      step();
    }
    delete (gl as unknown as Record<string, unknown>).drawArrays;
    delete (gl as unknown as Record<string, unknown>).isContextLost;
    const statesAfterOpeningLoss = [...states];

    // Wait for async webglcontextlost before restoring so restoreContext actually restores a lost context.
    for (let i = 0; i < 60 && local.getStats().state !== 'lost'; i++) {
      await ticks(1);
    }
    ext.restoreContext();
    for (let i = 0; i < 60 && local.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(2);
    step();
    step();
    const rect = surface.getBoundingClientRect();
    const bB = local.interaction.getTarget('B')!.bounds;
    const pBProj = local.project((bB.minU + bB.maxU) / 2, (bB.minV + bB.maxV) / 2, 0, {
      x: 0,
      y: 0,
    });
    const pB = { x: rect.left + pBProj.x, y: rect.top + pBProj.y };
    local.interaction.sync({ installation: local.interaction.installation!, hover: 'A' });
    step();
    ext.loseContext();
    for (let i = 0; i < 60 && local.getStats().state !== 'lost'; i++) {
      await ticks(1);
    }
    proposals.length = 0;
    declineTarget = true;
    surface.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        pointerId: 72,
        pointerType: 'mouse',
        isPrimary: true,
        clientX: pB.x,
        clientY: pB.y,
      }),
    );
    ext.restoreContext();
    for (let i = 0; i < 60 && local.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(1);
    step();
    const afterDecline = [...proposals];
    local.interaction.setFocus('A');
    step();
    const afterRedraw = [...proposals];
    const hoveredAfterDecline = local.interaction.hoveredId;
    local.dispose();
    box.remove();
    return {
      lostOnOpening,
      statesAfterOpeningLoss,
      interactionReadableInSub,
      afterDecline,
      afterRedraw,
      hoveredAfterDecline,
    };
  }, data);
  expect(openingLossProof).toEqual({
    lostOnOpening: true,
    statesAfterOpeningLoss: ['loading', 'ready'],
    interactionReadableInSub: true,
    afterDecline: ['B'],
    afterRedraw: ['B'],
    hoveredAfterDecline: 'A',
  });
});
