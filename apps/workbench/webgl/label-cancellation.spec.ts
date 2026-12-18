import { expect, test, type Page } from '@playwright/test';
import { namedMap } from './packet-names.js';
import { openTrace } from './trace-fixture.js';
import { runtimePage, startFrames } from './runtime-fixture.js';

const changes = [
  'hide',
  'toggle twice',
  'font',
  'revoke',
  'resize',
  'move after resize',
  'dispose after resize',
] as const;
for (const change of changes) {
  test('interrupts the first dynamic packet measurement on ' + change, async ({ page }) => {
    const target = await openTrace(page, { initial: namedMap({ n14: 'باب A14' }) }, true);
    const resize = change.includes('resize');
    const point = await page.evaluate(() => {
      const { engine, canvas } = window.runtimeLab;
      canvas.parentElement!.style.fontFamily = 'MapFace, serif';
      return engine.project(6.5, 19.5, 0, { x: 0, y: 0 });
    });
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    const before = await page.evaluate(() => {
      const { engine, step } = window.runtimeLab;
      const stats = step();
      return { id: stats.frameId, hover: engine.interaction.hoveredId };
    });
    expect(before.hover).toBe('n1');
    const abort = await page.evaluate(
      async ({ target, change, resize }) => {
        const { engine, host, canvas, step, ticks, trace, resetTrace } = window.runtimeLab;
        const { release, calls } = window.pyramidLab;
        const proto = CanvasRenderingContext2D.prototype;
        const native = Object.getOwnPropertyDescriptor(proto, 'measureText')!;
        const face = await new FontFace('MapFace', 'local("Liberation Mono")').load();
        const width = canvas.width;
        const reads = calls.length;
        let fired = false;
        let error = '';
        proto.measureText = function (text) {
          const metrics = (native.value as typeof proto.measureText).call(this, text);
          if (text === 'باب A14') {
            Object.defineProperty(proto, 'measureText', native);
            fired = true;
            try {
              switch (change) {
                case 'revoke':
                  engine.setScene(null);
                  break;
                case 'dispose after resize':
                  engine.dispose();
                  break;
                case 'move after resize':
                  engine.panBy(1, 1);
                  break;
                case 'font':
                  document.fonts.add(face);
                  document.fonts.dispatchEvent(new Event('loadingdone'));
                  break;
                default:
                  engine.setLabelsVisible(false);
                  if (change === 'toggle twice' || resize) {
                    engine.setLabelsVisible(true);
                  }
              }
            } catch (e) {
              error = String(e);
            }
          }
          return metrics;
        };
        resetTrace();
        if (resize) {
          host.style.width = '672px';
        }
        release(target);
        await ticks(3);
        const stats = step();
        Object.defineProperty(proto, 'measureText', native);
        return {
          fired,
          error,
          extra: calls.length - reads,
          widthChanged: canvas.width !== width,
          id: stats.frameId,
          requests: trace.requests,
          draws: trace.labelDraws.length,
          resolves: trace.resolves,
          transfers: trace.labelUploads,
          visible: canvas.checkVisibility({ visibilityProperty: true }),
          state: stats.state,
          geometry: trace.writes.filter((w) => w.method === 'bufferData').map((w) => w.buffer),
        };
      },
      { target, change, resize },
    );
    const disposed = change === 'dispose after resize';
    const withdrawn = disposed || change === 'revoke';
    expect(abort).toMatchObject({
      fired: true,
      error: '',
      extra: 0,
      id: before.id,
      draws: 0,
      resolves: 0,
      transfers: 0,
      widthChanged: resize,
      visible: !resize && !withdrawn,
      state: disposed ? 'disposed' : 'ready',
    });
    await page.mouse.up();
    if (disposed) {
      expect(await page.locator('canvas').count()).toBe(0);
      return;
    }
    const selected = () => page.evaluate(() => window.runtimeLab.engine.interaction.selection);
    expect(await selected()).toEqual(resize || withdrawn ? [] : ['n1']);
    if (resize || withdrawn) {
      await page.mouse.click(point.x, point.y);
      expect(await selected()).toEqual([]);
    }
    const retry = await page.evaluate((target) => {
      const { engine, step, trace, resetTrace, canvas } = window.runtimeLab;
      resetTrace();
      const stats = step();
      const rows = trace.labelDraws.map((d) => d.instances);
      const writes = trace.writes.map((w) => w.buffer);
      const visible = canvas.checkVisibility({ visibilityProperty: true });
      const opened = !!engine.interaction.getTarget('n14');
      engine.setLabelsVisible(true);
      const next = step();
      const total = trace.labelDraws.map((d) => d.instances);
      const idle = step(10_000);
      return {
        id: stats.frameId,
        rows,
        writes,
        visible,
        opened,
        total,
        stable: next.frameId === idle.frameId && idle.idle,
        transfers: trace.labelWrites.map((t) => t.atlas),
        reads: window.pyramidLab.calls.filter((c) => c.ref.partId === target).length,
      };
    }, target);
    if (withdrawn) {
      expect(retry).toMatchObject({
        id: before.id,
        rows: [],
        visible: false,
        opened: false,
        total: [],
        transfers: [],
      });
    } else {
      expect(retry).toMatchObject({
        rows: change === 'hide' ? [] : [3],
        opened: true,
        total: [3],
        visible: true,
        transfers: ['runs'],
        stable: true,
        reads: 1,
      });
      expect(retry.id).toBe(before.id + 1);
      if (!resize) {
        expect(retry.writes.filter((n) => abort.geometry.includes(n))).toEqual([]);
      }
    }
  });
}

async function openLabelledSnapshot(page: Page) {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const { mount, layout, scene } = window.runtimeLab;
    const engine = mount({
      scene: layout.packScene(scene()),
      viewMode: 'plan',
      labels: [{ kind: 'node', id: 'test-1', priority: 1, text: '80808' }],
    });
    engine.flyTo({ centerU: 3.5, centerV: 1.5, zoom: 80 }, 0);
  });
  await startFrames(page);
  return page.evaluate(() => {
    const { trace } = window.runtimeLab;
    return trace.writes.find((w) => w.label)!.buffer;
  });
}

test('conceals an old snapshot until the replacement publishes its first complete frame', async ({
  page,
}) => {
  await openLabelledSnapshot(page);
  const result = await page.evaluate(() => {
    const { engine, canvas, scene, layout, trace, resetTrace, step } = window.runtimeLab;
    const visible = () => canvas.checkVisibility({ visibilityProperty: true });
    const before = engine.getStats().frameId;
    const old = trace.labelDraws.at(-1)!.instances;
    const initial = visible();
    engine.setScene(layout.packScene(scene()), {
      labels: [{ kind: 'node', id: 'test-1', text: '新 A', priority: 1 }],
    });
    const immediate = visible();
    const proto = CanvasRenderingContext2D.prototype;
    const original = Object.getOwnPropertyDescriptor(proto, 'measureText')!;
    let interrupted = false;
    proto.measureText = function (text) {
      const bounds = (original.value as typeof proto.measureText).call(this, text);
      if (text === '新 A') {
        interrupted = true;
        engine.setLabelsVisible(false);
        engine.setLabelsVisible(true);
      }
      return bounds;
    };
    resetTrace();
    const during = step().frameId;
    Object.defineProperty(proto, 'measureText', original);
    const aborted = visible();
    const after = step().frameId;
    return {
      before,
      old,
      initial,
      immediate,
      interrupted,
      during,
      aborted,
      after,
      shown: visible(),
      rows: trace.labelDraws.map((d) => d.instances),
    };
  });
  expect(result).toMatchObject({
    old: 7,
    initial: true,
    immediate: false,
    interrupted: true,
    during: result.before,
    aborted: false,
    after: result.before + 1,
    shown: true,
    rows: [3],
  });
});

test('retires shaped runs for a repeated name in both themes on snapshot replacement', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  const binding = await page.evaluateHandle(() => {
    const { mount, layout, scene } = window.runtimeLab;
    const snapshot = layout.packScene(scene());
    const labels = [{ kind: 'node', id: 'test-1', text: 'باب A14', priority: 1 }] as const;
    const engine = mount({ scene: snapshot, viewMode: 'plan', theme: 'dark', labels });
    engine.flyTo({ centerU: 3.5, centerV: 1.5, zoom: 80 }, 0);
    return { snapshot, labels };
  });
  await startFrames(page);
  const frames = await binding.evaluate(({ snapshot, labels }) => {
    const { engine, layout, scene, resetTrace, step, trace } = window.runtimeLab;
    const proto = CanvasRenderingContext2D.prototype;
    const paint = Object.getOwnPropertyDescriptor(proto, 'fillText')!;
    let paints = 0;
    proto.fillText = function (...args) {
      if (args[0] === labels[0].text) {
        paints++;
      }
      return (paint.value as typeof proto.fillText).apply(this, args);
    };
    function present() {
      paints = 0;
      resetTrace();
      step();
      return { paints, rows: trace.labelDraws.map((draw) => draw.instances) };
    }
    engine.setTheme('light');
    const light = present();
    engine.setScene(snapshot, { labels, lod: { maxInstances: 32000 } });
    const rebound = present();
    engine.setTheme('dark');
    const dark = present();
    engine.setScene(layout.packScene(scene()), { labels });
    const replaced = present();
    engine.setTheme('light');
    const switched = present();
    Object.defineProperty(proto, 'fillText', paint);
    return [light, rebound, dark, replaced, switched];
  });
  await binding.dispose();
  const fresh = { paints: 1, rows: [3] };
  const warm = { paints: 0, rows: [3] };
  expect(frames).toEqual([fresh, warm, warm, fresh, fresh]);
});

for (const action of ['hide', 'clear', 'revoke', 'replace', 'interrupt MSDF'] as const) {
  test('stops label submission at the first texture transfer on ' + action, async ({ page }) => {
    await runtimePage(page, { manual: true });
    const snapshot = await page.evaluateHandle(() => {
      const { mount, layout, scene } = window.runtimeLab;
      const snapshot = layout.packScene(scene());
      const engine = mount({ scene: snapshot, viewMode: 'plan' });
      engine.flyTo({ centerU: 2.5, centerV: 1.5, zoom: 80 }, 0);
      return snapshot;
    });
    await startFrames(page);
    await page.mouse.move(240, 210);
    await page.mouse.down();
    const result = await snapshot.evaluate((_, action) => {
      const { engine, scene, layout, gl, resetTrace, step, trace, canvas } = window.runtimeLab;
      const before = step();
      const replacement = layout.packScene(scene());
      const names = ['باب A14', 'باب A13'].map((text, i) => ({
        kind: 'node' as const,
        id: 'test-' + i,
        text,
        priority: 2 - i,
      }));
      const next = [{ ...names[0]!, text: 'باب B01' }];
      const msdf = action === 'interrupt MSDF';
      const method = msdf ? 'texImage2D' : 'texSubImage2D';
      const upload = Object.getOwnPropertyDescriptor(gl, method)!;
      let writesAtInterrupt: number | undefined;
      Object.defineProperty(gl, method, {
        configurable: true,
        value(...args: unknown[]) {
          Reflect.apply(upload.value as typeof gl.texImage2D, gl, args);
          if (trace.labelUploads !== 1) {
            return;
          }
          writesAtInterrupt = trace.writes.length;
          Object.defineProperty(gl, method, upload);
          if (action === 'replace') {
            engine.setScene(replacement, { labels: next });
          } else if (action === 'clear') {
            engine.setLabels([]);
          } else if (action === 'revoke') {
            engine.setScene(null);
          } else {
            engine.setLabelsVisible(false);
          }
        },
      });
      resetTrace();
      engine.setLabels(msdf ? [{ ...names[0]!, text: 'North' }, names[1]!] : names);
      const during = step();
      Object.defineProperty(gl, method, upload);
      const bindings = [
        gl.getParameter(gl.VERTEX_ARRAY_BINDING) as unknown,
        gl.getParameter(gl.ARRAY_BUFFER_BINDING) as unknown,
      ];
      for (const unit of [gl.TEXTURE2, gl.TEXTURE1, gl.TEXTURE0]) {
        gl.activeTexture(unit);
        bindings.push(gl.getParameter(gl.TEXTURE_BINDING_2D) as unknown);
      }
      return {
        fired: writesAtInterrupt !== undefined,
        bindings,
        unpack: gl.getParameter(gl.UNPACK_ROW_LENGTH) as number,
        prior: before.frameId,
        frame: during.frameId,
        state: during.state,
        draws: trace.labelDraws.length,
        resolves: trace.resolves,
        transfers: trace.labelWrites.map((t) => [t.atlas, t.hash]),
        // A replacement may upload its own geometry after the interrupted draw.
        writes: trace.writes.slice(writesAtInterrupt).filter((w) => w.label),
        visible: canvas.checkVisibility({ visibilityProperty: true }),
        names,
        next,
      };
    }, action);
    const msdf = action === 'interrupt MSDF';
    expect(result).toMatchObject({
      fired: true,
      bindings: [null, null, null, null, null],
      unpack: 0,
      frame: result.prior,
      state: 'ready',
      draws: 0,
      resolves: 0,
      writes: [],
    });
    expect(result.transfers).toHaveLength(1);
    expect(result.transfers[0]![0]).toBe(msdf ? 'msdf' : 'runs');
    await page.mouse.up();
    if (action === 'hide' || action === 'clear' || msdf) {
      expect(result.visible).toBe(true);
      expect(await page.evaluate(() => window.runtimeLab.engine.interaction.selection)).toEqual([
        'test-0',
      ]);
    }
    const retry = await snapshot.evaluate(
      (snapshot, { action, names, next }) => {
        const { engine, gl, resetTrace, step, trace, canvas } = window.runtimeLab;
        resetTrace();
        if (action === 'revoke') {
          engine.setScene(snapshot, { labels: next });
          engine.flyTo({ centerU: 2.5, centerV: 1.5, zoom: 80 }, 0);
        }
        if (action === 'clear') {
          engine.setLabels(next);
        }
        engine.setLabelsVisible(true);
        const stats = step();
        const transfers = trace.labelWrites.map((t) => [t.atlas, t.hash]);
        const rows = trace.labelDraws.map((d) => d.instances);
        const writes = trace.writes.filter((w) => w.label).map((w) => w.method);
        const visible = canvas.checkVisibility({ visibilityProperty: true });
        resetTrace();
        engine.setLabels(names);
        step();
        const recovered = trace.labelWrites.map((t) => [t.atlas, t.hash]);
        return {
          transfers,
          rows,
          writes,
          visible,
          state: stats.state,
          recovered,
          error: gl.getError(),
          draws: trace.labelDraws.map((d) => d.instances),
        };
      },
      { action, names: result.names, next: result.next },
    );
    expect(retry).toMatchObject({ visible: true, state: 'ready', error: 0, draws: [6] });
    expect(retry.writes).toEqual(['bufferData', 'bufferSubData']);
    if (msdf || action === 'hide') {
      expect(retry.transfers[0]).toEqual(result.transfers[0]);
      expect(retry.transfers).toHaveLength(2);
      expect(retry.rows).toEqual(msdf ? [10] : [6]);
    } else {
      expect(retry.rows).toEqual([3]);
      expect(retry.transfers).toHaveLength(1);
      expect(retry.transfers[0]).not.toEqual(result.transfers[0]);
      expect(retry.recovered).toContainEqual(result.transfers[0]);
    }
    await snapshot.dispose();
  });
}

test('reports a failed label buffer allocation even when visibility interrupts growth', async ({
  page,
}) => {
  const buffer = await openLabelledSnapshot(page);
  const result = await page.evaluate((buffer) => {
    const lab = window.runtimeLab;
    const { gl, engine, trace, step, resetTrace } = lab;
    const before = engine.getStats().frameId;
    let fired = false;
    lab.afterUpload = (write) => {
      if (write.method !== 'bufferData' || write.buffer !== buffer) {
        return;
      }
      delete lab.afterUpload;
      fired = true;
      gl.enable(0);
      engine.setLabelsVisible(false);
      engine.setLabelsVisible(true);
    };
    resetTrace();
    engine.setLabels([{ kind: 'node', id: 'test-1', priority: 1, text: 'i'.repeat(72) }]);
    step();
    const { state, frameId } = step();
    return {
      fired,
      state,
      advanced: frameId !== before,
      draws: trace.labelDraws.length,
      error: gl.getError(),
    };
  }, buffer);
  expect(result).toEqual({ fired: true, state: 'failed', advanced: false, draws: 0, error: 0 });
});

for (const stage of ['growth', 'dirty range', 'resolve'] as const) {
  test('restores a prior label after interrupting ' + stage, async ({ page }) => {
    const buffer = await openLabelledSnapshot(page);
    const result = await page.evaluate(
      ({ stage, buffer }) => {
        const lab = window.runtimeLab;
        const { gl, trace, resetTrace, canvas, area, engine, step } = lab;
        const old = { kind: 'node', id: 'test-1', priority: 1, text: '80808' } as const;
        const visible = () => canvas.checkVisibility({ visibilityProperty: true });
        const image = () => area(260, 166, 120, 54);
        const prior = image();
        const before = engine.getStats().frameId;
        const writes = () =>
          trace.writes.filter((w) => w.buffer === buffer).map((w) => [w.method, w.offset, w.bytes]);
        let fired = false;
        function stop() {
          fired = true;
          engine.setLabelsVisible(false);
        }
        const bind = Object.getOwnPropertyDescriptor(gl, 'bindFramebuffer');
        const original = gl.bindFramebuffer.bind(gl);
        if (stage === 'resolve') {
          gl.bindFramebuffer = (target, fb) => {
            original(target, fb);
            if (!fb && !fired) {
              stop();
            }
          };
        } else {
          lab.afterUpload = (w) => {
            if (w.buffer === buffer && !fired) {
              stop();
            }
          };
        }
        resetTrace();
        engine.setLabels([{ ...old, text: stage === 'growth' ? 'i'.repeat(72) : '81818' }]);
        const cancelled = step();
        if (bind) {
          Object.defineProperty(gl, 'bindFramebuffer', bind);
        } else {
          Reflect.deleteProperty(gl, 'bindFramebuffer');
        }
        delete lab.afterUpload;
        const aborted = {
          id: cancelled.frameId,
          visible: visible(),
          writes: writes(),
          draws: trace.labelDraws.length,
          resolves: trace.resolves,
        };
        resetTrace();
        engine.setLabels([old]);
        engine.setLabelsVisible(true);
        const retry = step();
        const pixels = image();
        return {
          before,
          fired,
          aborted,
          retry: retry.frameId,
          visible: visible(),
          writes: writes(),
          draws: trace.labelDraws.map((d) => d.instances),
          same: prior.every((v, i) => v === pixels[i]),
          error: gl.getError(),
        };
      },
      { stage, buffer },
    );
    expect(result).toMatchObject({
      fired: true,
      aborted: {
        id: result.before,
        visible: stage !== 'resolve',
        draws: stage === 'resolve' ? 1 : 0,
        resolves: 0,
      },
      retry: result.before + 1,
      visible: true,
      draws: [7],
      same: true,
      error: 0,
    });
    if (stage === 'growth') {
      expect(result.aborted.writes).toEqual([['bufferData', 0, 128 * 44]]);
      expect(result.writes).toEqual([['bufferSubData', 0, 7 * 44]]);
    } else if (stage === 'dirty range') {
      expect(result.aborted.writes).toEqual([['bufferSubData', 3 * 44, 44]]);
      expect(result.writes).toEqual(result.aborted.writes);
    }
  });
}

test('forgets placement only on a committed hide, including after rebinding a snapshot', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  const fixture = await page.evaluateHandle(() => {
    const { layout, mount, api, trace, step, resetTrace } = window.runtimeLab;
    const graph = layout.layoutGraph({
      containers: [{ id: 'root', parentId: null }],
      nodes: [{ id: 'n', containerId: 'root' }],
      edges: [],
      landmarks: [],
    });
    const snapshot = layout.packScene(graph);
    const labels = [{ kind: 'node' as const, id: 'n', text: 'Name', priority: 1 }];
    const engine = mount({ scene: snapshot, labels, viewMode: 'plan' });
    const { u, v } = graph.scene.placements[0]!;
    const position = (x: number) =>
      engine.flyTo({ centerU: u + 0.5 + (320 - x) / 48, centerV: v + 0.5, zoom: 48 }, 0);
    position(320);
    function frame() {
      resetTrace();
      step();
      return trace.labelDraws.length;
    }
    const actions = [
      () => engine.setLabels(labels),
      () => engine.setWorldPack(api.Prisms),
      () => engine.setScene(snapshot, { labels, lod: { maxInstances: 32000 } }),
      () => engine.setScene(snapshot, { labels }),
    ];
    return {
      run(this: void) {
        const half = trace.labelDraws.at(-1)!.rows[13]! / 2;
        const edge = () => position(half + 3);
        edge();
        const retained = frame();
        // Cancel a hidden frame at the resolve boundary. The last visible
        // position must still qualify in the narrow re-entry gap.
        const { gl } = window.runtimeLab;
        const bind = gl.bindFramebuffer.bind(gl);
        gl.bindFramebuffer = (target, fb) => {
          bind(target, fb);
          if (!fb) {
            gl.bindFramebuffer = bind;
            engine.setLabelsVisible(true);
          }
        };
        engine.setLabelsVisible(false);
        frame();
        const retry = frame();
        const rebinds = actions.map((change) => {
          position(320);
          const fresh = frame();
          edge();
          const held = frame();
          change();
          engine.setLabelsVisible(false);
          const hidden = frame();
          engine.setLabelsVisible(true);
          edge();
          const returned = frame();
          return { fresh, held, hidden, returned };
        });
        return { retained, retry, rebinds };
      },
    };
  });
  await startFrames(page);
  const proof = await fixture.evaluate((f) => f.run());
  expect(proof).toMatchObject({ retained: 1, retry: 1 });
  for (const sample of proof.rebinds) {
    expect(sample).toEqual({ fresh: 1, held: 1, hidden: 0, returned: 0 });
  }
  await fixture.dispose();
});
