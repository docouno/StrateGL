import { expect, test } from '@playwright/test';
import { pyramidPage, ready, version } from './pyramid-fixture.js';
import { namedMap } from './packet-names.js';
import { traceDelivery } from './trace-fixture.js';

test('limits names to their snapshot across graph and pyramid installations', async ({ page }) => {
  await pyramidPage(page);
  await ready(page);
  const fixture = await page.evaluateHandle((version) => {
    const { engine, scene, layout, resetTrace, step, trace } = window.runtimeLab;
    const map = window.pyramidLab.scene;
    const input = scene();
    const snapshot = layout.packScene(input);
    const graph = { input, version };
    const lod = { maxInstances: 32_000 };
    const labels = [{ kind: 'node', id: 'test-0', text: 'Gate 👩‍🚀 2', priority: 1 }] as const;
    function rejected(change: () => void, message: RegExp = /setLabels.*scene snapshot/) {
      try {
        change();
        return false;
      } catch (error) {
        return error instanceof Error && message.test(error.message);
      }
    }
    function draw(text: string) {
      engine.setScene(snapshot, { labels: [{ ...labels[0], text }] });
      engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 40 }, 0);
      resetTrace();
      step();
      return trace.labelDraws.map(({ instances }) => instances);
    }
    return {
      draw,
      invalid() {
        // Bypass TypeScript to check that JS callers cannot silently lose the current scene.
        const unsupported: { lod: typeof lod } = Object.assign({ lod }, { labels });
        const invalidGraph = rejected(() => engine.setGraph(graph, unsupported), /labels option/);
        const invalidMap = rejected(
          () => engine.setScene(map, unsupported),
          /labels option.*labelFor/,
        );
        resetTrace();
        engine.panBy(1, 0);
        step();
        return {
          invalidGraph,
          invalidMap,
          rows: trace.labelDraws.map((draw) => draw.instances),
          uploads: trace.labelUploads,
        };
      },
      open(source: 'graph' | 'pyramid') {
        resetTrace();
        if (source === 'graph') {
          engine.setGraph(graph, { lod });
        } else {
          engine.setScene(map, { lod });
        }
        return rejected(() => engine.setLabels(labels));
      },
      verify() {
        const refused = rejected(() => engine.setLabels(labels));
        const draws = trace.labelDraws.length;
        engine.setScene(null);
        return {
          refused,
          draws,
          uploads: trace.labelUploads,
          cleared: rejected(() => engine.setLabels([])),
        };
      },
    };
  }, version);

  expect(await fixture.evaluate((f) => f.draw('Gate 👩‍🚀 2'))).toEqual([3]);
  expect(await fixture.evaluate((f) => f.invalid())).toEqual({
    invalidGraph: true,
    invalidMap: true,
    rows: [3],
    uploads: 0,
  });
  expect(await fixture.evaluate((f) => f.open('graph'))).toBe(true);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { engine, step } = window.runtimeLab;
        step();
        return engine.interaction.getTarget('test-0')?.id;
      }),
    )
    .toBe('test-0');
  expect(await fixture.evaluate((f) => f.verify())).toEqual({
    refused: true,
    draws: 0,
    uploads: 0,
    cleared: true,
  });

  expect(await fixture.evaluate((f) => f.draw('東京駅'))).toEqual([5]);
  expect(await fixture.evaluate((f) => f.open('pyramid'))).toBe(true);
  await ready(page);
  expect(await fixture.evaluate((f) => f.verify())).toEqual({
    refused: true,
    draws: 0,
    uploads: 0,
    cleared: true,
  });
  await fixture.dispose();
});

for (const stage of ['root', 'detail', 'retry'] as const) {
  test(
    'ignores a stale ' + stage + ' packet even when the new map has identical keys',
    async ({ page }) => {
      const names = { n14: 'باب A14' };
      const initial = namedMap(names, '1');
      const { target } = traceDelivery(initial);
      const replacements = [
        initial,
        ...(['source', 'view', 'access', 'layout'] as const).map((key) =>
          namedMap(names, '1', undefined, { ...version, [key]: 'new' }),
        ),
        namedMap({ n14: 'محطة 42' }, '2'),
        namedMap({}, '3'),
      ];
      await pyramidPage(page, { initial });
      await ready(page);
      const proofs = await page.evaluate(
        async ({ stage, target, replacements }) => {
          const { engine, step, resetTrace, trace, canvas, ticks } = window.runtimeLab;
          const { prepare, scene, selections, focus } = window.pyramidLab;
          const lod = { maxInstances: 32_000 };
          const { source } = scene;
          async function until(done: () => boolean) {
            for (let i = 0; i < 30; i++) {
              if (done()) {
                return;
              }
              await ticks(1);
              step();
            }
            throw new Error('Pending map did not reach the requested state');
          }
          const settled = () => {
            const s = engine.getStats();
            return (
              !!engine.interaction.getTarget('n14') &&
              s.pyramid?.state === 'ready' &&
              !s.pyramid.detail.pending &&
              s.idle
            );
          };
          await until(settled);
          const results = [];
          for (const replacement of replacements) {
            const blocked = stage === 'root' ? source.root.partId : target;
            let release!: () => void;
            const wait = new Promise<void>((resolve) => {
              release = resolve;
            });
            let signal: AbortSignal | undefined;
            let attempts = 0;
            engine.setScene(
              {
                ...scene,
                source: {
                  ...source,
                  async loadPart(ref, s) {
                    const bytes = await source.loadPart(ref, s);
                    if (ref.partId === blocked) {
                      attempts++;
                      if (stage === 'retry' && attempts === 1) {
                        new Uint8Array(bytes).fill(0);
                        return bytes;
                      }
                      signal = s;
                      await wait;
                    }
                    return bytes;
                  },
                },
              },
              { lod },
            );
            if (stage === 'retry') {
              await until(() => {
                const status = engine.getStats().pyramid;
                return status?.state === 'ready' && status.detail.failed === 1;
              });
              engine.pyramid!.retry();
            }
            await until(() => signal !== undefined);
            const old = engine.pyramid;
            if (old) {
              engine.interaction.select('n12');
            }
            resetTrace();
            engine.setScene(prepare(replacement), { lod });
            const withdrawn =
              !canvas.checkVisibility({ visibilityProperty: true }) && !engine.pyramid;
            await until(settled);
            const stale = old ? await old.reveal('n14') : 'cancelled';
            engine.interaction.setFocus('n14');
            step();
            const writes = trace.labelWrites.map((t) => t.hash);
            const rows = trace.labelDraws.at(-1)?.instances ?? 0;
            const active = () => ({
              id: engine.getStats().frameId,
              focus: engine.interaction.focusedId,
              selection: engine.interaction.selection,
              aria: document.querySelector('[role=treeitem]')?.getAttribute('aria-label'),
              events: [focus.length, selections.length],
              label: engine.interaction.getTarget('n14'),
            });
            const before = active();
            resetTrace();
            release();
            await ticks(2);
            step(1_000);
            results.push({
              before,
              after: active(),
              attempts,
              aborted: signal?.aborted,
              withdrawn,
              stale,
              writes,
              rows,
              late: [trace.requests, trace.writes.length, trace.labelUploads, trace.draws],
            });
          }
          return results;
        },
        { stage, target, replacements },
      );
      for (const [i, proof] of proofs.entries()) {
        expect(proof).toMatchObject({
          attempts: stage === 'retry' ? 2 : 1,
          aborted: true,
          withdrawn: true,
          stale: 'cancelled',
          late: [0, 0, 0, 0],
        });
        expect(proof.before).toEqual(proof.after);
        expect(proof.before).toMatchObject({
          selection: [],
          focus: 'n14',
          aria: 'n14 in B',
          label: { version: replacements[i]!.root.version },
        });
        expect(proof.rows).toBe(i === 6 ? 0 : 3);
        expect(proof.writes).toHaveLength(i === 6 ? 0 : 1);
        if (i < 5) {
          expect(proof.writes).toEqual(proofs[0]!.writes);
        }
      }
      expect(proofs[5]!.writes).not.toEqual(proofs[0]!.writes);
    },
  );
}

test('restores only authorized packet text, then transfers ownership to a snapshot', async ({
  page,
}) => {
  const initial = namedMap({ n14: 'باب A14' }, 'one');
  await pyramidPage(page, { initial });
  await ready(page);
  const proof = await page.evaluate(
    async (next) => {
      const { canvas, gl, engine, layout, scene, step, ticks, resetTrace, trace } =
        window.runtimeLab;
      const { calls, prepare } = window.pyramidLab;
      const ext = gl.getExtension('WEBGL_lose_context')!;
      async function context(lost: boolean) {
        const event = lost ? 'webglcontextlost' : 'webglcontextrestored';
        const done = new Promise((resolve) =>
          canvas.addEventListener(event, resolve, { once: true }),
        );
        await ticks(2);
        if (lost) {
          ext.loseContext();
        } else {
          ext.restoreContext();
        }
        await done;
      }
      const hashes = () => trace.labelWrites.map((t) => t.hash);
      async function present(id?: string) {
        for (let i = 0; i < 80; i++) {
          const s = step();
          if (s.state === 'ready' && (!id || engine.interaction.getTarget(id)) && s.idle) {
            return {
              hashes: hashes(),
              rows: trace.labelDraws.at(-1)?.instances ?? 0,
              visible: canvas.checkVisibility({ visibilityProperty: true }),
            };
          }
          await ticks(1);
        }
        throw new Error('Renderer did not settle');
      }
      const before = await present('n14');
      const installed = calls.length;
      await context(true);
      resetTrace();
      await context(false);
      const restored = await present('n14');
      const reread = calls.length - installed;
      await context(true);
      resetTrace();
      engine.setScene(prepare(next), { lod: { maxInstances: 32000 } });
      await context(false);
      const replaced = await present('n14');
      await context(true);
      resetTrace();
      engine.setScene(null);
      await context(false);
      const empty = await present();
      engine.setScene(prepare(next), { lod: { maxInstances: 32000 } });
      await present('n14');
      const snapshot = layout.packScene(scene());
      resetTrace();
      engine.setScene(snapshot, {
        labels: [{ id: 'test-0', kind: 'node', text: '🌳 Bay', priority: 1 }],
      });
      engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 40 }, 0);
      const now = await present('test-0');
      engine.setLabelsVisible(false);
      step();
      resetTrace();
      engine.setLabelsVisible(true);
      const warm = await present('test-0');
      return { before, restored, reread, replaced, empty, now, warm };
    },
    namedMap({ n14: 'محطة 42' }, 'two', undefined, { ...version, access: 'new' }),
  );
  expect(proof.before).toMatchObject({ rows: 3, visible: true });
  expect(proof.before.hashes).toHaveLength(1);
  expect(proof.restored).toEqual(proof.before);
  expect(proof.reread).toBe(0);
  expect(proof.replaced).toMatchObject({ rows: 3, visible: true });
  expect(proof.replaced.hashes).toHaveLength(1);
  expect(proof.replaced.hashes).not.toEqual(proof.before.hashes);
  expect(proof.empty).toEqual({ rows: 0, visible: false, hashes: [] });
  expect(proof.now).toMatchObject({ rows: 3, visible: true });
  expect(proof.now.hashes).toHaveLength(1);
  expect(proof.warm).toEqual({ rows: 3, visible: true, hashes: [] });
});

for (const shared of [false, true]) {
  test('evicts a staged run before the next draw, shared title = ' + shared, async ({ page }) => {
    const text = 'باب A14';
    const initial = namedMap(
      { n14: text, ...(shared && { B: text }) },
      shared ? 'shared' : 'single',
    );
    const { target } = traceDelivery(initial);
    const ref = initial.parts.find((p) => p.ref.partId === target)!.ref;
    // R + either B or the whole other branch.
    const cache = {
      maxBytes: Math.max(
        initial.cache.maxBytes - ref.byteLength,
        initial.rootCache.maxBytes + ref.byteLength,
      ),
      maxRecords: Math.max(
        initial.cache.maxRecords - ref.recordCount,
        initial.rootCache.maxRecords + ref.recordCount,
      ),
    };
    await pyramidPage(page, { initial, cache, hold: [target] });
    await ready(page);
    const result = await page.evaluate(
      async ({ target, text }) => {
        const { engine, gl, resetTrace, step, ticks, trace } = window.runtimeLab;
        const { release, calls } = window.pyramidLab;
        const map = engine.pyramid!;
        function detail() {
          const state = engine.getStats().pyramid;
          if (state?.state !== 'ready') {
            throw new Error('Missing map');
          }
          return state.detail;
        }
        const far = () => engine.flyTo({ centerU: 11, centerV: 14, zoom: 0.2 }, 0);
        const near = () => engine.flyTo({ centerU: 7, centerV: 4, zoom: 100 }, 0);
        far();
        step();
        near();
        step();
        await ticks(2);
        const baseline = step();
        const upload = Object.getOwnPropertyDescriptor(gl, 'texSubImage2D')!;
        Object.defineProperty(gl, 'texSubImage2D', {
          configurable: true,
          value(...args: unknown[]) {
            Reflect.apply(upload.value as typeof gl.texSubImage2D, gl, args);
            Object.defineProperty(gl, 'texSubImage2D', upload);
            engine.setLabelsVisible(false);
          },
        });
        release(target);
        await ticks(2);
        resetTrace();
        const cancelled = step();
        const before = {
          id: baseline.frameId,
          frame: cancelled.frameId,
          uploads: trace.labelWrites.map((t) => t.hash),
          draws: trace.labelDraws.length,
          resolves: trace.resolves,
          evictions: detail().evictions,
        };
        // A lookup can reclaim an arrival that hasn't appeared in a committed cut.
        resetTrace();
        const cold = map.reveal('n1');
        await ticks(3);
        const during = {
          id: engine.getStats().frameId,
          draws: trace.draws,
          evictions: detail().evictions,
          deleted: trace.deletedBuffers,
          missing: !engine.interaction.getTarget('n14'),
        };
        for (let i = 0; i < 15 && engine.interaction.focusedId !== 'n1'; i++) {
          step(200);
          await ticks(1);
        }
        const status = await cold;
        engine.interaction.setFocus(null);
        far();
        step();
        const start = calls.length;
        const proto = CanvasRenderingContext2D.prototype;
        const paint = Object.getOwnPropertyDescriptor(proto, 'fillText')!;
        let rasterized = 0;
        proto.fillText = function (...args) {
          if (args[0] === text) {
            rasterized++;
          }
          return (paint.value as typeof proto.fillText).apply(this, args);
        };
        resetTrace();
        near();
        step();
        for (let i = 0; i < 15 && !engine.interaction.getTarget('n14'); i++) {
          await ticks(1);
          step();
        }
        engine.setLabelsVisible(true);
        step();
        Object.defineProperty(proto, 'fillText', paint);
        return {
          before,
          during,
          status,
          rasterized,
          reads: calls.slice(start).map((c) => c.ref.partId),
          rows: trace.labelDraws.map((d) => d.instances),
          uploads: trace.labelWrites.map((t) => t.hash),
        };
      },
      { target, text },
    );
    expect(result.before).toMatchObject({ frame: result.before.id, draws: 0, resolves: 0 });
    expect(result.before.uploads).toHaveLength(1);
    expect(result.during).toMatchObject({ id: result.before.id, draws: 0, missing: true });
    expect(result.during.deleted).toBeGreaterThan(0);
    expect(result.during.evictions).toBeGreaterThan(result.before.evictions);
    expect(result).toMatchObject({
      status: 'focused',
      rows: [3],
      uploads: result.before.uploads,
      reads: [target],
    });
    expect(result.rasterized).toBe(shared ? 0 : 1);
  });
}
