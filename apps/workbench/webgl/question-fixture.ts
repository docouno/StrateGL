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

export async function nodeCenter(page: Page, id: string) {
  return page.evaluate((id) => {
    const engine = window.appTrace.engine!;
    const surface = document.querySelector<HTMLElement>('[role="application"]')!;
    const rect = surface.getBoundingClientRect();
    const view = engine.getPresentedCamera()!;
    const target = engine.interaction.getTarget(id)!;
    const { minU, maxU, minV, maxV, maxHeightZ } = target.bounds;
    const z = view.mode === 'isometric' ? maxHeightZ : 0;
    const local = engine.project((minU + maxU) / 2, (minV + maxV) / 2, z, { x: 0, y: 0 });
    return {
      x: rect.left + (local.x * rect.width) / view.widthCss,
      y: rect.top + (local.y * rect.height) / view.heightCss,
    };
  }, id);
}

export async function allNodesBox(
  page: Page,
  ids: readonly string[] = ['annex', 'block', 'court', 'depot', 'gate', 'hall', 'tower'],
  pad = 24,
) {
  return page.evaluate(
    ({ ids, pad }) => {
      const engine = window.appTrace.engine!;
      const surface = document.querySelector<HTMLElement>('[role="application"]')!;
      const rect = surface.getBoundingClientRect();
      const view = engine.getPresentedCamera()!;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const id of ids) {
        const target = engine.interaction.getTarget(id)!;
        const { minU, maxU, minV, maxV, maxHeightZ } = target.bounds;
        const z = view.mode === 'isometric' ? maxHeightZ : 0;
        const local = engine.project((minU + maxU) / 2, (minV + maxV) / 2, z, { x: 0, y: 0 });
        const x = rect.left + (local.x * rect.width) / view.widthCss;
        const y = rect.top + (local.y * rect.height) / view.heightCss;
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
      return {
        from: { x: Math.max(2, minX - pad), y: Math.max(2, minY - pad) },
        to: {
          x: Math.min(window.innerWidth - 2, maxX + pad),
          y: Math.min(window.innerHeight - 2, maxY + pad),
        },
      };
    },
    { ids, pad },
  );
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
