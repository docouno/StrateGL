import type { Page } from '@playwright/test';
import type { ScreenPoint } from 'strategl';
import { expect, frame, openApp, pixelDiff, projection, test, waitIdle } from './app-fixture.js';
import { button, center, drag, enable, query, saved, show } from './question-fixture.js';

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
  for (const [mode, orientation, width, height, transform, font] of [
    ['Auto', 'Isometric', 220, 150, 'translateX(-65px)', ''],
    ['Auto', 'Isometric', 220, 150, 'translate(20px, -48px)', ''],
    ['Column', 'Isometric', 220, 150, 'translate(-35px, 0px)', '18px'],
    ['Auto', 'Isometric', 220, 150, 'translate(-50px, 10px)', '18px'],
    ['Column', 'Isometric', 240, 320, 'translateY(-200px)', ''],
    ['Auto', 'Isometric', 220, 150, 'translate(-80px, 40px)', ''],
    ['Column', 'Isometric', 260, 150, 'scale(1.25)', '18px'],
    ['Column', 'Upright', 220, 150, 'translate(80px, -40px)', '16px'],
    ['Column', 'Upright', 375, 200, 'translateY(148px)', ''],
  ] as const) {
    test('keeps the ' + mode + ' caption clear of the tools at ' + transform, async ({ page }) => {
      await enable(page);
      await button(page, 'External link ↗').click();
      await page.getByRole('group', { name: 'Orientation' }).getByText(orientation).click();
      await button(page, mode).click();
      await button(page, 'Box select').click();
      await drag(page, { x: 490, y: 80 }, { x: 790, y: 655 });
      await page.getByLabel('Show lines').check();
      await button(page, 'Close panel').click();
      await resize(page, width, height);
      await page.locator('.graph-host').evaluate(
        (host: HTMLElement, { transform, font }) => {
          host.style.transform = transform;
          host.querySelector<HTMLElement>('.question-card')!.style.fontSize = font;
          // Keep court near the middle of the visible area.
          const { left, top } = host.getBoundingClientRect();
          const zoom = 20;
          window.appTrace.engine!.flyTo(
            { centerU: 5 + left / (2 * zoom), centerV: 10 + top / (2 * zoom), zoom },
            0,
          );
        },
        { transform, font },
      );
      await waitIdle(page);
      await checkCaption(page);
      await checkStatus(page, (await page.locator('.question-card a').boundingBox())!);
      const marker = await center(page);
      expect(
        await page.evaluate(
          ({ x, y }) => document.elementFromPoint(x, y)?.matches('.question-marker'),
          marker,
        ),
      ).toBe(true);
      const start = await page
        .locator('line[data-target="court"]')
        .evaluate((line: SVGLineElement) => {
          const { x, y } = line.getPointAtLength(0).matrixTransform(line.getScreenCTM()!);
          return { x, y };
        });
      expect(Math.hypot(start.x - marker.x, start.y - marker.y)).toBeLessThan(1);
    });
  }

  test('keeps the caption clear of the tabs without moving a placed handle', async ({ page }) => {
    await enable(page);
    await button(page, 'External link ↗').click();
    await button(page, 'Box select').click();
    await drag(page, { x: 490, y: 80 }, { x: 790, y: 655 });
    await page.getByLabel('Show lines').check();
    await button(page, 'Center').click();
    await button(page, 'Close panel').click();
    const record = await saved(page);
    await page.getByRole('application').focus();
    for (const key of ['ArrowLeft', 'ArrowDown']) {
      for (let step = 0; step < 7; step++) {
        await page.keyboard.press(key);
      }
    }
    await waitIdle(page);
    await checkCaption(page);
    expect(await center(page)).toEqual({ x: 976, y: 24 });
    expect(await saved(page)).toEqual(record);
    await expect(page.locator('.question-lines line')).toHaveCount(4);
  });

  test('keeps the scaled map stationary when tabbing to a tilted link', async ({ page }) => {
    await enable(page);
    await linkHall(page);
    await button(page, 'External link ↗').click();
    await resize(page, 320, 150);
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
    expect(marker.x).toBeCloseTo(160, 1);
    expect(marker.y).toBeCloseTo(75, 1);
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

test('shows an empty box result alongside the storage warning on a short map', async ({ page }) => {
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

  await resize(page, 220, 150);
  await page.locator('.question-card').evaluate((card: HTMLElement) => {
    card.style.fontSize = '18px';
  });
  await checkCaption(page);
  await checkStatus(page, (await page.locator('.question-card a').boundingBox())!);
});

test('leaves the storage warning readable beside a card on a short map', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 150 });
  await enable(page);
  await button(page, 'Close panel').click();
  await denyWrites(page);
  for (const [x, y] of [
    [150, 110],
    [300, 116],
  ] as const) {
    await drag(page, await center(page), { x, y });
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('lost on reload');
    await checkStatus(page, (await details(page).boundingBox())!);
    const clip = (await alert.boundingBox())!;
    const shown = await page.screenshot({ clip });
    const uncovered = await page.screenshot({
      clip,
      style: '.question-card {visibility:hidden!important}',
    });
    expect(await pixelDiff(page, shown, uncovered)).toBe(0);
  }
  await button(page, 'Controls').click();
  await button(page, 'Place').click();
  const prompt = page.locator('.question-message > span');
  await expect(prompt).toContainText('Choose a point');
  await expect(prompt).toBeInViewport({ ratio: 0.99 });
  await expect(page.getByRole('alert')).toBeInViewport({ ratio: 0.99 });
  await page.keyboard.press('Escape');
  await expect(page.locator('.question-field')).toBeHidden();
});

test('keeps the warning off a scaled link on a short map', async ({ page }) => {
  await page.setViewportSize({ width: 480, height: 300 });
  await enable(page);
  await button(page, 'External link ↗').click();
  await button(page, 'Close panel').click();
  await denyWrites(page);
  await page.locator('.graph-host').evaluate((host: HTMLElement) => {
    host.style.transformOrigin = '0 0';
    host.style.transform = 'scale(2)';
  });
  await drag(page, await center(page), { x: 57, y: 150 });
  await expect(page.getByRole('alert')).toContainText('lost on reload');
  const action = (await page.locator('.question-card a').boundingBox())!;
  await checkStatus(page, action);
  await page.addStyleTag({
    content: 'main > .question-message { font: 16px/1.3 monospace!important }',
  });
  await checkStatus(page, action);
});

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
  await resize(page, 320, 480);
  const clip = (await page.getByRole('alert').boundingBox())!;
  const shown = await page.screenshot({ clip });
  const clear = await page.screenshot({
    clip,
    style: '.question-column {visibility:hidden!important}',
  });
  expect(await pixelDiff(page, shown, clear)).toBe(0);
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
        [220, 150],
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

test('keeps the tilted card text clear of the HUD in a short column', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 150 });
  await enable(page);
  await button(page, 'Column').click();
  await page.getByRole('group', { name: 'Orientation' }).getByText('Isometric').click();
  await button(page, 'External link ↗').click();
  await button(page, 'Close panel').click();
  const caption = page.locator('.question-card small');
  await expect(caption).toBeInViewport({ ratio: 0.99 });
  await expect(caption).toContainText('Open docs');
  // The bounding box of rotated text includes empty space on either side.
  const countVisible = await caption.evaluate((label) => {
    const range = document.createRange();
    range.setStart(label.firstChild!, 0);
    range.setEnd(label.firstChild!, 1);
    const { x, y, width, height } = range.getBoundingClientRect();
    return document.elementFromPoint(x + width / 2, y + height / 2) === label;
  });
  expect(countVisible).toBe(true);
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
  await page.addStyleTag({ content: 'main.shift .graph-host { transform: translateX(155px) }' });
  const clip = (await page.locator('[data-preview-mode]').first().boundingBox())!;
  const prior = await saved(page);
  await drag(page, await center(page), { x: clip.x + clip.width / 2, y: clip.y + clip.height / 2 });
  expect(await saved(page)).toEqual(prior);
  for (const transition of [false, true]) {
    await host.evaluate(async (el: HTMLElement, animate) => {
      if (animate) {
        el.parentElement!.classList.remove('shift');
        void el.offsetWidth;
        el.style.transition = 'transform 120ms linear';
        void el.offsetWidth;
      }
      el.parentElement!.classList.add('shift');
      await Promise.all(el.getAnimations().map((animation) => animation.finished));
    }, transition);
    const visible = await page.screenshot({ clip });
    const clear = await page.screenshot({
      clip,
      style: '.question-layer {visibility:hidden!important}',
    });
    expect(await pixelDiff(page, visible, clear)).toBe(0);
    expect((await frame(page)).stats.frameId).toBe(before);
  }
  await host.evaluate((el: HTMLElement) => {
    el.style.transition = '';
    el.parentElement!.classList.remove('shift');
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
  const message = page.locator('main > .question-message');
  const clip = (await message.boundingBox())!;
  const shown = await page.screenshot({ clip });
  const clear = await page.screenshot({
    clip,
    style: '.question-message { visibility:hidden!important }',
  });
  await release.evaluate((resume) => resume());
  expect(pending).toEqual({ hit: null, hidden: true });
  expect(await pixelDiff(page, shown, clear)).toBe(0);
  await waitIdle(page);
  expect(await center(page)).toEqual({ x: 1001, y: 303 });
  await expect(message).toHaveText('Placed on the map.');
  await expect(message).toBeInViewport();
});

test('uses the visible window for endpoints and adding a target on a static frame', async ({
  page,
}) => {
  await enable(page);
  await linkHall(page);
  const host = page.locator('.graph-host');
  const before = (await frame(page)).stats.frameId;
  for (const shift of [210, 0]) {
    await host.evaluate((el: HTMLElement, y) => {
      el.style.transform = 'translateY(' + y + 'px)';
    }, shift);
    await expect(page.locator('.question-lines line')).toHaveCount(shift ? 0 : 1);
    await expect(button(page, shift ? '+ Selected' : '+ hall')).toBeEnabled({ enabled: !shift });
    await expect(details(page)).toBeVisible();
    expect((await saved(page)).targets).toEqual(['hall']);
    expect((await frame(page)).stats.frameId).toBe(before);
  }
});

test('clips a box at the visible window before including centers on its edges', async ({
  page,
}) => {
  await enable(page);
  await drag(page, { x: 330, y: 260 }, { x: 330, y: 354 });
  await waitIdle(page);
  await button(page, 'Place').click();
  await page.mouse.click(375, 500);
  await page.mouse.click(584, 342);
  await button(page, '+ court').click();
  await page.getByLabel('Show lines').check();
  for (const shift of [341, 342]) {
    await page.locator('.graph-host').evaluate((host: HTMLElement, y) => {
      host.style.transform = 'translateY(-' + y + 'px)';
    }, shift);
    // The projected center is a fraction of a CSS pixel above local y=342.
    const visible = shift === 341;
    await expect(button(page, visible ? '+ court' : '+ Selected')).toBeEnabled({
      enabled: visible,
    });
    await expect(page.locator('.question-lines line')).toHaveCount(visible ? 1 : 0);
    await button(page, 'Clear').click();
    await button(page, 'Box select').click();
    await drag(page, { x: 550, y: 0 }, { x: 635, y: 60 });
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

test('keeps automatic positions on the visible surface as its bounds change', async ({ page }) => {
  await enable(page);
  await linkHall(page);
  await button(page, 'External link ↗').click();
  const host = page.locator('.graph-host');
  for (const mode of ['Auto', 'Column']) {
    await button(page, mode).click();
    await button(page, 'Close panel').click();
    const position = await center(page);
    const record = await saved(page);
    for (const transform of ['scale(1.25)', 'translateX(-395px)', '']) {
      await host.evaluate((element: HTMLElement, transform) => {
        element.style.transform = transform;
      }, transform);
      await checkCaption(page);
      const current = await center(page);
      expect(current.x).toBeCloseTo(position.x, 1);
      expect(current.y).toBeCloseTo(position.y, 1);
      if (mode === 'Column') {
        await expect(page.locator('.question-column')).toBeInViewport({ ratio: 0.99 });
      }
      await expect(page.locator('.question-lines line[data-target="hall"]')).toBeVisible();
      expect(await saved(page)).toEqual(record);
    }
    await button(page, 'Controls').click();
  }
});

test('withdraws the action and lines when their source leaves the window', async ({ page }) => {
  await enable(page);
  await linkHall(page);
  await button(page, 'Place').click();
  await page.mouse.click(54, 100);
  await expect(page.locator('.question-message')).toContainText('Placed on the map');
  await button(page, 'Close panel').click();
  const prior = await saved(page);
  const host = page.locator('.graph-host');
  const action = page.locator('.question-card button');
  await page.addStyleTag({
    content: '.graph-host[data-away], [data-away] > .graph-host { transform: translateX(-395px) }',
  });
  for (const [element, name, value] of [
    [host, 'style', 'transform: scaleY(0)'],
    [host, 'style', 'transform: translateX(-395px)'],
    [host, 'data-away', ''],
    [page.locator('main'), 'data-away', ''],
  ] as const) {
    await action.focus();
    await element.evaluate((el, attr) => el.setAttribute(attr.name, attr.value), { name, value });
    await expect(action).not.toBeFocused();
    await expect(page.locator('.question-lines line')).toHaveCount(0);
    await button(page, 'Assets').focus();
    await page.keyboard.press('Shift+Tab');
    await expect(action).not.toBeFocused();
    await element.evaluate((el, attr) => el.removeAttribute(attr), name);
    await expect(page.locator('.question-lines line')).toHaveCount(1);
    expect(await saved(page)).toEqual(prior);
  }
});

test('rechecks the link after a transition inherited from the map parent', async ({ page }) => {
  await enable(page);
  await linkHall(page);
  await drag(page, await center(page), { x: 70, y: 175 });
  await button(page, 'Close panel').click();
  await waitIdle(page);
  const prior = await saved(page);
  const id = (await frame(page)).stats.frameId;
  await page.addStyleTag({
    content: `
      main { font-size: 16px; transition: font-size 120ms linear }
      main[data-slide] { font-size: 32px }
      .graph-host { transform: translateX(calc(400px - 25em)) }
    `,
  });
  const action = page.locator('.question-card button');
  await action.focus();
  for (const away of [true, false]) {
    await page.locator('main').evaluate(async (parent, slide) => {
      parent.toggleAttribute('data-slide', slide);
      await Promise.all(parent.getAnimations().map((animation) => animation.finished));
    }, away);
    await expect(page.locator('.question-lines line')).toHaveCount(away ? 0 : 1);
    await button(page, 'Assets').focus();
    await page.keyboard.press('Shift+Tab');
    expect(await action.evaluate((el) => el === document.activeElement)).toBe(!away);
    expect(await saved(page)).toEqual(prior);
    expect((await frame(page)).stats.frameId).toBe(id);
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

test('keeps feedback clear of the actual action on an offset map', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 720 });
  await enable(page);
  await button(page, 'Icon').click();
  await button(page, 'External link ↗').click();
  await button(page, 'Close panel').click();
  await denyWrites(page);
  const host = page.locator('.graph-host');
  await host.evaluate((el: HTMLElement) => {
    el.style.transform = 'translateY(320px)';
  });
  await drag(page, await center(page), { x: 140, y: 665 });
  await expect(page.getByRole('alert')).toContainText('lost on reload');
  await checkStatus(page, (await page.locator('.question-card a').boundingBox())!);
});

test('keeps an active icon visible at the title on a composited map', async ({ page }, info) => {
  await page.setViewportSize({ width: 360, height: 720 });
  await enable(page);
  await button(page, 'Icon').click();
  await button(page, 'Close panel').click();
  await page.locator('.graph-host').evaluate((host: HTMLElement) => {
    host.style.isolation = 'isolate';
  });
  await drag(page, await center(page), { x: 41, y: 26 });
  await waitIdle(page);
  await expect(page.locator('.brand')).toBeHidden();
  const clip = (await details(page).boundingBox())!;
  const shown = await page.screenshot({ clip, path: info.outputPath('shown.png') });
  const clear = await page.screenshot({
    clip,
    path: info.outputPath('clear.png'),
    style: '.brand {visibility:hidden!important}',
  });
  const forced = await page.screenshot({
    clip,
    path: info.outputPath('forced.png'),
    style: '.brand {visibility:visible!important}',
  });
  const difference = await pixelDiff(page, shown, clear);
  const occluded = await pixelDiff(page, forced, clear);
  expect(occluded).toBeGreaterThan(500);
  // Allow isolated compositor noise below one percent of a real occlusion.
  expect(difference).toBeLessThan(occluded / 100);
  await details(page).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await drag(page, await center(page), { x: 41, y: 126 });
  await expect(page.locator('.brand')).toBeVisible();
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

test('uncovers a focused point under the grip when the caption moves aside', async ({ page }) => {
  await enable(page);
  await linkHall(page);
  await button(page, 'External link ↗').click();
  await button(page, 'Focus hall').press('Enter');
  await expect(page.locator('.question-message')).toHaveText('Focused hall.');
  await button(page, 'Center').click();
  await expect(page.locator('.question-message')).toHaveText('Placed at the center.');
  await page.locator('.graph-host').evaluate((host: HTMLElement) => {
    host.style.transform = 'translate(336px, -330px)';
  });
  await button(page, 'Focus hall').press('Enter');
  await waitIdle(page);
  await expect(page.locator('.question-message')).toHaveText('Focused hall.');
  await expect(page.getByRole('application')).toBeFocused();
  const clip = { x: 976 - 8, y: 30 - 8, width: 16, height: 16 };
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
  // Verify that the exact target is behind the collapsed drawer.
  expect(
    await page.evaluate(() => {
      const engine = window.appTrace.engine!;
      const point = engine.project(4, 26, 0, { x: 0, y: 0 });
      const host = document.querySelector('.graph-host')!.getBoundingClientRect();
      const hit = document.elementFromPoint(host.x + point.x, host.y + point.y);
      const target = engine.pickPresented(engine.getPresentedCamera()!.frameId, point.x, point.y);
      return {
        target: target?.kind === 'node' ? target.id : null,
        covered: document.querySelector('.panel.closed')?.contains(hit),
      };
    }),
  ).toEqual({ target: 'hall', covered: true });
  await expect(page.locator('.question-message')).toContainText('Cannot focus hall');
  await expect(page.getByRole('application')).not.toBeFocused();
});

async function checkCaption(page: Page) {
  // A font change can resize the card without submitting a map frame.
  const action = page.getByRole('link', { name: /Open documentation/ });
  await expect(action).toBeInViewport();
  await button(page, 'Assets').focus();
  await page.keyboard.press('Shift+Tab');
  await expect(action).toBeFocused();
  await expect(action).toContainText('Open docs ↗');
  expect(
    await action.evaluate((link) => {
      // Check the title and external cue against both the drawer and HUD.
      const range = document.createRange();
      const text = document.createTreeWalker(link, NodeFilter.SHOW_TEXT);
      for (let node = text.nextNode(); node; node = text.nextNode()) {
        if (node.parentElement!.closest('[aria-hidden]')) {
          continue;
        }
        const content = node.textContent!;
        for (let index = 0; index < content.length; index++) {
          if (!content[index]!.trim()) {
            continue;
          }
          range.setStart(node, index);
          range.setEnd(node, index + 1);
          const r = range.getBoundingClientRect();
          if (!link.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) {
            return false;
          }
        }
      }
      return true;
    }),
  ).toBe(true);
}

test('fits the automatic caption between the closed drawer and the HUD', async ({ page }) => {
  await page.setViewportSize({ width: 220, height: 150 });
  await enable(page);
  await button(page, 'External link ↗').click();
  for (const mode of ['Auto', 'Column']) {
    await button(page, mode).click();
    await button(page, 'Close panel').click();
    await checkCaption(page);
    const panel = (await page.locator('.panel').boundingBox())!;
    const hud = (await page.locator('.perf-hud').boundingBox())!;
    const title = (await page.locator('.question-card strong').boundingBox())!;
    const cue = (await page.locator('.question-card small').boundingBox())!;
    expect(title.y).toBeGreaterThanOrEqual(panel.y + panel.height);
    expect(cue.y + cue.height).toBeLessThanOrEqual(hud.y);
    await button(page, 'Controls').click();
  }
});

for (const denied of [false, true]) {
  test(
    'keeps the link and status usable at 220px with storage ' + (denied ? 'full' : 'available'),
    async ({ page }) => {
      await page.setViewportSize({ width: 220, height: 150 });
      await enable(page);
      await button(page, 'External link ↗').click();
      if (denied) {
        await denyWrites(page);
      }
      await button(page, 'Center').click();
      await button(page, 'Close panel').click();
      const status = page.locator('.question-message');
      await expect(status).toContainText(denied ? 'lost on reload' : 'Placed at the center.');
      for (const height of [150, 720]) {
        await resize(page, 220, height);
        await checkCaption(page);
        await checkStatus(page, (await page.locator('.question-card a').boundingBox())!);
        expect(await status.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      }
      if (denied) {
        await resize(page, 220, 150);
        await button(page, 'Controls').click();
        await button(page, 'Box select').click();
        const prompt = page.locator('.question-message > span');
        await expect(prompt).toContainText('Drag a box');
        await expect(prompt).toBeInViewport({ ratio: 0.99 });
        await checkStatus(page, (await page.locator('.panel').boundingBox())!);
        await checkStatus(page, (await page.locator('.perf-hud').boundingBox())!);
        await expect(page.getByRole('alert')).toBeInViewport({ ratio: 0.99 });
      }
    },
  );
}

for (const mode of ['Auto', 'Column']) {
  test('fits a tilted ' + mode + ' link next to the result of a box', async ({ page }) => {
    await enable(page);
    await button(page, 'External link ↗').click();
    await page.getByRole('group', { name: 'Orientation' }).getByText('Isometric').click();
    await button(page, mode).click();
    if (mode === 'Column') {
      await denyWrites(page);
    }
    await button(page, 'Box select').click();
    await drag(page, { x: 490, y: 80 }, { x: 790, y: 655 });
    await page.getByLabel('Show lines').check();
    await button(page, 'Close panel').click();
    const message = page.locator('.question-message');
    await expect(message).toContainText(mode === 'Column' ? 'lost on reload' : 'Linked 7 targets.');
    for (const [height, scale, visible] of [
      [150, 1, 1],
      [236, 1, 2],
      [480, 1, 5],
      [236, 0.75, 2],
    ] as const) {
      await resize(page, 220, height);
      if (scale < 1) {
        await page.locator('.graph-host').evaluate((host: HTMLElement, scale) => {
          host.style.transform = 'scale(' + scale + ')';
          host.querySelector<HTMLElement>('.question-card')!.style.fontSize = '16px';
        }, scale);
      }
      await checkCaption(page);
      // Vertical SVG lines have a zero-width box, even when painted.
      const links = page.locator('.question-lines line');
      await expect(links).toHaveCount(visible);
      expect(
        await links.evaluateAll((lines) =>
          lines.every((line) => line.checkVisibility({ visibilityProperty: true })),
        ),
      ).toBe(true);
      await checkStatus(page, (await page.locator('.question-card a').boundingBox())!);
      await checkStatus(page, (await page.locator('.perf-hud').boundingBox())!);
      await checkStatus(page, (await page.locator('.panel').boundingBox())!);
      expect(await message.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
  });
}

for (const orientation of ['Upright', 'Isometric']) {
  test(
    'wraps the ' + orientation + ' caption within the scaled map without moving the handle',
    async ({ page }) => {
      await enable(page);
      await button(page, 'External link ↗').click();
      await button(page, 'Box select').click();
      await drag(page, { x: 490, y: 80 }, { x: 790, y: 655 });
      await page.getByRole('group', { name: 'Orientation' }).getByText(orientation).click();
      await button(page, 'Center').click();
      await button(page, 'Close panel').click();
      const record = await saved(page);
      for (const [width, height, scale, font] of [
        [300, 720, 1, '16px'],
        [400, 720, 1, '17px'],
        [300, 720, 1.25, ''],
        [220, 150, 1, '16px'],
        [220, 150, 1, '18px'],
        [220, 150, 1.5, ''],
        [220, 720, 2, ''],
        [300, 720, 2, ''],
        [300, 720, 0.75, ''],
        [220, 720, 0.85, ''],
        [220, 720, 0.75, '16px'],
        [260, 720, 1, '16px'],
        [320, 150, 1, '16px'],
      ] as const) {
        await resize(page, width, height);
        await page.locator('.graph-host').evaluate(
          (host: HTMLElement, { scale, font }) => {
            host.style.transform = 'scale(' + scale + ')';
            host.querySelector<HTMLElement>('.question-card')!.style.fontSize = font;
          },
          { scale, font },
        );
        await checkCaption(page);
        if (height === 150) {
          const tabs = (await page.locator('.panel').boundingBox())!;
          const title = (await page.locator('.question-card strong').boundingBox())!;
          expect(title.y).toBeGreaterThanOrEqual(tabs.y + tabs.height);
        }
        const point = await center(page);
        expect(point.x).toBeCloseTo(width / 2, 1);
        expect(point.y).toBeCloseTo(height / 2, 1);
        expect(await saved(page)).toEqual(record);
      }
    },
  );
}

for (const [orientation, x, y, font] of [
  ['Isometric', 132, 75, ''],
  ['Isometric', 180, 60, '18px'],
  ['Isometric', 1, 125, '18px'],
  ['Upright', 52, 35, ''],
  ['Upright', 200, 130, ''],
] as const) {
  test(`keeps the ${orientation} link readable beside a placed handle at ${x}, ${y}`, async ({
    page,
  }) => {
    await enable(page);
    await button(page, 'External link ↗').click();
    await page.getByRole('group', { name: 'Orientation' }).getByText(orientation).click();
    await button(page, 'Center').click();
    await button(page, 'Close panel').click();
    await resize(page, 220, 150);
    await drag(page, await center(page), { x, y });
    const record = await saved(page);
    if (font) {
      await page.locator('.question-card').evaluate((card, size) => {
        card.style.fontSize = size;
      }, font);
    }
    await checkCaption(page);
    const handle = await center(page);
    expect(handle.x).toBeCloseTo(x, 1);
    expect(handle.y).toBeCloseTo(y, 1);
    expect(await saved(page)).toEqual(record);
    await drag(page, handle, { x: 110, y: 75 });
    const moved = await center(page);
    expect(moved.x).toBeCloseTo(110, 1);
    expect(moved.y).toBeCloseTo(75, 1);
    expect((await saved(page)).placement).not.toEqual(record.placement);
  });
}

for (const [width, height, x, y] of [
  [260, 300, 259, 267],
  [292, 332, 242, 310],
  [1272, 696, 1164, 12],
] as const) {
  test('keeps the caption and grip clear of feedback at ' + width, async ({ page }) => {
    await enable(page);
    await button(page, 'External link ↗').click();
    await button(page, 'Box select').click();
    await drag(page, { x: 480, y: 76 }, { x: 780, y: 650 });
    await page.getByLabel('Show lines').check();
    await button(page, 'Center').click();
    await button(page, 'Close panel').click();
    await resize(page, width, height);
    await drag(page, await center(page), { x, y });
    await expect(page.locator('.question-message')).toHaveText('Placed on the map.');
    await checkCaption(page);
    await checkStatus(page, (await page.locator('.question-marker').boundingBox())!);
    const handle = await center(page);
    expect(handle.x).toBeCloseTo(x, 1);
    expect(handle.y).toBeCloseTo(y, 1);
    expect((await saved(page)).targets).toHaveLength(7);
  });
}

test('keeps the external caption on the screen at the center of a narrow map', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await enable(page);
  await button(page, 'External link ↗').click();
  await button(page, 'Center').click();
  await button(page, 'Close panel').click();
  const caption = page.locator('.question-card small');
  await expect(caption).toContainText('Open docs ↗');
  await expect(caption).toBeInViewport({ ratio: 0.99 });
  await resize(page, 260, 720);
  await expect(caption).toBeInViewport({ ratio: 0.99 });
  expect(await center(page)).toEqual({ x: 130, y: 360 });
  await button(page, 'Controls').click();
  await page.getByRole('group', { name: 'Orientation' }).getByText('Isometric').click();
  await button(page, 'Close panel').click();
  await resize(page, 320, 150);
  await expect(caption).toBeInViewport({ ratio: 0.99 });
  expect(await center(page)).toEqual({ x: 160, y: 75 });
  await drag(page, await center(page), { x: 160, y: 76 });
  await page.getByRole('link', { name: /Open documentation/ }).click({ trial: true });
  await expect(caption).toBeInViewport({ ratio: 0.99 });
  expect(await center(page)).toEqual({ x: 160, y: 76 });
  await resize(page, 375, 200);
  await checkCaption(page);
  const marker = await center(page);
  expect(marker.x).toBeCloseTo(187.5, 1);
  expect(marker.y).toBeCloseTo(101, 1);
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
  expect(await center(page)).toEqual({ x: 54, y: 148 });
});

test('fits both ends of a tilted caption beside Assets on a short map', async ({ page }) => {
  await enable(page);
  await button(page, 'External link ↗').click();
  await page.getByRole('group', { name: 'Orientation' }).getByText('Isometric').click();
  for (const [mode, width, height] of [
    ['Auto', 535, 230],
    ['Column', 520, 150],
  ] as const) {
    await button(page, mode).click();
    await button(page, 'Assets').click();
    await resize(page, width, height);
    await checkCaption(page);
    await button(page, 'Controls').click();
    await resize(page, 1280, 720);
  }
});

test('recovers the card and lines when the font fits again without another frame', async ({
  page,
}) => {
  await enable(page);
  await linkHall(page);
  await button(page, 'Close panel').click();
  await resize(page, 260, 720);
  const id = (await frame(page)).stats.frameId;
  const link = page.locator('.question-lines line');
  await expect(link).toHaveCount(1);
  const style = await page.addStyleTag({
    content: '.question-card {font:30px/1.5 monospace!important}',
  });
  // The caption can wrap while each word still fits. Keep the title
  // below the tabs before testing a word wider than the whole map.
  await expect(details(page)).toBeVisible();
  const tabs = (await page.locator('.panel').boundingBox())!;
  expect((await page.locator('.question-card strong').boundingBox())!.y).toBeGreaterThan(
    tabs.y + tabs.height,
  );
  await style.evaluate((node) => {
    node.textContent = '.question-card {font:60px/1.5 monospace!important}';
  });
  await expect(page.locator('.question-card')).toBeHidden();
  await expect(link).toHaveCount(0);
  await style.evaluate((node) => node.parentNode!.removeChild(node));
  await expect(details(page)).toBeVisible();
  await expect(link).toHaveCount(1);
  expect((await frame(page)).stats.frameId).toBe(id);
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
  await page.setViewportSize({ width: 375, height: 200 });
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
