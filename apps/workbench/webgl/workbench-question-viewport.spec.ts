import type { Page } from '@playwright/test';
import type { ScreenPoint } from 'strategl';
import { expect, frame, openApp, pixelDiff, projection, test, waitIdle } from './app-fixture.js';
import {
  badge,
  button,
  center,
  drag,
  enable,
  enableOrdersFixed,
  lines,
  links,
  nodeCenter,
  query,
  saved,
  show,
  waitHostReady,
} from './question-fixture.js';

const details = (page: Page) => button(page, 'Check deadlines · Details');

async function resize(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine!.getPresentedCamera()))
    .toMatchObject({ widthCss: width, heightCss: height });
  await waitIdle(page);
}

async function linkRequests(page: Page) {
  const req = await nodeCenter(page, 'requests');
  await page.mouse.click(req.x, req.y);
  await waitIdle(page);
  await button(page, '+ requests').click();
  await waitHostReady(page);
  await lines(page).check();
  await expect(page.locator('.question-lines line')).toHaveCount(1);
}

async function checkLink(page: Page, point: ScreenPoint, id = 'requests') {
  const target = await nodeCenter(page, id);
  const handle = (await page.locator('.question-marker').boundingBox())!;
  const ends = await page
    .locator(`.question-lines line[data-target="${id}"]`)
    .evaluate((line: SVGLineElement) =>
      [0, line.getTotalLength()].map((distance) => {
        const { x, y } = line.getPointAtLength(distance).matrixTransform(line.getScreenCTM()!);
        return { x, y };
      }),
    );
  expect(handle.x + handle.width / 2).toBeCloseTo(point.x, 1);
  expect(handle.y + handle.height / 2).toBeCloseTo(point.y, 1);
  for (const [i, expected] of [point, target].entries()) {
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

test('keeps both ends aligned when tabbing near edge and recovers from scale(0)', async ({
  page,
}) => {
  await enableOrdersFixed(page);
  await linkRequests(page);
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
  await enableOrdersFixed(page);
  await linkRequests(page);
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
  const { placement } = (await saved(page))!;
  if (placement.kind !== 'map') {
    throw new Error('Expected a point on the map');
  }
  const stored = projection(await frame(page)).project(placement.u, placement.v);
  expect(stored.x).toBeCloseTo(point.x, 1);
  expect(stored.y).toBeCloseTo(point.y, 1);
});

test('keeps a placed point on the included edge after zooming', async ({ page }) => {
  await enableOrdersFixed(page);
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

  test('keeps scaled map, region badges and tilted link aligned under CSS scale(1.25)', async ({
    page,
  }) => {
    await enable(page);
    await resize(page, 640, 360);
    const host = page.locator('.graph-host');
    await host.evaluate((element: HTMLElement) => {
      element.style.transform = 'scale(1.25)';
    });
    await waitIdle(page);
    // Region badges in overview mode scale cleanly in % + scale without clipping drift.
    await expect(badge(page, 'orders')).toBeVisible();
    const bBox = (await badge(page, 'orders').boundingBox())!;
    const ordersPt = await nodeCenter(page, 'orders');
    expect(
      Math.hypot(bBox.x + bBox.width / 2 - ordersPt.x, bBox.y + bBox.height / 2 - ordersPt.y),
    ).toBeLessThan(2);

    await button(page, 'External link ↗').click();
    await button(page, 'Center').click();
    await page.getByRole('group', { name: 'Orientation' }).getByText('Isometric').click();
    await button(page, 'Close panel').click();
    await button(page, 'Assets').focus();
    const before = await host.boundingBox();
    await page.keyboard.press('Shift+Tab');
    const link = page.locator('.question-card a');
    await expect(link).toBeFocused();
    expect(await host.boundingBox()).toEqual(before);
    await link.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    expect(await host.boundingBox()).toEqual(before);
    const handle = await center(page);
    expect(handle.x).toBeCloseTo(320, 1);
    expect(handle.y).toBeCloseTo(180, 1);
  });
});

test('shows an empty box result alongside the storage warning on a compact viewport', async ({
  page,
}) => {
  await page.setViewportSize({ width: 640, height: 360 });
  await openApp(page, query);
  await denyWrites(page);
  await show(page).check();
  await waitHostReady(page);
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

test('keeps card behind previews until cleared, clips Assets, and keeps keyboard focus out of chrome', async ({
  page,
}) => {
  await enableOrdersFixed(page);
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
      hidden: !document
        .querySelector<HTMLElement>('.question-pin')!
        .checkVisibility({ visibilityProperty: true }),
    };
  });
  await release.evaluate((resume) => resume());
  expect(pending).toEqual({ hit: null, hidden: true });
  await waitIdle(page);
  expect(await center(page)).toEqual({ x: 1001, y: 303 });

  // Under open drawer and expanded HUD, Tab skips the card action.
  await button(page, 'Controls').click();
  await button(page, 'Assets').focus();
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator('.question-card button')).not.toBeFocused();
  await button(page, 'Close panel').click();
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
  const v1 = button(page, 'V1');
  await v1.scrollIntoViewIfNeeded();
  const clip = (await v1.boundingBox())!;
  const visible = await page.screenshot({ clip });
  const clear = await page.screenshot({
    clip,
    style: '.question-column {visibility:hidden!important}',
  });
  expect(await pixelDiff(page, visible, clear)).toBe(0);
});

test('hides collapsed badges under open Column and marks badges inert while Box select is armed', async ({
  page,
}) => {
  await enable(page);
  await expect(badge(page, 'orders')).toBeVisible();
  // Arming Box select marks .question-regions inert so keyboard cannot activate badges underneath.
  await button(page, 'Box select').click();
  expect(await page.locator('.question-regions').evaluate((el: HTMLElement) => el.inert)).toBe(
    true,
  );
  await page.keyboard.press('Escape');
  expect(await page.locator('.question-regions').evaluate((el: HTMLElement) => el.inert)).toBe(
    false,
  );

  // Pan left so the 'orders' badge sits squarely inside .question-column's rect (x in [16, 271]),
  // proving Column actively hides overlapping badges rather than passing vacuously!
  await page.evaluate(() => window.appTrace.engine!.panBy(-300, 0));
  await waitIdle(page);
  const ordersBoxBefore = (await badge(page, 'orders').boundingBox())!;
  expect(ordersBoxBefore.x + ordersBoxBefore.width / 2).toBeGreaterThan(16);
  expect(ordersBoxBefore.x + ordersBoxBefore.width / 2).toBeLessThan(271);

  // Opening Column stacks .question-column above .question-regions and hides the covered 'orders' badge.
  await button(page, 'Column').click();
  await waitIdle(page);
  await expect(badge(page, 'orders')).toHaveCount(0);
  const columnCheck = await page.evaluate(() => {
    const col = document.querySelector<HTMLElement>('.question-column')!;
    const regions = document.querySelector<HTMLElement>('.question-regions')!;
    const colZ = Number(getComputedStyle(col).zIndex);
    const regionsZ = Number(getComputedStyle(regions).zIndex);
    const colRect = col.getBoundingClientRect();
    const overlappingBadges = [...regions.querySelectorAll<HTMLElement>('.question-region-badge')]
      .filter((b) => {
        const r = b.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        return (
          cx >= colRect.left && cx <= colRect.right && cy >= colRect.top && cy <= colRect.bottom
        );
      })
      .map((b) => b.dataset.containerId);
    return { colZ, regionsZ, overlappingBadges };
  });
  expect(columnCheck.colZ).toBeGreaterThan(columnCheck.regionsZ);
  expect(columnCheck.overlappingBadges).toEqual([]);

  // Leaving Column restores the 'orders' badge immediately.
  await button(page, 'Auto').click();
  await waitIdle(page);
  await expect(badge(page, 'orders')).toBeVisible();
});

test('keeps specimen windows clear of cards, columns, badges, messages and lines', async ({
  page,
}) => {
  await enableOrdersFixed(page);
  const req = await nodeCenter(page, 'requests');
  await page.mouse.click(req.x, req.y);
  await waitIdle(page);
  await button(page, '+ requests').click();
  await waitHostReady(page);
  await lines(page).check();
  await expect.poll(() => links(page)).toEqual(['requests']);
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
    if (width === 1280) {
      await button(page, 'Column').click();
      await page.setViewportSize({ width: 360, height: 720 });
    }
  }
});

test('avoids layout reads after DOM writes during pan and zoom frames in overview (with badges) and detail (with lines)', async ({
  page,
}) => {
  const runThrashCheck = async (setup: () => Promise<void>, anchored = false) => {
    await setup();
    await page.getByRole('application').focus();
    await page.mouse.move(380, 380);
    await waitIdle(page);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    const probe = await page.evaluateHandle(() => {
      const pin = document.querySelector<HTMLElement>('.question-pin')!;
      const origRectDesc = Object.getOwnPropertyDescriptor(
        Element.prototype,
        'getBoundingClientRect',
      )!;
      const origRect = origRectDesc.value as (this: Element) => DOMRect;
      const origOffsetWidth = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        'offsetWidth',
      )!;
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
      for (const dx of [15, -10, 120, -120]) {
        await page.evaluate((delta) => window.appTrace.engine!.panBy(delta, 8), dx);
        await waitIdle(page);
      }
      for (const factor of [1.15, 1.3, 0.7]) {
        await page.evaluate((f) => window.appTrace.engine!.zoomAt(640, 360, f), factor);
        await waitIdle(page);
      }
      // Continuous input also exercises the live FPS display and its resize observer.
      const centerU = () =>
        page.evaluate(() => window.appTrace.engine!.getPresentedCamera()!.centerU);
      const before = await centerU();
      await page.mouse.down();
      await page.mouse.move(425, 401, { steps: 9 });
      await page.mouse.up();
      await waitIdle(page);
      expect(await centerU()).not.toBe(before);
      if (anchored) {
        // A map pin can leave the viewport and return at its original size.
        await page.evaluate(() => window.appTrace.engine!.panBy(720, 0));
        await waitIdle(page);
        await expect(page.locator('.question-marker')).toBeHidden();
        await expect(details(page)).toHaveCount(0);
        await page.evaluate(() => window.appTrace.engine!.panBy(-720, 0));
        await waitIdle(page);
        await expect(details(page)).toBeVisible();
      }
    } finally {
      result = await probe.evaluate((p) => p.finish());
      await probe.dispose();
    }
    expect(result.draws).toBeGreaterThanOrEqual(8);
    expect(result.maxDrawsPerTurn).toBe(1);
    expect(result.drawsOutsideRaf).toBe(0);
    expect(result.readsAfterWrite).toBe(0);
  };

  // Phase 1: overview mode with visible region badges.
  await runThrashCheck(async () => {
    await enable(page);
    await expect(badge(page, 'orders')).toBeVisible();
    await button(page, 'Center').click();
    await button(page, 'Close panel').click();
  }, true);

  // Phase 2: detail mode with active exact SVG lines (and also test pan invalidating armed Box select).
  await runThrashCheck(async () => {
    await page.evaluate(() => localStorage.clear());
    await enableOrdersFixed(page);
    const req = await nodeCenter(page, 'requests');
    await page.mouse.click(req.x, req.y);
    await waitIdle(page);
    await button(page, '+ requests').click();
    await waitHostReady(page);
    await lines(page).check();
    await expect.poll(() => links(page)).toEqual(['requests']);
    await button(page, 'Box select').click();
    await button(page, 'Close panel').click();
  });
});

test('removes a covered badge from keyboard navigation until the card moves away', async ({
  page,
}) => {
  await enable(page);
  const orders = badge(page, 'orders');
  const box = (await orders.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await drag(page, await center(page), { x: x - 88, y });
  await expect(orders).toHaveCount(0);
  expect(
    await page.evaluate(
      ({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.question-card'),
      { x, y },
    ),
  ).toBe(true);
  await button(page, 'Auto').click();
  await expect(orders).toBeVisible();
});

for (const duringRelease of [true, false]) {
  test(
    'drops preview bounds on navigation during ' +
      (duringRelease ? 'graph buffer release' : 'graph revocation'),
    async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 720 });
      await enable(page);
      const previous = page.url();
      const preset = page.getByLabel('Scene preset');
      await preset.selectOption('progressive-mixed');
      await waitIdle(page);
      await button(page, 'Assets').click();
      await page.waitForFunction(() => window.appTrace.previews.length > 0);
      await waitIdle(page);
      await page.evaluate(
        ({ url, duringRelease }) => {
          const engine = window.appTrace.engine!;
          const navigate = () => {
            history.replaceState(null, '', url);
            window.dispatchEvent(new PopStateEvent('popstate'));
          };
          if (duringRelease) {
            // The controller can lose its installation before the graph
            // has reported revocation to the application.
            const gl = window.appTrace.contexts.values().next().value!;
            const remove = gl.deleteBuffer.bind(gl);
            gl.deleteBuffer = (buffer) => {
              gl.deleteBuffer = remove;
              remove(buffer);
              navigate();
            };
          } else {
            const { interaction } = engine;
            const stop = interaction.subscribe(() => {
              if (!interaction.installation) {
                stop();
                navigate();
              }
            });
          }
          engine.revokeGraph();
        },
        { url: previous, duringRelease },
      );

      await expect(preset).toHaveValue('overlay-regions');
      await waitHostReady(page);
      await waitIdle(page);
      expect(await page.evaluate(() => window.appTrace.previews)).toEqual([]);
      await button(page, 'Center').click();
      await expect(page.locator('.question-message')).toHaveText('Placed at the center.');
    },
  );
}

test('keeps badge activation clear of the floating status message', async ({ page }) => {
  await enable(page);
  await button(page, 'Box select').click();
  await page.keyboard.press('Escape');
  await button(page, 'Close panel').click();
  const status = page.locator('main > .question-message');
  await expect(status).toHaveText('Cancelled.');
  const orders = badge(page, 'orders');
  const box = (await orders.boundingBox())!;
  const message = (await status.boundingBox())!;
  const from = { x: 260, y: 145 };
  const to = {
    x: from.x + message.x + message.width / 2 - box.x - box.width / 2,
    y: from.y + message.y + message.height / 2 - box.y - box.height / 2,
  };
  await drag(page, from, to);
  await waitIdle(page);
  await expect(orders).toHaveCount(0);
  await drag(page, to, from);
  await waitIdle(page);
  await expect(orders).toBeVisible();
});

for (const mode of ['plan', 'isometric']) {
  test('keeps badge hits unambiguous when zoomed out in ' + mode, async ({ page }) => {
    await enable(page, query.replace('mode=plan', 'mode=' + mode));
    await button(page, 'Close panel').click();
    const badges = page.locator('.question-region-badge');
    await expect(badges).toHaveCount(3);
    await page.mouse.move(640, 360);
    await page.mouse.wheel(0, mode === 'plan' ? 1800 : 1650);
    await expect(badges).toHaveCount(1);
    await waitIdle(page);
    const id = await badges.getAttribute('data-container-id');
    const name = await badges.getAttribute('aria-label');
    await badges.click();
    await expect(page.locator('.question-message')).toHaveText(
      'Opened ' + name!.split(':')[0] + '.',
    );
    await button(page, 'Controls').click();
    await expect(page.locator('.question-tools [data-container-id]')).toHaveCount(4);
    await expect(page.locator('.question-tools [data-container-id="' + id + '"]')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });
}
