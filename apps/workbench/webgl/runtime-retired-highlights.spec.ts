import { expect, test } from '@playwright/test';
import type { GraphSource, GraphState } from 'strategl';
import { runtimePage, startFrames } from './runtime-fixture.js';

for (const viewMode of ['plan', 'isometric'] as const) {
  test(`retires in-flight ${viewMode} contours when a borrowed getter replaces the scene`, async ({
    page,
  }) => {
    await runtimePage(page, { manual: true });
    const handle = await page.evaluateHandle((viewMode) => {
      const { layout, mount, step, trace } = window.runtimeLab;
      const source: GraphSource = {
        version: { source: 'next', data: '1', access: 'a', layout: 'grid', view: 'v' },
        input: {
          containers: [{ id: 'root', parentId: null }],
          nodes: [
            {
              id: 'peak',
              containerId: 'root',
              ports: [{ id: 'side', side: 'uMin', u: 0, v: 0.5, z: 0 }],
            },
          ],
          landmarks: [],
          edges: [],
        },
      };
      const placed = () => layout.packScene(layout.layoutGraph(source.input).scene);
      const options = { lod: { maxInstances: 4096 } };
      let stage: GraphState['stage'] | undefined;
      const engine = mount({
        viewMode,
        scene: placed(),
        onGraphState(event) {
          stage = event.stage;
        },
      });
      return {
        interrupt(path: 'direct' | 'lod' | 'hover' | 'debug' | 'switch') {
          const scene = placed();
          const node = scene.nodes[0]!;
          const ports = node.ports;
          let armed = false;
          let released = false;
          let lateReads = 0;
          let buffers = 0;
          Object.defineProperty(node, 'ports', {
            get() {
              if (released) {
                lateReads++;
              } else if (armed && (path !== 'switch' || !engine.getStats().idle)) {
                engine.setGraph(source, options);
                if (path === 'switch') {
                  engine.revokeGraph();
                }
                released = true;
                buffers = trace.createdBuffers;
              }
              return ports;
            },
          });
          engine.setDebug({});
          engine.setScene(scene, path === 'direct' ? {} : options);
          step();
          if (path === 'debug' || path === 'switch') {
            engine.interaction.setFocus('peak');
            step();
          }
          if (path === 'debug') {
            // Price and upload the diagnostic layer on an existing contour.
            engine.setDebug({ ports: true });
          }
          armed = true;
          if (path === 'switch') {
            // Interrupt contour sync once the same snapshot has switched
            // from semantic zoom to direct display and queued a new frame.
            engine.setScene(scene);
          } else if (path === 'hover') {
            engine.interaction.setHover('peak');
          } else if (path !== 'debug') {
            engine.interaction.setFocus('peak');
          }
          step();
          return {
            released,
            lateReads,
            uploads: trace.createdBuffers - buffers,
            target: engine.interaction.getTarget('peak'),
          };
        },
        advance() {
          step();
          return stage;
        },
        revoke() {
          engine.revokeGraph();
          return trace.createdBuffers - trace.deletedBuffers;
        },
      };
    }, viewMode);
    await startFrames(page);
    const retained = [];
    for (const path of ['direct', 'lod', 'hover', 'debug', 'switch'] as const) {
      expect(await handle.evaluate((run, path) => run.interrupt(path), path)).toEqual({
        released: true,
        lateReads: 0,
        uploads: 0,
        target: null,
      });
      await expect
        .poll(() => handle.evaluate((run) => run.advance()))
        .toBe(path === 'switch' ? 'revoked' : 'ready');
      retained.push(await handle.evaluate((run) => run.revoke()));
    }
    expect(new Set(retained).size).toBe(1);
  });
}

test('uses the latest debug flags when preparing a scene over a ready graph', async ({ page }) => {
  await runtimePage(page, { manual: true });
  const handle = await page.evaluateHandle(() => {
    const { layout, mount, step } = window.runtimeLab;
    const graph: GraphSource = {
      version: { source: 'first', data: '1', access: 'a', layout: 'grid', view: 'v' },
      input: {
        containers: [{ id: 'root', parentId: null }],
        nodes: [{ id: 'peak', containerId: 'root' }],
        landmarks: [],
        edges: [],
      },
    };
    const next = layout.packScene(layout.layoutGraph(graph.input).scene);
    let ready = false;
    const engine = mount({
      graph,
      lod: { maxInstances: 4096 },
      viewMode: 'plan',
      onGraphState(event) {
        ready = event.stage === 'ready';
      },
    });
    const advance = () => {
      step();
      return ready;
    };
    const replace = () => {
      const { fragments } = next;
      const flags = { ports: true, origin: true, footprint: true };
      let enabled: boolean | undefined;
      let preparing = true;
      Object.defineProperty(next, 'fragments', {
        get() {
          // Change the request on every read so the last update matters
          // regardless of how often the scene was read during preparation.
          if (preparing) {
            enabled = !enabled;
            engine.setDebug(enabled ? flags : {});
          }
          return fragments;
        },
      });
      engine.setScene(next);
      preparing = false;
      engine.interaction.select('peak');
      const first = step().submittedInstances;
      engine.setDebug({});
      const plain = step().submittedInstances;
      engine.setDebug(flags);
      const debug = step().submittedInstances;
      return { enabled, first, plain, debug };
    };
    return { advance, replace };
  });
  await expect.poll(() => handle.evaluate((run) => run.advance())).toBe(true);
  const { enabled, first, plain, debug } = await handle.evaluate((run) => run.replace());
  expect(enabled).toBeDefined();
  expect(debug).toBeGreaterThan(plain);
  expect(first).toBe(enabled ? debug : plain);
});

test('keeps the latest debug flags through nested scene and flag changes', async ({ page }) => {
  await runtimePage(page, { manual: true });
  const handle = await page.evaluateHandle(() => {
    const { layout, mount, step } = window.runtimeLab;
    const scene = () =>
      layout.packScene(
        layout.layoutGraph({
          containers: [{ id: 'root', parentId: null }],
          nodes: [{ id: 'peak', containerId: 'root' }],
          landmarks: [],
          edges: [],
        }).scene,
      );
    const engine = mount({ viewMode: 'plan', scene: scene() });
    return (op: 'replace' | 'disable') => {
      const flags = { ports: true, origin: true, footprint: true };
      const current = scene();
      const node = current.nodes[0]!;
      const ports = node.ports;
      let armed = false;
      Object.defineProperty(node, 'ports', {
        get() {
          if (armed) {
            armed = false;
            if (op === 'replace') {
              engine.setScene(scene());
            } else {
              engine.setDebug({});
            }
          }
          return ports;
        },
      });
      const draw = () => {
        step();
        return engine.getStats().submittedInstances;
      };
      engine.setDebug({});
      engine.setScene(current);
      engine.interaction.select('peak');
      const plain = draw();
      armed = true;
      engine.setDebug(flags);
      const immediate = draw();
      engine.setScene(scene());
      const replacement = draw();
      engine.setDebug(flags);
      return { armed, plain, immediate, replacement, debug: draw() };
    };
  });
  await startFrames(page);
  for (const op of ['replace', 'disable'] as const) {
    const result = await handle.evaluate((run, op) => run(op), op);
    expect.soft(result.armed).toBe(false);
    expect.soft(result.debug).toBeGreaterThan(result.plain);
    const expected = op === 'replace' ? result.debug : result.plain;
    expect.soft(result.immediate).toBe(expected);
    expect.soft(result.replacement).toBe(expected);
  }
});
