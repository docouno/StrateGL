import { readFile } from 'node:fs/promises';
import { openPyramidPart, type PyramidRef } from 'strategl/layout';
import { descriptor, limits } from './pyramid-fixture.js';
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

const base = '/assets/precomputed';

// Exercise the decoder after a complete transfer. A length mismatch cancels the fetch.
async function corruptPart(path: string) {
  const body = await readFile('dist' + path);
  return { contentType: 'application/octet-stream', body: body.fill(0) };
}

async function mapFixture() {
  const html = await readFile('dist/index.html', 'utf8');
  const json = html.match(/<script [^>]*id="precomputed-root"[^>]*>([^<]+)<\/script>/)![1]!;
  const settings = JSON.parse(json) as { root: PyramidRef };
  const { root } = settings;
  const path = base + '/' + root.partId + '.bin';
  const data = await readFile('dist' + path);
  const part = openPyramidPart(Uint8Array.from(data).buffer, { kind: 'root', ref: root }, limits);
  const entry = part.children.find((child) => child.summary.id === 'A')!;
  const child = base + '/' + entry.ref.partId + '.bin';
  const branch = openPyramidPart(
    Uint8Array.from(await readFile('dist' + child)).buffer,
    { kind: 'child', entry },
    limits,
  );
  const leaf = branch.children.find((child) => child.summary.id === 'A1')!.ref;
  const overhead = descriptor(root.version);
  const cache = {
    maxBytes: root.byteLength + overhead.maxBytes,
    maxRecords: root.recordCount + overhead.maxRecords,
  };
  return {
    path,
    child,
    leaf: base + '/' + leaf.partId + '.bin',
    limited: html.replace(json, JSON.stringify({ ...settings, cache })),
  };
}

for (const mode of ['plan', 'isometric'] as const) {
  test('keeps the overview usable when only the root fits in ' + mode, async ({ page }) => {
    const { path, limited } = await mapFixture();
    await page.route('https://workbench.test/?*', (route) =>
      route.fulfill({ contentType: 'text/html', body: limited }),
    );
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
    expect(reads).toEqual([path]);

    await page.getByLabel('Scene preset').selectOption('spatial-summaries');
    await expect.poll(async () => (await frame(page)).stats.pyramid).toBeNull();
    await waitIdle(page);
    expect(await frame(page)).toMatchObject({ focusedId: null, selection: [] });
    await page.getByLabel('Scene preset').selectOption('precomputed');
    await expect.poll(async () => (await frame(page)).stats.pyramid?.state).toBe('ready');
    await waitIdle(page);
    expect(reads).toEqual([path, path]);
    expect(await page.evaluate(() => window.appTrace.contexts.size)).toBe(1);
  });
  test(
    'recovers visible details and navigates to a cold ID by keyboard in ' + mode,
    async ({ page }) => {
      const { path, child, leaf } = await mapFixture();
      const reads: string[] = [];
      page.on('request', (request) => {
        if (request.resourceType() === 'fetch') {
          reads.push(new URL(request.url()).pathname);
        }
      });
      async function interrupt() {
        const response = await corruptPart(child);
        await page.route('**' + child, (route) => route.fulfill(response), { times: 1 });
      }
      await interrupt();
      await openApp(page, 'scene=precomputed&mode=' + mode + '&motion=reduce&drawer=controls');
      const retry = page.getByRole('button', { name: 'Retry details' });
      await expect(retry).toBeVisible();
      await expect(page.getByText('Some details failed to load. Retry in Controls.')).toBeVisible();
      const known = (id: string) => page.evaluate((id) => !!window.appTrace.readTarget?.(id), id);
      // The frame loop may sleep while a sibling is still in flight. Start
      // each independent visit with the complete visible working set.
      async function settle() {
        await page.waitForFunction(() => {
          const stats = window.appTrace.readStats?.();
          return stats?.idle && stats.pyramid?.state === 'ready' && !stats.pyramid.detail.pending;
        });
        await waitIdle(page);
      }
      // The sibling remains navigable under the same root.
      await expect.poll(() => known('n13')).toBe(true);
      expect(await known('n1')).toBe(false);
      await retry.click();
      await expect.poll(() => known('n1')).toBe(true);
      await expect(retry).toBeHidden();
      await settle();
      expect(reads.filter((entry) => entry === path)).toHaveLength(1);
      expect(reads.filter((entry) => entry === child)).toHaveLength(2);

      await interrupt();
      await page.getByRole('button', { name: 'Reopen map' }).click();
      await expect(retry).toBeVisible();
      await expect.poll(() => known('n13')).toBe(true);
      await settle();
      expect(await known('n1')).toBe(false);
      // The command can move the camera away from A2 and cancel its fetch.
      // Hold A1 until the independent sibling has actually been presented.
      await page.route(
        '**' + leaf,
        async (route) => {
          await page.waitForFunction(() => !!window.appTrace.readTarget?.('n10'));
          await route.fallback();
        },
        { times: 1 },
      );
      const input = page.getByLabel('Map ID');
      const surface = page.getByRole('application');
      for (let visit = 0; visit < 2; visit++) {
        const before = reads.length;
        await input.fill('n1');
        await input.press('Enter');
        await expect(surface).toBeFocused();
        await settle();
        expect(await frame(page)).toMatchObject({ focusedId: 'n1', selection: [] });
        await expect(page.getByRole('treeitem')).toHaveAttribute('aria-label', 'Node n1, in A1');
        if (visit === 0) {
          expect(reads.slice(before)).toContain(child);
        } else {
          expect(reads).toHaveLength(before);
        }
      }
      expect(reads.filter((entry) => entry.includes('/location/'))).toEqual([
        base + '/location/n1.json',
      ]);
      await surface.press('Enter');
      await expect.poll(async () => (await frame(page)).selection).toEqual(['n1']);
    },
  );
}

test('keeps visible specimens when history replaces the overview with a snapshot', async ({
  page,
}) => {
  await openApp(page, 'scene=precomputed&drawer=assets');
  await expect.poll(() => page.evaluate(() => !!window.appTrace.readTarget?.('n1'))).toBe(true);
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
  const { path } = await mapFixture();
  const response = await corruptPart(path);
  await page.route('**' + path, (route) => route.fulfill(response));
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
