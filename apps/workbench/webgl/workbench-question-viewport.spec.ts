import type { Page } from '@playwright/test';
import type { ScreenPoint } from 'strategl';
import { expect, frame, pixelDiff, projection, test, waitIdle } from './app-fixture.js';
import { button, center, drag, enable } from './question-fixture.js';

const details = (page: Page) => button(page, 'Check deadlines · Details');

async function resize(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  // The HUD can still be idle on the frame from before the resize.
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine!.getPresentedCamera()?.heightCss))
    .toBe(height);
  await waitIdle(page);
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
  await enable(page);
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

test('keeps a placed point on the included edge after zooming far from the origin', async ({
  page,
}) => {
  await enable(page);
  for (const [x, delta] of [
    [640, 5000],
    [30, -6675],
  ] as const) {
    await page.mouse.move(x, 360);
    await page.mouse.wheel(0, delta);
    await page.waitForFunction((d) => window.appTrace.wheelDelta === d, delta);
    await waitIdle(page);
  }
  await button(page, 'Place').click();
  await page.mouse.click(0, 352);
  await expect(page.locator('.question-message')).toContainText('Placed on the map');
  await expect(details(page)).toBeVisible();
  expect(await center(page)).toEqual({ x: 0, y: 352 });
  await page.evaluate(() => window.appTrace.engine!.panBy(-1, 0));
  await waitIdle(page);
  await expect(details(page)).not.toBeVisible();
});

test.describe('fractional display scale', () => {
  test.use({ deviceScaleFactor: 1.25 });
  test('keeps the included edge after projecting a placed ground point', async ({ page }) => {
    await enable(page);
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

async function checkStatus(
  page: Page,
  target: { x: number; y: number; width: number; height: number },
) {
  const message = page.locator('.question-message');
  await expect(message).toBeInViewport({ ratio: 0.99 });
  const rect = (await message.boundingBox())!;
  expect(
    rect.x >= target.x + target.width ||
      rect.x + rect.width <= target.x ||
      rect.y >= target.y + target.height ||
      rect.y + rect.height <= target.y,
  ).toBe(true);
}

async function denyWrites(page: Page) {
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new Error('Full');
    };
  });
}

test('keeps the active link clear of placement and storage messages', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 720 });
  await enable(page);
  await button(page, 'Icon').click();
  await button(page, 'External link ↗').click();
  await button(page, 'Close panel').click();
  for (const y of [642, 625]) {
    if (y === 625) {
      await denyWrites(page);
    }
    await drag(page, await center(page), { x: 140, y });
    await waitIdle(page);
    await expect(page.locator('.question-message')).toContainText('Placed on the map');
    await checkStatus(page, (await page.locator('.question-card a').boundingBox())!);
  }
  await expect(page.getByRole('alert')).toContainText('lost on reload');
  await button(page, 'Controls').click();
  await button(page, 'Column').click();
  await button(page, 'Close panel').click();
  await resize(page, 320, 150);
  await expect(page.getByRole('alert')).toContainText('lost on reload');
  await checkStatus(page, (await page.locator('.question-card a').boundingBox())!);
});

for (const denied of [true, false]) {
  test(
    'keeps the reached point clear of feedback on short maps ' +
      (denied ? 'with a storage warning' : 'without a warning'),
    async ({ page }) => {
      await enable(page);
      if (denied) {
        await denyWrites(page);
      }
      await linkHall(page);
      for (const [width, height] of [
        [320, 150],
        [600, 174],
      ] as const) {
        await resize(page, width, height);
        await expect(button(page, 'Focus hall')).toBeEnabled();
        await button(page, 'Focus hall').press('Enter');
        await waitIdle(page);
        await expect(page.getByRole('application')).toBeFocused();
        await expect(page.locator('.question-message')).toContainText('Focused hall.');
        await expect(page.getByRole('alert')).toHaveCount(denied ? 1 : 0);
        const { x, y } = projection(await frame(page)).project(4, 26);
        await checkStatus(page, { x: x - 8, y: y - 8, width: 16, height: 16 });
        await button(page, 'Controls').click();
      }
    },
  );
}

test('exposes the icon above the HUD on a short surface', async ({ page }) => {
  await enable(page);
  await button(page, 'Column').click();
  await button(page, 'Icon').click();
  await button(page, 'Close panel').click();
  for (const [width, height] of [
    [600, 174],
    [320, 150],
  ] as const) {
    await resize(page, width, height);
    await expect(details(page)).toBeInViewport({ ratio: 0.99 });
    await details(page).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
  }
});

test('tracks the specimen boundary on a static transformed host and after collapse', async ({
  page,
}) => {
  await enable(page);
  await linkHall(page);
  await drag(page, await center(page), { x: 850, y: 298 });
  await button(page, 'Assets').click();
  await waitIdle(page);
  const host = page.locator('.graph-host');
  const before = (await frame(page)).stats.frameId;
  await host.evaluate((el: HTMLElement) => {
    el.style.transform = 'translate(155px,0)';
  });
  const clip = (await page.locator('[data-preview-mode]').first().boundingBox())!;
  const visible = await page.screenshot({ clip });
  const clear = await page.screenshot({
    clip,
    style: '.question-layer {visibility:hidden!important}',
  });
  expect(await pixelDiff(page, visible, clear)).toBe(0);
  expect((await frame(page)).stats.frameId).toBe(before);
  await host.evaluate((el: HTMLElement) => {
    el.style.transform = 'scale(0)';
    window.appTrace.engine!.panBy(25, 4);
  });
  await waitIdle(page);
  await host.evaluate((el: HTMLElement) => {
    el.style.transform = '';
  });
  await expect(details(page)).toBeInViewport({ ratio: 0.98 });
  await checkLink(page, { x: 875, y: 302 });
});

test('excludes a clipped action from keyboard navigation until Assets closes', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 720 });
  await enable(page);
  await button(page, 'Place').click();
  await page.mouse.click(3, 355);
  await expect(details(page)).toBeVisible();
  await details(page).focus();
  await page.keyboard.press('d');
  await expect(button(page, 'Assets')).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('.question-card button')).not.toBeFocused();
  await button(page, 'Assets').focus();
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator('.question-card button')).not.toBeFocused();
  await page.getByRole('application').focus();
  await page.keyboard.press('Tab');
  await expect(page.locator('.question-card button')).not.toBeFocused();
  await button(page, 'Close panel').click();
  await details(page).click();
  await expect(page.getByRole('dialog')).toBeVisible();
});

test('keeps specimen windows clear of cards, columns, messages and lines', async ({ page }) => {
  await enable(page);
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
