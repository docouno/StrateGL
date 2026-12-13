import { expect, test } from '@playwright/test';
import { runtimePage, startFrames } from './runtime-fixture.js';

for (const path of ['direct', 'lod'] as const) {
  for (const controlled of [false, true]) {
    const state = controlled ? 'controlled' : 'internal';
    test(`rechecks ${state} pointer hits after a ${path} shape edit during target reads`, async ({
      page,
    }) => {
      await runtimePage(page, { manual: true });
      const lab = await page.evaluateHandle(
        ({ path, controlled }) => {
          const { layout, mount, step } = window.runtimeLab;
          const input = {
            containers: [{ id: 'owner', parentId: null }],
            nodes: [{ id: 'tower', containerId: 'owner', attributes: { metric: 1 } }],
            landmarks: [],
            edges: [],
          };
          const scene = layout.packScene(layout.layoutGraph(input).scene);
          const lod = { maxInstances: 4096 };
          const hover: string[] = [];
          const clicks: string[] = [];
          const engine = mount({
            graph: {
              input,
              version: { source: 'a', data: '1', access: 'a', layout: 'l', view: 'v' },
            },
            lod,
            viewMode: 'isometric',
            interaction: {
              ...(controlled ? { selection: [], hover: null } : {}),
              onSelectionChange({ next, source, hit }) {
                clicks.push(`${source}:${hit?.kind}`);
                if (controlled) {
                  engine.interaction.sync({ selection: next });
                }
              },
              onHoverChange({ next, source, hit }) {
                hover.push(`${source}:${hit?.kind}`);
                if (controlled) {
                  engine.interaction.sync({ hover: next?.id ?? null });
                }
              },
            },
          });
          engine.setScene(scene, path === 'lod' ? { lod } : {});
          engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 72 }, 0);
          const fragment = scene.fragments[0]!;
          const id = fragment.logicalContainerId;
          function arm(read: number) {
            Object.defineProperty(fragment, 'logicalContainerId', {
              configurable: true,
              get() {
                if (--read === 0) {
                  engine.patchAttribute('tower', 'metric', 0);
                }
                return id;
              },
            });
          }
          function sample() {
            return {
              metric: scene.nodes[0]!.attributes['metric'],
              hover: hover.slice(),
              hovered: engine.interaction.hoveredId,
              clicks: clicks.slice(),
              selection: engine.interaction.selection,
            };
          }
          return { arm, sample, step, engine, hover, clicks };
        },
        { path, controlled },
      );
      await startFrames(page);
      // The first read validates the hit. The second builds the event target.
      for (const read of [1, 2]) {
        await page.mouse.move(1, 1);
        const point = await lab.evaluate(({ engine, hover, clicks, step, arm }, read) => {
          engine.interaction.clearSelection();
          engine.patchAttribute('tower', 'metric', 1);
          step();
          hover.length = clicks.length = 0;
          arm(read);
          return engine.project(1.5, 1.5, 0.995, { x: 0, y: 0 });
        }, read);
        await page.mouse.move(point.x, point.y);
        expect(await lab.evaluate(({ sample }) => sample())).toMatchObject({
          metric: 0,
          hover: [],
          hovered: null,
        });
        const click = await lab.evaluate(({ sample, step, engine }, controlled) => {
          step();
          const after = sample();
          engine.patchAttribute('tower', 'metric', 1);
          step();
          // A low hit stays on the tower. The higher one falls through to its owner.
          return { after, ...engine.project(1.5, 1.5, controlled ? 0.36 : 0.995, { x: 0, y: 0 }) };
        }, controlled);
        expect(click.after).toMatchObject({ hover: ['pointer:container'], hovered: 'owner' });
        await page.mouse.move(click.x, click.y);
        await page.mouse.down();
        await lab.evaluate(({ arm }, read) => arm(read), read);
        await page.mouse.up();
        expect(await lab.evaluate(({ sample }) => sample())).toMatchObject({
          metric: 0,
          clicks: [],
          selection: [],
        });
        const result = await lab.evaluate(({ sample, step }) => {
          step();
          step();
          return sample();
        });
        expect(result).toMatchObject({
          clicks: controlled ? ['pointer:node'] : [],
          selection: controlled ? ['tower'] : [],
          hovered: controlled ? 'tower' : 'owner',
        });
      }
    });
  }
}
