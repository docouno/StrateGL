import { expect, test } from '@playwright/test';
import { rendered, runtimePage } from './runtime-fixture';

for (const dpr of [1, 2]) {
  test.describe(`ground and decoration at DPR ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });

    test('submits the edge of a corridor stroke outside the strict frustum', async ({ page }) => {
      await runtimePage(page);
      await page.evaluate(() => {
        const { api, layout, mount } = window.runtimeLab;
        const origin = { u: 1_000_000, v: -1_000_000 };
        const scene = layout.packScene({
          origin,
          containers: [],
          fragments: [],
          nodes: [],
          landmarks: [],
          placements: [],
          edges: [],
          routes: [],
          corridors: [
            {
              id: 'outside',
              points: [
                { u: origin.u - 0.2, v: origin.v + 1 },
                { u: origin.u - 0.2, v: origin.v + 14 },
              ],
            },
          ],
        });
        const worldPack = {
          ...api.Prisms,
          field: { ...api.Prisms.field, outlineWidthCss: 8 },
        };
        const engine = mount({ scene, worldPack, viewMode: 'plan' });
        engine.flyTo({ centerU: origin.u + 32, centerV: origin.v + 8, zoom: 10 }, 0);
      });
      await rendered(page);
      const proof = await page.evaluate(() => {
        const { engine, pixel } = window.runtimeLab;
        const { frameId, visibleInstances } = engine.getStats();
        return { frameId, visibleInstances, stroke: pixel(0.5, 210), bg: pixel(15, 210) };
      });
      expect(proof.visibleInstances).toBe(0);
      expect(proof.stroke[0]!).toBeGreaterThan(proof.bg[0]! + 100);
      await page.evaluate(() => window.runtimeLab.engine.panBy(-12, 0));
      await rendered(page, proof.frameId);
      expect(await page.evaluate(() => window.runtimeLab.pixel(0.5, 210))).toEqual(proof.bg);
    });

    test('retains the edge of an offscreen contact ring at Full detail', async ({ page }) => {
      await runtimePage(page);
      await page.evaluate(() => {
        const { api, layout, mount, scene } = window.runtimeLab;
        const fixture = scene(0, 1, -2.1);
        const snapshot = layout.packScene({
          ...fixture,
          fragments: [{ ...fixture.fragments[0]!, u: -50, spanU: 16 }],
          nodes: [
            {
              ...fixture.nodes[0]!,
              ports: [{ id: 'right', side: 'uMax', u: 1, v: 0.5, z: 0 }],
            },
          ],
        });
        const worldPack = {
          ...api.Prisms,
          field: {
            ...api.Prisms.field,
            contact: { widthCss: 3, radiusWorld: 0.4 },
          },
        };
        const engine = mount({ scene: snapshot, worldPack, viewMode: 'plan' });
        engine.flyTo({ centerU: 32, centerV: 1.5, zoom: 10 }, 0);
      });
      await rendered(page);
      const proof = await page.evaluate(() => {
        const { engine, pixel, trace } = window.runtimeLab;
        const { frameId, visibleInstances, detail } = engine.getStats();
        return {
          frameId,
          visibleInstances,
          detail,
          volumeDraws: trace.indexed.length,
          ring: pixel(3.25, 210),
          bg: pixel(15, 210),
        };
      });
      expect(proof).toMatchObject({ visibleInstances: 0, detail: 'full', volumeDraws: 0 });
      expect(proof.ring[1]!).toBeGreaterThan(proof.bg[1]! + 60);
      await page.evaluate(() => {
        window.runtimeLab.engine.flyTo({ centerU: 320 / 7, centerV: 1.5, zoom: 7 }, 0);
      });
      await rendered(page, proof.frameId);
      expect(
        await page.evaluate(() => {
          const { engine, pixel } = window.runtimeLab;
          const { visibleInstances, detail } = engine.getStats();
          return { visibleInstances, detail, atRing: pixel(2, 210) };
        }),
      ).toEqual({ visibleInstances: 0, detail: 'coarse', atRing: proof.bg });
    });
  });
}
