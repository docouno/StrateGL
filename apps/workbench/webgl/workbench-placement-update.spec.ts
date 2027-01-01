import type { Page } from '@playwright/test';
import type { LayoutTransaction, PlacementState } from 'strategl/layout';
import {
  connectApp,
  expect,
  frame,
  openApp,
  pixelDiff,
  projection,
  test,
  waitIdle,
  zoomTo,
} from './app-fixture.js';

const key = 'strategl.workbench.placement';
const query = 'scene=placement&drawer=controls&motion=reduce';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const feedback = (page: Page) => page.getByRole('group', { name: 'Node placement' });
const raw = (page: Page) => page.evaluate((name) => localStorage.getItem(name), key);
const slot = (localU: number, localV = 1) => ({ explicitContainerId: 'Harbor', localU, localV });
const place = (u: number, v = 1, pinned = false) => ({ slot: slot(u, v), pinned });

async function read(page: Page) {
  return JSON.parse((await raw(page))!) as {
    state: PlacementState;
    transaction: LayoutTransaction | null;
  };
}

async function current(page: Page) {
  await waitIdle(page);
  return page.evaluate(() => {
    const { engine, readPlace, readTarget, scene } = window.appTrace;
    const ids = ['A', 'B', 'E', 'N2', 'N3', 'Gate', 'Pier'];
    return {
      places: Object.fromEntries(ids.map((id) => [id, readPlace!(id)])),
      bounds: Object.fromEntries(ids.map((id) => [id, readTarget!(id)?.bounds ?? null])),
      metric: scene?.nested?.nodes.find((n) => n.id === 'A')?.attributes?.metric,
      state: engine!.placement!.save(),
      targets: engine!.highlightedTargetIds,
      selection: engine!.interaction.selection,
      edge: engine!.getStats().edgeHighlight,
    };
  });
}

async function move(page: Page, id = 'A') {
  const result = await page.evaluate(
    ({ id, target }) => window.appTrace.engine!.placement!.move(id, target),
    { id, target: slot(5, 17) },
  );
  expect(result).toMatchObject({ ok: true, kind: 'move' });
  await waitIdle(page);
}

async function exchange(page: Page, initiator = 'A', other = 'B') {
  const result = await page.evaluate(
    ({ initiator, other }) => {
      const owner = window.appTrace.engine!.placement!;
      return owner.swap(initiator, other, owner.revision);
    },
    { initiator, other },
  );
  expect(result).toMatchObject({ ok: true, kind: 'swap' });
  await waitIdle(page);
}

async function apply(page: Page, occupied = false) {
  await page.getByLabel('Harbor update').selectOption(occupied ? 'harbor-occupied' : 'harbor-free');
  await button(page, 'Apply update').click();
  await waitIdle(page);
}

const original = { A: place(1), B: place(3), Gate: place(3, 13), Pier: place(7, 13) };
const updated = { E: place(5), N2: place(7), N3: null };
const link = { edgeId: 'Link', status: 'shown' };

for (const mode of ['plan', 'isometric']) {
  test(
    'keeps new data through reopening, picking and local undo in ' + mode,
    async ({ page }, info) => {
      await openApp(page, query + '&mode=' + mode);
      expect((await current(page)).places).toMatchObject(original);
      await page.evaluate(() => {
        const engine = window.appTrace.engine!;
        engine.interaction.select('A');
        engine.setTargetHighlights(['B', 'N3']);
      });
      await button(page, 'Link').click();
      await waitIdle(page);
      await move(page);
      await apply(page);
      await expect(feedback(page)).toContainText('Undo available while editing.');
      if (mode === 'plan') {
        await page.setViewportSize({ width: 760, height: 240 });
        const shortReport = feedback(page).getByRole('status');
        const shortMetrics = await shortReport.evaluate((element) => ({
          scrollHeight: element.scrollHeight,
          clientHeight: element.clientHeight,
        }));
        expect(shortMetrics.scrollHeight).toBeLessThanOrEqual(shortMetrics.clientHeight);
        await page.setViewportSize({ width: 1280, height: 720 });
        await expect
          .poll(() => page.evaluate(() => window.appTrace.engine!.getPresentedCamera()))
          .toMatchObject({ widthCss: 1280, heightCss: 720 });
        await waitIdle(page);
      }
      await expect(button(page, 'Undo')).toBeEnabled();
      const result = await current(page);
      expect(result).toMatchObject({
        metric: 0.25,
        targets: ['B'],
        selection: ['A'],
        edge: link,
        places: { ...original, ...updated, A: place(5, 17, true) },
        bounds: { A: { minU: 5, minV: 17 }, N3: null, E: { minU: 5, minV: 1 } },
      });
      expect((await read(page)).state).toEqual(result.state);
      const { project, pitch } = projection(await frame(page));
      const point = project(5.5, 1.5, 0.95);
      const clip = {
        x: Math.floor(point.x) - 16,
        y: Math.floor(point.y) - 37,
        width: 32,
        height: 40,
      };
      const label = await page.screenshot({ clip });
      await page.getByLabel('Labels', { exact: true }).uncheck();
      await waitIdle(page);
      expect(await pixelDiff(page, label, await page.screenshot({ clip }))).toBeGreaterThan(0);
      await page.getByLabel('Labels', { exact: true }).check();
      await waitIdle(page);
      await page.mouse.click(point.x, point.y);
      await expect.poll(async () => (await frame(page)).selection).toEqual(['E']);
      await button(page, 'Arrival').click();
      await expect(page.getByText('Arrival · E → N2 · shown')).toBeVisible();
      await waitIdle(page);
      await page.screenshot({ path: info.outputPath('updated-' + mode + '.png') });
      expect((await zoomTo(page, 0.5)).stats.detail).toBe('summary');
      await zoomTo(page, pitch);
      await button(page, mode === 'plan' ? 'Isometric' : 'Plan').click();
      expect((await current(page)).places).toEqual(result.places);
      await button(page, mode === 'plan' ? 'Plan' : 'Isometric').click();
      await waitIdle(page);

      await page.reload();
      expect((await current(page)).state).toEqual(result.state);
      expect((await frame(page)).stats.viewMode).toBe(mode);
      await button(page, 'Undo').click();
      expect(await current(page)).toMatchObject({
        metric: 0.25,
        places: { ...original, ...updated },
        state: { revision: 2, baseKey: 'harbor-free', undoOf: null },
      });
      const restoredHome = projection(await frame(page)).project(
        1.5,
        1.5,
        mode === 'isometric' ? 0.5 : 0,
      );
      await page.mouse.click(restoredHome.x, restoredHome.y);
      await expect.poll(async () => (await frame(page)).selection).toEqual(['A']);
      await button(page, 'Link').click();
      await expect(page.getByText('Link · A.out → B · shown')).toBeVisible();
      await button(page, 'Arrival').click();
      await expect(page.getByText('Arrival · E → N2 · shown')).toBeVisible();
      await page.reload();
      expect((await current(page)).places).toMatchObject({ ...original, ...updated });
      await expect(button(page, 'Undo')).toBeDisabled();
      await button(page, 'Reset placement').click();
      expect((await current(page)).places).toMatchObject({ ...original, E: null });
      await move(page);
      await apply(page, true);
      await expect(feedback(page)).toContainText('Cannot undo A. E occupies (1, 1).');
      const blocked = await current(page);
      expect(blocked.places).toMatchObject({ E: place(1), A: place(5, 17, true), N3: null });
      await expect(button(page, 'Undo')).toBeDisabled();
      await page.reload();
      expect((await current(page)).places).toEqual(blocked.places);
      await expect(button(page, 'Undo')).toBeDisabled();
    },
  );

  test(
    'reopens both sides of an exchange and explains lost requests in ' + mode,
    async ({ page }, info) => {
      await openApp(page, query + '&lod=0&mode=' + mode);
      await move(page, 'N3');
      await exchange(page);
      await apply(page);
      await expect(feedback(page)).toContainText('Dropped N3 (missing).');
      const swapped = (await current(page)).places;
      expect(swapped).toMatchObject({ ...updated, A: place(3, 1, true), B: place(1) });
      await page.reload();
      expect((await current(page)).places).toEqual(swapped);
      await button(page, 'Undo').click();
      expect((await current(page)).places).toMatchObject({ ...original, ...updated });

      await button(page, 'Reset placement').click();
      await waitIdle(page);
      await exchange(page, 'A', 'N3');
      await apply(page);
      await expect(feedback(page)).toContainText('Cannot undo. N3 was removed.');
      await expect(button(page, 'Undo')).toBeDisabled();
      expect((await current(page)).places).toMatchObject({ N3: null, A: place(7, 1, true) });

      await button(page, 'Reset placement').click();
      await waitIdle(page);
      await exchange(page);
      await apply(page, true);
      for (const message of [
        'Kept A at (3, 1).',
        'B · (1, 1) occupied by E.',
        'N2 → (5, 1) Automatic',
        'Cannot undo. B is automatic at (7, 1).',
      ]) {
        await expect(feedback(page)).toContainText(message);
      }
      const occupied = await current(page);
      expect(occupied.places).toMatchObject({
        A: place(3, 1, true),
        B: place(7),
        E: place(1),
        N2: place(5),
        N3: null,
      });
      expect(occupied.state.automaticSlots).toEqual([{ nodeId: 'N2', ...slot(5) }]);
      await page.screenshot({ path: info.outputPath('conflict-' + mode + '.png') });
      await page.reload();
      expect((await current(page)).places).toEqual(occupied.places);
      await expect(button(page, 'Undo')).toBeDisabled();
    },
  );
}

test('keeps the active grid when installation fails and accepts it when a later observer throws', async ({
  page,
}) => {
  await openApp(page, query);
  await move(page);
  await page.evaluate(() => window.appTrace.engine!.interaction.select('A'));
  await button(page, 'Link').click();
  const before = await current(page);
  const record = await raw(page);
  const active = await page.evaluateHandle(() => {
    const engine = window.appTrace.engine!;
    const original = engine.placement;
    const setScene = engine.setScene.bind(engine);
    engine.setScene = () => {
      engine.setScene = setScene;
      throw new RangeError('Rejected update');
    };
    return () => original === engine.placement;
  });
  await apply(page);
  await expect(page.getByRole('alert')).toContainText('Rejected update');
  expect(await active.evaluate((same) => same())).toBe(true);
  expect(await current(page)).toEqual(before);
  expect(await raw(page)).toBe(record);
  await expect(button(page, 'Apply update')).toBeFocused();
  await button(page, 'Undo').click();
  expect((await current(page)).places).toMatchObject(original);
  await move(page);
  await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    const editor = engine.placement;
    const stop = engine.interaction.subscribe(() => {
      if (engine.placement !== editor) {
        stop();
        throw new RangeError('Listener interrupted');
      }
    });
  });
  await apply(page);
  await expect(page.getByRole('alert')).toContainText('Notification failed. Listener interrupted');
  expect(await current(page)).toMatchObject({
    selection: ['A'],
    edge: link,
    places: updated,
    state: (await read(page)).state,
  });
  await button(page, 'Undo').click();
  expect((await current(page)).places).toMatchObject({ ...original, ...updated });
});

test('never saves a candidate replaced by another installation', async ({ page }) => {
  await openApp(page, query);
  await move(page);
  const record = await raw(page);
  await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    const editor = engine.placement;
    const stop = engine.interaction.subscribe(() => {
      if (engine.placement !== editor) {
        stop();
        engine.setScene(null);
      }
    });
  });
  await button(page, 'Apply update').click();
  await expect(feedback(page)).toHaveCount(0);
  await expect(page.getByText(/Scene unavailable/).first()).toBeVisible();
  expect(await raw(page)).toBe(record);
});

test('blocks a subscriber move before the updated grid presents its first frame', async ({
  page,
}) => {
  await openApp(page, query);
  await move(page);
  const attempts = await page.evaluateHandle(() => {
    const engine = window.appTrace.engine!;
    const outcomes: unknown[] = [];
    engine.interaction.select('N3');
    const editor = engine.placement;
    const stop = engine.interaction.subscribe(() => {
      if (engine.placement && engine.placement !== editor) {
        stop();
        outcomes.push(
          engine.placement.move('B', {
            explicitContainerId: 'Harbor',
            localU: 3,
            localV: 17,
          }),
        );
      }
    });
    return outcomes;
  });
  await apply(page);
  expect(await attempts.jsonValue()).toEqual([{ ok: false, reason: 'unavailable' }]);
  await expect(feedback(page)).toContainText('Undo available while editing.');
  const after = await current(page);
  expect(after.places).toMatchObject({
    ...original,
    ...updated,
    A: place(5, 17, true),
  });
  expect((await read(page)).state).toEqual(after.state);
});

test('queues a re-entrant preset change during Apply update without desynchronizing Workbench', async ({
  page,
}) => {
  await openApp(page, query);
  await move(page);
  await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    engine.interaction.select('N3');
    const originalSetScene = engine.setScene.bind(engine);
    let installed = false;
    const editor = engine.placement;
    const stop = engine.interaction.subscribe(() => {
      if (!installed && engine.placement && engine.placement !== editor) {
        installed = true;
        stop();
        engine.setScene = () => {
          engine.setScene = originalSetScene;
          throw new RangeError('Incoming preset rejected');
        };
        window.history.pushState(null, '', '?scene=prisms-100&drawer=controls');
        window.dispatchEvent(new PopStateEvent('popstate'));
      }
    });
  });
  await apply(page);
  await expect(page.getByRole('alert')).toContainText('Incoming preset rejected');
  await expect(page.getByLabel('Scene preset')).toHaveValue('placement');
  expect(new URL(page.url()).searchParams.get('scene')).toBe('placement');
  expect((await current(page)).places).toMatchObject({ ...updated, A: place(5, 17, true) });
});

test('retries the original Harbor on bad stored positions but keeps a stale external transaction separate', async ({
  page,
}) => {
  await openApp(page, query);
  const damaged = JSON.stringify({
    state: {
      baseKey: 'harbor-occupied',
      revision: 1,
      patch: { nodePins: [{ nodeId: 'A', ...slot(3, 13) }] },
      automaticSlots: [],
      undoOf: null,
    },
    transaction: null,
  });
  await page.evaluate(({ key, damaged }) => localStorage.setItem(key, damaged), { key, damaged });
  for (const startup of [true, false]) {
    if (startup) {
      await page.reload();
    } else {
      const preset = page.getByLabel('Scene preset');
      await preset.selectOption('prisms-100');
      await waitIdle(page);
      await preset.selectOption('placement');
    }
    const blocked = await current(page);
    expect(blocked.places).toMatchObject({ ...original, E: null, N3: place(7) });
    await expect(feedback(page)).toContainText('Showing the original layout.');
    for (const name of ['Apply update', 'Undo', 'Arrival']) {
      await expect(button(page, name)).toHaveCount(0);
    }
    await expect(page.getByLabel('Edit placement')).toHaveCount(0);
    await button(page, 'Link').click();
    expect((await current(page)).edge).toEqual(link);
    expect(await raw(page)).toBe(damaged);
  }
  await button(page, 'Reset placement').click();
  await waitIdle(page);
  expect(await raw(page)).toBeNull();
  await move(page);
  await apply(page);
  const pair = await read(page);
  const wrong = JSON.stringify({ ...pair, transaction: { ...pair.transaction, baseKey: 'v0' } });
  await page.evaluate(({ key, wrong }) => localStorage.setItem(key, wrong), { key, wrong });
  await page.reload();
  await waitIdle(page);
  await button(page, 'Undo').click();
  await expect(feedback(page)).toContainText('does not match');
  expect((await current(page)).places).toMatchObject({ ...updated, A: place(5, 17, true) });
  expect(await raw(page)).toBe(wrong);
});

test('honors the original tab write guard across an update and a reset', async ({
  page,
  context,
}) => {
  await openApp(page, query);
  await move(page);
  const other = await context.newPage();
  const verify = await connectApp(other);
  try {
    await openApp(other, query);
    await exchange(other);
    await verify();
  } finally {
    await other.close();
  }
  await page.bringToFront();
  const newer = await raw(page);
  await apply(page);
  const warning = feedback(page).getByRole('alert');
  await expect(warning).toContainText('Unsaved changes.');
  await expect(warning).toContainText('Reload');
  expect((await current(page)).places).toMatchObject({ ...updated, A: place(5, 17, true) });
  expect(await raw(page)).toBe(newer);
  await button(page, 'Reset placement').click();
  await expect(warning).toContainText('Reload');
  expect(await raw(page)).toBe(newer);
  await page.reload();
  const latest = await current(page);
  expect(latest.places).toMatchObject({ E: null, A: place(3, 1, true), B: place(5, 17) });
  expect(latest.state).toEqual((await read(page)).state);
});

for (const rewrite of [true, false]) {
  const change = rewrite ? 'a byte-identical rewrite' : 'a return to empty storage';
  test('remembers a detected conflict after ' + change, async ({ page, context }) => {
    await openApp(page, query);
    if (rewrite) {
      await move(page);
    }
    const saved = await raw(page);
    const warning = feedback(page).getByRole('alert');
    const other = await context.newPage();
    const verify = await connectApp(other);
    try {
      await openApp(other, query);
      await exchange(other);
      await page.bringToFront();
      await apply(page);
      await expect(warning).toContainText('Reload');

      await other.bringToFront();
      await button(other, 'Reset placement').click();
      await waitIdle(other);
      if (rewrite) {
        await move(other);
      }
      await verify();
    } finally {
      await other.close();
    }
    await page.bringToFront();
    expect(await raw(page)).toBe(saved);
    if (rewrite) {
      await button(page, 'Reset placement').click();
    } else {
      await move(page, 'B');
    }
    expect(await raw(page)).toBe(saved);
    await expect(warning).toContainText('Reload');
    expect((await current(page)).state.baseKey).toBe('harbor-free');
    await page.reload();
    expect((await current(page)).state.baseKey).toBe('harbor-65');
    await expect(warning).toHaveCount(0);
  });
}

test('uses the live pair after a failed write and persists the new base on retry', async ({
  page,
}) => {
  await openApp(page, query);
  const restore = await page.evaluateHandle(() => {
    const original = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem')!;
    Storage.prototype.setItem = () => {
      throw new DOMException('Full', 'QuotaExceededError');
    };
    return () => {
      Object.defineProperty(Storage.prototype, 'setItem', original);
    };
  });
  await move(page);
  await apply(page);
  await expect(feedback(page)).toContainText('Unsaved changes.');
  expect(await raw(page)).toBeNull();
  expect((await current(page)).places).toMatchObject({ ...updated, A: place(5, 17, true) });
  await restore.evaluate((enable) => enable());
  await button(page, 'Undo').click();
  expect((await current(page)).places).toMatchObject({ ...original, ...updated });
  expect((await read(page)).state).toMatchObject({ baseKey: 'harbor-free', revision: 2 });
});

test('updates while viewing, retains the chosen data on reentry and protects active gestures', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await openApp(page, query + '&edit=0');
  await apply(page, true);
  const before = await current(page);
  expect(before.places).toMatchObject({
    A: place(5),
    B: place(7),
    E: place(1),
    N2: place(3),
    N3: null,
  });
  expect(before.state.revision).toBe(0);
  await button(page, 'Close panel').click();
  await expect(feedback(page)).toContainText('Added E and Arrival.');
  await page.screenshot({ path: info.outputPath('narrow.png') });
  await button(page, 'Controls').click();
  const preset = page.getByLabel('Scene preset');
  await preset.selectOption('nested-graph');
  await waitIdle(page);
  await preset.selectOption('placement');
  expect((await current(page)).places).toEqual(before.places);
  await button(page, 'Reset placement').click();
  await waitIdle(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByLabel('Edit placement').check();
  await waitIdle(page);
  await page.evaluate(() => window.appTrace.engine!.interaction.select('A'));
  // Select the second update, close and reopen Controls, and verify the choice persists and fits.
  const harborSelect = page.getByLabel('Harbor update');
  await harborSelect.selectOption('harbor-occupied');
  await button(page, 'Close panel').click();
  await button(page, 'Controls').click();
  await expect(harborSelect).toHaveValue('harbor-occupied');
  const selectBox = (await harborSelect.boundingBox())!;
  const applyBox = (await button(page, 'Apply update').boundingBox())!;
  expect(selectBox.width).toBeGreaterThan(applyBox.width);

  await button(page, 'Choose destination').click();
  await expect(button(page, 'Apply update')).toBeDisabled();
  await expect(harborSelect).toBeDisabled();
  await expect(harborSelect).toHaveCSS('pointer-events', 'none');
  await button(page, 'Cancel').click();
  await expect(button(page, 'Apply update')).toBeEnabled();
});

test('explains how to undo a retained swap while viewing', async ({ page }) => {
  await openApp(page, query);
  await exchange(page);
  const edit = page.getByLabel('Edit placement');
  await edit.uncheck();
  await apply(page);
  await expect(feedback(page)).toContainText('Undo available while editing.');
  await expect(button(page, 'Undo')).toHaveCount(0);
  await edit.check();
  await button(page, 'Undo').press('Enter');
  expect((await current(page)).places).toMatchObject({ ...original, ...updated });
});

test('keeps a focused Reset and its refusal visible after a conflicting update', async ({
  page,
}) => {
  await openApp(page, query);
  await exchange(page);
  await apply(page, true);
  await page.evaluate((name) => localStorage.removeItem(name), key);
  const reset = button(page, 'Reset placement');
  const warning = feedback(page).getByRole('alert');
  await page.setViewportSize({ width: 760, height: 240 });
  for (const drawer of ['Controls', 'Assets', 'Closed']) {
    if (drawer !== 'Controls') {
      await button(page, drawer === 'Assets' ? 'Assets' : 'Close panel').click();
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      await reset.press('Enter');
      await expect(reset).toBeFocused();
      await expect(reset).toBeInViewport({ ratio: 1 });
      await expect(warning).toContainText('Reload');
      await expect(warning).toBeInViewport({ ratio: 1 });
    }
  }
});

test('keeps long reports scrollable without alerts, and keeps warnings and Assets accessible', async ({
  page,
}) => {
  await openApp(page, query);
  for (let i = 4; i < 20; i++) {
    await exchange(page, 'N' + i, 'A');
  }
  await apply(page);
  const statusNoAlert = feedback(page).getByRole('status');
  await expect(statusNoAlert).toHaveCSS('overscroll-behavior-y', 'contain');
  const scrollMetrics = await statusNoAlert.evaluate((element) => ({
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
  }));
  expect(scrollMetrics.scrollHeight).toBeGreaterThan(scrollMetrics.clientHeight);
  await expect(button(page, 'Undo')).toBeInViewport({ ratio: 1 });
  await expect(button(page, 'Link')).toBeInViewport({ ratio: 1 });

  await button(page, 'Reset placement').click();
  await waitIdle(page);
  for (let i = 4; i < 20; i++) {
    await exchange(page, 'N' + i, 'A');
  }
  // Another tab reset the record before the new data arrived.
  await page.evaluate((name) => localStorage.removeItem(name), key);
  await apply(page);
  await page.setViewportSize({ width: 320, height: 150 });
  const reset = button(page, 'Reset placement');
  await reset.press('Enter');
  await expect(reset).toBeFocused();
  await expect(reset).toBeInViewport({ ratio: 1 });
  await expect(feedback(page).getByRole('alert')).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Tab');
  const status = feedback(page).getByRole('status');
  await expect(status).toBeFocused();
  await page.keyboard.press('End');
  await expect.poll(() => status.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

  await page.setViewportSize({ width: 360, height: 320 });
  await button(page, 'Assets').click();
  const report = page.locator('.panel > .placement-feedback').getByRole('status');
  const warning = page.getByRole('alert');
  const catalog = page.getByRole('region', { name: 'Specimen catalog' });
  await expect(report).toContainText('Kept N19');
  await expect(warning).toContainText('Unsaved changes.');
  await expect(catalog).toBeVisible();
  await expect(catalog).toBeInViewport({ ratio: 1 });
  await expect(warning).toBeInViewport({ ratio: 1 });
  await report.press('End');
  await expect.poll(() => report.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  // Resizing taller within <=697px removes scroll overflow on the still-visible report;
  // return focus to the map instead of stranding it on body.
  await expect(report).toBeFocused();
  await page.setViewportSize({ width: 360, height: 1600 });
  await expect
    .poll(() => report.evaluate((element) => element.scrollHeight <= element.clientHeight))
    .toBe(true);
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('role') ?? ''))
    .toBe('application');

  // Widening past 697px hides the standalone Assets feedback strip; return focus off body.
  await page.setViewportSize({ width: 360, height: 320 });
  await report.press('End');
  await expect.poll(() => report.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await expect(report).toBeFocused();
  await page.setViewportSize({ width: 800, height: 320 });
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('role') ?? ''))
    .toBe('application');
});

test('restores an accepted update and clears an active gesture after a benchmark takes the canvas', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await openApp(page, query);
  // Start Choose destination before launching the benchmark to verify active clears on restore.
  await page.evaluate(() => window.appTrace.engine!.interaction.select('A'));
  await button(page, 'Choose destination').click();
  await expect(button(page, 'Apply update')).toBeDisabled();
  const firstStart = await page.evaluate(() => window.appTrace.frames.length);
  await button(page, 'Run benchmark').click();
  await page.waitForFunction(
    (from) =>
      window.appTrace.frames
        .slice(from)
        .some(({ stats }) => stats.visibleInstances === 10001 && stats.chunkUploads > 0),
    firstStart,
  );
  await button(page, 'Cancel benchmark').press('Enter');
  await waitIdle(page);
  await expect(button(page, 'Apply update')).toBeEnabled();
  await page.evaluate(() => window.appTrace.engine!.interaction.select('A'));
  await expect(button(page, 'Choose destination')).toBeEnabled();

  await exchange(page);
  await apply(page);
  const updatedGrid = await current(page);
  const record = await raw(page);
  const secondStart = await page.evaluate(() => window.appTrace.frames.length);
  await button(page, 'Run benchmark').click();
  await page.waitForFunction(
    (from) =>
      window.appTrace.frames
        .slice(from)
        .some(({ stats }) => stats.visibleInstances === 10001 && stats.chunkUploads > 0),
    secondStart,
  );
  await button(page, 'Cancel benchmark').press('Enter');
  await waitIdle(page);
  expect((await current(page)).places).toEqual(updatedGrid.places);
  expect(await raw(page)).toBe(record);
  await button(page, 'Undo').click();
  expect((await current(page)).places).toMatchObject({ ...original, ...updated });
});
