import { expect, test } from '@playwright/test';
import { rendered, runtimePage } from './runtime-fixture.js';

for (const viewMode of ['plan', 'isometric'] as const) {
  for (const path of ['direct', 'lod'] as const) {
    test(`stops native input when the host reclaims the ${path} snapshot in ${viewMode}`, async ({
      page,
    }) => {
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await runtimePage(page);
      const lab = await page.evaluateHandle(
        ({ viewMode, path }) => {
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
          const engine = mount({ graph: graph('A'), lod, viewMode });
          const surface = window.runtimeLab.canvas.parentElement!;
          function install(split: boolean) {
            const scene = layout.packScene(layout.layoutGraph(graph('tower').input).scene);
            const columns = scene.chunks[0]!.nodes;
            if (split) {
              // Separate backing buffers exercise attachment checks for each column.
              Object.defineProperty(columns, 'u', { value: columns.u.slice() });
            }
            const transfer = layout.getTransferList(scene);
            const before = engine.getStats().frameId;
            engine.setScene(scene, path === 'lod' ? { lod } : {});
            engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 72 }, 0);
            let released = false;
            let lateReads = 0;
            function watch<T extends object>(record: T, key: keyof T, trigger = 0) {
              const value = record[key];
              Object.defineProperty(record, key, {
                get() {
                  if (released) {
                    lateReads++;
                  } else if (--trigger === 0) {
                    engine.setGraph(graph('B'), { lod });
                    released = true;
                    structuredClone(null, { transfer });
                  }
                  return value;
                },
              });
            }
            function arm(action: string) {
              const key = action.startsWith('Home');
              const phase = key
                ? 'keydown'
                : action === 'up' || action === 'down'
                  ? 'pointer' + action
                  : 'pointermove';
              surface.addEventListener(
                phase,
                () => {
                  watch(scene, 'chunks');
                  if (action === 'Home') {
                    watch(scene.fragments[0]!, 'u', 1);
                  } else if (action === 'validate') {
                    // Picking reads the column once. The controller checks the result against it.
                    watch(columns, 'fragmentIndex', 2);
                  } else if (action.endsWith('column')) {
                    watch(columns, 'u', 1);
                    watch(columns, 'v');
                  } else {
                    watch(scene, 'geometryRevision', 1);
                  }
                },
                { once: true, capture: true },
              );
            }
            return { before, arm, result: () => ({ released, lateReads }) };
          }
          return { engine, surface, install };
        },
        { viewMode, path },
      );
      for (const action of ['move', 'down', 'up', 'Home', 'column', 'validate', 'Home column']) {
        const scene = await lab.evaluateHandle(
          ({ install }, split) => install(split),
          action === 'Home column',
        );
        await rendered(page, await scene.evaluate(({ before }) => before));
        const point = await lab.evaluate(({ engine, surface }) => {
          surface.focus();
          return engine.project(1.5, 1.5, 0.36, { x: 0, y: 0 });
        });
        if (action === 'down' || action === 'up') {
          await page.mouse.move(point.x, point.y);
        }
        if (action === 'up') {
          await page.mouse.down();
        }
        await scene.evaluate(({ arm }, action) => arm(action), action);
        if (action.startsWith('Home')) {
          await page.keyboard.press('Home');
        } else if (action === 'down' || action === 'up') {
          if (action === 'down') {
            await page.mouse.down();
          }
          await page.mouse.up();
        } else {
          await page.mouse.move(point.x, point.y);
        }
        expect(await scene.evaluate(({ result }) => result()), action).toEqual({
          released: true,
          lateReads: 0,
        });
        await expect
          .poll(() => lab.evaluate(({ engine }) => engine.interaction.getTarget('B')?.id))
          .toBe('B');
        expect(
          await lab.evaluate(({ engine: { interaction } }) => ({
            hover: interaction.hoveredId,
            focus: interaction.focusedId,
            selection: interaction.selection,
          })),
          action,
        ).toEqual({ hover: null, focus: null, selection: [] });
      }
      expect(errors).toEqual([]);
    });
  }
}
