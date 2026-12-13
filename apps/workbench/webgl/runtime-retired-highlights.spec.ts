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
