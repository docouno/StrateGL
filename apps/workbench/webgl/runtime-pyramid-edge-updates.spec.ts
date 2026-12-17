import { expect, test } from '@playwright/test';
import { ready } from './pyramid-fixture.js';
import { openTrace, traceGraph, traceRows } from './trace-fixture.js';

for (const [mode, adaptive, controlled] of [
  ['plan', false, false],
  ['isometric', false, true],
  ['plan', true, true],
  ['isometric', true, false],
] as const) {
  test(
    'presents interaction changes from the first upload in ' + mode + (adaptive ? ' with LOD' : ''),
    async ({ page }) => {
      await openTrace(page, { mode, controlled });
      const rows = await page.evaluateHandle(traceRows);
      const result = await rows.evaluate(
        async ({ map, first }, { graph, adaptive, controlled }) => {
          const runtime = window.runtimeLab;
          const { engine, layout, step, area, canvas } = runtime;
          const snapshot = layout.packScene(layout.layoutGraph(graph));
          map.setEdgeHighlight(first);
          const before = step().edgeHighlight;
          window.pyramidLab.onEdges = () => new Promise(() => {});
          const pending = map.loadEntityEdges({ kind: 'edge', edgeId: 'e14' });
          delete window.pyramidLab.onEdges;
          function change(active: boolean) {
            const { interaction } = engine;
            if (controlled) {
              interaction.sync({ selection: active ? ['R', 'n14'] : [] });
            } else if (active) {
              interaction.select('n14');
            } else {
              interaction.clearSelection();
            }
            // Only a direct snapshot has visible targets before its first frame.
            if (!adaptive) {
              if (!controlled) {
                interaction.setHover(active ? 'n13' : null);
              }
              interaction.setFocus(active ? 'n1' : null);
            }
          }
          runtime.afterUpload = () => {
            delete runtime.afterUpload;
            change(true);
          };
          engine.setScene(snapshot, {
            routing: true,
            ...(adaptive ? { lod: { maxInstances: 32000 } } : {}),
          });
          engine.setEdgeHighlight('e14');
          const capture = () => {
            const { submittedInstances, edgeHighlight } = step();
            return {
              submittedInstances,
              edgeHighlight,
              pixels: area(0, 0, canvas.clientWidth, canvas.clientHeight),
            };
          };
          const early = capture();
          const selected = engine.interaction.selection;
          change(false);
          const clear = capture();
          change(true);
          const repeated = capture();
          return {
            before,
            command: (await pending).status,
            selected,
            edge: early.edgeHighlight,
            sameCost: early.submittedInstances === repeated.submittedInstances,
            sameImage: early.pixels.every((value, i) => value === repeated.pixels[i]),
            visible: early.pixels.some((value, i) => value !== clear.pixels[i]),
          };
        },
        { graph: traceGraph(), adaptive, controlled },
      );
      await rows.dispose();
      expect(result).toEqual({
        before: { edgeId: 'e13', status: 'shown' },
        command: 'cancelled',
        selected: controlled ? ['R', 'n14'] : ['n14'],
        edge: { edgeId: 'e14', status: 'shown' },
        sameCost: true,
        sameImage: true,
        visible: true,
      });
    },
  );
}

for (const replacement of ['another snapshot', 'the same snapshot', 'labels only'] as const) {
  test('handles ' + replacement + ' when the first description throws', async ({ page }) => {
    await openTrace(page);
    const rows = await page.evaluateHandle(traceRows);
    const result = await rows.evaluate(
      async ({ map, first }, { graph, replacement }) => {
        const runtime = window.runtimeLab;
        const { engine, layout, step, host, canvas } = runtime;
        const source = window.pyramidLab;
        map.setEdgeHighlight(first);
        const before = step().edgeHighlight;
        source.onEdges = () => new Promise(() => {});
        const pending = map.loadEntityEdges({ kind: 'edge', edgeId: 'e14' });
        delete source.onEdges;
        const snapshot = () => layout.packScene(layout.layoutGraph(graph));
        const initial = snapshot();
        runtime.afterUpload = () => {
          delete runtime.afterUpload;
          engine.interaction.setFocus('n1');
        };
        const failure = new Error('Description failed');
        source.onDescribe = () => {
          delete source.onDescribe;
          const labels = [{ kind: 'node' as const, id: 'n14', text: 'Renamed', priority: 1 }];
          if (replacement === 'labels only') {
            engine.setLabels(labels);
          } else {
            const next = replacement === 'another snapshot' ? snapshot() : initial;
            engine.setScene(next, { routing: true, labels });
          }
          engine.setEdgeHighlight('e14');
          engine.interaction.setFocus('n14');
          throw failure;
        };
        let reported = false;
        try {
          engine.setScene(initial, { routing: true });
        } catch (error) {
          if (error !== failure) {
            throw error;
          }
          reported = true;
        }
        const label = host.querySelector('[role=treeitem][aria-label]')?.getAttribute('aria-label');
        const edge = step().edgeHighlight;
        const surface = canvas.parentElement!;
        surface.focus();
        surface.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
        return {
          before,
          command: (await pending).status,
          reported,
          label: label ?? null,
          edge,
          trees: host.querySelectorAll('[role=tree]').length,
          home: engine.interaction.focusedId,
        };
      },
      { graph: traceGraph(), replacement },
    );
    await rows.dispose();
    // Only a new installation supersedes the failing one.
    const installed = replacement !== 'labels only';
    expect(result).toEqual({
      before: { edgeId: 'e13', status: 'shown' },
      command: 'cancelled',
      reported: true,
      label: installed ? 'n14 in B' : null,
      edge: installed ? { edgeId: 'e14', status: 'shown' } : null,
      trees: installed ? 1 : 0,
      home: installed ? 'R' : null,
    });
  });
}

test('keeps the camera move requested in the first description of a reused snapshot', async ({
  page,
}) => {
  await openTrace(page, { mode: 'plan' });
  const result = await page.evaluate((graph) => {
    const runtime = window.runtimeLab;
    const { engine, layout, step, canvas } = runtime;
    const snapshot = layout.packScene(layout.layoutGraph(graph));
    runtime.afterUpload = () => {
      delete runtime.afterUpload;
      engine.interaction.setFocus('n1');
    };
    window.pyramidLab.onDescribe = () => {
      delete window.pyramidLab.onDescribe;
      engine.setScene(snapshot, { routing: true });
      engine.flyTo({ centerU: 4, centerV: 17, zoom: 3 }, 0);
    };
    engine.setScene(snapshot, { routing: true });
    step();
    return {
      point: engine.project(4, 17, 0, { x: 0, y: 0 }),
      center: { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 },
    };
  }, traceGraph());
  expect(result.point).toEqual(result.center);
});

for (const stage of ['release', 'atlas', 'install', 'patch', 'graph upload'] as const) {
  test('exposes complete registrations during ' + stage, async ({ page }) => {
    // Plan has live rectangle instances when the outgoing map is released.
    await openTrace(page, { mode: 'plan' });
    const rows = await page.evaluateHandle(traceRows);
    const result = await rows.evaluate(
      async ({ map, first }, { stage, graph }) => {
        const runtime = window.runtimeLab;
        const { engine, api, gl, step, layout } = runtime;
        const source = window.pyramidLab;
        const lod = { maxInstances: 32000 };
        const snapshot = layout.packScene(layout.layoutGraph(graph));
        map.setEdgeHighlight(first);
        const before = step().edgeHighlight;
        source.onEdges = () => new Promise(() => {});
        const pending = map.loadEntityEdges({ kind: 'edge', edgeId: 'e14' });
        delete source.onEdges;
        let interrupted = false;
        if (stage === 'release') {
          const lost = gl.isContextLost.bind(gl);
          gl.isContextLost = () => {
            const result = lost();
            if (!engine.pyramid) {
              gl.isContextLost = lost;
              interrupted = true;
              engine.setScene(source.scene, { lod, worldPack: api.Prisms });
            }
            return result;
          };
          engine.setScene(null);
        } else if (stage === 'atlas') {
          const upload = gl.texImage2D.bind(gl);
          gl.texImage2D = (...args: unknown[]) => {
            gl.texImage2D = upload;
            Reflect.apply(upload, gl, args);
            interrupted = true;
            engine.setScene(snapshot, { routing: true });
          };
          engine.setScene(source.scene, { lod, worldPack: api.Prisms });
        } else if (stage === 'install') {
          runtime.afterUpload = () => {
            delete runtime.afterUpload;
            interrupted = !!engine.patchAttribute('n13', 'metric', 1);
          };
          engine.setScene(snapshot, { lod, routing: true });
        } else if (stage === 'graph upload') {
          engine.setGraph({ input: graph, version: source.scene.source.root.version }, { lod });
          // Interrupt the first indexed volume, before the upload generator
          // can publish its graph binding or run its cancellation cleanup.
          const bind = gl.bindBuffer.bind(gl);
          gl.bindBuffer = (target, buffer) => {
            bind(target, buffer);
            if (target === gl.ELEMENT_ARRAY_BUFFER && buffer) {
              gl.bindBuffer = bind;
              interrupted = true;
              engine.setScene(source.scene, { lod, worldPack: api.Prisms });
            }
          };
          for (let i = 0; i < 60 && !interrupted; i++) {
            await runtime.ticks(1);
            step();
          }
        } else {
          engine.setScene(snapshot, { lod, routing: true });
          engine.setEdgeHighlight('e13');
          step();
          runtime.afterUpload = ({ method }) => {
            if (method === 'bufferSubData') {
              delete runtime.afterUpload;
              interrupted = true;
              engine.setScene(source.scene, { lod });
            }
          };
          engine.patchAttribute('n1', 'metric', 1);
        }
        return {
          before,
          interrupted,
          state: engine.getStats().state,
          command: (await pending).status,
        };
      },
      { stage, graph: traceGraph() },
    );
    expect(result).toEqual({
      before: { edgeId: 'e13', status: 'shown' },
      interrupted: true,
      state: 'ready',
      command: 'cancelled',
    });
    if (stage === 'release' || stage === 'patch' || stage === 'graph upload') {
      await ready(page);
      const current = await page.evaluateHandle(traceRows);
      await current.evaluate(({ map, last }) => map.setEdgeHighlight(last));
      await current.dispose();
    } else {
      await page.evaluate(() => window.runtimeLab.engine.setEdgeHighlight('e14'));
    }
    await expect
      .poll(() => page.evaluate(() => window.runtimeLab.step().edgeHighlight))
      .toEqual({
        edgeId: 'e14',
        status: 'shown',
      });
    await rows.dispose();
  });
}

for (const stage of ['geometry', 'outline'] as const) {
  test('withdraws every preview during the first ' + stage + ' upload', async ({ page }) => {
    await openTrace(page);
    const rows = await page.evaluateHandle(traceRows);
    const result = await rows.evaluate(async ({ map, first }, stage) => {
      const runtime = window.runtimeLab;
      const { engine, trace, step, gl } = runtime;
      const balance = () => trace.createdBuffers - trace.deletedBuffers;
      const source = window.pyramidLab;
      map.setEdgeHighlight(first);
      const before = step().edgeHighlight;
      source.onEdges = () => new Promise(() => {});
      const pending = map.loadEntityEdges({ kind: 'edge', edgeId: 'e14' });
      delete source.onEdges;
      let interrupted = false;
      // The plan specimen uploads one flat volume followed by its outline.
      let uploads = 0;
      runtime.afterUpload = ({ method }) => {
        if (method === 'bufferData' && ++uploads === (stage === 'geometry' ? 1 : 2)) {
          delete runtime.afterUpload;
          interrupted = true;
          engine.setScene(null);
        }
      };
      engine.setPreviews(
        [0, 1, 2].map((i) => ({
          key: String(i),
          specimenId: engine.specimens[i]!.id,
          mode: 'plan' as const,
          rectCss: { x: 70 * i, y: 0, width: 64, height: 64 },
        })),
      );
      const empty = balance();
      // Re-register the same pack on an empty scene. No retired previews
      // may reference its templates or survive the next context restoration.
      engine.setWorldPack(window.runtimeLab.api.Prisms);
      const state = engine.getStats().state;
      const error = gl.getError();
      const extra = balance() - empty;
      engine.dispose();
      return {
        before,
        interrupted,
        command: (await pending).status,
        state,
        error,
        extra,
        live: balance(),
      };
    }, stage);
    expect(result).toEqual({
      before: { edgeId: 'e13', status: 'shown' },
      interrupted: true,
      command: 'cancelled',
      state: 'ready',
      error: 0,
      extra: 0,
      live: 0,
    });
    await rows.dispose();
  });
}
