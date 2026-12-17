import { readFile, readdir, writeFile } from 'node:fs/promises';
import type { Page, TestInfo } from '@playwright/test';
import type { ScreenPoint } from 'strategl';
import {
  expect,
  frame,
  openApp,
  pixelDiff,
  projection,
  test,
  waitForMapDetails,
  waitIdle,
} from './app-fixture.js';
import { base, childPart, mapFixture, partPath } from './compiled-map.js';

test('ships map names only inside the parts that own them', async () => {
  const { html, part, branch, target } = await mapFixture();
  const leaf = await childPart(target);
  const items = [part, branch, leaf, ...(await Promise.all(branch.children.map(childPart)))];
  const names = items.flatMap((p) => p.labels);
  expect(Object.fromEntries(names.map(({ id, text }) => [id, text]))).toEqual({
    R: 'Haven',
    A: 'South',
    A1: 'Jetty',
    A2: 'Dock',
    B: 'Север',
    n0: 'Mast',
    n12: 'Spire',
    n13: 'Маяк',
    n14: 'باب A14',
  });
  expect(names).toHaveLength(9);
  expect(part.labels.map((l) => l.id).sort()).toEqual(['A', 'B', 'R']);
  expect(leaf.labels.map((l) => l.id).sort()).toEqual(['n12', 'n13', 'n14']);
  const priority = (id: string) => names.find((l) => l.id === id)!.priority;
  expect(priority('n14')).toBeGreaterThan(priority('n13'));
  expect(priority('n12')).toBeGreaterThan(priority('B'));
  const scripts = (await readdir('dist/assets')).filter((p) => p.endsWith('.js'));
  const index = (await readdir('dist' + base, { recursive: true })).filter((p) =>
    p.endsWith('.json'),
  );
  expect(scripts.length).toBeGreaterThan(0);
  expect(index.some((p) => p.startsWith('location/'))).toBe(true);
  expect(index.some((p) => p.startsWith('edges/'))).toBe(true);
  const assets = [html];
  for (const path of scripts) {
    assets.push(await readFile('dist/assets/' + path, 'utf8'));
  }
  for (const path of index) {
    const json = await readFile('dist' + base + '/' + path, 'utf8');
    expect(JSON.parse(json)).toHaveProperty('version', part.ref.version);
    assets.push(json);
  }
  for (const { text } of names) {
    expect(assets.some((source) => source.includes(text))).toBe(false);
  }
});

async function navigate(page: Page, changes: Record<string, string>) {
  await page.evaluate((changes) => {
    const url = new URL(location.href);
    for (const [key, value] of Object.entries(changes)) {
      url.searchParams.set(key, value);
    }
    history.pushState(null, '', url);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, changes);
}

function reads(page: Page) {
  const files: string[] = [];
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith(base + '/')) {
      files.push(path);
    }
  });
  return files;
}

async function hold(page: Page, path: string) {
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await page.route(
    '**' + path,
    async (route) => {
      await gate;
      await route.fallback();
    },
    { times: 1 },
  );
  return resume;
}

async function pose(page: Page, centerU: number, centerV: number, zoom: number) {
  await page.evaluate((p) => window.appTrace.flyTo!(p, 0), { centerU, centerV, zoom });
  await waitIdle(page);
}

async function stopped(page: Page) {
  await waitIdle(page);
  const result = await page.evaluate(async () => {
    const { appTrace: t } = window;
    const record = () => [t.readStats!().frameId, t.requests, t.writes];
    const before = record();
    await new Promise((resolve) => setTimeout(resolve, 150));
    return { before, after: record() };
  });
  expect(result.after).toEqual(result.before);
}

const selected = 'e14 · n1.door1 → n14.door14';

async function trace(page: Page, status: 'portal' | 'shown') {
  const input = page.getByLabel('Edge ID');
  await input.fill('e14');
  await input.press('Enter');
  await page.getByRole('button', { name: selected }).click();
  await expect(page.getByText('Last frame · e14 · ' + status)).toBeVisible();
  await navigate(page, { drawer: 'closed' });
  await waitIdle(page);
}

async function sample(page: Page, { x, y }: ScreenPoint, half = 0) {
  return page.screenshot({
    clip: {
      x: Math.floor(x) - half,
      y: Math.floor(y) - half,
      width: 2 * half + 1,
      height: 2 * half + 1,
    },
  });
}

// Use real compositor pixels. Include the pointer, both possible plaque positions
// and an independent route sample in the exact same camera pose.
async function pair(
  page: Page,
  info: TestInfo,
  name: string,
  anchors: ScreenPoint[],
  route: ScreenPoint,
) {
  const before = await frame(page);
  const visible = await page.screenshot({ path: info.outputPath(name + '-on.png') });
  const patches = [];
  for (const anchor of anchors) {
    patches.push(await sample(page, anchor, 30));
  }
  const port = await sample(page, route);
  await navigate(page, { labels: '0', names: 'multilingual' });
  await waitIdle(page);
  const off = await frame(page);
  expect(off).toMatchObject({
    origin: before.origin,
    unit: before.unit,
    focusedId: before.focusedId,
    selection: before.selection,
    stats: {
      edgeHighlight: before.stats.edgeHighlight,
      detail: before.stats.detail,
      visibleInstances: before.stats.visibleInstances,
      chunkUploads: 0,
    },
  });
  await page.screenshot({ path: info.outputPath(name + '-off.png') });
  for (const [i, anchor] of anchors.entries()) {
    expect(await pixelDiff(page, patches[i]!, await sample(page, anchor, 30))).toBeGreaterThan(250);
  }
  expect(await pixelDiff(page, port, await sample(page, route))).toBe(0);
  await navigate(page, { labels: '1' });
  await waitIdle(page);
  const on = await frame(page);
  expect(on.stats.chunkUploads).toBe(0);
  expect(on.stats.submittedInstances).toBe(before.stats.submittedInstances);
  expect(await pixelDiff(page, visible, await page.screenshot())).toBe(0);
  return before.stats.submittedInstances - off.stats.submittedInstances;
}

for (const dpr of [1, 2]) {
  test.describe('named map at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    for (const mode of ['plan', 'isometric'] as const) {
      const scale = mode === 'plan' ? 1 : 2;
      const query = 'scene=precomputed&mode=' + mode + '&motion=reduce&drawer=controls';
      test(
        'follows the title to both distinct names and the port in ' + mode,
        async ({ page }, info) => {
          const { target } = await mapFixture();
          const leaf = await childPart(target);
          const files = reads(page);
          const resume = await hold(page, partPath(target.ref));
          await openApp(page, query);
          await waitForMapDetails(page, ['n1', 'n10']);
          await trace(page, 'portal');
          const before = files.slice();
          const initial = await frame(page);
          const { project } = projection(initial);
          const { u, v, spanU, spanV } = target.summary.fragment;
          const center = project(u + spanU / 2, v + spanV / 2);
          const anchor = (id: string) => {
            const object = leaf.objects.find((o) => o.id === id)!;
            return project(object.u + 0.5, object.v + 0.5, object.height);
          };
          const titles = await pair(page, info, 'portal', [center], project(2.5, 1.9));
          expect(files).toEqual(before);
          expect(
            await page.evaluate(() =>
              ['n12', 'n13', 'n14'].map((id) => !!window.appTrace.readTarget!(id)),
            ),
          ).toEqual([true, false, false]);
          resume();
          await waitForMapDetails(page);
          await waitIdle(page);
          const loaded = await frame(page);
          expect(loaded).toMatchObject({
            origin: initial.origin,
            unit: initial.unit,
            stats: { edgeHighlight: { edgeId: 'e14', status: 'shown' } },
          });
          const exact = await pair(page, info, 'opening', [anchor('n14')], project(2.5, 1.9));
          // A's peak stays. B's title gives way to its exact peak and the shaped run.
          expect(exact - titles).toBe(3);
          await pose(page, 6.5, 3.5, 80 * scale);
          const close = projection(await frame(page));
          const points = ['n13', 'n14'].map((id) => {
            const { u, v, height } = leaf.objects.find((o) => o.id === id)!;
            return close.project(u + 0.5, v + 0.5, height);
          });
          expect(points[1]!.x - points[0]!.x).toBeCloseTo(160);
          const port = close.project(8.2, 3);
          await pair(page, info, 'near', points, port);
          const line = await sample(page, port);
          await navigate(page, { drawer: 'controls' });
          const go = page.getByRole('button', { name: 'Go to n14' });
          await expect(page.getByRole('button', { name: selected })).toHaveAttribute(
            'aria-pressed',
            'true',
          );
          await go.click();
          await expect(page.getByRole('treeitem')).toHaveAttribute('aria-label', 'Node n14, in B');
          const toggle = page.getByRole('checkbox', { name: 'Labels' });
          await toggle.uncheck();
          await waitIdle(page);
          await toggle.check();
          await stopped(page);
          expect((await frame(page)).focusedId).toBe('n14');
          await expect(go).toBeVisible();
          expect(files).toEqual(before);
          await pose(page, 6.5, 3.5, 80 * scale);
          const field = page.getByLabel('Edge ID');
          await field.fill('e13');
          await field.press('Enter');
          await page.getByRole('button', { name: 'e13 · n1.door1 → n13.door13' }).click();
          await expect(page.getByText('Last frame · e13 · portal')).toBeVisible();
          await navigate(page, { drawer: 'closed' });
          await waitIdle(page);
          expect(await pixelDiff(page, line, await sample(page, port))).toBeGreaterThan(0);
        },
      );
    }
  });
}

test('applies the latest preference to frame one while the overview is in flight', async ({
  page,
}) => {
  const { path } = await mapFixture();
  const files = reads(page);
  const frames = [];
  for (const [initial, again] of [
    [true, false],
    [false, false],
    [false, true],
    [true, true],
  ] as const) {
    const resume = await hold(page, path);
    await page.goto(
      'https://workbench.test/?scene=precomputed&mode=plan&drawer=controls&motion=reduce&labels=' +
        Number(initial),
    );
    const hud = page.getByRole('button', { name: 'Performance and state' });
    await expect(hud).toContainText('LOADING MAP');
    const before = await page.evaluateHandle(() => {
      const draw = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, 'fillText')!
        .value as CanvasRenderingContext2D['fillText'];
      const paint: string[] = [];
      CanvasRenderingContext2D.prototype.fillText = function (...args) {
        paint.push(args[0]);
        return draw.apply(this, args);
      };
      return paint;
    });
    const toggle = page.getByRole('checkbox', { name: 'Labels' });
    await toggle.click();
    if (again) {
      await navigate(page, { labels: String(Number(initial)) });
    }
    const shown = again ? initial : !initial;
    await expect(toggle).toBeChecked({ checked: shown });
    await expect(hud).toContainText('LOADING MAP');
    await expect(page.locator('.graph-host')).toBeVisible();
    expect(await page.evaluate(() => window.appTrace.frames)).toHaveLength(0);
    resume();
    await waitForMapDetails(page);
    await stopped(page);
    const first = await page.evaluate(() => window.appTrace.frames[0]!.stats);
    expect(first).toMatchObject({ frameId: 1, state: 'ready', pyramid: { state: 'ready' } });
    frames.push(first.submittedInstances);
    const glyphs = await before.jsonValue();
    if (shown) {
      expect(glyphs).toContain('باب A14');
    } else {
      expect(glyphs).toEqual([]);
    }
    await before.dispose();
    expect(files.filter((p) => p === path)).toHaveLength(frames.length);
  }
  expect(frames[1]).toBeGreaterThan(frames[0]!);
  expect(frames.slice(2)).toEqual(frames.slice(0, 2));
});

test('keeps an active reveal and edge when only names, visibility or the drawer change', async ({
  page,
}) => {
  const { target } = await mapFixture();
  const files = reads(page);
  const resume = await hold(page, partPath(target.ref));
  await openApp(page, 'scene=precomputed&motion=reduce&drawer=controls');
  await waitForMapDetails(page, ['n1', 'n10']);
  await trace(page, 'portal');
  await navigate(page, { drawer: 'controls' });
  const before = files.slice();
  await page.getByRole('button', { name: 'Go to n14' }).click();
  await expect(page.getByText('Finding target…')).toBeVisible();
  await page.getByRole('checkbox', { name: 'Labels' }).uncheck();
  await navigate(page, { labels: '1', names: 'multilingual', drawer: 'closed' });
  resume();
  await expect.poll(async () => (await frame(page)).focusedId).toBe('n14');
  await stopped(page);
  expect(files).toEqual(before);
  expect((await frame(page)).stats.edgeHighlight?.edgeId).toBe('e14');
});

async function cacheState(page: Page) {
  return page.evaluate(() => {
    const state = window.appTrace.readStats!().pyramid;
    if (state?.state !== 'ready') {
      throw new Error('Expected an open map');
    }
    return state.detail;
  });
}

for (const mode of ['plan', 'isometric'] as const) {
  test(
    'reloads only the evicted destination and restores both names and the port in ' + mode,
    async ({ page }, info) => {
      const { cache, branch, target, restrict, path } = await mapFixture();
      const refs = [branch, ...branch.children].map((p) => p.ref);
      const ref = target.ref;
      const budget = {
        maxBytes:
          cache.maxBytes +
          Math.max(
            ref.byteLength,
            refs.reduce((sum, e) => sum + e.byteLength, 0),
          ),
        maxRecords:
          cache.maxRecords +
          Math.max(
            ref.recordCount,
            refs.reduce((sum, e) => sum + e.recordCount, 0),
          ),
      };
      await page.route('https://workbench.test/?*', (route) =>
        route.fulfill({ contentType: 'text/html', body: restrict(budget) }),
      );
      const files = reads(page);
      const scale = mode === 'plan' ? 1 : 2;
      const far = () => pose(page, 11, 14, 0.2);
      const near = () => pose(page, 7, 4, 150 * scale);
      const b = partPath(ref);
      await openApp(page, 'scene=precomputed&mode=' + mode + '&motion=reduce&drawer=controls');
      // The first idle frame can still have both leaves of A in flight.
      await waitForMapDetails(page, ['n1', 'n10']);
      await far();
      await near();
      await waitForMapDetails(page, ['n13', 'n14']);
      await trace(page, 'portal');
      const before = files.slice();
      const first = await cacheState(page);
      expect(first).toMatchObject({ pending: 0, failed: 0, reservedRecords: 0, reservedBytes: 0 });
      const visible = await page.screenshot({ path: info.outputPath('resident.png') });
      await pose(page, 7, 4, 140 * scale);
      await near();
      expect(files).toEqual(before);
      expect(await pixelDiff(page, visible, await page.screenshot())).toBe(0);
      await far();
      for (const [center, id] of [
        [6, 'n1'],
        [16, 'n10'],
      ] as const) {
        await pose(page, center, 20, 180 * scale);
        await waitForMapDetails(page, [id]);
        await waitIdle(page);
      }
      const away = await cacheState(page);
      expect(away.evictions).toBeGreaterThan(first.evictions);
      expect(away.residentBytes).toBeLessThanOrEqual(budget.maxBytes);
      expect(away.residentRecords).toBeLessThanOrEqual(budget.maxRecords);
      const resume = await hold(page, b);
      await far();
      const awayReads = files.slice();
      await near();
      await expect.poll(() => files.slice(awayReads.length)).toEqual([b]);
      const waiting = await cacheState(page);
      expect(waiting).toMatchObject({
        pending: 1,
        reservedBytes: ref.byteLength,
        reservedRecords: ref.recordCount,
      });
      expect(waiting.residentBytes + waiting.reservedBytes).toBeLessThanOrEqual(budget.maxBytes);
      expect(waiting.residentRecords + waiting.reservedRecords).toBeLessThanOrEqual(
        budget.maxRecords,
      );
      expect(await page.evaluate(() => !!window.appTrace.readTarget!('n14'))).toBe(false);
      const pending = await page.screenshot({ path: info.outputPath('waiting.png') });
      await navigate(page, { labels: '0' });
      await waitIdle(page);
      // The title is outside this close crop. No old object plaque may remain.
      const empty = await page.screenshot();
      expect(await pixelDiff(page, pending, empty)).toBe(0);
      await navigate(page, { labels: '1' });
      await waitIdle(page);
      expect(await pixelDiff(page, pending, await page.screenshot())).toBe(0);
      resume();
      await waitForMapDetails(page, ['n13', 'n14']);
      await stopped(page);
      const restored = await frame(page);
      const final = await cacheState(page);
      expect(restored).toMatchObject({
        selection: [],
        focusedId: null,
        stats: { edgeHighlight: { status: 'portal', edgeId: 'e14' } },
      });
      expect(final).toMatchObject({ pending: 0, failed: 0, reservedRecords: 0, reservedBytes: 0 });
      expect(files.slice(awayReads.length)).toEqual([b]);
      expect(files.filter((s) => s === b)).toHaveLength(before.filter((s) => s === b).length + 1);
      expect(files.filter((s) => s === path || s.endsWith('.json'))).toEqual([
        path,
        base + '/edges/by-id/e14.json',
      ]);
      const after = await page.screenshot({ path: info.outputPath('returned.png') });
      expect(await pixelDiff(page, visible, after)).toBe(0);
      expect(await pixelDiff(page, empty, after)).toBeGreaterThan(500);
      const { project } = projection(restored);
      const leaf = await childPart(target);
      const points = leaf.objects
        .filter((o) => o.id === 'n13' || o.id === 'n14')
        .map((o) => project(o.u + 0.5, o.v + 0.5, o.height));
      await pair(page, info, 'return', points, project(8.2, 3));
      await writeFile(
        info.outputPath('residency.json'),
        JSON.stringify({ budget, files, first, away, waiting, final }),
      );
    },
  );
}
