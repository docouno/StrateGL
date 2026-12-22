import { expect, test } from '@playwright/test';
import { checkErrors, placementPage, slot } from './placement-fixture.js';
import { startFrames } from './runtime-fixture.js';

test.afterEach(checkErrors);

const destination = slot(1, 19);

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
}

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
