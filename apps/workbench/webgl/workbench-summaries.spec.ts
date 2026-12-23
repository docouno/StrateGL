import type { Page } from '@playwright/test';
import type { ScreenPoint, ViewMode } from 'strategl';
import { layoutGraph } from 'strategl/layout';
import {
  expect,
  frame,
  openApp,
  pixelDiff,
  projection,
  test,
  waitIdle,
  zoomTo,
} from './app-fixture.js';
import { summaryGraph } from './summary-graph.js';

const { scene } = layoutGraph(summaryGraph());
const query = 'scene=spatial-summaries&motion=reduce&mode=';

function camera(sample: Awaited<ReturnType<typeof frame>>) {
  const { pitch, project } = projection(sample);
  function top(i: number) {
    const { u, v, heightEnvelope } = scene.placements[i]!;
    const height = scene.nodes[i]!.attributes!.metric ? 0.995 : 0.36;
    return project(u + 0.5, v + 0.5, height * heightEnvelope);
  }
  return {
    pitch,
    root: project(11, 14),
    corridor: project(11, 15),
    reserve: project(6.5, 23.5),
    edge: project(8, 25),
    top,
  };
}

async function click(page: Page, point: ScreenPoint, id: string) {
  await page.mouse.click(point.x, point.y);
  await expect.poll(async () => (await frame(page)).selection).toEqual([id]);
  const hit = await page.evaluate(() => window.appTrace.lastHit);
  const source = scene.nodes.find((node) => node.id === id);
  const owner = source?.containerId ?? id;
  expect(hit).toMatchObject({
    source: 'pointer',
    kind: source ? 'node' : 'container',
    id,
    // Workbench scopes B, the last primary, to this installation.
    fragmentId: owner === 'B' ? 'map/1/p:B' : 'p:' + owner,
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
  const root = await zoomTo(page, 0.25);
  expect(root.stats).toMatchObject({ viewMode: mode, detail: 'summary', visibleInstances: 1 });
  const children = await zoomTo(page, 0.5);
  expect(children.stats).toMatchObject({ detail: 'summary', visibleInstances: 2 });
  const grandchildren = await zoomTo(page, 2.4);
  expect(grandchildren.stats).toMatchObject({ detail: 'summary', visibleInstances: 3 });

  const start = camera(grandchildren);
  const boundary = await sample(page, start.edge, 5);
  const peakPixel = await sample(page, start.top(0));
  const blockPixel = await sample(page, start.top(1));
  expect(await pixelDiff(page, peakPixel, blockPixel)).toBeGreaterThan(0);
  const block = start.top(1);
  await page.mouse.move(block.x, block.y);
  await expect.poll(async () => (await frame(page)).hoveredId).toBe('A1');
  expect(await pixelDiff(page, boundary, await sample(page, start.edge, 5))).toBeGreaterThan(0);
  const region = await click(page, block, 'A1');
  expect(region.z).toBeCloseTo(mode === 'plan' ? 0 : 0.36, 5);
  expect((await click(page, start.corridor, 'R')).z).toBe(0);
  await click(page, start.top(0), 'n0');
  await click(page, start.top(12), 'n12');

  expect((await zoomTo(page, 2.8)).stats.visibleInstances).toBe(3);
  const coarse = await zoomTo(page, 5);
  expect(coarse.stats).toMatchObject({ visibleInstances: 36, detail: 'coarse' });
  await click(page, camera(coarse).top(1), 'n1');
  const expanded = await zoomTo(page, 11.25);
  expect(expanded.stats).toMatchObject({ visibleInstances: 36, detail: 'full' });
  const near = camera(expanded);
  const gap = await sample(page, near.reserve);
  for (const [peak, normal] of [
    [0, 1],
    [12, 13],
  ] as const) {
    const promoted = await sample(page, near.top(peak));
    const normalPixel = await sample(page, near.top(normal));
    expect(await pixelDiff(page, gap, promoted)).toBeGreaterThan(0);
    expect(await pixelDiff(page, gap, normalPixel)).toBeGreaterThan(0);
  }
  await click(page, near.top(0), 'n0');
  await click(page, near.top(12), 'n12');
  await click(page, near.top(13), 'n13');
  await click(page, near.top(3), 'n3');

  expect((await zoomTo(page, 9)).stats.detail).toBe('full');
  expect((await zoomTo(page, 2.8)).stats.detail).toBe('coarse');
  const collapsed = await zoomTo(page, 2.4);
  expect(collapsed.stats.visibleInstances).toBe(3);
  expect(collapsed.selection).toEqual(['n3']);
  const end = camera(collapsed);
  await click(page, end.top(1), 'A1');
  await click(page, end.top(0), 'n0');
  await click(page, end.top(12), 'n12');
}

for (const dpr of [1, 2]) {
  test.describe('summaries at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    for (const mode of ['plan', 'isometric'] as const) {
      test(
        'expands two nested levels from ' + mode + ' and repeats after switching projection',
        async ({ page }) => {
          test.setTimeout(120_000);
          await openApp(page, query + mode);
          const first = await frame(page);
          expect(first.stats.dpr).toBe(dpr);
          const initial = camera(first);
          expect(initial.pitch).toBeGreaterThan(10);
          expect(first.stats).toMatchObject({ detail: 'full', visibleInstances: 36 });
          expect(initial.root.x).toBeCloseTo(640);
          const lift = mode === 'plan' ? 0 : 2 * Math.sqrt(1.5 / 1.25) * initial.pitch;
          expect(initial.root.y).toBeCloseTo(360 + lift);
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
  const near = camera(await zoomTo(page, 5));
  await click(page, near.top(2), 'n2');
  await surface.press('End');
  await expect.poll(async () => (await frame(page)).focusedId).toBe('n11');
  const overview = await zoomTo(page, 2);
  expect(overview.focusedId).toBe('A2');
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
  expect(await frame(page)).toMatchObject({ focusedId: 'A2', selection: ['n2'] });
  expect(await zoomTo(page, 5)).toMatchObject({ focusedId: 'n11', selection: ['n2'] });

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
  expect((await zoomTo(page, 5)).focusedId).toBe('n11');
  expect((await zoomTo(page, 2)).focusedId).toBe('A2');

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
  expect(camera(initial).pitch).toBeGreaterThan(10);
  expect(initial.stats.visibleInstances).toBe(36);
  expect(new URL(page.url()).searchParams.get('scene')).toBe('spatial-summaries');
  await zoomTo(page, 2);
  await page.evaluate(() => {
    history.pushState(null, '', '?scene=spatial-summaries&mode=plan&motion=reduce&drawer=controls');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await waitIdle(page);
  const plan = await frame(page);
  expect(plan.stats).toMatchObject({ viewMode: 'plan', visibleInstances: 36 });
  expect(camera(plan).pitch).toBeCloseTo(24, 5);
  await zoomTo(page, 2);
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
  expect(restored.stats).toMatchObject({ viewMode: 'plan', visibleInstances: 36 });
  expect(restored.origin).toEqual(plan.origin);
  expect(restored.unit).toEqual(plan.unit);
});
