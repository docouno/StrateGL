import { expect, frame, openApp, projection, test, waitIdle } from './app-fixture.js';
import {
  key,
  query,
  button,
  show,
  lines,
  marker,
  saved,
  links,
  center,
  drag,
  enable,
  expectContextLoss,
} from './question-fixture.js';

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

test('can continue in memory after denied storage and reject malformed reloads', async ({
  page,
}) => {
  await page.addInitScript((key) => localStorage.setItem(key, '{"enabled":true}'), key);
  await openApp(page, query);
  await expect(page.getByRole('alert')).toContainText('Invalid saved question');
  await expect(show(page)).not.toBeChecked();
  expect(await saved(page)).toEqual({ enabled: true });
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new Error('Full');
    };
  });
  await show(page).check();
  await expect(page.getByRole('alert')).toContainText('lost on reload');
  await button(page, 'Close panel').click();
  await drag(page, await center(page), { x: 312, y: 380 });
  await expect(page.locator('.question-message')).toContainText('Placed on the map');
  await expect(page.getByRole('alert')).toContainText('lost on reload');
  await button(page, 'Controls').click();
  await button(page, 'Column').click();
  await page.getByLabel('Scene preset').selectOption('prisms-100');
  await waitIdle(page);
  await expect(marker(page)).toHaveCount(0);
  await page.getByLabel('Scene preset').selectOption('shared-corridors');
  await waitIdle(page);
  await expect(page.locator('.question-column')).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('lost on reload');
  expect(await saved(page)).toEqual({ enabled: true });
});

test('withdraws the field across import cancellation and restores it after a benchmark visit', async ({
  page,
}) => {
  await enable(page);
  await button(page, 'Box select').click();
  await drag(page, { x: 490, y: 80 }, { x: 790, y: 655 });
  await lines(page).check();
  const before = await saved(page);
  const run = button(page, 'Run benchmark');
  const id = (await frame(page)).stats.frameId;
  expect(
    await run.evaluate((button: HTMLButtonElement) => {
      button.click();
      const hidden = !document.querySelector('.question-layer');
      document.querySelector<HTMLButtonElement>('.run-state button')!.click();
      return hidden;
    }),
  ).toBe(true);
  await expect(marker(page)).toBeVisible();
  expect((await frame(page)).stats.frameId).toBe(id);
  await expect(lines(page)).not.toBeChecked();
  await run.evaluate((button: HTMLButtonElement) => {
    button.click();
    document.hasFocus = () => false;
  });
  await expect(page.getByText(/Benchmark tab is not active/)).toBeVisible();
  await page.evaluate(() => Reflect.deleteProperty(document, 'hasFocus'));
  await waitIdle(page);
  await expect(marker(page)).toBeVisible();
  await run.click();
  await page.waitForFunction(() => window.appTrace.frames.at(-1)!.stats.visibleInstances === 101);
  await expect(marker(page)).toHaveCount(0);
  await button(page, 'Cancel benchmark').click();
  await waitIdle(page);
  await expect(marker(page)).toBeVisible();
  await expect(lines(page)).not.toBeChecked();
  expect(await saved(page)).toEqual(before);
  await lines(page).check();
  expect(await links(page)).toEqual(before.targets);
});

test('cancels a box on same-scene history and withdraws input without another frame', async ({
  page,
}) => {
  await enable(page);
  const hall = projection(await frame(page)).project(4, 26);
  await page.mouse.click(hall.x, hall.y);
  await button(page, '+ hall').click();
  await lines(page).check();
  await expect.poll(() => links(page)).toEqual(['hall']);
  await page.evaluate(() => history.pushState(null, '', '#other'));
  await button(page, 'Box select').click();
  await page.mouse.move(485, 80);
  await page.mouse.down();
  await page.mouse.move(795, 630);
  await expect(page.locator('.question-box')).toBeVisible();
  await page.goBack();
  await page.mouse.up();
  await expect(page.locator('.question-field')).toBeHidden();
  expect((await saved(page)).targets).toEqual(['hall']);

  await button(page, 'Box select').click();
  await expect(page.locator('.question-field')).toBeVisible();
  await page.evaluate(() => window.appTrace.engine!.setScene(null));
  await expect(page.locator('.question-layer')).toBeHidden();
  await expect(button(page, 'Focus hall')).toBeDisabled();
  expect(await links(page)).toEqual([]);
  await show(page).uncheck();
  await show(page).check();
  await expect(button(page, 'Box select')).toBeDisabled();
  await expect(marker(page)).toBeHidden();
});

test('removes the question switch on terminal disposal', async ({ page }) => {
  await openApp(page, query);
  await expect(show(page)).not.toBeChecked();
  await page.evaluate(() => window.appTrace.engine!.dispose());
  await expectContextLoss(page);
  await expect(show(page)).toHaveCount(0);
  await expect(page.getByRole('main')).toBeVisible();
});
