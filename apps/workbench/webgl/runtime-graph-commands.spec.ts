import { expect, test, type Page } from '@playwright/test';
import type { ViewMode } from 'strategl';
import { rendered, runtimePage } from './runtime-fixture.js';

async function open(page: Page, viewMode: ViewMode, path: 'direct' | 'lod', controlled: boolean) {
  await runtimePage(page);
  return page.evaluateHandle(
    ({ viewMode, path, controlled }) => {
      const { layout, mount } = window.runtimeLab;
      const graph = (id: string) => ({
        input: {
          containers: [{ id: 'owner', parentId: null }],
          nodes: [{ id, containerId: 'owner', attributes: { metric: 1 } }],
          landmarks: [],
          edges: [],
        },
        version: { source: id, view: 'v', data: '1', access: 'a', layout: 'l' },
      });
      const lod = { maxInstances: 4096 };
      const events: string[] = [];
      const engine = mount({
        graph: graph('A'),
        lod,
        viewMode,
        interaction: {
          ...(controlled ? { selection: [], hover: null } : {}),
          onSelectionChange: () => events.push('selection'),
          onHoverChange: () => events.push('hover'),
          onFocusChange: () => events.push('focus'),
        },
      });
      function install() {
        const scene = layout.packScene(layout.layoutGraph(graph('tower').input).scene);
        const transfer = layout.getTransferList(scene);
        const before = engine.getStats().frameId;
        engine.setScene(scene, path === 'lod' ? { lod } : {});
        engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 72 }, 0);
        const columns = scene.chunks[0]!.nodes;
        const fragment = scene.fragments[0]!;
        let released = false;
        const late: string[] = [];
        function watch<T extends object>(record: T, key: keyof T, trigger = false) {
          const value = record[key];
          Object.defineProperty(record, key, {
            get() {
              if (released) {
                late.push(String(key));
              } else if (trigger) {
                engine.setGraph(graph('B'), { lod });
                released = true;
                structuredClone(null, { transfer });
              }
              return value;
            },
          });
        }
        function arm(field: 'fragmentIndex' | 'u' | 'logicalContainerId') {
          events.length = 0;
          watch(scene, 'fragments');
          watch(fragment, 'logicalContainerId', field === 'logicalContainerId');
          watch(fragment, 'fragmentId');
          watch(columns, 'fragmentIndex', field === 'fragmentIndex');
          watch(columns, 'u', field === 'u');
          watch(columns, 'v');
        }
        return { before, arm, result: () => ({ released, late, events }) };
      }
      return { engine, install };
    },
    { viewMode, path, controlled },
  );
}

for (const path of ['direct', 'lod'] as const) {
  for (const viewMode of ['plan', 'isometric'] as const) {
    test(`stops public commands when the host reclaims the ${path} snapshot in ${viewMode}`, async ({
      page,
    }) => {
      const lab = await open(page, viewMode, path, true);
      const actions = [
        'getTarget',
        'flyToEntity',
        'select',
        'setHover',
        'setFocus',
        'sync',
      ] as const;
      for (const action of actions) {
        const scene = await lab.evaluateHandle(({ install }) => install());
        await rendered(page, await scene.evaluate(({ before }) => before));
        const result = await scene.evaluate(({ arm, result }, action) => {
          const { engine } = window.runtimeLab;
          // Focus and sync build a highlight before resolving any event target.
          arm(action === 'setFocus' || action === 'sync' ? 'u' : 'fragmentIndex');
          let error: string | undefined;
          try {
            if (action === 'flyToEntity') {
              engine.flyToEntity('tower');
            } else if (action === 'sync') {
              engine.interaction.sync({ selection: ['tower'], hover: 'tower' });
            } else {
              engine.interaction[action]('tower');
            }
          } catch (reason) {
            if (!(reason instanceof RangeError)) {
              throw reason;
            }
            error = reason.message;
          }
          return { ...result(), error };
        }, action);
        expect(result, action).toEqual({
          released: true,
          late: [],
          events: [],
          error: 'Interaction installation changed',
        });
      }
      await expect
        .poll(() => lab.evaluate(({ engine }) => engine.interaction.getTarget('B')?.id))
        .toBe('B');
    });

    test(`stops preparing stationary hover on a released ${path} snapshot in ${viewMode}`, async ({
      page,
    }) => {
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      const lab = await open(page, viewMode, path, viewMode === 'plan');
      const scene = await lab.evaluateHandle(({ install }) => install());
      await rendered(page, await scene.evaluate(({ before }) => before));
      const point = await lab.evaluate(({ engine }) =>
        engine.project(1.5, 1.5, 0.36, { x: 0, y: 0 }),
      );
      await page.mouse.move(point.x + 155, point.y);
      await scene.evaluate(({ arm }) => {
        // The hit uses the node's container ID. Building the event reads the fragment's ID.
        arm('logicalContainerId');
        window.runtimeLab.engine.panBy(155, 0);
      });
      await expect
        .poll(() => lab.evaluate(({ engine }) => engine.interaction.getTarget('B')?.id))
        .toBe('B');
      expect(await scene.evaluate(({ result }) => result())).toEqual({
        released: true,
        late: [],
        events: [],
      });
      expect(errors).toEqual([]);
    });
  }
}

test('stops direct hit validation when a hit getter replaces the snapshot', async ({ page }) => {
  await runtimePage(page);
  const results = await page.evaluate(() => {
    const { api, layout } = window.runtimeLab;
    const methods = ['applyClickHit', 'applyHoverHit'] as const;
    return methods.map((method) => {
      const snapshot = layout.packScene(layout.buildFlatScene({ nodeCount: 100 }));
      const transfer = layout.getTransferList(snapshot);
      const next = structuredClone(snapshot);
      const controller = api.createInteractionController({ snapshot });
      const { geometryRevision } = snapshot;
      let late = 0;
      Object.defineProperty(snapshot, 'geometryRevision', {
        get() {
          late++;
          return geometryRevision;
        },
      });
      let error: string | undefined;
      try {
        controller[method]({
          kind: 'background',
          geometryRevision,
          get worldPoint() {
            controller.setScene(next);
            structuredClone(null, { transfer });
            return { u: 0, v: 0, z: 0 };
          },
        });
      } catch (reason) {
        if (!(reason instanceof RangeError)) {
          throw reason;
        }
        error = reason.message;
      }
      return { replaced: controller.snapshot === next, late, error };
    });
  });
  for (const result of results) {
    expect(result).toEqual({ replaced: true, late: 0, error: 'Interaction installation changed' });
  }
});
