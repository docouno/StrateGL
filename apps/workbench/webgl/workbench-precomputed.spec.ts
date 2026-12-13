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

for (const mode of ['plan', 'isometric'] as const) {
  test('presents the Node-built overview without detail in ' + mode, async ({ page }) => {
    const reads: string[] = [];
    page.on('request', (request) => {
      if (request.resourceType() === 'fetch') {
        reads.push(new URL(request.url()).pathname);
      }
    });
    await openApp(page, 'scene=precomputed&mode=' + mode + '&motion=reduce');
    const initial = await frame(page);
    expect(initial.stats).toMatchObject({
      viewMode: mode,
      pyramid: { state: 'ready', error: null },
      detail: 'summary',
      visibleInstances: 2,
      detailTransition: null,
    });
    const { project } = projection(initial);
    const peak = project(4.5, 19.5, 3.98);
    const gap = project(7.5, 19.5);
    const hidden = project(6.5, 19.5, 0.36);
    function sample({ x, y }: typeof peak) {
      return page.screenshot({ clip: { x: Math.floor(x), y: Math.floor(y), width: 1, height: 1 } });
    }
    const empty = await sample(gap);
    const tower = await sample(peak);
    const block = await sample(hidden);
    expect(await pixelDiff(page, tower, empty)).toBe(1);
    expect(await pixelDiff(page, block, empty)).toBe(1);
    expect(await pixelDiff(page, tower, block)).toBe(1);

    async function click({ x, y }: typeof peak, id: string) {
      await page.mouse.click(x, y);
      await expect.poll(async () => (await frame(page)).selection).toEqual([id]);
    }
    await click(gap, 'A');
    await click(project(5, 15), 'R');
    await click(hidden, 'A');
    await click(peak, 'n0');
    expect(await page.evaluate(() => window.appTrace.lastHit)).toMatchObject({
      kind: 'node',
      id: 'n0',
      containerId: 'A1',
      fragmentId: 'p:A1',
    });
    const surface = page.getByRole('application');
    for (const [command, expected] of [
      ['Home', 'R'],
      [']', 'B'],
      [']', 'n12'],
      [']', 'A'],
      ['End', 'n0'],
      ['[', 'A'],
    ] as const) {
      await surface.press(command);
      await expect.poll(async () => (await frame(page)).focusedId).toBe(expected);
    }
    await surface.press('Enter');
    await expect.poll(async () => (await frame(page)).selection).toEqual(['A']);
    await surface.press('End');
    await expect(page.getByRole('treeitem')).toHaveAttribute('aria-label', 'Node n0, in A');
    await surface.press('Space');
    await expect.poll(async () => (await frame(page)).selection).toContain('n0');
    await surface.press('Shift+ArrowUp');
    await expect.poll(async () => (await frame(page)).focusedId).toMatch(/^(R|B|n12)$/);

    expect((await zoomTo(page, 0.2)).stats.visibleInstances).toBe(1);
    expect((await zoomTo(page, 4)).stats.visibleInstances).toBe(2);
    await page.getByRole('button', { name: 'Controls', exact: true }).click();
    await page.getByRole('button', { name: mode === 'plan' ? 'Isometric' : 'Plan' }).click();
    await page.getByRole('button', { name: 'Light' }).click();
    await waitIdle(page);
    expect((await frame(page)).stats).toMatchObject({
      viewMode: mode === 'plan' ? 'isometric' : 'plan',
      pyramid: { state: 'ready' },
      visibleInstances: 2,
    });
    expect(reads).toEqual(['/assets/precomputed.bin']);

    await page.getByLabel('Scene preset').selectOption('spatial-summaries');
    await expect.poll(async () => (await frame(page)).stats.pyramid).toBeNull();
    await waitIdle(page);
    expect(await frame(page)).toMatchObject({ focusedId: null, selection: [] });
    await page.getByLabel('Scene preset').selectOption('precomputed');
    await expect.poll(async () => (await frame(page)).stats.pyramid?.state).toBe('ready');
    await waitIdle(page);
    expect(reads).toEqual(['/assets/precomputed.bin', '/assets/precomputed.bin']);
    expect(await page.evaluate(() => window.appTrace.contexts.size)).toBe(1);
  });
}

test('keeps visible specimens when history replaces the overview with a snapshot', async ({
  page,
}) => {
  await openApp(page, 'scene=precomputed&drawer=assets');
  const tile = page.locator('.specimen-view').first();
  await expect(tile).toBeVisible();
  await waitIdle(page);
  const before = await tile.screenshot();
  await page.evaluate(() => {
    history.pushState(null, '', '?scene=prisms-100&drawer=assets');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect.poll(async () => (await frame(page)).stats.pyramid).toBeNull();
  await waitIdle(page);
  expect(await pixelDiff(page, before, await tile.screenshot())).toBe(0);
});

test('distinguishes a corrupt overview from a renderer failure and recovers on replacement', async ({
  page,
}) => {
  await page.route('**/assets/precomputed.bin', (route) =>
    route.fulfill({ contentType: 'application/octet-stream', body: 'invalid' }),
  );
  await page.goto('https://workbench.test/?scene=precomputed&drawer=controls');
  await expect(page.getByRole('button', { name: 'Performance and state' })).toContainText(
    'MAP UNAVAILABLE',
  );
  await expect.poll(() => page.evaluate(() => window.appTrace.readStats?.().state)).toBe('ready');
  await expect(page.locator('canvas')).not.toBeVisible();
  await page.getByLabel('Scene preset').selectOption('prisms-100');
  await waitIdle(page);
  await expect(page.locator('canvas')).toBeVisible();
  expect((await frame(page)).stats.pyramid).toBeNull();
});
