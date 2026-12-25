import { expect, test } from '@playwright/test';
import { pyramidPage, readState, ready } from './pyramid-fixture.js';

function origin() {
  return window.runtimeLab.engine.project(0, 0, 0, { x: 0, y: 0 });
}

test('requires a new key press after replacement even when the surface stays focused', async ({
  page,
}) => {
  await pyramidPage(page);
  await ready(page);
  const surface = page.getByRole('application');
  await surface.focus();
  await page.keyboard.down('End');
  await page.keyboard.down('ArrowRight');
  expect(await page.evaluate(readState)).toMatchObject({ focusedId: 'n0', active: 'n0 in A' });
  const before = await page.evaluate(origin);

  // The new controller is installed, but the manual clock has not drawn its first frame.
  await page.evaluate(async () => {
    const { engine, ticks } = window.runtimeLab;
    engine.setScene(window.pyramidLab.scene, { lod: { maxInstances: 32_000 } });
    await ticks(1);
  });
  await expect(surface).toBeFocused();
  expect((await page.evaluate(readState)).status).toBe('loading');
  await page.keyboard.down('ArrowRight');
  await page.keyboard.down('ArrowDown');
  expect(await page.evaluate(origin)).toEqual(before);

  await ready(page);
  await expect(surface).toBeFocused();
  for (const key of ['End', 'ArrowRight', 'ArrowDown']) {
    await page.keyboard.down(key);
    await page.keyboard.up(key);
  }
  expect(await page.evaluate(origin)).toEqual(before);
  expect(await page.evaluate(readState)).toMatchObject({ focusedId: null, active: null, live: '' });

  await page.keyboard.press('End');
  expect(await page.evaluate(readState)).toMatchObject({ focusedId: 'n0', active: 'n0 in A' });
  await page.keyboard.down('ArrowRight');
  await page.keyboard.down('ArrowRight');
  await page.keyboard.up('ArrowRight');
  expect((await page.evaluate(origin)).x).toBeCloseTo(before.x - 96);
});

test('keeps graph repeats within a single press and drops them on blur and keyup', async ({
  page,
}) => {
  await pyramidPage(page);
  await ready(page);
  const surface = page.getByRole('application');
  await surface.focus();
  await page.keyboard.down(']');
  expect((await page.evaluate(readState)).focusedId).toBe('R');
  await page.keyboard.down(']');
  expect((await page.evaluate(readState)).focusedId).toBe('B');
  await page.locator('#sentinel').focus();
  await surface.focus();
  await page.keyboard.down(']');
  await page.keyboard.up(']');
  expect((await page.evaluate(readState)).focusedId).toBe('B');

  await page.keyboard.press(']');
  await surface.evaluate((element) => {
    element.dispatchEvent(
      new KeyboardEvent('keydown', { key: ']', code: 'BracketRight', repeat: true }),
    );
  });
  expect((await page.evaluate(readState)).focusedId).toBe('n12');
});

test('ignores pointer gestures until the first map frame', async ({ page }) => {
  await pyramidPage(page);
  await ready(page);
  const point = await page.evaluate(async () => {
    const { engine, ticks } = window.runtimeLab;
    const point = engine.project(4.5, 19.5, 0, { x: 0, y: 0 });
    engine.setScene(window.pyramidLab.scene, { lod: { maxInstances: 32_000 } });
    await ticks(1);
    return point;
  });
  const before = await page.evaluate(origin);
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.mouse.move(point.x + 48, point.y);
  await page.mouse.up();
  await page.mouse.click(point.x, point.y);
  await page.mouse.wheel(0, 120);
  await page.evaluate(() => window.runtimeLab.ticks(2));
  expect((await page.evaluate(readState)).status).toBe('loading');
  await ready(page);
  expect(await page.evaluate(origin)).toEqual(before);
  expect(await page.evaluate(readState)).toMatchObject({ hoveredId: null, selection: [] });
  // Match Chromium's pointer coordinates, including its rounding before unprojection.
  const reads = await page.evaluate(
    ({ x, y }) => {
      const { engine, trace } = window.runtimeLab;
      const { calls, locates, edgeReads } = window.pyramidLab;
      const counters = () => [
        calls.length,
        locates.length,
        edgeReads.length,
        trace.requests,
        trace.reads,
      ];
      const before = counters();
      const { frameId } = engine.getPresentedCamera()!;
      const hit = engine.pickPresented(frameId, x, y);
      for (let i = 0; i < 10; i++) {
        engine.pickPresented(frameId, x, y);
      }
      return { before, after: counters(), hit };
    },
    { x: Math.fround(point.x), y: Math.fround(point.y) },
  );
  expect(reads.after).toEqual(reads.before);
  expect(reads.hit).toMatchObject({
    storage: 'pyramid',
    kind: 'node',
    id: 'n0',
    address: expect.any(Object),
  });
  await page.mouse.click(point.x, point.y);
  expect(await page.evaluate(() => window.pyramidLab.selections.at(-1)?.hit)).toEqual(reads.hit);
  expect(await page.evaluate(readState)).toMatchObject({ hoveredId: 'n0', selection: ['n0'] });
});
