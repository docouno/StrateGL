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

test('withdraws reads during shape edits, resize and reentrant replacement with reused IDs', async ({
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
  const replaced = await page.evaluate(() => {
    const { engine, layout, scene, step, gl, host } = window.runtimeLab;
    const shown = engine.getPresentedCamera();
    const native = gl.isContextLost.bind(gl);
    gl.isContextLost = () => {
      gl.isContextLost = native;
      engine.setScene(layout.packScene(scene()));
      return false;
    };
    const stale = engine.pickPresented(shown!.frameId, 320, 210);
    const pending = engine.getPresentedCamera();
    step();
    const current = engine.getPresentedCamera();
    const probe = host.querySelector('svg')!;
    const check = probe.checkVisibility.bind(probe);
    probe.checkVisibility = () => {
      probe.checkVisibility = check;
      engine.setScene(null);
      return true;
    };
    const gone = engine.getPresentedCamera();
    engine.dispose();
    return {
      shown,
      stale,
      pending,
      current,
      gone,
      disposed: [engine.getPresentedCamera(), engine.pickPresented(1, 0, 0)],
    };
  });
  expect(replaced).toMatchObject({
    shown: { widthCss: 640.5 },
    stale: null,
    pending: null,
    current: { widthCss: 640.5 },
    gone: null,
    disposed: [null, null],
  });
  expect(replaced.current!.frameId).toBeGreaterThan(replaced.shown!.frameId);
});

test('rejects shape changes and device loss during surface measurement', async ({ page }) => {
  await runtimePage(page, { manual: true });
  const probe = await page.evaluateHandle(() => {
    const { mount, layout, scene, pack, host } = window.runtimeLab;
    const engine = mount({
      scene: layout.packScene(scene()),
      worldPack: pack(),
      viewMode: 'isometric',
    });
    engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 128 }, 0);
    return () => {
      const { gl, step } = window.runtimeLab;
      const { frameId } = engine.getPresentedCamera()!;
      const { x, y } = engine.project(1.5, 1.5, 2.1, { x: 0, y: 0 });
      const before = engine.pickPresented(frameId, x, y);
      const surface = host.querySelector('[role=application]')!;
      const check = surface.checkVisibility.bind(surface);
      function onMeasurement(change: () => void) {
        surface.checkVisibility = (options) => {
          surface.checkVisibility = check;
          const visible = check(options);
          change();
          return visible;
        };
      }
      onMeasurement(() => engine.patchAttribute('test-0', 'metric', 1));
      const duringEdit = engine.pickPresented(frameId, x, y);
      const after = engine.pickPresented(step().frameId, x, y);
      const extension = gl.getExtension('WEBGL_lose_context')!;
      onMeasurement(() => extension.loseContext());
      const duringLoss = engine.getPresentedCamera();
      return { before, duringEdit, after, duringLoss, lost: gl.isContextLost() };
    };
  });
  await startFrames(page);
  expect(await probe.evaluate((read) => read())).toMatchObject({
    before: { kind: 'background' },
    duringEdit: null,
    after: { id: 'test-0', kind: 'node' },
    duringLoss: null,
    lost: true,
  });
});

for (const width of [640, 640.25]) {
  test(`releases device instrumentation installed during asynchronous setup at ${width}px`, async ({
    page,
  }) => {
    await runtimePage(page);
    const observed = await page.evaluate(async (width) => {
      const { mountAsync } = await import('strategl/start');
      const { host, layout, scene, contexts } = window.runtimeLab;
      host.style.width = width + 'px';
      let posted!: (frameId: number) => void;
      const first = new Promise<number>((resolve) => {
        posted = resolve;
      });
      const pending = mountAsync(host, {
        scene: layout.packScene(scene()),
        viewMode: 'plan',
        onFrame: posted,
      });
      const prepared = contexts.size;
      const platform = WebGL2RenderingContext.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(platform, 'isContextLost')!;
      const query = descriptor.value as WebGL2RenderingContext['isContextLost'];
      let detached = false;
      function trace(this: WebGL2RenderingContext) {
        if (detached) {
          host.style.width = '140px';
        }
        return query.call(this);
      }
      platform.isContextLost = trace;
      for (const gl of contexts) {
        gl.isContextLost = trace;
      }
      const engine = await pending;
      for (const gl of contexts) {
        Reflect.deleteProperty(gl, 'isContextLost');
      }
      Object.defineProperty(platform, 'isContextLost', descriptor);
      detached = true;
      engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 32 }, 0);
      await first;
      const frame = engine.getStats().frameId;
      const view = engine.getPresentedCamera();
      const hit = engine.pickPresented(frame, 320, 210);
      const actual = host.getBoundingClientRect().width;
      engine.dispose();
      return { view, hit, actual, prepared, frame };
    }, width);
    expect(observed.prepared).toBe(width === 640 ? 1 : 0);
    expect(observed.actual).toBe(width);
    expect(observed.view).toMatchObject({ widthCss: width, frameId: observed.frame });
    expect(observed.hit).toMatchObject({ kind: 'node', id: 'test-0' });
  });
}

test.describe('live size measurement', () => {
  test.beforeEach(async ({ page }) => {
    await runtimePage(page, { manual: true });
    await page.evaluate(() => {
      const { mount, layout, scene } = window.runtimeLab;
      const engine = mount({ scene: layout.packScene(scene()), viewMode: 'plan' });
      engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 32 }, 0);
    });
    await startFrames(page);
  });

  test('reads both axes and zoom without intervening instance callbacks', async ({ page }) => {
    const live = await page.evaluate(() => {
      const { engine, host } = window.runtimeLab;
      const { frameId } = engine.getPresentedCamera()!;
      const sensor = host.querySelector('svg')!;
      const surface = sensor.parentElement!;
      let calls = 0;
      function intercept(value: number) {
        return () => {
          calls++;
          host.style.width = '140px';
          return value;
        };
      }
      for (const length of [sensor.width.baseVal, sensor.height.baseVal]) {
        Object.defineProperty(length, 'value', { get: intercept(length.value) });
      }
      Object.defineProperty(surface, 'offsetWidth', { get: intercept(surface.offsetWidth) });
      Object.defineProperty(surface, 'currentCSSZoom', { get: intercept(surface.currentCSSZoom) });
      const view = engine.getPresentedCamera();
      const hit = engine.pickPresented(frameId, 320, 210);
      host.style.width = '140px';
      const stale = engine.getPresentedCamera();
      return { view, hit, calls, stale };
    });
    expect(live).toMatchObject({
      view: { widthCss: 640, heightCss: 420 },
      hit: { kind: 'node', id: 'test-0' },
      calls: 0,
      stale: null,
    });
  });

  test('keeps the drawing area independent of page styles for SVG shapes', async ({ page }) => {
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

    // The first measurement establishes the SVG coordinate basis.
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

  test('measures a stable view once without reentering host hooks at the end', async ({ page }) => {
    const result = await page.evaluate(() => {
      const { engine, gl, host } = window.runtimeLab;
      const frame = engine.getPresentedCamera()!;
      const sensor = host.querySelector('svg')!;
      const check = sensor.checkVisibility.bind(sensor);
      let measurements = 0;
      sensor.checkVisibility = (options) => {
        measurements++;
        return check(options);
      };
      // The final visibility check must not call a wrapper that hides
      // the map after obtaining its answer.
      const unit = sensor.querySelector('rect')!;
      const original = unit.checkVisibility.bind(unit);
      unit.checkVisibility = (options) => {
        const visible = original(options);
        host.style.contentVisibility = 'hidden';
        return visible;
      };
      // Reading a buffer dimension can itself cause a host resize, even
      // when the instrumentation returns the actual WebGL value.
      for (const key of ['drawingBufferWidth', 'drawingBufferHeight'] as const) {
        Object.defineProperty(gl, key, {
          configurable: true,
          get() {
            host.style.width = '0px';
            return Reflect.get(WebGL2RenderingContext.prototype, key, gl);
          },
        });
      }
      const hit = engine.pickPresented(frame.frameId, 320, 210);
      const afterHit = measurements;
      const view = engine.getPresentedCamera();
      sensor.checkVisibility = check;
      Reflect.deleteProperty(unit, 'checkVisibility');
      Reflect.deleteProperty(gl, 'drawingBufferWidth');
      Reflect.deleteProperty(gl, 'drawingBufferHeight');
      return {
        frame,
        view,
        hit,
        visible: check(),
        width: host.clientWidth,
        afterHit,
        measurements,
      };
    });
    expect(result.afterHit).toBe(1);
    expect(result.visible).toBe(true);
    expect(result.measurements).toBe(2);
    expect(result.width).toBe(640);
    expect(result.view).toEqual(result.frame);
    expect(result.hit).toMatchObject({ kind: 'node', id: 'test-0' });
  });

  test('withdraws the frame before removing font listeners on disposal', async ({ page }) => {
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

  for (const read of ['camera', 'pick']) {
    test(`withdraws the ${read} until a late layout change has been measured`, async ({ page }) => {
      const results = await page.evaluate(async (read) => {
        const { engine, host, ticks } = window.runtimeLab;
        const sensor = host.querySelector('svg')!;
        const frame = engine.getPresentedCamera()!;
        const answers = [];
        for (const element of [sensor, sensor.parentElement!]) {
          const check = element.checkVisibility.bind(element);
          for (const [box, property] of [
            [host, 'width'],
            [host, 'height'],
            [host, 'contentVisibility'],
            [host.parentElement!, 'contentVisibility'],
            [sensor.parentElement!, 'contentVisibility'],
          ] as const) {
            const previous = box.style[property];
            let checks = 0;
            element.checkVisibility = (options) => {
              const visible = check(options);
              checks++;
              // Skipped content can keep the last SVG lengths.
              box.style[property] = property === 'contentVisibility' ? 'hidden' : '600px';
              return visible;
            };
            const value =
              read === 'camera'
                ? engine.getPresentedCamera()
                : engine.pickPresented(frame.frameId, 320, 210);
            element.checkVisibility = check;
            box.style[property] = previous;
            const pending = engine.getPresentedCamera();
            await ticks(4);
            answers.push({ checks, value, pending, restored: engine.getPresentedCamera() });
          }
        }
        return { frame, answers };
      }, read);
      expect(results.answers).toEqual(
        Array(10).fill({ checks: 1, value: null, pending: null, restored: results.frame }),
      );
    });

    test(`withdraws the ${read} when the surface is detached during measurement`, async ({
      page,
    }) => {
      const results = await page.evaluate(async (read) => {
        const { engine, host, ticks } = window.runtimeLab;
        const frame = engine.getPresentedCamera()!;
        const surface = host.querySelector<HTMLElement>('[role=application]')!;
        const parent = host.parentElement!;
        const check = surface.checkVisibility.bind(surface);
        const answers = [];
        for (const dispose of [false, true]) {
          surface.checkVisibility = (options) => {
            surface.checkVisibility = check;
            const visible = check(options);
            if (dispose) {
              engine.dispose();
            } else {
              host.remove();
            }
            return visible;
          };
          answers.push(
            read === 'camera'
              ? engine.getPresentedCamera()
              : engine.pickPresented(frame.frameId, 320, 210),
          );
          if (!dispose) {
            parent.append(host);
            await ticks(4);
          }
        }
        return { answers, state: engine.getStats().state };
      }, read);
      expect(results).toEqual({ answers: [null, null], state: 'disposed' });
    });

    test(`withdraws the ${read} when the device check changes layout`, async ({ page }) => {
      const result = await page.evaluate((read) => {
        const { engine, gl, host, canvas } = window.runtimeLab;
        const { frameId } = engine.getPresentedCamera()!;
        const before = engine.pickPresented(frameId, 320, 210);
        const native = gl.isContextLost.bind(gl);
        gl.isContextLost = () => {
          gl.isContextLost = native;
          host.style.width = read === 'camera' ? '640.25px' : '140px';
          if (read === 'camera') {
            engine.flyToEntity('test-1', { durationMs: 0 });
          }
          return native();
        };
        const value =
          read === 'camera' ? engine.getPresentedCamera() : engine.pickPresented(frameId, 320, 210);
        return { before, value, width: canvas.getBoundingClientRect().width, frameId };
      }, read);
      expect(result.before).toMatchObject({ kind: 'node', id: 'test-0' });
      expect(result.width).toBe(read === 'camera' ? 640.25 : 140);
      expect(result.value).toBeNull();
      await startFrames(page, result.frameId);
      expect(
        await page.evaluate(() => window.runtimeLab.engine.getPresentedCamera()?.widthCss),
      ).toBe(result.width);
    });

    test(`withdraws the ${read} when the context is lost before the event`, async ({ page }) => {
      const result = await page.evaluate((read) => {
        const { engine, gl, host } = window.runtimeLab;
        const { frameId } = engine.getPresentedCamera()!;
        const before = engine.pickPresented(frameId, 320, 210);
        const sensor = host.querySelector('svg')!;
        const check = sensor.checkVisibility.bind(sensor);
        const extension = gl.getExtension('WEBGL_lose_context')!;
        sensor.checkVisibility = (options) => {
          sensor.checkVisibility = check;
          extension.loseContext();
          return check(options);
        };
        const value =
          read === 'camera' ? engine.getPresentedCamera() : engine.pickPresented(frameId, 320, 210);
        return { before, value, lost: gl.isContextLost(), state: engine.getStats().state };
      }, read);
      expect(result).toMatchObject({
        before: { id: 'test-0' },
        lost: true,
        state: 'ready',
        value: null,
      });
    });
  }

  for (const boundary of ['measurement', 'unobserve', 'deferred measurement']) {
    test(`does not rearm the sensor after disposal during ${boundary}`, async ({ page }) => {
      const result = await page.evaluate(async (boundary) => {
        const { engine, host, ticks } = window.runtimeLab;
        const sensor = host.querySelector('svg')!;
        const check = sensor.checkVisibility.bind(sensor);
        let observations = 0;
        let lateChecks = 0;
        function dispose() {
          sensor.checkVisibility = (options) => {
            lateChecks++;
            return check(options);
          };
          engine.dispose();
          ResizeObserver.prototype.observe = () => {
            observations++;
          };
        }
        function stop() {
          dispose();
          return check();
        }
        if (boundary === 'measurement') {
          sensor.checkVisibility = stop;
        } else if (boundary === 'unobserve') {
          const prototype = ResizeObserver.prototype;
          const original = Object.getOwnPropertyDescriptor(prototype, 'unobserve')!;
          prototype.unobserve = function (element) {
            Object.defineProperty(prototype, 'unobserve', original);
            this.unobserve(element);
            if (element === sensor) {
              dispose();
            }
          };
        }
        host.style.width = '620px';
        const value = engine.getPresentedCamera();
        if (boundary === 'deferred measurement') {
          sensor.checkVisibility = stop;
        }
        await ticks(2);
        return { value, state: engine.getStats().state, observations, lateChecks };
      }, boundary);
      expect(result).toEqual({ value: null, state: 'disposed', observations: 0, lateChecks: 0 });
    });
  }
});
