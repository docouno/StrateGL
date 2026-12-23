import { expect, test, type Page } from '@playwright/test';
import type { PlacementMode, ViewMode } from 'strategl';
import { runtimePage, startFrames } from './runtime-fixture.js';

async function open(page: Page, viewMode: ViewMode) {
  await runtimePage(page, { manual: true });
  const handle = await page.evaluateHandle(
    ({ viewMode }) => {
      const { layout, mount, step, host, pixel, submissions } = window.runtimeLab;
      host.style.height = '480px';
      const root = { id: 'r', parentId: null };
      const children = Array.from({ length: 9 }, (_, i) => ({ id: 'c' + i, parentId: 'r' }));
      function grid(placement: PlacementMode) {
        return layout.packScene(
          layout.layoutGraph(
            {
              containers: [root, ...children],
              nodes: children.map(({ id }) => ({
                id: 'n' + id,
                containerId: id,
                footprint: [14, 14],
              })),
              landmarks: [],
              edges: [],
            },
            { placementMode: () => placement, minFreeSlots: 0, reserveRatio: 0 },
          ),
        );
      }
      const engine = mount({ scene: grid('docked'), viewMode, theme: 'dark' });
      // Locate the brightest red sample within the antialiased edge.
      function red(u: number, v: number) {
        const { x, y } = engine.project(u, v, 0, { x: 0, y: 0 });
        let brightest = 0;
        for (const i of [-0.5, 0.5]) {
          for (const j of [-0.5, 0.5]) {
            brightest = Math.max(brightest, pixel(x + i, y + j)[0]!);
          }
        }
        return brightest;
      }
      function stats() {
        const { frameId, submittedInstances, visibleInstances, detail, idle } = engine.getStats();
        const actual = submissions.at(-1)!.instances;
        if (frameId === 0 || submittedInstances !== actual) {
          throw new Error('Unaccounted draw');
        }
        return { submittedInstances, visibleInstances, detail, idle };
      }
      function render(placement: PlacementMode, budget?: number, centerU?: number) {
        // A fresh snapshot gives each budget a cold admission order.
        const map = grid(placement);
        engine.setScene(map, budget ? { lod: { maxInstances: budget } } : {});
        const west = map.fragments.find((f) => f.logicalContainerId === 'c1')!;
        const u = west.u + west.spanU;
        engine.flyTo({ centerU: centerU ?? u, centerV: 10, zoom: 32 }, 0);
        step();
        // Prisms has a red channel of 21 on the field, 135 on a guide
        // and 225 on an outline. Sample the full doorway and the chunk cut.
        const samples = [8.75, 9.25, 9.7, 10, 10.3, 10.75, 11.25, 15.875, 16, 16.125]
          .map((v) => (red(u, v) > 155 ? '#' : '.'))
          .join('');
        const left = engine.project(u - 0.25, 10, 0, { x: 0, y: 0 });
        const right = engine.project(u + 0.25, 10, 0, { x: 0, y: 0 });
        return { ...stats(), samples, left, right, center: red(u + 2, 10) };
      }
      function select() {
        engine.interaction.select('c1');
        step();
        const shown = { ...stats(), selected: red(34, 10) };
        engine.interaction.clearSelection();
        step();
        return shown;
      }
      function reserve() {
        const snapshot = layout.packScene(
          layout.layoutGraph(
            {
              containers: [root, { id: 'a', parentId: 'r' }],
              nodes: [
                { id: 'one', containerId: 'r' },
                { id: 'two', containerId: 'a' },
              ],
              landmarks: [],
              edges: [],
            },
            { placementMode: () => 'docked', minFreeSlots: 100, reserveRatio: 0 },
          ),
        );
        engine.setScene(snapshot, { lod: { maxInstances: 4096 } });
        return [16, 64, 16].map((zoom) => {
          engine.flyTo({ centerU: 13.5, centerV: 23, zoom }, 0);
          step();
          return {
            ...stats(),
            gap: red(13.5, 23),
            side: red(14.25, 23),
            rightEdge: engine.project(4, 24, 0, { x: 0, y: 0 }).x,
          };
        });
      }
      return { render, select, reserve };
    },
    { viewMode },
  );
  await startFrames(page);
  return handle;
}

for (const mode of ['plan', 'isometric'] as const) {
  test('shows the shared ground and the complete selected contour in ' + mode, async ({ page }) => {
    const probe = await open(page, mode);
    for (const budget of [undefined, 4096]) {
      const result = await probe.evaluate(({ render, select }, limit) => {
        const separated = render('separated', limit);
        const continuous = render('continuous', limit);
        const selected = select();
        const docked = render('docked', limit);
        const outlined = select();
        return { separated, continuous, selected, docked, outlined };
      }, budget);
      const { separated, continuous, selected, docked, outlined } = result;
      expect(separated.samples).toBe('##########');
      expect(separated.center).toBeLessThan(155);
      expect(continuous.samples).toBe('..........');
      expect(docked.samples).toBe('##...#####');
      for (const [normal, highlight] of [
        [continuous, selected],
        [docked, outlined],
      ] as const) {
        expect(normal.idle).toBe(true);
        expect(highlight.submittedInstances).toBe(normal.submittedInstances + 8);
        expect(highlight.selected).toBeGreaterThan(normal === docked ? 100 : 200);
        if (normal === docked) {
          expect(highlight.selected).toBeLessThan(195);
        }
      }
    }
    const frames = await probe.evaluate(({ reserve }) => reserve());
    expect(frames[0]!.rightEdge).toBeGreaterThan(0);
    expect(frames[1]!.rightEdge).toBeLessThan(0);
    expect(frames[1]!.visibleInstances).toBe(0);
    expect(frames[0]).toEqual(frames[2]);
    for (const frame of frames) {
      expect(frame.gap).toBeLessThan(155);
      expect(frame.side).toBeGreaterThan(155);
    }
    await page.evaluate(() => window.runtimeLab.engine.dispose());
  });
}

test('replaces a closed side with one shared opening at the instance limit', async ({ page }) => {
  const probe = await open(page, 'plan');
  for (const u of [29, 34]) {
    for (const budget of [8, 23, 24]) {
      const frame = await probe.evaluate(
        ({ render }, { budget, u }) => render('docked', budget, u),
        { budget, u },
      );
      const hover = [];
      for (const { x, y } of [frame.left, frame.right]) {
        await page.mouse.move(x, y);
        hover.push(await page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId));
      }
      await page.mouse.move(700, 300);
      expect(frame.idle).toBe(true);
      if (budget === 8) {
        expect(hover).toEqual(['r', 'r']);
        expect(frame.submittedInstances).toBe(8);
        expect(frame.samples).toBe('..........');
      } else if (budget === 23) {
        expect(hover).toEqual(u === 29 ? ['c1', 'r'] : ['r', 'c2']);
        expect(frame.submittedInstances).toBe(u === 29 ? 22 : 18);
        expect(frame.samples).toBe('##########');
      } else {
        expect(hover).toEqual(['c1', 'c2']);
        expect(frame.submittedInstances).toBe(23);
        expect(frame.samples).toBe('##...#####');
      }
    }
  }
  await page.evaluate(() => window.runtimeLab.engine.dispose());
});
