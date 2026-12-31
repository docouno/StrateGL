import type { Page } from '@playwright/test';
import type { ScreenPoint } from 'strategl';
import { expect, frame, openApp, pixelDiff, test, waitIdle } from './app-fixture.js';
import {
  button,
  lines,
  nodeCenter,
  openRegion,
  query,
  setTargetSet,
  show,
  waitHostReady,
} from './question-fixture.js';

async function probe(page: Page, points: ScreenPoint[]) {
  const results = [];
  for (const { x, y } of points) {
    await page.mouse.move(x, y);
    await page.mouse.click(x, y);
    await waitIdle(page);
    const { hoveredId, selection } = await frame(page);
    results.push({
      hoveredId,
      selection,
      hit: await page.evaluate(() => window.appTrace.lastHit),
    });
  }
  return results;
}

for (const dpr of [1, 2]) {
  test.describe('Overlay region links at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    for (const mode of ['plan', 'isometric'] as const) {
      test(
        'keeps ' + mode + ' precomputed map targets, highlights, ink and hits intact',
        async ({ page }) => {
          await openApp(page, query.replace('mode=plan', 'mode=' + mode));
          await show(page).check();
          await waitHostReady(page);
          await openRegion(page, 'orders');
          await setTargetSet(page, 'fixed');

          const reqPt = await nodeCenter(page, 'requests');
          const peakPt = await nodeCenter(page, 'order-64');
          await page.mouse.click(reqPt.x, reqPt.y);
          await waitIdle(page);
          await button(page, '+ requests').click();
          await waitHostReady(page);
          await waitIdle(page);
          await lines(page).check();
          const line = page.locator('.question-lines line[data-target="requests"]');
          await expect(line).toBeVisible();

          // Non-selecting target highlight stays synchronized without altering selection.
          expect(await page.evaluate(() => window.appTrace.engine!.highlightedTargetIds)).toEqual([
            'requests',
          ]);
          expect((await frame(page)).selection).toEqual(['requests']);

          // Placing the card does not alter selection or target highlights.
          await button(page, 'Place').click();
          await page.mouse.click(peakPt.x, peakPt.y);
          await waitIdle(page);
          expect((await frame(page)).selection).toEqual(['requests']);
          await button(page, 'Auto').click();
          await waitIdle(page);

          // Verify line ink is painted and hiding lines removes that ink.
          const midpoint = await line.evaluate((el: SVGLineElement) => {
            const at = el.getPointAtLength(el.getTotalLength() / 2);
            const { x, y } = at.matrixTransform(el.getScreenCTM()!);
            return { x, y };
          });
          const clip = {
            x: Math.floor(midpoint.x) - 1,
            y: Math.floor(midpoint.y) - 1,
            width: 3,
            height: 3,
          };
          const ink = await page.screenshot({ clip });
          await lines(page).uncheck();
          expect(await pixelDiff(page, ink, await page.screenshot({ clip }))).toBeGreaterThan(0);
          await lines(page).check();
          await waitIdle(page);

          // Verify strict IDLE 0 FPS after settling.
          const idle = await page.evaluate(async () => {
            const read = () => {
              const { requests, writes, frames } = window.appTrace;
              return { requests, writes, frames: frames.length };
            };
            const start = read();
            await new Promise((resolve) => setTimeout(resolve, 300));
            return [start, read()];
          });
          expect(idle[0]).toEqual(idle[1]);

          // Clicking through the SVG line hits underlying map geometry identically with question on vs off.
          const points = [midpoint, peakPt, reqPt];
          const withLines = await probe(page, points);
          expect(withLines.slice(1)).toMatchObject([
            { hoveredId: 'order-64', selection: ['order-64'] },
            { hoveredId: 'requests', selection: ['requests'] },
          ]);

          await show(page).uncheck();
          await waitIdle(page);
          expect(await page.evaluate(() => window.appTrace.engine!.highlightedTargetIds)).toEqual(
            [],
          );
          expect(await probe(page, points)).toEqual(withLines);
        },
      );
    }
  });
}
