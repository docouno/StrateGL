import { expect, test } from '@playwright/test';
import { ready } from './pyramid-fixture.js';
import { openTrace, traceGraph, traceRows } from './trace-fixture.js';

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
