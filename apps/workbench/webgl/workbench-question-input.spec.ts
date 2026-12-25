import type { Page } from '@playwright/test';
import type { ScreenPoint } from 'strategl';
import { expect, frame, openApp, test, waitIdle } from './app-fixture.js';
import {
  button,
  center,
  drag,
  enableOrdersFixed,
  key,
  marker,
  nodeCenter,
  nodesBox,
  openRegion,
  query,
  saved,
  setTargetSet,
  show,
  waitHostReady,
} from './question-fixture.js';

async function touches(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
  const touch = (
    type: 'touchStart' | 'touchEnd' | 'touchMove' | 'touchCancel',
    ...points: ScreenPoint[]
  ) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: points.map((p, id) => ({ id: id + 1, ...p })),
    });
  return { touch, cdp };
}

async function holdFrames(page: Page) {
  const resume = await page.evaluateHandle(() => {
    const request = window.requestAnimationFrame.bind(window);
    const queue: FrameRequestCallback[] = [];
    window.requestAnimationFrame = (callback) => queue.push(callback);
    return () => {
      window.requestAnimationFrame = request;
      queue.forEach((callback) => request(callback));
    };
  });
  return () => resume.evaluate((release) => release());
}

test.describe('question checkbox labels', () => {
  test.use({ hasTouch: true });

  for (const action of ['click', 'tap'] as const) {
    test(`accepts a ${action} on the label for its own checkbox`, async ({ page }) => {
      await openApp(page, query);
      const question = page.getByText('Show question', { exact: true });
      await question[action]();
      await expect(show(page)).toBeChecked();
      await waitHostReady(page);
      await openRegion(page, 'orders');
      await setTargetSet(page, 'fixed');
      const box = await nodesBox(page, ['requests', 'returns', 'delivery'], 6);
      await button(page, 'Box select').click();
      await drag(page, box.from, box.to);
      await waitHostReady(page);
      const count = (await saved(page))!.fixedTargets.length;
      expect(count).toBeGreaterThanOrEqual(3);
      expect(count).toBeLessThanOrEqual(6);
      const linesLabel = page.getByText('Show lines', { exact: true });
      await linesLabel[action]();
      await expect(page.locator('.question-lines line')).toHaveCount(count);
      await linesLabel[action]();
      await expect(page.locator('.question-lines line')).toHaveCount(0);
      await question[action]();
      await expect(show(page)).not.toBeChecked();
      expect((await saved(page))!.fixedTargets).toHaveLength(count);
    });
  }
});

test('only links the named selection if it survives the anchor check and switches from group to fixed', async ({
  page,
}) => {
  await openApp(page, query);
  await show(page).check();
  await waitHostReady(page);
  await openRegion(page, 'orders');

  // Pressing + Selected while in Group mode explicitly switches source to fixed.
  const reqPt = await nodeCenter(page, 'requests');
  await page.mouse.click(reqPt.x, reqPt.y);
  await waitIdle(page);
  const addReq = button(page, '+ requests');
  await addReq.evaluate((element: HTMLButtonElement) => {
    const { interaction } = window.appTrace.engine!;
    const stop = interaction.subscribe(() => {
      stop();
      // The previous button is still mounted until React commits.
      element.click();
    });
    interaction.select('order-64');
  });
  const addPeak = button(page, '+ order-64');
  await expect(addPeak).toBeEnabled();
  expect((await saved(page))!.fixedTargets).toEqual([]);

  await addPeak.evaluate((element) => {
    element.addEventListener(
      'click',
      () => window.appTrace.engine!.interaction.select('requests'),
      { capture: true, once: true },
    );
  });
  await addPeak.press('Enter');
  await expect(addReq).toBeEnabled();
  expect((await saved(page))!.fixedTargets).toEqual([]);

  await addReq.evaluate((element) => {
    const engine = window.appTrace.engine!;
    element.addEventListener(
      'click',
      () => {
        const pick = engine.pickPresented.bind(engine);
        engine.pickPresented = (...args) => {
          engine.pickPresented = pick;
          const hit = pick(...args);
          engine.interaction.clearSelection();
          return hit;
        };
      },
      { once: true },
    );
  });
  await addReq.press('Enter');
  await expect(button(page, '+ Selected')).toBeDisabled();
  expect((await saved(page))!.fixedTargets).toEqual([]);

  await page.evaluate(() => window.appTrace.engine!.interaction.select('order-64'));
  await addPeak.click();
  await waitHostReady(page);
  expect(await saved(page)).toMatchObject({
    source: { kind: 'fixed' },
    fixedTargets: ['order-64'],
  });
});

test('accepts only explicit edits and commits once after a successful release', async ({
  page,
}) => {
  await enableOrdersFixed(page);
  const writes = await page.evaluateHandle((storageKey) => {
    const log: string[] = [];
    const write = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem')!
      .value as Storage['setItem'];
    Storage.prototype.setItem = function (name, value) {
      if (name === storageKey) {
        log.push(value);
      }
      write.call(this, name, value);
    };
    return log;
  }, key);
  const initial = await frame(page);
  const reqPt = await nodeCenter(page, 'requests');
  await button(page, 'Place').click();
  await page.mouse.click(reqPt.x, reqPt.y);
  expect((await saved(page))!.fixedTargets).toEqual([]);
  expect((await frame(page)).selection).toEqual([]);
  expect(await writes.jsonValue()).toHaveLength(1);
  await button(page, 'Auto').click();
  await page.mouse.click(reqPt.x, reqPt.y);
  await waitIdle(page);
  await button(page, '+ requests').click();
  await button(page, '+ requests').click();
  const peakPt = await nodeCenter(page, 'order-64');
  await page.mouse.click(peakPt.x, peakPt.y);
  await waitIdle(page);
  await expect(button(page, '+ order-64')).toBeEnabled();
  expect((await saved(page))!.fixedTargets).toEqual(['requests']);
  await button(page, 'Box select').click();
  await drag(page, { x: 20, y: 20 }, { x: 40, y: 40 });
  await expect(page.locator('.question-message')).toContainText('No visible centers');
  expect((await saved(page))!.fixedTargets).toEqual(['requests']);
  expect(await writes.jsonValue()).toHaveLength(3);
  const original = await saved(page);
  const handle = await center(page);
  await marker(page).click();
  for (const interrupt of ['Escape', 'capture', 'blur', 'outside', 'cancel']) {
    await page.mouse.move(handle.x, handle.y);
    await page.mouse.down();
    await page.mouse.move(451, 248);
    const at = await center(page);
    expect(Math.hypot(at.x - 451, at.y - 248), interrupt).toBeLessThan(0.5);
    if (interrupt === 'Escape') {
      await page.keyboard.press('Escape');
    }
    if (interrupt === 'capture') {
      await marker(page).evaluate((node) => node.releasePointerCapture(1));
    }
    if (interrupt === 'blur') {
      await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    }
    if (interrupt === 'outside') {
      await page.mouse.move(-3, -8);
    }
    if (interrupt === 'cancel') {
      await marker(page).dispatchEvent('pointercancel', { pointerId: 1 });
    }
    await page.mouse.up();
    expect(await center(page), interrupt).toEqual(handle);
    expect(await saved(page)).toEqual(original);
  }
  await button(page, 'Box select').click();
  await page.mouse.move(490, 90);
  await page.mouse.down();
  await page.mouse.move(725, 285);
  await expect(page.locator('.question-box')).toBeVisible();
  await page.keyboard.down('Escape');
  await page.keyboard.down('Escape');
  await page.keyboard.up('Escape');
  await page.mouse.up();
  await expect(page.locator('.question-field')).not.toBeVisible();
  await expect(button(page, 'Close panel')).toBeVisible();
  expect(await writes.jsonValue()).toHaveLength(3);
  await waitIdle(page);
  expect(await frame(page)).toMatchObject({ origin: initial.origin, selection: ['order-64'] });
  await drag(page, { x: 450, y: 200 }, { x: 505, y: 230 });
  await waitIdle(page);
  expect((await frame(page)).origin.x).toBeGreaterThan(initial.origin.x + 40);
  expect(await saved(page)).toEqual(original);
});

test('rejects interrupting pointer clicks, mouse chords and middle clicks on the link', async ({
  page,
}) => {
  await enableOrdersFixed(page);
  const reqPt = await nodeCenter(page, 'requests');
  await page.mouse.click(reqPt.x, reqPt.y);
  await waitIdle(page);
  await button(page, '+ requests').click();
  await waitHostReady(page);
  const linked = await saved(page);
  expect(linked!.fixedTargets).toEqual(['requests']);

  const at = await center(page);
  const clear = button(page, 'Clear');
  await clear.scrollIntoViewIfNeeded();
  const bounds = (await clear.boundingBox())!;
  const { touch, cdp } = await touches(page);
  try {
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(440, 205);
    await touch('touchStart', {
      x: bounds.x + bounds.width / 2,
      y: bounds.y + bounds.height / 2,
    });
    await touch('touchEnd');
    await page.mouse.up();
    await waitIdle(page);
    expect(await saved(page)).toEqual(linked);

    // Mouse chord from the map stays out of Controls.
    await touch('touchStart', { x: 400, y: 390 });
    await touch('touchMove', { x: 480, y: 435 });
    await page.mouse.move(320, 270);
    await page.mouse.down({ button: 'middle' });
    await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await page.mouse.up({ button: 'middle' });
    await touch('touchEnd');
    expect(await saved(page)).toEqual(linked);

    // Middle click on external link rejected while finger owns handle.
    await button(page, 'External link ↗').click();
    await page
      .context()
      .route('https://github.com/**', (route) => route.fulfill({ body: 'Guide' }));
    const clicks = await page.evaluateHandle(() => {
      const prevented: boolean[] = [];
      window.addEventListener('auxclick', (event) => prevented.push(event.defaultPrevented), true);
      return prevented;
    });
    await touch('touchStart', await center(page));
    await page.getByRole('link', { name: /Open documentation/ }).click({ button: 'middle' });
    await touch('touchEnd');
    expect(await clicks.jsonValue()).toEqual([true]);
    expect(page.context().pages()).toHaveLength(1);

    await clear.press('Enter');
    expect((await saved(page))!.fixedTargets).toEqual([]);
  } finally {
    await cdp.detach();
  }
});

test('checks capture ownership, rejects transferred capture, and distinguishes hover clear from flight', async ({
  page,
}) => {
  await enableOrdersFixed(page);
  await page.evaluate(() => window.appTrace.engine!.setReducedMotion(false));
  const reqPt = await nodeCenter(page, 'requests');
  await page.mouse.click(reqPt.x, reqPt.y);
  await waitIdle(page);
  await button(page, '+ requests').click();
  const clear = button(page, 'Clear');
  const box = await nodesBox(page, ['requests', 'returns'], 8);

  for (const mode of ['drag', 'Place', 'Box select']) {
    if (mode !== 'drag') {
      await button(page, mode).click();
    }
    const start = mode === 'drag' ? await center(page) : box.from;
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    if (mode !== 'Place') {
      await page.mouse.move(450, 250);
    }
    await clear.evaluate((control) => control.setPointerCapture(1));
    await page.mouse.up();
    expect(await saved(page)).toMatchObject({
      fixedTargets: ['requests'],
      placement: { kind: 'auto' },
    });
  }

  for (const fly of [false, true]) {
    await button(page, 'Auto').click();
    const point = await center(page);
    const peak = await nodeCenter(page, 'order-64');
    await page.mouse.move(peak.x, peak.y);
    await waitIdle(page);
    expect((await frame(page)).hoveredId).toBe('order-64');
    const resume = await holdFrames(page);
    await page.mouse.move(point.x, point.y);
    if (fly) {
      await page.evaluate(() =>
        window.appTrace.engine!.flyToEntity('order-64', { durationMs: 240 }),
      );
    }
    await page.mouse.down();
    await page.mouse.move(400, 200);
    await page.mouse.up();
    await resume();
    await waitIdle(page);
    expect((await saved(page))!.placement.kind).toBe(fly ? 'auto' : 'map');
  }
});

test('ends armed action when linking selection, keeps field below drawer, and handles exclusive touch', async ({
  page,
}) => {
  await enableOrdersFixed(page);
  const reqPt = await nodeCenter(page, 'requests');
  await page.mouse.click(reqPt.x, reqPt.y);
  await waitIdle(page);
  for (const mode of ['Box select', 'Place']) {
    await button(page, mode).click();
    await button(page, '+ requests').click();
    await expect(page.locator('.question-field')).toBeHidden();
    await expect(button(page, mode)).toHaveAttribute('aria-pressed', 'false');
    expect((await saved(page))!.fixedTargets).toEqual(['requests']);
  }

  await button(page, 'Place').click();
  await button(page, 'Close panel').click();
  await page.keyboard.press('Tab');
  const controlsBounds = (await button(page, 'Controls').boundingBox())!;
  await page.mouse.click(
    controlsBounds.x + controlsBounds.width / 2,
    controlsBounds.y + controlsBounds.height / 2,
  );
  await expect(button(page, 'Close panel')).toBeVisible();
  expect((await saved(page))!.placement).toEqual({ kind: 'auto' });

  const { touch, cdp } = await touches(page);
  try {
    const handle = await center(page);
    const at = { x: 355, y: 360 };
    await touch('touchStart', handle);
    await touch('touchMove', at);
    await touch('touchEnd');
    expect(await center(page)).toEqual(at);
    const moved = await saved(page);
    for (const cancelTouch of [true, false]) {
      await touch('touchStart', at);
      const next = { x: 480, y: 380 };
      await touch('touchMove', next);
      expect(await center(page)).toEqual(next);
      if (cancelTouch) {
        await touch('touchCancel');
      } else {
        await touch('touchStart', next, { x: 540, y: 420 });
        await touch('touchMove', { x: 490, y: 380 }, { x: 665, y: 475 });
        await touch('touchEnd');
      }
      expect(await saved(page)).toEqual(moved);
      expect(await center(page)).toEqual(at);
    }
  } finally {
    await cdp.detach();
  }
});

test('cancels armed Box select on camera move or toggle-off and recovers from touch select without pointerup', async ({
  page,
}) => {
  await enableOrdersFixed(page);
  await button(page, 'Box select').click();
  await expect(page.locator('.question-field')).toBeVisible();
  await page.evaluate(() => window.appTrace.engine!.panBy(30, 0));
  await waitIdle(page);
  await expect(page.locator('.question-field')).toBeHidden();
  await expect(button(page, 'Box select')).toHaveAttribute('aria-pressed', 'false');

  // Disarm on Show question toggle off.
  await button(page, 'Place').click();
  await expect(page.locator('.question-field')).toBeVisible();
  await show(page).uncheck();
  await expect(page.locator('.question-field')).toHaveCount(0);
  await show(page).check();
  await waitHostReady(page);
  await expect(button(page, 'Place')).toHaveAttribute('aria-pressed', 'false');

  // Touch pointerdown on native <select> without pointerup must NOT lock out subsequent clicks.
  await page.evaluate(() => {
    const select = document.querySelector<HTMLSelectElement>('.question-tools select')!;
    select.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        pointerId: 99,
        pointerType: 'touch',
        button: 0,
        buttons: 1,
      }),
    );
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await button(page, 'Box select').click();
  await expect(page.locator('.question-field')).toBeVisible();
  await page.keyboard.press('Escape');
});
