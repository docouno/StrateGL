import type { Page } from '@playwright/test';
import type { PlacementMode } from 'strategl/layout';
import {
  expect,
  frame,
  openApp,
  pixelDiff,
  test,
  waitForMapDetails,
  waitIdle,
  zoomTo,
} from './app-fixture.js';
import {
  center,
  drag,
  enable as enableQuestion,
  enableOrdersFixed,
  lines,
  links,
  nodeCenter,
  show,
  waitHostReady,
} from './question-fixture.js';

const preset = 'scene=placement-modes&drawer=controls&motion=reduce';

function button(page: Page, name: string) {
  return page.getByRole('button', { name, exact: true });
}

async function selectMarker(page: Page) {
  // The direct landmark follows root and west in keyboard traversal.
  const surface = page.getByRole('application');
  for (const key of ['Home', ']', ']', 'Enter']) {
    await surface.press(key);
  }
  await expect.poll(async () => (await frame(page)).selection).toEqual(['marker']);
}

test('preserves selection, focus and a route across placement changes and history', async ({
  page,
}) => {
  await openApp(page, preset);
  await selectMarker(page);
  await button(page, 'Cross').click();
  const choices = page.getByRole('group', { name: 'Placement' });
  const edges = page.getByRole('group', { name: 'Highlight edge' });
  let revision = -1;
  async function installed(placement: PlacementMode, changes: number) {
    const active = choices.getByRole('button', { name: placement });
    await expect(active).toHaveAttribute('aria-pressed', 'true');
    await expect(button(page, 'Cross')).toHaveAttribute('aria-pressed', 'true');
    await expect(edges.getByRole('status')).toHaveText('Cross · gate.east → bar.west · shown');
    await waitIdle(page);
    const params = new URL(page.url()).searchParams;
    expect(params.get('placement')).toBe(placement === 'separated' ? null : placement);
    expect(params.has('mode')).toBe(false);
    const trace = await page.evaluate(() => {
      const { scene, sceneChanges, selectionChanges, contexts } = window.appTrace;
      return {
        placement: scene!.placement,
        revision: scene!.geometryRevision!,
        objects: scene!.nested!.placements.length,
        limit: scene!.maxInstances!,
        sceneChanges,
        selectionChanges,
        contexts: contexts.size,
      };
    });
    expect(trace).toMatchObject({
      placement,
      sceneChanges: changes,
      selectionChanges: 1,
      contexts: 1,
    });
    expect(trace.revision).toBeGreaterThan(revision);
    revision = trace.revision;
    const current = await frame(page);
    expect(current).toMatchObject({
      selection: ['marker'],
      focusedId: 'marker',
      stats: {
        viewMode: 'isometric',
        detail: 'full',
        visibleInstances: trace.objects,
        edgeHighlight: { edgeId: 'Cross', status: 'shown' },
      },
    });
    expect(current.stats.submittedInstances).toBeLessThanOrEqual(trace.limit);
    return current.origin;
  }

  const original = await installed('separated', 1);
  // Controls replace the current URL. Keep the original as a host history entry.
  await page.evaluate(() => history.pushState(null, '', location.href));
  await button(page, 'Continuous').click();
  const joined = await installed('continuous', 2);
  expect(joined).not.toEqual(original);
  await page.goBack();
  expect(await installed('separated', 3)).toEqual(original);
  await page.goForward();
  expect(await installed('continuous', 4)).toEqual(joined);
  await button(page, 'Docked').click();
  expect(await installed('docked', 5)).toEqual(joined);
});

test('changes view in place and clears shared IDs only when switching graphs', async ({ page }) => {
  await openApp(page, preset + '&placement=docked');
  await selectMarker(page);
  await button(page, 'Cross').click();
  await waitIdle(page);
  const image = () => page.screenshot({ clip: { x: 120, y: 120, width: 720, height: 480 } });
  const dark = await image();
  await button(page, 'Light').click();
  await waitIdle(page);
  expect(await pixelDiff(page, dark, await image())).toBeGreaterThan(1000);
  await button(page, 'Plan').click();
  await button(page, 'Assets').click();
  await expect(
    page.locator('article[data-stage="stage-6"][data-footprint="1x1"] button'),
  ).toBeEnabled();
  await button(page, 'Controls').click();
  await waitIdle(page);
  expect(await page.evaluate(() => window.appTrace.sceneChanges)).toBe(1);
  expect(await frame(page)).toMatchObject({
    selection: ['marker'],
    focusedId: 'marker',
    stats: { viewMode: 'plan', edgeHighlight: { edgeId: 'Cross', status: 'shown' } },
  });
  const params = new URL(page.url()).searchParams;
  expect(params.get('placement')).toBe('docked');
  expect(params.get('mode')).toBe('plan');
  expect(params.get('night')).toBe('0');

  // Both presets have a marker, but they describe different maps.
  const chooser = page.getByLabel('Scene preset');
  const edges = page.getByRole('group', { name: 'Highlight edge' });
  await chooser.selectOption('nested-graph');
  await expect(page.getByRole('group', { name: 'Placement' })).toHaveCount(0);
  await expect(edges).toHaveCount(0);
  await waitIdle(page);
  expect(new URL(page.url()).searchParams.has('placement')).toBe(false);
  expect(await frame(page)).toMatchObject({
    selection: [],
    focusedId: null,
    stats: { edgeHighlight: null },
  });
  await chooser.selectOption('placement-modes');
  await expect(button(page, 'Separated')).toHaveAttribute('aria-pressed', 'true');
  await expect(edges.getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true');
  await waitIdle(page);
  expect(await frame(page)).toMatchObject({ selection: [], focusedId: null });
});

test('follows the published map when an interaction subscriber throws', async ({ page }) => {
  await openApp(page, preset + '&placement=docked');
  await selectMarker(page);
  await button(page, 'Cross').click();
  await waitIdle(page);
  await page.evaluate(() => {
    const failure = new Error('Interaction subscriber failed');
    const { interaction } = window.appTrace.engine!;
    let replaced = false;
    const stop = interaction.subscribe(() => {
      if (!replaced && interaction.getTarget('bar')?.bounds.minU === 16) {
        replaced = true;
        throw failure;
      }
      if (
        interaction.getTarget('marker') &&
        !interaction.getTarget('bar') &&
        !interaction.selection.length &&
        interaction.focusedId === 'marker'
      ) {
        throw failure;
      }
      if (interaction.getTarget('hall')) {
        stop();
        throw failure;
      }
    });
  });
  await button(page, 'Separated').click();
  await waitIdle(page);
  expect(new URL(page.url()).searchParams.has('placement')).toBe(false);
  await expect(button(page, 'Separated')).toHaveAttribute('aria-pressed', 'true');
  expect(await frame(page)).toMatchObject({
    selection: ['marker'],
    stats: { edgeHighlight: { edgeId: 'Cross', status: 'shown' } },
  });
  await expect(page.getByRole('alert')).toContainText(
    'Notification failed. Interaction subscriber failed',
  );
  // Both maps contain marker. A subscriber can throw while clearing
  // the retained selection after installation, before focus is reset.
  const scene = page.getByLabel('Scene preset');
  await scene.selectOption('nested-graph');
  await waitIdle(page);
  expect(new URL(page.url()).searchParams.get('scene')).toBe('nested-graph');
  expect(await frame(page)).toMatchObject({ selection: [], focusedId: null });
  await expect(page.getByRole('alert')).toContainText(
    'Notification failed. Interaction subscriber failed',
  );
  await scene.selectOption('shared-corridors');
  await waitIdle(page);
  expect(new URL(page.url()).searchParams.get('scene')).toBe('shared-corridors');
  await expect(page.getByRole('alert')).toContainText(
    'Notification failed. Interaction subscriber failed',
  );
  await expect(button(page, 'Inner')).toHaveCount(0);
  await button(page, 'A').click();
  await waitIdle(page);
  expect((await frame(page)).stats.edgeHighlight?.edgeId).toBe('A');
});

for (const fromMap of [true, false]) {
  const graph = 'progressive-mixed';
  const target = fromMap ? graph : 'placement-modes';
  test(`keeps the published ${target} when a subscriber throws during handoff`, async ({
    page,
  }) => {
    await openApp(page, fromMap ? preset : `scene=${graph}&drawer=controls&motion=reduce`);
    if (fromMap) {
      await button(page, 'Cross').click();
    } else {
      await expect(page.locator('.perf-hud-graph')).toContainText('Graph ready');
    }
    await waitIdle(page);
    await page.evaluate((fromMap) => {
      const { interaction } = window.appTrace.engine!;
      const failure = new Error('Handoff notification failed');
      const stop = interaction.subscribe(() => {
        if (fromMap ? interaction.installation : interaction.getTarget('bar')) {
          stop();
          throw failure;
        }
      });
    }, fromMap);
    const scene = page.getByLabel('Scene preset');
    await scene.selectOption(target);
    await waitIdle(page);
    expect(new URL(page.url()).searchParams.get('scene')).toBe(target);
    await expect(scene).toHaveValue(target);
    await expect(page.getByRole('alert')).toContainText(
      'Notification failed. Handoff notification failed',
    );
    if (fromMap) {
      await expect(button(page, 'Inner')).toHaveCount(0);
      await expect(page.locator('.perf-hud-graph')).toContainText('Graph ready');
      await button(page, 'Revoke access').click();
      await expect(page.getByText('Access revoked')).toBeVisible();
    } else {
      await expect(button(page, 'Revoke access')).toHaveCount(0);
      await button(page, 'Inner').click();
      await waitIdle(page);
      expect((await frame(page)).stats.edgeHighlight?.edgeId).toBe('Inner');
    }
  });
}

test('keeps installed commands if a scene notification fails', async ({ page }) => {
  await openApp(page, preset + '&placement=docked');
  await selectMarker(page);
  await button(page, 'Cross').click();
  await waitIdle(page);
  const errors = await page.evaluateHandle(() => {
    const observed: string[] = [];
    const failure = new Error('Selection observer failed');
    window.addEventListener('error', (event) => {
      if (event.error === failure) {
        observed.push(failure.message);
        event.preventDefault();
      }
    });
    const observe = window.__observeWorkbench;
    window.__observeWorkbench = (event) => {
      observe?.(event);
      if (
        event.type === 'selection' &&
        event.event.previous.includes('marker') &&
        event.event.next.length === 0
      ) {
        throw failure;
      }
    };
    return observed;
  });
  const scene = page.getByLabel('Scene preset');
  await scene.selectOption('shared-corridors');
  await waitIdle(page);
  expect(new URL(page.url()).searchParams.get('scene')).toBe('shared-corridors');
  expect(await errors.jsonValue()).toEqual(['Selection observer failed']);
  await errors.dispose();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(button(page, 'Inner')).toHaveCount(0);
  await button(page, 'A').click();
  await waitIdle(page);
  expect((await frame(page)).stats.edgeHighlight?.edgeId).toBe('A');
  await scene.selectOption('routed-plan');
  await waitIdle(page);
  await button(page, 'Yes').click();
  await expect(button(page, 'Yes')).toHaveAttribute('aria-pressed', 'true');
});

test('keeps map routes and authored paths separate on one surface', async ({ page }) => {
  await openApp(page, preset + '&placement=docked');
  const scene = page.getByLabel('Scene preset');
  await selectMarker(page);
  await button(page, 'Cross').click();
  await waitIdle(page);
  const docked = await frame(page);
  expect(docked.stats.edgeHighlight).toMatchObject({ edgeId: 'Cross', status: 'shown' });

  await scene.selectOption('routed-plan');
  await waitIdle(page);
  expect(new URL(page.url()).searchParams.has('placement')).toBe(false);
  await expect(page.getByRole('group', { name: 'Placement' })).toHaveCount(0);
  expect(await frame(page)).toMatchObject({
    selection: [],
    focusedId: null,
    stats: { viewMode: 'plan', edgeHighlight: null },
  });
  await button(page, 'Switch to B').click();
  await button(page, 'No').click();
  await waitIdle(page);
  await expect(button(page, 'No')).toHaveAttribute('aria-pressed', 'true');
  expect((await frame(page)).stats.edgeHighlight).toBeNull();

  await scene.selectOption('placement-modes');
  await waitIdle(page);
  await expect(button(page, 'Separated')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('group', { name: 'Trace path' })).toHaveCount(0);
  expect((await frame(page)).stats).toMatchObject({ viewMode: 'isometric', edgeHighlight: null });
  await button(page, 'Docked').click();
  await button(page, 'Cross').click();
  await waitIdle(page);
  expect((await frame(page)).stats.edgeHighlight).toEqual(docked.stats.edgeHighlight);
  expect(await page.evaluate(() => window.appTrace.contexts.size)).toBe(1);
});

test('keeps edited flowcharts and map placements independent', async ({ page }) => {
  await openApp(page, preset + '&placement=continuous');
  const scene = page.getByLabel('Scene preset');
  await button(page, 'Inner').click();
  await waitIdle(page);
  expect((await frame(page)).stats.edgeHighlight?.edgeId).toBe('Inner');
  await scene.selectOption('mermaid-flowchart');
  const editor = page.getByRole('textbox', { name: 'Mermaid source' });
  await expect(page.getByRole('group', { name: 'Placement' })).toHaveCount(0);
  expect(new URL(page.url()).searchParams.has('placement')).toBe(false);
  const original = await editor.inputValue();
  await editor.fill(original.replace('Issue refund', 'Send refund'));
  await button(page, 'Apply').click();
  await button(page, 'Send refund · C').click();
  await button(page, 'No → C').click();
  await waitIdle(page);
  await expect(button(page, 'No → C')).toHaveAttribute('aria-pressed', 'true');
  expect((await frame(page)).stats.edgeHighlight).toBeNull();

  await scene.selectOption('placement-modes');
  await waitIdle(page);
  await expect(editor).toHaveCount(0);
  await expect(button(page, 'Separated')).toHaveAttribute('aria-pressed', 'true');
  expect(await frame(page)).toMatchObject({
    selection: [],
    focusedId: null,
    stats: { viewMode: 'isometric', edgeHighlight: null },
  });
  await button(page, 'Docked').click();
  await button(page, 'Cross').click();
  await waitIdle(page);
  expect((await frame(page)).stats.edgeHighlight).toMatchObject({
    edgeId: 'Cross',
    status: 'shown',
  });

  await scene.selectOption('mermaid-flowchart');
  await expect(editor).toHaveValue(original);
  await expect(button(page, 'Clear')).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => window.appTrace.contexts.size)).toBe(1);
});

async function refuseNextMap(page: Page) {
  await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    const install = engine.setScene.bind(engine);
    engine.setScene = (...args: unknown[]) => {
      const scene = args[0];
      if (scene && typeof scene === 'object' && 'branches' in scene) {
        engine.setScene = install;
        args[0] = { ...scene, geometryRevision: -1 };
      }
      return Reflect.apply(install, engine, args) as null;
    };
  });
}

test('keeps the visible question links when placement is rejected', async ({ page }) => {
  await enableOrdersFixed(page);
  const req = await nodeCenter(page, 'requests');
  await page.mouse.click(req.x, req.y);
  await waitIdle(page);
  await button(page, '+ requests').click();
  await waitHostReady(page);
  await lines(page).check();
  await expect.poll(() => links(page)).toEqual(['requests']);
  const picker = page.getByLabel('Scene preset');
  await refuseNextMap(page);
  await picker.selectOption('placement-modes');
  await expect(page.getByRole('alert')).toContainText('Could not apply settings');
  await expect(picker).toHaveValue('overlay-regions');
  await expect(lines(page)).toBeChecked();
  await expect.poll(() => links(page)).toEqual(['requests']);
  await button(page, 'Focus requests').press('Enter');
  await expect(page.locator('.question-message')).toHaveText('Focused requests.');
  await picker.selectOption('placement-modes');
  await expect(show(page)).toHaveCount(0);
  await picker.selectOption('overlay-regions');
  await waitHostReady(page);
  await expect(lines(page)).not.toBeChecked();
  await expect(button(page, 'Focus requests')).toBeEnabled();
});

async function rejectBack(page: Page) {
  await page.evaluate(() => {
    const url = location.href;
    history.replaceState(null, '', '?scene=placement-modes&mode=plan&motion=reduce');
    history.pushState(null, '', url);
  });
  await refuseNextMap(page);
  await page.goBack();
  await expect(page.getByRole('alert')).toContainText('Could not apply settings');
  await waitIdle(page);
}

test('skips the covered question action while a history error is over the map', async ({
  page,
}) => {
  await enableQuestion(page);
  await button(page, 'Center').click();
  await button(page, 'Icon').click();
  await button(page, 'External link ↗').click();
  await button(page, 'Close panel').click();
  await rejectBack(page);
  const link = page.locator('.question-card a');
  await button(page, 'Assets').focus();
  await page.keyboard.press('Shift+Tab');
  await expect(link).not.toBeFocused();
  await button(page, 'Controls').click();
  await button(page, 'Close panel').click();
  await button(page, 'Assets').focus();
  await page.keyboard.press('Shift+Tab');
  await expect(link).toBeFocused();
});

async function denyStorage(page: Page) {
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new Error('Storage disabled');
    };
  });
}

test('keeps the storage warning clear of a history error on the map', async ({ page }) => {
  await enableQuestion(page);
  await button(page, 'External link ↗').click();
  await button(page, 'Close panel').click();
  await page.setViewportSize({ width: 360, height: 720 });
  await rejectBack(page);
  await denyStorage(page);
  await drag(page, await center(page), { x: 162, y: 658 });
  const warning = page.locator('.question-message [role=alert]');
  await expect(warning).toContainText('lost on reload');
  for (const [width, height] of [
    [360, 720],
    [480, 360],
  ] as const) {
    await page.setViewportSize({ width, height });
    await waitIdle(page);
    await expect(warning).toBeInViewport({ ratio: 0.99 });
    await expect(page.locator('.workbench-error')).toBeInViewport({ ratio: 0.99 });
    expect(
      await warning.evaluate((alert) => {
        const r = alert.getBoundingClientRect();
        const error = document.querySelector('.workbench-error')!.getBoundingClientRect();
        return (
          r.bottom <= error.top ||
          r.top >= error.bottom ||
          r.right <= error.left ||
          r.left >= error.right
        );
      }),
    ).toBe(true);
  }
  await button(page, 'Controls').click();
  await expect(page.locator('.workbench-error')).toHaveCount(0);
});

test('leaves room for keyboard commands between two notices in a compact drawer', async ({
  page,
}) => {
  await enableQuestion(page);
  await denyStorage(page);
  await button(page, 'Icon').click();
  await page.setViewportSize({ width: 580, height: 320 });
  await refuseNextMap(page);
  await page.getByLabel('Scene preset').selectOption('placement-modes');
  await expect(page.getByText('Could not apply settings')).toBeVisible();
  await waitIdle(page);
  await button(page, 'Center').press('Enter');
  await expect(page.locator('.question-message')).toContainText('Placed at the center.');
  await page.keyboard.press('Tab');
  const column = button(page, 'Column');
  await expect(column).toBeFocused();
  await expect(column).toBeInViewport({ ratio: 0.99 });
  await expect(page.locator('.question-message [role=alert]')).toBeInViewport({ ratio: 0.99 });
  await page.keyboard.press('Enter');
  await expect(button(page, 'Return')).toBeFocused();
});

test('retains the selection and focus only on the confirmed map after a rejected preset', async ({
  page,
}) => {
  await openApp(page, preset + '&placement=docked');
  await selectMarker(page);
  await button(page, 'Cross').click();
  await waitIdle(page);
  const old = page.url();
  const picker = page.getByLabel('Scene preset');
  const current = () => page.evaluate(() => window.appTrace.scene!.geometryRevision);
  const revision = await current();
  // A subscriber may keep a selection on the live map. Rejecting a
  // different map must never tell it the selection has been cleared.
  const unsubscribe = await page.evaluateHandle(() => {
    const { interaction } = window.appTrace.engine!;
    const stop = interaction.subscribe(() => {
      if (!interaction.selection.length) {
        stop();
        interaction.select('marker');
      }
    });
    return stop;
  });
  await refuseNextMap(page);
  await picker.selectOption('nested-graph');
  await expect(page.getByRole('alert')).toBeVisible();
  expect(page.url()).toBe(old);
  await waitIdle(page);
  await unsubscribe.evaluate((stop) => stop());
  await unsubscribe.dispose();
  await expect(picker).toHaveValue('placement-modes');
  expect(await current()).toBe(revision);
  expect(await page.evaluate(() => window.appTrace.selectionChanges)).toBe(1);
  expect(await frame(page)).toMatchObject({
    selection: ['marker'],
    focusedId: 'marker',
    stats: { edgeHighlight: { edgeId: 'Cross', status: 'shown' } },
  });
  await expect(page.getByRole('application')).toHaveAttribute('aria-activedescendant', /.+/);
  await picker.selectOption('nested-graph');
  await waitIdle(page);
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(await page.evaluate(() => !!window.appTrace.readTarget!('marker'))).toBe(true);
  expect(await frame(page)).toMatchObject({ selection: [], focusedId: null });
});

test('applies a nested theme command to the incoming placement without a second layout', async ({
  page,
}) => {
  await openApp(page, preset + '&placement=docked');
  await button(page, 'Inner').click();
  await waitIdle(page);
  const before = await page.evaluate(() => window.appTrace.sceneChanges);
  await button(page, 'Light').evaluate((light: HTMLButtonElement) => {
    const stop = window.appTrace.engine!.interaction.subscribe(() => {
      stop();
      light.click();
    });
  });
  await button(page, 'Continuous').click();
  await waitIdle(page);
  await expect(button(page, 'Light')).toHaveAttribute('aria-pressed', 'true');
  await expect(button(page, 'Continuous')).toHaveAttribute('aria-pressed', 'true');
  expect(new URL(page.url()).searchParams.get('placement')).toBe('continuous');
  expect(await page.evaluate(() => window.appTrace.sceneChanges)).toBe(before + 1);
  expect((await frame(page)).stats.edgeHighlight?.edgeId).toBe('Inner');
});

for (const scene of ['drakon', 'mermaid-flowchart']) {
  test('rolls back a rejected map requested during an edit in ' + scene, async ({ page }) => {
    await openApp(page, 'scene=' + scene + '&mode=plan&drawer=controls&motion=reduce');
    const original = page.url();
    const editor = page.getByRole('textbox', { name: 'Mermaid source' });
    if (scene === 'drakon') {
      await button(page, 'Late').click();
    } else {
      await editor.fill((await editor.inputValue()).replace('Issue refund', 'Send refund'));
    }
    await refuseNextMap(page);
    await button(page, 'Light').evaluate((light: HTMLButtonElement, changeTheme) => {
      const stop = window.appTrace.engine!.interaction.subscribe(() => {
        stop();
        history.replaceState(
          null,
          '',
          '?scene=placement-modes&placement=docked&mode=plan&drawer=controls&motion=reduce',
        );
        window.dispatchEvent(new PopStateEvent('popstate'));
        if (changeTheme) {
          light.click();
        }
      });
    }, scene === 'mermaid-flowchart');
    await button(page, scene === 'drakon' ? 'Guarded' : 'Apply').click();
    await expect(page.getByRole('alert')).toBeVisible();
    await waitIdle(page);
    const actual = new URL(page.url());
    if (scene === 'mermaid-flowchart') {
      expect(actual.searchParams.get('night')).toBe('0');
      actual.searchParams.delete('night');
      await expect(button(page, 'Light')).toHaveAttribute('aria-pressed', 'true');
    }
    expect(actual.href).toBe(original);
    const picker = page.getByLabel('Scene preset');
    await expect(picker).toHaveValue(scene);
    if (scene === 'drakon') {
      await expect(button(page, 'Guarded')).toHaveAttribute('aria-pressed', 'true');
      await expect(button(page, 'Late')).toHaveAttribute('aria-pressed', 'true');
      await button(page, 'Current').click();
    } else {
      await expect(editor).toHaveValue(/Send refund/);
      await button(page, 'Send refund · C').click();
    }
    await button(page, 'Light').click();
    await waitIdle(page);
    await expect(picker).toHaveValue(scene);
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await page.evaluate(() => window.appTrace.readTarget!('gate'))).toBeNull();
    expect(
      await page.evaluate(
        (id) => !!window.appTrace.readTarget!(id),
        scene === 'drakon' ? 'guard' : 'C',
      ),
    ).toBe(true);
  });
}

async function rejectPlacedMap(page: Page, previous = 'mermaid-flowchart') {
  await refuseNextMap(page);
  await page.getByLabel('Scene preset').selectOption('placement-modes');
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByLabel('Scene preset')).toHaveValue(previous);
}

test('returns to the selected DRAKON visit after a rejected map and clears it on a successful switch', async ({
  page,
}) => {
  await openApp(page, 'scene=drakon&drawer=controls&motion=reduce');
  await button(page, 'Guarded').click();
  await button(page, 'Late').click();
  await page.getByRole('list', { name: 'Visits' }).getByRole('button', { name: 'Load A' }).click();
  await waitIdle(page);
  const before = await frame(page);
  expect(before).toMatchObject({ selection: ['load'], focusedId: 'load' });
  await rejectPlacedMap(page, 'drakon');
  await waitIdle(page);
  await expect(button(page, 'Guarded')).toHaveAttribute('aria-pressed', 'true');
  await expect(button(page, 'Late')).toHaveAttribute('aria-pressed', 'true');
  expect(await frame(page)).toMatchObject({
    selection: ['load'],
    focusedId: 'load',
    origin: before.origin,
    stats: { submittedInstances: before.stats.submittedInstances },
  });
  const picker = page.getByLabel('Scene preset');
  await picker.selectOption('placement-modes');
  await button(page, 'Docked').click();
  await button(page, 'Cross').click();
  await waitIdle(page);
  expect(await frame(page)).toMatchObject({
    selection: [],
    focusedId: null,
    stats: { edgeHighlight: { edgeId: 'Cross', status: 'shown' } },
  });
  await picker.selectOption('drakon');
  await waitIdle(page);
  await expect(button(page, 'Before')).toHaveAttribute('aria-pressed', 'true');
  await expect(button(page, 'Late')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect((await frame(page)).stats.edgeHighlight).toBeNull();
});

test('keeps the edited sheet usable when a theme change follows a rejected map', async ({
  page,
}) => {
  await openApp(page, 'scene=mermaid-flowchart&drawer=controls');
  const editor = page.getByRole('textbox', { name: 'Mermaid source' });
  await button(page, 'Issue refund · C').click();
  await button(page, 'No → C').click();
  const draft = (await editor.inputValue()).replace('Issue refund', 'Send refund');
  await editor.fill(draft);
  await waitIdle(page);
  const before = await frame(page);
  await button(page, 'Light').evaluate((light: HTMLButtonElement) => {
    const engine = window.appTrace.engine!;
    const install = engine.setScene.bind(engine);
    engine.setScene = (...args: unknown[]) => {
      const result = Reflect.apply(install, engine, args) as null;
      // The restored sheet gets its own interaction controller.
      const scene = args[0];
      if (scene && typeof scene === 'object' && 'kind' in scene && scene.kind === 'diagram') {
        engine.setScene = install;
        const stop = engine.interaction.subscribe(() => {
          if (engine.interaction.selection.includes('C')) {
            stop();
            light.click();
          }
        });
      }
      return result;
    };
  });
  await rejectPlacedMap(page);
  await expect(button(page, 'Light')).toHaveAttribute('aria-pressed', 'true');
  const url = new URL(page.url());
  expect(url.searchParams.get('scene')).toBe('mermaid-flowchart');
  expect(url.searchParams.get('night')).toBe('0');
  await expect(editor).toHaveValue(draft);
  await expect(button(page, 'No → C')).toHaveAttribute('aria-pressed', 'true');
  await waitIdle(page);
  expect(await frame(page)).toMatchObject({
    selection: ['C'],
    focusedId: 'C',
    origin: before.origin,
    stats: { submittedInstances: before.stats.submittedInstances },
  });
  expect(await page.evaluate(() => !!window.appTrace.readTarget?.('C'))).toBe(true);
  await button(page, 'Apply').click();
  await waitIdle(page);
  await expect(button(page, 'Send refund · C')).toBeVisible();
});

test('resumes reading at the selection without keyboard focus after a rejected map', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await openApp(page, 'scene=mermaid-flowchart&drawer=controls&motion=reduce');
  await button(page, 'Issue refund · C').press('Enter');
  await page.getByRole('application').press('Escape');
  await button(page, 'Controls').press('Enter');
  await waitIdle(page);
  const before = await frame(page);
  expect(before).toMatchObject({ selection: ['C'], focusedId: null });
  await rejectPlacedMap(page);
  await waitIdle(page);
  expect(await frame(page)).toMatchObject({
    selection: ['C'],
    focusedId: null,
    origin: before.origin,
  });
});

test('recovers the reading state when a map is rejected during context loss', async ({ page }) => {
  await openApp(page, 'scene=mermaid-flowchart&drawer=controls&motion=reduce');
  await button(page, 'Issue refund · C').click();
  await button(page, 'No → C').click();
  await waitIdle(page);
  const before = await frame(page);
  const extension = await page.evaluateHandle(() => {
    const [context] = window.appTrace.contexts;
    return context!.getExtension('WEBGL_lose_context')!;
  });
  await extension.evaluate((ext) => ext.loseContext());
  await page.waitForFunction(() => window.appTrace.states.at(-1) === 'lost');
  await rejectPlacedMap(page);
  await extension.evaluate((ext) => ext.restoreContext());
  await page.waitForFunction(() => window.appTrace.states.at(-1) === 'ready');
  const loss = await page.evaluate(() => {
    const trace = window.appTrace;
    const [gl] = trace.contexts;
    const unexpected = trace.errors.filter((error) => error !== gl!.CONTEXT_LOST_WEBGL);
    const count = trace.losses;
    trace.losses = 0;
    trace.errors.length = 0;
    return { count, unexpected };
  });
  expect(loss).toEqual({ count: 1, unexpected: [] });
  await waitIdle(page);
  await expect(button(page, 'No → C')).toHaveAttribute('aria-pressed', 'true');
  expect(await frame(page)).toMatchObject({
    selection: ['C'],
    focusedId: 'C',
    origin: before.origin,
    stats: { submittedInstances: before.stats.submittedInstances },
  });
});

for (const mode of ['plan', 'isometric'] as const) {
  test(`keeps a hidden route and limits focus restoration to one placement in ${mode}`, async ({
    page,
  }) => {
    await openApp(page, preset + '&placement=docked&mode=' + mode);
    await expect(button(page, 'Docked')).toHaveAttribute('aria-pressed', 'true');
    await selectMarker(page);
    await button(page, 'Inner').click();
    const status = page.getByRole('group', { name: 'Highlight edge' }).getByRole('status');
    const label = 'Inner · marker.south → tower.entry · ';
    await expect(status).toHaveText(label + 'shown');
    async function collapse() {
      expect(await zoomTo(page, 0.25)).toMatchObject({
        selection: ['marker'],
        focusedId: 'root',
        stats: {
          viewMode: mode,
          detail: 'summary',
          edgeHighlight: { edgeId: 'Inner', status: 'hidden' },
        },
      });
      await expect(button(page, 'Inner')).toHaveAttribute('aria-pressed', 'true');
      await expect(status).toHaveText(label + 'hidden');
    }
    for (const reject of [false, true]) {
      await collapse();
      if (reject) {
        await refuseNextMap(page);
        await page.getByLabel('Scene preset').selectOption('nested-graph');
        await expect(page.getByRole('alert')).toBeVisible();
        await waitIdle(page);
      }
      expect(await zoomTo(page, 12)).toMatchObject({
        selection: ['marker'],
        focusedId: 'marker',
        stats: { detail: 'full', edgeHighlight: { edgeId: 'Inner', status: 'shown' } },
      });
      await page.getByRole('application').press('Enter');
      await expect.poll(async () => (await frame(page)).selection).toEqual(['marker']);
    }
    await collapse();
    await button(page, 'Separated').click();
    await expect(status).toHaveText(label + 'shown');
    await waitIdle(page);
    expect(new URL(page.url()).searchParams.has('placement')).toBe(false);
    expect(await page.evaluate(() => window.appTrace.sceneChanges)).toBe(2);
    expect(await frame(page)).toMatchObject({
      selection: ['marker'],
      focusedId: 'root',
      stats: {
        viewMode: mode,
        detail: 'full',
        edgeHighlight: { edgeId: 'Inner', status: 'shown' },
      },
    });
  });
}

function holdRequests(page: Page, kind: 'part' | 'edge') {
  return page.evaluateHandle((kind) => {
    const read = window.fetch.bind(window);
    const pending: AbortSignal[] = [];
    const match = kind === 'edge' ? /\/held\.json$/ : /\/precomputed\/[1-9]\d*\.bin$/;
    window.fetch = (url, init) => {
      if (typeof url === 'string' && match.test(url) && init?.signal) {
        const signal = init.signal;
        pending.push(signal);
        return new Promise<Response>((_, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }
      return read(url, init);
    };
    return pending;
  }, kind);
}

test('keeps loading the map root when Back rejects a placed scene', async ({ page }) => {
  await openApp(page, 'scene=placement-modes&placement=docked&drawer=assets&motion=reduce');
  await page.evaluate(() => history.pushState(null, '', location.href));
  await button(page, 'Controls').click();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const root = '**/assets/precomputed/0.bin';
  let reads = 0;
  await page.route(root, async (route) => {
    reads++;
    await pending;
    await route.fallback();
  });
  const picker = page.getByLabel('Scene preset');
  await picker.selectOption('precomputed');
  await expect.poll(() => reads).toBe(1);
  const original = page.url();
  await refuseNextMap(page);
  await page.goBack();
  await expect(page.getByRole('alert')).toContainText('Could not apply settings');
  await expect(picker).toHaveValue('precomputed');
  expect(page.url()).toBe(original);
  release();
  await waitForMapDetails(page);
  await waitIdle(page);
  await expect(page.getByLabel('Edge ID')).toBeEnabled();
  expect(reads).toBe(1);
});

test('keeps the active map and its lookup when Back rejects a different drawer and scene', async ({
  page,
}) => {
  await openApp(page, 'scene=placement-modes&placement=docked&drawer=assets&motion=reduce');
  await page.evaluate(() => history.pushState(null, '', location.href));
  await button(page, 'Controls').click();
  await page.getByLabel('Scene preset').selectOption('precomputed');
  const field = page.getByLabel('Edge ID');
  await field.fill('e13');
  await field.press('Enter');
  const row = button(page, 'e13 · n1.door1 → n13.door13');
  await row.click();
  await expect(page.getByText('Last frame · e13 · shown')).toBeVisible();
  const original = page.url();
  const held = await holdRequests(page, 'edge');
  await field.fill('held');
  await field.press('Enter');
  await expect(page.getByText('Loading edges…')).toBeVisible();
  await refuseNextMap(page);
  await page.goBack();
  await expect(page.getByRole('alert')).toContainText('Could not apply settings');
  await waitIdle(page);
  expect(page.url()).toBe(original);
  expect(await held.evaluate((signals) => signals.map((s) => s.aborted))).toEqual([false]);
  await expect(field).toHaveValue('held');
  await expect(row).toBeVisible();
  await expect(button(page, 'Go to n13')).toBeEnabled();
  await button(page, 'Off').click();
  await waitIdle(page);
  expect((await frame(page)).stats.edgeHighlight).toBeNull();
  await page.getByLabel('Scene preset').selectOption('placement-modes');
  await expect(button(page, 'Separated')).toBeVisible();
  expect(await held.evaluate((signals) => signals.map((s) => s.aborted))).toEqual([true]);
  await held.dispose();
});

test('returns from Assets to a placed graph while map parts are still loading', async ({
  page,
}) => {
  await openApp(page, preset + '&placement=docked');
  await page.evaluate(() => history.pushState(null, '', location.href));
  const held = await holdRequests(page, 'part');
  await page.getByLabel('Scene preset').selectOption('precomputed');
  await button(page, 'Assets').click();
  await page.waitForFunction(() => window.appTrace.previews.length > 0);
  await expect.poll(() => held.evaluate((reads) => reads.length)).toBeGreaterThan(0);

  await page.goBack();
  await expect(button(page, 'Docked')).toHaveAttribute('aria-pressed', 'true');
  expect(await held.evaluate((reads) => reads.every((signal) => signal.aborted))).toBe(true);
  expect(await page.evaluate(() => window.appTrace.previews.length)).toBe(0);
  await button(page, 'Cross').click();
  await waitIdle(page);
  expect((await frame(page)).stats.edgeHighlight).toMatchObject({
    edgeId: 'Cross',
    status: 'shown',
  });
});
