import type { Page } from '@playwright/test';
import type { ScreenPoint } from 'strategl';
import type { Question } from '../src/question/state.js';
import { expect, frame, openApp, projection, test, waitIdle } from './app-fixture.js';

const key = 'strategl.workbench.shared-corridors.question';
const query = 'scene=shared-corridors&mode=plan&motion=reduce&drawer=controls';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const show = (page: Page) => page.getByRole('checkbox', { name: 'Show question' });
const lines = (page: Page) => page.getByRole('checkbox', { name: 'Show lines' });
const marker = (page: Page) => page.locator('.question-marker');
const saved = (page: Page) =>
  page.evaluate((key) => JSON.parse(localStorage.getItem(key)!) as Question, key);
const links = (page: Page) =>
  page
    .locator('.question-lines line')
    .evaluateAll((elements) => elements.map((line) => line.getAttribute('data-target')).sort());

async function center(page: Page) {
  const rect = (await marker(page).boundingBox())!;
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

async function drag(page: Page, from: ScreenPoint, to: ScreenPoint) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

async function enable(page: Page) {
  await openApp(page, query);
  await expect(show(page)).not.toBeChecked();
  await show(page).check();
  await expect(marker(page)).toBeVisible();
}

test('keeps one question across reload, presentation changes and both target actions', async ({
  page,
}, info) => {
  await enable(page);
  const initial = await frame(page);
  const { project } = projection(initial);
  const hall = project(4, 26);
  expect(await saved(page)).toMatchObject({ targets: [], placement: { kind: 'auto' } });
  await page.mouse.click(hall.x, hall.y);
  await waitIdle(page);
  expect((await saved(page)).targets).toEqual([]);
  await button(page, '+ hall').click();
  await button(page, '+ hall').click();
  expect((await saved(page)).targets).toEqual(['hall']);
  await button(page, 'Box select').click();
  await drag(page, project(11, 11), project(4, 8));
  expect((await saved(page)).targets).toEqual(['court', 'tower']);
  await lines(page).check();
  await expect.poll(() => links(page)).toEqual(['court', 'tower']);
  await page.screenshot({ path: info.outputPath('links.png') });
  const from = await center(page);
  await drag(page, { x: from.x + 4, y: from.y + 6 }, { x: 324, y: 226 });
  expect(await center(page)).toEqual({ x: 320, y: 220 });
  expect((await frame(page)).origin).toEqual(initial.origin);
  expect((await frame(page)).selection).toEqual(['hall']);
  const before = await saved(page);
  if (before.placement.kind !== 'map') {
    throw new Error('Expected the committed drag position');
  }
  await button(page, 'Icon').click();
  await button(page, 'Check deadlines · Details').click();
  await expect(page.getByRole('dialog')).toContainText('court, tower');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await page
    .getByRole('group', { name: 'Projection' })
    .getByRole('button', { name: 'Isometric' })
    .click();
  await page
    .getByRole('group', { name: 'Orientation' })
    .getByRole('button', { name: 'Isometric' })
    .click();
  await button(page, 'Column').click();
  await button(page, 'External link ↗').click();
  await waitIdle(page);
  await page.screenshot({ path: info.outputPath('column.png') });
  const after = await saved(page);
  expect(after).toEqual({
    ...before,
    orientation: 'isometric',
    size: 'icon',
    action: 'external',
    column: true,
  });
  await page.reload();
  await waitIdle(page);
  await expect(show(page)).toBeChecked();
  await expect(lines(page)).not.toBeChecked();
  await expect(marker(page)).toHaveCount(1);
  await expect(page.locator('.question-column')).toBeVisible();
  await button(page, 'Close panel').click();
  const link = page.getByRole('link', { name: /Open documentation/ });
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  const url = 'https://github.com/docouno/StrateGL/blob/main/docs/workbench.md';
  await page.context().route(url, (route) => route.fulfill({ body: 'Documentation' }));
  const [popup] = await Promise.all([page.waitForEvent('popup'), link.click()]);
  await expect(popup).toHaveURL(url);
  await popup.close();
  await button(page, 'Controls').click();
  await button(page, 'Return').click();
  expect(await saved(page)).toEqual({ ...after, column: false });
  const anchor = projection(await frame(page)).project(before.placement.u, before.placement.v);
  const restored = await center(page);
  expect(Math.hypot(anchor.x - restored.x, anchor.y - restored.y)).toBeLessThan(1);
  await button(page, 'Auto').click();
  await button(page, 'Focus tower').click();
  await expect(page.getByRole('application')).toBeFocused();
  await expect(page.locator('.question-message')).toHaveText('Focused tower.');
  await button(page, 'Focus court').press('Enter');
  await expect(page.locator('.question-message')).toHaveText('Focused court.');
  await waitIdle(page);
  expect((await frame(page)).focusedId).toBe('court');
  expect((await saved(page)).targets).toEqual(['court', 'tower']);
  await show(page).uncheck();
  await expect(marker(page)).toHaveCount(0);
  await show(page).check();
  await expect(lines(page)).not.toBeChecked();
  await button(page, 'Clear').click();
  expect((await saved(page)).targets).toEqual([]);
});
