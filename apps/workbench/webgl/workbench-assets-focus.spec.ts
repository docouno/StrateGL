import type { Page } from '@playwright/test';
import type { ScreenPoint } from 'strategl';
import { buildFlatScene } from 'strategl/layout';
import { expect, openApp, test, waitIdle } from './app-fixture.js';

const target = buildFlatScene().placements.find(({ entityId }) => entityId === 'node-2')!;
const stageFive = 'article[data-stage="stage-5"][data-footprint="1x1"]';
const drawer = (page: Page) => new URL(page.url()).searchParams.get('drawer') ?? 'closed';

type Pose = { origin: ScreenPoint; unit: ScreenPoint };

function projectedTarget(pose: Pose, u: number, v: number) {
  const pitch = pose.unit.x - pose.origin.x;
  return { x: pose.origin.x + u * pitch, y: pose.origin.y + v * pitch };
}

async function focusCard(page: Page) {
  const card = page.locator(stageFive);
  const button = card.getByRole('button');
  await button.focus();
  const id = await card.getAttribute('data-specimen');
  await expect
    .poll(() =>
      page.evaluate((id) => window.appTrace.previews.some((view) => view.specimenId === id), id),
    )
    .toBe(true);
  await waitIdle(page);
  return button;
}

for (const [policy, system, animated] of [
  ['reduce', 'no-preference', false],
  ['allow', 'reduce', true],
  ['system', 'reduce', false],
  ['system', 'no-preference', true],
] as const) {
  test(`focuses a stage-five node with ${policy} motion on a ${system} display`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: system });
    await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
    await openApp(page, `scene=prisms-100&mode=plan&drawer=assets&night=0&motion=${policy}`);
    await focusCard(page);
    await page.clock.pauseAt(new Date('2030-01-01T01:00:00Z'));
    const before = await page.evaluate(() => window.appTrace.frames.at(-1)!);
    await page.keyboard.press('Enter');
    await page.clock.runFor(80);
    const early = await page.evaluate(
      (id) => window.appTrace.frames.filter((frame) => frame.stats.frameId > id),
      before.stats.frameId,
    );
    expect(early.length).toBeGreaterThan(0);
    await page.clock.runFor(250);
    const end = await page.evaluate(() => window.appTrace.frames.at(-1)!);
    const center = projectedTarget(end, target.u + 0.5, target.v + 0.5);
    expect(center.x).toBeCloseTo(page.viewportSize()!.width / 2);
    expect(center.y).toBeCloseTo(page.viewportSize()!.height / 2);
    expect(end.origin).not.toEqual(before.origin);
    if (animated) {
      expect(early.at(-1)!.origin).not.toEqual(before.origin);
      expect(early.at(-1)!.origin).not.toEqual(end.origin);
      const scale = (pose: Pose) => pose.unit.x - pose.origin.x;
      expect(scale(early.at(-1)!)).toBeGreaterThan(scale(before));
      expect(scale(early.at(-1)!)).toBeLessThan(scale(end));
    } else {
      expect(early[0]!.origin).toEqual(end.origin);
      expect(early[0]!.unit).toEqual(end.unit);
    }
    expect(drawer(page)).toBe('assets');
  });
}

test('returns keyboard focus and the target to an unobstructed narrow viewport', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 720 });
  await openApp(page, 'scene=prisms-100&mode=plan&night=0&drawer=assets&motion=reduce');
  const button = await focusCard(page);
  expect(
    await page.evaluate(() => Boolean(document.elementFromPoint(180, 360)?.closest('.specimens'))),
  ).toBe(true);
  await button.press('Enter');
  await expect.poll(() => drawer(page)).toBe('closed');
  await expect.poll(() => page.evaluate(() => window.appTrace.previews.length)).toBe(0);
  await waitIdle(page);
  const final = await page.evaluate(() => {
    const canvas = document.querySelector('canvas')!;
    const surface = canvas.parentElement!;
    return {
      frame: window.appTrace.frames.at(-1)!,
      focused: document.activeElement === surface,
      exposed: surface.contains(document.elementFromPoint(innerWidth / 2, innerHeight / 2)),
    };
  });
  expect(final.focused).toBe(true);
  expect(final.exposed).toBe(true);
  const point = projectedTarget(final.frame, target.u + 0.5, target.v + 0.5);
  expect(point.x).toBeCloseTo(180);
  expect(point.y).toBeCloseTo(360);
  const pitch = final.frame.unit.x - final.frame.origin.x;
  const swatch = (dv: number) =>
    page.screenshot({
      clip: { x: 180, y: Math.round(360 + dv * pitch), width: 3, height: 3 },
    });
  expect(await swatch(0)).not.toEqual(await swatch(0.63));
  await page.mouse.move(180, 360);
  await expect
    .poll(() => page.evaluate(() => window.appTrace.frames.at(-1)?.hoveredId))
    .toBe('node-2');
});

test('updates available targets when replacing the scene and focuses the fallback landmark', async ({
  page,
}) => {
  await openApp(page, 'scene=prisms-100&mode=plan&drawer=assets&motion=reduce');
  const first = page.locator('article[data-stage="stage-1"][data-footprint="1x1"] button');
  await expect(first).toBeEnabled();
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await page.getByLabel('Scene preset').selectOption('multi-footprint');
  await page.getByRole('button', { name: 'Assets', exact: true }).click();
  await expect(first).toBeDisabled();
  await expect(first).toContainText('No matching instance');
  await expect(page.locator(stageFive).getByRole('button')).toBeEnabled();
  const landmark = page.locator('article[data-variant="landmark"]');
  await landmark.getByRole('button').click();
  await waitIdle(page);
  const frame = await page.evaluate(() => window.appTrace.frames.at(-1)!);
  const center = projectedTarget(frame, 10, 3.5);
  expect(center.x).toBeCloseTo(page.viewportSize()!.width / 2);
  expect(center.y).toBeCloseTo(page.viewportSize()!.height / 2);
  expect(drawer(page)).toBe('assets');
});
