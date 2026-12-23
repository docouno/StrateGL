import type { Locator, Page } from '@playwright/test';
import { expect, imageColors, openApp, pixelDiff, test, waitIdle } from './app-fixture.js';

function hud(page: Page) {
  return page.getByRole('button', { name: 'Performance and state' });
}

function exposedAtCenter(locator: Locator) {
  return locator.evaluate((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  });
}

function metric(page: Page, label: string) {
  return page
    .getByRole('region', { name: 'Renderer metrics' })
    .getByText(label, { exact: true })
    .locator('+ dd');
}

// Install the clock before the page fixture counts animation requests.
// A slow driver must not turn a single drag into several quiet periods.
const timed = test.extend({
  context: async ({ context }, use) => {
    await context.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
    await use(context);
  },
});

async function panTo(page: Page, x: number, y: number) {
  await page.mouse.move(x, y);
  await page.clock.runFor(32);
}

async function expectQuiet(page: Page) {
  await page.clock.runFor(160);
  await expect(hud(page)).toContainText('IDLE 0 FPS');
  const counters = () =>
    page.evaluate(() => {
      const trace = window.appTrace;
      return [trace.frames.at(-1)!.stats.frameId, trace.requests];
    });
  const before = await counters();
  // An interval longer than the gesture quiet timeout detects a polling HUD.
  await page.clock.runFor(240);
  expect(await counters()).toEqual(before);
}

timed(
  'reports separately awakened drag frames, then sleeps with the mouse held or released',
  async ({ page }) => {
    await openApp(page, '?scene=prisms-100');
    await hud(page).click();
    await expect(hud(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(metric(page, 'Visible instances')).toHaveText('101');
    await page.clock.pauseAt(new Date('2030-01-01T01:00:00Z'));
    await page.mouse.move(260, 440);
    await page.mouse.down();
    const start = await page.evaluate(() => ({
      count: window.appTrace.frames.length,
      requests: window.appTrace.requests,
      origin: window.appTrace.frames.at(-1)!.origin,
    }));
    for (const x of [272, 284, 296, 308, 320, 332]) {
      await panTo(page, x, 440);
    }
    const moving = await page.evaluate((from) => window.appTrace.frames.slice(from), start.count);
    expect(moving).toHaveLength(6);
    expect(await page.evaluate(() => window.appTrace.requests)).toBeGreaterThan(start.requests);
    expect(moving.filter((frame) => frame.stats.frameTimeMs === null).length).toBeGreaterThan(1);
    expect(moving.at(-1)!.origin.x - start.origin.x).toBeCloseTo(72, 2);
    expect(moving.at(-1)!.origin.y).toBeCloseTo(start.origin.y, 2);
    await expect(metric(page, 'FPS')).toHaveText('31.3');
    await expect(metric(page, 'p95 frame')).toHaveText('32.0 ms');
    await expectQuiet(page);
    await page.mouse.up();
    await expectQuiet(page);

    await page.mouse.down();
    await panTo(page, 346, 440);
    // A new gesture's first submitted frame is only a timing anchor.
    expect(await metric(page, 'p95 frame').textContent()).toBe('—');
    await panTo(page, 360, 440);
    await expect(metric(page, 'p95 frame')).toHaveText('32.0 ms');
    await page.mouse.up();
    await expectQuiet(page);
  },
);

test('exposes an unavailable WebGL 2 context as a startup error', async ({ page }) => {
  await page.addInitScript(() => {
    const original = Reflect.get(HTMLCanvasElement.prototype, 'getContext');
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      ...args: Parameters<typeof original>
    ) {
      if (args[0] === 'webgl2') {
        return null;
      }
      return Reflect.apply(original, this, args);
    } as typeof original;
  });
  await page.setViewportSize({ width: 360, height: 720 });
  await page.goto('https://workbench.test/?scene=labels-sparse&drawer=controls');
  const alert = page.getByRole('alert');
  await expect(alert).toContainText(/WebGL/i);
  expect(await exposedAtCenter(alert)).toBe(true);
  await expect(hud(page)).toContainText('FAILED');
  await expect(page.getByRole('checkbox', { name: 'Labels' })).toBeDisabled();
  expect(await exposedAtCenter(hud(page))).toBe(true);
  await expect(page.getByText('IDLE 0 FPS', { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => window.appTrace.frames.length)).toBe(0);
});

async function cycleContext(page: Page, whileLost?: () => Promise<void>) {
  const frame = await page.evaluate(() => window.appTrace.frames.at(-1)!.stats.frameId);
  const extension = await page.evaluateHandle(() => {
    const [context] = window.appTrace.contexts;
    return context!.getExtension('WEBGL_lose_context')!;
  });
  await extension.evaluate((ext) => ext.loseContext());
  await expect(hud(page)).toContainText('CONTEXT LOST');
  expect(await exposedAtCenter(hud(page))).toBe(true);
  await expect(hud(page)).not.toContainText('IDLE');
  expect(await page.evaluate(() => window.appTrace.losses)).toBe(1);
  await whileLost?.();
  await extension.evaluate((ext) => ext.restoreContext());
  await page.waitForFunction(
    (previous) => (window.appTrace.frames.at(-1)?.stats.frameId ?? 0) > previous,
    frame,
  );
  const restored = await page.evaluate(() => {
    const trace = window.appTrace;
    const [context] = trace.contexts;
    trace.losses = 0;
    const unexpected = trace.errors.filter((error) => error !== context!.CONTEXT_LOST_WEBGL);
    trace.errors.length = 0;
    return { states: trace.states, unexpected };
  });
  expect(restored.states.slice(-3)).toEqual(['lost', 'pending', 'ready']);
  expect(restored.unexpected).toEqual([]);
  await waitIdle(page);
}

test('uses the selection made while placement commands were disabled', async ({ page }) => {
  await openApp(page, 'scene=placement&mode=plan&drawer=controls');
  const choose = page.getByRole('button', { name: 'Choose destination' });
  const placement = page.getByRole('group', { name: 'Node placement' });
  await page.evaluate(() => window.appTrace.engine!.interaction.select('A'));
  await expect(placement.getByRole('status')).toContainText('A · (1, 1)');
  await cycleContext(page, async () => {
    await expect(choose).toBeDisabled();
    await page.evaluate(() => window.appTrace.engine!.interaction.select('B'));
  });
  await expect(placement.getByRole('status')).toContainText('B · (3, 1)');
  await choose.click();
  await expect(placement.getByRole('status')).toContainText('B · Point inside a grid slot.');
  await page.keyboard.press('Escape');
});

test('disables review commands during context loss and restores the active trace', async ({
  page,
}) => {
  await openApp(page, 'scene=drakon&drawer=controls');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('Guarded').press('Enter');
  await button('Retry').press('Enter');
  await waitIdle(page);
  // Exclude the drawer and HUD so only the drawing can account for a change.
  const drawing = () => page.screenshot({ clip: { x: 0, y: 64, width: 900, height: 592 } });
  const traced = await drawing();
  const visits = page.getByRole('list', { name: 'Visits' }).getByRole('listitem');
  const enabled = page.locator('.review-actions button:enabled');
  const active = await enabled.count();
  expect(active).toBeGreaterThan(0);
  await cycleContext(page, async () => {
    await expect(visits).toHaveCount(16);
    await expect(page.locator('.review-actions button:disabled')).toHaveCount(active);
  });
  expect(await pixelDiff(page, traced, await drawing())).toBe(0);
  await cycleContext(page, () =>
    page.evaluate(() => {
      const { engine, scene } = window.appTrace;
      engine!.setScene(scene!.diagram!);
    }),
  );
  expect(await pixelDiff(page, traced, await drawing())).toBe(0);
  await expect(enabled).toHaveCount(active);
  await expect(button('Guarded')).toHaveAttribute('aria-pressed', 'true');
  await expect(button('Retry')).toHaveAttribute('aria-pressed', 'true');
  await expect(visits).toHaveCount(16);
  await button('Off').press('Enter');
  await expect(visits).toHaveCount(0);
  await waitIdle(page);
  expect(await pixelDiff(page, traced, await drawing())).toBeGreaterThan(0);
});

for (const width of [1280, 360]) {
  test(`restores the same WebGL surface, graph and specimen after a real context loss at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 720 });
    await openApp(page, '?scene=prisms-100&drawer=assets&motion=reduce');
    await page.waitForFunction(() => window.appTrace.previews.length > 0);
    await waitIdle(page);
    const canvas = page.locator('canvas');
    const original = await canvas.elementHandle();
    const before = await page.screenshot();
    const clip = await page.evaluate(() => {
      const preview = window.appTrace.previews[0]!;
      return preview.clipCss ?? preview.rectCss;
    });
    const tile = await page.screenshot({ clip });
    expect(await imageColors(page, tile)).toBeGreaterThan(1);

    await cycleContext(page);
    expect(await original.evaluate((element) => element === document.querySelector('canvas'))).toBe(
      true,
    );
    expect(await page.evaluate(() => window.appTrace.contexts.size)).toBe(1);
    expect(await pixelDiff(page, tile, await page.screenshot({ clip }))).toBe(0);
    expect(await pixelDiff(page, before, await page.screenshot())).toBe(0);

    const focus = page.locator('[data-specimen] button:enabled').first();
    await focus.click();
    // The restored overview may still be the last idle frame when click returns.
    await expect
      .poll(() => page.evaluate(() => window.appTrace.frames.at(-1)!.stats.visibleInstances))
      .toBeLessThan(101);
    await waitIdle(page);
  });
}
