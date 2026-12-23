import type { Page } from '@playwright/test';
import type { ScreenPoint } from 'strategl';
import { expect, frame, openApp, pixelDiff, projection, test, waitIdle } from './app-fixture.js';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const details = (page: Page) => button(page, 'Check deadlines · Details');

async function openQuestion(page: Page) {
  await openApp(page, 'scene=shared-corridors&mode=plan&motion=reduce&drawer=controls');
  await page.getByLabel('Show question').check();
}

async function linkHall(page: Page) {
  const hall = projection(await frame(page)).project(4, 26);
  await page.mouse.click(hall.x, hall.y);
  await button(page, '+ hall').click();
  await page.getByLabel('Show lines').check();
  await expect(page.locator('.question-lines line')).toHaveCount(1);
}

async function checkLink(page: Page, point: ScreenPoint) {
  const hall = projection(await frame(page)).project(4, 26, 0.36);
  const marker = (await page.locator('.question-marker').boundingBox())!;
  const ends = await page
    .locator('.question-lines line[data-target="hall"]')
    .evaluate((line: SVGLineElement) =>
      [0, line.getTotalLength()].map((distance) => {
        const { x, y } = line.getPointAtLength(distance).matrixTransform(line.getScreenCTM()!);
        return { x, y };
      }),
    );
  expect(marker.x + marker.width / 2).toBeCloseTo(point.x, 1);
  expect(marker.y + marker.height / 2).toBeCloseTo(point.y, 1);
  for (const [i, expected] of [point, hall].entries()) {
    expect(ends[i]!.x).toBeCloseTo(expected.x, 1);
    expect(ends[i]!.y).toBeCloseTo(expected.y, 1);
  }
}

test('keeps both ends aligned when tabbing to an action at the viewport edge', async ({ page }) => {
  await openQuestion(page);
  await linkHall(page);
  await button(page, 'Close panel').click();
  await page.mouse.move(54, 100);
  await page.mouse.down();
  await page.mouse.move(1267, 710);
  await page.mouse.up();
  await page.mouse.click(403, 327);
  await waitIdle(page);
  await page.keyboard.press('Tab');
  await expect(details(page)).toBeFocused();
  await checkLink(page, { x: 1267, y: 710 });
  await expect(details(page)).toBeInViewport({ ratio: 0.98 });
  await page.keyboard.press('Shift+Tab');
  await page.evaluate(() => window.appTrace.engine!.panBy(-85, -40));
  await waitIdle(page);
  await checkLink(page, { x: 1182, y: 670 });

  const host = page.locator('.graph-host');
  await host.evaluate((el: HTMLElement) => {
    el.style.transform = 'scale(0)';
  });
  await page.evaluate(() => window.appTrace.engine!.panBy(25, 4));
  await waitIdle(page);
  await host.evaluate((el: HTMLElement) => {
    el.style.transform = '';
  });
  await expect(page.locator('.question-lines')).toBeVisible();
  await checkLink(page, { x: 1207, y: 674 });
});

test.describe('fractional display scale', () => {
  test.use({ deviceScaleFactor: 1.25 });
  test('keeps the included edge after projecting a placed ground point', async ({ page }) => {
    await openQuestion(page);
    await linkHall(page);
    for (const name of ['Projection', 'Orientation']) {
      await page.getByRole('group', { name }).getByRole('button', { name: 'Isometric' }).click();
      await waitIdle(page);
    }
    await button(page, 'Place').click();
    await page.mouse.click(0, 352);
    await expect(page.locator('.question-message')).toContainText('Placed on the map');
    await expect(details(page)).toBeVisible();
    await checkLink(page, { x: 0, y: 352 });
    await button(page, 'Close panel').click();
    for (const [x, y] of [
      [1279, 712],
      [4, 714],
    ] as const) {
      const r = (await page.locator('.question-marker').boundingBox())!;
      await page.mouse.move(Math.max(0, r.x + r.width / 2), r.y + r.height / 2);
      await page.mouse.down();
      await page.mouse.move(x, y);
      await page.mouse.up();
      await page.mouse.click(403, 327);
      await page.keyboard.press('Tab');
      await expect(details(page)).toBeFocused();
      await expect(details(page)).toBeInViewport({ ratio: 0.98 });
      await checkLink(page, { x, y });
    }
  });
});

test('exposes the icon above the HUD on a short surface', async ({ page }) => {
  await openQuestion(page);
  await button(page, 'Column').click();
  await button(page, 'Icon').click();
  await button(page, 'Close panel').click();
  for (const [width, height] of [
    [600, 174],
    [320, 150],
  ] as const) {
    await page.setViewportSize({ width, height });
    await waitIdle(page);
    await expect(details(page)).toBeInViewport({ ratio: 0.99 });
    await details(page).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
  }
});

test('keeps specimen windows clear of cards, columns, messages and lines', async ({ page }) => {
  await openQuestion(page);
  await linkHall(page);
  await button(page, 'Place').click();
  await button(page, 'Close panel').click();
  await page.mouse.click(937, 303);
  for (const width of [1280, 360]) {
    await button(page, 'Assets').click();
    await waitIdle(page);
    const preview = page.locator('[data-preview-mode]').first();
    const clip = (await preview.boundingBox())!;
    const shown = await page.screenshot({ clip });
    const control = await page.screenshot({
      clip,
      style: '.question-layer, .question-message {visibility:hidden!important}',
    });
    expect(await pixelDiff(page, shown, control), String(width)).toBe(0);
    await button(page, 'Controls').click();
    await expect(button(page, 'Focus hall')).toBeEnabled();
    if (width === 1280) {
      await button(page, 'Column').click();
      await page.setViewportSize({ width: 360, height: 720 });
    }
  }
  await button(page, 'Close panel').click();
  await details(page).click();
  await expect(page.getByRole('dialog')).toContainText('hall');
});
