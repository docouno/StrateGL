import type { Page } from '@playwright/test';
import { expect, frame, pixelDiff, projection, test, waitIdle } from './app-fixture.js';

async function graphReady(page: Page, execution: 'worker' | 'main', timeout = 15_000) {
  const status = page.locator('.perf-hud-graph');
  await expect(status).toContainText(/^Graph (ready|failed|cancelled)/, { timeout });
  expect(await status.innerText()).toBe(
    execution === 'worker' ? 'Graph ready · Worker' : 'Graph ready · Main thread',
  );
  await waitIdle(page);
  const states = await page.evaluate(() => window.appTrace.graph);
  expect(states.at(-1)).toMatchObject({ stage: 'ready', execution });
}

for (const mode of ['plan', 'isometric'] as const) {
  test(`opens the mixed graph via the packaged Worker, revokes and reopens in ${mode}`, async ({
    page,
  }) => {
    const workers: string[] = [];
    page.on('worker', (worker) => workers.push(worker.url()));
    await page.goto(`https://workbench.test/?scene=progressive-mixed&mode=${mode}&motion=reduce`);
    await graphReady(page, 'worker');
    expect(workers).toHaveLength(1);
    const first = await frame(page);
    expect(first.stats).toMatchObject({ viewMode: mode, detail: 'full', visibleInstances: 15 });
    const surface = page.getByRole('application');
    await surface.focus();
    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await frame(page)).selection).toEqual(['root']);

    const tower = await page.evaluate(() => window.appTrace.readTarget!('tower'));
    expect(tower).toMatchObject({ kind: 'node', containerId: 'inner', fragmentId: 'p:inner' });
    const { minU, minV } = tower!.bounds;
    const target = projection(first).project(minU + 0.5, minV + 0.5, 4 * 0.995);
    await page.mouse.click(target.x, target.y);
    await expect.poll(async () => (await frame(page)).selection).toEqual(['tower']);
    expect(await page.evaluate(() => window.appTrace.lastHit)).toMatchObject({
      source: 'pointer',
      kind: 'node',
      id: 'tower',
      containerId: 'inner',
    });

    const controls = page.getByRole('button', { name: 'Controls', exact: true });
    await controls.click();
    const clip = { x: 120, y: 120, width: 720, height: 480 };
    const before = await page.screenshot({ clip });
    await page.getByRole('button', { name: 'Revoke access' }).click();
    await expect(page.getByText('Access revoked')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Run benchmark' })).toBeDisabled();
    await expect(surface).not.toHaveAttribute('aria-activedescendant');
    await expect(surface.getByRole('treeitem')).toHaveCount(0);
    expect(await page.evaluate(() => window.appTrace.readTarget!('tower'))).toBeNull();
    const cleared = await page.screenshot({ clip });
    expect(await pixelDiff(page, before, cleared)).toBeGreaterThan(1000);
    await page
      .getByRole('button', { name: mode === 'plan' ? 'Isometric' : 'Plan', exact: true })
      .click();
    await expect(page.getByText('Access revoked')).toBeVisible();
    expect(await pixelDiff(page, cleared, await page.screenshot({ clip }))).toBe(0);
    await page.getByRole('button', { name: 'Reopen graph' }).click();
    await graphReady(page, 'worker');
    expect(workers).toHaveLength(2);
    expect(await frame(page)).toMatchObject({ selection: [], focusedId: null });
    await page.getByRole('button', { name: 'Assets', exact: true }).click();
    await expect(
      page.locator('article[data-stage="stage-6"][data-footprint="1x1"] button'),
    ).toBeEnabled();
    await controls.click();
    await page.getByLabel('Scene preset').selectOption('prisms-100');
    await expect(page.getByText(/^Graph ready · /)).toHaveCount(0);
    await waitIdle(page);
    expect((await frame(page)).stats.visibleInstances).toBe(101);
    await page.getByLabel('Scene preset').selectOption('progressive-mixed');
    await graphReady(page, 'worker');
    expect(workers).toHaveLength(3);
    expect(await page.evaluate(() => window.appTrace.contexts.size)).toBe(1);
  });
}

test('opens the 100k preset through the application Worker module', async ({ page }) => {
  test.setTimeout(120_000);
  const worker = page.waitForEvent('worker');
  await page.goto('https://workbench.test/?scene=progressive-100k&mode=plan&motion=reduce');
  expect((await worker).url()).toContain('/assets/');
  await graphReady(page, 'worker', 90_000);
  expect((await frame(page)).stats).toMatchObject({ viewMode: 'plan', requiredInstances: null });
  expect(await page.evaluate(() => window.appTrace.readTarget!('n0'))).toMatchObject({
    kind: 'node',
    containerId: 'R',
  });
  await page.getByRole('button', { name: 'Assets', exact: true }).click();
  await expect(page.locator('article button:enabled')).toHaveCount(2);
  await expect(page.locator('article[data-stage="stage-6"] button:enabled')).toHaveCount(1);
  await waitIdle(page);
});

test('keeps keyboard focus while restoring a graph after benchmark cancellation', async ({
  page,
}) => {
  await page.goto('https://workbench.test/?scene=progressive-mixed&drawer=controls&motion=reduce');
  await graphReady(page, 'worker');
  // Hold only the second delivery so the disabled state is observable even on fast machines.
  const pending = await page.evaluateHandle(() => {
    let resume: (() => boolean) | undefined;
    window.Worker = class extends Worker {
      constructor(...args: ConstructorParameters<typeof Worker>) {
        super(...args);
        this.addEventListener(
          'message',
          (event) => {
            const data = event.data as { delivery?: { phase: string } };
            if (!resume && data.delivery?.phase === 'complete') {
              event.stopImmediatePropagation();
              resume = () => this.dispatchEvent(new MessageEvent('message', { data }));
            }
          },
          { capture: true },
        );
      }
    };
    return () => resume?.();
  });
  const run = page.getByRole('button', { name: 'Run benchmark' });
  await run.press('Enter');
  await expect(page.getByRole('button', { name: 'Cancel benchmark' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('.perf-hud-graph')).toHaveText('Graph overview · Worker');
  await expect(run).toBeDisabled();
  await expect(run).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(run).toBeFocused();
  await expect.poll(() => pending.evaluate((release) => release())).toBe(true);
  await graphReady(page, 'worker');
  await expect(run).toBeEnabled();
  await expect(run).toBeFocused();
});

test('stops scene changes and history restores after a terminal render failure', async ({
  page,
}) => {
  await page.goto('https://workbench.test/?scene=progressive-mixed&drawer=controls&motion=reduce');
  await graphReady(page, 'worker');
  await page.evaluate(() => {
    const [gl] = window.appTrace.contexts;
    Object.defineProperty(gl!, 'bufferData', {
      value() {
        throw new Error('Injected upload failure');
      },
    });
  });
  const reopen = page.getByRole('button', { name: 'Reopen graph' });
  await reopen.click();
  await expect(page.getByRole('alert')).toContainText('Reload');
  await expect(page.getByLabel('Scene preset')).toBeDisabled();
  await expect(reopen).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Run benchmark' })).toBeDisabled();
  await page.evaluate(() => {
    history.pushState(null, '', '?scene=progressive-100k&drawer=controls');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.getByLabel('Scene preset')).toHaveValue('progressive-100k');
  expect(await page.evaluate(() => window.appTrace.readStats!().state)).toBe('failed');
  expect(await page.evaluate(() => window.appTrace.graph.at(-1)?.stage)).toBe('failed');
});

test('reports automatic main-thread execution when Workers are unavailable', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, 'Worker', { value: undefined }));
  await page.goto('https://workbench.test/?scene=progressive-mixed&mode=plan&motion=reduce');
  await graphReady(page, 'main');
  expect((await frame(page)).stats.visibleInstances).toBe(15);
});
