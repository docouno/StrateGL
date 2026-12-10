import type { Page } from '@playwright/test';
import {
  expect,
  imageColors,
  openApp,
  pixelDiff,
  snapshot,
  test,
  waitIdle,
} from './app-fixture.js';

async function lastFrame(page: Page) {
  return page.evaluate(() => window.appTrace.frames.at(-1)!);
}

async function sceneImage(page: Page) {
  // Sample the middle of the graph, clear of the HUD, toolbar and panel.
  return page.screenshot({ clip: { x: 120, y: 120, width: 720, height: 480 } });
}

async function keyFrame(page: Page, key: string) {
  const before = (await lastFrame(page)).stats.frameId;
  await page.locator('canvas').evaluate((canvas) => canvas.parentElement!.focus());
  await page.keyboard.press(key);
  await expect.poll(async () => (await lastFrame(page)).stats.frameId).toBeGreaterThan(before);
  await waitIdle(page);
  return lastFrame(page);
}

async function chooseScene(page: Page, preset: string) {
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await page.getByLabel('Scene preset').selectOption(preset);
  await expect.poll(() => page.evaluate(() => window.appTrace.scene?.preset)).toBe(preset);
  await page.getByRole('button', { name: 'Close panel' }).click();
  await waitIdle(page);
}

test('Prisms 100 projections, lighting and deep link reload @snapshot', async ({ page }) => {
  await openApp(page, 'scene=prisms-100');
  const iso = await sceneImage(page);
  expect(await imageColors(page, iso)).toBeGreaterThan(6);
  expect((await lastFrame(page)).stats).toMatchObject({
    viewMode: 'isometric',
    visibleInstances: 101,
  });
  await snapshot(page, 'prisms-100-isometric-dark.png');

  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  await waitIdle(page);
  expect((await lastFrame(page)).stats.viewMode).toBe('plan');
  await page.getByRole('button', { name: 'Close panel' }).click();
  expect(await pixelDiff(page, iso, await sceneImage(page))).toBeGreaterThan(1000);
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await page.getByRole('button', { name: 'Light', exact: true }).click();
  await page.getByRole('button', { name: 'Close panel' }).click();
  expect(new URL(page.url()).searchParams.get('night')).toBe('0');
  // A shared deep link frames the scene for its chosen projection on load.
  await page.reload();
  await waitIdle(page);
  expect((await lastFrame(page)).stats).toMatchObject({ viewMode: 'plan', visibleInstances: 101 });
  await snapshot(page, 'prisms-100-plan-light.png');
  const light = await sceneImage(page);
  expect(await imageColors(page, light)).toBeGreaterThan(4);
  await page.reload();
  await waitIdle(page);
  expect(await pixelDiff(page, light, await sceneImage(page))).toBe(0);
});

test('default 10k overview keeps the graph resident through camera commands @snapshot', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await openApp(page);
  expect(await page.evaluate(() => window.appTrace.scene)).toMatchObject({
    preset: 'prisms-10k',
    nodes: 10000,
    edges: 9900,
  });
  const first = await lastFrame(page);
  expect(first.stats).toMatchObject({
    visibleInstances: 10001,
    detail: 'coarse',
    viewMode: 'isometric',
  });
  expect(await imageColors(page, await sceneImage(page))).toBeGreaterThan(4);
  await snapshot(page, 'prisms-10k-isometric.png');

  // Park the pointer over chrome. Keyboard pan/zoom must not turn a hovered
  // entity into a moving highlight, which legitimately writes overlay buffers.
  await page.getByRole('button', { name: 'Performance and state' }).hover();
  await waitIdle(page);
  const marker = await page.evaluate(() => ({
    writes: window.appTrace.writes,
    frames: window.appTrace.frames.length,
  }));
  expect(marker.writes).toBeGreaterThan(0);

  let presented = await sceneImage(page);
  async function expectGraphMoved(command: string) {
    const next = await sceneImage(page);
    expect(await pixelDiff(page, presented, next), command).toBeGreaterThan(1000);
    presented = next;
  }

  for (const mode of ['isometric', 'plan'] as const) {
    const start = await lastFrame(page);
    expect(start.stats.viewMode).toBe(mode);
    const pan = await keyFrame(page, 'ArrowRight');
    expect(pan.origin.x - start.origin.x).toBeCloseTo(-48, 5);
    await expectGraphMoved(mode + ' pan');
    const zoom = await keyFrame(page, '=');
    expect(zoom.unit.x - zoom.origin.x).toBeCloseTo(1.25 * (pan.unit.x - pan.origin.x), 5);
    await expectGraphMoved(mode + ' zoom');

    const nextMode = mode === 'isometric' ? 'plan' : 'isometric';
    await page.getByRole('button', { name: 'Controls', exact: true }).click();
    const label = nextMode === 'plan' ? 'Plan' : 'Isometric';
    await page.getByRole('button', { name: label, exact: true }).click();
    await page.getByRole('button', { name: 'Close panel' }).click();
    await expect.poll(async () => (await lastFrame(page)).stats.viewMode).toBe(nextMode);
    await waitIdle(page);
    await expectGraphMoved(mode + ' to ' + nextMode);
  }
  const motion = await page.evaluate(
    (marker) => ({
      frames: window.appTrace.frames.slice(marker.frames),
      writes: window.appTrace.writes - marker.writes,
    }),
    marker,
  );
  expect(motion.frames.length).toBeGreaterThanOrEqual(6);
  for (const frame of motion.frames) {
    expect(frame.stats.chunkUploads).toBe(0);
    expect(frame.stats.visibleInstances).toBeGreaterThan(0);
    expect(frame.hoveredId).toBeNull();
    expect(frame.selection).toEqual([]);
  }
  expect(motion.writes).toBe(0);
  const activity = () =>
    page.evaluate(() => [window.appTrace.frames.at(-1)!.stats.frameId, window.appTrace.requests]);
  const idle = await activity();
  // Observe a quiet window longer than the gesture inactivity deadline.
  await page.waitForTimeout(200);
  expect(await activity()).toEqual(idle);
  await keyFrame(page, 'ArrowLeft');
  expect((await activity())[0]).toBeGreaterThan(idle[0]!);
});

test('multi-footprint keeps all three objects in monochrome @snapshot', async ({ page }) => {
  await openApp(page, 'scene=multi-footprint');
  const color = await sceneImage(page);
  expect((await lastFrame(page)).stats.visibleInstances).toBe(3);
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await page.getByRole('button', { name: 'Monochrome', exact: true }).click();
  await page.getByRole('button', { name: 'Close panel' }).click();
  await waitIdle(page);
  const mono = await sceneImage(page);
  expect((await lastFrame(page)).stats.visibleInstances).toBe(3);
  expect(await imageColors(page, mono)).toBeGreaterThan(4);
  expect(await pixelDiff(page, color, mono)).toBeGreaterThan(1000);
  await snapshot(page, 'multi-footprint-monochrome.png');
});

for (const mode of ['isometric', 'plan'] as const) {
  test(`far coordinates retain near-scene geometry and camera deltas in ${mode} @snapshot`, async ({
    page,
  }) => {
    await openApp(page, 'scene=prisms-100&mode=' + mode);
    const nearOrigin = await page.evaluate(() => window.appTrace.scene!.origin);
    const near = await sceneImage(page);
    await keyFrame(page, 'ArrowRight');
    const nearPan = await sceneImage(page);
    expect(await pixelDiff(page, near, nearPan)).toBeGreaterThan(1000);
    await chooseScene(page, 'far-coords');
    const farOrigin = await page.evaluate(() => window.appTrace.scene!.origin);
    expect(farOrigin.u - nearOrigin.u).toBe(1_000_000);
    expect(farOrigin.v - nearOrigin.v).toBe(-1_000_000);
    expect((await lastFrame(page)).stats.visibleInstances).toBe(101);
    expect(await pixelDiff(page, near, await sceneImage(page))).toBe(0);
    await snapshot(page, 'far-coords-' + mode + '.png');
    await keyFrame(page, 'ArrowRight');
    expect(await pixelDiff(page, nearPan, await sceneImage(page))).toBe(0);
    await chooseScene(page, 'multi-footprint');
    expect((await lastFrame(page)).stats.visibleInstances).toBe(3);
    await chooseScene(page, 'far-coords');
    expect(await pixelDiff(page, near, await sceneImage(page))).toBe(0);
  });
}

test('history navigation reapplies the decoded projection and fits the requested preset', async ({
  page,
}) => {
  await openApp(page, 'scene=prisms-100&mode=bogus&night=0&drawer=controls');
  expect((await lastFrame(page)).stats.viewMode).toBe('isometric');
  await expect(page.getByRole('button', { name: 'Light', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  const initialUrl = page.url();
  const fitted = (await lastFrame(page)).origin;
  // Install a genuine browser history entry, as a host linking between scenes
  // would. Subsequent control edits are replaceState operations on this entry.
  await page.evaluate(() => {
    history.pushState(null, '', '?scene=multi-footprint&mode=plan&drawer=controls');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.getByLabel('Scene preset')).toHaveValue('multi-footprint');
  await waitIdle(page);
  expect((await lastFrame(page)).stats).toMatchObject({ viewMode: 'plan', visibleInstances: 3 });
  await page.getByRole('button', { name: 'Close panel' }).click();
  await keyFrame(page, 'ArrowRight');
  await page.goBack();
  await expect(page).toHaveURL(initialUrl);
  await expect(page.getByLabel('Scene preset')).toHaveValue('prisms-100');
  await waitIdle(page);
  const restored = await lastFrame(page);
  expect(restored.stats).toMatchObject({ viewMode: 'isometric', visibleInstances: 101 });
  expect(restored.origin).toEqual(fitted);
});
