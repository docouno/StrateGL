import { expect, test } from '@playwright/test';
import { pyramidPage, ready, version } from './pyramid-fixture.js';

test('limits names to their snapshot across graph and pyramid installations', async ({ page }) => {
  await pyramidPage(page);
  await ready(page);
  const fixture = await page.evaluateHandle((version) => {
    const { engine, scene, layout, resetTrace, step, trace } = window.runtimeLab;
    const map = window.pyramidLab.scene;
    const input = scene();
    const snapshot = layout.packScene(input);
    const graph = { input, version };
    const lod = { maxInstances: 32_000 };
    const labels = [{ kind: 'node', id: 'test-0', text: 'Gate 👩‍🚀 2', priority: 1 }] as const;
    function rejected(change: () => void) {
      try {
        change();
        return false;
      } catch (error) {
        return error instanceof Error && error.message.includes('scene snapshot');
      }
    }
    function draw(text: string) {
      engine.setScene(snapshot, { labels: [{ ...labels[0], text }] });
      engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 40 }, 0);
      resetTrace();
      step();
      return trace.labelDraws.map(({ instances }) => instances);
    }
    return {
      draw,
      invalid() {
        // Bypass TypeScript to check that JS callers cannot silently lose the current scene.
        const unsupported: { lod: typeof lod } = Object.assign({ lod }, { labels });
        const invalidGraph = rejected(() => engine.setGraph(graph, unsupported));
        const invalidMap = rejected(() => engine.setScene(map, unsupported));
        resetTrace();
        engine.panBy(1, 0);
        step();
        return {
          invalidGraph,
          invalidMap,
          rows: trace.labelDraws.map((draw) => draw.instances),
          uploads: trace.labelUploads,
        };
      },
      open(source: 'graph' | 'pyramid') {
        resetTrace();
        if (source === 'graph') {
          engine.setGraph(graph, { lod });
        } else {
          engine.setScene(map, { lod });
        }
        return rejected(() => engine.setLabels(labels));
      },
      verify() {
        const refused = rejected(() => engine.setLabels(labels));
        const draws = trace.labelDraws.length;
        engine.setScene(null);
        return {
          refused,
          draws,
          uploads: trace.labelUploads,
          cleared: rejected(() => engine.setLabels([])),
        };
      },
    };
  }, version);

  expect(await fixture.evaluate((f) => f.draw('Gate 👩‍🚀 2'))).toEqual([3]);
  expect(await fixture.evaluate((f) => f.invalid())).toEqual({
    invalidGraph: true,
    invalidMap: true,
    rows: [3],
    uploads: 0,
  });
  expect(await fixture.evaluate((f) => f.open('graph'))).toBe(true);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { engine, step } = window.runtimeLab;
        step();
        return engine.interaction.getTarget('test-0')?.id;
      }),
    )
    .toBe('test-0');
  expect(await fixture.evaluate((f) => f.verify())).toEqual({
    refused: true,
    draws: 0,
    uploads: 0,
    cleared: true,
  });

  expect(await fixture.evaluate((f) => f.draw('東京駅'))).toEqual([5]);
  expect(await fixture.evaluate((f) => f.open('pyramid'))).toBe(true);
  await ready(page);
  expect(await fixture.evaluate((f) => f.verify())).toEqual({
    refused: true,
    draws: 0,
    uploads: 0,
    cleared: true,
  });
  await fixture.dispose();
});
