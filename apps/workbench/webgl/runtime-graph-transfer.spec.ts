import { expect, test } from '@playwright/test';
import { rendered, runtimePage } from './runtime-fixture.js';

// Some reads happen only after a navigation key has built the focus table.
const actions = [
  ['move', 'pointermove'],
  ['down', 'pointerdown'],
  ['up', 'pointerup'],
  ['Home', 'keydown'],
  ['column', 'pointermove'],
  ['validate', 'pointermove'],
  ['Home column', 'keydown'],
  ['focus sort', 'keydown'],
  ['focus cached ID', 'keydown', 'End'],
  ['focus landmark', 'aria', 'Home'],
  ['focus sibling', 'aria'],
] as const;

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
          function install([action, phase]: (typeof actions)[number]) {
            const hierarchy = action.startsWith('focus');
            const input = hierarchy
              ? {
                  containers: [
                    { id: 'owner', parentId: null },
                    { id: 'left', parentId: 'owner' },
                    { id: 'right', parentId: 'owner' },
                  ],
                  nodes: [{ id: 'tower', containerId: 'left' }],
                  landmarks: [{ id: 'marker', containerId: 'right', kind: 'tower' }],
                  edges: [],
                }
              : graph('tower').input;
            const scene = layout.packScene(layout.layoutGraph(input).scene);
            const columns = scene.chunks[0]!.nodes;
            const fragments = scene.fragments;
            if (action === 'Home column') {
              // Separate backing buffers exercise attachment checks for each column.
              Object.defineProperty(columns, 'u', { value: columns.u.slice() });
            }
            const transfer = layout.getTransferList(scene);
            const before = engine.getStats().frameId;
            engine.setScene(scene, path === 'lod' ? { lod } : {});
            engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: hierarchy ? 12 : 72 }, 0);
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
                    if (hierarchy) {
                      // The host can also release its record tables after setGraph returns.
                      Reflect.set(fragments, 'length', 0);
                    }
                  }
                  return value;
                },
              });
            }
            function arm() {
              if (phase === 'aria') {
                watch(scene, 'fragments');
                watch(scene, 'chunks');
                if (action === 'focus landmark') {
                  watch(scene.landmarks[0]!, 'id', 1);
                  watch(scene.landmarks[0]!, 'kind');
                  engine.interaction.setFocus('marker');
                } else {
                  watch(
                    fragments.find((f) => f.logicalContainerId === 'right')!,
                    'v',
                    1,
                  );
                  watch(
                    fragments.find((f) => f.logicalContainerId === 'left')!,
                    'v',
                  );
                  engine.interaction.setFocus('left');
                }
                return;
              }
              surface.addEventListener(
                phase,
                () => {
                  watch(scene, 'chunks');
                  if (action === 'Home' || action === 'focus sort') {
                    watch(scene, 'fragments');
                    watch(fragments[0]!, 'u', 1);
                    watch(fragments[0]!, 'v');
                  } else if (action === 'focus cached ID') {
                    watch(scene.containers[0]!, 'id');
                    watch(scene.containers, 0, 1);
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
      for (const scenario of actions) {
        const [action, phase, warm] = scenario;
        const scene = await lab.evaluateHandle(({ install }, entry) => install(entry), scenario);
        await rendered(page, await scene.evaluate(({ before }) => before));
        const point = await lab.evaluate(({ engine, surface }) => {
          surface.focus();
          return engine.project(1.5, 1.5, 0.36, { x: 0, y: 0 });
        });
        if (phase === 'pointerdown' || phase === 'pointerup') {
          await page.mouse.move(point.x, point.y);
        }
        if (phase === 'pointerup') {
          await page.mouse.down();
        }
        if (warm) {
          await page.keyboard.press(warm);
          expect(await lab.evaluate(({ engine }) => engine.interaction.focusedId)).not.toBeNull();
        }
        await scene.evaluate(({ arm }) => arm());
        if (phase === 'keydown') {
          await page.keyboard.press('Home');
        } else if (phase === 'pointerdown' || phase === 'pointerup') {
          if (phase === 'pointerdown') {
            await page.mouse.down();
          }
          await page.mouse.up();
        } else if (phase === 'pointermove') {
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
          await lab.evaluate(({ engine: { interaction }, surface }) => ({
            hover: interaction.hoveredId,
            focus: interaction.focusedId,
            selection: interaction.selection,
            active: surface.getAttribute('aria-activedescendant'),
          })),
          action,
        ).toEqual({ hover: null, focus: null, selection: [], active: null });
      }
      expect(errors).toEqual([]);
    });
  }
}
