import { expect, test } from '@playwright/test';
import { rendered, runtimePage } from './runtime-fixture.js';

test('renders a scene at the volume coordinate limit and rejects an out-of-range replacement', async ({
  page,
}) => {
  await runtimePage(page);
  const top = await page.evaluate(() => {
    const lab = window.runtimeLab;
    const input = lab.scene(0, 1);
    const scene = lab.layout.packScene({
      ...input,
      placements: [{ ...input.placements[0]!, baseZ: 2 ** 32, heightEnvelope: 2 ** 32 }],
    });
    lab.mount({ scene });
    return scene.chunks[0]!.bounds.maxHeightZ;
  });
  expect(top).toBe(2 ** 33);
  await rendered(page);

  const updated = await page.evaluate(() => {
    const { engine, trace, resetTrace, gl } = window.runtimeLab;
    const before = engine.getStats().frameId;
    resetTrace();
    const patch = engine.patchAttribute('test-0', 'metric', 1);
    const wroteRange = trace.writes.some(({ method }) => method === 'bufferSubData');
    engine.setViewMode('plan');
    engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 64 }, 0);
    return { before, patch, wroteRange, error: gl.getError() };
  });
  expect(updated.patch).toMatchObject({ key: 'metric', attributeRevision: 1 });
  expect(updated.wroteRange).toBe(true);
  expect(updated.error).toBe(0);
  await rendered(page, updated.before);

  const proof = await page.evaluate(async () => {
    const { engine, layout, pixel, scene, ticks } = window.runtimeLab;
    const input = scene(0, 1);
    const invalid = layout.packScene({
      ...input,
      placements: [{ ...input.placements[0]!, baseZ: 2 ** 32 + 1024, heightEnvelope: 2 ** 32 }],
    });
    const before = engine.getStats().frameId;
    const color = pixel(320, 210);
    let rejected = false;
    try {
      engine.setScene(invalid);
    } catch (error) {
      rejected = error instanceof RangeError;
    }
    await ticks(2);
    return {
      rejected,
      color,
      field: pixel(240, 210),
      preserved: pixel(320, 210),
      sameFrame: engine.getStats().frameId === before,
      stats: engine.getStats(),
    };
  });
  expect(proof.color).not.toEqual(proof.field);
  expect(proof.preserved).toEqual(proof.color);
  expect(proof.rejected).toBe(true);
  expect(proof.sameFrame).toBe(true);
  expect(proof.stats).toMatchObject({ state: 'ready', viewMode: 'plan', visibleInstances: 1 });
});
