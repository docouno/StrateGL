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

  test(`history restores the original ${mode} framing without reopening the graph`, async ({
    page,
  }) => {
    await page.goto(
      `https://workbench.test/?scene=progressive-mixed&mode=${mode}&drawer=controls&motion=reduce`,
    );
    await graphReady(page, 'worker');
    const initial = await frame(page);
    const stages = await page.evaluate(() => {
      history.pushState(null, '', location.href);
      return window.appTrace.graph;
    });
    const surface = page.getByRole('application');
    await surface.press('Home');
    await surface.press('Enter');
    await expect.poll(async () => (await frame(page)).selection).toEqual(['root']);
    const otherMode = page.getByRole('button', {
      name: mode === 'plan' ? 'Isometric' : 'Plan',
      exact: true,
    });
    await otherMode.click();
    for (let i = 0; i < 2; i++) {
      await page.mouse.move(100, 360);
      await page.mouse.down();
      await page.mouse.move(860, 360);
      await page.mouse.up();
    }
    await expect.poll(async () => (await frame(page)).stats.visibleInstances).toBe(0);

    await page.goBack();
    await expect.poll(async () => (await frame(page)).stats.viewMode).toBe(mode);
    await waitIdle(page);
    expect(await frame(page)).toMatchObject({
      origin: initial.origin,
      unit: initial.unit,
      selection: ['root'],
      stats: { visibleInstances: 15 },
    });
    expect(await page.evaluate(() => window.appTrace.graph)).toEqual(stages);

    await page.getByRole('button', { name: 'Revoke access' }).click();
    await expect(page.getByText('Access revoked')).toBeVisible();
    await page.goForward();
    await expect(otherMode).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('Access revoked')).toBeVisible();
    expect(await page.evaluate(() => window.appTrace.readTarget!('root'))).toBeNull();
    expect(await page.evaluate(() => window.appTrace.graph.slice(-2).map((s) => s.stage))).toEqual([
      'ready',
      'revoked',
    ]);
  });
}

test('opens the 100k preset through the application Worker module', async ({ page }) => {
  test.setTimeout(120_000);
  const worker = page.waitForEvent('worker');
  await page.goto('https://workbench.test/?scene=progressive-100k&mode=plan&motion=reduce');
  expect((await worker).url()).toMatch(/\/assets\/layout\.worker-[^/]+\.js$/);
  await graphReady(page, 'worker', 90_000);
  const stages = await page.evaluate(() => window.appTrace.graph.map((event) => event.stage));
  expect(stages).toContain('overview');
  expect(stages.at(-1)).toBe('ready');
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
  await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
  await page.goto('https://workbench.test/?scene=progressive-mixed&drawer=controls&motion=reduce');
  await graphReady(page, 'worker');
  // Cancel before the benchmark advances to a larger workload. Resume the
  // page clock once the real worker has produced both deliveries.
  await page.clock.pauseAt(new Date('2030-01-01T01:00:00Z'));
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
    return { held: () => !!resume, release: () => resume?.() };
  });
  const run = page.getByRole('button', { name: 'Run benchmark' });
  await run.press('Enter');
  await expect(page.getByRole('button', { name: 'Cancel benchmark' })).toBeFocused();
  await expect.poll(() => page.evaluate(() => window.appTrace.readTarget!('tower'))).toBeNull();
  await page.keyboard.press('Enter');
  await expect.poll(() => pending.evaluate((delivery) => delivery.held())).toBe(true);
  await page.clock.resume();
  await expect(page.locator('.perf-hud-graph')).toHaveText('Graph overview · Worker');
  await expect(run).toBeDisabled();
  await expect(run).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(run).toBeFocused();
  expect(await pending.evaluate((delivery) => delivery.release())).toBe(true);
  await graphReady(page, 'worker');
  await expect(run).toBeEnabled();
  await expect(run).toBeFocused();
});

async function failUploads(page: Page) {
  await page.evaluate(() => {
    const [gl] = window.appTrace.contexts;
    Object.defineProperty(gl!, 'bufferData', {
      value() {
        throw new Error('Injected upload failure');
      },
    });
  });
}

test('a failed benchmark leaves the report accessible and no stale graph actions', async ({
  page,
}) => {
  await page.goto('https://workbench.test/?scene=progressive-mixed&drawer=controls&motion=reduce');
  await graphReady(page, 'worker');
  await failUploads(page);
  const run = page.getByRole('button', { name: 'Run benchmark' });
  await run.press('Enter');
  await expect(page.getByRole('alert')).toContainText('Reload');
  await expect(page.getByRole('button', { name: 'Performance and state' })).toContainText('FAILED');
  await expect(page.locator('.perf-hud-graph')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Revoke access' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Reopen graph' })).toHaveCount(0);
  await expect(run).toBeDisabled();
  const controls = page.getByRole('button', { name: 'Controls', exact: true });
  await expect(controls).toBeFocused();
  await expect(page.getByText(/^Invalid run/)).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Close panel' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Download report' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(controls).toBeFocused();
  await expect(controls).toHaveAttribute('aria-expanded', 'false');
});

test('stops scene changes and history restores after a terminal render failure', async ({
  page,
}) => {
  await page.goto('https://workbench.test/?scene=progressive-mixed&drawer=controls&motion=reduce');
  await graphReady(page, 'worker');
  await failUploads(page);
  const reopen = page.getByRole('button', { name: 'Reopen graph' });
  await reopen.click();
  await expect(page.getByRole('alert')).toContainText('Reload');
  await expect(page.getByLabel('Scene preset')).toBeDisabled();
  await expect(reopen).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Revoke access' })).toBeDisabled();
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
