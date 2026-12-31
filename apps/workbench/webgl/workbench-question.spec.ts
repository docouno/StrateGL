import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import {
  allowAbortedOverlayRequests,
  expect,
  frame,
  openApp,
  test,
  waitIdle,
} from './app-fixture.js';
import {
  badge,
  button,
  enable,
  enableOrdersFixed,
  expectContextLoss,
  key,
  lines,
  links,
  marker,
  matchSelect,
  nodeCenter,
  openRegion,
  query,
  saved,
  setTargetSet,
  show,
  waitHostReady,
} from './question-fixture.js';

function countOverlayNetwork(page: Page) {
  const pending = new Set<Promise<void>>();
  const stats = {
    parts: [] as string[],
    partBytes: 0,
    locates: [] as string[],
    host: [] as string[],
    async flush() {
      while (pending.size > 0) {
        await Promise.all([...pending]);
      }
    },
  };
  page.on('response', (response) => {
    const pathname = new URL(response.url()).pathname;
    if (!pathname.startsWith('/assets/overlay-regions/')) {
      return;
    }
    if (pathname.endsWith('.bin')) {
      stats.parts.push(pathname);
      const task = response
        .body()
        .then((body) => {
          stats.partBytes += body.byteLength;
        })
        .catch(() => {})
        .finally(() => {
          pending.delete(task);
        });
      pending.add(task);
    } else if (pathname.includes('/location/')) {
      stats.locates.push(pathname);
    } else if (pathname.includes('/host/')) {
      stats.host.push(pathname);
    }
  });
  return stats;
}

test('rejects legacy shared-corridors storage key and legacy #62 JSON schema with zero backwards compatibility', async ({
  page,
}) => {
  await page.addInitScript((newKey) => {
    localStorage.setItem(
      'strategl.workbench.shared-corridors.question',
      JSON.stringify({
        enabled: true,
        targets: ['hall'],
        placement: { kind: 'auto' },
        column: false,
        orientation: 'upright',
        size: 'card',
        action: 'details',
      }),
    );
    localStorage.setItem(
      newKey,
      JSON.stringify({
        enabled: true,
        targets: ['requests'],
        placement: { kind: 'auto' },
        column: false,
        orientation: 'upright',
        size: 'card',
        action: 'details',
      }),
    );
  }, key);
  await openApp(page, query);
  await expect(page.getByRole('alert')).toContainText('Invalid saved question');
  await expect(show(page)).not.toBeChecked();
  await expect(marker(page)).toHaveCount(0);
});

test('shows overlapping sets without duplication, tracks v1 -> v2 across reload, and distinguishes partial vs complete totals', async ({
  page,
}) => {
  await enable(page);

  // Overview mode for #urgent (48 targets): zero lines, 3 badges (orders=3, finance=14, warehouse=20+ partial), archive absent.
  await expect(badge(page, 'orders')).toHaveText('3');
  await expect(badge(page, 'orders')).toHaveAttribute('data-completeness', 'complete');
  await expect(badge(page, 'finance')).toHaveText('14');
  await expect(badge(page, 'warehouse')).toHaveText('20+');
  await expect(badge(page, 'warehouse')).toHaveAttribute('data-completeness', 'partial');
  await expect(badge(page, 'archive')).toHaveCount(0);
  await expect(page.locator('.question-tools')).toContainText('Archive · 0');
  expect(await links(page)).toEqual([]);

  // Toggle Complete totals: Warehouse switches from 20+ (partial) to 31 (complete).
  await page.getByRole('checkbox', { name: 'Complete totals' }).check();
  await expect(badge(page, 'warehouse')).toHaveText('31');
  await expect(badge(page, 'warehouse')).toHaveAttribute('data-completeness', 'complete');
  await page.getByRole('checkbox', { name: 'Complete totals' }).uncheck();
  await expect(badge(page, 'warehouse')).toHaveText('20+');

  // Inspect Details for overlapping sets on 'returns' in v1: container: orders · sets: Orders (hierarchy), #urgent, #review.
  await button(page, 'Check deadlines · Details').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-target-id="returns"]')).toHaveText(
    'returns — container: orders · sets: Orders (hierarchy), #urgent, #review',
  );
  await page.keyboard.press('Escape');

  // Small set (#review = 3): no overview badges; opening Orders and enabling Show lines draws exact line to returns.
  await setTargetSet(page, 'group:tag-review');
  await expect(page.locator('.question-region-badge')).toHaveCount(0);
  await openRegion(page, 'orders');
  await expect(button(page, 'Focus returns')).toBeVisible();
  await expect(button(page, 'Focus audit')).toHaveCount(0);
  await lines(page).check();
  await expect.poll(() => links(page)).toEqual(['returns']);

  // Link 'returns' into Fixed selection, then switch edition to V2 and reload ("Reopen the example").
  const retPt = await nodeCenter(page, 'returns');
  await page.mouse.click(retPt.x, retPt.y);
  await waitIdle(page);
  await button(page, '+ returns').click();
  await waitHostReady(page);
  expect(await saved(page)).toMatchObject({
    source: { kind: 'fixed' },
    fixedTargets: ['returns'],
  });

  await button(page, 'V2').click();
  await waitIdle(page);
  await waitHostReady(page);
  await page.reload();
  await waitIdle(page);
  await waitHostReady(page);

  // Ephemeral Show lines resets on reload, while fixed selection keeps 'returns' (now in finance!).
  await expect(lines(page)).not.toBeChecked();
  expect((await saved(page))!.fixedTargets).toEqual(['returns']);
  await button(page, 'Check deadlines · Details').click();
  await expect(dialog.locator('[data-target-id="returns"]')).toHaveText(
    'returns — container: finance · sets: #urgent, #review',
  );
  await page.keyboard.press('Escape');

  // Hierarchy group Orders (v2) drops 'returns' and includes 'warranty'.
  await setTargetSet(page, 'group:container-orders');
  await button(page, 'Check deadlines · Details').click();
  await expect(dialog.locator('[data-target-id="warranty"]')).toBeVisible();
  await expect(dialog.locator('[data-target-id="returns"]')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Tag group #urgent (v2) shifts region counts: orders 3 -> 2, finance 14 -> 15.
  await setTargetSet(page, 'group:tag-urgent');
  await expect(badge(page, 'orders')).toHaveText('2');
  await expect(badge(page, 'finance')).toHaveText('15');
  await expect(badge(page, 'warehouse')).toHaveText('20+');
});

test('partial revocation (v2-all -> v2-restricted) scrubs fixedTargets even when Show question is off and drops abort-ignoring late responses', async ({
  page,
}) => {
  allowAbortedOverlayRequests(page);
  await enableOrdersFixed(page, query.replace('edition=v1', 'edition=v2'));
  // Save both an authorized ID ('requests') and revoked IDs ('returns', 'audit') via localStorage & reload.
  await page.evaluate((storageKey) => {
    const record = JSON.parse(localStorage.getItem(storageKey)!) as Record<string, unknown>;
    record.fixedTargets = ['audit', 'requests', 'returns'];
    record.source = { kind: 'group', groupId: 'tag-urgent' };
    record.enabled = false;
    localStorage.setItem(storageKey, JSON.stringify(record));
  }, key);
  await page.reload();
  await waitIdle(page);
  await expect(show(page)).not.toBeChecked();

  // Phase A: switching v2-all -> v2-restricted scrubs revoked fixedTargets even while Show question is off.
  const pending = await button(page, 'Restricted').evaluate(
    (restrict: HTMLButtonElement, storageKey) => {
      restrict.click();
      return (JSON.parse(localStorage.getItem(storageKey)!) as { fixedTargets: string[] })
        .fixedTargets;
    },
    key,
  );
  expect(pending).toEqual([]);
  await waitIdle(page);
  await expect.poll(async () => (await saved(page))!.fixedTargets).toEqual(['requests']);
  await expect(show(page)).not.toBeChecked();

  // Phase B: re-seed revoked fixedTargets with Show question on, install an abort-ignoring fetch
  // wrapper via init script before reloading v2-all so ALL THREE host payloads (meta, tag-urgent,
  // fixed-index) are held in-flight, switch to Restricted, then release the late v2-all responses.
  await page.addInitScript(() => {
    if (sessionStorage.getItem('__holdV2AllHost') !== '1') {
      return;
    }
    const origFetch = window.fetch.bind(window);
    const held: { url: string; release: () => void }[] = [];
    (window as unknown as { __heldOverlay?: typeof held }).__heldOverlay = held;
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/assets/overlay-regions/v2-all/host/')) {
        const fetched = origFetch(url, {
          ...(init?.headers ? { headers: init.headers } : {}),
          cache: 'no-store',
        });
        return new Promise<Response>((resolve, reject) => {
          held.push({
            url,
            release: () => {
              void fetched.then(resolve, reject);
            },
          });
        });
      }
      return origFetch(input, init);
    };
  });
  await page.evaluate((storageKey) => {
    sessionStorage.setItem('__holdV2AllHost', '1');
    const record = JSON.parse(localStorage.getItem(storageKey)!) as Record<string, unknown>;
    record.fixedTargets = ['audit', 'requests', 'returns'];
    record.source = { kind: 'group', groupId: 'tag-urgent' };
    record.enabled = true;
    localStorage.setItem(storageKey, JSON.stringify(record));
  }, key);
  await openApp(page, query.replace('edition=v1', 'edition=v2'));
  // Wait deterministically until v2-all meta + tag-urgent + fixed-index requests are actually in-flight.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const urls =
          (window as unknown as { __heldOverlay?: { url: string }[] }).__heldOverlay?.map(
            (h) => h.url,
          ) ?? [];
        return (
          urls.some((u) => u.endsWith('/host/meta.json')) &&
          urls.some((u) => u.endsWith('/host/groups/tag-urgent.json')) &&
          urls.some((u) => u.endsWith('/host/fixed-index.json'))
        );
      }),
    )
    .toBe(true);

  // Switch to Restricted while all three v2-all host payloads are pending, wait for v2-restricted
  // to scrub fixedTargets, then release those abort-ignoring responses AFTER v2-restricted mounted!
  await button(page, 'Restricted').click();
  await waitIdle(page);
  await waitHostReady(page);
  await expect.poll(async () => (await saved(page))!.fixedTargets).toEqual(['requests']);
  const releasedCount = await page.evaluate(async () => {
    const held =
      (window as unknown as { __heldOverlay?: { release: () => void }[] }).__heldOverlay ?? [];
    for (const item of held) {
      item.release();
    }
    await new Promise((r) => setTimeout(r, 50));
    return held.length;
  });
  expect(releasedCount).toBeGreaterThanOrEqual(3);
  await waitIdle(page);

  // Finance and returns/audit are completely gone from counts, badges, Details, ARIA, highlights, and localStorage.
  await expect(badge(page, 'finance')).toHaveCount(0);
  await expect(badge(page, 'orders')).toHaveText('2');
  await expect(badge(page, 'warehouse')).toHaveText('20+');
  await expect(page.locator('.question-tools')).not.toContainText('Finance');
  await expect(page.locator('.question-tools')).not.toContainText('returns');
  await expect(page.locator('.question-tools')).not.toContainText('audit');
  expect((await saved(page))!.fixedTargets).toEqual(['requests']);
  const hl = await page.evaluate(() => window.appTrace.engine!.highlightedTargetIds);
  expect(hl).not.toContain('returns');
  expect(hl).not.toContain('audit');

  // Open Details dialog and verify Finance, returns, and audit are absent from Details and ARIA tree.
  await page.locator('.question-card button').click();
  const dialog = page.locator('dialog.question-details');
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toContainText('Finance');
  await expect(dialog).not.toContainText('returns');
  await expect(dialog).not.toContainText('audit');
  await dialog.getByRole('button', { name: 'Close' }).click();
  // Frame the full v2-restricted campus, focus the map surface, and traverse every visible ARIA
  // treeitem via keyboard, inspecting aria-label (where accessibility.ts publishes names) plus
  // engine.interaction.getTarget for revoked IDs.
  await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    const view = engine.getPresentedCamera()!;
    const root = engine.getPresentedContainers(view.frameId)!.find((c) => c.parentId === null)!;
    engine.fitBounds(root.bounds, { paddingCss: 8, durationMs: 0 });
  });
  await waitIdle(page);
  const surface = page.getByRole('application');
  await surface.focus();
  await page.keyboard.press('Home');
  await waitIdle(page);
  const visitedAriaLabels: string[] = [];
  for (let i = 0; i < 16; i++) {
    const label = await page.evaluate(() => {
      const app = document.querySelector<HTMLElement>('[role="application"]')!;
      const activeId = app.getAttribute('aria-activedescendant');
      const active = activeId ? document.getElementById(activeId) : null;
      return active?.getAttribute('aria-label') ?? '';
    });
    if (!label || visitedAriaLabels.includes(label)) {
      break;
    }
    visitedAriaLabels.push(label);
    await page.keyboard.press(']');
    await waitIdle(page);
  }
  expect(visitedAriaLabels.length).toBeGreaterThanOrEqual(7);
  expect(visitedAriaLabels.some((l) => /orders/i.test(l))).toBe(true);
  expect(visitedAriaLabels.some((l) => /warehouse/i.test(l))).toBe(true);
  expect(visitedAriaLabels.some((l) => /archive/i.test(l))).toBe(true);
  for (const label of visitedAriaLabels) {
    expect(label).not.toMatch(/finance|returns|audit/i);
  }
  const revokedTargets = await page.evaluate(() => {
    const interaction = window.appTrace.engine!.interaction;
    return {
      finance: interaction.getTarget('finance'),
      returns: interaction.getTarget('returns'),
      audit: interaction.getTarget('audit'),
    };
  });
  expect(revokedTargets).toEqual({ finance: null, returns: null, audit: null });

  // Verify scrubbing ALSO occurs when opening v2-restricted directly with enabled=false & source=group!
  await page.evaluate((storageKey) => {
    const record = JSON.parse(localStorage.getItem(storageKey)!) as Record<string, unknown>;
    record.fixedTargets = ['audit', 'requests', 'returns'];
    record.source = { kind: 'group', groupId: 'tag-urgent' };
    record.enabled = false;
    localStorage.setItem(storageKey, JSON.stringify(record));
  }, key);
  await page.reload();
  await waitIdle(page);
  await expect(show(page)).not.toBeChecked();
  await expect.poll(async () => (await saved(page))!.fixedTargets).toEqual(['requests']);
});

test('full revocation synchronously clears UI, highlights, ARIA and fixedTargets without DOM focus and survives context restore', async ({
  page,
}) => {
  allowAbortedOverlayRequests(page);
  await enableOrdersFixed(page);
  const reqPt = await nodeCenter(page, 'requests');
  await page.mouse.click(reqPt.x, reqPt.y);
  await waitIdle(page);
  await button(page, '+ requests').click();
  await waitHostReady(page);
  await expect.poll(async () => (await saved(page))!.fixedTargets).toEqual(['requests']);
  // Ensure map has a live focused target before dropping DOM focus to document.body.
  await page.evaluate(() => window.appTrace.engine!.interaction.setFocus('requests'));
  await waitIdle(page);
  expect((await frame(page)).focusedId).toBe('requests');

  // Trigger Revoke access programmatically with document.activeElement === document.body
  // (without Playwright .click() focusing the button first).
  const afterRevoke = await button(page, 'Revoke access').evaluate(
    (revoke: HTMLButtonElement, storageKey) => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      const before = document.activeElement?.tagName;
      revoke.click();
      const engine = window.appTrace.engine!;
      return {
        before,
        camera: engine.getPresentedCamera(),
        highlights: engine.highlightedTargetIds,
        selection: engine.interaction.selection,
        focusedId: engine.interaction.focusedId,
        overlay: document.querySelectorAll('.question-layer,.question-tools,.question-live').length,
        aria: document.querySelectorAll('[aria-activedescendant],[role="treeitem"]').length,
        fixed: (JSON.parse(localStorage.getItem(storageKey)!) as { fixedTargets: string[] })
          .fixedTargets,
      };
    },
    key,
  );
  expect(afterRevoke).toEqual({
    before: 'BODY',
    camera: null,
    highlights: [],
    selection: [],
    focusedId: null,
    overlay: 0,
    aria: 0,
    fixed: [],
  });
  await expect(show(page)).toHaveCount(0);

  // WebGL context loss & restore while revoked must keep HUD at MAP UNAVAILABLE.
  const ext = await page.evaluateHandle(() =>
    [...window.appTrace.contexts][0]!.getExtension('WEBGL_lose_context')!,
  );
  await ext.evaluate((gl) => gl.loseContext());
  await ext.evaluate((gl) => gl.restoreContext());
  await expectContextLoss(page);
  await expect(page.getByRole('button', { name: 'Performance and state' })).toContainText(
    'MAP UNAVAILABLE',
  );

  const reads: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/assets/overlay-regions/')) {
      reads.push(req.url());
    }
  });
  await button(page, 'Tight').click();
  await expect(button(page, 'Tight')).toHaveAttribute('aria-pressed', 'true');
  await button(page, 'V2').click();
  await expect(button(page, 'V2')).toHaveAttribute('aria-pressed', 'true');
  await page.evaluate(() => {
    const next = new URL(location.href);
    next.searchParams.set('cache', 'default');
    history.replaceState(null, '', next);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(button(page, 'Tight')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByRole('button', { name: 'Performance and state' })).toContainText(
    'MAP UNAVAILABLE',
  );
  await expect(show(page)).toHaveCount(0);
  expect(reads).toEqual([]);

  // Restore access cleanly reopens the preset.
  await button(page, 'Restore access').click();
  await waitIdle(page);
  await expect(show(page)).toBeVisible();
});

test('persists card placement, orientation, size, external link action and column across reload, and suspends across real benchmark frames', async ({
  page,
}) => {
  await enable(page);
  await button(page, 'Center').click();
  await page
    .locator('.question-tools')
    .getByRole('button', { name: 'Isometric', exact: true })
    .click();
  await button(page, 'Icon').click();
  await button(page, 'External link ↗').click();
  await button(page, 'Column').click();
  const cardLink = page.locator('.question-card a');
  await expect(cardLink).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(cardLink).toHaveAttribute('target', '_blank');

  // Reload preserves all durable card settings while keeping Show lines ephemeral.
  await page.reload();
  await waitIdle(page);
  await waitHostReady(page);
  const persisted = (await saved(page))!;
  expect(persisted.placement.kind).toBe('map');
  expect(persisted.orientation).toBe('isometric');
  expect(persisted.size).toBe('icon');
  expect(persisted.action).toBe('external');
  expect(persisted.column).toBe(true);
  await expect(lines(page)).not.toBeChecked();
  await expect(page.locator('.question-card a')).toHaveAttribute('rel', 'noopener noreferrer');

  // The cancel control appears before the benchmark module has even loaded.
  const cancelBtn = page.getByRole('button', { name: 'Cancel' });
  await button(page, 'Run benchmark').click();
  await page.waitForFunction(() => window.appTrace.frames.at(-1)?.stats.visibleInstances === 101);
  await button(page, 'Performance and state').focus();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  await expect(cancelBtn).toBeVisible();
  await expect(page.locator('.question-layer')).toHaveCount(0);
  await cancelBtn.click();
  await waitIdle(page);
  await waitHostReady(page);
  await expect(marker(page)).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine!.highlightedTargetIds.length))
    .toBe(48);
});

test('keeps live status mounted across drawer switches, supports denied storage, and suspends across benchmark', async ({
  page,
}) => {
  await enable(page);
  const columnBtn = button(page, 'Column');
  await expect(columnBtn).not.toHaveAttribute('aria-pressed');
  await expect(columnBtn).not.toHaveAttribute('data-active');
  await columnBtn.click();
  const returnBtn = button(page, 'Return');
  await expect(returnBtn).toHaveAttribute('data-active', 'true');
  await returnBtn.click();

  const sameLiveNode = await page.evaluateHandle(() => document.querySelector('.question-live')!);
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new Error('Full');
    };
  });
  await button(page, 'Center').click();
  await expect(page.locator('.question-live[role="status"]')).toHaveText('Placed at the center.');
  await expect(page.locator('.question-live [role="alert"]')).toHaveCount(0);
  await expect(page.locator('.question-message [role="alert"]')).toBeVisible();
  await button(page, 'Close panel').click();
  expect(
    await sameLiveNode.evaluate((node) => node === document.querySelector('.question-live')),
  ).toBe(true);

  await button(page, 'Controls').click();
  await button(page, 'Run benchmark').evaluate((run: HTMLButtonElement) => {
    run.click();
    document.hasFocus = () => false;
  });
  await expect(page.getByText(/Benchmark tab is not active/)).toBeVisible();
  await page.evaluate(() => Reflect.deleteProperty(document, 'hasFocus'));
  await waitIdle(page);
  await expect(marker(page)).toBeVisible();
});

test('production HTML and JS bundles leak zero dataset region or node names', async () => {
  const privateNames =
    /\b(Finance|Warehouse|Archive|Orders|warranty|bay-01)\b|['"`](returns|audit)['"`]/;
  const html = await readFile('dist/index.html', 'utf8');
  expect(html).not.toMatch(privateNames);
  expect(html).not.toContain('shared-corridors.question');
  const assets = await readdir('dist/assets');
  for (const name of assets) {
    if (!name.endsWith('.js') && !name.endsWith('.mjs')) {
      continue;
    }
    const content = await readFile(join('dist/assets', name), 'utf8');
    expect(content, name).not.toMatch(privateNames);
    expect(content, name).not.toContain('shared-corridors.question');
  }
});

// Profile A: 2-level 256-node Workbench map measurements in plan and isometric (A1..A5).
for (const mode of ['plan', 'isometric'] as const) {
  test(`history restores the original ${mode} overlay framing from outside the map`, async ({
    page,
  }) => {
    const network = countOverlayNetwork(page);
    await enable(page, query.replace('mode=plan', 'mode=' + mode));
    const pose = () =>
      page.evaluate(() => {
        const engine = window.appTrace.engine!;
        const { centerU, centerV, zoom, mode, frameId } = engine.getPresentedCamera()!;
        return {
          centerU,
          centerV,
          zoom,
          mode,
          visible: engine.getPresentedContainers(frameId)!.length,
        };
      });
    const initial = await pose();
    expect(initial.visible).toBe(5);
    expect(network.parts).toHaveLength(1);
    await page.evaluate(() => history.pushState(null, '', location.href));
    await page
      .getByRole('group', { name: 'Projection', exact: true })
      .getByRole('button', { name: mode === 'plan' ? 'Isometric' : 'Plan' })
      .click();
    await waitIdle(page);
    await page.evaluate(() => window.appTrace.engine!.panBy(5000, 0));
    await waitIdle(page);
    expect((await pose()).visible).toBe(0);
    await page.goBack();
    await expect.poll(async () => (await frame(page)).stats.viewMode).toBe(mode);
    await waitIdle(page);
    expect(await pose()).toEqual(initial);
    expect(network.parts).toHaveLength(1);
  });

  test(`Profile A (256-node overlay-regions): ${mode} (A1..A5)`, async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    const net = countOverlayNetwork(page);
    const readDetailMetrics = () =>
      page.evaluate(() => {
        const stats = window.appTrace.engine!.getStats();
        const detail = stats.pyramid?.state === 'ready' ? stats.pyramid.detail : null;
        return {
          cpuFramePrepMs: stats.cpuFramePrepMs,
          requiredInstances: stats.requiredInstances,
          residentBytes: detail?.residentBytes ?? 0,
          residentRecords: detail?.residentRecords ?? 0,
          evictions: detail?.evictions ?? 0,
        };
      });

    // --- A1: Initial fitBounds overview of 48 targets ---
    const tA1 = Date.now();
    await openApp(
      page,
      `scene=overlay-regions&edition=v1&access=all&cache=default&mode=${mode}&motion=reduce&drawer=controls`,
    );
    await show(page).check();
    await waitHostReady(page);
    const matches = await matchSelect(page)
      .locator('option')
      .evaluateAll((options) =>
        options.map((option) => (option as HTMLOptionElement).value).sort(),
      );
    expect(new Set(matches).size).toBe(48);
    const active = () =>
      page.evaluate(() => [...window.appTrace.engine!.highlightedTargetIds].sort());
    expect(await active()).toEqual(matches);
    // Close the right-side Controls drawer so isometric Finance is unobstructed by chrome.
    await button(page, 'Close panel').click();
    await waitIdle(page);
    await net.flush();
    const a1WallMs = Date.now() - tA1;
    const a1Parts = net.parts.length;
    const a1Bytes = net.partBytes;
    const a1Locates = net.locates.length;
    const a1Frame = await frame(page);
    const a1Metrics = await readDetailMetrics();
    expect(a1Parts).toBe(1);
    expect(a1Bytes).toBeGreaterThan(0);
    expect(a1Locates).toBe(0);
    expect(a1Frame.selection).toEqual([]);
    expect(a1Frame.focusedId).toBeNull();
    expect(a1Metrics.requiredInstances).toBeNull();
    expect(await links(page)).toEqual([]);
    await expect(badge(page, 'orders')).toHaveText('3');
    await expect(badge(page, 'finance')).toHaveText('14');
    await expect(badge(page, 'warehouse')).toHaveText('20+');
    await expect(badge(page, 'archive')).toHaveCount(0);

    // --- A2: Cold open of warehouse region via its badge (+1 part, zero neighbor parts) ---
    const beforeA2Parts = net.parts.length;
    const beforeA2Bytes = net.partBytes;
    const tA2 = Date.now();
    await badge(page, 'warehouse').click();
    await expect(page.locator('.question-message')).toHaveText('Opened Warehouse.');
    await waitIdle(page);
    await net.flush();
    const a2WallMs = Date.now() - tA2;
    const a2PartsDelta = net.parts.length - beforeA2Parts;
    const a2BytesDelta = net.partBytes - beforeA2Bytes;
    const a2Metrics = await readDetailMetrics();
    const warehouseState = await page.evaluate(() => {
      const engine = window.appTrace.engine!;
      const view = engine.getPresentedCamera();
      const target = view ? engine.getPresentedTarget(view.frameId, 'warehouse') : null;
      return target?.kind === 'container' ? target.state : null;
    });
    expect(a2PartsDelta).toBe(1);
    expect(a2BytesDelta).toBeGreaterThan(0);
    expect(warehouseState).toBe('open');
    expect(await active()).toEqual(matches);
    const exact = await page.evaluate(() => {
      const engine = window.appTrace.engine!;
      const view = engine.getPresentedCamera()!;
      return engine
        .queryPresentedObjects(view.frameId, {
          x: 0,
          y: 0,
          width: view.widthCss,
          height: view.heightCss,
        })!
        .filter(
          (obj) => obj.representation === 'exact' && engine.highlightedTargetIds.includes(obj.id),
        )
        .map((obj) => obj.id)
        .sort();
    });
    expect(exact).toEqual(
      Array.from({ length: 31 }, (_, i) => 'bay-' + String(i + 1).padStart(2, '0')),
    );
    expect(a2Metrics.requiredInstances).toBeNull();
    await expect(badge(page, 'warehouse')).toHaveCount(0);
    expect((await frame(page)).selection).toEqual([]);

    await button(page, 'Controls').click();
    const warehouse = page.locator('.question-tools [data-container-id="warehouse"]');
    await expect(warehouse).toHaveText('Warehouse · 31');
    await expect(warehouse).toHaveAccessibleName('Warehouse: 31 matches, open region');
    await button(page, 'All regions').click();
    await expect(warehouse).toHaveText('Warehouse · 20+');

    // --- A3: Clean reload -> cold focus of 1 match (bay-01) ---
    net.parts.length = 0;
    net.partBytes = 0;
    net.locates.length = 0;
    await page.reload();
    await waitIdle(page);
    if ((await button(page, 'Controls').getAttribute('aria-expanded')) !== 'true') {
      await button(page, 'Controls').click();
    }
    await waitHostReady(page);
    await net.flush();
    const a3StartParts = net.parts.length;
    const a3StartBytes = net.partBytes;
    const a3StartLocates = net.locates.length;
    const tA3 = Date.now();
    await matchSelect(page).selectOption('bay-01');
    await button(page, 'Focus match ↗').click();
    await expect(page.locator('.question-message')).toHaveText('Focused bay-01.');
    await waitIdle(page);
    await net.flush();
    const a3WallMs = Date.now() - tA3;
    const a3PartsDelta = net.parts.length - a3StartParts;
    const a3BytesDelta = net.partBytes - a3StartBytes;
    const a3LocatesDelta = net.locates.length - a3StartLocates;
    const a3Metrics = await readDetailMetrics();
    expect(a3LocatesDelta).toBeLessThanOrEqual(1);
    expect(a3PartsDelta).toBe(1);
    expect(a3BytesDelta).toBeGreaterThan(0);
    expect(await links(page)).toEqual(['bay-01']);
    expect((await frame(page)).selection).toEqual([]);

    // --- A4: Warm repeat focus of bay-01 from overview (zero parts & zero locates delta) ---
    await page.evaluate(() => {
      const engine = window.appTrace.engine!;
      const view = engine.getPresentedCamera()!;
      const root = engine.getPresentedContainers(view.frameId)!.find((c) => c.parentId === null)!;
      engine.fitBounds(root.bounds, { paddingCss: 8, durationMs: 0 });
    });
    await waitIdle(page);
    await net.flush();
    if ((await button(page, 'Controls').getAttribute('aria-expanded')) !== 'true') {
      await button(page, 'Controls').click();
    }
    const a4StartParts = net.parts.length;
    const a4StartBytes = net.partBytes;
    const a4StartLocates = net.locates.length;
    const tA4 = Date.now();
    await button(page, 'Focus match ↗').click();
    await expect(page.locator('.question-message')).toHaveText('Focused bay-01.');
    await waitIdle(page);
    await net.flush();
    const a4WallMs = Date.now() - tA4;
    const a4PartsDelta = net.parts.length - a4StartParts;
    const a4BytesDelta = net.partBytes - a4StartBytes;
    const a4LocatesDelta = net.locates.length - a4StartLocates;
    const a4Metrics = await readDetailMetrics();
    expect(a4PartsDelta).toBe(0);
    expect(a4BytesDelta).toBe(0);
    expect(a4LocatesDelta).toBe(0);
    expect(await links(page)).toEqual(['bay-01']);
    expect((await frame(page)).selection).toEqual([]);

    // --- A5: Normal LRU eviction under cache=tight preserving fixedTargets and group counts ---
    // Seed saved fixedTargets before cache=tight eviction to prove fixed associations survive LRU eviction.
    await page.evaluate((storageKey) => {
      const record = JSON.parse(localStorage.getItem(storageKey)!) as Record<string, unknown>;
      record.fixedTargets = ['audit', 'bay-01', 'requests'];
      localStorage.setItem(storageKey, JSON.stringify(record));
    }, key);
    await openApp(
      page,
      `scene=overlay-regions&edition=v1&access=all&cache=tight&mode=${mode}&motion=reduce&drawer=controls`,
    );
    await waitHostReady(page);
    const tightCache = await page.evaluate(() => {
      const el = document.getElementById('overlay-regions-root')!;
      const desc = JSON.parse(el.textContent) as {
        variants: Record<string, { tightCache: { maxBytes: number; maxRecords: number } }>;
      };
      return desc.variants['v1-all']!.tightCache;
    });
    const tA5 = Date.now();
    await matchSelect(page).selectOption('requests');
    await button(page, 'Focus match ↗').click();
    await expect(page.locator('.question-message')).toHaveText('Focused requests.');
    await waitIdle(page);
    expect(await links(page)).toEqual(['requests']);

    const ordersResident = () =>
      page.evaluate(() => !!window.appTrace.engine!.interaction.getTarget('requests'));
    const counts = page.locator('.question-tools [data-container-id]');
    const expectedCounts = ['Orders · 3', 'Finance · 14', 'Warehouse · 20+', 'Archive · 0'];
    await expect(counts).toHaveText(expectedCounts);
    await matchSelect(page).selectOption('audit');
    await button(page, 'Focus match ↗').click();
    await expect(page.locator('.question-message')).toHaveText('Focused audit.');
    await waitIdle(page);
    expect(await ordersResident()).toBe(true);

    await matchSelect(page).selectOption('bay-01');
    await button(page, 'Focus match ↗').click();
    await expect(page.locator('.question-message')).toHaveText('Focused bay-01.');
    await waitIdle(page);

    const a5MidMetrics = await readDetailMetrics();
    expect(a5MidMetrics.evictions).toBeGreaterThan(0);
    expect(a5MidMetrics.residentBytes).toBeLessThanOrEqual(tightCache.maxBytes);
    expect(a5MidMetrics.residentRecords).toBeLessThanOrEqual(tightCache.maxRecords);
    // The line tracks focus. Check residency separately to prove eviction.
    expect(await ordersResident()).toBe(false);
    expect(await links(page)).toEqual(['bay-01']);
    expect(await active()).toEqual(matches);
    await expect(counts).toHaveText(expectedCounts);
    expect((await saved(page))!.fixedTargets).toEqual(['audit', 'bay-01', 'requests']);

    // Return to evicted 'requests' reloads only orders part (+1 part).
    await net.flush();
    const beforeReturn = net.parts.length;
    const beforeReturnBytes = net.partBytes;
    await matchSelect(page).selectOption('requests');
    await button(page, 'Focus match ↗').click();
    await expect(page.locator('.question-message')).toHaveText('Focused requests.');
    await waitIdle(page);
    await net.flush();
    const a5ReturnParts = net.parts.length - beforeReturn;
    const a5ReturnBytes = net.partBytes - beforeReturnBytes;
    const a5WallMs = Date.now() - tA5;
    const a5EndMetrics = await readDetailMetrics();
    expect(a5ReturnParts).toBe(1);
    expect(net.parts[beforeReturn]).toBe('/assets/overlay-regions/v1-all/1.bin');
    expect(await ordersResident()).toBe(true);
    expect(await active()).toEqual(matches);
    await expect(counts).toHaveText(expectedCounts);
    expect(a5ReturnBytes).toBeGreaterThan(0);
    expect(a5EndMetrics.residentBytes).toBeLessThanOrEqual(tightCache.maxBytes);
    expect(a5EndMetrics.residentRecords).toBeLessThanOrEqual(tightCache.maxRecords);
    expect((await saved(page))!.fixedTargets).toEqual(['audit', 'bay-01', 'requests']);
    expect(await links(page)).toEqual(['requests']);
    expect((await frame(page)).selection).toEqual([]);

    // Verify strict IDLE 0 FPS.
    const idleCheck = await page.evaluate(async () => {
      const read = () => ({
        frameId: window.appTrace.engine!.getStats().frameId,
        idle: window.appTrace.engine!.getStats().idle,
        requests: window.appTrace.requests,
      });
      const before = read();
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { before, after: read() };
    });
    expect(idleCheck.before.idle).toBe(true);
    expect(idleCheck.after).toEqual(idleCheck.before);

    const report = {
      profile: 'A',
      mode,
      tightCache,
      a1: {
        wallMs: a1WallMs,
        cpuFramePrepMs: a1Metrics.cpuFramePrepMs,
        partsLoaded: a1Parts,
        bytesLoaded: a1Bytes,
        locates: a1Locates,
        residentBytes: a1Metrics.residentBytes,
        residentRecords: a1Metrics.residentRecords,
      },
      a2: {
        wallMs: a2WallMs,
        cpuFramePrepMs: a2Metrics.cpuFramePrepMs,
        partsDelta: a2PartsDelta,
        bytesDelta: a2BytesDelta,
        residentBytes: a2Metrics.residentBytes,
        residentRecords: a2Metrics.residentRecords,
      },
      a3: {
        wallMs: a3WallMs,
        cpuFramePrepMs: a3Metrics.cpuFramePrepMs,
        partsDelta: a3PartsDelta,
        bytesDelta: a3BytesDelta,
        locatesDelta: a3LocatesDelta,
        residentBytes: a3Metrics.residentBytes,
        residentRecords: a3Metrics.residentRecords,
      },
      a4: {
        wallMs: a4WallMs,
        cpuFramePrepMs: a4Metrics.cpuFramePrepMs,
        partsDelta: a4PartsDelta,
        bytesDelta: a4BytesDelta,
        locatesDelta: a4LocatesDelta,
        residentBytes: a4Metrics.residentBytes,
        residentRecords: a4Metrics.residentRecords,
      },
      a5: {
        wallMs: a5WallMs,
        cpuFramePrepMs: a5EndMetrics.cpuFramePrepMs,
        evictions: a5MidMetrics.evictions,
        returnPartsDelta: a5ReturnParts,
        returnBytesDelta: a5ReturnBytes,
        residentBytes: a5EndMetrics.residentBytes,
        residentRecords: a5EndMetrics.residentRecords,
      },
    };
    await writeFile(
      testInfo.outputPath(`overlay-targets-profile-a-${mode}.json`),
      JSON.stringify(report, null, 2) + '\n',
    );
  });
}

async function reloadWithFixed(page: Page, ids: string[], fixed = false) {
  await page.evaluate(
    ({ key, ids, fixed }) => {
      const record = JSON.parse(localStorage.getItem(key)!) as Record<string, unknown>;
      record.fixedTargets = ids;
      if (fixed) {
        record.source = { kind: 'fixed' };
      }
      localStorage.setItem(key, JSON.stringify(record));
    },
    { key, ids, fixed },
  );
  await page.reload();
  await waitIdle(page);
}

test('filters matches for empty regions and large fixed sets without editing membership', async ({
  page,
}) => {
  await enable(page);
  await setTargetSet(page, 'group:tag-review');
  await openRegion(page, 'archive');
  await expect(page.getByText('No matches in this region.')).toBeVisible();
  await expect(button(page, 'Focus audit')).toHaveCount(0);
  await button(page, 'All regions').click();
  await expect(button(page, 'Focus audit')).toBeVisible();
  const ids = ['audit', 'bay-01', 'bay-02', 'delivery', 'order-05', 'requests', 'returns'];
  await reloadWithFixed(page, ids, true);
  await badge(page, 'orders').click();
  await expect(matchSelect(page)).toHaveValue('delivery');
  await expect(matchSelect(page).locator('option')).toHaveCount(4);
  await button(page, 'All regions').click();
  await expect(matchSelect(page).locator('option')).toHaveCount(7);
  expect((await saved(page))!.fixedTargets).toEqual(ids);
});

test('withholds unverified IDs across a failed restricted read and saves only verified IDs on retry', async ({
  page,
}) => {
  allowAbortedOverlayRequests(page);
  await enable(page, query.replace('edition=v1', 'edition=v2'));
  await reloadWithFixed(page, ['audit', 'requests', 'returns']);
  await expect(page.locator('.question-summary')).toContainText('48 matches');
  await page.route(
    '**/v2-restricted/host/fixed-index.json',
    async (route) => route.fulfill({ json: {} }),
    { times: 1 },
  );
  await button(page, 'Restricted').click();
  await expect(page.getByRole('alert')).toHaveText('Target data unavailable.');
  await expect(page.locator('.question-summary')).toHaveCount(0);
  expect(await page.evaluate(() => window.appTrace.engine!.highlightedTargetIds)).toEqual([]);
  await show(page).uncheck();
  expect((await saved(page))!.fixedTargets).toEqual([]);
  await show(page).check();
  await expect(page.locator('.question-summary')).toContainText('33 matches');
  expect((await saved(page))!.fixedTargets).toEqual(['requests']);
});

test('retries a failed index when linking the current selection from a group', async ({ page }) => {
  await enable(page);
  await page.route('**/host/fixed-index.json', async (route) => route.fulfill({ json: {} }), {
    times: 1,
  });
  await reloadWithFixed(page, ['requests']);
  await expect(page.getByRole('alert')).toHaveText('Target data unavailable.');
  await page.evaluate(async () => {
    await window.appTrace.engine!.pyramid!.reveal('returns');
  });
  await waitIdle(page);
  const point = await nodeCenter(page, 'returns');
  await page.mouse.click(point.x, point.y);
  await waitIdle(page);
  await button(page, '+ returns').click();
  await expect(button(page, 'Focus returns')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await waitHostReady(page);
});

for (const mode of ['plan', 'isometric']) {
  test('retires open Details when an idle map is cleared in ' + mode, async ({ page }) => {
    await enable(page, query.replace('mode=plan', 'mode=' + mode));
    await button(page, 'Check deadlines · Details').click();
    await expect(page.getByRole('dialog').locator('[data-target-id]')).toHaveCount(48);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    await page.waitForFunction(() => window.appTrace.engine!.getStats().idle);
    await page.evaluate(() => window.appTrace.engine!.setScene(null));
    await expect(page.locator('dialog,.question-layer,.question-tools,.question-live')).toHaveCount(
      0,
    );
    await expect(button(page, 'Performance and state')).toContainText('MAP UNAVAILABLE');
    await expect(button(page, 'Run benchmark')).toBeDisabled();
  });
}

for (const [path, action] of [
  ['/host/groups/tag-review.json', 'external clear'],
  ['/host/groups/tag-review.json', 'full revocation'],
  ['/location/bay-01.json', 'full revocation'],
  ['.bin', 'full revocation'],
] as const) {
  test('drops a late ' + path + ' response after ' + action, async ({ page }) => {
    await enable(page);
    const held = await page.evaluateHandle((suffix) => {
      const read = window.fetch.bind(window);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let ready!: () => void;
      const received = new Promise<void>((resolve) => {
        ready = resolve;
      });
      window.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (!url.endsWith(suffix)) {
          return read(input, init);
        }
        window.fetch = read;
        // Deliver a real payload even if the request signal has since been aborted.
        const response = await read(url);
        await response.clone().arrayBuffer();
        ready();
        await gate;
        return response;
      };
      return { received, release };
    }, path);
    if (path.startsWith('/host/')) {
      await page.getByLabel('Target set').selectOption('group:tag-review');
    } else {
      await matchSelect(page).selectOption('bay-01');
      await button(page, 'Focus match ↗').click();
    }
    await held.evaluate((pending) => pending.received);
    const revoke = button(page, 'Revoke access');
    if (action === 'external clear') {
      await page.evaluate(() => window.appTrace.engine!.setScene(null));
    } else if (path === '.bin') {
      // Keep navigation pending through revocation, without a cancelling pointerdown.
      await revoke.evaluate((button: HTMLButtonElement) => button.click());
    } else {
      await revoke.click();
    }
    await expect(show(page)).toHaveCount(0);
    await held.evaluate(async (pending) => {
      pending.release();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await expect(page.getByRole('button', { name: 'Performance and state' })).toContainText(
      'MAP UNAVAILABLE',
    );
    await expect(
      page.locator('.question-tools,.question-live,.question-layer,[role=treeitem]'),
    ).toHaveCount(0);
    expect(
      await page.evaluate(() => {
        const engine = window.appTrace.engine!;
        return [
          engine.getPresentedCamera(),
          engine.highlightedTargetIds,
          engine.interaction.focusedId,
        ];
      }),
    ).toEqual([null, [], null]);
  });
}

async function clickOnAbort(
  page: Page,
  path: string,
  command: string,
  start: () => Promise<unknown>,
) {
  const started = await page.evaluateHandle(
    ({ path, command }) => {
      let ready!: () => void;
      const pending = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const read = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (!url.endsWith(path)) {
          return read(input, init);
        }
        window.fetch = read;
        return new Promise<Response>((_, reject) => {
          const signal = init!.signal!;
          signal.addEventListener(
            'abort',
            () => {
              const control = [...document.querySelectorAll('button')].find(
                (button) => button.textContent === command,
              )!;
              control.click();
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
          ready();
        });
      };
      return { pending };
    },
    { path, command },
  );
  await start();
  await started.evaluate(({ pending }) => pending);
}

function revokeOnGroupAbort(page: Page) {
  return clickOnAbort(page, '/host/groups/tag-review.json', 'Revoke access', () =>
    page.getByLabel('Target set').selectOption('group:tag-review'),
  );
}

for (const [command, count] of [
  ['V2', 48],
  ['Restricted', 34],
] as const) {
  test(`keeps ${command} opened during lookup cancellation when the old root aborts`, async ({
    page,
  }) => {
    await enable(page);
    await matchSelect(page).selectOption('bay-01');
    await clickOnAbort(page, '/location/bay-01.json', command, () =>
      button(page, 'Focus match ↗').click(),
    );
    // The lookup aborts before the outgoing root. Its listener opens a new map.
    await page.evaluate(() => window.appTrace.engine!.setScene(null));
    await expect(button(page, command)).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.question-summary')).toContainText(count + ' matches');
    await waitIdle(page);
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await page.evaluate(() => window.appTrace.engine!.highlightedTargetIds.length)).toBe(
      count,
    );
  });
}

for (const [preset, target] of [
  ['placement', 'A'],
  ['shared-corridors', 'hall'],
  ['progressive-mixed', 'tower'],
] as const) {
  test(`revocation inside the outgoing group abort preserves ${preset}`, async ({ page }) => {
    await enable(page, query.replace('edition=v1', 'edition=v2'));
    await revokeOnGroupAbort(page);
    // The outgoing access decision must also clear IDs saved by another tab.
    await page.evaluate((storageKey) => {
      const record = JSON.parse(localStorage.getItem(storageKey)!) as Record<string, unknown>;
      localStorage.setItem(storageKey, JSON.stringify({ ...record, fixedTargets: ['returns'] }));
    }, key);
    await page.getByLabel('Scene preset').selectOption(preset);
    await expect(page.getByLabel('Scene preset')).toHaveValue(preset);
    await expect(button(page, 'Run benchmark')).toBeEnabled();
    await waitIdle(page);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(show(page)).toHaveCount(0);
    expect((await saved(page))!.fixedTargets).toEqual([]);
    expect(
      await page.evaluate((id) => {
        const engine = window.appTrace.engine!;
        return {
          target: engine.interaction.getTarget(id)?.id,
          placement: !!engine.placement,
          camera: !!engine.getPresentedCamera(),
          highlights: engine.highlightedTargetIds,
        };
      }, target),
    ).toEqual({ target, placement: preset === 'placement', camera: true, highlights: [] });
  });
}

for (const failure of [
  'placement',
  'edition',
  'descriptor',
  'detachment',
  'stale visit',
] as const) {
  test(`keeps access revoked after a failed ${failure}`, async ({ page }) => {
    await enable(page);
    const reads = countOverlayNetwork(page);
    if (failure === 'placement' || failure === 'edition') {
      await page.evaluate(() => {
        const engine = window.appTrace.engine!;
        const open = engine.setScene.bind(engine);
        engine.setScene = () => {
          engine.setScene = open;
          const revoke = [...document.querySelectorAll('button')].find(
            (button) => button.textContent === 'Revoke access',
          )!;
          revoke.click();
          throw new Error('Rejected map');
        };
      });
      if (failure === 'placement') {
        await page.getByLabel('Scene preset').selectOption('placement');
        await expect(page.getByRole('alert')).toContainText('Rejected map');
      } else {
        await button(page, 'V2').click();
      }
    } else {
      await revokeOnGroupAbort(page);
      if (failure === 'descriptor') {
        await page.evaluate(() => {
          const root = document.getElementById('overlay-regions-root')!;
          const descriptor = JSON.parse(root.textContent) as { variants: Record<string, unknown> };
          delete descriptor.variants['v2-all'];
          root.textContent = JSON.stringify(descriptor);
        });
        await button(page, 'V2').click();
      } else if (failure === 'stale visit') {
        // Dispatch in the same task so focus cannot retire the old map first.
        await button(page, 'V2').evaluate((next: HTMLButtonElement) => {
          window.appTrace.engine!.setScene(null);
          next.click();
        });
      } else {
        await button(page, 'Center').evaluate((center: HTMLButtonElement) => {
          window.appTrace.engine!.setScene(null);
          // Check ownership on focus before the command can be removed.
          center.focus();
        });
      }
    }
    await expect(page.getByLabel('Scene preset')).toHaveValue('overlay-regions');
    await expect(button(page, 'Revoke access')).toBeDisabled();
    await button(page, 'V1').click();
    await button(page, 'Tight').click();
    await expect(show(page)).toHaveCount(0);
    await expect(button(page, 'Restore access')).toBeEnabled();
    expect(
      await page.evaluate(() => {
        const engine = window.appTrace.engine!;
        return [engine.getPresentedCamera(), engine.highlightedTargetIds, engine.pyramid];
      }),
    ).toEqual([null, [], null]);
    expect(reads.parts).toEqual([]);
    expect(reads.host).toEqual([]);
    await button(page, 'Restore access').click();
    await expect(marker(page)).toBeVisible();
  });
}

test('revocation inside the outgoing group abort prevents the next edition from loading', async ({
  page,
}) => {
  await enable(page);
  await revokeOnGroupAbort(page);
  const requests: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/v2-all/')) {
      requests.push(req.url());
    }
  });
  await button(page, 'V2').click();
  await expect(button(page, 'V2')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Performance and state' })).toContainText(
    'MAP UNAVAILABLE',
  );
  await expect(button(page, 'Revoke access')).toBeDisabled();
  await expect(show(page)).toHaveCount(0);
  expect(requests).toEqual([]);
  await button(page, 'Restore access').click();
  await expect(page.locator('.question-summary')).toContainText('3 matches');
});

for (const focus of ['restored', 'cleared']) {
  test(`retries a failed leaf when opening its region again with focus ${focus}`, async ({
    page,
  }) => {
    allowAbortedOverlayRequests(page);
    await enable(page);
    let reads = 0;
    await page.route('**/v1-all/3.bin', async (route) => {
      if (++reads === 1) {
        return route.fulfill({ body: 'incomplete detail' });
      }
      return route.fallback();
    });
    const warehouse = badge(page, 'warehouse');
    if (focus === 'restored') {
      await page.evaluate(() => window.appTrace.engine!.interaction.setFocus('warehouse'));
      await waitIdle(page);
    }
    await warehouse.click();
    await expect(page.locator('.question-message')).toHaveText('Cannot open Warehouse here.');
    await waitIdle(page);
    expect((await frame(page)).focusedId).toBe(focus === 'restored' ? 'warehouse' : null);
    expect(reads).toBe(1);
    await warehouse.press('Enter');
    await expect(page.locator('.question-message')).toHaveText('Opened Warehouse.');
    await waitIdle(page);
    expect(reads).toBe(2);
    await expect(warehouse).toHaveCount(0);
  });
}

test('preserves fixed candidates when a late group contradicts the index', async ({ page }) => {
  allowAbortedOverlayRequests(page);
  await enable(page, query.replace('edition=v1', 'edition=v2'));
  await reloadWithFixed(page, ['requests']);
  await expect(page.locator('.question-summary')).toContainText('48 matches');
  const indexPath = '**/v2-restricted/host/fixed-index.json';
  await page.route(
    indexPath,
    async (route) => {
      const index = JSON.parse(
        await readFile('dist/assets/overlay-regions/v2-restricted/host/fixed-index.json', 'utf8'),
      ) as { entries: Record<string, unknown> };
      delete index.entries.requests;
      await route.fulfill({ json: index });
    },
    { times: 1 },
  );
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    '**/v2-restricted/host/groups/tag-urgent.json',
    async (route) => {
      await pending;
      await route.fallback();
    },
    { times: 1 },
  );
  const responses = Promise.all([
    page.waitForResponse('**/v2-restricted/host/meta.json'),
    page.waitForResponse(indexPath),
  ]);
  await button(page, 'Restricted').click();
  for (const response of await responses) {
    await response.finished();
  }
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  await expect(page.locator('.question-tools')).toContainText('Loading targets…');
  expect((await saved(page))!.fixedTargets).toEqual([]);
  release();
  await expect(page.getByRole('alert')).toHaveText('Inconsistent target data.');
  expect((await saved(page))!.fixedTargets).toEqual([]);
  await show(page).uncheck();
  await show(page).check();
  await expect(page.locator('.question-summary')).toContainText('33 matches');
  expect((await saved(page))!.fixedTargets).toEqual(['requests']);
});

test('withholds inconsistent regions until the question reloads matching host data', async ({
  page,
}) => {
  await enable(page);
  await show(page).uncheck();
  await page.route(
    '**/v1-all/host/meta.json',
    async (route) => {
      const meta = JSON.parse(
        await readFile('dist/assets/overlay-regions/v1-all/host/meta.json', 'utf8'),
      ) as {
        containerOrder: string[];
        containerLabels: Record<string, string>;
      };
      meta.containerOrder = meta.containerOrder.filter((id) => id !== 'warehouse');
      delete meta.containerLabels.warehouse;
      await route.fulfill({ json: meta });
    },
    { times: 1 },
  );
  await page.reload();
  await waitIdle(page);
  await show(page).check();
  await expect(page.getByRole('alert')).toHaveText('Inconsistent target data.');
  await expect(page.locator('.question-region-badge')).toHaveCount(0);
  expect(await page.evaluate(() => window.appTrace.engine!.highlightedTargetIds)).toEqual([]);
  await show(page).uncheck();
  await show(page).check();
  await expect(badge(page, 'warehouse')).toHaveText('20+');
});

test('requires a consistent region index before persisting a restricted selection', async ({
  page,
}) => {
  await enable(page, query.replace('edition=v1', 'edition=v2'));
  await reloadWithFixed(page, ['audit', 'requests', 'returns'], true);
  await expect(button(page, 'Focus requests')).toBeVisible();
  await show(page).uncheck();
  await page.route(
    '**/v2-restricted/host/fixed-index.json',
    async (route) => {
      const index = JSON.parse(
        await readFile('dist/assets/overlay-regions/v2-restricted/host/fixed-index.json', 'utf8'),
      ) as { entries: Record<string, unknown> };
      index.entries.audit = { containerId: 'finance', groups: ['tag-urgent'] };
      await route.fulfill({ json: index });
    },
    { times: 1 },
  );
  await button(page, 'Restricted').click();
  await expect(page.getByRole('alert')).toHaveText('Inconsistent target data.');
  expect((await saved(page))!.fixedTargets).toEqual([]);
  await show(page).check();
  await expect(button(page, 'Focus requests')).toBeVisible();
  expect((await saved(page))!.fixedTargets).toEqual(['requests']);
});
