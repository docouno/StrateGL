import { expect, test } from '@playwright/test';
import { runtimePage } from './runtime-fixture.js';

for (const scenario of [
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
      const snapshot = layout.packScene(
        layout.layoutGraph({
          ...input,
          nodes: Array.from({ length: 64 }, (_, i) => ({ id: 'old' + i, containerId: 'root' })),
        }).scene,
      );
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
      const { nodes } = snapshot;
      for (const key of Object.keys(snapshot) as (keyof typeof snapshot)[]) {
        const value = snapshot[key];
        Object.defineProperty(snapshot, key, {
          get() {
            read(key);
            return value;
          },
        });
      }
      for (const node of nodes) {
        const { id } = node;
        Object.defineProperty(node, 'id', {
          get() {
            read('id');
            return id;
          },
        });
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
