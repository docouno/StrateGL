import type { Page } from '@playwright/test';
import { createViewportCamera, type PresentedCamera, type ScreenPoint } from 'strategl';
import type { Question } from '../src/question/state.js';
import { expect, openApp, waitIdle } from './app-fixture.js';

export const key = 'strategl.workbench.overlay-regions.question';
export const query =
  'scene=overlay-regions&edition=v1&access=all&cache=default&mode=plan&motion=reduce&drawer=controls';
export const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
export const show = (page: Page) => page.getByRole('checkbox', { name: 'Show question' });
export const lines = (page: Page) => page.getByRole('checkbox', { name: 'Show lines' });
export const marker = (page: Page) => page.locator('.question-marker');
export const badge = (page: Page, containerId: string) =>
  page.locator(`.question-region-badge[data-container-id="${containerId}"]`);
export const targetSetSelect = (page: Page) => page.getByLabel('Target set');
export const matchSelect = (page: Page) => page.getByLabel('Match to focus');
export const saved = (page: Page) =>
  page.evaluate((storageKey) => {
    const raw = localStorage.getItem(storageKey);
    return raw ? (JSON.parse(raw) as Question) : null;
  }, key);
export const links = (page: Page) =>
  page
    .locator('.question-lines line')
    .evaluateAll((elements) => elements.map((line) => line.getAttribute('data-target')).sort());

export async function waitHostReady(page: Page) {
  await expect(page.locator('.question-tools')).not.toContainText('Loading targets…');
}

export async function setTargetSet(
  page: Page,
  value: 'group:tag-urgent' | 'group:container-orders' | 'group:tag-review' | 'fixed',
) {
  await targetSetSelect(page).selectOption(value);
  await waitHostReady(page);
  await waitIdle(page);
}

export async function openRegion(
  page: Page,
  containerId: 'orders' | 'finance' | 'warehouse' | 'archive',
) {
  const regionBtn = page.locator(`.question-tools button[data-container-id="${containerId}"]`);
  await regionBtn.click();
  await expect
    .poll(() =>
      page.evaluate((cid) => {
        const engine = window.appTrace.engine!;
        const view = engine.getPresentedCamera();
        const stats = engine.getStats();
        const target = view ? engine.getPresentedTarget(view.frameId, cid) : null;
        return (
          target?.kind === 'container' &&
          target.state === 'open' &&
          stats.idle &&
          stats.detailTransition === null
        );
      }, containerId),
    )
    .toBe(true);
  await waitIdle(page);
}

async function presentedGeometry(page: Page): Promise<{
  view: PresentedCamera;
  rect: { left: number; top: number; width: number; height: number };
  innerWidth: number;
  innerHeight: number;
}> {
  return page.evaluate(() => {
    const engine = window.appTrace.engine!;
    const surface = document.querySelector<HTMLElement>('[role="application"]')!;
    const rect = surface.getBoundingClientRect();
    return {
      view: engine.getPresentedCamera()!,
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    };
  });
}

export async function center(page: Page) {
  const rect = (await marker(page).boundingBox())!;
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

export async function nodeCenter(page: Page, id: string): Promise<ScreenPoint> {
  const result = await page.evaluate((targetId) => {
    const engine = window.appTrace.engine!;
    const view = engine.getPresentedCamera();
    if (!view) {
      return null;
    }
    const target = engine.getPresentedTarget(view.frameId, targetId);
    if (!target) {
      return null;
    }
    const surface = document.querySelector<HTMLElement>('[role="application"]')!;
    const rect = surface.getBoundingClientRect();
    return {
      view,
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      anchor: target.anchor,
    };
  }, id);
  if (!result) {
    throw new Error('Target is not currently presented: ' + id);
  }
  const cam = createViewportCamera(result.view);
  const local = cam.project(result.anchor.u, result.anchor.v, result.anchor.z, { x: 0, y: 0 });
  return {
    x: result.rect.left + (local.x * result.rect.width) / result.view.widthCss,
    y: result.rect.top + (local.y * result.rect.height) / result.view.heightCss,
  };
}

export async function nodesBox(page: Page, ids: readonly string[], pad = 16) {
  const { innerWidth, innerHeight } = await presentedGeometry(page);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const id of ids) {
    const { x, y } = await nodeCenter(page, id);
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return {
    from: { x: Math.max(2, minX - pad), y: Math.max(2, minY - pad) },
    to: {
      x: Math.min(innerWidth - 2, maxX + pad),
      y: Math.min(innerHeight - 2, maxY + pad),
    },
  };
}

export async function drag(page: Page, from: ScreenPoint, to: ScreenPoint) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

export async function enable(page: Page, customQuery = query) {
  await openApp(page, customQuery);
  await expect(show(page)).not.toBeChecked();
  await show(page).check();
  await expect(marker(page)).toBeVisible();
  await waitHostReady(page);
  await waitIdle(page);
}

/** Open the overlay-regions map, enable the question, switch to Fixed selection, and open Orders so exact key nodes are visible. */
export async function enableOrdersFixed(page: Page, customQuery = query) {
  await enable(page, customQuery);
  await openRegion(page, 'orders');
  const controls = button(page, 'Controls');
  if ((await controls.getAttribute('aria-expanded')) !== 'true') {
    await controls.click();
  }
  await setTargetSet(page, 'fixed');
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
