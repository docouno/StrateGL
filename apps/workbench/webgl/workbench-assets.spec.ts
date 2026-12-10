import type { Locator, Page } from '@playwright/test';
import { compileWorldPack, Prisms } from 'strategl';
import {
  expect,
  imageColors,
  openApp,
  pixelDiff,
  snapshot,
  test,
  waitIdle,
} from './app-fixture.js';

const catalog = compileWorldPack(Prisms).specimens;
const cards = (page: Page) => page.locator('article[data-specimen]');
const nodeCard = (page: Page, stage: number) =>
  cards(page).and(page.locator(`[data-stage="stage-${stage}"][data-footprint="1x1"]`));
const tile = (card: Locator, mode: 'isometric' | 'plan') =>
  card.locator(`[data-preview-mode="${mode}"]`);

async function present(page: Page, card: Locator) {
  await card.evaluate((element) =>
    element.scrollIntoView({ block: 'center', behavior: 'instant' }),
  );
  const id = await card.getAttribute('data-specimen');
  await expect
    .poll(() =>
      page.evaluate(
        (id) =>
          window.appTrace.previews
            .filter((p) => p.specimenId === id)
            .map((p) => p.mode)
            .sort(),
        id,
      ),
    )
    .toEqual(['isometric', 'plan']);
  await waitIdle(page);
}

async function region(page: Page, x: number, y: number, width: number, height: number) {
  return page.screenshot({ clip: { x, y, width, height } });
}

test('opens every catalog specimen on the shared graph surface @snapshot', async ({ page }) => {
  test.setTimeout(90_000);
  await openApp(page);
  const scenePatch = () => region(page, 1010, 330, 100, 120);
  const underlyingGraph = await scenePatch();
  const camera = await page.evaluate(() => window.appTrace.frames.at(-1)!.origin);

  await page.getByRole('button', { name: 'Assets', exact: true }).click();
  await expect(page.getByLabel('Ports', { exact: true })).toBeChecked();
  await expect(page.getByLabel('Preview projection')).toHaveValue('both');
  await expect(cards(page)).toHaveCount(13);
  expect(await cards(page).evaluateAll((list) => list.map((c) => c.dataset.specimen))).toEqual(
    catalog.map(({ id }) => id),
  );
  await present(page, cards(page).first());
  await snapshot(page, 'assets-overview.png');

  for (const [i, specimen] of catalog.entries()) {
    const card = cards(page).nth(i);
    await present(page, card);
    const label = specimen.stage.replace('-', ' ');
    await expect(card.getByText(label, { exact: false }).first()).toBeVisible();
    await expect(card).toHaveAttribute('data-stage', specimen.stage);
    await expect(card).toHaveAttribute('data-footprint', specimen.footprint.join('x'));
    await expect(card.getByRole('button')).toBeEnabled();
    for (const mode of ['isometric', 'plan'] as const) {
      const area = tile(card, mode);
      const bounds = await area.boundingBox();
      const view = await page.evaluate(
        ({ id, mode }) =>
          window.appTrace.previews.find((p) => p.specimenId === id && p.mode === mode),
        { id: specimen.id, mode },
      );
      expect(view!.rectCss).toEqual(bounds);
      expect(view!.debug?.ports).toBe(true);
      expect(await imageColors(page, await area.screenshot())).toBeGreaterThan(2);
    }
  }
  await snapshot(page, 'assets-landmark.png');
  await expect(page.locator('canvas:visible')).toHaveCount(1);
  expect(await page.evaluate(() => window.appTrace.contexts.size)).toBe(1);

  await page.keyboard.press('Escape');
  await expect.poll(() => page.evaluate(() => window.appTrace.previews.length)).toBe(0);
  await waitIdle(page);
  expect(await page.evaluate(() => window.appTrace.frames.at(-1)!.origin)).toEqual(camera);
  expect(await scenePatch()).toEqual(underlyingGraph);
});

test('draws stage geometry, lighting, palette and debug controls into the specimen', async ({
  page,
}) => {
  await openApp(page, 'scene=prisms-100&drawer=assets&debug=none');
  const first = nodeCard(page, 1);
  const fifth = nodeCard(page, 5);
  await present(page, first);
  const isoFirst = await tile(first, 'isometric').screenshot();
  await present(page, fifth);
  const iso = tile(fifth, 'isometric');
  const plan = tile(fifth, 'plan');
  const isoFifth = await iso.screenshot();
  expect(await pixelDiff(page, isoFirst, isoFifth)).toBeGreaterThan(32);

  // A plan specimen fills a square footprint, leaving the surrounding tile clear.
  const rect = (await plan.boundingBox())!;
  const pitch = Math.min(rect.width, rect.height) - 20;
  const swatch = (dx: number, dy: number) =>
    region(
      page,
      Math.floor(rect.x + rect.width / 2 + dx),
      Math.floor(rect.y + rect.height / 2 + dy),
      2,
      2,
    );
  const background = await swatch(-rect.width / 2 + 3, -rect.height / 2 + 3);
  for (const signX of [-1, 1]) {
    for (const signY of [-1, 1]) {
      expect(await swatch(signX * pitch * 0.4, signY * pitch * 0.4)).not.toEqual(background);
    }
  }
  const baseline = await plan.screenshot();
  const camera = await page.evaluate(() => window.appTrace.frames.at(-1)!.origin);
  for (const flag of ['Footprint', 'Ports', 'Origin']) {
    const checkbox = page.getByLabel(flag, { exact: true });
    await expect(checkbox).not.toBeChecked();
    await checkbox.check();
    await waitIdle(page);
    expect(await pixelDiff(page, baseline, await plan.screenshot()), flag).toBeGreaterThan(0);
    await checkbox.uncheck();
    await waitIdle(page);
    expect(await plan.screenshot(), flag).toEqual(baseline);
  }
  const theme = page.getByLabel('Preview theme');
  await theme.selectOption('light');
  await waitIdle(page);
  const light = await plan.screenshot();
  expect(await pixelDiff(page, baseline, light)).toBeGreaterThan(pitch ** 2 / 2);
  await page.getByLabel('Preview lighting').selectOption('emissive');
  await waitIdle(page);
  expect(await pixelDiff(page, light, await plan.screenshot())).toBeGreaterThan(1);

  for (const [option, mode] of [
    ['iso', 'isometric'],
    ['plan', 'plan'],
  ] as const) {
    await page.getByLabel('Preview projection').selectOption(option);
    await expect(fifth.locator('[data-preview-mode]')).toHaveCount(1);
    await expect
      .poll(() => page.evaluate(() => [...new Set(window.appTrace.previews.map((v) => v.mode))]))
      .toEqual([mode]);
  }
  expect(await page.evaluate(() => window.appTrace.frames.at(-1)!.origin)).toEqual(camera);
});

test('clips a half-visible tile without reframing its visible pixels', async ({ page }) => {
  await openApp(page, 'scene=prisms-100&drawer=assets&previewTheme=light');
  const card = nodeCard(page, 5);
  await present(page, card);
  await page.setViewportSize({ width: 940, height: 640 });
  await present(page, card);
  const pane = tile(card, 'isometric');
  const full = (await pane.boundingBox())!;
  const list = page.locator('.specimen-list');
  const listTop = (await list.boundingBox())!.y;
  const strip = (r: typeof full) =>
    region(
      page,
      Math.ceil(r.x + 2),
      Math.ceil(r.y + r.height * 0.63),
      Math.floor(r.width - 4),
      Math.floor(r.height * 0.31),
    );
  const before = await strip(full);
  expect(await imageColors(page, before)).toBeGreaterThan(1);

  await list.evaluate(
    (e, distance) => {
      e.scrollTop += distance;
    },
    Math.round(full.y + full.height / 2 - listTop),
  );
  const rect = (await pane.boundingBox())!;
  expect(rect.y).toBeLessThan(listTop);
  const id = await card.getAttribute('data-specimen');
  await expect
    .poll(() =>
      page.evaluate((id) => {
        const view = window.appTrace.previews.find(
          (p) => p.specimenId === id && p.mode === 'isometric',
        );
        return view?.clipCss?.y;
      }, id),
    )
    .toBeCloseTo(listTop, 0);
  await waitIdle(page);
  expect(await strip(rect)).toEqual(before);
});
