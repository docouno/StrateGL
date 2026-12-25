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
  const stats = {
    parts: [] as string[],
    partBytes: 0,
    locates: [] as string[],
    host: [] as string[],
  };
  page.on('response', async (response) => {
    const pathname = new URL(response.url()).pathname;
    if (!pathname.startsWith('/assets/overlay-regions/')) {
      return;
    }
    if (pathname.endsWith('.bin')) {
      stats.parts.push(pathname);
      const body = await response.body().catch(() => null);
      if (body) {
        stats.partBytes += body.byteLength;
      }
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

  // Inspect Details for overlapping sets on 'returns' in v1: container: orders · sets: orders, #urgent, #review.
  await button(page, 'Check deadlines · Details').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-target-id="returns"]')).toHaveText(
    'returns — container: orders · sets: orders, #urgent, #review',
  );
  await page.keyboard.press('Escape');

  // Small set (#review = 3): no overview badges; opening Orders and enabling Show lines draws exact line to returns.
  await setTargetSet(page, 'group:tag-review');
  await expect(page.locator('.question-region-badge')).toHaveCount(0);
  await openRegion(page, 'orders');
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

test('partial revocation (v2-all -> v2-restricted) scrubs fixedTargets even when Show question is off and drops delayed responses', async ({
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

  // Hold a v2-all host request so switching to Restricted aborts it mid-flight.
  let releaseDelayed!: () => void;
  const delayed = new Promise<void>((resolve) => {
    releaseDelayed = resolve;
  });
  await page.route(
    'https://workbench.test/assets/overlay-regions/v2-all/host/groups/tag-urgent.json',
    async (route) => {
      await delayed;
      await route.fallback();
    },
  );
  await show(page).check();
  // While tag-urgent is still loading (fail-closed), switch to Restricted!
  await button(page, 'Restricted').click();
  releaseDelayed();
  await waitIdle(page);
  await waitHostReady(page);

  // Finance and returns/audit are completely gone from counts, badges, Details, highlights, and localStorage.
  await expect(badge(page, 'finance')).toHaveCount(0);
  await expect(badge(page, 'orders')).toHaveText('2');
  await expect(badge(page, 'warehouse')).toHaveText('20+');
  await expect(page.locator('.question-tools')).not.toContainText('Finance');
  await expect(page.locator('.question-tools')).not.toContainText('returns');
  expect((await saved(page))!.fixedTargets).toEqual(['requests']);
  expect(await page.evaluate(() => window.appTrace.engine!.highlightedTargetIds)).not.toContain(
    'returns',
  );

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

  // Drop DOM focus to document.body before revoking access.
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });
  await button(page, 'Revoke access').click();
  await expect(page.getByRole('button', { name: 'Performance and state' })).toContainText(
    'MAP UNAVAILABLE',
  );
  await expect(show(page)).toHaveCount(0);
  await expect(page.locator('.question-layer')).toHaveCount(0);
  await expect(page.locator('.question-live')).toHaveCount(0);
  expect((await saved(page))!.fixedTargets).toEqual([]);
  const afterRevoke = await page.evaluate(() => ({
    camera: window.appTrace.engine!.getPresentedCamera(),
    highlights: window.appTrace.engine!.highlightedTargetIds,
    selection: window.appTrace.engine!.interaction.selection,
    focusedId: window.appTrace.engine!.interaction.focusedId,
    activeDescendants: document.querySelectorAll('[aria-activedescendant]').length,
    treeItems: document.querySelectorAll('[role="treeitem"]').length,
  }));
  expect(afterRevoke).toEqual({
    camera: null,
    highlights: [],
    selection: [],
    focusedId: null,
    activeDescendants: 0,
    treeItems: 0,
  });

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

  // Restore access cleanly reopens the preset.
  await button(page, 'Restore access').click();
  await waitIdle(page);
  await expect(show(page)).toBeVisible();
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
  const html = await readFile('dist/index.html', 'utf8');
  expect(html).not.toContain('Finance');
  expect(html).not.toContain('"returns"');
  expect(html).not.toContain('shared-corridors.question');
  const assets = await readdir('dist/assets');
  for (const name of assets) {
    if (!name.endsWith('.js')) {
      continue;
    }
    const content = await readFile(join('dist/assets', name), 'utf8');
    expect(content, name).not.toContain('Finance');
    expect(content, name).not.toContain('"returns"');
    expect(content, name).not.toContain('shared-corridors.question');
  }
});

// Profile A: 2-level 256-node Workbench map measurements in plan and isometric (A1..A5).
for (const mode of ['plan', 'isometric'] as const) {
  test(`Profile A (256-node overlay-regions): ${mode} (A1..A5)`, async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    const net = countOverlayNetwork(page);

    // --- A1: Initial fitBounds overview of 48 targets ---
    const tA1 = Date.now();
    await openApp(
      page,
      `scene=overlay-regions&edition=v1&access=all&cache=default&mode=${mode}&motion=reduce&drawer=controls`,
    );
    await show(page).check();
    await waitHostReady(page);
    // Close the right-side Controls drawer so isometric Finance is unobstructed by chrome.
    await button(page, 'Close panel').click();
    await waitIdle(page);
    const a1WallMs = Date.now() - tA1;
    const a1Parts = net.parts.length;
    const a1Locates = net.locates.length;
    const a1Frame = await frame(page);
    expect(a1Parts).toBe(1);
    expect(a1Locates).toBe(0);
    expect(a1Frame.selection).toEqual([]);
    expect(a1Frame.focusedId).toBeNull();
    expect(await links(page)).toEqual([]);
    await expect(badge(page, 'orders')).toHaveText('3');
    await expect(badge(page, 'finance')).toHaveText('14');
    await expect(badge(page, 'warehouse')).toHaveText('20+');
    await expect(badge(page, 'archive')).toHaveCount(0);

    // --- A2: Cold open of warehouse region via its badge (+1 part, zero neighbor parts) ---
    const beforeA2Parts = net.parts.length;
    const tA2 = Date.now();
    await badge(page, 'warehouse').click();
    await expect(page.locator('.question-message')).toHaveText('Opened Warehouse.');
    await waitIdle(page);
    const a2WallMs = Date.now() - tA2;
    const a2PartsDelta = net.parts.length - beforeA2Parts;
    expect(a2PartsDelta).toBe(1);
    await expect(badge(page, 'warehouse')).toHaveCount(0);
    expect((await frame(page)).selection).toEqual([]);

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
    const a3StartParts = net.parts.length;
    const a3StartLocates = net.locates.length;
    const tA3 = Date.now();
    await matchSelect(page).selectOption('bay-01');
    await button(page, 'Focus match ↗').click();
    await expect(page.locator('.question-message')).toHaveText('Focused bay-01.');
    await waitIdle(page);
    const a3WallMs = Date.now() - tA3;
    const a3PartsDelta = net.parts.length - a3StartParts;
    const a3LocatesDelta = net.locates.length - a3StartLocates;
    expect(a3LocatesDelta).toBeLessThanOrEqual(1);
    expect(a3PartsDelta).toBe(1);
    expect(await links(page)).toEqual(['bay-01']);
    expect((await frame(page)).selection).toEqual([]);

    // --- A4: Warm repeat focus of bay-01 (zero parts & zero locates delta) ---
    const a4StartParts = net.parts.length;
    const a4StartLocates = net.locates.length;
    const tA4 = Date.now();
    if ((await button(page, 'Controls').getAttribute('aria-expanded')) !== 'true') {
      await button(page, 'Controls').click();
    }
    await button(page, 'Focus match ↗').click();
    await expect(page.locator('.question-message')).toHaveText('Focused bay-01.');
    await waitIdle(page);
    const a4WallMs = Date.now() - tA4;
    const a4PartsDelta = net.parts.length - a4StartParts;
    const a4LocatesDelta = net.locates.length - a4StartLocates;
    expect(a4PartsDelta).toBe(0);
    expect(a4LocatesDelta).toBe(0);
    expect((await frame(page)).selection).toEqual([]);

    // --- A5: Normal LRU eviction under cache=tight (orders -> finance -> warehouse -> return to requests) ---
    await openApp(
      page,
      `scene=overlay-regions&edition=v1&access=all&cache=tight&mode=${mode}&motion=reduce&drawer=controls`,
    );
    await waitHostReady(page);
    const tA5 = Date.now();
    await matchSelect(page).selectOption('requests');
    await button(page, 'Focus match ↗').click();
    await expect(page.locator('.question-message')).toHaveText('Focused requests.');
    await waitIdle(page);
    expect(await links(page)).toEqual(['requests']);

    await matchSelect(page).selectOption('audit');
    await button(page, 'Focus match ↗').click();
    await expect(page.locator('.question-message')).toHaveText('Focused audit.');
    await waitIdle(page);

    await matchSelect(page).selectOption('bay-01');
    await button(page, 'Focus match ↗').click();
    await expect(page.locator('.question-message')).toHaveText('Focused bay-01.');
    await waitIdle(page);

    const midStats = await page.evaluate(() => window.appTrace.engine!.getStats().pyramid);
    const evictions = midStats?.state === 'ready' ? midStats.detail.evictions : 0;
    expect(evictions).toBeGreaterThan(0);

    // Return to evicted 'requests' reloads only orders part (+1 part).
    const beforeReturn = net.parts.length;
    await matchSelect(page).selectOption('requests');
    await button(page, 'Focus match ↗').click();
    await expect(page.locator('.question-message')).toHaveText('Focused requests.');
    await waitIdle(page);
    const a5ReturnParts = net.parts.length - beforeReturn;
    const a5WallMs = Date.now() - tA5;
    expect(a5ReturnParts).toBe(1);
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
      a1: { wallMs: a1WallMs, partsLoaded: a1Parts, locates: a1Locates },
      a2: { wallMs: a2WallMs, partsDelta: a2PartsDelta },
      a3: { wallMs: a3WallMs, partsDelta: a3PartsDelta, locatesDelta: a3LocatesDelta },
      a4: { wallMs: a4WallMs, partsDelta: a4PartsDelta, locatesDelta: a4LocatesDelta },
      a5: { wallMs: a5WallMs, evictions, returnPartsDelta: a5ReturnParts },
    };
    await writeFile(
      testInfo.outputPath(`overlay-targets-profile-a-${mode}.json`),
      JSON.stringify(report, null, 2) + '\n',
    );
  });
}
