import type { Page } from '@playwright/test';
import type { ScreenPoint } from 'strategl';
import { expect, frame, openApp, pixelDiff, projection, test, waitIdle } from './app-fixture.js';
import {
  allNodesBox,
  button,
  center,
  drag,
  enable,
  nodeCenter,
  query,
  saved,
  show,
} from './question-fixture.js';

const details = (page: Page) => button(page, 'Check deadlines · Details');

async function resize(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  // The HUD can still be idle on the frame from before the resize.
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine!.getPresentedCamera()))
    .toMatchObject({ widthCss: width, heightCss: height });
  await waitIdle(page);
}

async function linkHall(page: Page) {
  const hall = await nodeCenter(page, 'hall');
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

async function denyWrites(page: Page) {
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new Error('Full');
    };
  });
}

test('keeps both ends aligned when tabbing to an action near the viewport edge', async ({
  page,
}) => {
  await enable(page);
  await linkHall(page);
  await button(page, 'Close panel').click();
  await drag(page, await center(page), { x: 1248, y: 690 });
  await page.mouse.click(403, 327);
  await waitIdle(page);
  await page.keyboard.press('Tab');
  await expect(details(page)).toBeFocused();
  await checkLink(page, { x: 1248, y: 690 });
  await expect(details(page)).toBeInViewport({ ratio: 0.98 });
  await page.keyboard.press('Shift+Tab');
  await page.evaluate(() => window.appTrace.engine!.panBy(-85, -40));
  await waitIdle(page);
  await checkLink(page, { x: 1163, y: 650 });

  const host = page.locator('.graph-host');
  await host.evaluate((el: HTMLElement) => {
    el.style.transform = 'scale(0)';
  });
  await page.evaluate(() => window.appTrace.engine!.panBy(25, 4));
  await waitIdle(page);
  await expect(page.locator('.question-lines line')).toHaveCount(0);
  await host.evaluate((el: HTMLElement) => {
    el.style.transform = '';
  });
  await page.evaluate(() => window.appTrace.engine!.panBy(1, 0));
  await waitIdle(page);
  await expect(page.locator('.question-lines')).toBeVisible();
  await checkLink(page, { x: 1189, y: 654 });
});

test('keeps the grip at the saved point in a right-to-left host', async ({ page }) => {
  await enable(page);
  await linkHall(page);
  await page.getByRole('group', { name: 'Orientation' }).getByText('Isometric').click();
  await button(page, 'Center').click();
  await button(page, 'Close panel').click();
  await page.locator('.graph-host').evaluate((host: HTMLElement) => {
    host.dir = 'rtl';
  });
  await checkLink(page, { x: 640, y: 360 });
  const point = { x: 185, y: 193 };
  await drag(page, await center(page), point);
  await checkLink(page, point);
  const { placement } = await saved(page);
  if (placement.kind !== 'map') {
    throw new Error('Expected a point on the map');
  }
  const stored = projection(await frame(page)).project(placement.u, placement.v);
  expect(stored.x).toBeCloseTo(point.x, 1);
  expect(stored.y).toBeCloseTo(point.y, 1);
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

  test('keeps the scaled map stationary when tabbing to a tilted link', async ({ page }) => {
    await enable(page);
    await linkHall(page);
    await button(page, 'External link ↗').click();
    await resize(page, 640, 360);
    const host = page.locator('.graph-host');
    await host.evaluate((element: HTMLElement) => {
      element.style.transform = 'scale(1.25)';
      window.appTrace.engine!.flyTo({ centerU: 4, centerV: 28.84, zoom: 20 }, 0);
    });
    await waitIdle(page);
    await button(page, 'Center').click();
    await page.getByRole('group', { name: 'Orientation' }).getByText('Isometric').click();
    await button(page, 'Close panel').click();
    await button(page, 'Assets').focus();
    const before = await host.boundingBox();
    await expect(page.locator('.question-lines line[data-target="hall"]')).toHaveCount(1);
    await page.keyboard.press('Shift+Tab');
    const link = page.locator('.question-card a');
    await expect(link).toBeFocused();
    expect(await host.boundingBox()).toEqual(before);
    await link.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    expect(await host.boundingBox()).toEqual(before);
    const marker = await center(page);
    expect(marker.x).toBeCloseTo(320, 1);
    expect(marker.y).toBeCloseTo(180, 1);
  });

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
      [1256, 660],
      [24, 660],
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

test('shows an empty box result alongside the storage warning on a compact viewport', async ({
  page,
}) => {
  await page.setViewportSize({ width: 640, height: 360 });
  await openApp(page, query);
  await denyWrites(page);
  await show(page).check();
  await button(page, 'External link ↗').click();
  await button(page, 'Box select').click();
  await drag(page, { x: 20, y: 170 }, { x: 80, y: 210 });
  await waitIdle(page);
  const status = page.locator('.question-message');
  await expect(status.locator('> span')).toHaveText('No visible centers.');
  await expect(page.getByRole('alert')).toContainText('lost on reload');
  await expect(status).toBeInViewport({ ratio: 0.99 });
  const clip = (await status.boundingBox())!;
  const shown = await page.screenshot({ clip });
  for (const part of ['> span', '[role=alert]']) {
    const hidden = await page.screenshot({
      clip,
      style: `.question-message ${part} {visibility:hidden!important}`,
    });
    expect(await pixelDiff(page, shown, hidden)).toBeGreaterThan(0);
  }
});

test('rejects a drop on a displayed specimen outside the panel', async ({ page }) => {
  await enable(page);
  await button(page, 'Center').click();
  await button(page, 'Assets').click();
  await waitIdle(page);
  const before = await saved(page);
  await page.locator('.graph-host').evaluate((host: HTMLElement) => {
    host.style.transform = 'translateX(-210px)';
  });
  const clip = await page.evaluate(() => {
    const { engine, previews } = window.appTrace;
    const { x, y, width, height } = previews[0]!.clipCss!;
    const { frameId } = engine!.getPresentedCamera()!;
    const hit = engine!.pickPresented(frameId, x + width / 2, y + height / 2);
    return { x: x - 210, y, width, height, hit };
  });
  expect(clip.hit).toBeNull();
  expect(clip.x + clip.width).toBeLessThan((await page.locator('aside').boundingBox())!.x);
  const actual = { x: clip.x + clip.width / 2, y: clip.y + clip.height / 2 };
  await drag(page, await center(page), actual);
  expect(await saved(page)).toEqual(before);
  const shown = await page.screenshot({ clip });
  const clear = await page.screenshot({
    clip,
    style: '.question-layer {visibility:hidden!important}',
  });
  expect(await pixelDiff(page, shown, clear)).toBe(0);
});

test('keeps the card behind previews until the frame that clears them', async ({ page }) => {
  await enable(page);
  await button(page, 'Close panel').click();
  await drag(page, await center(page), { x: 1001, y: 303 });
  await button(page, 'Assets').click();
  await waitIdle(page);
  const release = await page.evaluateHandle(() => {
    const request = window.requestAnimationFrame.bind(window);
    const queue: FrameRequestCallback[] = [];
    window.requestAnimationFrame = (callback) => queue.push(callback);
    document.querySelector<HTMLButtonElement>('[aria-label="Close panel"]')!.click();
    return () => {
      window.requestAnimationFrame = request;
      queue.forEach((callback) => request(callback));
    };
  });
  const pending = await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    return {
      hit: engine.pickPresented(engine.getStats().frameId, 1001, 303),
      hidden: document.querySelector<HTMLElement>('.question-pin')!.hidden,
    };
  });
  await release.evaluate((resume) => resume());
  expect(pending).toEqual({ hit: null, hidden: true });
  await waitIdle(page);
  expect(await center(page)).toEqual({ x: 1001, y: 303 });
  const message = page.locator('main > .question-message');
  await expect(message).toHaveText('Placed on the map.');
  await expect(message).toBeInViewport();
});

test('clips a box at the visible window before including centers on its edges', async ({
  page,
}) => {
  await enable(page);
  await drag(page, { x: 330, y: 260 }, { x: 330, y: 354 });
  await waitIdle(page);
  await button(page, 'Place').click();
  await page.mouse.click(375, 500);
  const court = await nodeCenter(page, 'court');
  await page.mouse.click(court.x, court.y);
  await button(page, '+ court').click();
  await page.getByLabel('Show lines').check();
  const cutoff = Math.floor(court.y);
  for (const [shift, visible] of [
    [cutoff - 1, true],
    [cutoff + 1, false],
  ] as const) {
    await page.locator('.graph-host').evaluate((host: HTMLElement, y) => {
      host.style.transform = 'translateY(-' + y + 'px)';
    }, shift);
    await button(page, 'Clear').click();
    await button(page, 'Box select').click();
    await drag(page, { x: court.x - 40, y: 0 }, { x: court.x + 40, y: 60 });
    expect((await saved(page)).targets).toEqual(visible ? ['court'] : []);
  }
});

test('includes the left and top edges of a partially exposed map', async ({ page }) => {
  await enable(page);
  for (const [transform, x, y] of [
    ['translateX(-395.125px) scale(.93)', 0, 210],
    ['translateX(-97.25px) scale(1.25)', 0, 210],
    ['translateY(-23.25px) scale(1.1)', 300, 0],
  ] as const) {
    await page.locator('.graph-host').evaluate((host: HTMLElement, transform) => {
      host.style.transformOrigin = '0 0';
      host.style.transform = transform;
    }, transform);
    await button(page, 'Place').click();
    await page.mouse.click(x, y);
    await expect(details(page)).toBeVisible();
    const pin = await center(page);
    expect(pin.x).toBeCloseTo(x, 1);
    expect(pin.y).toBeCloseTo(y, 1);
  }
});

test('skips the action while dragging behind the drawer or out of the window', async ({ page }) => {
  await enable(page);
  const start = await center(page);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (const x of [1040, 1600]) {
    await page.mouse.move(x, 360);
    await button(page, 'Assets').focus();
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('.question-card button')).not.toBeFocused();
  }
  await page.keyboard.press('Escape');
  await page.mouse.up();
  expect(await center(page)).toEqual(start);
  await button(page, 'Assets').focus();
  await page.keyboard.press('Shift+Tab');
  await expect(details(page)).toBeFocused();
});

test('keeps keyboard focus out from under the drawer and HUD', async ({ page }) => {
  await enable(page);
  await button(page, 'Close panel').click();
  await drag(page, await center(page), { x: 1040, y: 360 });
  await button(page, 'Controls').click();
  for (const style of ['transform:scale(1)', 'will-change:transform', 'isolation:isolate']) {
    await page.locator('.graph-host').evaluate((host: HTMLElement, style) => {
      host.style.cssText = style;
    }, style);
    await button(page, 'Assets').focus();
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('.question-card button')).not.toBeFocused();
  }
  await button(page, 'Close panel').click();
  await page.keyboard.press('Tab');
  await expect(details(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await drag(page, await center(page), { x: 44, y: 550 });
  const metrics = button(page, 'Performance and state');
  await metrics.click();
  await button(page, 'Assets').focus();
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator('.question-card button')).not.toBeFocused();
  await metrics.click();
  await button(page, 'Assets').focus();
  await page.keyboard.press('Shift+Tab');
  await expect(details(page)).toBeFocused();
});

test('keeps a column behind Controls during keyboard navigation and a dialog resize', async ({
  page,
}) => {
  await enable(page);
  await button(page, 'Column').click();
  await details(page).press('Enter');
  await resize(page, 360, 720);
  await page.keyboard.press('Escape');
  const action = page.locator('.question-card button');
  await expect(action).not.toBeFocused();
  await button(page, 'Assets').focus();
  await page.keyboard.press('Shift+Tab');
  await expect(action).not.toBeFocused();
  const clip = (await button(page, 'A').boundingBox())!;
  const visible = await page.screenshot({ clip });
  const clear = await page.screenshot({
    clip,
    style: '.question-column {visibility:hidden!important}',
  });
  expect(await pixelDiff(page, visible, clear)).toBe(0);
});

test('uncovers the focused point when the visible column would cover it', async ({ page }) => {
  await enable(page);
  await linkHall(page);
  await button(page, 'Column').click();
  await resize(page, 360, 720);
  for (const [x, y, covered] of [
    [-55, 0, true],
    [60, 270, true],
    [60, 300, false],
  ] as const) {
    await page.locator('.graph-host').evaluate((host: HTMLElement, transform) => {
      host.style.transform = transform;
    }, `translate(${x}px,${y}px)`);
    await button(page, 'Focus hall').press('Enter');
    await waitIdle(page);
    await expect(page.locator('.question-message')).toHaveText('Focused hall.');
    // At y=300 the destination is below the column. Its line stays visible.
    await expect(page.locator('.question-column')).toBeVisible({ visible: !covered });
    await expect(page.locator('.question-lines line')).toBeVisible({ visible: !covered });
    const clip = { x: 180 + x - 8, y: 360 + y - 8, width: 16, height: 16 };
    const shown = await page.screenshot({ clip });
    const clear = await page.screenshot({
      clip,
      style: '.question-column, .question-pin, .question-message {visibility:hidden!important}',
    });
    expect(await pixelDiff(page, shown, clear)).toBe(0);
    await button(page, 'Controls').click();
  }
});

test('uncovers a focused point under the grip', async ({ page }) => {
  await enable(page);
  await linkHall(page);
  await button(page, 'External link ↗').click();
  await button(page, 'Focus hall').press('Enter');
  await expect(page.locator('.question-message')).toHaveText('Focused hall.');
  await button(page, 'Center').click();
  await expect(page.locator('.question-message')).toHaveText('Placed at the center.');
  await button(page, 'Focus hall').press('Enter');
  await waitIdle(page);
  await expect(page.locator('.question-message')).toHaveText('Focused hall.');
  await expect(page.getByRole('application')).toBeFocused();
  const clip = { x: 640 - 8, y: 360 - 8, width: 16, height: 16 };
  const shown = await page.screenshot({ clip });
  const clear = await page.screenshot({
    clip,
    style: '.question-pin {visibility:hidden!important}',
  });
  expect(await pixelDiff(page, shown, clear)).toBe(0);
});

test('rejects a jump if the collapsed drawer still covers the target', async ({ page }) => {
  await enable(page);
  await linkHall(page);
  await page.locator('.graph-host').evaluate((host: HTMLElement) => {
    Object.assign(host.style, { width: '128px', height: '64px', inset: '-10px auto auto 1096px' });
  });
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine!.getPresentedCamera()?.widthCss))
    .toBe(128);
  await button(page, 'Focus hall').press('Enter');
  await waitIdle(page);
  // Verify that the exact target is behind the permanent drawer nav bar.
  expect(
    await page.evaluate(() => {
      const engine = window.appTrace.engine!;
      const point = engine.project(4, 26, 0, { x: 0, y: 0 });
      const host = document.querySelector('.graph-host')!.getBoundingClientRect();
      const hit = document.elementFromPoint(host.x + point.x, host.y + point.y);
      const target = engine.pickPresented(engine.getPresentedCamera()!.frameId, point.x, point.y);
      return {
        target: target?.kind === 'node' ? target.id : null,
        covered: document.querySelector('.panel nav')?.contains(hit),
      };
    }),
  ).toEqual({ target: 'hall', covered: true });
  await expect(page.locator('.question-message')).toContainText('Cannot focus hall');
  await expect(page.getByRole('application')).not.toBeFocused();
});

test('keeps the external caption inside the strip left by Assets', async ({ page }) => {
  await page.setViewportSize({ width: 580, height: 720 });
  await enable(page);
  await button(page, 'External link ↗').click();
  await button(page, 'Column').click();
  await button(page, 'Assets').click();
  await waitIdle(page);
  await button(page, 'Assets').focus();
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator('.question-card a')).toBeFocused();
  const label = (await page.locator('.question-card small').boundingBox())!;
  const panel = (await page.locator('.panel').boundingBox())!;
  expect(label.x + label.width).toBeLessThan(panel.x);
  const pin = await center(page);
  expect(pin.x).toBeGreaterThanOrEqual(18);
  expect(pin.x).toBeLessThanOrEqual(54);
  expect(pin.y).toBe(148);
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

test('keeps a short specimen list usable after placement feedback', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 240 });
  await enable(page);
  for (const denied of [false, true]) {
    if (denied) {
      await denyWrites(page);
    }
    await button(page, 'Center').click();
    await button(page, 'Assets').click();
    const list = page.getByRole('region', { name: 'Specimen catalog' });
    await list.focus();
    await list.evaluate((el) => {
      el.scrollTop = 117;
    });
    expect((await list.boundingBox())!.height).toBeGreaterThan(0);
    await expect
      .poll(() => page.evaluate(() => window.appTrace.previews.length))
      .toBeGreaterThan(0);
    if (denied) {
      await expect(page.getByRole('alert')).toBeInViewport();
    }
    await button(page, 'Controls').click();
  }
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

test('avoids layout reads after DOM writes during pan and zoom frames', async ({ page }) => {
  await enable(page);
  const box = await allNodesBox(page);
  await button(page, 'Box select').click();
  await drag(page, box.from, box.to);
  await page.getByLabel('Show lines').check();
  await button(page, 'Close panel').click();
  // Wait for the drawer's ResizeObserver delivery to settle before instrumenting.
  await waitIdle(page);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  const hall = await nodeCenter(page, 'hall');
  const court = await nodeCenter(page, 'court');

  const probe = await page.evaluateHandle(() => {
    const pin = document.querySelector<HTMLElement>('.question-pin')!;
    const origRectDesc = Object.getOwnPropertyDescriptor(
      Element.prototype,
      'getBoundingClientRect',
    )!;
    const origRect = origRectDesc.value as (this: Element) => DOMRect;
    const origOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')!;
    const origOffsetHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'offsetHeight',
    )!;
    const origToggle = pin.toggleAttribute.bind(pin);
    const origRaf = window.requestAnimationFrame.bind(window);
    let inRaf = false;
    let wroteInTurn = false;
    let drawsInTurn = 0;
    let maxDrawsPerTurn = 0;
    let drawsOutsideRaf = 0;
    let readsAfterWrite = 0;
    let draws = 0;
    window.requestAnimationFrame = (callback) =>
      origRaf((time) => {
        inRaf = true;
        wroteInTurn = false;
        drawsInTurn = 0;
        try {
          callback(time);
        } finally {
          inRaf = false;
          wroteInTurn = false;
        }
      });
    Object.defineProperty(Element.prototype, 'getBoundingClientRect', {
      configurable: true,
      value(this: Element) {
        if (wroteInTurn) {
          readsAfterWrite++;
        }
        return origRect.call(this);
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get(this: HTMLElement) {
        if (wroteInTurn) {
          readsAfterWrite++;
        }
        return origOffsetWidth.get!.call(this) as number;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (wroteInTurn) {
          readsAfterWrite++;
        }
        return origOffsetHeight.get!.call(this) as number;
      },
    });
    pin.toggleAttribute = (name: string, force?: boolean) => {
      wroteInTurn = true;
      if (name === 'data-left') {
        draws++;
        if (!inRaf) {
          drawsOutsideRaf++;
        }
        drawsInTurn++;
        if (drawsInTurn > maxDrawsPerTurn) {
          maxDrawsPerTurn = drawsInTurn;
        }
      }
      return origToggle(name, force);
    };
    return {
      finish() {
        window.requestAnimationFrame = origRaf;
        Object.defineProperty(Element.prototype, 'getBoundingClientRect', origRectDesc);
        Object.defineProperty(HTMLElement.prototype, 'offsetWidth', origOffsetWidth);
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetHeight);
        Reflect.deleteProperty(pin, 'toggleAttribute');
        return { draws, maxDrawsPerTurn, drawsOutsideRaf, readsAfterWrite };
      },
    };
  });

  let result: {
    draws: number;
    maxDrawsPerTurn: number;
    drawsOutsideRaf: number;
    readsAfterWrite: number;
  };
  try {
    // Exercise hover transitions across nodes under the probe, then pan and zoom
    // far enough to change hover and push nodes across the viewport boundary.
    await page.mouse.move(court.x, court.y);
    await page.mouse.move(hall.x, hall.y);
    await waitIdle(page);
    for (const dx of [15, -10, 500, -500]) {
      await page.evaluate((delta) => window.appTrace.engine!.panBy(delta, 8), dx);
      await waitIdle(page);
    }
    for (const factor of [1.15, 2.5, 0.4]) {
      await page.evaluate((f) => window.appTrace.engine!.zoomAt(640, 360, f), factor);
      await waitIdle(page);
    }
  } finally {
    result = await probe.evaluate((p) => p.finish());
    await probe.dispose();
  }
  expect(result.draws).toBeGreaterThanOrEqual(8);
  expect(result.maxDrawsPerTurn).toBe(1);
  expect(result.drawsOutsideRaf).toBe(0);
  expect(result.readsAfterWrite).toBe(0);
});
