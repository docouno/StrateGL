import { expect, test } from '@playwright/test';
import { runtimePage, startFrames } from './runtime-fixture.js';
import { summaryPage } from './runtime-summaries-fixture.js';

test.use({ deviceScaleFactor: 1.25 });

test('reads only the submitted camera, shape and preview clip in local CSS pixels', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  const first = await page.evaluate(() => {
    const lab = window.runtimeLab;
    const engine = lab.mount({ scene: lab.layout.packScene(lab.scene()), viewMode: 'plan' });
    engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 32 }, 0);
    return [engine.getPresentedCamera(), engine.pickPresented(1, 320, 210)];
  });
  expect(first).toEqual([null, null]);
  await startFrames(page);
  const values = await page.evaluate(() => {
    const { engine, step, trace, resetTrace } = window.runtimeLab;
    const view = engine.getPresentedCamera()!;
    const sameRef = engine.getPresentedCamera() === view;
    const { frameId } = view;
    function center() {
      return engine.pickPresented(frameId, 320, 210);
    }
    const invalid = [
      [0, 1, 1],
      [-1, 1, 1],
      [0.5, 1, 1],
      [2 ** 53, 1, 1],
      [frameId, NaN, 1],
      [frameId, 1, Infinity],
    ].map(([f, x, y]) => {
      try {
        engine.pickPresented(f!, x!, y!);
        return false;
      } catch (error) {
        return error instanceof RangeError;
      }
    });
    resetTrace();
    const before = engine.getStats();
    const hit = center();
    for (let i = 0; i < 100; i++) {
      engine.getPresentedCamera();
      center();
    }
    const passive = {
      before,
      after: engine.getStats(),
      requests: trace.requests,
      reads: trace.reads,
      writes: trace.writes.length,
      selection: engine.interaction.selection,
      focus: engine.interaction.focusedId,
      hover: engine.interaction.hoveredId,
    };
    const outside = [
      engine.pickPresented(frameId + 1, 320, 210),
      engine.pickPresented(frameId, -0.01, 0),
      engine.pickPresented(frameId, 0, -0.01),
      engine.pickPresented(frameId, 640, 0),
      engine.pickPresented(frameId, 0, 420),
    ];
    const empty = engine.pickPresented(frameId, 0, 0);
    engine.setPreviews([
      {
        key: 'demo',
        mode: 'plan',
        specimenId: engine.specimens[0]!.id,
        rectCss: { x: 320, y: 210, width: 80, height: 80 },
      },
    ]);
    engine.panBy(60, -20);
    engine.setTheme('light');
    engine.setViewMode('isometric');
    const pending = [
      engine.getPresentedCamera(),
      center(),
      engine.project(1.5, 1.5, 0, { x: 0, y: 0 }),
    ];
    const next = step().frameId;
    const clip = [
      engine.pickPresented(next, 320, 210),
      engine.pickPresented(next, 399.9, 289.9),
      engine.pickPresented(next, 400, 290),
    ];
    engine.setPreviews([]);
    const closing = engine.pickPresented(next, 320, 210);
    const open = engine.pickPresented(step().frameId, 320, 210);
    return {
      view,
      sameRef,
      frozen: Object.isFrozen(view),
      invalid,
      hit,
      passive,
      outside,
      empty,
      pending,
      stale: center(),
      clip,
      closing,
      open,
      next: engine.getPresentedCamera(),
    };
  });
  expect(values.view).toEqual({
    mode: 'plan',
    widthCss: 640,
    heightCss: 420,
    centerU: 1.5,
    centerV: 1.5,
    zoom: 32,
    frameId: 1,
  });
  expect(values.sameRef).toBe(true);
  expect(values.frozen).toBe(true);
  expect(values.invalid).toEqual(Array(6).fill(true));
  expect(values.outside).toEqual(Array(5).fill(null));
  expect(values.hit).toMatchObject({ kind: 'node', id: 'test-0', storage: 'snapshot' });
  expect(values.passive).toMatchObject({
    after: values.passive.before,
    requests: 0,
    reads: 0,
    writes: 0,
    selection: [],
    focus: null,
    hover: null,
  });
  expect(values.empty).toMatchObject({ kind: 'background' });
  expect(values.pending).toEqual([
    values.view,
    values.hit,
    expect.not.objectContaining({ x: 320, y: 210 }),
  ]);
  expect(values.stale).toBeNull();
  expect(values.next?.mode).toBe('isometric');
  expect(values.clip).toEqual([null, null, expect.any(Object)]);
  expect(values.closing).toBeNull();
  expect(values.open).not.toBeNull();
});

test('exposes the active summary despite an earlier focus listener moving the camera', async ({
  page,
}) => {
  await summaryPage(page, { manual: true, mode: 'plan', center: 'n1', pitch: 12 });
  const result = await page.evaluate(() => {
    const { engine, step, api } = window.runtimeLab;
    const { interaction } = engine;
    interaction.setFocus('n1');
    step();
    engine.setReducedMotion(true);
    window.summaryLab.observeFocus = () => engine.panBy(60, -20);
    const submitted: unknown[] = [];
    window.summaryLab.observe = (id) => {
      const view = engine.getPresentedCamera()!;
      const shown = api.createViewportCamera(view);
      const project = (u: number) => shown.project(u, 19.5, 0, { x: 0, y: 0 });
      const p = project(6.5),
        peak = project(4.5);
      submitted.push({
        id,
        view,
        point: p,
        current: window.summaryLab.point('n1'),
        resident: interaction.getTarget('n1')?.id,
        hit: engine.pickPresented(id, p.x, p.y),
        peak: engine.pickPresented(id, peak.x, peak.y),
      });
    };
    window.summaryLab.pose(2.4, 'n1');
    const { frameId } = step();
    return { frameId, submitted };
  });
  expect(result.submitted).toMatchObject([
    {
      id: result.frameId,
      view: { frameId: result.frameId, mode: 'plan' },
      point: { x: 320, y: 210 },
      current: { x: 380, y: 190 },
      resident: 'n1',
      hit: { kind: 'container', id: 'A1' },
      peak: { kind: 'node', id: 'n0' },
    },
  ]);
  await page.mouse.click(320, 210);
  expect(await page.evaluate(() => window.summaryLab.events.selection.at(-1)?.hit)).toMatchObject({
    kind: 'container',
    id: 'A1',
  });
});

test('withdraws reads during shape edits, resize, scene changes, hidden layout and disposal', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.mount({ scene: lab.layout.packScene(lab.scene()) });
  });
  await startFrames(page);
  const results = await page.evaluate(() => {
    const { engine, step, host } = window.runtimeLab;
    function read() {
      return [
        engine.getPresentedCamera(),
        engine.pickPresented(engine.getStats().frameId, 320, 210),
      ];
    }
    const answers = [];
    engine.patchAttribute('test-1', 'metric', 1);
    answers.push(read());
    step();
    engine.setWorldPack(window.runtimeLab.pack());
    answers.push(read());
    step();
    host.style.width = '640.5px';
    answers.push(read());
    return { answers, frame: engine.getStats().frameId };
  });
  expect(results.answers).toEqual(Array(3).fill([null, null]));
  await startFrames(page, results.frame);
  const replaced = await page.evaluate(async () => {
    const { engine, layout, scene, step, host, ticks, gl } = window.runtimeLab;
    const shown = engine.getPresentedCamera()!;
    host.style.contentVisibility = 'hidden';
    const skipped = [engine.getPresentedCamera(), engine.pickPresented(shown.frameId, 320, 210)];
    host.style.contentVisibility = '';
    await ticks(4);
    const revealed = engine.getPresentedCamera();

    const parent = host.parentElement!;
    host.remove();
    const detached = [engine.getPresentedCamera(), engine.pickPresented(shown.frameId, 320, 210)];
    parent.append(host);
    await ticks(4);
    const reattached = engine.getPresentedCamera();

    engine.setScene(layout.packScene(scene()));
    const pending = engine.getPresentedCamera();
    step();
    const current = engine.getPresentedCamera()!;

    gl.getExtension('WEBGL_lose_context')!.loseContext();
    const lost = [engine.getPresentedCamera(), engine.pickPresented(current.frameId, 320, 210)];

    engine.setScene(null);
    const gone = engine.getPresentedCamera();
    engine.dispose();
    return {
      shown,
      skipped,
      revealed,
      detached,
      reattached,
      pending,
      current,
      lost,
      gone,
      disposed: [engine.getPresentedCamera(), engine.pickPresented(1, 0, 0)],
    };
  });
  expect(replaced).toMatchObject({
    shown: { widthCss: 640.5 },
    skipped: [null, null],
    revealed: { widthCss: 640.5 },
    detached: [null, null],
    reattached: { widthCss: 640.5 },
    pending: null,
    current: { widthCss: 640.5 },
    lost: [null, null],
    gone: null,
    disposed: [null, null],
  });
  expect(replaced.current.frameId).toBeGreaterThan(replaced.shown.frameId);
});

test('supports wrapped WebGL2 contexts without illegal invocation errors', async ({ page }) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const desc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getContext')!;
    const original = desc.value as (
      this: HTMLCanvasElement,
      type: string,
      options?: unknown,
    ) => RenderingContext | null;
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value(this: HTMLCanvasElement, type: string, options?: unknown) {
        const ctx = original.call(this, type, options);
        if (type !== 'webgl2' || !ctx) {
          return ctx;
        }
        return new Proxy(ctx, {
          get(target, prop) {
            const value: unknown = Reflect.get(target, prop, target);
            return typeof value === 'function'
              ? (value as (...args: unknown[]) => unknown).bind(target)
              : value;
          },
        });
      },
    });
    const { mount, layout, scene } = window.runtimeLab;
    const engine = mount({ scene: layout.packScene(scene()), viewMode: 'plan' });
    engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 32 }, 0);
  });
  await startFrames(page);
  const result = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const view = engine.getPresentedCamera();
    const hit = view ? engine.pickPresented(view.frameId, 320, 210) : null;
    return { view, hit };
  });
  expect(result.view).toMatchObject({ mode: 'plan', widthCss: 640, heightCss: 420, frameId: 1 });
  expect(result.hit).toMatchObject({ kind: 'node', id: 'test-0' });
});

test('rejects presented reads when a wrapped isContextLost mutates the engine', async ({
  page,
}) => {
  for (const mutation of ['clear', 'dispose', 'patch'] as const) {
    await runtimePage(page, { manual: true });
    await page.evaluate(() => {
      const { mount, layout, scene, pack } = window.runtimeLab;
      const engine = mount({
        scene: layout.packScene(scene()),
        worldPack: pack(),
        viewMode: 'isometric',
        lod: { maxInstances: 64 },
      });
      engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 128 }, 0);
    });
    await startFrames(page);
    const result = await page.evaluate((mutation) => {
      const { engine, gl } = window.runtimeLab;
      const view = engine.getPresentedCamera()!;
      const point = engine.project(1.5, 1.5, 0.5, { x: 0, y: 0 });
      const orig = gl.isContextLost.bind(gl);
      let fired = false;
      gl.isContextLost = () => {
        gl.isContextLost = orig;
        fired = true;
        if (mutation === 'clear') {
          engine.setScene(null);
        } else if (mutation === 'dispose') {
          engine.dispose();
        } else {
          engine.patchAttribute('test-0', 'metric', 1);
        }
        return false;
      };
      const hit = engine.pickPresented(view.frameId, point.x, point.y);
      const after = engine.getPresentedCamera();
      return { fired, hit, after };
    }, mutation);
    expect(result, mutation).toEqual({ fired: true, hit: null, after: null });
  }
});

test('rejects isometric pickPresented when an attribute getter mutates the engine', async ({
  page,
}) => {
  for (const mutation of ['patch', 'clear', 'dispose', 'loss'] as const) {
    await runtimePage(page, { manual: true });
    await page.evaluate(() => {
      const { mount, layout, scene, pack } = window.runtimeLab;
      const snapshot = layout.packScene(scene());
      const engine = mount({ scene: snapshot, worldPack: pack(), viewMode: 'isometric' });
      engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 128 }, 0);
      (window as unknown as { activeSnapshot: typeof snapshot }).activeSnapshot = snapshot;
    });
    await startFrames(page);
    const result = await page.evaluate((mutation) => {
      const { engine, gl } = window.runtimeLab;
      const snapshot = (
        window as unknown as {
          activeSnapshot: ReturnType<typeof window.runtimeLab.layout.packScene>;
        }
      ).activeSnapshot;
      const view = engine.getPresentedCamera()!;
      const point = engine.project(1.5, 1.5, 0.5, { x: 0, y: 0 });
      const before = engine.pickPresented(view.frameId, point.x, point.y);
      const node = snapshot.nodes[0]!;
      const original = Object.getOwnPropertyDescriptor(node, 'attributes')!;
      const savedAttributes = node.attributes;
      let fired = false;
      Object.defineProperty(node, 'attributes', {
        configurable: true,
        get() {
          Object.defineProperty(node, 'attributes', original);
          fired = true;
          if (mutation === 'patch') {
            engine.patchAttribute('test-0', 'metric', 1);
          } else if (mutation === 'clear') {
            engine.setScene(null);
          } else if (mutation === 'dispose') {
            engine.dispose();
          } else {
            gl.getExtension('WEBGL_lose_context')!.loseContext();
          }
          return savedAttributes;
        },
      });
      const hit = engine.pickPresented(view.frameId, point.x, point.y);
      const after = engine.getPresentedCamera();
      return { before, fired, hit, after };
    }, mutation);
    expect(result.before, mutation).toMatchObject({ kind: 'node', id: 'test-0' });
    expect(result.fired, mutation).toBe(true);
    expect(result.hit, mutation).toBeNull();
    expect(result.after, mutation).toBeNull();
  }
});

test('skips layout measurement when pickPresented rejects out-of-bounds or clipped points', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const { mount, layout, scene } = window.runtimeLab;
    const engine = mount({ scene: layout.packScene(scene()), viewMode: 'plan' });
    engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 32 }, 0);
    engine.setPreviews([
      {
        key: 'clip',
        mode: 'plan',
        specimenId: engine.specimens[0]!.id,
        rectCss: { x: 100, y: 100, width: 80, height: 80 },
      },
    ]);
  });
  await startFrames(page);
  const result = await page.evaluate(() => {
    const { engine, host } = window.runtimeLab;
    const { frameId } = engine.getPresentedCamera()!;
    const unit = host.querySelector('svg rect')!;
    const check = unit.checkVisibility.bind(unit);
    let checks = 0;
    unit.checkVisibility = (options) => {
      checks++;
      return check(options);
    };
    const early = [
      engine.pickPresented(frameId + 1, 320, 210),
      engine.pickPresented(frameId, -1, 10),
      engine.pickPresented(frameId, 640, 10),
      engine.pickPresented(frameId, 120, 120),
    ];
    const earlyChecks = checks;
    const inside = engine.pickPresented(frameId, 320, 210);
    const insideChecks = checks;
    unit.checkVisibility = check;
    return { early, earlyChecks, inside, insideChecks };
  });
  expect(result.early).toEqual([null, null, null, null]);
  expect(result.earlyChecks).toBe(0);
  expect(result.inside).toMatchObject({ kind: 'node', id: 'test-0' });
  expect(result.insideChecks).toBe(1);
});

test('keeps the drawing area independent of page styles for SVG shapes', async ({ page }) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const { mount, layout, scene } = window.runtimeLab;
    const engine = mount({ scene: layout.packScene(scene()), viewMode: 'plan' });
    engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 32 }, 0);
  });
  await startFrames(page);
  const live = await page.evaluate(async () => {
    const { engine, host, ticks } = window.runtimeLab;
    const frame = engine.getPresentedCamera()!;
    const prototype = ResizeObserver.prototype;
    const observe = Object.getOwnPropertyDescriptor(prototype, 'observe')!;
    let registrations = 0;
    prototype.observe = function (element, options) {
      if (host.contains(element)) {
        registrations++;
      }
      Reflect.apply(observe.value as ResizeObserver['observe'], this, [element, options]);
    };
    const style = document.createElement('style');
    style.textContent =
      'svg rect { display: none } svg[aria-hidden], svg svg { content-visibility: hidden !important }';
    document.head.append(style);
    const hit = engine.pickPresented(frame.frameId, 320, 210);
    await ticks(6);
    Object.defineProperty(prototype, 'observe', observe);
    return { hit, registrations, view: engine.getPresentedCamera(), frame };
  });
  expect(live.registrations).toBe(0);
  expect(live.view).toEqual(live.frame);
  expect(live.hit).toMatchObject({ kind: 'node', id: 'test-0' });

  await page.evaluate(() => {
    const { engine, mount, layout, scene } = window.runtimeLab;
    engine.dispose();
    mount({ scene: layout.packScene(scene()), viewMode: 'plan' }).flyTo(
      { centerU: 1.5, centerV: 1.5, zoom: 32 },
      0,
    );
  });
  await startFrames(page);
  const fresh = await page.evaluate(() => window.runtimeLab.engine.getPresentedCamera());
  expect(fresh).toEqual(live.frame);
  await page.mouse.click(320, 210);
  expect(await page.evaluate(() => window.runtimeLab.engine.interaction.selection)).toEqual([
    'test-0',
  ]);
});

test('withdraws the frame before removing font listeners on disposal', async ({ page }) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const { mount, layout, scene } = window.runtimeLab;
    const engine = mount({ scene: layout.packScene(scene()), viewMode: 'plan' });
    engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 32 }, 0);
  });
  await startFrames(page);
  const result = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    engine.setLabels([{ kind: 'node', id: 'test-0', text: 'Gate 京', priority: 2 }]);
    const { frameId } = step();
    const read = () => ({
      frame: engine.getPresentedCamera()?.frameId ?? null,
      hit: engine.pickPresented(frameId, 320, 210)?.kind ?? null,
    });
    const before = read();
    const during: ReturnType<typeof read>[] = [];
    const remove = document.fonts.removeEventListener.bind(document.fonts);
    document.fonts.removeEventListener = new Proxy(remove, {
      apply(target, receiver, args) {
        Reflect.apply(target, receiver, args);
        during.push(read());
      },
    });
    engine.dispose();
    Reflect.deleteProperty(document.fonts, 'removeEventListener');
    return { before, during, after: read(), frameId };
  });
  expect(result.before).toEqual({ frame: result.frameId, hit: 'node' });
  expect(result.during.length).toBeGreaterThan(0);
  for (const value of [...result.during, result.after]) {
    expect(value).toEqual({ frame: null, hit: null });
  }
});

test('keeps local presented picking passive as unrelated direct data grows from 100 to 10,000', async ({
  page,
}) => {
  for (const mode of ['plan', 'isometric'] as const) {
    const results = [];
    for (const nodeCount of [100, 10_000]) {
      await runtimePage(page, { manual: true });
      await page.evaluate(
        ({ mode, nodeCount }) => {
          const { host, layout, mount } = window.runtimeLab;
          host.style.width = '384px';
          host.style.height = '144px';
          const snapshot = layout.packScene(layout.buildFlatScene({ nodeCount, seed: 0 }));
          const engine = mount({ scene: snapshot, viewMode: mode });
          engine.flyTo({ centerU: 6.5, centerV: 1.5, zoom: mode === 'plan' ? 32 : 64 }, 0);
        },
        { mode, nodeCount },
      );
      await startFrames(page);
      const reading = await page.evaluate(() => {
        const { engine, api, trace, resetTrace } = window.runtimeLab;
        const view = engine.getPresentedCamera()!;
        const camera = api.createViewportCamera(view);
        const world = api.compileWorldPack(api.Prisms);
        resetTrace();
        const hits = ['node-1', 'node-2'].map((id) => {
          const target = engine.interaction.getTarget(id)!;
          const u = (target.bounds.minU + target.bounds.maxU) / 2;
          const v = (target.bounds.minV + target.bounds.maxV) / 2;
          let z = 0;
          if (view.mode === 'isometric') {
            const { silhouette } = world.resolve({
              source: {
                type: 'node',
                footprint: [
                  target.bounds.maxU - target.bounds.minU,
                  target.bounds.maxV - target.bounds.minV,
                ],
                heightEnvelope: target.bounds.maxHeightZ - target.bounds.minZ,
              },
              view: { mode: 'isometric' },
              detail: 'full',
            });
            z =
              target.bounds.minZ +
              (silhouette.type === 'boxes'
                ? Math.max(...silhouette.boxes.map((b) => b.max[2]))
                : 0);
          }
          const point = camera.project(u, v, z, { x: 0, y: 0 });
          return engine.pickPresented(view.frameId, point.x, point.y);
        });
        return {
          ids: hits.map((h) => (h?.kind === 'node' ? h.id : null)),
          requests: trace.requests,
          reads: trace.reads,
          writes: trace.writes.length,
        };
      });
      results.push(reading);
    }
    expect(results, mode).toEqual([
      { ids: ['node-1', 'node-2'], requests: 0, reads: 0, writes: 0 },
      { ids: ['node-1', 'node-2'], requests: 0, reads: 0, writes: 0 },
    ]);
  }
});

test('matches adaptive overview picking in both orders across 100 and 10,000 nested containers', async ({
  page,
}) => {
  for (const depth of [100, 10_000]) {
    for (const order of ['api-first', 'pointer-first'] as const) {
      await runtimePage(page, { manual: true });
      await page.evaluate((depth) => {
        const { host, layout, mount } = window.runtimeLab;
        host.style.width = '64px';
        host.style.height = '64px';
        const containers = Array.from({ length: depth }, (_, i) => ({
          id: 'c-' + i,
          parentId: i === 0 ? null : 'c-' + (i - 1),
        }));
        const placed = layout.layoutGraph(
          {
            containers,
            nodes: [{ id: 'leaf', containerId: 'c-' + (depth - 1) }],
            landmarks: [],
            edges: [],
          },
          { minFreeSlots: 0, reserveRatio: 0 },
        );
        const snapshot = layout.packScene(placed);
        const root = snapshot.fragments[0]!;
        const engine = mount({
          scene: snapshot,
          viewMode: 'plan',
          lod: { maxInstances: 64 },
        });
        engine.flyTo(
          {
            centerU: root.u + root.spanU / 2,
            centerV: root.v + root.spanV / 2,
            zoom: 1,
          },
          0,
        );
      }, depth);
      await startFrames(page);
      const before = await page.evaluate(() => {
        const { engine, resetTrace } = window.runtimeLab;
        resetTrace();
        return engine.getStats().detail;
      });
      expect(before, `${depth} ${order}`).toBe('summary');
      if (order === 'api-first') {
        const apiHit = await page.evaluate(() => {
          const { engine, trace } = window.runtimeLab;
          const view = engine.getPresentedCamera()!;
          const hit = engine.pickPresented(view.frameId, 32, 32);
          return {
            hit,
            requests: trace.requests,
            reads: trace.reads,
            writes: trace.writes.length,
          };
        });
        expect(apiHit).toMatchObject({
          hit: { kind: 'node', id: 'leaf' },
          requests: 0,
          reads: 0,
          writes: 0,
        });
        await page.mouse.click(32, 32);
        const pointerSel = await page.evaluate(
          () => window.runtimeLab.engine.interaction.selection,
        );
        expect(pointerSel).toEqual(['leaf']);
      } else {
        await page.mouse.click(32, 32);
        const result = await page.evaluate(() => {
          const { engine, trace, resetTrace } = window.runtimeLab;
          const pointerSel = engine.interaction.selection;
          resetTrace();
          const view = engine.getPresentedCamera()!;
          const hit = engine.pickPresented(view.frameId, 32, 32);
          return {
            pointerSel,
            hit,
            requests: trace.requests,
            reads: trace.reads,
            writes: trace.writes.length,
          };
        });
        expect(result).toMatchObject({
          pointerSel: ['leaf'],
          hit: { kind: 'node', id: 'leaf' },
          requests: 0,
          reads: 0,
          writes: 0,
        });
      }
    }
  }
});
