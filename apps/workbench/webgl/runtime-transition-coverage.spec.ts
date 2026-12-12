import { expect, test } from '@playwright/test';
import { summaryPage } from './runtime-summaries-fixture.js';
import { neighbors } from './summary-graph.js';

for (const mode of ['plan', 'isometric'] as const) {
  test('continues through a third destination in ' + mode, async ({ page }) => {
    await summaryPage(page, { manual: true, mode, pitch: 2.4 });
    const [start, coarse, third, join, halfway, full] = await page.evaluate(() => {
      const { step } = window.runtimeLab;
      const { pose } = window.summaryLab;
      pose(5);
      const start = step();
      const coarse = step(135);
      pose(11.25);
      return [start, coarse, step(13), step(32), step(90), step(90)];
    });
    expect(start).toMatchObject({ detail: 'summary', detailTransition: null, idle: false });
    expect(coarse).toMatchObject({
      detail: 'coarse',
      detailTransition: { weightB: 0.75, active: 'b' },
    });
    expect(third).toMatchObject({
      detail: 'coarse',
      detailTransition: { weightB: Math.fround(148 / 180), active: 'b' },
    });
    expect(join).toMatchObject({ detail: 'coarse', detailTransition: null, idle: false });
    expect(halfway).toMatchObject({
      detail: 'coarse',
      detailTransition: { weightB: 0.5, active: 'a' },
    });
    expect(full).toMatchObject({ detail: 'full', detailTransition: null, idle: true });
  });

  test(
    'switches between equal-sized sets without borrowing the other branch in ' + mode,
    async ({ page }) => {
      await summaryPage(page, {
        manual: true,
        mode,
        pitch: 2,
        center: 'P',
        maxInstances: 154,
        graph: neighbors(['L', 'R']),
      });
      const result = await page.evaluate(() => {
        const { step, engine } = window.runtimeLab;
        const { pose, scene } = window.summaryLab;
        const { interaction } = engine;
        function read(ms: number) {
          const stats = step(ms);
          const ids = [];
          for (const { id } of scene.nodes) {
            try {
              interaction.setHover(id);
              ids.push(id);
            } catch (error) {
              if (!(error instanceof RangeError)) {
                throw error;
              }
            }
          }
          interaction.setHover(null);
          return { stats, ids, selection: interaction.selection };
        }
        interaction.setFocus('L');
        pose(4, 'P');
        step();
        step(180);
        interaction.select('l1');
        interaction.setFocus('r0');
        return [read(0), read(90), read(1), read(89)];
      });
      const all = (owner: string) => Array.from({ length: 64 }, (_, i) => owner + i);
      for (const [i, { stats, ids, selection }] of result.entries()) {
        expect(stats).toMatchObject({ visibleInstances: 65, detail: 'mixed' });
        expect(ids).toEqual(i < 2 ? [...all('l'), 'r0'] : ['l0', ...all('r')]);
        expect(selection).toEqual(['l1']);
        if (i === 1 || i === 2) {
          expect(stats.detailTransition?.active).toBe(i === 1 ? 'a' : 'b');
          expect(stats.submittedInstances).toBeGreaterThan(154);
        } else {
          expect(stats.detailTransition).toBeNull();
        }
      }
    },
  );
}

test('discards an over-budget side while it is still weak and clears an unsupported root', async ({
  page,
}) => {
  await summaryPage(page, {
    manual: true,
    pitch: 2,
    maxInstances: 8,
    graph: {
      containers: [{ id: 'R', parentId: null }],
      nodes: [
        { id: 'a', containerId: 'R' },
        { id: 'b', containerId: 'R' },
      ],
      landmarks: [],
      edges: [],
    },
  });
  const result = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const { pose, scene } = window.summaryLab;
    pose(4);
    step();
    const mix = step(45);
    // Only the detailed cut reserves this contour. The summary still fits.
    engine.interaction.select('b');
    const summary = step();
    engine.interaction.select('a');
    const empty = step();
    const minimum = empty.requiredInstances!;
    function install(maxInstances: number) {
      engine.setScene(scene, { lod: { maxInstances } });
      return step();
    }
    const short = install(minimum - 1);
    pose(2);
    const exact = install(minimum);
    return { mix, summary, empty, short, exact, selection: engine.interaction.selection };
  });
  expect(result.mix).toMatchObject({ detailTransition: { weightB: 0.25, active: 'a' } });
  expect(result.summary).toMatchObject({ detail: 'summary', detailTransition: null, idle: true });
  for (const frame of [result.empty, result.short]) {
    expect(frame).toMatchObject({
      detail: 'empty',
      submittedInstances: 0,
      requiredInstances: 11,
      detailTransition: null,
      idle: true,
    });
  }
  expect(result.exact).toMatchObject({
    detail: 'summary',
    submittedInstances: 11,
    requiredInstances: null,
    detailTransition: null,
  });
  expect(result.selection).toEqual(['a']);
});
