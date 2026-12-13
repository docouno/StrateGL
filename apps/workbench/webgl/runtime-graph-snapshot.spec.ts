import { expect, test } from '@playwright/test';
import { runtimePage, startFrames } from './runtime-fixture.js';

for (const scenario of [
  { command: 'pack', field: 'stage', action: 'graph', lod: true },
  { command: 'pack', field: 'fragment bounds', action: 'graph', lod: true },
  { command: 'pack', field: 'chunk minU', action: 'graph', lod: false },
  { command: 'pack', field: 'port side', action: 'graph', lod: true },
  { command: 'pack', field: 'schemaVersion', action: 'graph', lod: true },
  { command: 'pack', field: 'schemaVersion', action: 'scene', lod: false },
  { command: 'scene', field: 'schemaVersion', action: 'dispose', lod: true },
  { command: 'scene', field: 'containerAccents', action: 'graph', lod: false },
  { command: 'scene', field: 'maxInstances', action: 'scene', lod: true },
  { command: 'scene', field: 'iterator', action: 'dispose', lod: false },
  { command: 'pack', field: 'id', action: 'graph', lod: false },
] as const) {
  const { command, field, action } = scenario;
  test(`stops preparing a released snapshot on ${command} / ${field} / ${action}`, async ({
    page,
  }) => {
    await runtimePage(page);
    const result = await page.evaluate(({ command, field, action, lod }) => {
      const { api, layout, mount } = window.runtimeLab;
      const input = {
        containers: [{ id: 'root', parentId: null }],
        nodes: [{ id: 'next', containerId: 'root' }],
        landmarks: [],
        edges: [],
      };
      // A root without direct rows is first summarized through its children.
      const nested = field === 'fragment bounds';
      const children = Array.from({ length: 64 }, (_, i) => ({ id: 'c' + i, parentId: 'root' }));
      const snapshot = layout.packScene(
        layout.layoutGraph({
          ...input,
          containers: nested ? [...input.containers, ...children] : input.containers,
          nodes: children.map(({ id }, i) => ({
            id: 'old' + i,
            containerId: nested ? id : 'root',
          })),
        }).scene,
      );
      const root = snapshot.fragments.find((fragment) => fragment.logicalContainerId === 'root')!;
      const port = { id: 'p', side: 'vMin', u: 0, v: 0, z: 0 };
      if (field === 'port side') {
        Object.defineProperty(root, 'ports', { value: [port] });
      }
      const options = { lod: { maxInstances: 4096 } };
      const engine = mount({ scene: snapshot, ...(lod ? options : {}) });
      const buffers = layout.getTransferList(snapshot);
      let released = false;
      const late: string[] = [];
      function read(name: string) {
        if (released) {
          late.push(name);
        } else if (field === name) {
          if (action === 'graph') {
            const version = { source: 'db', view: 'all', data: 'v1', access: 'a', layout: 'grid' };
            engine.setGraph({ input, version }, options);
          } else if (action === 'scene') {
            engine.setScene(layout.packScene(layout.layoutGraph(input).scene));
          } else {
            engine.dispose();
          }
          released = true;
          if (action === 'graph') {
            structuredClone(buffers, { transfer: buffers });
          }
        }
      }
      function watch(object: object, key: string, name: string) {
        const value: unknown = Reflect.get(object, key);
        Object.defineProperty(object, key, {
          get() {
            read(name);
            return value;
          },
        });
      }
      for (const fragment of snapshot.fragments) {
        watch(fragment, 'bounds', fragment === root ? 'fragment bounds' : 'child bounds');
      }
      const { bounds } = snapshot.chunks[0]!;
      for (const key of Object.keys(bounds)) {
        watch(bounds, key, 'chunk ' + key);
      }
      for (const key of Object.keys(port)) {
        watch(port, key, 'port ' + key);
      }
      if (field === 'stage') {
        // The first pass validates the record. The recipe then resolves
        // the stage before the indicator channel.
        let validated = false;
        Object.defineProperties(snapshot.nodes[0]!.attributes, {
          metric: {
            enumerable: true,
            get() {
              if (validated) {
                read('stage');
              }
              validated = true;
              return 1;
            },
          },
          lit: {
            enumerable: true,
            get() {
              read('indicator');
              return false;
            },
          },
        });
      }
      for (const node of snapshot.nodes) {
        watch(node, 'id', 'id');
      }
      for (const key of Object.keys(snapshot)) {
        watch(snapshot, key, key);
      }
      class Accents extends Map<string, string> {
        override [Symbol.iterator]() {
          read('iterator');
          return super[Symbol.iterator]();
        }
      }
      let message: string | undefined;
      try {
        if (command === 'pack') {
          engine.setWorldPack(api.Prisms);
        } else {
          engine.setScene(snapshot, {
            get containerAccents() {
              read('containerAccents');
              return new Accents();
            },
            get lod() {
              read('lod');
              return {
                get maxInstances() {
                  read('maxInstances');
                  return 4096;
                },
              };
            },
          });
        }
      } catch (error) {
        if (!(error instanceof RangeError)) {
          throw error;
        }
        message = error.message;
      }
      return { released, late, message };
    }, scenario);
    expect(result).toEqual({
      released: true,
      late: [],
      message: 'Scene changed during preparation',
    });
    if (action !== 'dispose') {
      await expect
        .poll(() => page.evaluate(() => window.runtimeLab.engine.interaction.getTarget('next')?.id))
        .toBe('next');
    }
  });
}

for (const viewMode of ['plan', 'isometric'] as const) {
  for (const path of ['direct', 'lod'] as const) {
    test(`uses validated ${path} geometry on ${viewMode} camera frames`, async ({ page }) => {
      await runtimePage(page, { manual: true });
      const run = await page.evaluateHandle(
        ({ path, viewMode }) => {
          const { layout, mount, step } = window.runtimeLab;
          const input = {
            containers: [{ id: 'root', parentId: null }],
            nodes: Array.from({ length: 64 }, (_, i) => ({ id: 'old' + i, containerId: 'root' })),
            landmarks: [],
            edges: [],
          };
          let reads = 0;
          function placed() {
            const snapshot = layout.packScene(layout.layoutGraph(input).scene);
            const { chunks } = snapshot;
            Object.defineProperty(snapshot, 'chunks', {
              get() {
                reads++;
                return chunks;
              },
            });
            return snapshot;
          }
          const options = path === 'lod' ? { lod: { maxInstances: 4096 } } : {};
          let scene = placed();
          const engine = mount({ scene, viewMode, ...options });
          return (replace: boolean) => {
            if (replace) {
              const transfer = layout.getTransferList(scene);
              scene = placed();
              engine.setScene(scene, options);
              structuredClone(null, { transfer });
              step();
            }
            reads = 0;
            const before = engine.getStats().frameId;
            engine.flyTo({ centerU: replace ? 4 : 3, centerV: 3, zoom: 128 }, 0);
            const { frameId, submittedInstances } = step();
            return { reads, drawn: frameId > before && submittedInstances > 0 };
          };
        },
        { path, viewMode },
      );
      await startFrames(page);
      for (const replace of [false, true]) {
        expect(await run.evaluate((pan, replace) => pan(replace), replace)).toEqual({
          reads: 0,
          drawn: true,
        });
      }
    });
  }
}
