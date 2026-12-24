import { expect, test } from '@playwright/test';
import { checkErrors, drag, placementPage, point, slot, step } from './placement-fixture.js';

test.afterEach(checkErrors);

test('retires both markers when replacing a scene during the first upload', async ({ page }) => {
  await placementPage(page);
  const start = await point(page, 1.5, 1.5);
  const prior = await point(page, 1.5, 19.5);
  const next = await point(page, 9.5, 19.5);
  await drag(page, start, prior);
  const replaced = await page.evaluate(() => {
    const lab = window.runtimeLab;
    const { scene, options } = window.placementLab;
    let called = false;
    lab.afterUpload = () => {
      delete lab.afterUpload;
      called = true;
      lab.engine.setScene(scene, { placement: options });
    };
    lab.step();
    return called;
  });
  expect(replaced).toBe(true);
  await page.mouse.up();
  const pixels = () =>
    page.evaluate(() => {
      const { engine, area, step } = window.runtimeLab;
      step();
      return [1.5, 9.5].map((u) => {
        const { x, y } = engine.project(u, 19.5, 0, { x: 0, y: 0 });
        return area(x - 16, y - 16, 32, 32);
      });
    });
  const base = await pixels();
  await drag(page, start, next);
  const shown = await pixels();
  expect(shown[0]).toEqual(base[0]);
  expect(shown[1]).not.toEqual(base[1]);
  await page.mouse.up();
  await step(page);
  expect(await page.evaluate(() => window.runtimeLab.engine.placement!.get('n0'))).toEqual({
    slot: slot(9, 19),
    pinned: true,
  });
});

for (const adaptive of [false, true]) {
  test(`keeps screen labels away from a clickable marker, adaptive=${adaptive}`, async ({
    page,
  }) => {
    await placementPage(page, { count: 4 });
    await page.evaluate((adaptive) => {
      const { engine, layout, step } = window.runtimeLab;
      const graph = layout.layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['a', 'b'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { reserveRatio: 0, minFreeSlots: 98 },
      );
      const placements = graph.scene.placements.map((row) =>
        row.entityId === 'b' ? { ...row, u: 9, v: 11 } : row,
      );
      const scene = layout.packScene({ ...graph, scene: { ...graph.scene, placements } });
      engine.setScene(scene, {
        placement: window.placementLab.options,
        ...(adaptive && { lod: { maxInstances: 18_000 } }),
        labels: [{ kind: 'node', id: 'b', text: 'Pier', priority: 1 }],
      });
      engine.setTheme('light');
      engine.flyTo({ centerU: 9.5, centerV: 9.5, zoom: 10 }, 0);
      step();
    }, adaptive);
    const target = await point(page, 9.5, 9.5);
    await page.mouse.move(target.x, target.y);
    const before = await page.evaluate(() => {
      const { engine, area, step, trace } = window.runtimeLab;
      step();
      const labels = trace.labelDraws.length;
      const pixels = area(311, 201, 18, 18);
      const begin = engine.placement!.begin('a');
      step();
      return { begin, labels, pixels };
    });
    expect(before.begin).toEqual({ ok: true });
    expect(before.labels).toBeGreaterThan(0);
    await page.mouse.move(target.x + 1, target.y);
    const proof = await page.evaluate((prior) => {
      const { engine, area, step } = window.runtimeLab;
      step();
      const drawn = area(311, 201, 18, 18);
      engine.setLabelsVisible(false);
      step();
      const reference = area(311, 201, 18, 18);
      engine.setLabelsVisible(true);
      step();
      return {
        covered: drawn.some((value, i) => value !== reference[i]),
        visible: drawn.some((value, i) => Math.abs(value - prior[i]!) > 20),
        preview: window.placementLab.previews.at(-1),
      };
    }, before.pixels);
    expect(proof).toMatchObject({
      covered: false,
      visible: true,
      preview: { reason: null, target: slot(9, 9) },
    });
    await page.mouse.click(target.x, target.y);
    const result = await page.evaluate(() => {
      const { engine, resetTrace, step, trace } = window.runtimeLab;
      resetTrace();
      step();
      return { place: engine.placement!.get('a'), labels: trace.labelDraws.length };
    });
    expect(result.place).toEqual({ slot: slot(9, 9), pinned: true });
    expect(result.labels).toBeGreaterThan(0);
  });
}

for (const adaptive of [false, true]) {
  test(`does not register a stale marker when visibility probing replaces the scene, adaptive=${adaptive}`, async ({
    page,
  }) => {
    await placementPage(page, { count: 4, adaptive });
    const base = await page.evaluate(() => {
      const { engine, area, step } = window.runtimeLab;
      step();
      return [1.5, 3.5].map((u) => {
        const { x, y } = engine.project(u, 1.5, 0, { x: 0, y: 0 });
        return area(x - 28, y - 28, 56, 56);
      });
    });
    const replaced = await page.evaluate((adaptive) => {
      const { engine, step } = window.runtimeLab;
      const { scene, options } = window.placementLab;
      const root = scene.fragments[0]!;
      let triggered = false;
      engine.placement!.begin('n0');
      const original = document.elementFromPoint.bind(document);
      document.elementFromPoint = (x: number, y: number) => {
        const hit = original(x, y);
        document.elementFromPoint = original;
        triggered = true;
        engine.setScene(null);
        engine.setScene(scene, {
          placement: options,
          routing: true,
          ...(adaptive && { lod: { maxInstances: 18_000 } }),
        });
        engine.flyTo({ centerU: root.spanU / 2, centerV: root.spanV / 2, zoom: 48 }, 0);
        return hit;
      };
      step();
      step();
      const begin = engine.placement!.begin('n1');
      step();
      return { triggered, begin };
    }, adaptive);
    expect(replaced).toEqual({ triggered: true, begin: { ok: true } });
    const shown = await page.evaluate(() => {
      const { engine, area } = window.runtimeLab;
      return [1.5, 3.5].map((u) => {
        const { x, y } = engine.project(u, 1.5, 0, { x: 0, y: 0 });
        return area(x - 28, y - 28, 56, 56);
      });
    });
    expect(shown[0]).toEqual(base[0]);
    expect(shown[1]).not.toEqual(base[1]);
  });

  test(`stops isometric probing when elementFromPoint releases and transfers the snapshot, adaptive=${adaptive}`, async ({
    page,
  }) => {
    await placementPage(page, { count: 4, mode: 'isometric', adaptive });
    const prepareResult = await page.evaluate(() => {
      const { engine, layout, step } = window.runtimeLab;
      const { scene } = window.placementLab;
      const began = engine.placement!.begin('n0');
      const original = document.elementFromPoint.bind(document);
      let transferred = false;
      document.elementFromPoint = (x: number, y: number) => {
        const hit = original(x, y);
        document.elementFromPoint = original;
        transferred = true;
        engine.setScene(null);
        structuredClone(scene, { transfer: layout.getTransferList(scene) });
        return hit;
      };
      step();
      return { began, transferred };
    });
    expect(prepareResult).toEqual({ began: { ok: true }, transferred: true });

    await placementPage(page, { count: 4, mode: 'isometric', adaptive });
    const beginResult = await page.evaluate(() => {
      const { engine, layout } = window.runtimeLab;
      const { scene } = window.placementLab;
      const original = document.elementFromPoint.bind(document);
      let transferred = false;
      document.elementFromPoint = (x: number, y: number) => {
        const hit = original(x, y);
        document.elementFromPoint = original;
        transferred = true;
        engine.setScene(null);
        structuredClone(scene, { transfer: layout.getTransferList(scene) });
        return hit;
      };
      const outer = engine.placement!.begin('n0');
      return { outer, transferred };
    });
    expect(beginResult).toEqual({ outer: { ok: false, reason: 'stale' }, transferred: true });
  });

  test(`preserves a nested begin started during elementFromPoint when the outer node is denied, adaptive=${adaptive}`, async ({
    page,
  }) => {
    await placementPage(page, { count: 4, adaptive });
    const base = await page.evaluate(() => {
      const { engine, area, step } = window.runtimeLab;
      step();
      return [1.5, 3.5].map((u) => {
        const { x, y } = engine.project(u, 1.5, 0, { x: 0, y: 0 });
        return area(x - 28, y - 28, 56, 56);
      });
    });
    const outcome = await page.evaluate(() => {
      const { engine, area, step } = window.runtimeLab;
      const { previews } = window.placementLab;
      const editor = engine.placement!;
      previews.length = 0;
      let inner: unknown = null;
      const original = document.elementFromPoint.bind(document);
      document.elementFromPoint = (x: number, y: number) => {
        const hit = original(x, y);
        document.elementFromPoint = original;
        inner = editor.begin('n1');
        return hit;
      };
      const outer = editor.begin('n2');
      step();
      const shown = [1.5, 3.5].map((u) => {
        const { x, y } = engine.project(u, 1.5, 0, { x: 0, y: 0 });
        return area(x - 28, y - 28, 56, 56);
      });
      const cancelled = editor.cancel();
      step();
      return {
        inner,
        outer,
        shown,
        cancelled,
        previewIds: previews.map((p) => (p ? `${p.nodeId}:${p.reason}` : null)),
      };
    });
    expect(outcome.inner).toEqual({ ok: true });
    expect(outcome.outer).toEqual({ ok: false, reason: 'unavailable' });
    expect(outcome.shown[0]).toEqual(base[0]);
    expect(outcome.shown[1]).not.toEqual(base[1]);
    expect(outcome.cancelled).toBe(true);
    expect(outcome.previewIds).toEqual(['n1:outside', 'n1:cancelled', null]);
  });

  test(`guards sample/prepareHover against setScene(null)+transfer and rechecks canStart after early and final canPick, adaptive=${adaptive}`, async ({
    page,
  }) => {
    // 1. elementFromPoint clearing and transferring the snapshot during armed pointermove must not throw.
    await placementPage(page, { count: 4, adaptive });
    const target = await point(page, 1.5, 3.5);
    await page.evaluate(() => {
      const { engine, layout, step } = window.runtimeLab;
      const { scene } = window.placementLab;
      const began = engine.placement!.begin('n0');
      if (!began.ok) {
        throw new Error('Expected begin(n0) to succeed');
      }
      step();
      let hookFired = false;
      let detachedBytes = -1;
      (
        window as unknown as {
          __sampleTransferState: () => { hookFired: boolean; detachedBytes: number };
        }
      ).__sampleTransferState = () => ({ hookFired, detachedBytes });
      const original = document.elementFromPoint.bind(document);
      document.elementFromPoint = (x: number, y: number) => {
        const hit = original(x, y);
        document.elementFromPoint = original;
        hookFired = true;
        engine.setScene(null);
        const list = layout.getTransferList(scene);
        structuredClone(scene, { transfer: list });
        detachedBytes = list[0]!.byteLength;
        return hit;
      };
    });
    await page.mouse.move(target.x, target.y);
    await step(page);
    expect(
      await page.evaluate(() =>
        (
          window as unknown as {
            __sampleTransferState: () => { hookFired: boolean; detachedBytes: number };
          }
        ).__sampleTransferState(),
      ),
    ).toEqual({ hookFired: true, detachedBytes: 0 });

    // 2. elementFromPoint clearing and transferring during prepareHover after a programmatic move must not throw.
    await placementPage(page, { count: 4, adaptive });
    const over = await point(page, 3.5, 1.5);
    await page.mouse.move(over.x, over.y);
    await step(page);
    const prepareTransfer = await page.evaluate(() => {
      const { engine, layout, step } = window.runtimeLab;
      const { scene } = window.placementLab;
      const moved = engine.placement!.move('n0', {
        explicitContainerId: 'root',
        localU: 1,
        localV: 3,
      });
      let hookFired = false;
      let detachedBytes = -1;
      const original = document.elementFromPoint.bind(document);
      document.elementFromPoint = (x: number, y: number) => {
        const hit = original(x, y);
        document.elementFromPoint = original;
        hookFired = true;
        engine.setScene(null);
        const list = layout.getTransferList(scene);
        structuredClone(scene, { transfer: list });
        detachedBytes = list[0]!.byteLength;
        return hit;
      };
      step();
      return { movedOk: moved.ok, hookFired, detachedBytes };
    });
    expect(prepareTransfer).toEqual({ movedOk: true, hookFired: true, detachedBytes: 0 });

    // 3. Reentrant begin('n1') and blur inside early and final gl.isContextLost() during begin('n0').
    await placementPage(page, { count: 4, adaptive });
    const glReentry = await page.evaluate((useAdaptive) => {
      const { engine, gl, step } = window.runtimeLab;
      const { scene, options } = window.placementLab;
      const surface = window.runtimeLab.canvas.parentElement!;
      const realLost = gl.isContextLost.bind(gl);
      let inner: unknown = null;
      let armed = false;
      engine.setScene(scene, {
        ...(useAdaptive && { lod: { maxInstances: 48_000 } }),
        placement: {
          ...options,
          canMove(id) {
            if (id === 'n0' && !armed) {
              armed = true;
              Object.defineProperty(gl, 'isContextLost', {
                configurable: true,
                value() {
                  Object.defineProperty(gl, 'isContextLost', { value: realLost });
                  inner = engine.placement!.begin('n1');
                  return realLost();
                },
              });
            }
            return true;
          },
        },
      });
      step();
      const outer = engine.placement!.begin('n0');
      const cancelledInner = engine.placement!.cancel();
      step();

      // Variant: focus lost inside initial canPick() (3rd gl.isContextLost) before startAttempt.
      surface.focus();
      let lostCalls = 0;
      let earlyBlurred = false;
      Object.defineProperty(gl, 'isContextLost', {
        configurable: true,
        value() {
          if (++lostCalls === 3) {
            Object.defineProperty(gl, 'isContextLost', { value: realLost });
            earlyBlurred = true;
            surface.blur();
          }
          return realLost();
        },
      });
      const earlyBlurOuter = engine.placement!.begin('n0');
      const earlyBlurActive = engine.placement!.cancel();
      Object.defineProperty(gl, 'isContextLost', { value: realLost });
      step();

      // Variant: focus lost to external button inside final gl.isContextLost().
      const external = document.createElement('button');
      external.textContent = 'ext';
      document.body.append(external);
      external.focus();
      let blurred = false;
      surface.addEventListener(
        'focus',
        () => {
          Object.defineProperty(gl, 'isContextLost', {
            configurable: true,
            value() {
              Object.defineProperty(gl, 'isContextLost', { value: realLost });
              blurred = true;
              external.focus();
              return realLost();
            },
          });
        },
        { once: true },
      );
      const blurOuter = engine.placement!.begin('n0');
      const blurActive = engine.placement!.cancel();
      external.remove();
      step();
      return {
        inner,
        outer,
        cancelledInner,
        earlyBlurred,
        earlyBlurOuter,
        earlyBlurActive,
        blurred,
        blurOuter,
        blurActive,
      };
    }, adaptive);
    expect(glReentry).toEqual({
      inner: { ok: true },
      outer: { ok: false, reason: 'unavailable' },
      cancelledInner: true,
      earlyBlurred: true,
      earlyBlurOuter: { ok: false, reason: 'unavailable' },
      earlyBlurActive: false,
      blurred: true,
      blurOuter: { ok: false, reason: 'unavailable' },
      blurActive: false,
    });
  });
}
