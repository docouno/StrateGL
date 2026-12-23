import type { Page } from '@playwright/test';
import type { ScreenPoint } from 'strategl';
import type { Question } from '../src/question/state.js';
import { expect, openApp } from './app-fixture.js';

export const key = 'strategl.workbench.shared-corridors.question';
export const query = 'scene=shared-corridors&mode=plan&motion=reduce&drawer=controls';
export const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
export const show = (page: Page) => page.getByRole('checkbox', { name: 'Show question' });
export const lines = (page: Page) => page.getByRole('checkbox', { name: 'Show lines' });
export const marker = (page: Page) => page.locator('.question-marker');
export const saved = (page: Page) =>
  page.evaluate((key) => JSON.parse(localStorage.getItem(key)!) as Question, key);
export const links = (page: Page) =>
  page
    .locator('.question-lines line')
    .evaluateAll((elements) => elements.map((line) => line.getAttribute('data-target')).sort());

export async function center(page: Page) {
  const rect = (await marker(page).boundingBox())!;
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

export async function drag(page: Page, from: ScreenPoint, to: ScreenPoint) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

export async function enable(page: Page) {
  await openApp(page, query);
  await expect(show(page)).not.toBeChecked();
  await show(page).check();
  await expect(marker(page)).toBeVisible();
}

export async function expectContextLoss(page: Page) {
  await page.waitForFunction(() => window.appTrace.losses > 0);
  expect(
    await page.evaluate(() => {
      const trace = window.appTrace;
      const gl = [...trace.contexts][0]!;
      gl.getError();
      const failed = trace.errors.filter((code) => code !== gl.CONTEXT_LOST_WEBGL);
      const losses = trace.losses;
      trace.errors.length = trace.losses = 0;
      return { losses, failed };
    }),
  ).toEqual({ losses: 1, failed: [] });
}
