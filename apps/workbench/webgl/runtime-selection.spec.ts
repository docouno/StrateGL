import { expect, test } from '@playwright/test';
import { rendered, runtimePage } from './runtime-fixture.js';

test('only commits controlled selection accepted by the host and drops taps from a replaced scene', async ({
  page,
}) => {
  await runtimePage(page);
  const proposals: string[] = [];
  await page.exposeFunction('recordRuntimeSelection', (target: string) => {
    proposals.push(target);
  });
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    const record = Reflect.get(window, 'recordRuntimeSelection') as (id: string) => Promise<void>;
    lab.mount({
      scene: lab.layout.packScene(lab.scene()),
      viewMode: 'plan',
      interaction: {
        selection: [],
        onSelectionChange(event) {
          record(event.target?.id ?? 'background').catch((error: unknown) => reportError(error));
          if (event.target?.id === 'test-1') {
            lab.engine.interaction.sync({ selection: event.next });
          }
        },
      },
    });
  });
  await rendered(page);
  const before = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    engine.flyTo({ centerU: 2, centerV: 1.5, zoom: 60 }, 0);
    return engine.getStats().frameId;
  });
  await rendered(page, before);
  const point = await page.evaluate(() => {
    const lab = window.runtimeLab;
    const p = lab.engine.project(1.5, 1.5, 0, { x: 0, y: 0 });
    lab.holdFrames(true);
    lab.engine.panBy(-120, 0);
    return { ...p, id: lab.engine.getStats().frameId };
  });
  await page.mouse.click(point.x, point.y);
  await expect.poll(() => proposals.slice()).toEqual(['test-0']);
  expect(await page.evaluate(() => window.runtimeLab.engine.interaction.selection)).toEqual([]);
  expect(await page.evaluate(() => window.runtimeLab.engine.getStats().frameId)).toBe(point.id);
  await page.evaluate(() => window.runtimeLab.holdFrames(false));
  await rendered(page, point.id);
  await expect.poll(() => page.evaluate(() => window.runtimeLab.engine.getStats().idle)).toBe(true);
  const contour = await page.evaluate(() => {
    const { engine, pixel } = window.runtimeLab;
    const p = engine.project(3, 1.5, 0, { x: 0, y: 0 });
    return { x: p.x - 1, y: p.y, color: pixel(p.x - 1, p.y) };
  });
  await page.mouse.click(point.x, point.y);
  await expect.poll(() => proposals.slice()).toEqual(['test-0', 'test-1']);
  expect(await page.evaluate(() => window.runtimeLab.engine.interaction.selection)).toEqual([
    'test-1',
  ]);
  await expect
    .poll(() =>
      page.evaluate(({ x, y }) => {
        const { pixel } = window.runtimeLab;
        return pixel(x, y);
      }, contour),
    )
    .not.toEqual(contour.color);

  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.holdFrames(true);
    lab.engine.setScene(lab.layout.packScene(lab.scene(0, 2, 4)));
  });
  await page.mouse.click(point.x, point.y);
  const beforeNew = await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.holdFrames(false);
    return lab.engine.getStats().frameId;
  });
  await rendered(page, beforeNew);
  await page.evaluate(() => window.runtimeLab.ticks(2));
  expect(proposals).toEqual(['test-0', 'test-1']);
  expect(await page.evaluate(() => window.runtimeLab.engine.interaction.selection)).toEqual([
    'test-1',
  ]);
});
