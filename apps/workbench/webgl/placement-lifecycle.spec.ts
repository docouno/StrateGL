import { expect, test } from '@playwright/test';
import type { PlacementEditor, PlacementResult } from 'strategl';
import type { PlacementState } from 'strategl/layout';
import { checkErrors, drag, placementPage, point, slot, step } from './placement-fixture.js';
import { pyramidPage, ready } from './pyramid-fixture.js';
import { startFrames } from './runtime-fixture.js';

// Chromium's headless shell keeps background tabs focused.
test.use({ channel: 'chromium' });
test.afterEach(checkErrors);

const destination = slot(1, 19);
const stale = { ok: false, reason: 'stale' };
const unavailable = { ok: false, reason: 'unavailable' };
const pinned = { slot: destination, pinned: true };

test('validates replacement data before revoking the current editor, even on the same input', async ({
  page,
}) => {
  await placementPage(page);
  const proof = await page.evaluate((target) => {
    const { engine, step, layout, api } = window.runtimeLab;
    const { scene, options, graph } = window.placementLab;
    const original = engine.placement!;
    const moved = original.move('n0', target);
    if (!moved.ok) {
      throw new Error(moved.reason);
    }
    const initial = original.save();
    step();
    function rejected(run: () => void) {
      try {
        run();
        return false;
      } catch (error) {
        if (!(error instanceof RangeError) || engine.placement !== original) {
          throw error;
        }
        return error instanceof api.PlacementError && error instanceof layout.PlacementError
          ? error.code
          : 'range';
      }
    }
    const invalid = [
      rejected(() =>
        engine.setScene(scene, { placement: { ...options, baseKey: 'other', initial } }),
      ),
      rejected(() =>
        engine.setScene(scene, {
          placement: {
            ...options,
            initial: {
              ...initial,
              patch: { nodePins: [...initial.patch.nodePins, ...initial.patch.nodePins] },
            },
          },
        }),
      ),
      rejected(() => engine.setScene(layout.packScene(graph.scene), { placement: options })),
    ];
    const retained = original.save();
    let checks = 0;
    const policy = {
      ...options,
      initial,
      canMove() {
        if (++checks === 1) {
          return false;
        }
        throw new Error('Permission lookup failed');
      },
    };
    const locked = engine.setScene(scene, { placement: policy })!;
    const installed = locked === engine.placement;
    const beforeFrame = locked.undo(moved.transaction);
    step();
    const readOnly = locked.get('n0');
    const restoreChecks = checks;
    const denied = locked.undo(moved.transaction);
    const failed = locked.undo(moved.transaction);
    const preserved = locked.save();
    const old = {
      revision: original.revision,
      move: original.move('n0', target),
      begin: original.begin('n0'),
      get: original.get('n0'),
      undo: original.undo(moved.transaction),
      cancel: original.cancel(),
    };
    let saveRejected = false;
    try {
      original.save();
    } catch (error) {
      saveRejected = error instanceof RangeError;
    }
    engine.setScene(scene);
    step();
    const plain = { editor: engine.placement, target: engine.interaction.getTarget('n0') };
    engine.setScene(scene, { placement: { ...options, initial } });
    step();
    const fresh = engine.placement!;
    const undo = fresh.undo(moved.transaction);
    step();
    const after = fresh.get('n0');
    engine.setScene(null);
    const cleared = {
      editor: engine.placement,
      prior: fresh.move('n0', target),
      revision: fresh.revision,
    };
    engine.setScene(scene, { placement: options });
    step();
    const last = engine.placement!;
    engine.dispose();
    return {
      invalid,
      initial,
      retained,
      readOnly,
      beforeFrame,
      restoreChecks,
      checks,
      denied,
      failed,
      preserved,
      old,
      installed,
      saveRejected,
      plain,
      undo,
      after,
      cleared,
      disposed: last.move('n0', target),
    };
  }, destination);
  expect(proof.invalid).toEqual(['invalid-initial', 'invalid-initial', 'range']);
  expect(proof.retained).toEqual(proof.initial);
  expect(proof.installed).toBe(true);
  expect(proof.old).toEqual({
    revision: 1,
    move: stale,
    begin: stale,
    get: null,
    undo: stale,
    cancel: false,
  });
  expect(proof.saveRejected).toBe(true);
  expect(proof.beforeFrame).toEqual(unavailable);
  expect(proof.readOnly).toEqual(pinned);
  expect(proof.restoreChecks).toBe(0);
  expect(proof.checks).toBe(2);
  expect(proof.denied).toEqual({ ok: false, reason: 'denied' });
  expect(proof.failed).toEqual(proof.denied);
  expect(proof.preserved).toEqual(proof.initial);
  expect(proof.plain).toMatchObject({ editor: null, target: { bounds: { minU: 1, minV: 1 } } });
  expect(proof.undo).toMatchObject({ ok: true, kind: 'undo' });
  expect(proof.after).toEqual({ slot: slot(1, 1), pinned: false });
  expect(proof.cleared).toEqual({ editor: null, prior: stale, revision: 2 });
  expect(proof.disposed).toEqual(stale);
});

test('propagates a subscriber RangeError after accepting a valid initial placement', async ({
  page,
}) => {
  await placementPage(page);
  const result = await page.evaluate((target) => {
    const { engine, api, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    const original = engine.placement!;
    original.move('n0', target);
    step();
    const initial = original.save();
    const failure = new RangeError('Listener interrupted');
    const stop = engine.interaction.subscribe(() => {
      stop();
      throw failure;
    });
    try {
      engine.setScene(scene, { placement: { ...options, initial } });
    } catch (error) {
      return {
        reported: error === failure && !(error instanceof api.PlacementError),
        restored: engine.placement !== original && engine.placement?.get('n0'),
      };
    }
  }, destination);
  expect(result).toEqual({ reported: true, restored: pinned });
});

test('binds onInstall synchronously before subscribers and skips superseded uploads', async ({
  page,
}) => {
  await placementPage(page);
  const result = await page.evaluate(() => {
    const { engine, host, gl, api } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    const order: string[] = [];
    let boundOnSetScene: unknown = null;
    const stop = engine.interaction.subscribe(() => {
      order.push('subscriber:' + (boundOnSetScene === engine.placement));
    });
    const returned = engine.setScene(scene, {
      placement: {
        ...options,
        onInstall(editor) {
          boundOnSetScene = editor;
          order.push('onInstall:' + (editor === engine.placement));
        },
      },
    });
    stop();

    // Invalid initial state throws PlacementError before onInstall runs.
    let invalidCalled = false;
    let threwPlacementError = false;
    try {
      engine.setScene(scene, {
        placement: {
          ...options,
          initial: {
            baseKey: 'wrong-key',
            revision: 0,
            patch: { nodePins: [] },
            automaticSlots: [],
            undoOf: null,
          },
          onInstall() {
            invalidCalled = true;
          },
        },
      });
    } catch (error) {
      threwPlacementError = error instanceof api.PlacementError && error.code === 'invalid-initial';
    }

    // Superseded during GPU upload skips onInstall and returns null.
    let supersededCalled = false;
    const write = gl.bufferData.bind(gl);
    Object.defineProperty(gl, 'bufferData', {
      configurable: true,
      value(...args: Parameters<typeof write>) {
        write(...args);
        Object.defineProperty(gl, 'bufferData', { value: write });
        engine.setScene(scene, { placement: { ...options, baseKey: 'winner' } });
      },
    });
    const supersededReturned = engine.setScene(scene, {
      placement: {
        ...options,
        baseKey: 'loser',
        onInstall() {
          supersededCalled = true;
        },
      },
    });

    const supersededNull =
      supersededReturned === null && engine.placement?.save().baseKey === 'winner';

    // When onInstall throws, primary error wins while subscribers still finish publishing.
    const installFailure = new Error('install failed');
    let subscriberAfterThrow = false;
    const stopThrow = engine.interaction.subscribe(() => {
      subscriberAfterThrow = true;
      throw new Error('secondary subscriber error');
    });
    let primaryErrorWon = false;
    try {
      engine.setScene(scene, {
        placement: {
          ...options,
          onInstall() {
            throw installFailure;
          },
        },
      });
    } catch (error) {
      primaryErrorWon = error === installFailure;
    }
    stopThrow();

    // mount() fires onInstall synchronously and stays safe if onInstall disposes immediately.
    engine.dispose();
    const freshHost = document.createElement('div');
    freshHost.style.width = '640px';
    freshHost.style.height = '420px';
    host.parentElement!.append(freshHost);
    let mountedEditor: unknown = null;
    const mounted = api.mount(freshHost, {
      scene,
      placement: {
        ...options,
        onInstall(editor) {
          mountedEditor = editor;
        },
      },
    });
    const mountMatched = mountedEditor !== null && mountedEditor === mounted.placement;
    mounted.dispose();
    const disposeHost = document.createElement('div');
    disposeHost.style.width = '640px';
    disposeHost.style.height = '420px';
    host.parentElement!.append(disposeHost);
    const second = api.mount(disposeHost, {
      scene,
      placement: {
        ...options,
        onInstall(editor) {
          editor.cancel();
        },
      },
    });
    const disposedEditor = second.setScene(scene, {
      placement: {
        ...options,
        onInstall() {
          second.dispose();
        },
      },
    });
    const disposedCleanly = disposedEditor !== null && second.placement === null;
    freshHost.remove();
    disposeHost.remove();

    return {
      order,
      sameHandle: returned === boundOnSetScene && returned !== null,
      invalidCalled,
      threwPlacementError,
      supersededCalled,
      supersededNull,
      winnerKey: engine.getStats().state === 'disposed' ? 'disposed' : 'live',
      subscriberAfterThrow,
      primaryErrorWon,
      mountMatched,
      disposedCleanly,
    };
  });
  expect(result).toEqual({
    order: ['onInstall:true', 'subscriber:true'],
    sameHandle: true,
    invalidCalled: false,
    threwPlacementError: true,
    supersededCalled: false,
    supersededNull: true,
    winnerKey: 'disposed',
    subscriberAfterThrow: true,
    primaryErrorWon: true,
    mountMatched: true,
    disposedCleanly: true,
  });
});

test('keeps onInstall delivery exact across WorldPack, context loss, revocation and errors', async ({
  page,
}) => {
  await placementPage(page);
  const result = await page.evaluate(async () => {
    const { engine, host, gl, api, layout, step, ticks } = window.runtimeLab;
    const { scene, options, graph } = window.placementLab;

    // 1. Nested setWorldPack during bufferData preserves onInstall before subscribers.
    const packOrder: string[] = [];
    let packEditor: unknown = null;
    const stopPack = engine.interaction.subscribe(() => {
      packOrder.push('subscriber:' + (packEditor === engine.placement));
    });
    const write1 = gl.bufferData.bind(gl);
    Object.defineProperty(gl, 'bufferData', {
      configurable: true,
      value(...args: Parameters<typeof write1>) {
        write1(...args);
        Object.defineProperty(gl, 'bufferData', { value: write1 });
        engine.setWorldPack(api.Prisms);
      },
    });
    const packReturned = engine.setScene(scene, {
      placement: {
        ...options,
        baseKey: 'pack-preserved',
        onInstall(editor) {
          packEditor = editor;
          packOrder.push('onInstall:' + (editor === engine.placement));
        },
      },
    });
    stopPack();
    step();

    // 2. setScene(null) during bufferData skips onInstall and returns null.
    let clearedInstallCalled = false;
    const write2 = gl.bufferData.bind(gl);
    Object.defineProperty(gl, 'bufferData', {
      configurable: true,
      value(...args: Parameters<typeof write2>) {
        write2(...args);
        Object.defineProperty(gl, 'bufferData', { value: write2 });
        engine.setScene(null);
      },
    });
    const clearedReturned = engine.setScene(scene, {
      placement: {
        ...options,
        baseKey: 'cleared-upload',
        onInstall() {
          clearedInstallCalled = true;
        },
      },
    });

    // 3. Final isContextLost() replacement skips outer onInstall; WorldPack keeps onInstall before subscriber.
    engine.setScene(scene, { placement: { ...options, baseKey: 'before-lost-hook' } });
    step();
    const finalOrder: string[] = [];
    const getErr = gl.getError.bind(gl);
    const isLost = gl.isContextLost.bind(gl);
    Object.defineProperty(gl, 'getError', {
      configurable: true,
      value() {
        const err = getErr();
        Object.defineProperty(gl, 'getError', { value: getErr });
        Object.defineProperty(gl, 'isContextLost', {
          configurable: true,
          value() {
            Object.defineProperty(gl, 'isContextLost', { value: isLost });
            engine.setScene(scene, {
              placement: {
                ...options,
                baseKey: 'final-winner',
                onInstall(editor) {
                  finalOrder.push('winner:' + (editor === engine.placement));
                },
              },
            });
            return isLost();
          },
        });
        return err;
      },
    });
    const stopFinal = engine.interaction.subscribe(() => {
      finalOrder.push('sub:' + engine.placement?.save().baseKey);
    });
    const finalOuterReturned = engine.setScene(scene, {
      placement: {
        ...options,
        baseKey: 'final-outer',
        onInstall() {
          finalOrder.push('outer');
        },
      },
    });
    stopFinal();
    step();

    // 4. onChange installing a new scene then WorldPack or null delivers onInstall while live, never stale.
    const onChangeEvents: string[] = [];
    const onChangeEditor = engine.setScene(scene, {
      placement: {
        ...options,
        baseKey: 'onchange-base',
        onChange() {
          const next = engine.setScene(scene, {
            placement: {
              ...options,
              baseKey: 'onchange-next',
              onInstall(editor) {
                onChangeEvents.push(
                  'install:' + (editor === engine.placement) + ':' + editor.save().baseKey,
                );
              },
            },
          });
          onChangeEvents.push('returned:' + (next === engine.placement));
          engine.setWorldPack(api.Prisms);
          engine.setScene(null);
        },
      },
    })!;
    step();
    onChangeEditor.move('n0', { explicitContainerId: 'root', localU: 1, localV: 19 });
    step();

    // 5. Primary error preservation: onInstall + outgoing onPreview(null), and onChange + deferred subscriber.
    const installPrimary = new Error('install primary');
    const previewSecondary = new Error('preview secondary');
    let previewCleared = false;
    const activeEditor = engine.setScene(scene, {
      placement: {
        ...options,
        baseKey: 'err-prev',
        onPreview(p) {
          if (p === null) {
            previewCleared = true;
            throw previewSecondary;
          }
        },
      },
    })!;
    step();
    if (!activeEditor.begin('n0').ok) {
      throw new Error('Expected begin');
    }
    let installPrimaryWon = false;
    try {
      engine.setScene(scene, {
        placement: {
          ...options,
          baseKey: 'err-next',
          onInstall() {
            throw installPrimary;
          },
        },
      });
    } catch (error) {
      installPrimaryWon = error === installPrimary;
    }
    step();

    const changePrimary = new Error('change primary');
    let deferredSubRan = false;
    let changePrimaryWon = false;
    const changeHost = engine.setScene(scene, {
      placement: {
        ...options,
        baseKey: 'change-err',
        onChange() {
          const stopSub = engine.interaction.subscribe(() => {
            stopSub();
            deferredSubRan = true;
            throw new Error('deferred subscriber secondary');
          });
          engine.setScene(scene, { placement: { ...options, baseKey: 'change-err-next' } });
          throw changePrimary;
        },
      },
    })!;
    step();
    try {
      changeHost.move('n0', { explicitContainerId: 'root', localU: 1, localV: 19 });
    } catch (error) {
      changePrimaryWon = error === changePrimary;
    }
    step();

    // 6. Pre-event and mid-upload loseContext() deliver onInstall synchronously once and subscribers on restore.
    const canvas = window.runtimeLab.canvas;
    const ext = gl.getExtension('WEBGL_lose_context')!;
    const lostOrder: string[] = [];
    const stopLost = engine.interaction.subscribe(() => {
      lostOrder.push('sub:' + (engine.placement?.save().baseKey ?? 'none'));
    });
    const lostEvent1 = new Promise((resolve) =>
      canvas.addEventListener('webglcontextlost', resolve, { once: true }),
    );
    ext.loseContext();
    const lostReturned = engine.setScene(scene, {
      placement: {
        ...options,
        baseKey: 'pre-event-lost',
        onInstall(editor) {
          lostOrder.push('install:' + (editor === engine.placement));
        },
      },
    });
    const lostImmediate = lostReturned !== null && lostReturned === engine.placement;
    const lostBeforeRestore = lostOrder.slice();
    await lostEvent1;
    await ticks(2);
    const restoredEvent1 = new Promise((resolve) =>
      canvas.addEventListener('webglcontextrestored', resolve, { once: true }),
    );
    ext.restoreContext();
    await restoredEvent1;
    await ticks(2);
    step();
    stopLost();
    const lostAfterRestore =
      engine.placement === lostReturned && engine.getStats().state === 'ready';

    const midLostOrder: string[] = [];
    const stopMidLost = engine.interaction.subscribe(() => {
      midLostOrder.push('sub:' + (engine.placement?.save().baseKey ?? 'none'));
    });
    const lostEvent2 = new Promise((resolve) =>
      canvas.addEventListener('webglcontextlost', resolve, { once: true }),
    );
    const writeLost = gl.bufferData.bind(gl);
    Object.defineProperty(gl, 'bufferData', {
      configurable: true,
      value(...args: Parameters<typeof writeLost>) {
        writeLost(...args);
        Object.defineProperty(gl, 'bufferData', { value: writeLost });
        ext.loseContext();
      },
    });
    const midLostReturned = engine.setScene(scene, {
      placement: {
        ...options,
        baseKey: 'mid-upload-lost',
        onInstall(editor) {
          midLostOrder.push('install:' + (editor === engine.placement));
        },
      },
    });
    const midLostImmediate = midLostReturned !== null && midLostReturned === engine.placement;
    const midLostBeforeRestore = midLostOrder.slice();
    await lostEvent2;
    await ticks(2);
    const restoredEvent2 = new Promise((resolve) =>
      canvas.addEventListener('webglcontextrestored', resolve, { once: true }),
    );
    ext.restoreContext();
    await restoredEvent2;
    await ticks(2);
    step();
    stopMidLost();
    const midLostAfterRestore =
      engine.placement === midLostReturned && engine.getStats().state === 'ready';

    // 7. OUT_OF_MEMORY during upload skips onInstall and returns null; mount() onInstall throw emits no disposed state.
    const oomHost = document.createElement('div');
    oomHost.style.width = '320px';
    oomHost.style.height = '240px';
    host.parentElement!.append(oomHost);
    const oomScene = layout.packScene(graph);
    let resolveOomReady: (() => void) | undefined;
    const oomReady = new Promise<void>((resolve) => {
      resolveOomReady = resolve;
    });
    const oomEngine = api.mount(oomHost, {
      scene: oomScene,
      onStateChange(s) {
        if (s === 'ready') {
          resolveOomReady?.();
        }
      },
    });
    if (oomEngine.getStats().state !== 'ready') {
      await oomReady;
    }
    const oomGl = oomHost.querySelector('canvas')!.getContext('webgl2')!;
    const realErr = oomGl.getError.bind(oomGl);
    let oomCalled = false;
    Object.defineProperty(oomGl, 'getError', {
      configurable: true,
      value() {
        Object.defineProperty(oomGl, 'getError', { value: realErr });
        return oomGl.OUT_OF_MEMORY;
      },
    });
    const oomReturned = oomEngine.setScene(oomScene, {
      placement: {
        ...options,
        baseKey: 'oom',
        onInstall() {
          oomCalled = true;
        },
      },
    });
    const oomState = oomEngine.getStats().state;
    oomEngine.dispose();
    oomHost.remove();

    const mountHost = document.createElement('div');
    mountHost.style.width = '320px';
    mountHost.style.height = '240px';
    host.parentElement!.append(mountHost);
    const mountStates: string[] = [];
    const mountPrimary = new Error('mount install failed');
    let mountPrimaryWon = false;
    try {
      api.mount(mountHost, {
        scene: layout.packScene(graph),
        onStateChange(s) {
          mountStates.push(s);
          if (s === 'disposed') {
            throw new Error('disposed secondary');
          }
        },
        placement: {
          ...options,
          baseKey: 'mount-fail',
          onInstall() {
            throw mountPrimary;
          },
        },
      });
    } catch (error) {
      mountPrimaryWon = error === mountPrimary;
    }
    mountHost.remove();

    // Verify setGraph during bufferData also skips onInstall and returns null.
    let graphInstallCalled = false;
    const write3 = gl.bufferData.bind(gl);
    Object.defineProperty(gl, 'bufferData', {
      configurable: true,
      value(...args: Parameters<typeof write3>) {
        write3(...args);
        Object.defineProperty(gl, 'bufferData', { value: write3 });
        engine.setGraph(
          {
            input: {
              containers: [{ id: 'root', parentId: null }],
              nodes: [],
              landmarks: [],
              edges: [],
            },
            version: { source: 'test', view: 'v1', data: 'd1', access: 'a1', layout: 'l1' },
          },
          { lod: { maxInstances: 32_000 } },
        );
      },
    });
    const graphReturned = engine.setScene(scene, {
      placement: {
        ...options,
        baseKey: 'graph-superseded',
        onInstall() {
          graphInstallCalled = true;
        },
      },
    });
    engine.revokeGraph();
    engine.setScene(scene, { placement: options });
    step();

    return {
      packOrder,
      packReturnedLive: packReturned !== null && packReturned === packEditor,
      clearedInstallCalled,
      clearedReturnedNull: clearedReturned === null,
      graphInstallCalled,
      graphReturnedNull: graphReturned === null,
      finalOrder,
      finalOuterNull: finalOuterReturned === null,
      onChangeEvents,
      previewCleared,
      installPrimaryWon,
      deferredSubRan,
      changePrimaryWon,
      lostBeforeRestore,
      lostOrder,
      lostImmediate,
      lostAfterRestore,
      midLostBeforeRestore,
      midLostOrder,
      midLostImmediate,
      midLostAfterRestore,
      oomCalled,
      oomReturnedNull: oomReturned === null,
      oomState,
      mountStates,
      mountPrimaryWon,
    };
  });

  expect(result).toEqual({
    packOrder: ['onInstall:true', 'subscriber:true'],
    packReturnedLive: true,
    clearedInstallCalled: false,
    clearedReturnedNull: true,
    graphInstallCalled: false,
    graphReturnedNull: true,
    finalOrder: ['winner:true', 'sub:final-winner'],
    finalOuterNull: true,
    onChangeEvents: ['install:true:onchange-next', 'returned:true'],
    previewCleared: true,
    installPrimaryWon: true,
    deferredSubRan: true,
    changePrimaryWon: true,
    lostBeforeRestore: ['install:true'],
    lostOrder: ['install:true', 'sub:pre-event-lost'],
    lostImmediate: true,
    lostAfterRestore: true,
    midLostBeforeRestore: ['install:true'],
    midLostOrder: ['install:true', 'sub:mid-upload-lost'],
    midLostImmediate: true,
    midLostAfterRestore: true,
    oomCalled: false,
    oomReturnedNull: true,
    oomState: 'failed',
    mountStates: [],
    mountPrimaryWon: true,
  });
});

test('keeps nested onInstall replacements unpublished on loss or OOM, validates mountAsync after onInstall, and preserves primary dispose errors', async ({
  page,
}) => {
  await placementPage(page, { count: 4 });
  const result = await page.evaluate(async () => {
    const { engine, host, canvas, gl, layout, api, step, ticks } = window.runtimeLab;
    const { scene, options, graph } = window.placementLab;
    const { mountAsync } = await import('strategl/start');

    // 1. Nested setScene inside onInstall after loseContext() stays unpublished until restore.
    const ext = gl.getExtension('WEBGL_lose_context')!;
    const nestedLost: string[] = [];
    const stopNestedLost = engine.interaction.subscribe(() => {
      nestedLost.push('sub:' + (engine.placement?.save().baseKey ?? 'none'));
    });
    const lostEvent = new Promise((resolve) =>
      canvas.addEventListener('webglcontextlost', resolve, { once: true }),
    );
    let innerReturned: unknown = null;
    engine.setScene(scene, {
      placement: {
        ...options,
        baseKey: 'outer-lost',
        onInstall() {
          nestedLost.push('install:outer');
          ext.loseContext();
          innerReturned = engine.setScene(scene, {
            placement: {
              ...options,
              baseKey: 'inner-lost',
              onInstall() {
                nestedLost.push('install:inner');
              },
            },
          });
        },
      },
    });
    const nestedLostBeforeRestore = nestedLost.slice();
    await lostEvent;
    await ticks(2);
    const restoredEvent = new Promise((resolve) =>
      canvas.addEventListener('webglcontextrestored', resolve, { once: true }),
    );
    ext.restoreContext();
    await restoredEvent;
    await ticks(2);
    step();
    stopNestedLost();
    const nestedLostAfterRestore = nestedLost.slice();
    const nestedLostKeptInner = innerReturned !== null && engine.placement === innerReturned;

    // 2. Nested setScene inside onInstall hitting OUT_OF_MEMORY immediately revokes inner editor/targets.
    const oomHost = document.createElement('div');
    oomHost.style.width = '320px';
    oomHost.style.height = '240px';
    host.parentElement!.append(oomHost);
    const oomScene = layout.packScene(graph);
    const oomGraphB = layout.layoutGraph({
      containers: [{ id: 'root', parentId: null }],
      nodes: [{ id: 'onlyB', containerId: 'root', attributes: { metric: 0.25 } }],
      landmarks: [],
      edges: [],
    });
    const oomSceneB = layout.packScene(oomGraphB);
    let resolveOomReady: (() => void) | undefined;
    const oomReady = new Promise<void>((resolve) => {
      resolveOomReady = resolve;
    });
    const oomEvents: string[] = [];
    const oomEngine = api.mount(oomHost, {
      scene: oomScene,
      onStateChange(state) {
        if (state === 'ready') {
          resolveOomReady?.();
        }
        if (state === 'failed') {
          oomEvents.push('state:failed');
        }
      },
    });
    if (oomEngine.getStats().state !== 'ready') {
      await oomReady;
    }
    const oomGl = oomHost.querySelector('canvas')!.getContext('webgl2')!;
    const realGetError = oomGl.getError.bind(oomGl);
    let armOom = false;
    oomEngine.interaction.subscribe(() => {
      const key = oomEngine.placement ? oomEngine.placement.save().baseKey : 'none';
      const target = oomEngine.interaction.getTarget('onlyB') ? 'onlyB' : 'none';
      oomEvents.push(`sub:${oomEngine.getStats().state}:${key}:${target}`);
    });
    let nestedOomReturned: unknown = 'unset';
    let nestedOomInstall = false;
    let oomImmediatePlacementNull = false;
    let oomImmediateTargetNull = false;
    let oomImmediateSelectThrew = false;
    let oomImmediatePatchThrew = false;
    oomEngine.setScene(oomScene, {
      placement: {
        baseKey: 'outer-oom',
        canMove: () => true,
        onInstall() {
          oomEvents.push('install:outer');
          armOom = true;
          Object.defineProperty(oomGl, 'getError', {
            configurable: true,
            value() {
              if (armOom) {
                armOom = false;
                return oomGl.OUT_OF_MEMORY;
              }
              return realGetError();
            },
          });
          nestedOomReturned = oomEngine.setScene(oomSceneB, {
            placement: {
              baseKey: 'inner-oom',
              canMove: () => true,
              onInstall() {
                nestedOomInstall = true;
              },
            },
          });
          oomImmediatePlacementNull = oomEngine.placement === null;
          oomImmediateTargetNull = oomEngine.interaction.getTarget('onlyB') === null;
          try {
            oomEngine.interaction.select('onlyB');
          } catch {
            oomImmediateSelectThrew = true;
          }
          try {
            oomEngine.patchAttribute('onlyB', 'metric', 0.75);
          } catch {
            oomImmediatePatchThrew = true;
          }
        },
      },
    });
    const oomMetricUnchanged = oomSceneB.nodes[0]!.attributes.metric === 0.25;
    oomEngine.dispose();
    oomHost.remove();

    // 3. mountAsync re-validates abort and host adoption after onInstall.
    const asyncHost = document.createElement('div');
    asyncHost.style.width = '320px';
    asyncHost.style.height = '240px';
    host.parentElement!.append(asyncHost);
    const asyncScene = layout.packScene(graph);
    const abort = new AbortController();
    let abortedEditor: PlacementEditor | null = null;
    let abortReason = 'none';
    try {
      await mountAsync(
        asyncHost,
        {
          scene: asyncScene,
          placement: {
            baseKey: 'async-abort',
            canMove: () => true,
            onInstall(editor) {
              abortedEditor = editor;
              abort.abort('cancelled-in-install');
            },
          },
        },
        abort.signal,
      );
    } catch (error) {
      abortReason = String(error);
    }
    const abortedClean =
      asyncHost.childElementCount === 0 &&
      abortedEditor !== null &&
      !(abortedEditor as PlacementEditor).move('n0', {
        explicitContainerId: 'root',
        localU: 1,
        localV: 3,
      }).ok;

    let adoptFailed = false;
    try {
      await mountAsync(asyncHost, {
        scene: layout.packScene(graph),
        placement: {
          baseKey: 'async-adopt',
          canMove: () => true,
          onInstall() {
            document.implementation.createHTMLDocument().adoptNode(asyncHost);
          },
        },
      });
    } catch (error) {
      adoptFailed = error instanceof RangeError;
    }
    document.adoptNode(asyncHost);
    host.parentElement!.append(asyncHost);
    const remount = await mountAsync(asyncHost, { scene: layout.packScene(graph) });
    remount.dispose();
    asyncHost.remove();

    // 4. dispose() preserves primary error from onStateChange('disposed') over onPreview(null).
    const disposeHost = document.createElement('div');
    disposeHost.style.cssText = 'position:fixed;left:0;top:0;width:320px;height:240px;z-index:10';
    document.body.append(disposeHost);
    const disposePrimary = new Error('disposed-primary');
    let previewNullRan = false;
    let disposeCaughtPrimary = false;
    let resolveDisposeReady: (() => void) | undefined;
    const disposeReady = new Promise<void>((resolve) => {
      resolveDisposeReady = resolve;
    });
    const disposeEngine = api.mount(disposeHost, {
      scene: layout.packScene(graph),
      onStateChange(state) {
        if (state === 'ready') {
          resolveDisposeReady?.();
        }
        if (state === 'disposed') {
          throw disposePrimary;
        }
      },
      placement: {
        baseKey: 'dispose-order',
        canMove: () => true,
        onPreview(p) {
          if (p === null) {
            previewNullRan = true;
            throw new Error('preview-secondary');
          }
        },
      },
    });
    if (disposeEngine.getStats().state !== 'ready') {
      await disposeReady;
    }
    await ticks(2);
    step();
    step();
    const began = disposeEngine.placement!.begin('n0');
    try {
      disposeEngine.dispose();
    } catch (error) {
      disposeCaughtPrimary = error === disposePrimary;
    }
    disposeHost.remove();

    // 5. dispose() preserves primary error from flushStateNotification() over close().
    const flushDisposeHost = document.createElement('div');
    flushDisposeHost.style.width = '320px';
    flushDisposeHost.style.height = '240px';
    host.parentElement!.append(flushDisposeHost);
    const failedPrimary = new Error('failed-primary');
    let flushDisposeCaughtPrimary = false;
    let resolveFlushReady: (() => void) | undefined;
    const flushReady = new Promise<void>((resolve) => {
      resolveFlushReady = resolve;
    });
    const flushScene = layout.packScene(graph);
    const flushEngine = api.mount(flushDisposeHost, {
      scene: flushScene,
      onStateChange(state) {
        if (state === 'ready') {
          resolveFlushReady?.();
        }
        if (state === 'failed') {
          throw failedPrimary;
        }
        if (state === 'disposed') {
          throw new Error('disposed-secondary');
        }
      },
    });
    if (flushEngine.getStats().state !== 'ready') {
      await flushReady;
    }
    const flushGl = flushDisposeHost.querySelector('canvas')!.getContext('webgl2')!;
    const realFlushGetError = flushGl.getError.bind(flushGl);
    let armFlushOom = false;
    try {
      flushEngine.setScene(flushScene, {
        placement: {
          baseKey: 'outer-flush-dispose',
          canMove: () => true,
          onInstall() {
            armFlushOom = true;
            Object.defineProperty(flushGl, 'getError', {
              configurable: true,
              value() {
                if (armFlushOom) {
                  armFlushOom = false;
                  return flushGl.OUT_OF_MEMORY;
                }
                return realFlushGetError();
              },
            });
            flushEngine.setScene(layout.packScene(graph), {
              placement: { baseKey: 'inner-flush-dispose', canMove: () => true },
            });
            flushEngine.dispose();
          },
        },
      });
    } catch (error) {
      flushDisposeCaughtPrimary = error === failedPrimary;
    }
    const flushDisposeCleaned = flushDisposeHost.childElementCount === 0;
    flushDisposeHost.remove();

    // 6. Pending RAF cancelAnimationFrame during OOM sees revoked explicit scene, and throws still deliver 'failed' and unborrow snapshot.
    const rafCases: Record<string, unknown> = {};
    for (const shouldThrow of [false, true]) {
      const rafHost = document.createElement('div');
      rafHost.style.width = '320px';
      rafHost.style.height = '240px';
      host.parentElement!.append(rafHost);
      const rafSceneA = layout.packScene(graph);
      const rafSceneB = layout.packScene(oomGraphB);
      let resolveRafReady: (() => void) | undefined;
      const rafReady = new Promise<void>((resolve) => {
        resolveRafReady = resolve;
      });
      let sawFailedState = false;
      const rafEngine = api.mount(rafHost, {
        scene: rafSceneA,
        onStateChange(state) {
          if (state === 'ready') {
            resolveRafReady?.();
          }
          if (state === 'failed') {
            sawFailedState = true;
          }
        },
      });
      if (rafEngine.getStats().state !== 'ready') {
        await rafReady;
      }
      await ticks(2);
      rafEngine.panBy(1, 0);
      const rafGl = rafHost.querySelector('canvas')!.getContext('webgl2')!;
      const realRafErr = rafGl.getError.bind(rafGl);
      const origCancel = window.cancelAnimationFrame.bind(window);
      let inspected = false;
      let cancelSawPlacementNull = false;
      let cancelSawTargetNull = false;
      let cancelPatchThrew = false;
      let threwFromCancel = false;
      const cancelBoom = new Error('cancel-raf-oom');
      window.cancelAnimationFrame = (id: number) => {
        origCancel(id);
        if (!inspected) {
          inspected = true;
          window.cancelAnimationFrame = origCancel;
          cancelSawPlacementNull = rafEngine.placement === null;
          cancelSawTargetNull = rafEngine.interaction.getTarget('onlyB') === null;
          try {
            rafEngine.patchAttribute('onlyB', 'metric', 0.75);
          } catch {
            cancelPatchThrew = true;
          }
          if (shouldThrow) {
            throw cancelBoom;
          }
        }
      };
      let armRafOom = true;
      Object.defineProperty(rafGl, 'getError', {
        configurable: true,
        value() {
          if (armRafOom) {
            armRafOom = false;
            return rafGl.OUT_OF_MEMORY;
          }
          return realRafErr();
        },
      });
      let returnedNull = false;
      try {
        returnedNull =
          rafEngine.setScene(rafSceneB, {
            placement: { baseKey: 'raf-oom-B', canMove: () => true },
          }) === null;
      } catch (error) {
        threwFromCancel = error === cancelBoom;
      } finally {
        window.cancelAnimationFrame = origCancel;
      }
      const remountHost = document.createElement('div');
      remountHost.style.width = '320px';
      remountHost.style.height = '240px';
      host.parentElement!.append(remountHost);
      const remounted = api.mount(remountHost, { scene: rafSceneB });
      const remountOk = remounted.interaction.getTarget('onlyB') !== null;
      remounted.dispose();
      remountHost.remove();
      rafEngine.dispose();
      rafHost.remove();
      rafCases[shouldThrow ? 'throw' : 'inspect'] = {
        inspected,
        cancelSawPlacementNull,
        cancelSawTargetNull,
        cancelPatchThrew,
        metricUnchanged: rafSceneB.nodes[0]!.attributes.metric === 0.25,
        sawFailedState,
        returnedOrThrew: shouldThrow ? threwFromCancel : returnedNull,
        remountOk,
      };
    }

    // 7. Throwing cancelAnimationFrame inside dispose() still detaches surface, ends preview, and frees host.
    const disposeRafHost = document.createElement('div');
    disposeRafHost.style.width = '320px';
    disposeRafHost.style.height = '240px';
    host.parentElement!.append(disposeRafHost);
    let resolveDrReady: (() => void) | undefined;
    const drReady = new Promise<void>((resolve) => {
      resolveDrReady = resolve;
    });
    let drPreviewNull = false;
    const drEngine = api.mount(disposeRafHost, {
      scene: layout.packScene(graph),
      onStateChange(state) {
        if (state === 'ready') {
          resolveDrReady?.();
        }
      },
      placement: {
        baseKey: 'dispose-raf',
        canMove: () => true,
        onPreview(p) {
          if (p === null) {
            drPreviewNull = true;
          }
        },
      },
    });
    if (drEngine.getStats().state !== 'ready') {
      await drReady;
    }
    await ticks(2);
    step();
    step();
    const drBegan = drEngine.placement!.begin('n0').ok;
    const origCancelDr = window.cancelAnimationFrame.bind(window);
    const drBoom = new Error('dispose-cancel-raf');
    let drArmed = true;
    let drCaught = false;
    window.cancelAnimationFrame = (id: number) => {
      origCancelDr(id);
      if (drArmed) {
        drArmed = false;
        window.cancelAnimationFrame = origCancelDr;
        throw drBoom;
      }
    };
    try {
      drEngine.dispose();
    } catch (error) {
      drCaught = error === drBoom;
    } finally {
      window.cancelAnimationFrame = origCancelDr;
    }
    const drState = drEngine.getStats().state;
    const drEmpty = disposeRafHost.childElementCount === 0;
    const drRemount = api.mount(disposeRafHost, { scene: layout.packScene(graph) });
    const drRemountOk = drRemount.getStats().state !== 'disposed';
    drRemount.dispose();
    disposeRafHost.remove();

    return {
      nestedLostBeforeRestore,
      nestedLostAfterRestore,
      nestedLostKeptInner,
      nestedOomReturnedNull: nestedOomReturned === null,
      nestedOomInstall,
      oomImmediatePlacementNull,
      oomImmediateTargetNull,
      oomImmediateSelectThrew,
      oomImmediatePatchThrew,
      oomMetricUnchanged,
      oomSawInner: oomEvents.some(
        (entry) => entry.includes('inner-oom') || entry.includes('onlyB'),
      ),
      abortReason,
      abortedClean,
      adoptFailed,
      beganOk: began.ok,
      previewNullRan,
      disposeCaughtPrimary,
      flushDisposeCaughtPrimary,
      flushDisposeCleaned,
      rafCases,
      disposeRaf: { drBegan, drCaught, drPreviewNull, drState, drEmpty, drRemountOk },
    };
  });

  expect(result).toEqual({
    nestedLostBeforeRestore: ['install:outer', 'install:inner'],
    nestedLostAfterRestore: ['install:outer', 'install:inner', 'sub:inner-lost'],
    nestedLostKeptInner: true,
    nestedOomReturnedNull: true,
    nestedOomInstall: false,
    oomImmediatePlacementNull: true,
    oomImmediateTargetNull: true,
    oomImmediateSelectThrew: true,
    oomImmediatePatchThrew: true,
    oomMetricUnchanged: true,
    oomSawInner: false,
    abortReason: 'cancelled-in-install',
    abortedClean: true,
    adoptFailed: true,
    beganOk: true,
    previewNullRan: true,
    disposeCaughtPrimary: true,
    flushDisposeCaughtPrimary: true,
    flushDisposeCleaned: true,
    rafCases: {
      inspect: {
        inspected: true,
        cancelSawPlacementNull: true,
        cancelSawTargetNull: true,
        cancelPatchThrew: true,
        metricUnchanged: true,
        sawFailedState: true,
        returnedOrThrew: true,
        remountOk: true,
      },
      throw: {
        inspected: true,
        cancelSawPlacementNull: true,
        cancelSawTargetNull: true,
        cancelPatchThrew: true,
        metricUnchanged: true,
        sawFailedState: true,
        returnedOrThrew: true,
        remountOk: true,
      },
    },
    disposeRaf: {
      drBegan: true,
      drCaught: true,
      drPreviewNull: true,
      drState: 'disposed',
      drEmpty: true,
      drRemountOk: true,
    },
  });
});

test('returns null when the outgoing map installs another grid during revocation', async ({
  page,
}) => {
  await pyramidPage(page);
  await ready(page);
  const result = await page.evaluate(() => {
    const { engine, layout } = window.runtimeLab;
    const grid = layout.packScene(
      layout.layoutGraph({
        containers: [{ id: 'root', parentId: null }],
        nodes: [{ id: 'a', containerId: 'root' }],
        landmarks: [],
        edges: [],
      }),
    );
    const placement = { baseKey: 'outer', canMove: () => true };
    window.pyramidLab.calls[0]!.signal.addEventListener('abort', () => {
      engine.setScene(grid, { placement: { ...placement, baseKey: 'inner' } });
    });
    const installed = engine.setScene(grid, { placement });
    return { installed, current: engine.placement?.save().baseKey };
  });
  expect(result).toEqual({ installed: null, current: 'inner' });
});

test('rejects placement on progressive and precomputed sources before changing installation', async ({
  page,
}) => {
  await pyramidPage(page);
  await ready(page);
  const result = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const { scene } = window.pyramidLab;
    const prior = engine.pyramid;
    const input = {
      containers: [{ id: 'root', parentId: null }],
      nodes: [],
      landmarks: [],
      edges: [],
    };
    const graph = { input, version: scene.source.root.version };
    const options = {
      lod: { maxInstances: 32_000 },
      placement: { baseKey: 'grid', canMove: () => true },
    };
    const failures = [];
    for (const replace of [
      // @ts-expect-error A JavaScript caller can still try partial inputs.
      () => engine.setGraph(graph, options),
      // @ts-expect-error A published map has no mutable resident grid.
      () => engine.setScene(scene, options),
    ]) {
      try {
        replace();
      } catch (error) {
        failures.push(error instanceof RangeError && engine.pyramid === prior);
      }
    }
    return { failures, editor: engine.placement };
  });
  expect(result).toEqual({ failures: [true, true], editor: null });
});

test('uses the post-policy route and attributes and publishes once if the host callback throws', async ({
  page,
}) => {
  await placementPage(page);
  const proof = await page.evaluate((target) => {
    const { engine, step, trace, pixel } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    let calls = 0;
    let nested: PlacementResult | undefined;
    let saved: PlacementState | undefined;
    engine.setScene(scene, {
      routing: true,
      placement: {
        ...options,
        canMove() {
          nested = engine.placement!.move('n1', target);
          engine.setEdgeHighlight('in');
          engine.patchAttribute('n1', 'lit', true);
          engine.setLabels([{ kind: 'node', id: 'n0', text: 'A', priority: 1 }]);
          return true;
        },
        onChange() {
          calls++;
          saved = engine.placement!.save();
          throw new Error('Storage unavailable');
        },
      },
    });
    engine.setEdgeHighlight('out');
    step();
    const neighbor = engine.project(3.5, 1.5, 0, { x: 0, y: 0 });
    const before = pixel(neighbor.x, neighbor.y);
    try {
      engine.placement!.move('n0', target);
    } catch (error) {
      if (!(error instanceof Error && error.message === 'Storage unavailable')) {
        throw error;
      }
    }
    const first = step();
    const next = step();
    return {
      calls,
      nested,
      saved,
      current: engine.placement!.save(),
      first,
      next,
      labels: trace.labelDraws.length,
      lit: scene.nodes[1]!.attributes.lit,
      before,
      after: pixel(neighbor.x, neighbor.y),
    };
  }, destination);
  expect(proof.nested).toEqual(unavailable);
  expect(proof.saved).toEqual(proof.current);
  expect(proof.saved).toMatchObject({
    revision: 1,
    patch: { nodePins: [{ nodeId: 'n0', ...destination }] },
  });
  expect(proof.calls).toBe(1);
  expect(proof.lit).toBe(true);
  expect(proof.after).not.toEqual(proof.before);
  expect(proof.labels).toBeGreaterThan(0);
  expect(proof.first).toMatchObject({ edgeHighlight: { edgeId: 'in', status: 'shown' } });
  expect(proof.next).toMatchObject({ frameId: proof.first.frameId, idle: true });
});

test('does not resume stale commands or preview callbacks after reentrant replacement', async ({
  page,
}) => {
  await placementPage(page);
  const first = await page.evaluate((target) => {
    const { engine, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    const replace = () => engine.setScene(scene, { placement: options });
    engine.setScene(scene, {
      placement: {
        ...options,
        canMove() {
          replace();
          return true;
        },
      },
    });
    step();
    const stale = engine.placement!.move('n0', target);
    step();
    engine.setScene(scene, {
      placement: {
        ...options,
        onPreview(preview) {
          if (preview?.reason === null) {
            window.placementLab.previews.push(preview);
            replace();
          }
        },
      },
    });
    step();
    return stale;
  }, destination);
  expect(first).toEqual(stale);
  await drag(page, await point(page, 1.5, 1.5), await point(page, 1.5, 19.5));
  await page.mouse.up();
  await step(page);
  const result = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const { previews, changes, selections } = window.placementLab;
    return { preview: previews, changes, selections, revision: engine.placement!.revision };
  });
  expect(result).toMatchObject({
    preview: [{ nodeId: 'n0', target: destination, reason: null }],
    changes: [],
    selections: [],
    revision: 0,
  });
});

test('saves the accepted drop before the final preview callback replaces its scene', async ({
  page,
}) => {
  await placementPage(page);
  await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const { scene, options, changes } = window.placementLab;
    const editor = engine.setScene(scene, {
      placement: {
        ...options,
        onChange(change, active) {
          if (
            active === editor &&
            active === engine.placement &&
            active.save().revision === change.transaction.revision
          ) {
            changes.push(change);
          }
        },
        onPreview(preview) {
          if (preview === null) {
            engine.setScene(scene, { placement: { ...options, baseKey: 'replacement' } });
          }
        },
      },
    });
    step();
  });
  await drag(page, await point(page, 1.5, 1.5), await point(page, 1.5, 19.5));
  await page.mouse.up();
  await step(page);
  const result = await page.evaluate(() => ({
    changes: window.placementLab.changes,
    current: window.runtimeLab.engine.placement!.save(),
  }));
  expect(result).toMatchObject({
    changes: [{ transaction: { baseKey: 'fixture-100', revision: 1 } }],
    current: { baseKey: 'replacement', revision: 0 },
  });
});

test('saves a committed command even if the subsequent upload fails', async ({ page }) => {
  await placementPage(page);
  const result = await page.evaluate((target) => {
    const { engine, gl, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    const saved: PlacementState[] = [];
    engine.setScene(scene, {
      lod: { maxInstances: 48_000 },
      placement: { ...options, onChange: () => saved.push(engine.placement!.save()) },
    });
    step();
    const getError = gl.getError.bind(gl);
    gl.getError = () => {
      gl.getError = getError;
      return gl.OUT_OF_MEMORY;
    };
    const move = engine.placement!.move('n0', target);
    return { move, saved, state: engine.getStats().state };
  }, destination);
  expect(result).toMatchObject({
    move: { ok: true },
    saved: [{ revision: 1, patch: { nodePins: [{ nodeId: 'n0', ...destination }] } }],
    state: 'failed',
  });
});

for (const effect of ['release capture', 'request frame'] as const) {
  test(`saves the command before a host observer can replace the editor during ${effect}`, async ({
    page,
  }) => {
    await placementPage(page);
    await page.evaluate(() => {
      const { engine, step } = window.runtimeLab;
      const { scene, options, changes } = window.placementLab;
      engine.setScene(scene, {
        placement: {
          ...options,
          onChange(change) {
            if (editor.save().revision === change.transaction.revision && !engine.getStats().idle) {
              changes.push(change);
            }
          },
        },
      });
      const editor = engine.placement!;
      step();
    });
    if (effect === 'release capture') {
      const locked = await point(page, 5.5, 1.5);
      await drag(page, locked, { x: locked.x + 1, y: locked.y });
    }
    const result = await page.evaluate(
      ({ effect, target }) => {
        const { engine, canvas, step } = window.runtimeLab;
        const { scene, options, changes } = window.placementLab;
        const editor = engine.placement!;
        step();
        const first = effect === 'request frame' ? editor.move('n0', target) : null;
        step();
        const replace = () =>
          engine.setScene(scene, { placement: { ...options, baseKey: 'replacement' } });
        if (effect === 'release capture') {
          const surface = canvas.parentElement!;
          const release = surface.releasePointerCapture.bind(surface);
          surface.releasePointerCapture = (id) => {
            surface.releasePointerCapture = release;
            release(id);
            replace();
          };
        } else {
          const request = window.requestAnimationFrame.bind(window);
          window.requestAnimationFrame = (callback) => {
            window.requestAnimationFrame = request;
            const id = request(callback);
            replace();
            return id;
          };
        }
        const command = first?.ok ? editor.undo(first.transaction) : editor.move('n0', target);
        step();
        return {
          command,
          saved: changes.map((change) => change.kind),
          current: engine.placement!.save(),
        };
      },
      { effect, target: destination },
    );
    if (effect === 'release capture') {
      await page.mouse.up();
    }
    expect(result).toMatchObject({
      command: { ok: true },
      saved: effect === 'release capture' ? ['move'] : ['move', 'undo'],
      current: { baseKey: 'replacement', revision: 0 },
    });
  });
}

for (const operation of ['replace', 'clear', 'pack', 'dispose'] as const) {
  test(`hands off the scene before releasing a held pointer on ${operation}`, async ({ page }) => {
    await placementPage(page);
    const locked = operation === 'clear';
    const start = await point(page, locked ? 5.5 : 1.5, 1.5);
    await drag(page, start, locked ? { x: start.x + 1, y: start.y } : await point(page, 1.5, 19.5));
    await step(page);
    const result = await page.evaluate(
      ({ operation, target }) => {
        const { engine, canvas, layout, api, step, host } = window.runtimeLab;
        const { scene, options, graph, previews } = window.placementLab;
        const original = engine.placement!;
        const surface = canvas.parentElement!;
        const release = surface.releasePointerCapture.bind(surface);
        const atRelease: (string | null)[] = [];
        surface.releasePointerCapture = (id) => {
          surface.releasePointerCapture = release;
          release(id);
          atRelease.push(engine.placement?.save().baseKey ?? null);
          if (operation === 'dispose') {
            engine.dispose();
          } else {
            engine.setScene(scene, { placement: { ...options, baseKey: 'nested' } });
          }
        };
        if (operation === 'pack') {
          engine.setWorldPack(api.Prisms);
        } else if (operation === 'clear') {
          engine.setScene(null);
        } else {
          const incoming = layout.packScene(graph);
          engine.setScene(incoming, { placement: { ...options, baseKey: 'outer' } });
          // The interrupted installation must release the borrowed snapshot.
          const other = document.createElement('div');
          host.after(other);
          api.mount(other, { scene: incoming }).dispose();
          other.remove();
        }
        const state = step().state;
        const current = engine.placement?.save().baseKey ?? null;
        const moved = engine.placement?.move('n0', target).ok ?? false;
        step();
        return {
          atRelease,
          current,
          state,
          moved,
          retired: original.get('n0'),
          notices: previews.map((p) => p?.reason ?? (p ? 'valid' : null)),
        };
      },
      { operation, target: destination },
    );
    await page.mouse.up();
    expect(result).toEqual({
      atRelease: [locked ? null : operation === 'pack' ? 'fixture-100' : 'outer'],
      current: operation === 'dispose' ? null : 'nested',
      state: operation === 'dispose' ? 'disposed' : 'ready',
      moved: operation !== 'dispose',
      retired: null,
      notices: locked ? [] : ['valid', 'cancelled', null],
    });
  });
}

for (const initiator of ['GL call', 'subscriber'] as const) {
  for (const failed of [false, true]) {
    test(`notifies once when a ${initiator} replaces a preview and the upload ${failed ? 'fails' : 'succeeds'}`, async ({
      page,
    }) => {
      await placementPage(page);
      const result = await page.evaluate(
        ({ failed, initiator }) => {
          const { engine, gl, host, step, trace, resetTrace } = window.runtimeLab;
          const { scene, options, selections } = window.placementLab;
          const interaction = engine.interaction;
          interaction.select('n2');
          step();
          selections.length = 0;
          if (!engine.placement!.begin('n0').ok) {
            throw new Error('Expected an active preview');
          }
          const read = () => ({
            key: engine.placement?.save().baseKey ?? null,
            selection: interaction.selection,
            target: interaction.getTarget('n1')?.id ?? null,
            uploaded: trace.writes.length > 0,
          });
          const accessible = () => ({
            name:
              host.querySelector('[role="treeitem"][aria-label]')?.getAttribute('aria-label') ??
              null,
            live: Array.from(
              host.querySelectorAll('[role="status"]'),
              (item) => item.textContent,
            ).join(''),
          });
          let during: ReturnType<typeof accessible> | undefined;
          const replace = () => {
            engine.setScene(scene, { placement: { ...options, baseKey: 'replacement' } });
            interaction.select('n1');
            interaction.setFocus('n1');
            during = accessible();
          };
          if (initiator === 'subscriber') {
            const unsubscribe = interaction.subscribe(() => {
              unsubscribe();
              replace();
            });
          }
          const updates: ReturnType<typeof read>[] = [];
          interaction.subscribe(() => updates.push(read()));
          const check = gl.getError.bind(gl);
          gl.getError = () => {
            gl.getError = check;
            const error = check();
            resetTrace();
            if (failed) {
              Object.defineProperty(gl, 'bufferData', {
                value() {
                  throw new Error('Injected replacement failure');
                },
              });
            }
            // Preview still owns the bindings, even when notification delivery has begun.
            if (initiator === 'subscriber') {
              interaction.select('n0');
            } else {
              replace();
            }
            return error;
          };
          step();
          return {
            updates,
            selections,
            state: engine.getStats().state,
            current: read(),
            during,
            after: accessible(),
          };
        },
        { failed, initiator },
      );
      const selection = failed ? [] : ['n1'];
      expect(result.state).toBe(failed ? 'failed' : 'ready');
      expect(result.current).toEqual({
        key: failed ? null : 'replacement',
        selection,
        target: failed ? null : 'n1',
        uploaded: !failed,
      });
      expect(result.updates).toEqual([result.current]);
      expect(result.during).toEqual({ name: 'Node n1, in root', live: '' });
      expect(result.after).toEqual({
        name: failed ? null : 'Node n1, in root',
        live: failed ? '' : 'Selected Node n1, in root. 1 item selected.',
      });
      expect(result.selections).toMatchObject([
        {
          previous: [initiator === 'subscriber' ? 'n0' : 'n2'],
          next: selection,
          source: failed ? 'scene' : 'programmatic',
        },
      ]);
    });
  }
}

for (const observer of ['upload', 'frame request'] as const) {
  test(`publishes restored targets with their editor before a nested scene change on ${observer}`, async ({
    page,
  }) => {
    await placementPage(page);
    const result = await page.evaluate(
      ({ observer, target }) => {
        const { engine, gl, step } = window.runtimeLab;
        const { scene, options } = window.placementLab;
        const editor = engine.placement!;
        const change = editor.move('n0', target);
        const initial = editor.save();
        step();
        if (!change.ok || !editor.undo(change.transaction).ok) {
          throw new Error('Expected an undoable move');
        }
        step();
        const position = () => [
          engine.placement!.get('n0')!.slot.localV,
          engine.interaction.getTarget('n0')!.bounds.minV,
        ];
        let during: number[] | undefined;
        let published = engine.placement;
        function replace() {
          published = engine.placement;
          during = position();
          engine.setScene(scene, { placement: { ...options, baseKey: 'nested' } });
        }
        if (observer === 'upload') {
          const check = gl.getError.bind(gl);
          gl.getError = () => {
            gl.getError = check;
            const error = check();
            replace();
            return error;
          };
        } else {
          const request = window.requestAnimationFrame.bind(window);
          window.requestAnimationFrame = (callback) => {
            window.requestAnimationFrame = request;
            const id = request(callback);
            replace();
            return id;
          };
        }
        const { trace } = window.runtimeLab;
        const before = trace.requests;
        const installed = engine.setScene(scene, { placement: { ...options, initial } });
        const requests = trace.requests - before;
        step();
        const current = engine.placement!;
        const moved = current.move('n1', target).ok;
        step();
        return {
          during,
          superseded: installed === null,
          publishedRevision: published!.revision,
          publishedStale: published!.begin('n0'),
          requests,
          after: position(),
          key: current.save().baseKey,
          moved,
          next: engine.interaction.getTarget('n1')!.bounds.minV,
        };
      },
      { observer, target: destination },
    );
    expect(result).toEqual({
      during: [19, 19],
      superseded: observer === 'upload',
      publishedRevision: 1,
      publishedStale: { ok: false, reason: 'stale' },
      requests: 1,
      after: [1, 1],
      key: 'nested',
      moved: true,
      next: 19,
    });
  });
}

test('cancels the frame when the engine closes inside the scheduling call', async ({ page }) => {
  await placementPage(page);
  const proof = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    const request = window.requestAnimationFrame.bind(window);
    const cancel = window.cancelAnimationFrame.bind(window);
    let id: number | undefined;
    const cancelled: number[] = [];
    window.cancelAnimationFrame = (pending) => {
      cancelled.push(pending);
      cancel(pending);
    };
    window.requestAnimationFrame = (callback) => {
      window.requestAnimationFrame = request;
      id = request(callback);
      engine.dispose();
      return id;
    };
    engine.setScene(scene, { placement: options });
    window.cancelAnimationFrame = cancel;
    return {
      cancelled: cancelled.length === 1 && cancelled[0] === id,
      state: step().state,
      editor: engine.placement,
    };
  });
  expect(proof).toEqual({ cancelled: true, state: 'disposed', editor: null });
});

test('does not resume a press withdrawn during initial capture', async ({ page }) => {
  await placementPage(page);
  const from = await point(page, 1.5, 1.5);
  await page.mouse.move(from.x, from.y);
  await step(page);
  await page.evaluate(() => {
    const { engine, canvas } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    const surface = canvas.parentElement!;
    const set = surface.setPointerCapture.bind(surface);
    surface.setPointerCapture = (id) => {
      surface.setPointerCapture = set;
      set(id);
      engine.setScene(scene, { placement: options });
    };
  });
  await page.mouse.down();
  const result = await page.evaluate(() => {
    const { engine, canvas, step } = window.runtimeLab;
    step();
    return {
      focused: document.activeElement === canvas.parentElement,
      begin: engine.placement!.begin('n0'),
    };
  });
  await page.mouse.up();
  expect(result).toEqual({ focused: false, begin: { ok: true } });
});

test('keeps pages restored from the cancellation of an outgoing frame', async ({ page }) => {
  await placementPage(page);
  const result = await page.evaluate((target) => {
    const { engine, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    const moved = engine.placement!.move('n0', target);
    const initial = engine.placement!.save();
    const before = engine.getStats().frameId;
    const cancel = window.cancelAnimationFrame.bind(window);
    window.cancelAnimationFrame = (id) => {
      window.cancelAnimationFrame = cancel;
      cancel(id);
      engine.setScene(scene, { placement: { ...options, initial } });
    };
    engine.setScene(null);
    const frame = step();
    return {
      moved: moved.ok,
      frames: frame.frameId - before,
      idle: frame.idle,
      place: engine.placement!.get('n0'),
      row: engine.interaction.getTarget('n0')!.bounds.minV,
    };
  }, destination);
  expect(result).toEqual({ moved: true, frames: 1, idle: true, place: pinned, row: 19 });
});

test('preserves a newer camera request from the cancellation callback during pan', async ({
  page,
}) => {
  await placementPage(page);
  const result = await page.evaluate(async () => {
    const { engine, host, step, ticks } = window.runtimeLab;
    const { scene, options, changes } = window.placementLab;
    // At 420px high there is no room for this target. The request must survive
    // the outer pan until a taller surface is confirmed.
    const fit = () => engine.flyToEntity('n1', { paddingCss: 210, durationMs: 0 });
    const center = () => engine.project(3.5, 1.5, 0, { x: 0, y: 0 });
    let requests = 0;
    engine.setScene(scene, {
      placement: {
        ...options,
        onPreview(value) {
          if (value?.reason === 'cancelled' && fit()) {
            requests++;
          }
        },
      },
    });
    step();
    const started = engine.placement!.begin('n0');
    engine.panBy(7, 0);
    const pending = center();
    host.style.height = '520px';
    await ticks(2);
    step();
    const actual = center();
    fit();
    return { started, requests, changes, pending, actual, reference: center() };
  });
  expect(result).toMatchObject({
    started: { ok: true },
    requests: 1,
    changes: [],
    reference: { x: 320, y: 260 },
  });
  expect(result.pending).not.toEqual(result.reference);
  expect(result.actual).toEqual(result.reference);
});

test('cancels a pending release when another tab takes focus', async ({ page, context }) => {
  await placementPage(page);
  const session = await context.newCDPSession(page);
  const other = await context.newPage();
  const focused = () => page.evaluate(() => document.hasFocus());
  try {
    await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
    await page.bringToFront();
    await expect.poll(focused).toBe(true);
    await drag(page, await point(page, 1.5, 1.5), await point(page, 1.5, 19.5));
    await page.mouse.up();
    expect(await page.evaluate(() => window.placementLab.previews.at(-1))).toMatchObject({
      target: destination,
      reason: null,
    });
    await other.bringToFront();
    await expect.poll(focused).toBe(false);
    await page.bringToFront();
    await expect.poll(focused).toBe(true);
    await step(page);
    const result = await page.evaluate(() => {
      const { changes, previews } = window.placementLab;
      return {
        changes,
        tail: previews.slice(-2),
        revision: window.runtimeLab.engine.placement!.revision,
      };
    });
    expect(result).toMatchObject({
      changes: [],
      tail: [{ reason: 'cancelled' }, null],
      revision: 0,
    });
  } finally {
    await other.close();
    await session.detach();
  }
});

test('cancels the pending drop on context loss and replays only the last accepted move', async ({
  page,
}) => {
  await placementPage(page, { adaptive: true });
  await page.evaluate((target) => {
    const { engine, step } = window.runtimeLab;
    engine.placement!.move('n0', target);
    step();
  }, destination);
  const destinationPoint = await point(page, 1.5, 19.5);
  await drag(page, destinationPoint, await point(page, 3.5, 19.5));
  await page.mouse.up();
  expect(await page.evaluate(() => window.placementLab.previews.at(-1))).toMatchObject({
    target: slot(3, 19),
    reason: null,
  });
  const loss = await page.evaluate(async () => {
    const { engine, gl, canvas, ticks } = window.runtimeLab;
    const { changes, previews } = window.placementLab;
    const frame = engine.getStats().frameId;
    const lost = new Promise((resolve) =>
      canvas.addEventListener('webglcontextlost', resolve, { once: true }),
    );
    const ext = gl.getExtension('WEBGL_lose_context')!;
    ext.loseContext();
    await lost;
    const undo = engine.placement!.undo(changes[0]!.transaction);
    await ticks(2);
    ext.restoreContext();
    return { frame, undo, changes: changes.length, preview: previews.at(-1) };
  });
  expect(loss).toMatchObject({ undo: unavailable, changes: 1, preview: null });
  await startFrames(page, loss.frame);
  await page.mouse.move(destinationPoint.x, destinationPoint.y);
  const shown = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const { changes } = window.placementLab;
    return {
      hover: engine.interaction.hoveredId,
      place: engine.placement!.get('n0'),
      count: changes.length,
      undo: engine.placement!.undo(changes[0]!.transaction),
    };
  });
  expect(shown).toMatchObject({ hover: 'n0', place: pinned, count: 1, undo: { ok: true } });
  expect(await step(page)).toMatchObject({ state: 'ready', idle: true });
});

test('suppresses clicks until the first frame with the accepted geometry', async ({ page }) => {
  await placementPage(page);
  const before = await point(page, 1.5, 1.5);
  const after = await point(page, 1.5, 19.5);
  await page.evaluate((to) => window.runtimeLab.engine.placement!.move('n0', to), destination);
  await page.mouse.click(before.x, before.y);
  await page.mouse.click(after.x, after.y);
  await step(page);
  expect(await page.evaluate(() => window.placementLab.selections.length)).toBe(0);
  await page.mouse.click(after.x, after.y);
  expect(await page.evaluate(() => window.runtimeLab.engine.interaction.selection)).toEqual(['n0']);
});

test('drops queued releases across a change of view, pack or installation', async ({ page }) => {
  await placementPage(page);
  for (const change of ['projection', 'pan', 'size', 'pack', 'scene']) {
    const start = await point(page, 1.5, 1.5);
    const end = await point(page, 1.5, 19.5);
    await drag(page, start, end);
    await page.mouse.up();
    expect(await page.evaluate(() => window.placementLab.previews.at(-1)?.target)).toEqual(
      destination,
    );
    const check = await page.evaluate(async (change) => {
      const { engine, host, step, api, ticks } = window.runtimeLab;
      const { scene, options, changes } = window.placementLab;
      switch (change) {
        case 'projection':
          engine.setViewMode('isometric');
          engine.setViewMode('plan');
          break;
        case 'pan':
          engine.panBy(1, 0);
          engine.panBy(-1, 0);
          break;
        case 'size':
          host.style.width = '620px';
          await ticks(2);
          host.style.width = '640px';
          await ticks(2);
          break;
        case 'pack':
          engine.setWorldPack(api.Prisms);
          break;
        case 'scene':
          engine.setScene(scene, { placement: options });
          break;
      }
      step();
      step();
      return {
        changes: changes.length,
        active: engine.placement!.cancel(),
        revision: engine.placement!.revision,
      };
    }, change);
    expect(check, change).toEqual({ changes: 0, active: false, revision: 0 });
  }
});

test('fits offline installs after onInstall throw, revokes failing offline describeTarget once, and flushes cancelled previews before deferred resize frames', async ({
  page,
}) => {
  // 1. Offline setScene with throwing onInstall still applies fitBounds for sceneB after restore.
  await placementPage(page);
  const offlineFit = await page.evaluate(async () => {
    const { engine, gl, layout, step, ticks } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    const ext = gl.getExtension('WEBGL_lose_context')!;
    const farLayout = layout.layoutGraph(
      {
        containers: [{ id: 'far', parentId: null }],
        nodes: [{ id: 'f0', containerId: 'far' }],
        landmarks: [],
        edges: [],
      },
      { origin: { u: 200, v: 200 }, minFreeSlots: 4 },
    );
    const farScene = layout.packScene(farLayout);
    engine.setScene(null);
    ext.loseContext();
    await ticks(3);
    let threwInstall = false;
    try {
      engine.setScene(farScene, {
        placement: {
          baseKey: 'far-offline',
          canMove: () => true,
          onInstall() {
            throw new Error('offline onInstall boom');
          },
        },
      });
    } catch (error) {
      threwInstall = error instanceof Error && error.message === 'offline onInstall boom';
    }
    ext.restoreContext();
    for (let i = 0; i < 60 && engine.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    step();
    const projected = engine.project(201.5, 201.5, 0, { x: 0, y: 0 });
    engine.setScene(scene, { placement: options });
    step();
    return { threwInstall, x: projected.x, y: projected.y };
  });
  expect(offlineFit.threwInstall).toBe(true);
  expect(offlineFit.x).toBeGreaterThan(50);
  expect(offlineFit.x).toBeLessThan(590);
  expect(offlineFit.y).toBeGreaterThan(50);
  expect(offlineFit.y).toBeLessThan(370);

  // 2. Offline reopen with throwing accessibility.describeTarget revokes immediately and calls describeTarget once.
  const offlineDescribe = await page.evaluate(async () => {
    const { api, host, layout, ticks } = window.runtimeLab;
    const { graph } = window.placementLab;
    const localScene = layout.packScene(graph, { geometryRevision: 18 });
    const box = document.createElement('div');
    box.style.width = '320px';
    box.style.height = '240px';
    host.parentElement!.append(box);
    let describeCalls = 0;
    const local = api.mount(box, {
      scene: localScene,
      viewMode: 'plan',
      accessibility: {
        describeTarget(target) {
          if (target.id === 'n0') {
            describeCalls++;
            throw new Error('offline describe boom');
          }
          return target.id;
        },
      },
    });
    const canvas = box.querySelector('canvas')!;
    const gl = canvas.getContext('webgl2')!;
    const ext = gl.getExtension('WEBGL_lose_context')!;
    for (let i = 0; i < 60 && local.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    local.setScene(null);
    ext.loseContext();
    await ticks(3);
    let threw = false;
    try {
      local.setScene(localScene, {
        placement: {
          baseKey: 'offline-describe',
          canMove: () => true,
          onInstall() {
            local.interaction.setFocus('n0');
          },
        },
      });
    } catch (error) {
      threw = error instanceof Error && error.message === 'offline describe boom';
    }
    const placementAfterThrow = local.placement;
    ext.restoreContext();
    for (let i = 0; i < 60 && local.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(4);
    const finalCalls = describeCalls;
    local.dispose();
    box.remove();
    return { threw, revoked: placementAfterThrow === null, finalCalls };
  });
  expect(offlineDescribe).toEqual({ threw: true, revoked: true, finalCalls: 1 });

  // 3. Deferred resize frame flushes cancelled preview BEFORE onFrame (and even when onFrame throws).
  const resizeOrder = await page.evaluate(async () => {
    const { api, host, layout, step, ticks } = window.runtimeLab;
    const small = layout.layoutGraph({
      containers: [{ id: 'root', parentId: null }],
      nodes: [
        { id: 'n0', containerId: 'root' },
        { id: 'n1', containerId: 'root' },
      ],
      landmarks: [],
      edges: [],
    });
    const localScene = layout.packScene(small, { geometryRevision: 19 });
    const box = document.createElement('div');
    Object.assign(box.style, {
      position: 'fixed',
      left: '0',
      top: '0',
      width: '400px',
      height: '300px',
      zIndex: '10',
    });
    host.parentElement!.append(box);
    const order: string[] = [];
    let throwOnFrame = false;
    const local = api.mount(box, {
      scene: localScene,
      viewMode: 'plan',
      placement: {
        baseKey: 'resize-order',
        canMove: () => true,
        onPreview(p) {
          if (p === null) {
            order.push('preview:null');
          } else if (p.reason === 'cancelled') {
            order.push('preview:cancelled');
          }
        },
      },
      onFrame() {
        if (throwOnFrame) {
          order.push('frame');
          throwOnFrame = false;
          throw new Error('resize frame boom');
        }
      },
    });
    for (let i = 0; i < 60 && local.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(2);
    step();
    step();
    const began = local.placement!.begin('n0');
    // Resize synchronously to trigger deferredSurfaceFrame on the next tick, then let ResizeObserver fire.
    box.style.width = '340px';
    step();
    throwOnFrame = true;
    let caughtFrame = 0;
    const onError = (event: ErrorEvent) => {
      if (event.error instanceof Error && event.error.message === 'resize frame boom') {
        caughtFrame++;
        event.preventDefault();
      }
    };
    window.addEventListener('error', onError);
    for (let i = 0; i < 10 && order.length < 3; i++) {
      await ticks(1);
    }
    window.removeEventListener('error', onError);
    local.dispose();
    box.remove();
    return { began, order, caughtFrame };
  });
  expect(resizeOrder.began).toEqual({ ok: true });
  expect(resizeOrder.order.slice(0, 3)).toEqual(['preview:cancelled', 'preview:null', 'frame']);
  expect(resizeOrder.caughtFrame).toBe(1);

  // 4. Mid-upload context loss clears outgoing aria-activedescendant synchronously, and offline
  //    onInstall replacing the scene does not double-invoke describeTarget on the replacement.
  const offlineAria = await page.evaluate(async () => {
    const { api, host, layout, ticks } = window.runtimeLab;
    const makeScene = (nodeId: string, rev: number) =>
      layout.packScene(
        layout.layoutGraph({
          containers: [{ id: 'root', parentId: null }],
          nodes: [{ id: nodeId, containerId: 'root' }],
          landmarks: [],
          edges: [],
        }),
        { geometryRevision: rev },
      );
    const sceneA = makeScene('n0', 21);
    const sceneB = makeScene('m0', 22);
    const box = document.createElement('div');
    box.style.width = '320px';
    box.style.height = '240px';
    host.parentElement!.append(box);
    const local = api.mount(box, { scene: sceneA, viewMode: 'plan' });
    const canvas = box.querySelector('canvas')!;
    const surface = canvas.parentElement!;
    const gl = canvas.getContext('webgl2')!;
    const ext = gl.getExtension('WEBGL_lose_context')!;
    for (let i = 0; i < 60 && local.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    local.interaction.setFocus('n0');
    const beforeDesc = surface.getAttribute('aria-activedescendant');
    const realBufferData = gl.bufferData.bind(gl);
    let lostMidUpload = false;
    Object.defineProperty(gl, 'bufferData', {
      configurable: true,
      value(...args: Parameters<typeof realBufferData>) {
        if (!lostMidUpload) {
          lostMidUpload = true;
          delete (gl as unknown as Record<string, unknown>).bufferData;
          ext.loseContext();
        }
        return realBufferData(...args);
      },
    });
    local.setScene(sceneB);
    delete (gl as unknown as Record<string, unknown>).bufferData;
    const afterMidLossDesc = surface.getAttribute('aria-activedescendant');
    local.dispose();
    box.remove();

    // Offline onInstall scene replacement must call describeTarget on replacement only once.
    const box2 = document.createElement('div');
    box2.style.width = '320px';
    box2.style.height = '240px';
    host.parentElement!.append(box2);
    const s1 = makeScene('n0', 23);
    const s2 = makeScene('n0', 24);
    let throwOnS2 = false;
    let s2DescribeCalls = 0;
    const local2 = api.mount(box2, {
      scene: s1,
      viewMode: 'plan',
      accessibility: {
        describeTarget(target) {
          if (throwOnS2 && target.id === 'n0') {
            s2DescribeCalls++;
            throw new Error('s2 describe boom');
          }
          return target.id;
        },
      },
    });
    const gl2 = box2.querySelector('canvas')!.getContext('webgl2')!;
    const ext2 = gl2.getExtension('WEBGL_lose_context')!;
    for (let i = 0; i < 60 && local2.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    local2.interaction.setFocus('n0');
    ext2.loseContext();
    await ticks(3);
    let caughtInner = false;
    let outerThrew = false;
    try {
      local2.setScene(s1, {
        placement: {
          baseKey: 'offline-replace',
          canMove: () => true,
          onInstall() {
            throwOnS2 = true;
            try {
              local2.setScene(s2);
            } catch (error) {
              caughtInner = error instanceof Error && error.message === 's2 describe boom';
            }
          },
        },
      });
    } catch {
      outerThrew = true;
    }
    local2.dispose();
    box2.remove();
    return {
      hadBeforeDesc: !!beforeDesc,
      lostMidUpload,
      afterMidLossDesc,
      caughtInner,
      outerThrew,
      s2DescribeCalls,
    };
  });
  expect(offlineAria).toEqual({
    hadBeforeDesc: true,
    lostMidUpload: true,
    afterMidLossDesc: null,
    caughtInner: true,
    outerThrew: false,
    s2DescribeCalls: 1,
  });
});

test('flushes offline ARIA and revokes failed open across pre-event, mid-upload, onInstall pack, and onChange losses', async ({
  page,
}) => {
  await placementPage(page, { count: 2 });
  const result = await page.evaluate(async () => {
    const { api, layout, host, step, ticks, trace, resetTrace } = window.runtimeLab;
    const makeScene = (rev: number) =>
      layout.packScene(
        layout.layoutGraph({
          containers: [{ id: 'root', parentId: null }],
          nodes: [
            { id: 'n0', containerId: 'root' },
            { id: 'n1', containerId: 'root' },
          ],
          landmarks: [],
          edges: [],
        }),
        { geometryRevision: rev },
      );
    const makeBox = () => {
      const box = document.createElement('div');
      box.style.position = 'fixed';
      box.style.left = '0';
      box.style.top = '0';
      box.style.width = '320px';
      box.style.height = '240px';
      box.style.zIndex = '100';
      host.parentElement!.append(box);
      return box;
    };
    const activeLabel = (box: HTMLElement) =>
      box.querySelector('[role="treeitem"][aria-label]')?.getAttribute('aria-label') ?? null;

    // 1. Pre-event loseContext() on offline 'open': describeTarget runs and throwing revokes the open scene.
    const box1 = makeBox();
    const s1a = makeScene(100);
    const s1 = makeScene(101);
    let rejectOpen = false;
    let openDescribeCalls = 0;
    const local1 = api.mount(box1, {
      scene: s1a,
      viewMode: 'plan',
      accessibility: {
        describeTarget(target) {
          if (rejectOpen) {
            openDescribeCalls++;
            throw new Error('offline open reject ' + target.id);
          }
          return target.id;
        },
      },
    });
    const gl1 = box1.querySelector('canvas')!.getContext('webgl2')!;
    const ext1 = gl1.getExtension('WEBGL_lose_context')!;
    for (let i = 0; i < 60 && local1.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    local1.setScene(null);
    rejectOpen = true;
    ext1.loseContext();
    let openError: string | null = null;
    try {
      local1.setScene(s1, {
        placement: {
          baseKey: 'pre-event-open',
          canMove: () => true,
          onInstall() {
            local1.interaction.setFocus('n0');
          },
        },
      });
    } catch (error) {
      openError = error instanceof Error ? error.message : String(error);
    }
    const openRevoked = local1.placement === null && local1.interaction.getTarget('n0') === null;
    local1.dispose();
    box1.remove();

    // 2. Mid-upload loseContext() still calls describeTarget on the replacement scene.
    const box2 = makeBox();
    const s2a = makeScene(102);
    const s2b = makeScene(103);
    let midTag = 'A';
    const midCalls: string[] = [];
    const local2 = api.mount(box2, {
      scene: s2a,
      viewMode: 'plan',
      accessibility: {
        describeTarget(target) {
          const text = `${midTag}:${target.id}`;
          midCalls.push(text);
          return text;
        },
      },
    });
    const gl2 = box2.querySelector('canvas')!.getContext('webgl2')!;
    const ext2 = gl2.getExtension('WEBGL_lose_context')!;
    for (let i = 0; i < 60 && local2.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    local2.interaction.setFocus('n0');
    midCalls.length = 0;
    midTag = 'B';
    const realBufferData = gl2.bufferData.bind(gl2);
    let lostMid = false;
    Object.defineProperty(gl2, 'bufferData', {
      configurable: true,
      value(...args: Parameters<typeof realBufferData>) {
        if (!lostMid) {
          lostMid = true;
          delete (gl2 as unknown as Record<string, unknown>).bufferData;
          ext2.loseContext();
        }
        return realBufferData(...args);
      },
    });
    local2.setScene(s2b);
    delete (gl2 as unknown as Record<string, unknown>).bufferData;
    const midLabel = activeLabel(box2);
    local2.dispose();
    box2.remove();

    // 3. onInstall -> loseContext() + setWorldPack() flushes offline ARIA for the installed scene.
    const box3 = makeBox();
    const s3a = makeScene(104);
    const s3b = makeScene(105);
    let packTag = 'A';
    const packCalls: string[] = [];
    const local3 = api.mount(box3, {
      scene: s3a,
      viewMode: 'plan',
      accessibility: {
        describeTarget(target) {
          const text = `${packTag}:${target.id}`;
          packCalls.push(text);
          return text;
        },
      },
    });
    const gl3 = box3.querySelector('canvas')!.getContext('webgl2')!;
    const ext3 = gl3.getExtension('WEBGL_lose_context')!;
    for (let i = 0; i < 60 && local3.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    local3.interaction.setFocus('n0');
    packCalls.length = 0;
    packTag = 'B';
    local3.setScene(s3b, {
      placement: {
        baseKey: 'pack-offline',
        canMove: () => true,
        onInstall() {
          ext3.loseContext();
          local3.setWorldPack(api.Prisms);
        },
      },
    });
    const packLabel = activeLabel(box3);
    local3.dispose();
    box3.remove();

    // 4. Nested onChange -> setScene() + loseContext() flushes offline ARIA after bindings release.
    const box4 = makeBox();
    const s4a = makeScene(106);
    const s4b = makeScene(107);
    let changeTag = 'A';
    const changeCalls: string[] = [];
    let nestedDone = false;
    const local4 = api.mount(box4, {
      scene: s4a,
      viewMode: 'plan',
      accessibility: {
        describeTarget(target) {
          const text = `${changeTag}:${target.id}`;
          changeCalls.push(text);
          return text;
        },
      },
      placement: {
        baseKey: 'change-offline',
        canMove: () => true,
        onChange() {
          if (!nestedDone) {
            nestedDone = true;
            changeTag = 'B';
            local4.setScene(s4b);
            ext4.loseContext();
          }
        },
      },
    });
    const gl4 = box4.querySelector('canvas')!.getContext('webgl2')!;
    const ext4 = gl4.getExtension('WEBGL_lose_context')!;
    for (let i = 0; i < 60 && local4.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(2);
    step();
    step();
    local4.interaction.setFocus('n0');
    changeCalls.length = 0;
    const moveRes = local4.placement!.move('n0', {
      explicitContainerId: 'root',
      localU: 1,
      localV: 3,
    });
    const changeLabel = activeLabel(box4);
    local4.dispose();
    box4.remove();

    // 5. Context restoration releases stale placement markers before scene replay (no post-restore deletion).
    const box5 = makeBox();
    const s5 = makeScene(108);
    const local5 = api.mount(box5, {
      scene: s5,
      viewMode: 'plan',
      placement: { baseKey: 'restore-marker', canMove: () => true },
    });
    const gl5 = box5.querySelector('canvas')!.getContext('webgl2')!;
    const ext5 = gl5.getExtension('WEBGL_lose_context')!;
    for (let i = 0; i < 60 && local5.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(2);
    step();
    step();
    const began = local5.placement!.begin('n0').ok;
    resetTrace();
    step();
    const uploadedMarker = trace.createdBuffers > 0;
    ext5.loseContext();
    for (let i = 0; i < 60 && local5.getStats().state !== 'lost'; i++) {
      await ticks(1);
    }
    ext5.restoreContext();
    for (let i = 0; i < 60 && local5.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    resetTrace();
    await ticks(1);
    step();
    const deletedAfterRestore = trace.deletedBuffers;
    const restoredState = local5.getStats().state;
    const activeAfterRestore = local5.placement!.cancel();
    local5.dispose();
    box5.remove();

    return {
      openDescribeCalls,
      openError,
      openRevoked,
      lostMid,
      midCalls,
      midLabel,
      packCalls,
      packLabel,
      moveOk: moveRes.ok,
      changeCalls,
      changeLabel,
      began,
      uploadedMarker,
      restoredState,
      activeAfterRestore,
      deletedAfterRestore,
    };
  });
  expect(result).toEqual({
    openDescribeCalls: 1,
    openError: 'offline open reject n0',
    openRevoked: true,
    lostMid: true,
    midCalls: ['B:n0'],
    midLabel: 'B:n0',
    packCalls: ['B:n0'],
    packLabel: 'B:n0',
    moveOk: true,
    changeCalls: ['B:n0'],
    changeLabel: 'B:n0',
    began: true,
    uploadedMarker: true,
    restoredState: 'ready',
    activeAfterRestore: false,
    deletedAfterRestore: 0,
  });
});

test('handles offline onInstall focus, mid-upload pack order, active-binding loss, post-draw loss flush, frame throw recovery, and canMove setWorldPack', async ({
  page,
}) => {
  await placementPage(page, { count: 2 });
  const result = await page.evaluate(async () => {
    const { api, layout, host, step, ticks } = window.runtimeLab;
    const makeScene = (rev: number) =>
      layout.packScene(
        layout.layoutGraph({
          containers: [{ id: 'root', parentId: null }],
          nodes: [
            { id: 'n0', containerId: 'root' },
            { id: 'n1', containerId: 'root' },
          ],
          landmarks: [],
          edges: [],
        }),
        { geometryRevision: rev },
      );
    const makeBox = () => {
      const box = document.createElement('div');
      box.style.position = 'fixed';
      box.style.left = '0';
      box.style.top = '0';
      box.style.width = '320px';
      box.style.height = '240px';
      box.style.zIndex = '100';
      host.parentElement!.append(box);
      return box;
    };
    const activeLabel = (box: HTMLElement) =>
      box.querySelector('[role="treeitem"][aria-label]')?.getAttribute('aria-label') ?? null;

    // 1. Offline setScene with onInstall calling setFocus invokes describeTarget exactly once.
    const box1 = makeBox();
    const s1a = makeScene(201);
    const s1b = makeScene(202);
    let tag1 = 'A';
    const calls1: string[] = [];
    const local1 = api.mount(box1, {
      scene: s1a,
      viewMode: 'plan',
      accessibility: {
        describeTarget(target) {
          const text = `${tag1}:${target.id}`;
          calls1.push(text);
          return text;
        },
      },
    });
    const gl1 = box1.querySelector('canvas')!.getContext('webgl2')!;
    const ext1 = gl1.getExtension('WEBGL_lose_context')!;
    for (let i = 0; i < 60 && local1.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    ext1.loseContext();
    for (let i = 0; i < 60 && local1.getStats().state !== 'lost'; i++) {
      await ticks(1);
    }
    calls1.length = 0;
    tag1 = 'B';
    local1.setScene(s1b, {
      placement: {
        baseKey: 'offline-oninstall-focus',
        canMove: () => true,
        onInstall() {
          local1.interaction.setFocus('n0');
        },
      },
    });
    const label1 = activeLabel(box1);
    local1.dispose();
    box1.remove();

    // 2. Mid-upload bufferData -> setWorldPack + loseContext runs onInstall before describeTarget.
    const box2 = makeBox();
    const s2a = makeScene(203);
    const s2b = makeScene(204);
    let tag2 = 'A';
    const order2: string[] = [];
    const local2 = api.mount(box2, {
      scene: s2a,
      viewMode: 'plan',
      accessibility: {
        describeTarget(target) {
          const text = `${tag2}:${target.id}`;
          if (tag2 === 'B') {
            order2.push('describe:' + text);
          }
          return text;
        },
      },
    });
    const gl2 = box2.querySelector('canvas')!.getContext('webgl2')!;
    const ext2 = gl2.getExtension('WEBGL_lose_context')!;
    for (let i = 0; i < 60 && local2.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    local2.interaction.setFocus('n0');
    tag2 = 'B';
    const realBuf2 = gl2.bufferData.bind(gl2);
    let switchedMid = false;
    Object.defineProperty(gl2, 'bufferData', {
      configurable: true,
      value(...args: Parameters<typeof realBuf2>) {
        if (!switchedMid) {
          switchedMid = true;
          delete (gl2 as unknown as Record<string, unknown>).bufferData;
          local2.setWorldPack(api.Prisms);
          ext2.loseContext();
        }
        return realBuf2(...args);
      },
    });
    local2.setScene(s2b, {
      placement: {
        baseKey: 'mid-upload-pack',
        canMove: () => true,
        onInstall() {
          order2.push('onInstall');
          local2.interaction.setFocus('n1');
        },
      },
    });
    delete (gl2 as unknown as Record<string, unknown>).bufferData;
    const label2 = activeLabel(box2);
    local2.dispose();
    box2.remove();

    // 3. setScene inside synchronous onStateChange('lost') during active draw still flushes offline ARIA.
    const box3 = makeBox();
    const s3a = makeScene(205);
    const s3b = makeScene(206);
    let tag3 = 'A';
    const calls3: string[] = [];
    let replacedOnLost = false;
    const local3 = api.mount(box3, {
      scene: s3a,
      viewMode: 'plan',
      accessibility: {
        describeTarget(target) {
          const text = `${tag3}:${target.id}`;
          if (tag3 === 'B') {
            calls3.push(text);
          }
          return text;
        },
      },
      onStateChange(nextState) {
        if (nextState === 'lost' && !replacedOnLost) {
          replacedOnLost = true;
          tag3 = 'B';
          local3.setScene(s3b);
        }
      },
    });
    const canvas3 = box3.querySelector('canvas')!;
    const gl3 = canvas3.getContext('webgl2')!;
    for (let i = 0; i < 60 && local3.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(1);
    step();
    local3.interaction.setFocus('n0');
    const realDraw3 = gl3.drawArraysInstanced.bind(gl3);
    let lostInDraw = false;
    Object.defineProperty(gl3, 'drawArraysInstanced', {
      configurable: true,
      value(...args: Parameters<typeof realDraw3>) {
        if (!lostInDraw) {
          lostInDraw = true;
          delete (gl3 as unknown as Record<string, unknown>).drawArraysInstanced;
          canvas3.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
        }
        return realDraw3(...args);
      },
    });
    local3.interaction.setHover('n1');
    step();
    delete (gl3 as unknown as Record<string, unknown>).drawArraysInstanced;
    const label3 = activeLabel(box3);
    local3.dispose();
    box3.remove();

    // 4. Pre-event loseContext immediately after draw still flushes committedPresentation (ARIA & subscribers).
    const box4 = makeBox();
    const s4 = makeScene(207);
    let postDrawSubs = 0;
    const local4 = api.mount(box4, {
      scene: s4,
      viewMode: 'plan',
      placement: { baseKey: 'post-draw-flush', canMove: () => true },
    });
    const gl4 = box4.querySelector('canvas')!.getContext('webgl2')!;
    const ext4 = gl4.getExtension('WEBGL_lose_context')!;
    for (let i = 0; i < 60 && local4.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(1);
    step();
    step();
    local4.interaction.setFocus('n0');
    step();
    local4.placement!.move('n0', { explicitContainerId: 'root', localU: 1, localV: 3 });
    local4.interaction.subscribe(() => {
      postDrawSubs++;
    });
    // Next frame commits previousPlacement clearing; lose context right after commit() at presentedView().
    const realDraw4 = gl4.drawArrays.bind(gl4);
    let drew4 = false;
    Object.defineProperty(gl4, 'drawArrays', {
      configurable: true,
      value(...args: Parameters<typeof realDraw4>) {
        drew4 = true;
        return realDraw4(...args);
      },
    });
    const realLost4 = gl4.isContextLost.bind(gl4);
    let lostCalls4 = 0;
    let lostAfterDraw = false;
    Object.defineProperty(gl4, 'isContextLost', {
      configurable: true,
      value() {
        if (drew4 && !lostAfterDraw) {
          lostCalls4++;
          // Calls 1-2: submit() + canSubmit() inside draw(); Call 3: presentedView() after committedPresentation.commit().
          if (lostCalls4 === 3) {
            lostAfterDraw = true;
            delete (gl4 as unknown as Record<string, unknown>).drawArrays;
            delete (gl4 as unknown as Record<string, unknown>).isContextLost;
            ext4.loseContext();
          }
        }
        return realLost4();
      },
    });
    step();
    delete (gl4 as unknown as Record<string, unknown>).drawArrays;
    delete (gl4 as unknown as Record<string, unknown>).isContextLost;
    const active4Id = box4
      .querySelector('[aria-activedescendant]')
      ?.getAttribute('aria-activedescendant');
    const postDrawPos4 = active4Id
      ? Number(document.getElementById(active4Id)?.getAttribute('aria-posinset'))
      : null;
    local4.dispose();
    box4.remove();

    // 5. Throwing onPreview during surfaceTouched && !committedFrame does not lock preparing=true.
    const box5 = makeBox();
    const s5 = makeScene(208);
    let throwCancel = false;
    let threwCancel = false;
    const local5 = api.mount(box5, {
      scene: s5,
      viewMode: 'plan',
      placement: {
        baseKey: 'frame-finally-throw',
        canMove: () => true,
        onPreview(preview) {
          if (throwCancel && preview?.reason === 'cancelled') {
            throwCancel = false;
            throw new Error('cancel preview boom');
          }
        },
      },
    });
    const gl5 = box5.querySelector('canvas')!.getContext('webgl2')!;
    for (let i = 0; i < 60 && local5.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(2);
    step();
    step();
    const began5 = local5.placement!.begin('n0').ok;
    step();
    throwCancel = true;
    // Interrupt during resolve drawArrays on the default framebuffer (enteredResolve = true -> surfaceTouched = true).
    const realDraw5 = gl5.drawArrays.bind(gl5);
    let interrupted5 = false;
    Object.defineProperty(gl5, 'drawArrays', {
      configurable: true,
      value(...args: Parameters<typeof realDraw5>) {
        const res = realDraw5(...args);
        if (!interrupted5 && gl5.getParameter(gl5.FRAMEBUFFER_BINDING) === null) {
          interrupted5 = true;
          delete (gl5 as unknown as Record<string, unknown>).drawArrays;
          local5.interaction.setFocus('n1');
        }
        return res;
      },
    });
    local5.interaction.setHover('n0');
    try {
      step();
    } catch (error) {
      threwCancel = error instanceof Error && error.message === 'cancel preview boom';
    }
    delete (gl5 as unknown as Record<string, unknown>).drawArrays;
    step();
    step();
    const moveAfterFrameThrow = local5.placement!.move('n0', {
      explicitContainerId: 'root',
      localU: 1,
      localV: 3,
    });
    local5.dispose();
    box5.remove();

    // 6. setWorldPack inside canMove retains editor: succeeds in direct plan, returns unavailable (not stale) in isometric.
    const box6 = makeBox();
    const s6 = makeScene(209);
    let swapPack = false;
    const local6 = api.mount(box6, {
      scene: s6,
      viewMode: 'plan',
      placement: {
        baseKey: 'canmove-pack',
        canMove() {
          if (swapPack) {
            swapPack = false;
            local6.setWorldPack(api.Prisms);
          }
          return true;
        },
      },
    });
    for (let i = 0; i < 60 && local6.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(1);
    step();
    step();
    swapPack = true;
    const planPackMove = local6.placement!.move('n0', {
      explicitContainerId: 'root',
      localU: 1,
      localV: 3,
    });
    step();
    local6.setViewMode('isometric');
    step();
    swapPack = true;
    const isoPackMove = local6.placement!.move('n0', {
      explicitContainerId: 'root',
      localU: 3,
      localV: 3,
    });
    local6.dispose();
    box6.remove();

    // 7. Nested setWorldPack inside onInstall defers describeTarget and subscribers until onInstall returns
    // (both offline and online) and invokes describeTarget once.
    const box7 = makeBox();
    const s7a = makeScene(210);
    const s7b = makeScene(211);
    const s7c = makeScene(212);
    let tag7 = 'A';
    const order7Offline: string[] = [];
    const order7Online: string[] = [];
    const local7 = api.mount(box7, {
      scene: s7a,
      viewMode: 'plan',
      accessibility: {
        describeTarget(target) {
          const text = `${tag7}:${target.id}`;
          if (tag7 === 'B') {
            order7Offline.push('describe:' + text);
          } else if (tag7 === 'C') {
            order7Online.push('describe:' + text);
          }
          return text;
        },
      },
    });
    const gl7 = box7.querySelector('canvas')!.getContext('webgl2')!;
    const ext7 = gl7.getExtension('WEBGL_lose_context')!;
    for (let i = 0; i < 60 && local7.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    local7.interaction.setFocus('n0');
    // Offline onInstall calling setWorldPack + setFocus:
    ext7.loseContext();
    for (let i = 0; i < 60 && local7.getStats().state !== 'lost'; i++) {
      await ticks(1);
    }
    tag7 = 'B';
    local7.setScene(s7b, {
      placement: {
        baseKey: 'offline-install-pack',
        canMove: () => true,
        onInstall() {
          order7Offline.push('onInstall:start');
          local7.setWorldPack(api.Prisms);
          local7.interaction.setFocus('n1');
          order7Offline.push('onInstall:end');
        },
      },
    });
    const label7Offline = activeLabel(box7);
    const offlineCalls7 = [...order7Offline];
    // Restore online and verify online onInstall calling setWorldPack + setFocus:
    ext7.restoreContext();
    for (let i = 0; i < 60 && local7.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(1);
    step();
    local7.interaction.subscribe(() => {
      if (tag7 === 'C') {
        order7Online.push('subscriber');
      }
    });
    tag7 = 'C';
    local7.setScene(s7c, {
      placement: {
        baseKey: 'online-install-pack',
        canMove: () => true,
        onInstall() {
          order7Online.push('onInstall:start');
          local7.setWorldPack(api.Prisms);
          local7.interaction.setFocus('n1');
          order7Online.push('onInstall:end');
        },
      },
    });
    const label7Online = activeLabel(box7);
    local7.dispose();
    box7.remove();

    // 8. Post-draw context loss + offline same-snapshot style change does not double-invoke describeTarget.
    const box8 = makeBox();
    const s8 = makeScene(213);
    const calls8: string[] = [];
    let recording8 = false;
    const local8 = api.mount(box8, {
      scene: s8,
      viewMode: 'plan',
      lod: { maxInstances: 100 },
      accessibility: {
        describeTarget(target) {
          const text = 'S8:' + target.id;
          if (recording8) {
            calls8.push(text);
          }
          return text;
        },
      },
    });
    const gl8 = box8.querySelector('canvas')!.getContext('webgl2')!;
    const ext8 = gl8.getExtension('WEBGL_lose_context')!;
    for (let i = 0; i < 60 && local8.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(1);
    step();
    local8.interaction.setFocus('n0');
    step();
    const realDraw8 = gl8.drawArrays.bind(gl8);
    let drew8 = false;
    Object.defineProperty(gl8, 'drawArrays', {
      configurable: true,
      value(...args: Parameters<typeof realDraw8>) {
        drew8 = true;
        return realDraw8(...args);
      },
    });
    const realLost8 = gl8.isContextLost.bind(gl8);
    let lostCalls8 = 0;
    let swapped8 = false;
    Object.defineProperty(gl8, 'isContextLost', {
      configurable: true,
      value() {
        if (drew8 && !swapped8) {
          lostCalls8++;
          if (lostCalls8 === 3) {
            swapped8 = true;
            delete (gl8 as unknown as Record<string, unknown>).drawArrays;
            delete (gl8 as unknown as Record<string, unknown>).isContextLost;
            ext8.loseContext();
            recording8 = true;
            local8.setScene(s8);
          }
        }
        return realLost8();
      },
    });
    local8.interaction.setHover('n1');
    step();
    delete (gl8 as unknown as Record<string, unknown>).drawArrays;
    delete (gl8 as unknown as Record<string, unknown>).isContextLost;
    local8.dispose();
    box8.remove();

    // 9. Offline post-draw setWorldPack flushes committed ARIA and subscribers immediately.
    const box9 = makeBox();
    const s9 = makeScene(214);
    const local9 = api.mount(box9, {
      scene: s9,
      viewMode: 'plan',
      placement: { baseKey: 'offline-post-draw-pack', canMove: () => true },
    });
    const gl9 = box9.querySelector('canvas')!.getContext('webgl2')!;
    const ext9 = gl9.getExtension('WEBGL_lose_context')!;
    for (let i = 0; i < 60 && local9.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(1);
    step();
    step();
    local9.interaction.setFocus('n0');
    step();
    const before9 = local9.getStats().frameId;
    const moved9 = local9.placement!.move('n0', {
      explicitContainerId: 'root',
      localU: 1,
      localV: 3,
    });
    let subs9 = 0;
    const stop9 = local9.interaction.subscribe(() => {
      subs9++;
    });
    const realLost9 = gl9.isContextLost.bind(gl9);
    let switchedOffline9 = false;
    Object.defineProperty(gl9, 'isContextLost', {
      configurable: true,
      value() {
        if (!switchedOffline9 && local9.getStats().frameId > before9) {
          switchedOffline9 = true;
          delete (gl9 as unknown as Record<string, unknown>).isContextLost;
          ext9.loseContext();
          local9.setWorldPack(api.Prisms);
        }
        return realLost9();
      },
    });
    step();
    delete (gl9 as unknown as Record<string, unknown>).isContextLost;
    const active9 = box9.querySelector('[aria-activedescendant]');
    const pos9 = active9
      ? Number(
          document
            .getElementById(active9.getAttribute('aria-activedescendant')!)
            ?.getAttribute('aria-posinset'),
        )
      : null;
    stop9();
    local9.dispose();
    box9.remove();

    // 10. Direct loseContext() inside onInstall (without nested setWorldPack) flushes offline ARIA
    // once and withholds online subscribers until context restoration.
    const box10 = makeBox();
    const s10a = makeScene(215);
    const s10b = makeScene(216);
    let tag10 = 'A';
    const order10: string[] = [];
    const local10 = api.mount(box10, {
      scene: s10a,
      viewMode: 'plan',
      accessibility: {
        describeTarget(target) {
          const text = `${tag10}:${target.id}`;
          if (tag10 === 'B') {
            order10.push('describe:' + text);
          }
          return text;
        },
      },
    });
    const gl10 = box10.querySelector('canvas')!.getContext('webgl2')!;
    const ext10 = gl10.getExtension('WEBGL_lose_context')!;
    for (let i = 0; i < 60 && local10.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(1);
    step();
    local10.interaction.setFocus('n0');
    local10.interaction.subscribe(() => {
      if (tag10 === 'B') {
        order10.push('subscriber');
      }
    });
    tag10 = 'B';
    local10.setScene(s10b, {
      placement: {
        baseKey: 'direct-lost-on-install',
        canMove: () => true,
        onInstall() {
          order10.push('onInstall:start');
          local10.interaction.setFocus('n1');
          ext10.loseContext();
          order10.push('onInstall:end');
        },
      },
    });
    const order10BeforeRestore = [...order10];
    const label10BeforeRestore = activeLabel(box10);
    for (let i = 0; i < 60 && local10.getStats().state !== 'lost'; i++) {
      await ticks(1);
    }
    ext10.restoreContext();
    for (let i = 0; i < 60 && local10.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(1);
    const order10AfterRestore = [...order10];
    local10.dispose();
    box10.remove();

    // 11. Online post-draw setWorldPack flushes deferred ARIA and subscribers if context is lost
    // or the surface resizes to 0x0 before Frame 2 draws.
    async function runDeferredPackFlush(interruption: 'lost' | 'resize0') {
      const box11 = makeBox();
      const s11 = makeScene(interruption === 'lost' ? 217 : 218);
      const local11 = api.mount(box11, {
        scene: s11,
        viewMode: 'plan',
        placement: { baseKey: 'deferred-pack-' + interruption, canMove: () => true },
      });
      const gl11 = box11.querySelector('canvas')!.getContext('webgl2')!;
      const ext11 = gl11.getExtension('WEBGL_lose_context')!;
      for (let i = 0; i < 60 && local11.getStats().state !== 'ready'; i++) {
        await ticks(1);
      }
      await ticks(1);
      step();
      step();
      local11.interaction.setFocus('n0');
      step();
      const before11 = local11.getStats().frameId;
      const moved11 = local11.placement!.move('n0', {
        explicitContainerId: 'root',
        localU: 1,
        localV: 3,
      });
      let subs11 = 0;
      const stop11 = local11.interaction.subscribe(() => {
        subs11++;
      });
      const realLost11 = gl11.isContextLost.bind(gl11);
      let switchedOnline11 = false;
      Object.defineProperty(gl11, 'isContextLost', {
        configurable: true,
        value() {
          if (!switchedOnline11 && local11.getStats().frameId > before11) {
            switchedOnline11 = true;
            delete (gl11 as unknown as Record<string, unknown>).isContextLost;
            local11.setWorldPack(api.Prisms);
          }
          return realLost11();
        },
      });
      step();
      delete (gl11 as unknown as Record<string, unknown>).isContextLost;
      const subsBeforeInterrupt = subs11;
      const frameAfterSwitch = local11.getStats().frameId;
      if (interruption === 'lost') {
        ext11.loseContext();
        for (let i = 0; i < 60 && local11.getStats().state !== 'lost'; i++) {
          await ticks(1);
        }
      } else {
        box11.style.width = '0px';
        box11.style.height = '0px';
        for (let i = 0; i < 60 && subs11 === 0; i++) {
          await ticks(1);
        }
      }
      const frameUnchanged = local11.getStats().frameId === frameAfterSwitch;
      const active11 = box11.querySelector('[aria-activedescendant]');
      const pos11 = active11
        ? Number(
            document
              .getElementById(active11.getAttribute('aria-activedescendant')!)
              ?.getAttribute('aria-posinset'),
          )
        : null;
      stop11();
      local11.dispose();
      box11.remove();
      return {
        movedOk: moved11.ok,
        switchedOnline: switchedOnline11,
        frameUnchanged,
        subsBeforeInterrupt,
        subsAfterInterrupt: subs11,
        posAfterInterrupt: pos11,
      };
    }
    const deferredPackLost = await runDeferredPackFlush('lost');
    const deferredPackResize0 = await runDeferredPackFlush('resize0');

    // 12. Offline same-snapshot style setScene and offline setHover do not re-invoke describeTarget,
    // while genuine offline selection/focus changes on the active target still update ARIA cleanly.
    const box12 = makeBox();
    const s12a = makeScene(219);
    const s12b = makeScene(220);
    let tag12 = 'A';
    const calls12: string[] = [];
    let subs12 = 0;
    const local12 = api.mount(box12, {
      scene: s12a,
      viewMode: 'plan',
      accessibility: {
        describeTarget(target) {
          const text = `${tag12}:${target.id}`;
          if (tag12 === 'B') {
            calls12.push(text);
          }
          return text;
        },
      },
    });
    const gl12 = box12.querySelector('canvas')!.getContext('webgl2')!;
    const ext12 = gl12.getExtension('WEBGL_lose_context')!;
    for (let i = 0; i < 60 && local12.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(1);
    step();
    local12.interaction.setFocus('n0');
    step();
    ext12.loseContext();
    for (let i = 0; i < 60 && local12.getStats().state !== 'lost'; i++) {
      await ticks(1);
    }
    local12.interaction.subscribe(() => {
      if (tag12 === 'B') {
        subs12++;
      }
    });
    tag12 = 'B';
    local12.setScene(s12b);
    local12.interaction.setFocus('n1');
    const calls12AfterFocus = [...calls12];
    // Unrelated offline updates must not re-invoke describeTarget.
    local12.setScene(s12b, { routing: true });
    local12.interaction.setHover('n0');
    local12.interaction.select('n0');
    const calls12AfterUnrelated = [...calls12];
    // Active-target selection and focus changes must still update offline ARIA.
    local12.interaction.select('n1');
    const calls12AfterSelectActive = [...calls12];
    const selected12Attr = document
      .getElementById(
        box12.querySelector('[aria-activedescendant]')!.getAttribute('aria-activedescendant')!,
      )
      ?.getAttribute('aria-selected');
    local12.interaction.setFocus('n0');
    const calls12AfterRefocus = [...calls12];
    const label12Offline = activeLabel(box12);
    ext12.restoreContext();
    for (let i = 0; i < 60 && local12.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(1);
    const label12Restored = activeLabel(box12);
    const subs12Restored = subs12;
    local12.dispose();
    box12.remove();

    // 13a-13d. Deferred pack flush edges: follow-up online setWorldPack, sync loseContext before
    // RAF, coalesced lost+restored inside mutate() -> 'pending', and offline same-snapshot style.
    async function runDeferredPackEdge(
      mode: 'doubleOnline' | 'syncLossRaf' | 'syncLostRestoredMutate' | 'offlineStyle',
    ) {
      if (mode === 'offlineStyle') {
        const box13s = makeBox();
        const s13s = layout.packScene(
          layout.layoutGraph({
            containers: [
              { id: 'root', parentId: null },
              { id: 'c0', parentId: 'root' },
            ],
            nodes: Array.from({ length: 300 }, (_, i) => ({ id: 'n' + i, containerId: 'c0' })),
            landmarks: [],
            edges: [],
          }),
          { geometryRevision: 224 },
        );
        let tag13s = 'A';
        const local13s = api.mount(box13s, {
          scene: s13s,
          viewMode: 'plan',
          reducedMotion: true,
          lod: { maxInstances: 200 },
          accessibility: {
            describeTarget(target) {
              return `${tag13s}:${target.id}`;
            },
          },
        });
        const gl13s = box13s.querySelector('canvas')!.getContext('webgl2')!;
        const ext13s = gl13s.getExtension('WEBGL_lose_context')!;
        for (let i = 0; i < 60 && local13s.getStats().state !== 'ready'; i++) {
          await ticks(1);
        }
        await ticks(1);
        const b5 = local13s.interaction.getTarget('n5')!.bounds;
        const c5u = (b5.minU + b5.maxU) / 2;
        const c5v = (b5.minV + b5.maxV) / 2;
        local13s.flyTo({ centerU: c5u, centerV: c5v, zoom: 40 }, 0);
        step();
        step();
        local13s.interaction.setFocus('n5');
        step();
        local13s.flyTo({ centerU: 20, centerV: 20, zoom: 0.5 }, 0);
        step();
        step();
        const labelCollapsed13s = activeLabel(box13s);
        tag13s = 'B';
        local13s.flyTo({ centerU: c5u, centerV: c5v, zoom: 40 }, 0);
        const before13s = local13s.getStats().frameId;
        const realLost13s = gl13s.isContextLost.bind(gl13s);
        let switched13s = false;
        Object.defineProperty(gl13s, 'isContextLost', {
          configurable: true,
          value() {
            if (!switched13s && local13s.getStats().frameId > before13s) {
              switched13s = true;
              delete (gl13s as unknown as Record<string, unknown>).isContextLost;
              local13s.setWorldPack(api.Prisms);
            }
            return realLost13s();
          },
        });
        step();
        delete (gl13s as unknown as Record<string, unknown>).isContextLost;
        const focusedAfterFrame1 = local13s.interaction.focusedId;
        const labelBeforeOfflineStyle = activeLabel(box13s);
        ext13s.loseContext();
        local13s.setScene(s13s, { lod: { maxInstances: 200 }, routing: true });
        const labelAfterOfflineStyle = activeLabel(box13s);
        local13s.dispose();
        box13s.remove();
        return {
          switched: switched13s,
          focusedAfterFrame1,
          labelCollapsed: labelCollapsed13s,
          labelBefore: labelBeforeOfflineStyle,
          labelOffline: labelAfterOfflineStyle,
        };
      }
      const box13 = makeBox();
      const s13 = makeScene(mode === 'doubleOnline' ? 221 : mode === 'syncLossRaf' ? 222 : 225);
      const local13 = api.mount(box13, {
        scene: s13,
        viewMode: 'plan',
        placement: { baseKey: 'deferred-edge-' + mode, canMove: () => true },
      });
      const canvas13 = box13.querySelector('canvas')!;
      const gl13 = canvas13.getContext('webgl2')!;
      const ext13 = gl13.getExtension('WEBGL_lose_context')!;
      for (let i = 0; i < 60 && local13.getStats().state !== 'ready'; i++) {
        await ticks(1);
      }
      await ticks(1);
      step();
      step();
      local13.interaction.setFocus('n0');
      step();
      const before13 = local13.getStats().frameId;
      local13.placement!.move('n0', { explicitContainerId: 'root', localU: 1, localV: 3 });
      let subs13 = 0;
      const stop13 = local13.interaction.subscribe(() => {
        subs13++;
      });
      const realLost13 = gl13.isContextLost.bind(gl13);
      let switched13 = false;
      Object.defineProperty(gl13, 'isContextLost', {
        configurable: true,
        value() {
          if (!switched13 && local13.getStats().frameId > before13) {
            switched13 = true;
            delete (gl13 as unknown as Record<string, unknown>).isContextLost;
            local13.setWorldPack(api.Prisms);
          }
          return realLost13();
        },
      });
      step();
      delete (gl13 as unknown as Record<string, unknown>).isContextLost;
      const frameAfterSwitch = local13.getStats().frameId;
      if (mode === 'doubleOnline') {
        local13.setWorldPack(api.Prisms);
        const subsAfterSecondPack = subs13;
        ext13.loseContext();
        for (let i = 0; i < 60 && local13.getStats().state !== 'lost'; i++) {
          await ticks(1);
        }
        const active13 = box13.querySelector('[aria-activedescendant]');
        const pos13 = active13
          ? Number(
              document
                .getElementById(active13.getAttribute('aria-activedescendant')!)
                ?.getAttribute('aria-posinset'),
            )
          : null;
        stop13();
        local13.dispose();
        box13.remove();
        return {
          switched: switched13,
          subsBefore: subsAfterSecondPack,
          subsAfter: subs13,
          posAfter: pos13,
          frameUnchanged: local13.getStats().frameId === frameAfterSwitch,
        };
      }
      if (mode === 'syncLossRaf') {
        ext13.loseContext();
        // Run RAF immediately BEFORE async webglcontextlost arrives.
        step();
        const active13 = box13.querySelector('[aria-activedescendant]');
        const pos13 = active13
          ? Number(
              document
                .getElementById(active13.getAttribute('aria-activedescendant')!)
                ?.getAttribute('aria-posinset'),
            )
          : null;
        const idleAfter = local13.getStats().idle;
        const frameUnchanged = local13.getStats().frameId === frameAfterSwitch;
        stop13();
        local13.dispose();
        box13.remove();
        return {
          switched: switched13,
          subsAfter: subs13,
          posAfter: pos13,
          idleAfter,
          frameUnchanged,
        };
      }
      // syncLostRestoredMutate: webglcontextlost + webglcontextrestored both fire synchronously
      // inside non-pack mutatePages (coalescing stateNotification 'lost' -> 'pending');
      // flushBackendState() must flush deferredPackFlush on 'pending' as well as 'lost'.
      let coalesced = false;
      const realGetError13 = gl13.getError.bind(gl13);
      Object.defineProperty(gl13, 'getError', {
        configurable: true,
        value() {
          if (!coalesced) {
            coalesced = true;
            delete (gl13 as unknown as Record<string, unknown>).getError;
            canvas13.dispatchEvent(new Event('webglcontextlost'));
            canvas13.dispatchEvent(new Event('webglcontextrestored'));
          }
          return realGetError13();
        },
      });
      const subsBefore13 = subs13;
      local13.setPreviews([
        {
          key: 'p',
          specimenId: local13.specimens[0]!.id,
          mode: 'plan',
          rectCss: { x: 0, y: 0, width: 32, height: 32 },
        },
      ]);
      delete (gl13 as unknown as Record<string, unknown>).getError;
      const stateAfter = local13.getStats().state;
      const active13 = box13.querySelector('[aria-activedescendant]');
      const pos13 = active13
        ? Number(
            document
              .getElementById(active13.getAttribute('aria-activedescendant')!)
              ?.getAttribute('aria-posinset'),
          )
        : null;
      const frameUnchanged = local13.getStats().frameId === frameAfterSwitch;
      stop13();
      local13.dispose();
      box13.remove();
      return {
        switched: switched13,
        coalesced,
        stateAfter,
        subsBefore: subsBefore13,
        subsAfter: subs13,
        posAfter: pos13,
        frameUnchanged,
      };
    }
    const deferredPackDoubleOnline = await runDeferredPackEdge('doubleOnline');
    const deferredPackSyncLossRaf = await runDeferredPackEdge('syncLossRaf');
    const deferredPackSyncLostRestored = await runDeferredPackEdge('syncLostRestoredMutate');
    const deferredPackOfflineStyle = await runDeferredPackEdge('offlineStyle');

    return {
      calls1,
      label1,
      switchedMid,
      order2,
      label2,
      lostInDraw,
      replacedOnLost,
      calls3,
      label3,
      lostAfterDraw,
      postDrawSubs,
      postDrawPos4,
      began5,
      interrupted5,
      threwCancel,
      moveAfterFrameThrowOk: moveAfterFrameThrow.ok,
      planPackMoveOk: planPackMove.ok,
      isoPackMoveReason: isoPackMove.ok ? null : isoPackMove.reason,
      order7Offline: offlineCalls7,
      label7Offline,
      order7Online,
      label7Online,
      swapped8,
      calls8,
      moved9Ok: moved9.ok,
      switchedOffline9,
      subs9,
      pos9,
      order10BeforeRestore,
      label10BeforeRestore,
      order10AfterRestore,
      deferredPackLost,
      deferredPackResize0,
      offlineStyleA11y: {
        calls12AfterFocus,
        calls12AfterUnrelated,
        calls12AfterSelectActive,
        selected12Attr,
        calls12AfterRefocus,
        label12Offline,
        label12Restored,
        subs12Restored,
      },
      deferredPackDoubleOnline,
      deferredPackSyncLossRaf,
      deferredPackSyncLostRestored,
      deferredPackOfflineStyle,
    };
  });
  expect(result).toEqual({
    calls1: ['B:n0'],
    label1: 'B:n0',
    switchedMid: true,
    order2: ['onInstall', 'describe:B:n1'],
    label2: 'B:n1',
    lostInDraw: true,
    replacedOnLost: true,
    calls3: ['B:n0'],
    label3: 'B:n0',
    lostAfterDraw: true,
    postDrawSubs: 1,
    postDrawPos4: 2,
    began5: true,
    interrupted5: true,
    threwCancel: true,
    moveAfterFrameThrowOk: true,
    planPackMoveOk: true,
    isoPackMoveReason: 'unavailable',
    order7Offline: ['onInstall:start', 'onInstall:end', 'describe:B:n1'],
    label7Offline: 'B:n1',
    order7Online: ['onInstall:start', 'onInstall:end', 'describe:C:n1', 'subscriber'],
    label7Online: 'C:n1',
    swapped8: true,
    calls8: ['S8:n0'],
    moved9Ok: true,
    switchedOffline9: true,
    subs9: 1,
    pos9: 2,
    order10BeforeRestore: ['onInstall:start', 'onInstall:end', 'describe:B:n1'],
    label10BeforeRestore: 'B:n1',
    order10AfterRestore: [
      'onInstall:start',
      'onInstall:end',
      'describe:B:n1',
      'describe:B:n1',
      'subscriber',
    ],
    deferredPackLost: {
      movedOk: true,
      switchedOnline: true,
      frameUnchanged: true,
      subsBeforeInterrupt: 0,
      subsAfterInterrupt: 1,
      posAfterInterrupt: 2,
    },
    deferredPackResize0: {
      movedOk: true,
      switchedOnline: true,
      frameUnchanged: true,
      subsBeforeInterrupt: 0,
      subsAfterInterrupt: 1,
      posAfterInterrupt: 2,
    },
    offlineStyleA11y: {
      calls12AfterFocus: ['B:n0', 'B:n1'],
      calls12AfterUnrelated: ['B:n0', 'B:n1'],
      calls12AfterSelectActive: ['B:n0', 'B:n1', 'B:n1'],
      selected12Attr: 'true',
      calls12AfterRefocus: ['B:n0', 'B:n1', 'B:n1', 'B:n0'],
      label12Offline: 'B:n0',
      label12Restored: 'B:n0',
      subs12Restored: 1,
    },
    deferredPackDoubleOnline: {
      switched: true,
      subsBefore: 0,
      subsAfter: 1,
      posAfter: 2,
      frameUnchanged: true,
    },
    deferredPackSyncLossRaf: {
      switched: true,
      subsAfter: 1,
      posAfter: 2,
      idleAfter: true,
      frameUnchanged: true,
    },
    deferredPackSyncLostRestored: {
      switched: true,
      coalesced: true,
      stateAfter: 'pending',
      subsBefore: 0,
      subsAfter: 1,
      posAfter: 2,
      frameUnchanged: true,
    },
    deferredPackOfflineStyle: {
      switched: true,
      focusedAfterFrame1: 'n5',
      labelCollapsed: 'A:c0',
      labelBefore: 'A:c0',
      labelOffline: 'B:n5',
    },
  });
});

test('handles sync lost-to-pending context checks, reentrant dispose preview flush, and presented-view placement seams', async ({
  page,
}) => {
  await placementPage(page);
  const result = await page.evaluate(async () => {
    const { api, layout, host, step } = window.runtimeLab;
    const ticks = (n: number) =>
      new Promise<void>((resolve) => {
        let left = n;
        const next = () => {
          if (--left <= 0) {
            resolve();
          } else {
            setTimeout(next, 16);
          }
        };
        setTimeout(next, 16);
      });

    // 1. Presented-camera / pickPresented / flyToEntity seam across cross-chunk placement.move(),
    //    undo(), and initial pins: pickPresented() must invalidate immediately and remap hit.address
    //    to the host's base snapshot for moved nodes and shifted neighbors alike.
    const seamBox = document.createElement('div');
    seamBox.style.cssText = 'position:fixed;left:0;top:0;width:360px;height:260px;';
    host.parentElement!.append(seamBox);
    const seamSnap = layout.packScene(
      layout.layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: [
            { id: 'n0', containerId: 'root' },
            { id: 'n1', containerId: 'root' },
          ],
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 120 },
      ),
    );
    const seamEngine = api.mount(seamBox, {
      scene: seamSnap,
      viewMode: 'plan',
      reducedMotion: true,
      placement: { baseKey: 'seam-presented', canMove: () => true },
    });
    for (let i = 0; i < 60 && seamEngine.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    step();
    step();
    const editor = seamEngine.placement!;
    const beforePlace = editor.get('n0')!;
    const baseAddr = (id: string) => {
      const target = seamEngine.interaction.getTarget(id);
      return target && target.storage === 'snapshot' && target.kind !== 'container'
        ? target.address
        : null;
    };
    const resolveHostId = (
      address:
        | { readonly chunk: number; readonly kind: 'nodes' | 'landmarks'; readonly row: number }
        | null
        | undefined,
    ) => {
      if (!address || address.kind !== 'nodes') {
        return null;
      }
      const entityIndex = seamSnap.chunks[address.chunk]?.nodes.entityIndex[address.row];
      return entityIndex === undefined ? null : (seamSnap.nodes[entityIndex]?.id ?? null);
    };
    const baseAddrN0 = baseAddr('n0');
    const baseAddrN1 = baseAddr('n1');
    // Pick a destination slot in a different 16x16 chunk so n0 crosses chunks and n1 shifts rows.
    const dest = {
      explicitContainerId: 'root',
      localU: beforePlace.slot.localU + 18,
      localV: beforePlace.slot.localV,
    };
    const view1 = seamEngine.getPresentedCamera()!;
    const cam1 = api.createViewportCamera(view1);
    const oldTarget = seamEngine.interaction.getTarget('n0')!.bounds;
    const oldCenter = {
      u: (oldTarget.minU + oldTarget.maxU) / 2,
      v: (oldTarget.minV + oldTarget.maxV) / 2,
    };
    const oldPt1 = cam1.project(oldCenter.u, oldCenter.v, 0, { x: 0, y: 0 });
    const hitBeforeMove = seamEngine.pickPresented(view1.frameId, oldPt1.x, oldPt1.y);

    const moved = editor.move('n0', dest);
    const viewRightAfterMove = seamEngine.getPresentedCamera();
    const pickRightAfterMove = seamEngine.pickPresented(view1.frameId, oldPt1.x, oldPt1.y);
    step();
    step();
    const view2 = seamEngine.getPresentedCamera()!;
    const cam2 = api.createViewportCamera(view2);
    const newTarget = seamEngine.interaction.getTarget('n0')!.bounds;
    const newCenter = {
      u: (newTarget.minU + newTarget.maxU) / 2,
      v: (newTarget.minV + newTarget.maxV) / 2,
    };
    const n1Target = seamEngine.interaction.getTarget('n1')!.bounds;
    const n1Center = {
      u: (n1Target.minU + n1Target.maxU) / 2,
      v: (n1Target.minV + n1Target.maxV) / 2,
    };
    const newPt2 = cam2.project(newCenter.u, newCenter.v, 0, { x: 0, y: 0 });
    const oldPt2 = cam2.project(oldCenter.u, oldCenter.v, 0, { x: 0, y: 0 });
    const n1Pt2 = cam2.project(n1Center.u, n1Center.v, 0, { x: 0, y: 0 });
    const hitNewAfterMove = seamEngine.pickPresented(view2.frameId, newPt2.x, newPt2.y);
    const hitOldAfterMove = seamEngine.pickPresented(view2.frameId, oldPt2.x, oldPt2.y);
    const hitNeighborAfterMove = seamEngine.pickPresented(view2.frameId, n1Pt2.x, n1Pt2.y);
    const movedAddrHostId =
      hitNewAfterMove?.storage === 'snapshot' && hitNewAfterMove.kind === 'node'
        ? resolveHostId(hitNewAfterMove.address)
        : null;
    const neighborAddrHostId =
      hitNeighborAfterMove?.storage === 'snapshot' && hitNeighborAfterMove.kind === 'node'
        ? resolveHostId(hitNeighborAfterMove.address)
        : null;
    const movedAddrMatchesBase =
      hitNewAfterMove?.storage === 'snapshot' &&
      hitNewAfterMove.kind === 'node' &&
      hitNewAfterMove.address !== null &&
      baseAddrN0 !== null &&
      hitNewAfterMove.address.chunk === baseAddrN0.chunk &&
      hitNewAfterMove.address.row === baseAddrN0.row;
    const neighborAddrMatchesBase =
      hitNeighborAfterMove?.storage === 'snapshot' &&
      hitNeighborAfterMove.kind === 'node' &&
      hitNeighborAfterMove.address !== null &&
      baseAddrN1 !== null &&
      hitNeighborAfterMove.address.chunk === baseAddrN1.chunk &&
      hitNeighborAfterMove.address.row === baseAddrN1.row;

    // Reopen with saved initial pin and verify pickPresented still maps to host base addresses.
    const savedState = editor.save();
    seamEngine.setScene(seamSnap, {
      placement: { baseKey: 'seam-presented', initial: savedState, canMove: () => true },
    });
    step();
    step();
    const viewInit = seamEngine.getPresentedCamera()!;
    const camInit = api.createViewportCamera(viewInit);
    const initPtN0 = camInit.project(newCenter.u, newCenter.v, 0, { x: 0, y: 0 });
    const initPtN1 = camInit.project(n1Center.u, n1Center.v, 0, { x: 0, y: 0 });
    const hitInitN0 = seamEngine.pickPresented(viewInit.frameId, initPtN0.x, initPtN0.y);
    const hitInitN1 = seamEngine.pickPresented(viewInit.frameId, initPtN1.x, initPtN1.y);
    const initialAddressesMatchHost =
      hitInitN0?.storage === 'snapshot' &&
      hitInitN0.kind === 'node' &&
      resolveHostId(hitInitN0.address) === 'n0' &&
      hitInitN1?.storage === 'snapshot' &&
      hitInitN1.kind === 'node' &&
      resolveHostId(hitInitN1.address) === 'n1';

    const reopenedEditor = seamEngine.placement!;
    const flewToMoved = seamEngine.flyToEntity('n0', { durationMs: 0 });
    step();
    step();
    const viewFly = seamEngine.getPresentedCamera()!;
    const flyDist = Math.hypot(viewFly.centerU - newCenter.u, viewFly.centerV - newCenter.v);

    const undid = moved.ok ? reopenedEditor.undo(moved.transaction) : { ok: false as const };
    const viewRightAfterUndo = seamEngine.getPresentedCamera();
    seamEngine.flyTo({ centerU: view1.centerU, centerV: view1.centerV, zoom: view1.zoom }, 0);
    step();
    step();
    const view3 = seamEngine.getPresentedCamera()!;
    const cam3 = api.createViewportCamera(view3);
    const oldPt3 = cam3.project(oldCenter.u, oldCenter.v, 0, { x: 0, y: 0 });
    const hitOldAfterUndo = seamEngine.pickPresented(view3.frameId, oldPt3.x, oldPt3.y);
    seamEngine.dispose();
    seamBox.remove();

    // 2. Reentrant dispose() inside mutate() (via onInstall during setScene) must flush
    //    deferred onPreview(null) before dispose() returns.
    const dispBox = document.createElement('div');
    dispBox.style.cssText = 'position:fixed;left:0;top:0;width:360px;height:260px;';
    host.parentElement!.append(dispBox);
    const dispSnapA = layout.packScene(
      layout.layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: [{ id: 'n0', containerId: 'root' }],
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 2 },
      ),
      { geometryRevision: 1 },
    );
    const dispSnapB = layout.packScene(
      layout.layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: [{ id: 'n0', containerId: 'root' }],
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 2 },
      ),
      { geometryRevision: 2 },
    );
    const previewEvents: (string | null)[] = [];
    const dispEngine = api.mount(dispBox, {
      scene: dispSnapA,
      viewMode: 'plan',
      reducedMotion: true,
      placement: {
        baseKey: 'disp-a',
        canMove: () => true,
        onPreview(p) {
          previewEvents.push(p ? (p.reason ?? 'ok') : null);
        },
      },
    });
    for (let i = 0; i < 60 && dispEngine.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    step();
    step();
    const beganDisp = dispEngine.placement!.begin('n0').ok;
    let sawNullBeforeDisposeReturned = false;
    dispEngine.setScene(dispSnapB, {
      placement: {
        baseKey: 'disp-b',
        canMove: () => true,
        onInstall() {
          previewEvents.length = 0;
          dispEngine.dispose();
          sawNullBeforeDisposeReturned = previewEvents.at(-1) === null;
        },
      },
    });
    dispBox.remove();

    // 3. Synchronous webglcontextlost + webglcontextrestored (state 'ready' -> 'pending') inside
    //    gl.isContextLost() during publishPendingScene (after onInstall) must publish offline
    //    (not online) while backend is 'pending'.
    const pendBox = document.createElement('div');
    pendBox.style.cssText = 'position:fixed;left:0;top:0;width:360px;height:260px;';
    host.parentElement!.append(pendBox);
    const describedPend: string[] = [];
    const pendEngine = api.mount(pendBox, {
      scene: dispSnapA,
      viewMode: 'plan',
      reducedMotion: true,
      accessibility: {
        describeTarget(target) {
          describedPend.push(target.id);
          return 'Pend:' + target.id;
        },
      },
      placement: { baseKey: 'pend-a', canMove: () => true },
    });
    for (let i = 0; i < 60 && pendEngine.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    step();
    step();
    pendEngine.interaction.setFocus('n0');
    const pendCanvas = pendBox.querySelector('canvas')!;
    const pendGl = pendCanvas.getContext('webgl2')!;
    const realPendLost = pendGl.isContextLost.bind(pendGl);
    let pendSubs = 0;
    const stopPend = pendEngine.interaction.subscribe(() => {
      pendSubs++;
    });
    describedPend.length = 0;
    let flippedToPending = false;
    pendEngine.setScene(dispSnapB, {
      placement: {
        baseKey: 'pend-b',
        canMove: () => true,
        onInstall() {
          Object.defineProperty(pendGl, 'isContextLost', {
            configurable: true,
            value() {
              if (!flippedToPending) {
                flippedToPending = true;
                delete (pendGl as unknown as Record<string, unknown>).isContextLost;
                pendCanvas.dispatchEvent(new Event('webglcontextlost'));
                pendCanvas.dispatchEvent(new Event('webglcontextrestored'));
              }
              return realPendLost();
            },
          });
        },
      },
    });
    delete (pendGl as unknown as Record<string, unknown>).isContextLost;
    const pendStateAfter = pendEngine.getStats().state;
    const pendSubsWhilePending = pendSubs;
    const pendDescribedWhilePending = [...describedPend];
    stopPend();
    pendEngine.dispose();
    pendBox.remove();

    return {
      seam: {
        hitBeforeMove: hitBeforeMove?.kind === 'node' ? hitBeforeMove.id : null,
        movedOk: moved.ok,
        viewRightAfterMove,
        pickRightAfterMove,
        frameAdvanced: view2.frameId > view1.frameId,
        hitNewAfterMove: hitNewAfterMove?.kind === 'node' ? hitNewAfterMove.id : null,
        hitOldAfterMoveKind: hitOldAfterMove?.kind ?? null,
        movedAddrHostId,
        neighborAddrHostId,
        movedAddrMatchesBase,
        neighborAddrMatchesBase,
        initialAddressesMatchHost,
        flewToMoved,
        flyCentered: flyDist < 1e-6,
        undidOk: undid.ok,
        viewRightAfterUndo,
        hitOldAfterUndo: hitOldAfterUndo?.kind === 'node' ? hitOldAfterUndo.id : null,
      },
      reentrantDispose: {
        beganDisp,
        sawNullBeforeDisposeReturned,
      },
      syncPendingPublish: {
        flippedToPending,
        pendStateAfter,
        pendSubsWhilePending,
        pendDescribedWhilePending,
      },
    };
  });
  expect(result).toEqual({
    seam: {
      hitBeforeMove: 'n0',
      movedOk: true,
      viewRightAfterMove: null,
      pickRightAfterMove: null,
      frameAdvanced: true,
      hitNewAfterMove: 'n0',
      hitOldAfterMoveKind: 'container',
      movedAddrHostId: 'n0',
      neighborAddrHostId: 'n1',
      movedAddrMatchesBase: true,
      neighborAddrMatchesBase: true,
      initialAddressesMatchHost: true,
      flewToMoved: true,
      flyCentered: true,
      undidOk: true,
      viewRightAfterUndo: null,
      hitOldAfterUndo: 'n0',
    },
    reentrantDispose: {
      beganDisp: true,
      sawNullBeforeDisposeReturned: true,
    },
    syncPendingPublish: {
      flippedToPending: true,
      pendStateAfter: 'pending',
      pendSubsWhilePending: 0,
      pendDescribedWhilePending: ['n0'],
    },
  });
});
