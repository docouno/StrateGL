import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { layoutGraph } from 'strategl/layout';
import {
  expect,
  frame,
  openApp,
  projection,
  test,
  waitForMapDetails,
  waitIdle,
} from './app-fixture.js';
import { summaryGraph } from './summary-graph.js';
import { traceDelivery, traceGraph } from './trace-fixture.js';

const first = 'e13 · n1.door1 → n13.door13';
const last = 'e14 · n1.door1 → n14.door14';

async function openWithHeldTarget(page: Page, query: string) {
  let resume!: () => void;
  const pending = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await page.route(
    '**/assets/precomputed/' + traceDelivery().target + '.bin',
    async (route) => {
      await pending;
      await route.fallback();
    },
    { times: 1 },
  );
  await openApp(page, query);
  await waitForMapDetails(page, ['n1', 'n10']);
  return resume;
}

for (const mode of ['plan', 'isometric'] as const) {
  test(
    'traces two edges through a held map branch and follows the selected end in ' + mode,
    async ({ page }, info) => {
      const html = await readFile('dist/index.html', 'utf8');
      expect(html).not.toContain('door13');
      expect(layoutGraph(traceGraph()).scene.placements).toEqual(
        layoutGraph(summaryGraph()).scene.placements,
      );
      const reads: string[] = [];
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      page.on('request', (req) => {
        const path = new URL(req.url()).pathname;
        if (path.includes('/edges/') || path.includes('/location/')) {
          reads.push(path.replace('/assets/precomputed/', ''));
        }
      });
      const resume = await openWithHeldTarget(
        page,
        'scene=precomputed&motion=reduce&drawer=controls&mode=' + mode,
      );
      expect(
        await page.evaluate(() =>
          ['n1', 'n12', 'n13', 'n14'].map((id) => !!window.appTrace.readTarget?.(id)),
        ),
      ).toEqual([true, true, false, false]);
      const initial = await frame(page);
      expect(reads).toEqual([]);
      const input = page.getByLabel('Map ID');
      await input.fill('n1');
      await button('List edges').click();
      await expect(button(first)).toHaveAttribute('aria-pressed', 'false');
      await expect(page.getByText('More edges available')).toBeVisible();
      await button(first).click();
      await expect(page.getByText('Last frame · e13 · portal')).toBeVisible();
      await button('Next page').click();
      await expect(button(last)).toBeVisible();
      await expect(page.getByText('Last page', { exact: true })).toBeVisible();
      await expect(button('Go to n13')).toBeVisible();
      await button(last).click();
      await expect(page.getByText('Last frame · e14 · portal')).toBeVisible();
      await page.screenshot({ path: info.outputPath('portal.png') });
      await button('Controls').click();
      await button('Controls').click();
      await expect(button(last)).toHaveAttribute('aria-pressed', 'true');
      await expect(button('Go to n14')).toBeVisible();
      expect((await frame(page)).origin).toEqual(initial.origin);
      resume();
      await expect(page.getByText('Last frame · e14 · shown')).toBeVisible();
      await waitIdle(page);
      await button('Off').click();
      await expect(page.getByText('Last frame · Off')).toBeVisible();
      const field = page.getByLabel('Edge ID');
      await field.fill('e13');
      await field.press('Enter');
      await expect(button(first)).toHaveAttribute('aria-pressed', 'false');
      await button(first).click();
      await expect(page.getByText('Last frame · e13 · shown')).toBeVisible();
      const current = await frame(page);
      expect(current).toMatchObject({
        selection: [],
        focusedId: null,
        origin: initial.origin,
        unit: initial.unit,
      });
      const p = projection(current).project(5.5, 3.5, 0.36);
      await page.mouse.click(p.x, p.y);
      await expect.poll(async () => (await frame(page)).selection).toEqual(['n13']);
      await button('Go to n13').click();
      await expect(page.getByRole('application')).toBeFocused();
      await expect(page.getByRole('treeitem')).toHaveAttribute('aria-label', 'Node n13, in B');
      expect(reads).toEqual([
        'edges/adjacent/e_n1/first.json',
        'edges/adjacent/e_n1/c_1.json',
        'edges/by-id/e13.json',
      ]);
      await input.fill('n13');
      await button('List edges').click();
      await expect(page.getByText('Last page', { exact: true })).toBeVisible();
      await button(first).click();
      await button('Go to n1').click();
      await expect(page.getByRole('treeitem')).toHaveAttribute('aria-label', 'Node n1, in A1');
      expect(reads.filter((r) => r.startsWith('location/'))).toEqual([]);
      await input.fill('n0');
      await button('List edges').click();
      await expect(page.getByText('No adjacent edges.')).toBeVisible();
      await expect(button('Go to n1')).toBeVisible();
      await button('Reopen map').click();
      await expect(field).toBeVisible();
      await expect(button('Go to n1')).toHaveCount(0);
      await expect(page.getByText('No adjacent edges.')).toHaveCount(0);
      await waitIdle(page);
      expect((await frame(page)).stats.edgeHighlight).toBeNull();
    },
  );
}

for (const tab of ['Controls', 'Assets'] as const) {
  test('continues a cold jump after leaving the form via ' + tab, async ({ page }) => {
    const resume = await openWithHeldTarget(
      page,
      'scene=precomputed&drawer=controls&motion=reduce',
    );
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const field = page.getByLabel(tab === 'Controls' ? 'Map ID' : 'Edge ID');
    await field.fill(tab === 'Controls' ? 'n13' : 'e13');
    await field.press('Enter');
    if (tab === 'Assets') {
      await button(first).press('Enter');
      await button('Go to n13').press('Enter');
    }
    await expect(page.getByText('Finding target…')).toBeVisible();
    await button(tab).press('Enter');
    await expect(field).toHaveCount(0);
    resume();
    await expect.poll(async () => (await frame(page)).focusedId).toBe('n13');
    await expect(button(tab)).toBeFocused();
    await button('Controls').press('Enter');
    await expect(page.getByText('Map target focused.')).toBeVisible();
  });
}

async function switchThroughMap(page: Page, preset: string) {
  const samples = await page.evaluateHandle(() => {
    const read = window.fetch.bind(window);
    const observed: string[] = [];
    function inspect(phase: string) {
      const active = [
        ...document.querySelectorAll<HTMLElement>('.controls legend, .controls button'),
      ].filter((node) =>
        ['Highlight edge', 'Reopen graph', 'Revoke access'].includes(node.textContent),
      );
      observed.push(phase, ...active.map((node) => node.textContent));
    }
    window.fetch = (url, init) => {
      if (typeof url === 'string') {
        if (url.endsWith('/0.bin')) {
          inspect('opening');
        } else if (url.endsWith('/held.json')) {
          return new Promise<Response>((_, reject) => {
            init!.signal!.addEventListener('abort', () => {
              inspect('leaving');
              reject(new DOMException('Aborted', 'AbortError'));
            });
          });
        }
      }
      return read(url, init);
    };
    history.pushState(null, '', '?scene=precomputed&drawer=controls');
    window.dispatchEvent(new PopStateEvent('popstate'));
    inspect('navigated');
    return observed;
  });
  await waitForMapDetails(page);
  const field = page.getByLabel('Edge ID');
  await field.fill('held');
  await field.press('Enter');
  await expect(page.getByText('Loading edges…')).toBeVisible();
  await page.getByLabel('Scene preset').selectOption(preset);
  expect(await samples.jsonValue()).toEqual(['opening', 'navigated', 'leaving']);
  await samples.dispose();
}

test('applies history navigation from the first root read', async ({ page }) => {
  const root = await readFile('dist/assets/precomputed/0.bin');
  await page.addInitScript(
    (bytes) => {
      const read = window.fetch.bind(window);
      window.fetch = (url, init) => {
        if (typeof url === 'string' && url.endsWith('/0.bin')) {
          window.fetch = read;
          history.pushState(null, '', '?scene=shared-corridors&mode=plan&drawer=controls');
          window.dispatchEvent(new PopStateEvent('popstate'));
          return Promise.resolve(new Response(Uint8Array.from(bytes)));
        }
        return read(url, init);
      };
    },
    [...root],
  );
  await openApp(page, 'scene=precomputed&drawer=controls');
  await expect(page.getByLabel('Scene preset')).toHaveValue('shared-corridors');
  const { stats } = await frame(page);
  expect(stats.pyramid).toBeNull();
  expect(stats.viewMode).toBe('plan');
  await page.getByRole('button', { name: 'A', exact: true }).click();
  await expect(
    page.getByRole('group', { name: 'Highlight edge' }).getByRole('status'),
  ).toContainText('shown');
});

test('withdraws local routes when the next map descriptor cannot be read', async ({ page }) => {
  await openApp(page, 'scene=shared-corridors&drawer=controls');
  const local = page.getByRole('group', { name: 'Highlight edge' });
  await local.getByRole('button', { name: 'A', exact: true }).click();
  await expect(local.getByRole('status')).toContainText('shown');
  await page.locator('#precomputed-root').evaluate((node) => {
    node.textContent = '{';
  });
  await page.getByLabel('Scene preset').selectOption('precomputed');
  await expect(local).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Performance and state' })).toContainText(
    'MAP UNAVAILABLE',
  );
  await expect(page.getByRole('alert')).toContainText('Map unavailable');
  await expect(page.getByRole('button', { name: 'Reopen map' })).toBeEnabled();
  expect(await page.evaluate(() => window.appTrace.readStats?.().edgeHighlight)).toBeNull();
});

test('exposes graph actions only while their graph is installed', async ({ page }) => {
  await openApp(page, 'scene=progressive-mixed&drawer=controls');
  const reopen = page.getByRole('button', { name: 'Reopen graph' });
  await expect(reopen).toBeEnabled();
  await switchThroughMap(page, 'progressive-mixed');
  await expect(reopen).toBeEnabled();
  await page.waitForFunction(() => window.appTrace.readTarget?.('tower'));
  await expect(page.getByLabel('Edge ID')).toHaveCount(0);
});

test('exposes local edge actions only while their snapshot is installed', async ({ page }) => {
  await openApp(page, 'scene=shared-corridors&drawer=controls');
  const local = page.getByRole('group', { name: 'Highlight edge' });
  await local.getByRole('button', { name: 'A', exact: true }).click();
  await expect(local.getByRole('status')).toContainText('shown');
  await switchThroughMap(page, 'shared-corridors');
  await local.getByRole('button', { name: 'B', exact: true }).click();
  await expect(local.getByRole('status')).toContainText('B ·');
  const removed = await local.evaluate((panel) => {
    history.pushState(null, '', '?scene=prisms-100&drawer=controls');
    window.dispatchEvent(new PopStateEvent('popstate'));
    return !panel.isConnected;
  });
  expect(removed).toBe(true);
});

async function holdLookup(page: Page, onAbort: 'navigate' | 'list') {
  await openApp(page, 'scene=precomputed&drawer=controls');
  await page.evaluate((action) => {
    const read = window.fetch.bind(window);
    window.fetch = (url, init) => {
      if (typeof url === 'string' && url.endsWith('/held.json')) {
        return new Promise<Response>((_, reject) => {
          init!.signal!.addEventListener('abort', () => {
            if (action === 'navigate') {
              history.pushState(null, '', '?scene=precomputed&mode=plan&drawer=controls');
              window.dispatchEvent(new PopStateEvent('popstate'));
            } else {
              document.querySelector<HTMLButtonElement>('button[name=adjacent]')!.click();
            }
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      return read(url, init);
    };
  }, onAbort);
  await page.getByLabel('Map ID').fill('n14');
  const id = page.getByLabel('Edge ID');
  await id.fill('held');
  await id.press('Enter');
  await expect(page.getByText('Loading edges…')).toBeVisible();
  return id;
}

test('honors navigation back to the map from a cancelled edge request', async ({ page }) => {
  const field = await holdLookup(page, 'navigate');
  await waitForMapDetails(page);
  const preset = page.getByLabel('Scene preset');
  await preset.selectOption('progressive-mixed');
  await expect(preset).toHaveValue('precomputed');
  await expect(field).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Reopen graph' })).toHaveCount(0);
  await page.waitForFunction(() => window.appTrace.readTarget?.('n1'));
  expect((await frame(page)).stats.viewMode).toBe('plan');
});

test('keeps the newest list command issued while cancelling a lookup', async ({ page }) => {
  const id = await holdLookup(page, 'list');
  await id.fill('e13');
  await id.press('Enter');
  await expect(page.locator('.map-edge')).toBeVisible();
  expect(await page.locator('.map-edge').textContent()).toBe(last);
  await expect(page.getByText('Last page', { exact: true })).toBeVisible();
});

for (const action of ['reopen', 'history', 'progressive', 'failure', 'invalid budget'] as const) {
  test('removes old map controls before cancelling lookups on ' + action, async ({ page }) => {
    await openApp(page, 'scene=precomputed&drawer=controls&motion=reduce');
    await waitForMapDetails(page);
    const field = page.getByLabel('Edge ID');
    await field.fill('e13');
    await field.press('Enter');
    await page.getByRole('button', { name: first }).click();
    await expect(page.getByText('Last frame · e13 · shown')).toBeVisible();
    const observed = await page.evaluateHandle(() => {
      const read = window.fetch.bind(window);
      const snapshots: { panel: boolean; edge: string | null }[] = [];
      window.fetch = (url, init) => {
        const signal = init?.signal;
        if (!signal || typeof url !== 'string' || !url.endsWith('/held.json')) {
          return read(url, init);
        }
        return new Promise<Response>((_, reject) => {
          signal.addEventListener('abort', () => {
            snapshots.push({
              panel: !!document.querySelector('.map-actions'),
              edge: window.appTrace.readStats?.().edgeHighlight?.edgeId ?? null,
            });
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      };
      const observe = window.__observeWorkbench;
      window.__observeWorkbench = (event) => {
        if (event.type === 'state' && event.state === 'failed') {
          snapshots.push({
            panel: !!document.querySelector('.map-actions'),
            edge: window.appTrace.readStats?.().edgeHighlight?.edgeId ?? null,
          });
        }
        observe?.(event);
      };
      return snapshots;
    });
    const id = page.getByLabel('Map ID');
    await id.fill('held');
    await id.press('Enter');
    await expect(page.getByText('Finding target…')).toBeVisible();
    await field.fill('held');
    await field.press('Enter');
    await expect(page.getByText('Loading edges…')).toBeVisible();
    const cleared = { panel: false, edge: null };
    if (action === 'failure') {
      await page.evaluate(() => {
        const [gl] = window.appTrace.contexts;
        Object.defineProperty(gl!, 'clear', {
          value() {
            throw new Error('Draw failed');
          },
        });
      });
      await page.getByRole('button', { name: 'Off', exact: true }).click();
      await expect(page.getByRole('alert')).toContainText('Rendering failed');
      expect(await observed.jsonValue()).toEqual([cleared, cleared, cleared]);
      await observed.dispose();
      return;
    }
    const snapshot = await page.getByRole('button', { name: 'Reopen map' }).evaluate(
      (button, { action, observed }) => {
        if (action === 'invalid budget') {
          const descriptor = document.getElementById('precomputed-root')!;
          const original = descriptor.textContent;
          const map = JSON.parse(original) as { maxInstances: number };
          map.maxInstances = 0;
          descriptor.textContent = JSON.stringify(map);
          (button as HTMLButtonElement).click();
          descriptor.textContent = original;
        } else if (action === 'reopen') {
          (button as HTMLButtonElement).click();
        } else {
          const scene = action === 'progressive' ? 'progressive-mixed' : 'prisms-100';
          history.pushState(null, '', '?scene=' + scene + '&drawer=controls');
          window.dispatchEvent(new PopStateEvent('popstate'));
        }
        return { observed, connected: !!document.querySelector('.map-actions') };
      },
      { action, observed },
    );
    expect(snapshot).toEqual({ observed: [cleared, cleared], connected: false });
    await observed.dispose();
    if (action === 'invalid budget') {
      await expect(page.getByRole('button', { name: 'Performance and state' })).toContainText(
        'MAP UNAVAILABLE',
      );
      const toggle = page.getByRole('checkbox', { name: 'Labels' });
      await toggle.uncheck();
      await page.getByRole('button', { name: 'Reopen map' }).click();
      await waitForMapDetails(page);
      await waitIdle(page);
      await expect(toggle).not.toBeChecked();
      const hidden = (await frame(page)).stats.submittedInstances;
      await toggle.check();
      await waitIdle(page);
      expect((await frame(page)).stats.submittedInstances).toBeGreaterThan(hidden);
    }
    if (action === 'progressive') {
      await page.waitForFunction(() => window.appTrace.readTarget?.('tower'));
    } else if (action !== 'history') {
      await expect(field).toHaveValue('');
    }
    await expect(page.getByRole('button', { name: first })).toHaveCount(0);
    await waitIdle(page);
    expect((await frame(page)).stats.edgeHighlight).toBeNull();
  });
}

test('retries broken JSON and preserves input and a pending edge lookup across WebGL recovery', async ({
  page,
}) => {
  const path = '**/edges/by-id/e13.json';
  await page.route(
    path,
    (route) => route.fulfill({ status: 200, body: '{', contentType: 'application/json' }),
    { times: 1 },
  );
  await openApp(page, 'scene=precomputed&drawer=controls&motion=reduce');
  await waitForMapDetails(page);
  const field = page.getByLabel('Edge ID');
  await field.fill('e13');
  await field.press('Enter');
  const retry = page.getByRole('button', { name: 'Retry edges' });
  await expect(retry).toBeVisible();
  expect(await page.getByText('No adjacent edges.').count()).toBe(0);
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    path,
    async (route) => {
      await waiting;
      await route.fallback();
    },
    { times: 1 },
  );
  await retry.click();
  await expect(page.getByText('Loading edges…')).toBeVisible();
  await field.focus();
  const ext = await page.evaluateHandle(() =>
    [...window.appTrace.contexts][0]!.getExtension('WEBGL_lose_context')!,
  );
  await ext.evaluate((e) => e.loseContext());
  await expect(page.getByRole('button', { name: 'Performance and state' })).toContainText(
    'CONTEXT LOST',
  );
  await expect(field).toBeFocused();
  release();
  const edge = page.getByRole('button', { name: first });
  await expect(edge).toBeEnabled();
  await edge.click();
  await expect(edge).toHaveAttribute('aria-pressed', 'true');
  await ext.evaluate((e) => e.restoreContext());
  await expect(page.getByText('Last frame · e13 · shown')).toBeVisible();
  await expect(field).toHaveValue('e13');
  await expect(edge).toBeFocused();
  expect(
    await page.evaluate(() => {
      const trace = window.appTrace;
      const [context] = trace.contexts;
      const errors = trace.errors.filter((e) => e !== context!.CONTEXT_LOST_WEBGL);
      const result = { errors, losses: trace.losses };
      trace.losses = trace.errors.length = 0;
      return result;
    }),
  ).toEqual({ errors: [], losses: 1 });
  await waitIdle(page);
  await page.getByLabel('Scene preset').selectOption('spatial-summaries');
  await page.getByLabel('Scene preset').selectOption('precomputed');
  await expect(field).toHaveValue('');
  await expect(edge).toHaveCount(0);
});
