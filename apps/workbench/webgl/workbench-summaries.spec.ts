import type { Page } from '@playwright/test';
import type { ScreenPoint, ViewMode } from 'strategl';
import { layoutGraph } from 'strategl/layout';
import { expect, openApp, pixelDiff, test, waitIdle } from './app-fixture.js';
import { summaryGraph } from './summary-graph.js';

const { scene } = layoutGraph(summaryGraph());
const query = 'scene=spatial-summaries&motion=reduce&mode=';

async function frame(page: Page) {
  return page.evaluate(() => window.appTrace.frames.at(-1)!);
}

// Recover the camera basis from two samples and project the Node layout independently.
function camera({ stats, unit, origin }: Awaited<ReturnType<typeof frame>>) {
  const scale = unit.x - origin.x;
  const iso = stats.viewMode === 'isometric';
  function project(u: number, v: number, z = 0) {
    return {
      x: origin.x + scale * (iso ? u - v : u),
      y: origin.y + scale * (iso ? (u + v) / 2 - Math.sqrt(1.5) * z : v),
    };
  }
  function top(i: number) {
    const { u, v, heightEnvelope } = scene.placements[i]!;
    const height = scene.nodes[i]!.attributes!.metric ? 0.995 : 0.36;
    return project(u + 0.5, v + 0.5, height * heightEnvelope);
  }
  return {
    pitch: Math.hypot(scale, unit.y - origin.y),
    root: project(11, 14),
    corridor: project(11, 15),
    reserve: project(6.5, 23.5),
    insideA: project(13, 21),
    edge: project(12.5, 26),
    top,
  };
}

async function wheel(page: Page, delta: number) {
  const previous = await frame(page);
  const before = camera(previous);
  await page.mouse.move(before.insideA.x, before.insideA.y);
  // Chromium converts the synthetic wheel delta from device to CSS pixels.
  await page.mouse.wheel(0, delta * previous.stats.dpr);
  await expect.poll(() => page.evaluate(() => window.appTrace.wheelDelta)).toBe(delta);
  const target = before.pitch * Math.exp(-delta * 0.002);
  await expect.poll(async () => camera(await frame(page)).pitch).toBeCloseTo(target, 3);
  await waitIdle(page);
  const next = await frame(page);
  const after = camera(next);
  // Chromium rounds the anchor to a CSS pixel.
  expect(Math.abs(after.insideA.x - before.insideA.x)).toBeLessThan(2);
  expect(Math.abs(after.insideA.y - before.insideA.y)).toBeLessThan(2);
  return next;
}

async function click(page: Page, point: ScreenPoint, id: string) {
  await page.mouse.click(point.x, point.y);
  await expect.poll(async () => (await frame(page)).selection).toEqual([id]);
  const hit = await page.evaluate(() => window.appTrace.lastHit);
  const source = scene.nodes.find((node) => node.id === id);
  expect(hit).toMatchObject({
    source: 'pointer',
    kind: source ? 'node' : 'container',
    id,
    fragmentId: 'p:' + (source?.containerId ?? id),
    ...(source && { containerId: source.containerId }),
  });
  return hit!;
}

function sample(page: Page, { x, y }: ScreenPoint, radius = 0) {
  const width = 2 * radius + 1;
  return page.screenshot({
    clip: { x: Math.floor(x) - radius, y: Math.floor(y) - radius, width, height: width },
  });
}

async function roundTrip(page: Page, mode: ViewMode) {
  const first = await frame(page);
  expect(first.stats).toMatchObject({ viewMode: mode, visibleInstances: 2 });
  const start = camera(first);
  const gap = await sample(page, start.corridor);
  expect(await pixelDiff(page, gap, await sample(page, start.reserve))).toBe(0);
  for (const [peak, block] of [
    [0, 1],
    [12, 13],
  ] as const) {
    const peakPixel = await sample(page, start.top(peak));
    const blockPixel = await sample(page, start.top(block));
    expect(await pixelDiff(page, gap, peakPixel)).toBeGreaterThan(0);
    expect(await pixelDiff(page, gap, blockPixel)).toBeGreaterThan(0);
    expect(await pixelDiff(page, peakPixel, blockPixel)).toBeGreaterThan(0);
  }
  const boundary = await sample(page, start.edge, 5);
  const block = start.top(1);
  await page.mouse.move(block.x, block.y);
  await expect.poll(async () => (await frame(page)).hoveredId).toBe('A');
  expect(await pixelDiff(page, boundary, await sample(page, start.edge, 5))).toBeGreaterThan(0);
  const region = await click(page, block, 'A');
  expect(region.z).toBeCloseTo(mode === 'plan' ? 0 : 0.36, 5);
  expect((await click(page, start.corridor, 'R')).z).toBe(0);
  await click(page, start.top(0), 'n0');
  await click(page, start.top(12), 'n12');

  const delta = Math.round(500 * Math.log(start.pitch / 11.25));
  const expanded = await wheel(page, delta);
  expect(expanded.stats).toMatchObject({ visibleInstances: 13, detail: 'full' });
  const near = camera(expanded);
  expect(near.pitch).toBeGreaterThan(10);
  expect(near.pitch).toBeLessThan(13);
  const hidden = await sample(page, near.top(13));
  const detail = await sample(page, near.top(3));
  const empty = await sample(page, near.insideA);
  expect(await pixelDiff(page, hidden, detail)).toBeGreaterThan(0);
  expect(await pixelDiff(page, empty, hidden)).toBeGreaterThan(0);
  expect(await pixelDiff(page, empty, detail)).toBeGreaterThan(0);
  await click(page, near.top(0), 'n0');
  await click(page, near.top(12), 'n12');
  const sibling = await click(page, near.top(13), 'B');
  expect(sibling.z).toBeCloseTo(mode === 'plan' ? 0 : 0.36, 5);
  await click(page, near.top(3), 'n3');

  const collapsed = await wheel(page, -delta);
  expect(collapsed.stats.visibleInstances).toBe(2);
  expect(collapsed.selection).toEqual(['n3']);
  const end = camera(collapsed);
  expect(end.pitch).toBeCloseTo(start.pitch, 4);
  await click(page, end.top(1), 'A');
  await click(page, end.top(0), 'n0');
  await click(page, end.top(12), 'n12');
}

for (const dpr of [1, 2]) {
  test.describe('summaries at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    for (const mode of ['plan', 'isometric'] as const) {
      test(
        'expands only A from ' + mode + ' and repeats after switching projection',
        async ({ page }) => {
          test.setTimeout(120_000);
          await openApp(page, query + mode);
          const first = await frame(page);
          expect(first.stats.dpr).toBe(dpr);
          const initial = camera(first);
          expect(initial.pitch).toBeCloseTo(5, 5);
          expect(initial.root.x).toBeCloseTo(640);
          expect(initial.root.y).toBeCloseTo(360);
          await roundTrip(page, mode);
          const next = mode === 'plan' ? 'isometric' : 'plan';
          await page.getByRole('button', { name: 'Controls', exact: true }).click();
          await page.getByRole('button', { name: next === 'plan' ? 'Plan' : 'Isometric' }).click();
          await page.getByRole('button', { name: 'Close panel' }).click();
          await waitIdle(page);
          await roundTrip(page, next);
          expect(
            await page.evaluate(() => ({
              contexts: window.appTrace.contexts.size,
              scene: window.appTrace.scene?.nested,
              changes: window.appTrace.sceneChanges,
            })),
          ).toEqual({ contexts: 1, scene, changes: 1 });
        },
      );
    }
  });
}

async function collapsedWithFocus(page: Page) {
  await page.setViewportSize({ width: 360, height: 720 });
  await openApp(page, query + 'plan');
  const assets = page.getByRole('button', { name: 'Assets', exact: true });
  const surface = page.getByRole('application');
  const near = camera(await wheel(page, -400));
  await click(page, near.top(2), 'n2');
  await surface.press('End');
  await expect.poll(async () => (await frame(page)).focusedId).toBe('n11');
  const overview = await wheel(page, 300);
  expect(overview.focusedId).toBe('A');
  return { assets, surface, overview };
}

test('gives Escape to the open drawer before clearing graph focus or selection', async ({
  page,
}) => {
  const { assets, surface } = await collapsedWithFocus(page);
  await page.keyboard.press('d');
  await expect(assets).toHaveAttribute('aria-expanded', 'true');
  await expect(surface).toBeFocused();
  await page.keyboard.press('Shift+Escape');
  await expect(assets).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(assets).toHaveAttribute('aria-expanded', 'false');
  await expect(surface).toBeFocused();
  await waitIdle(page);
  expect(await frame(page)).toMatchObject({ focusedId: 'A', selection: ['n2'] });
  expect(await wheel(page, -300)).toMatchObject({ focusedId: 'n11', selection: ['n2'] });

  await page.keyboard.press('Escape');
  await expect.poll(async () => (await frame(page)).focusedId).toBeNull();
  expect((await frame(page)).selection).toEqual(['n2']);
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await frame(page)).selection).toEqual([]);
});

test('preserves the overview on drawer changes and flies to a hidden specimen on Enter', async ({
  page,
}) => {
  const { assets, surface, overview } = await collapsedWithFocus(page);
  const before = camera(overview);
  await assets.click();
  await page.getByRole('button', { name: 'Close panel' }).click();
  await waitIdle(page);
  const after = camera(await frame(page));
  expect(after.pitch).toBe(before.pitch);
  expect(after.root).toEqual(before.root);
  // Simply inspecting the drawer keeps the pending keyboard return intact.
  expect((await wheel(page, -300)).focusedId).toBe('n11');
  expect((await wheel(page, 300)).focusedId).toBe('A');

  await assets.click();
  const target = page.locator('article[data-stage="stage-1"][data-footprint="1x1"] button');
  await expect(target).toBeEnabled();
  expect(
    await page.evaluate(() => !!document.elementFromPoint(180, 360)?.closest('.specimens')),
  ).toBe(true);
  await target.press('Enter');
  await expect(assets).toHaveAttribute('aria-expanded', 'false');
  await expect(surface).toBeFocused();
  await waitIdle(page);
  const arrived = await frame(page);
  expect(arrived).toMatchObject({ focusedId: null, selection: ['n2'] });
  expect(await surface.getAttribute('aria-activedescendant')).toBeNull();
  const destination = camera(arrived).top(1);
  expect(destination.x).toBeCloseTo(180);
  expect(destination.y).toBeCloseTo(360);
  await page.mouse.move(180, 360);
  await expect.poll(async () => (await frame(page)).hoveredId).toBe('n1');
  await page.keyboard.press('Enter');
  await waitIdle(page);
  expect((await frame(page)).selection).toEqual(['n2']);
});

test('enters the overview from Controls, history and benchmark cancellation', async ({ page }) => {
  test.setTimeout(120_000);
  await openApp(page, 'scene=prisms-100&drawer=controls&motion=reduce');
  const chooser = page.getByLabel('Scene preset');
  await chooser.selectOption('spatial-summaries');
  await waitIdle(page);
  const initial = await frame(page);
  expect(camera(initial).pitch).toBeCloseTo(5, 5);
  expect(initial.stats.visibleInstances).toBe(2);
  expect(new URL(page.url()).searchParams.get('scene')).toBe('spatial-summaries');
  await wheel(page, -400);
  await page.evaluate(() => {
    history.pushState(null, '', '?scene=spatial-summaries&mode=plan&motion=reduce&drawer=controls');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await waitIdle(page);
  const plan = await frame(page);
  expect(plan.stats).toMatchObject({ viewMode: 'plan', visibleInstances: 2 });
  expect(camera(plan).pitch).toBeCloseTo(5, 5);
  await wheel(page, -400);
  const warmup = await page.evaluate(() => window.appTrace.frames.length);
  await page.getByRole('button', { name: 'Run benchmark' }).click();
  await page.waitForFunction(
    (from) => window.appTrace.frames.slice(from).some((f) => f.stats.visibleInstances === 101),
    warmup,
  );
  await page.getByRole('button', { name: 'Cancel benchmark' }).click();
  await expect(chooser).toHaveValue('spatial-summaries');
  await waitIdle(page);
  const restored = await frame(page);
  expect(restored.stats).toMatchObject({ viewMode: 'plan', visibleInstances: 2 });
  expect(restored.origin).toEqual(plan.origin);
  expect(restored.unit).toEqual(plan.unit);
});
