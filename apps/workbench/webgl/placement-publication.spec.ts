import { expect, test } from '@playwright/test';
import { checkErrors, placementPage, point, slot } from './placement-fixture.js';
import { pyramidPage, ready } from './pyramid-fixture.js';
import { startFrames } from './runtime-fixture.js';

test.afterEach(checkErrors);

const destination = slot(1, 19);
const graph = {
  input: {
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'n0', containerId: 'root' }],
    landmarks: [],
    edges: [],
  },
  version: { source: 'other', view: 'v', data: 'd', access: 'other', layout: 'l' },
};

test('keeps controlled placement IDs out of the next graph after a clear', async ({ page }) => {
  await placementPage(page, { controlled: true, controlledHover: true });
  const result = await page.evaluate(async (source) => {
    const { engine, step, ticks } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    engine.setScene(null);
    engine.setScene(scene, { placement: options });
    const { interaction } = engine;
    const read = () => ({ selection: interaction.selection, hover: interaction.hoveredId });
    const ids = { selection: ['n0'], hover: 'n0' };
    interaction.sync(ids);
    const before = read();
    const installation = engine.setGraph(source, { lod: { maxInstances: 4096 } });
    const cleared = read();
    for (let i = 0; i < 100 && !interaction.getTarget('n0'); i++) {
      await ticks(1);
      step();
    }
    const loaded = read();
    interaction.sync({ installation, ...ids });
    return { before, cleared, loaded, confirmed: read() };
  }, graph);
  const empty = { selection: [], hover: null };
  const active = { selection: ['n0'], hover: 'n0' };
  expect(result).toEqual({ before: active, cleared: empty, loaded: empty, confirmed: active });
});

test('starts the incoming map before notifying a cancelled grid gesture', async ({ page }) => {
  await pyramidPage(page);
  await ready(page);
  const result = await page.evaluate(async (input) => {
    const { engine, api, layout, step, ticks, canvas } = window.runtimeLab;
    const { scene, calls } = window.pyramidLab;
    const grid = layout.packScene(layout.layoutGraph(input));
    const results = [];
    for (const action of ['subscribe', 'pack', 'throw', 'clear']) {
      let loading = false;
      engine.setScene(grid, {
        placement: {
          baseKey: 'grid',
          canMove: () => true,
          onPreview(value) {
            if (value?.reason === 'cancelled') {
              loading = engine.getStats().pyramid?.state === 'loading';
              if (action === 'subscribe') {
                engine.interaction.subscribe(() => {});
              } else if (action === 'pack') {
                engine.setWorldPack(api.Prisms);
              } else if (action === 'clear') {
                engine.setScene(null);
              }
            } else if (!value && action === 'throw') {
              throw new Error('Preview ended');
            }
          },
        },
      });
      engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 32 }, 0);
      step();
      const begin = engine.placement!.begin('n0');
      step();
      const before = calls.length;
      let error = null;
      try {
        engine.setScene(scene, { lod: { maxInstances: 32_000 } });
      } catch (reason) {
        error = reason instanceof Error ? reason.message : String(reason);
      }
      await ticks(2);
      const state = step().pyramid?.state ?? null;
      const visible = canvas.style.visibility !== 'hidden';
      results.push({ action, begin, loading, reads: calls.length - before, error, state, visible });
    }
    return results;
  }, graph.input);
  const opened = { begin: { ok: true }, loading: true, reads: 1, state: 'ready', visible: true };
  expect(result).toEqual([
    { ...opened, action: 'subscribe', error: null },
    { ...opened, action: 'pack', error: 'Pyramid scenes require a matching WorldPack' },
    { ...opened, action: 'throw', error: 'Preview ended' },
    { ...opened, action: 'clear', error: null, state: null, visible: false },
  ]);
});

for (const [phase, gestures] of [
  ['cancelled', 1],
  ['end', 1],
  ['cancelled', 2],
  ['end', 2],
] as const) {
  test(`retires the graph token after a preview error at ${phase} (gestures=${gestures})`, async ({
    page,
  }) => {
    await placementPage(page, { controlled: true, controlledHover: true });
    const result = await page.evaluate(
      async ({ source, phase, gestures }) => {
        const { engine, step, ticks } = window.runtimeLab;
        const { scene, options, selections } = window.placementLab;
        const endings: (string | null)[] = [];
        engine.setScene(scene, {
          placement: {
            ...options,
            onPreview(preview) {
              if (!preview || preview.reason === 'cancelled') {
                endings.push(preview?.nodeId ?? null);
              }
              if ((preview ? preview.reason : 'end') === phase) {
                throw new Error('Preview cleanup');
              }
            },
          },
        });
        step();
        const starts = [engine.placement!.begin('n0')];
        step();
        const containerAccents = new Map<string, string>();
        if (gestures === 2) {
          // Both cancellations happen within the same graph installation.
          containerAccents[Symbol.iterator] = () => {
            engine.panBy(1, 0);
            starts.push(engine.placement!.begin('n1'));
            return containerAccents.entries();
          };
        }
        let error;
        try {
          engine.setGraph(source, { lod: { maxInstances: 4096 }, containerAccents });
        } catch (failure) {
          error = (failure as Error).message;
        }
        const installation = engine.interaction.installation;
        if (phase === 'end') {
          engine.revokeGraph();
        } else {
          for (let i = 0; i < 100 && !engine.interaction.getTarget('n0'); i++) {
            await ticks(1);
            step();
          }
        }
        const loaded = !!engine.interaction.getTarget('n0');
        engine.setScene(scene, { placement: options });
        step();
        const { interaction } = engine;
        interaction.select('n0');
        interaction.sync({ selection: ['n0'], hover: 'n0' });
        let rejected = false;
        try {
          interaction.sync({ installation: installation!, selection: ['n2'], hover: 'n2' });
        } catch (failure) {
          rejected = failure instanceof RangeError;
        }
        return {
          starts,
          endings,
          error,
          rejected,
          loaded,
          installed: !!installation,
          owner: interaction.installation,
          event: selections.at(-1),
          selected: interaction.selection,
          hover: interaction.hoveredId,
        };
      },
      { source: graph, phase, gestures },
    );
    expect(result).toMatchObject({
      starts: gestures === 1 ? [{ ok: true }] : [{ ok: true }, { ok: true }],
      endings: [gestures === 1 ? 'n0' : 'n1', null],
      error: 'Preview cleanup',
      installed: true,
      loaded: phase === 'cancelled',
      rejected: true,
      owner: null,
      event: { next: ['n0'] },
      selected: ['n0'],
      hover: 'n0',
    });
    expect(result.event?.installation).toBeUndefined();
  });
}

test('frees the surface if ending a second gesture throws during disposal', async ({ page }) => {
  await placementPage(page);
  const result = await page.evaluate((source) => {
    const { engine, step, host, api, trace } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    engine.setScene(scene, {
      placement: {
        ...options,
        onPreview(preview) {
          if (!preview) {
            throw new Error('Gesture ended');
          }
        },
      },
    });
    step();
    const starts = [engine.placement!.begin('n0')];
    step();
    const containerAccents = new Map<string, string>();
    containerAccents[Symbol.iterator] = () => {
      engine.panBy(1, 0);
      starts.push(engine.placement!.begin('n1'));
      engine.dispose();
      return containerAccents.entries();
    };
    let error;
    try {
      engine.setGraph(source, { lod: { maxInstances: 4096 }, containerAccents });
    } catch (failure) {
      error = (failure as Error).message;
    }
    const buffers = trace.createdBuffers - trace.deletedBuffers;
    const removed = !host.querySelector('canvas');
    api.mount(host, { scene }).dispose();
    return { starts, error, buffers, removed };
  }, graph);
  expect(result).toEqual({
    starts: [{ ok: true }, { ok: true }],
    error: 'Gesture ended',
    buffers: 0,
    removed: true,
  });
});

for (const fail of [false, true]) {
  test(`reopening after a clear keeps the editor, targets and active item together, fail=${fail}`, async ({
    page,
  }) => {
    await placementPage(page);
    const result = await page.evaluate(
      ({ target, fail }) => {
        const lab = window.runtimeLab;
        const { engine, host } = lab;
        const { scene, options, selections } = window.placementLab;
        engine.placement!.move('n0', target);
        const initial = engine.placement!.save();
        lab.step();
        engine.setScene(null);
        const read = () => {
          const item = host.querySelector('[role="treeitem"][aria-label]');
          return {
            state: engine.getStats().state,
            v: engine.placement?.get('n0')?.slot.localV ?? null,
            minV: engine.interaction.getTarget('n0')?.bounds.minV ?? null,
            name: item?.getAttribute('aria-label') ?? null,
            selected: item?.getAttribute('aria-selected') ?? null,
          };
        };
        const updates: ReturnType<typeof read>[] = [];
        let during;
        lab.afterUpload = () => {
          delete lab.afterUpload;
          const { interaction } = engine;
          interaction.subscribe(() => updates.push(read()));
          interaction.setFocus('n0');
          interaction.select('n0');
          during = { ...read(), updates: updates.length, selections: selections.length };
          if (fail) {
            throw new Error('Reopen failed');
          }
        };
        engine.setScene(scene, { placement: { ...options, initial } });
        return { during, updates, after: read(), events: selections.map((e) => e.next) };
      },
      { target: destination, fail },
    );
    const moved = { state: 'ready', v: 19, minV: 19, name: 'Node n0, in root', selected: 'true' };
    expect(result.during).toEqual({ ...moved, updates: 0, selections: 0 });
    expect(result.updates).toEqual([result.after]);
    expect(result.after).toEqual(
      fail ? { state: 'failed', v: null, minV: null, name: null, selected: null } : moved,
    );
    expect(result.events).toEqual(fail ? [] : [['n0']]);
  });

  test(`waits for the first upload when replacing a pending editor, fail=${fail}`, async ({
    page,
  }) => {
    await placementPage(page);
    const proof = await page.evaluate(
      async ({ target, fail }) => {
        const lab = window.runtimeLab;
        const { scene, options } = window.placementLab;
        lab.engine.placement!.move('n0', target);
        const initial = lab.engine.placement!.save();
        lab.engine.dispose();
        let finish!: () => void;
        const uploaded = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const engine = lab.mount({
          scene,
          placement: options,
          onStateChange(state) {
            if (state === 'ready' || state === 'failed') {
              finish();
            }
          },
        });
        lab.resetTrace();
        if (fail) {
          lab.afterUpload = () => {
            delete lab.afterUpload;
            throw new Error('First upload failed');
          };
        }
        const read = () => ({
          v: engine.placement?.get('n0')?.slot.localV ?? null,
          state: engine.getStats().state,
          uploaded: lab.trace.writes.length > 0,
        });
        const updates: ReturnType<typeof read>[] = [];
        engine.interaction.subscribe(() => updates.push(read()));
        engine.setScene(scene, { placement: { ...options, initial } });
        const during = read();
        await uploaded;
        return { during, updates, after: read() };
      },
      { target: destination, fail },
    );
    expect(proof.during).toEqual({ v: 19, state: 'pending', uploaded: false });
    expect(proof.updates).toEqual([proof.after]);
    expect(proof.after).toEqual({
      v: fail ? null : 19,
      state: fail ? 'failed' : 'ready',
      uploaded: true,
    });
  });

  test(`checks the entire route upload before publishing a nested replacement, fail=${fail}`, async ({
    page,
  }) => {
    await placementPage(page);
    const proof = await page.evaluate((fail) => {
      const lab = window.runtimeLab;
      const { engine, gl, step } = lab;
      const { scene, options, selections } = window.placementLab;
      const c = engine.interaction;
      c.select('n2');
      step();
      selections.length = 0;
      let replaced = false;
      let checked = false;
      const read = () => ({ checked, state: engine.getStats().state, selection: c.selection });
      const updates: ReturnType<typeof read>[] = [];
      c.subscribe(() => updates.push(read()));
      const getError = gl.getError.bind(gl);
      gl.getError = () => {
        const code = getError();
        if (replaced && !checked) {
          checked = true;
          return fail ? gl.OUT_OF_MEMORY : code;
        }
        return code;
      };
      lab.afterUpload = () => {
        delete lab.afterUpload;
        engine.setScene(scene, { placement: options });
        c.select('n1');
        replaced = true;
      };
      engine.setEdgeHighlight('out');
      step();
      gl.getError = getError;
      return { updates, after: read(), selections };
    }, fail);
    const selection = fail ? [] : ['n1'];
    expect(proof.after).toEqual({ checked: true, state: fail ? 'failed' : 'ready', selection });
    expect(proof.updates).toEqual([proof.after]);
    expect(proof.selections).toMatchObject([
      { previous: ['n2'], next: selection, source: fail ? 'scene' : 'programmatic' },
    ]);
  });
}

for (const routing of [false, true]) {
  test(`supersedes pending commands when reusing the catalog, routing=${routing}`, async ({
    page,
  }) => {
    await placementPage(page);
    const read = await page.evaluateHandle((routing) => {
      const lab = window.runtimeLab;
      const { scene, options, selections } = window.placementLab;
      lab.engine.dispose();
      const engine = lab.mount({
        scene,
        placement: options,
        interaction: {
          defaultSelection: ['n2'],
          onSelectionChange: (event) => selections.push(event),
        },
      });
      engine.setScene(scene);
      engine.interaction.select('n0');
      if (!routing) {
        engine.interaction.select('n2');
      }
      engine.setScene(scene, { routing });
      return () => ({ selection: engine.interaction.selection, selections });
    }, routing);
    await startFrames(page);
    expect(await read.evaluate((run) => run())).toMatchObject(
      routing
        ? { selection: ['n0'], selections: [{ previous: ['n2'], next: ['n0'], source: 'scene' }] }
        : { selection: ['n2'], selections: [] },
    );
  });
}

test('defers callbacks even when only routing requires new pages', async ({ page }) => {
  await placementPage(page, { enabled: false });
  const proof = await page.evaluate(() => {
    const lab = window.runtimeLab;
    const { engine, step } = lab;
    const { scene, selections } = window.placementLab;
    const { interaction } = engine;
    let uploading = false;
    const updates: boolean[] = [];
    interaction.subscribe(() => updates.push(uploading));
    let during;
    lab.afterUpload = () => {
      delete lab.afterUpload;
      uploading = true;
      interaction.setFocus('n0');
      interaction.select('n0');
      during = selections.length;
      uploading = false;
    };
    engine.setScene(scene);
    step();
    return { during, updates, selections };
  });
  expect(proof).toMatchObject({
    during: 0,
    updates: [false],
    selections: [{ next: ['n0'], source: 'programmatic' }],
  });
});

test('withdraws a replacement if the last selection contour fails to upload', async ({ page }) => {
  await placementPage(page);
  const proof = await page.evaluate(() => {
    const lab = window.runtimeLab;
    const { engine, step, resetTrace, trace } = lab;
    const { scene, options, selections } = window.placementLab;
    const c = engine.interaction;
    c.select('n2');
    step();
    // Calibrate on a successful replacement to avoid assuming a page count.
    resetTrace();
    engine.setScene(scene);
    const writes = trace.writes.length;
    step();
    engine.setScene(scene, { placement: options });
    step();
    resetTrace();
    selections.length = 0;
    const read = () => ({
      state: engine.getStats().state,
      selection: c.selection,
      target: c.getTarget('n2')?.id ?? null,
    });
    const updates: ReturnType<typeof read>[] = [];
    c.subscribe(() => updates.push(read()));
    lab.afterUpload = () => {
      if (trace.writes.length === writes) {
        delete lab.afterUpload;
        throw new Error('Last contour failed');
      }
    };
    engine.setScene(scene);
    return { updates, after: read(), selections };
  });
  expect(proof.after).toEqual({ state: 'failed', selection: [], target: null });
  expect(proof.updates).toEqual([proof.after]);
  expect(proof.selections).toMatchObject([{ previous: ['n2'], next: [], source: 'scene' }]);
});

test('releases superseded scene buffers while WebGL is still lost', async ({ page }) => {
  await placementPage(page);
  const proof = await page.evaluateHandle(async () => {
    const { engine, canvas, gl, ticks } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    const lost = new Promise((resolve) =>
      canvas.addEventListener('webglcontextlost', resolve, { once: true }),
    );
    const ext = gl.getExtension('WEBGL_lose_context')!;
    ext.loseContext();
    await lost;
    await ticks(2);
    const buffers: WeakRef<ArrayBuffer>[] = [];
    for (let i = 0; i < 8; i++) {
      const next = structuredClone(scene);
      buffers.push(new WeakRef(next.chunks[0]!.nodes.entityIndex.buffer));
      engine.setScene(next, { placement: options });
      engine.interaction.select(i % 2 ? 'n1' : 'n0');
    }
    return { buffers, frame: engine.getStats().frameId, restore: () => ext.restoreContext() };
  });
  const session = await page.context().newCDPSession(page);
  await session.send('HeapProfiler.collectGarbage');
  await session.detach();
  const { live, frame } = await proof.evaluate(({ buffers, restore, frame }) => {
    const live = buffers.flatMap((ref, i) => (ref.deref() ? [i] : []));
    restore();
    return { live, frame };
  });
  expect(live).toEqual([7]);
  await startFrames(page, frame);
  expect(await page.evaluate(() => window.runtimeLab.engine.interaction.selection)).toEqual(['n1']);
});

test('a subscriber can reopen a different placement during WebGL restoration', async ({ page }) => {
  await placementPage(page);
  const result = await page.evaluateHandle(async (target) => {
    const lab = window.runtimeLab;
    const { engine, gl, canvas, step, ticks } = lab;
    const { scene, options } = window.placementLab;
    engine.placement!.move('n0', target);
    const initial = engine.placement!.save();
    const frame = step().frameId;
    const lost = new Promise((resolve) =>
      canvas.addEventListener('webglcontextlost', resolve, { once: true }),
    );
    const ext = gl.getExtension('WEBGL_lose_context')!;
    ext.loseContext();
    await lost;
    await ticks(2);
    const read = () => ({
      state: engine.getStats().state,
      v: engine.placement?.get('n0')?.slot.localV,
      minV: engine.interaction.getTarget('n0')?.bounds.minV,
    });
    const updates: ReturnType<typeof read>[] = [];
    const stop = engine.interaction.subscribe(() => {
      stop();
      updates.push(read());
      engine.setScene(scene, { placement: { ...options, baseKey: 'next' } });
    });
    lab.afterUpload = () => {
      delete lab.afterUpload;
      engine.setScene(scene, { placement: { ...options, initial } });
    };
    ext.restoreContext();
    return { frame, read, updates };
  }, destination);
  await startFrames(page, await result.evaluate(({ frame }) => frame));
  const proof = await result.evaluate(({ read, updates }) => ({ updates, after: read() }));
  expect(proof.updates).toEqual([{ state: 'ready', v: 19, minV: 19 }]);
  expect(proof.after).toEqual({ state: 'ready', v: 1, minV: 1 });
});

for (const action of ['clear', 'open'] as const) {
  test(`finishes reusing the scene before scheduling its new labels, then ${action}`, async ({
    page,
  }) => {
    await placementPage(page, { enabled: false });
    const result = await page.evaluate((action) => {
      const { engine, step } = window.runtimeLab;
      const { options, scene } = window.placementLab;
      engine.setEdgeHighlight('out');
      step();
      const request = window.requestAnimationFrame.bind(window);
      let before: string | null | undefined;
      window.requestAnimationFrame = (callback) => {
        window.requestAnimationFrame = request;
        const id = request(callback);
        before = engine.highlightedEdgeId;
        if (action === 'clear') {
          engine.setScene(null);
        } else {
          engine.setScene(scene, { routing: true, placement: options });
          engine.setEdgeHighlight('in');
        }
        return id;
      };
      engine.setScene(scene, {
        routing: true,
        labels: [{ kind: 'node', id: 'n0', text: 'Renamed', priority: 1 }],
      });
      step();
      return { before, after: engine.highlightedEdgeId, editor: !!engine.placement };
    }, action);
    expect(result).toEqual({
      before: null,
      after: action === 'clear' ? null : 'in',
      editor: action === 'open',
    });
  });
}

for (const action of ['replace', 'clear'] as const) {
  test(`drops an outstanding click if its last presentation check can ${action} the scene`, async ({
    page,
  }) => {
    await placementPage(page);
    await page.evaluate(
      ({ action, destination }) => {
        const { engine, gl, step } = window.runtimeLab;
        const { scene, options } = window.placementLab;
        if (!engine.placement!.move('n0', destination).ok) {
          throw new Error('Expected to move n0');
        }
        step();
        const stop = engine.interaction.subscribe(() => {
          if (engine.interaction.selection[0] !== 'n0') {
            return;
          }
          stop();
          const lost = gl.isContextLost.bind(gl);
          gl.isContextLost = () => {
            gl.isContextLost = lost;
            if (action === 'clear') {
              engine.setScene(null);
            } else {
              engine.setScene(scene, { placement: options });
            }
            return lost();
          };
        });
      },
      { action, destination },
    );
    const from = await point(page, 1.5, 19.5);
    await page.mouse.click(from.x, from.y);
    const result = await page.evaluate(() => {
      const { engine, step } = window.runtimeLab;
      step();
      return {
        v: engine.placement?.get('n0')?.slot.localV ?? null,
        clicks: window.placementLab.selections,
      };
    });
    expect(result).toEqual({ v: action === 'clear' ? null : 1, clicks: [] });
  });
}

for (const scenario of [
  'upload',
  'pack change during upload',
  'pack change during description',
  'final context check',
] as const) {
  test(`reports an initial description error and can reopen the editor after ${scenario}`, async ({
    page,
  }) => {
    await placementPage(page);
    const reopen = await page.evaluateHandle((scenario) => {
      const lab = window.runtimeLab;
      const { scene, options } = window.placementLab;
      lab.engine.dispose();
      const failure = new Error('Description failed');
      let uploading = false;
      const calls: boolean[] = [];
      const engine = lab.mount({
        scene,
        placement: options,
        accessibility: {
          describeTarget(target) {
            calls.push(uploading);
            if (target.id === 'n0') {
              if (scenario === 'pack change during description') {
                engine.setWorldPack(lab.api.Prisms);
              }
              throw failure;
            }
            return 'Custom ' + target.id;
          },
        },
      });
      const name = () =>
        lab.host.querySelector('[role=treeitem][aria-label]')?.getAttribute('aria-label');
      return () => {
        engine.setScene(null);
        let during;
        function focus() {
          uploading = true;
          try {
            engine.interaction.setFocus('n0');
            if (scenario === 'pack change during upload') {
              engine.setWorldPack(lab.api.Prisms);
            }
            during = name();
          } finally {
            uploading = false;
          }
        }
        lab.afterUpload = () => {
          delete lab.afterUpload;
          if (scenario !== 'final context check') {
            focus();
            return;
          }
          // The renderer still checks for context loss after the last write.
          const { gl } = lab;
          const getError = gl.getError.bind(gl);
          gl.getError = () => {
            gl.getError = getError;
            const result = getError();
            const lost = gl.isContextLost.bind(gl);
            gl.isContextLost = () => {
              gl.isContextLost = lost;
              focus();
              return lost();
            };
            return result;
          };
        };
        let reported = false;
        try {
          engine.setScene(scene, { placement: options });
        } catch (error) {
          if (error !== failure) {
            throw error;
          }
          reported = true;
        }
        const failed = {
          state: engine.getStats().state,
          editor: !!engine.placement,
          trees: lab.host.querySelectorAll('[role=tree]').length,
        };
        engine.setScene(scene, { placement: options });
        lab.step();
        engine.interaction.setFocus('n1');
        return { reported, during, failed, name: name(), editor: !!engine.placement, calls };
      };
    }, scenario);
    await startFrames(page);
    expect(await reopen.evaluate((run) => run())).toEqual({
      reported: true,
      during: 'Node n0, in root',
      failed: { state: 'ready', editor: false, trees: 0 },
      name: 'Custom n1',
      editor: true,
      calls: [false, false],
    });
  });
}

test('a subscriber error after reopening leaves the committed placement undoable', async ({
  page,
}) => {
  await placementPage(page);
  const result = await page.evaluate((target) => {
    const lab = window.runtimeLab;
    const { engine } = lab;
    const { scene, options } = window.placementLab;
    const change = engine.placement!.move('n0', target);
    if (!change.ok) {
      throw new Error('Expected to move n0');
    }
    const initial = engine.placement!.save();
    lab.step();
    engine.setScene(null);
    const failure = new Error('Subscription failed');
    let reported = false;
    let observed;
    lab.afterUpload = () => {
      delete lab.afterUpload;
      const stop = engine.interaction.subscribe(() => {
        stop();
        observed = engine.placement!.get('n0')?.slot.localV;
        throw failure;
      });
      engine.interaction.setFocus('n0');
    };
    try {
      engine.setScene(scene, { placement: { ...options, initial } });
    } catch (error) {
      if (error !== failure) {
        throw error;
      }
      reported = true;
    }
    lab.step();
    const restored = engine.placement!.undo(change.transaction).ok;
    return { reported, observed, restored, v: engine.placement!.get('n0')?.slot.localV };
  }, destination);
  expect(result).toEqual({ reported: true, observed: 19, restored: true, v: 1 });
});
