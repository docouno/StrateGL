import { expect, test, type Page } from '@playwright/test';
import type { AccessibilityHandle, InteractionController, ViewportCamera } from 'strategl';

interface Fixture {
  controller: InteractionController;
  camera: ViewportCamera;
  handle: AccessibilityHandle;
  indexCount: number;
  requests: readonly string[][];
  setScene(count: number): void;
}

declare global {
  interface Window {
    focusFixture: Fixture;
  }
}

async function mount(
  page: Page,
  { count = 100, controlled = false, original = false } = {},
): Promise<void> {
  const prior = original
    ? 'role="region" tabindex="-1" aria-roledescription="map" aria-activedescendant="prior"'
    : '';
  await page.route('https://focus.test/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (/^\/[\w-]+\.mjs$/.test(path)) {
      await route.fulfill({
        path: '../../packages/strategl/dist' + path,
        contentType: 'text/javascript',
      });
      return;
    }
    await route.fulfill({
      contentType: 'text/html',
      body: `
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <script type="importmap">{"imports":{"strategl":"/index.mjs","strategl/layout":"/layout.mjs"}}</script>
      <style>#graph { width: 400px; height: 240px; position: relative; }</style>
      <div id="graph" aria-label="" ${prior}>
        <canvas tabindex="-1"></canvas>
        <input tabindex="-1" aria-label="Editor">
        <div id="shadow-host"></div>
        <div id="editable" tabindex="-1" contenteditable="true">Editable text</div>
      </div>
      <button id="outside">Outside</button><div id="secondary"></div>`,
    });
  });
  await page.goto('https://focus.test/');
  await page.evaluate(
    async ({ count, controlled }) => {
      const {
        attachAccessibility,
        attachViewportNavigation,
        createInteractionController,
        createViewportCamera,
      } = await import('strategl');
      const { buildFlatScene, buildSpatialIndex, packScene } = await import('strategl/layout');
      const origin = { u: 1e6, v: -1e6 };
      const sceneFor = (count: number) =>
        packScene(
          count > 0
            ? buildFlatScene({ nodeCount: count, origin })
            : {
                origin,
                containers: [],
                fragments: [],
                nodes: [],
                landmarks: [],
                placements: [],
                corridors: [],
                edges: [],
                routes: [],
              },
        );
      const snapshot = sceneFor(count);
      const index = buildSpatialIndex(snapshot);
      const requests: string[][] = [];
      const controller = createInteractionController({
        snapshot,
        ...(controlled
          ? {
              selection: [],
              onSelectionChange: (event) => requests.push([...event.next]),
            }
          : {}),
      });
      const camera = createViewportCamera({ centerU: origin.u, centerV: origin.v });
      const surface = document.getElementById('graph')!;
      attachViewportNavigation(surface, camera);
      const handle = attachAccessibility(surface, { controller, camera });
      window.focusFixture = {
        controller,
        camera,
        handle,
        indexCount: index.entityCount,
        requests,
        setScene: (count) => controller.setScene(sceneFor(count)),
      };
    },
    { count, controlled },
  );
}

async function current(page: Page) {
  return page.evaluate(() => {
    const { controller, camera } = window.focusFixture;
    const surface = document.getElementById('graph')!;
    const root = surface.querySelector('[data-strategl-a11y="root"]')!;
    const tree = root.querySelector('[role="tree"]')!;
    const activeId = surface.getAttribute('aria-activedescendant');
    const entry = activeId ? document.getElementById(activeId) : null;
    return {
      activeId,
      focus: controller.focusedId,
      selection: controller.selection,
      pose: [camera.centerU, camera.centerV, camera.zoom],
      lives: [...root.querySelectorAll('[role="status"]')].map((e) => e.textContent),
      label: entry?.getAttribute('aria-label'),
      selected: entry?.getAttribute('aria-selected'),
      size: entry?.getAttribute('aria-setsize'),
      treeHidden: tree.getAttribute('aria-hidden'),
    };
  });
}

type KeyModifiers = Pick<KeyboardEventInit, 'ctrlKey' | 'altKey' | 'metaKey' | 'isComposing'>;

async function dispatchKey(page: Page, key: string, init: KeyModifiers = {}) {
  return page.evaluate(
    ({ key, init }) => {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init, key });
      document.getElementById('graph')!.dispatchEvent(event);
      return event.defaultPrevented;
    },
    { key, init },
  );
}

test('uses the installed coordinates and row identities for keyboard traversal and ARIA', async ({
  page,
}) => {
  await mount(page);
  for (const mode of ['native', 'delegate', 'external', 'instrumented'] as const) {
    if (mode !== 'native') {
      await page.evaluate(async (mode) => {
        const { attachAccessibility } = await import('strategl');
        const fixture = window.focusFixture;
        fixture.handle.dispose();
        fixture.setScene(0);
        const original = fixture.controller;
        const read = original.getTarget;
        const lookup = (id: string) => read(id);
        if (mode === 'instrumented') {
          original.getTarget = lookup;
        }
        const controller =
          mode === 'instrumented'
            ? original
            : new Proxy(original, {
                get(target, key): unknown {
                  return mode === 'external' && key === 'getTarget'
                    ? lookup
                    : Reflect.get(target, key);
                },
              });
        fixture.handle = attachAccessibility(document.getElementById('graph')!, {
          controller,
          camera: fixture.camera,
        });
      }, mode);
    }
    await page.locator('#graph').focus();
    for (const field of ['u', 'entityIndex', 'id'] as const) {
      // An independent lookup owns its own order. Check that the adapter never
      // uses its row address to announce a different ID in the host snapshot.
      if (mode === 'external' && field !== 'entityIndex') {
        continue;
      }
      await page.evaluate(async (field) => {
        const { packScene, layoutGraph } = await import('strategl/layout');
        const snapshot = packScene(
          layoutGraph(
            {
              containers: [{ id: 'root', parentId: null }],
              nodes: [
                { id: 'a', containerId: 'root' },
                { id: 'b', containerId: 'root' },
              ],
              landmarks: [],
              edges: [],
            },
            { minFreeSlots: 0, reserveRatio: 0 },
          ),
        );
        let installed = false;
        if (field === 'id') {
          const first = snapshot.nodes[0]!;
          Object.defineProperty(snapshot.nodes, 0, {
            value: new Proxy(first, {
              get(record, key): unknown {
                return installed && key === 'id' ? 'b' : Reflect.get(record, key);
              },
            }),
          });
        } else {
          const table = snapshot.chunks[0]!.nodes;
          const column = table[field];
          const swapped = column.slice().reverse();
          Object.defineProperty(table, field, { get: () => (installed ? swapped : column) });
        }
        window.focusFixture.controller.setScene(snapshot);
        installed = true;
      }, field);
      if (mode === 'external') {
        await page.evaluate(() => window.focusFixture.controller.setFocus('a'));
      } else {
        expect(await dispatchKey(page, 'Home')).toBe(true);
        expect((await current(page)).focus).toBe('root');
        expect(await dispatchKey(page, ']')).toBe(true);
      }
      expect(await current(page)).toMatchObject({ focus: 'a', label: 'Node a, in root' });
      expect(await dispatchKey(page, 'Enter')).toBe(true);
      expect((await current(page)).selection, `${field}, ${mode}`).toEqual(['a']);
      await page.evaluate(() => window.focusFixture.controller.clearSelection());
    }
  }
});

test('virtualizes a 10,000-node graph and keeps camera and focus keys independent', async ({
  page,
}) => {
  await mount(page, { count: 10_000 });
  const surface = page.locator('#graph');
  const root = surface.locator('[data-strategl-a11y="root"]');
  await expect(surface).toHaveAttribute('role', 'application');
  await expect(surface).toHaveAttribute('aria-roledescription', 'spatial graph');
  await expect(surface).toHaveAttribute('aria-label', 'Spatial graph');
  await expect(root.locator('div')).toHaveCount(5);
  await expect(root.locator('[role="tree"] > [role="treeitem"]')).toHaveCount(2);
  await expect(
    root.locator(':scope > [role="status"][aria-live="polite"][aria-atomic="true"]'),
  ).toHaveCount(2);
  expect(await page.evaluate(() => window.focusFixture.indexCount)).toBe(10_001);

  await surface.focus();
  await page.keyboard.press('Home');
  const first = await current(page);
  expect(first).toMatchObject({
    focus: 'root',
    label: 'Container root, 10001 items',
    lives: ['', ''],
  });
  const tree = surface.getByRole('tree', { name: 'Spatial graph' });
  await expect(tree.getByRole('treeitem')).toHaveCount(1);
  await expect(tree.getByRole('treeitem')).toHaveAccessibleName('Container root, 10001 items');

  expect(await dispatchKey(page, ']', { ctrlKey: true, altKey: true })).toBe(true);
  const second = await current(page);
  expect(second).toMatchObject({
    focus: 'landmark',
    label: 'Landmark landmark (fixture), in root',
    lives: ['', ''],
  });
  expect(first.activeId).toMatch(/-0$/);
  expect(second.activeId).toMatch(/-1$/);
  expect(await dispatchKey(page, '[', { altKey: true })).toBe(true);
  expect((await current(page)).activeId).toBe(first.activeId);
  expect(await dispatchKey(page, ']', { ctrlKey: true })).toBe(false);
  expect(await dispatchKey(page, ']', { metaKey: true })).toBe(false);
  expect(await dispatchKey(page, ']', { isComposing: true })).toBe(false);

  await page.evaluate(() => window.focusFixture.controller.setFocus('node-5057'));
  const before = await current(page);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('=');
  const after = await current(page);
  expect(after.focus).toBe(before.focus);
  expect(after.pose[0]).not.toBe(before.pose[0]);
  expect(after.pose[2]).toBe(before.pose[2]! * 1.25);
  await page.keyboard.press('Shift+ArrowRight');
  expect(await current(page)).toMatchObject({ focus: 'node-4958', pose: after.pose });

  await page.evaluate(() => {
    const { camera, controller } = window.focusFixture;
    camera.setViewMode('plan');
    controller.setFocus('node-5057');
  });
  await page.keyboard.press('Shift+ArrowRight');
  expect((await current(page)).focus).toBe('node-5058');
  await page.keyboard.press('Enter');
  expect(await current(page)).toMatchObject({ selection: ['node-5058'], selected: 'true' });
  await page.keyboard.down('Shift');
  await page.keyboard.down('Space');
  await page.keyboard.down('Space');
  await page.keyboard.up('Space');
  await page.keyboard.up('Shift');
  expect(await current(page)).toMatchObject({ selection: [], selected: 'false' });
  await page.keyboard.press('Control+Enter');
  expect(await current(page)).toMatchObject({ selection: ['node-5058'], selected: 'true' });
  await page.keyboard.press('Control+Space');
  expect(await current(page)).toMatchObject({ selection: [], selected: 'false' });
  await page.keyboard.press('Space');
  await page.keyboard.down('Escape');
  await page.keyboard.down('Escape');
  await page.keyboard.up('Escape');
  expect(await current(page)).toMatchObject({
    activeId: null,
    focus: null,
    selection: ['node-5058'],
    treeHidden: 'true',
  });
  expect((await current(page)).lives).toContain('Graph focus cleared.');
  await page.keyboard.press('Escape');
  expect((await current(page)).selection).toEqual([]);
  expect(await dispatchKey(page, 'Escape')).toBe(false);

  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('End');
    await page.keyboard.press('[');
    await page.keyboard.press(']');
    await page.keyboard.press('Home');
  }
  await expect(root.locator('div')).toHaveCount(5);
  await expect(surface).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('#outside')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(surface).toBeFocused();
});

test('preserves active metadata and keyboard intent when a controller returns selection copies', async ({
  page,
}) => {
  await mount(page, { controlled: true });
  await page.evaluate(async () => {
    const { attachAccessibility } = await import('strategl');
    const fixture = window.focusFixture;
    fixture.handle.dispose();
    const controller = new Proxy(fixture.controller, {
      get(target, key): unknown {
        return key === 'selection' ? [...target.selection] : Reflect.get(target, key);
      },
    });
    fixture.handle = attachAccessibility(document.getElementById('graph')!, {
      controller,
      camera: fixture.camera,
    });
  });
  await page.locator('#graph').focus();
  await page.keyboard.press('Home');
  const first = await current(page);
  expect(first).toMatchObject({
    focus: 'root',
    label: 'Container root, 101 items',
    selected: 'false',
  });
  await page.keyboard.press('Enter');
  expect(await page.evaluate(() => window.focusFixture.requests)).toEqual([['root']]);
  await page.evaluate(() => window.focusFixture.controller.sync({ selection: ['root'] }));
  const selected = await current(page);
  expect(selected).toMatchObject({
    activeId: first.activeId,
    selection: ['root'],
    selected: 'true',
  });
  expect(selected.lives).toContain('Selected Container root, 101 items. 1 item selected.');

  await page.keyboard.press('Shift+Space');
  await page.evaluate(() => {
    const { controller } = window.focusFixture;
    // An unrelated notification must leave the pending toggle intact.
    controller.setHover('node-0');
    controller.sync({ selection: [] });
  });
  expect((await current(page)).lives).toContain(
    'Deselected Container root, 101 items. 0 items selected.',
  );
});

test('updates metadata and announces only committed controlled selection', async ({ page }) => {
  await mount(page, { controlled: true });
  const surface = page.locator('#graph');
  await surface.focus();
  await page.evaluate(() => {
    const { controller } = window.focusFixture;
    controller.sync({ selection: ['node-0'] });
    controller.setFocus('node-1');
  });
  const initial = await current(page);
  await page.keyboard.press('Enter');
  expect((await current(page)).lives).toEqual(initial.lives);
  expect(await page.evaluate(() => window.focusFixture.requests)).toEqual([['node-1']]);
  await page.evaluate(() => window.focusFixture.controller.sync({ selection: ['node-1'] }));
  expect((await current(page)).lives).toContain('Selected Node node-1, in root. 1 item selected.');

  await page.evaluate(() =>
    window.focusFixture.controller.sync({ selection: ['node-1', 'node-2', 'node-3'] }),
  );
  expect((await current(page)).lives).toContain('3 items selected.');
  // Reordering the same selection set must not emit a spurious live announcement.
  const beforeReorder = (await current(page)).lives;
  await page.evaluate(() =>
    window.focusFixture.controller.sync({ selection: ['node-3', 'node-1', 'node-2'] }),
  );
  expect((await current(page)).lives).toEqual(beforeReorder);
  await page.evaluate(() =>
    window.focusFixture.controller.sync({ selection: ['node-1', 'node-2'] }),
  );
  expect((await current(page)).lives).toContain(
    'Deselected Node node-3, in root. 2 items selected.',
  );
  // Single-item add fast-path for both known and unknown controlled IDs.
  await page.evaluate(() =>
    window.focusFixture.controller.sync({ selection: ['node-1', 'node-2', 'node-3'] }),
  );
  expect((await current(page)).lives).toContain('Selected Node node-3, in root. 3 items selected.');
  await page.evaluate(() =>
    window.focusFixture.controller.sync({ selection: ['node-1', 'node-2', 'node-3', 'ghost-id'] }),
  );
  expect((await current(page)).lives).toContain('4 items selected.');
  await page.evaluate(() =>
    window.focusFixture.controller.sync({ selection: ['node-1', 'node-2'] }),
  );
  await page.keyboard.press('Enter');
  await page.evaluate(() => window.focusFixture.controller.sync({ selection: ['node-1'] }));
  expect((await current(page)).lives).toContain('Selected Node node-1, in root. 1 item selected.');

  await page.keyboard.press('Shift+Space');
  // Auto-repeat on a held selection key must not wipe pending intent before async sync().
  await page.evaluate(() => {
    document.querySelector('#graph')!.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: ' ',
        shiftKey: true,
        repeat: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await page.evaluate(() => window.focusFixture.controller.sync({ selection: [] }));
  expect((await current(page)).lives).toContain(
    'Deselected Node node-1, in root. 0 items selected.',
  );

  // Controlled no-op Enter after declined Shift+Space resets stale toggle-off intent.
  await page.evaluate(() => window.focusFixture.controller.sync({ selection: ['node-1'] }));
  await page.keyboard.press('Shift+Space');
  await page.keyboard.press('Enter');
  await page.evaluate(() => window.focusFixture.controller.sync({ selection: [] }));
  expect((await current(page)).lives).toContain('Selection cleared.');

  // Non-a11y keys (ArrowRight handled by viewport navigation) must clear stale pending intent.
  await page.evaluate(() => window.focusFixture.controller.sync({ selection: ['node-1'] }));
  await page.keyboard.press('Shift+Space');
  await page.keyboard.press('ArrowRight');
  await page.evaluate(() => window.focusFixture.controller.sync({ selection: [] }));
  expect((await current(page)).lives).toContain('Selection cleared.');

  await page.evaluate(() => window.focusFixture.controller.sync({ selection: ['node-1'] }));
  await page.keyboard.press('Shift+Space');
  const declined = await current(page);
  expect(declined).toMatchObject({ selection: ['node-1'], selected: 'true' });
  await surface.click({ position: { x: 360, y: 210 } });
  await page.evaluate(() => window.focusFixture.controller.sync({ selection: [] }));
  expect((await current(page)).lives).toContain('Selection cleared.');

  await page.evaluate(() => window.focusFixture.controller.sync({ selection: ['node-1'] }));
  await page.keyboard.press('Shift+Space');
  await page.locator('#outside').focus();
  await surface.focus();
  await page.evaluate(() => window.focusFixture.controller.sync({ selection: [] }));
  expect((await current(page)).lives).toContain('Selection cleared.');

  await page.evaluate(() => window.focusFixture.setScene(110));
  expect(await current(page)).toMatchObject({ activeId: initial.activeId, size: '111' });
  await page.locator('#outside').focus();
  const silent = (await current(page)).lives;
  await page.evaluate(() => {
    window.focusFixture.controller.sync({ selection: ['node-1'] });
    window.focusFixture.setScene(0);
  });
  expect(await current(page)).toMatchObject({
    activeId: null,
    treeHidden: 'true',
    lives: silent,
    selection: ['node-1'],
  });
  await surface.focus();
  await page.keyboard.press('Home');
  const empty = await current(page);
  expect(empty.lives).toContain('No graph items.');
  await page.keyboard.press('Shift+ArrowLeft');
  expect((await current(page)).lives).toEqual([...empty.lives].reverse());
});

test('drops interrupted announcements before describing a replacement scene', async ({ page }) => {
  await mount(page, { count: 101, controlled: true });
  await page.evaluate(async () => {
    const { attachAccessibility } = await import('strategl');
    const { controller, camera, handle } = window.focusFixture;
    const surface = document.getElementById('graph')!;
    handle.dispose();
    controller.sync({ selection: ['node-1', 'node-2'] });
    window.focusFixture.handle = attachAccessibility(surface, {
      controller,
      camera,
      describeTarget(target) {
        if (controller.getTarget('node-100') === null) {
          controller.sync({ selection: ['node-100', 'node-2', 'node-1'] });
        }
        return target.id;
      },
      formatAnnouncement(event) {
        if (event.type !== 'select') {
          return '';
        }
        if (controller.getTarget('node-100')) {
          window.focusFixture.setScene(100);
        }
        return 'Selected ' + event.target.id;
      },
    });
    surface.focus();
    controller.setFocus('node-0');
    controller.sync({ selection: ['node-1', 'node-2', 'node-100'] });
  });
  expect(await current(page)).toMatchObject({
    label: 'node-0',
    selection: ['node-100', 'node-2', 'node-1'],
    lives: ['', ''],
  });
});

test('supports an embedded shadow surface, protects editors and restores borrowed attributes', async ({
  page,
}) => {
  await mount(page, { original: true });
  const surface = page.locator('#graph');
  await surface.focus();
  await page.keyboard.press('Home');
  await page.evaluate(async () => {
    const { attachAccessibility } = await import('strategl');
    const { controller, camera } = window.focusFixture;
    const shadow = document.getElementById('secondary')!.attachShadow({ mode: 'open' });
    shadow.innerHTML =
      '<div id="shadow-label">Second graph</div><div id="shadow-graph" aria-labelledby="shadow-label"><canvas></canvas></div>';
    const graph = shadow.getElementById('shadow-graph')!;
    attachAccessibility(graph, {
      controller,
      camera,
      describeTarget: ({ id }) => 'Graph item ' + id,
      formatAnnouncement: (event) => (event.type === 'focus' ? 'Focus: ' + event.target.id : ''),
    });
    const host = document.getElementById('shadow-host')!;
    host.attachShadow({ mode: 'open' }).innerHTML =
      '<input aria-label="Shadow editor" type="text">';
  });
  const secondary = page.locator('#shadow-graph');
  await expect(secondary.getByRole('tree', { name: 'Second graph' })).toHaveCount(1);
  const originalId = (await current(page)).activeId;
  expect(await secondary.getAttribute('aria-activedescendant')).not.toBe(originalId);
  await secondary.focus();
  await page.keyboard.press(']');
  await expect(secondary.getByRole('treeitem')).toHaveAccessibleName('Graph item landmark');
  await expect(secondary.getByText('Focus: landmark', { exact: true })).toHaveCount(1);

  const changed = await current(page);
  for (const editor of [
    page.getByRole('textbox', { name: 'Editor', exact: true }),
    page.getByRole('textbox', { name: 'Shadow editor' }),
    page.locator('#editable'),
  ]) {
    await editor.focus();
    await page.keyboard.press('End');
    await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('Enter');
    expect(await current(page)).toEqual(changed);
  }

  expect(
    await page.evaluate(async () => {
      const { attachAccessibility } = await import('strategl');
      const { controller, camera } = window.focusFixture;
      try {
        attachAccessibility(document.getElementById('graph')!, { controller, camera });
        return false;
      } catch (error) {
        return error instanceof RangeError;
      }
    }),
  ).toBe(true);

  await page.evaluate(() => {
    const { handle } = window.focusFixture;
    handle.dispose();
    handle.dispose();
  });
  await expect(surface.locator('[data-strategl-a11y]')).toHaveCount(0);
  await expect(surface).toHaveAttribute('role', 'region');
  await expect(surface).toHaveAttribute('tabindex', '-1');
  await expect(surface).toHaveAttribute('aria-label', '');
  await expect(surface).toHaveAttribute('aria-roledescription', 'map');
  await expect(surface).toHaveAttribute('aria-activedescendant', 'prior');
  await surface.focus();
  expect(await dispatchKey(page, 'Home')).toBe(false);
  expect(await page.evaluate(() => window.focusFixture.controller.focusedId)).toBe('landmark');

  // Host-owned attributes (non-empty aria-label, tabindex, aria-roledescription, or aria-labelledby)
  // updated while attached must survive dispose(), while borrowed attributes still restore cleanly.
  const hostOwned = await page.evaluate(async () => {
    const { attachAccessibility } = await import('strategl');
    const { controller, camera } = window.focusFixture;

    const el = document.createElement('div');
    el.setAttribute('role', 'region');
    el.setAttribute('tabindex', '0');
    el.setAttribute('aria-label', 'Workspace A');
    el.setAttribute('aria-roledescription', 'map');
    el.setAttribute('aria-activedescendant', 'prior');
    document.body.append(el);
    const h1 = attachAccessibility(el, { controller, camera });
    el.setAttribute('aria-label', 'Workspace B');
    el.setAttribute('tabindex', '-1');
    el.setAttribute('aria-roledescription', 'canvas');
    h1.dispose();
    const afterExplicit = {
      role: el.getAttribute('role'),
      tabindex: el.getAttribute('tabindex'),
      label: el.getAttribute('aria-label'),
      roleDescription: el.getAttribute('aria-roledescription'),
      active: el.getAttribute('aria-activedescendant'),
    };
    el.remove();

    const labelled = document.createElement('div');
    labelled.setAttribute('aria-labelledby', 'outside');
    document.body.append(labelled);
    const h2 = attachAccessibility(labelled, { controller, camera });
    labelled.setAttribute('aria-label', 'Dynamic');
    h2.dispose();
    const afterLabelled = {
      role: labelled.getAttribute('role'),
      tabindex: labelled.getAttribute('tabindex'),
      label: labelled.getAttribute('aria-label'),
      roleDescription: labelled.getAttribute('aria-roledescription'),
      active: labelled.getAttribute('aria-activedescendant'),
    };
    labelled.remove();

    return { afterExplicit, afterLabelled };
  });
  expect(hostOwned).toEqual({
    afterExplicit: {
      role: 'region',
      tabindex: '-1',
      label: 'Workspace B',
      roleDescription: 'canvas',
      active: 'prior',
    },
    afterLabelled: {
      role: null,
      tabindex: null,
      label: 'Dynamic',
      roleDescription: null,
      active: null,
    },
  });
});

test('keeps focus consistent when accessibility callbacks change state or DOM focus', async ({
  page,
}) => {
  await mount(page);
  const proof = await page.evaluate(async () => {
    const { attachAccessibility, createInteractionController } = await import('strategl');
    const { controller, camera, handle } = window.focusFixture;
    const surface = document.getElementById('graph')!;
    const outside = document.getElementById('outside')!;
    handle.dispose();
    controller.setFocus('root');

    let frozenCallbacks = true;
    const before = attachAccessibility(surface, {
      controller,
      camera,
      describeTarget(target) {
        frozenCallbacks &&= Object.isFrozen(target);
        if (target.id === 'root') {
          controller.setFocus('node-0');
        }
        return target.id;
      },
    });
    surface.focus();
    const id = surface.getAttribute('aria-activedescendant')!;
    const label = document.getElementById(id)?.getAttribute('aria-label');
    surface.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    const selection = controller.selection;
    before.dispose();

    let announcements = 0;
    const after = attachAccessibility(surface, {
      controller,
      camera,
      formatAnnouncement(event) {
        if ('target' in event) {
          frozenCallbacks &&= Object.isFrozen(event.target);
        }
        announcements++;
        outside.focus();
        return 'Focus moved';
      },
    });
    surface.focus();
    controller.setFocus('node-1');
    const liveMessages = [...surface.querySelectorAll('[role="status"]')].map(
      (live) => live.textContent,
    );
    const activeElement = document.activeElement?.id;
    after.dispose();

    // Keyboard Enter replace from a multi-selection announces the target as selected,
    // then clears pending intent so a subsequent programmatic replace announces the diff.
    const replaceA11y = attachAccessibility(surface, { controller, camera });
    surface.focus();
    controller.setFocus('node-0');
    controller.select('node-0');
    controller.select('node-1', 'add');
    surface.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    const enterReplaceLive = [...surface.querySelectorAll('[role="status"]')]
      .map((live) => live.textContent)
      .find(Boolean);
    controller.select('node-1', 'add');
    controller.select('node-0', 'replace');
    const programmaticReplaceLive = [...surface.querySelectorAll('[role="status"]')]
      .map((live) => live.textContent)
      .find(Boolean);
    replaceA11y.dispose();

    // Throwing selection callback in controlled mode must clean up pending intent.
    let shouldThrow = true;
    const throwingController = createInteractionController({
      snapshot: controller.snapshot,
      selection: ['node-0'],
      onSelectionChange: () => {
        if (shouldThrow) {
          throw new Error('host callback failed');
        }
      },
    });
    const throwingA11y = attachAccessibility(surface, { controller: throwingController, camera });
    surface.focus();
    throwingController.setFocus('node-0');
    // Dispatching Shift+Space triggers controller.select() -> host callback throws -> pending must reset.
    let threwInKey = false;
    window.addEventListener(
      'error',
      (e) => {
        e.preventDefault();
        threwInKey = true;
      },
      { once: true },
    );
    surface.dispatchEvent(
      new KeyboardEvent('keydown', { key: ' ', shiftKey: true, bubbles: true, cancelable: true }),
    );
    shouldThrow = false;
    throwingController.sync({ selection: [] });
    const afterThrowLives = [...surface.querySelectorAll('[role="status"]')].map(
      (live) => live.textContent,
    );
    throwingA11y.dispose();

    // Controlled onSelectionChange that commits sync() before throwing must still flush
    // the committed selection to attachAccessibility (ARIA state and live announcement).
    const syncThrowController = createInteractionController({
      snapshot: controller.snapshot,
      selection: ['node-0'],
      onSelectionChange(event) {
        syncThrowController.sync({ selection: event.next });
        throw new Error('post-sync host failure');
      },
    });
    const syncThrowA11y = attachAccessibility(surface, {
      controller: syncThrowController,
      camera,
    });
    surface.focus();
    syncThrowController.setFocus('node-0');
    let syncThrew = false;
    try {
      syncThrowController.clearSelection();
    } catch {
      syncThrew = true;
    }
    const syncThrowActiveId = surface.getAttribute('aria-activedescendant')!;
    const syncThrowAriaSelected = document
      .getElementById(syncThrowActiveId)
      ?.getAttribute('aria-selected');
    const syncThrowLive = [...surface.querySelectorAll('[role="status"]')]
      .map((live) => live.textContent)
      .find(Boolean);
    syncThrowA11y.dispose();

    // Recover DOM attributes and live keyboard target after a one-off describeTarget exception.
    let throwDescribe = false;
    const recoverCtrl = createInteractionController({ snapshot: controller.snapshot });
    recoverCtrl.setFocus('node-0');
    const recoverA11y = attachAccessibility(surface, {
      controller: recoverCtrl,
      camera,
      describeTarget(target) {
        if (throwDescribe) {
          throwDescribe = false;
          throw new Error('transient describe failure');
        }
        return target.id;
      },
    });
    surface.focus();
    throwDescribe = true;
    try {
      recoverCtrl.select('node-0');
    } catch {
      // Expected transient describeTarget throw during selection sync.
    }
    // Hover-only commit must still repair dirty aria-selected because activeDomDirty stayed true.
    recoverCtrl.setHover('node-1');
    const repairedAriaSelected = document
      .getElementById(surface.getAttribute('aria-activedescendant')!)
      ?.getAttribute('aria-selected');

    throwDescribe = true;
    try {
      recoverCtrl.setFocus('node-1');
    } catch {
      // Expected transient describeTarget throw during focus sync.
    }
    // Pressing Enter must use live controller.focusedId ('node-1'), not stale closure 'node-0'.
    surface.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    const recoveredEnterSelection = recoverCtrl.selection;
    recoverA11y.dispose();

    // Reentrant controller.setScene(S2) inside describeTarget during selectionChanged must pair
    // controller.getTarget() with controller.snapshot (S2) instead of stale local snapshot (S1).
    const { packScene } = await import('strategl/layout');
    const makePairScene = (bU: number) =>
      packScene({
        origin: { u: 0, v: 0 },
        containers: [{ id: 'root', parentId: null }],
        fragments: [
          {
            fragmentId: 'ground',
            logicalContainerId: 'root',
            spatialHostId: 'root',
            role: 'primary',
            u: 0,
            v: 0,
            spanU: 60,
            spanV: 10,
          },
        ],
        nodes: [
          { id: 'a', containerId: 'root' },
          { id: 'b', containerId: 'root' },
        ],
        landmarks: [],
        placements: [
          { entityId: 'a', fragmentId: 'ground', u: 0, v: 0, baseZ: 0, heightEnvelope: 1 },
          { entityId: 'b', fragmentId: 'ground', u: bU, v: 0, baseZ: 0, heightEnvelope: 1 },
        ],
        edges: [],
        routes: [],
        corridors: [],
      });
    const sceneOneChunk = makePairScene(1); // 'a' and 'b' in chunk 0
    const sceneTwoChunks = makePairScene(40); // 'a' in chunk 0, 'b' in chunk 2

    // Duck-typed controller with initial missing focusedId activates aria-activedescendant once present.
    const ghostListeners = new Set<() => void>();
    const ghostBase = createInteractionController({ snapshot: sceneOneChunk });
    let ghostSnap = sceneOneChunk;
    const ghostCtrl = {
      ...ghostBase,
      get snapshot() {
        return ghostSnap;
      },
      get selection() {
        return ghostBase.selection;
      },
      get focusedId() {
        return 'ghost';
      },
      getTarget(targetId: string) {
        return targetId === 'ghost' && ghostSnap.nodes.some((n) => n.id === 'ghost')
          ? createInteractionController({ snapshot: ghostSnap }).getTarget('ghost')
          : null;
      },
      subscribe(fn: () => void) {
        ghostListeners.add(fn);
        return () => {
          ghostListeners.delete(fn);
        };
      },
    };
    const ghostA11y = attachAccessibility(surface, { controller: ghostCtrl, camera });
    const ghostBeforeActive = surface.getAttribute('aria-activedescendant');
    ghostSnap = packScene({
      origin: { u: 0, v: 0 },
      containers: [{ id: 'root', parentId: null }],
      fragments: [
        {
          fragmentId: 'ground',
          logicalContainerId: 'root',
          spatialHostId: 'root',
          role: 'primary',
          u: 0,
          v: 0,
          spanU: 16,
          spanV: 16,
        },
      ],
      nodes: [{ id: 'ghost', containerId: 'root', footprint: [1, 1] }],
      landmarks: [],
      placements: [
        { entityId: 'ghost', fragmentId: 'ground', u: 0, v: 0, baseZ: 0, heightEnvelope: 1 },
      ],
      edges: [],
      corridors: [],
      routes: [],
    });
    for (const fn of ghostListeners) {
      fn();
    }
    const ghostAfterActive = surface.getAttribute('aria-activedescendant');
    const ghostAfterLabel = ghostAfterActive
      ? document.getElementById(ghostAfterActive)?.getAttribute('aria-label')
      : null;
    ghostA11y.dispose();
    let replacedInDescribe = false;
    let describeCalls = 0;
    const reentrantController = createInteractionController({ snapshot: sceneOneChunk });
    const reentrantA11y = attachAccessibility(surface, {
      controller: reentrantController,
      camera,
      describeTarget: (t) => {
        describeCalls++;
        if (describeCalls === 2 && !replacedInDescribe) {
          replacedInDescribe = true;
          reentrantController.setScene(sceneTwoChunks);
        }
        return `Node ${t.id}`;
      },
    });
    surface.focus();
    reentrantController.setFocus('a');
    reentrantController.select('b');
    const reentrantLives = [...surface.querySelectorAll('[role="status"]')].map(
      (live) => live.textContent,
    );
    reentrantA11y.dispose();

    // Simultaneous controlled sync() + setFocus() inside onSelectionChange preserves keyboard intent.
    const comboController = createInteractionController({
      snapshot: sceneOneChunk,
      selection: ['a', 'b'],
      onSelectionChange: (event) => {
        comboController.sync({ selection: event.next });
        comboController.setFocus('b');
      },
    });
    const comboA11y = attachAccessibility(surface, { controller: comboController, camera });
    surface.focus();
    comboController.setFocus('a');
    surface.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    const comboLives = [...surface.querySelectorAll('[role="status"]')].map(
      (live) => live.textContent,
    );
    const comboFocused = comboController.focusedId;
    comboA11y.dispose();

    // Simultaneous focus+selection removal in setScene merges both live messages atomically.
    const merged = attachAccessibility(surface, { controller, camera, label: 'Custom map' });
    const treeLabel = surface.querySelector('[role="tree"]')?.getAttribute('aria-label');
    surface.focus();
    controller.setFocus('node-0');
    controller.select('node-0');
    window.focusFixture.setScene(0);
    const mergedLives = [...surface.querySelectorAll('[role="status"]')].map(
      (live) => live.textContent,
    );
    merged.dispose();

    // Option and surface validation rejects invalid inputs with RangeError (including SVGElement & missing getTarget).
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const noGetTarget = { ...controller, getTarget: undefined };
    const validationErrors = [
      () => attachAccessibility(null as unknown as HTMLElement, { controller, camera }),
      () => attachAccessibility(document as unknown as HTMLElement, { controller, camera }),
      () => attachAccessibility(svg as unknown as HTMLElement, { controller, camera }),
      () =>
        attachAccessibility(surface, null as unknown as Parameters<typeof attachAccessibility>[1]),
      () =>
        attachAccessibility(surface, {
          controller: noGetTarget as unknown as typeof controller,
          camera,
        }),
      () => attachAccessibility(surface, { controller, camera, label: '   ' }),
      () =>
        attachAccessibility(surface, {
          controller,
          camera: { mode: 'invalid' as 'plan', centerU: 0, centerV: 0 },
        }),
    ].map((call) => {
      try {
        call();
        return false;
      } catch (error) {
        return error instanceof RangeError;
      }
    });

    return {
      label,
      frozenCallbacks,
      selection,
      announcements,
      liveMessages,
      activeElement,
      treeLabel,
      enterReplaceLive,
      programmaticReplaceLive,
      threwInKey,
      afterThrowLives,
      syncThrew,
      syncThrowAriaSelected,
      syncThrowLive,
      repairedAriaSelected,
      recoveredEnterSelection,
      ghostBeforeActive,
      ghostAfterLabel,
      replacedInDescribe,
      reentrantLives,
      comboFocused,
      comboLives,
      mergedLives,
      validationErrors,
    };
  });

  expect(proof).toEqual({
    label: 'node-0',
    frozenCallbacks: true,
    selection: ['node-0'],
    announcements: 1,
    liveMessages: ['', ''],
    activeElement: 'outside',
    treeLabel: 'Custom map',
    enterReplaceLive: 'Selected Node node-0, in root. 1 item selected.',
    programmaticReplaceLive: 'Deselected Node node-1, in root. 1 item selected.',
    threwInKey: true,
    afterThrowLives: ['Selection cleared.', ''],
    syncThrew: true,
    syncThrowAriaSelected: 'false',
    syncThrowLive: 'Selection cleared.',
    repairedAriaSelected: 'true',
    recoveredEnterSelection: ['node-1'],
    ghostBeforeActive: null,
    ghostAfterLabel: 'Node ghost, in root',
    replacedInDescribe: true,
    reentrantLives: ['Selected Node b. 1 item selected.', ''],
    comboFocused: 'b',
    comboLives: ['Selected Node a, in root. 1 item selected.', ''],
    mergedLives: ['Graph focus cleared. Selection cleared.', ''],
    validationErrors: [true, true, true, true, true, true, true],
  });
});

test('adapts focus metadata lookup across large/small scenes and handles reentrant snapshot or selection changes', async ({
  page,
}) => {
  // 1. Fresh 10,000-node scene BEFORE any keyboard keys: repeated container clicks stay cheap, a
  //    single programmatic setFocus uses zero-retention focusTargetInfo, and keyboard navigation
  //    upgrades to FocusTraversal with identical ARIA metadata.
  await mount(page, { count: 10_000 });
  const largeProof = await page.evaluate(() => {
    const { controller } = window.focusFixture;
    const surface = document.getElementById('graph')!;
    surface.focus();
    controller.select('node-0', 'replace', 'pointer');
    const containerLives: string[] = [];
    for (let i = 0; i < 6; i++) {
      controller.select('root', 'toggle', 'pointer');
      const live = [...surface.querySelectorAll('[role="status"]')]
        .map((n) => n.textContent ?? '')
        .find((text) => text.length > 0);
      containerLives.push(live ?? '');
    }
    controller.setFocus('node-5057');
    const activeId = surface.getAttribute('aria-activedescendant');
    const entry = activeId ? document.getElementById(activeId) : null;
    const beforeKey = {
      label: entry?.getAttribute('aria-label'),
      level: entry?.getAttribute('aria-level'),
      pos: entry?.getAttribute('aria-posinset'),
      size: entry?.getAttribute('aria-setsize'),
    };
    // Verify exact parity once keyboard navigation upgrades to FocusTraversal.
    surface.dispatchEvent(
      new KeyboardEvent('keydown', { key: ']', bubbles: true, cancelable: true }),
    );
    surface.dispatchEvent(
      new KeyboardEvent('keydown', { key: '[', bubbles: true, cancelable: true }),
    );
    const activeAfter = surface.getAttribute('aria-activedescendant');
    const entryAfter = activeAfter ? document.getElementById(activeAfter) : null;
    const afterKey = {
      label: entryAfter?.getAttribute('aria-label'),
      level: entryAfter?.getAttribute('aria-level'),
      pos: entryAfter?.getAttribute('aria-posinset'),
      size: entryAfter?.getAttribute('aria-setsize'),
    };
    return { containerLives, beforeKey, afterKey };
  });
  expect(largeProof.containerLives[0]).toBe(
    'Selected Container root, 10001 items. 2 items selected.',
  );
  expect(largeProof.containerLives[5]).toBe(
    'Deselected Container root, 10001 items. 1 item selected.',
  );
  expect(largeProof.beforeKey).toMatchObject({
    label: 'Node node-5057, in root',
    level: '2',
    pos: '5059',
    size: '10001',
  });
  expect(largeProof.beforeKey).toEqual(largeProof.afterKey);

  // 2. Fresh 100-node scene BEFORE any keyboard keys: repeated setFocus crosses the amortized
  //    fallbackScanWork budget and preserves identical ARIA metadata before and after upgrade.
  await mount(page, { count: 100 });
  const smallProof = await page.evaluate(async () => {
    const { controller } = window.focusFixture;
    const surface = document.getElementById('graph')!;
    surface.focus();
    const readActive = () => {
      const id = surface.getAttribute('aria-activedescendant');
      const el = id ? document.getElementById(id) : null;
      return {
        label: el?.getAttribute('aria-label'),
        level: el?.getAttribute('aria-level'),
        pos: el?.getAttribute('aria-posinset'),
        size: el?.getAttribute('aria-setsize'),
      };
    };
    controller.setFocus('node-0');
    const firstVisit = readActive();
    for (let i = 1; i <= 15; i++) {
      controller.setFocus(`node-${i}`);
    }
    controller.setFocus('node-0');
    const afterUpgradeVisit = readActive();

    // 3. Reentrant snapshot/selection drift before syncDom: keydown('Home') uses live controller.snapshot
    //    and keydown('Enter') evaluates keyboard intent against live controller.selection.
    const { attachAccessibility, createInteractionController } = await import('strategl');
    const { packScene } = await import('strategl/layout');
    const { camera, handle } = window.focusFixture;
    handle.dispose();

    const makeScene = (nodeId: string) =>
      packScene({
        origin: { u: 0, v: 0 },
        containers: [{ id: `root-${nodeId}`, parentId: null }],
        fragments: [
          {
            fragmentId: `g-${nodeId}`,
            logicalContainerId: `root-${nodeId}`,
            spatialHostId: `root-${nodeId}`,
            role: 'primary',
            u: 0,
            v: 0,
            spanU: 16,
            spanV: 16,
          },
        ],
        nodes: [{ id: nodeId, containerId: `root-${nodeId}`, footprint: [1, 1] }],
        landmarks: [],
        placements: [
          { entityId: nodeId, fragmentId: `g-${nodeId}`, u: 1, v: 1, baseZ: 0, heightEnvelope: 1 },
        ],
        edges: [],
        corridors: [],
        routes: [],
      });
    const sceneA = makeScene('alpha');
    const sceneB = makeScene('beta');
    const backing = createInteractionController({ snapshot: sceneA });
    let suppressNotify = false;
    const listeners = new Set<() => void>();
    backing.subscribe(() => {
      if (!suppressNotify) {
        for (const fn of listeners) {
          fn();
        }
      }
    });
    const proxyController: InteractionController = {
      get snapshot() {
        return backing.snapshot;
      },
      get selection() {
        return backing.selection;
      },
      get hoveredId() {
        return backing.hoveredId;
      },
      get focusedId() {
        return backing.focusedId;
      },
      get selectionControlled() {
        return backing.selectionControlled;
      },
      get hoverControlled() {
        return backing.hoverControlled;
      },
      get highlightRevision() {
        return backing.highlightRevision;
      },
      getTarget: (id) => backing.getTarget(id),
      getHighlights: () => backing.getHighlights(),
      applyHoverHit: (hit, source) => backing.applyHoverHit(hit, source),
      applyClickHit: (hit, mode, source) => backing.applyClickHit(hit, mode, source),
      select: (id, mode, source) => backing.select(id, mode, source),
      clearSelection: (source) => backing.clearSelection(source),
      setHover: (id, source) => backing.setHover(id, source),
      setFocus: (id, source) => backing.setFocus(id, source),
      sync: (state) => backing.sync(state),
      setScene: (next) => backing.setScene(next),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const reentrantA11y = attachAccessibility(surface, { controller: proxyController, camera });
    surface.focus();
    // Prime traversal on sceneA via Home.
    surface.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }),
    );
    const focusOnA = backing.focusedId;
    // Swap scene to sceneB without notifying syncDom yet, then press Home.
    suppressNotify = true;
    backing.setScene(sceneB);
    suppressNotify = false;
    surface.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }),
    );
    const focusOnB = backing.focusedId;
    // With selection ['root-beta', 'beta'] cached, programmatically narrow to ['beta'] before
    // syncDom runs; pressing Enter on already-sole-selected 'beta' must not leak a replace intent.
    backing.select('root-beta');
    backing.select('beta', 'add');
    backing.setFocus('beta');
    suppressNotify = true;
    backing.select('beta', 'replace');
    suppressNotify = false;
    surface.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    for (const fn of listeners) {
      fn();
    }
    const deferredLives = [...surface.querySelectorAll('[role="status"]')].map(
      (n) => n.textContent ?? '',
    );
    reentrantA11y.dispose();

    // 4. Post-dispose notification from a duck-typed controller iterating a listener snapshot must
    //    be a no-op: restored aria-activedescendant is preserved and describeTarget is never called.
    let describeAfterDispose = 0;
    const postDisposeActive: Array<string | null> = [];
    for (const targetFocus of [null, 'beta'] as const) {
      let isDisposed = false;
      const snapListeners = new Set<() => void>();
      const snapProxy: InteractionController = Object.assign(
        Object.create(proxyController) as InteractionController,
        {
          subscribe: (listener: () => void) => {
            snapListeners.add(listener);
            return () => snapListeners.delete(listener);
          },
        },
      );
      surface.setAttribute('aria-activedescendant', 'keep-me');
      let postDisposeHandle: { dispose(): void } | null = null;
      snapListeners.add(() => {
        if (postDisposeHandle !== null) {
          postDisposeHandle.dispose();
          isDisposed = true;
        }
      });
      postDisposeHandle = attachAccessibility(surface, {
        controller: snapProxy,
        camera,
        describeTarget: (target) => {
          if (isDisposed) {
            describeAfterDispose++;
          }
          return target.id;
        },
      });
      backing.setFocus(targetFocus);
      for (const fn of [...snapListeners]) {
        fn();
      }
      postDisposeActive.push(surface.getAttribute('aria-activedescendant'));
      surface.removeAttribute('aria-activedescendant');
    }

    // 5. Non-function subscribe() return rejects cleanly, and a throwing unsubscribe() inside
    //    dispose() still removes DOM, restores borrowed attributes, and releases activeSurfaces.
    const badSubProxy: InteractionController = Object.assign(
      Object.create(proxyController) as InteractionController,
      { subscribe: () => null as unknown as () => void },
    );
    surface.setAttribute('role', 'region');
    surface.setAttribute('aria-activedescendant', 'saved');
    let badSubThrew = false;
    try {
      attachAccessibility(surface, { controller: badSubProxy, camera });
    } catch (error) {
      badSubThrew = error instanceof RangeError;
    }
    const afterBadSub = {
      threw: badSubThrew,
      nodes: surface.querySelectorAll('[data-strategl-a11y]').length,
      role: surface.getAttribute('role'),
      active: surface.getAttribute('aria-activedescendant'),
    };

    const throwingUnsubProxy: InteractionController = Object.assign(
      Object.create(proxyController) as InteractionController,
      {
        subscribe: () => () => {
          throw new Error('unsub boom');
        },
      },
    );
    const throwingHandle = attachAccessibility(surface, {
      controller: throwingUnsubProxy,
      camera,
    });
    let unsubError = '';
    try {
      throwingHandle.dispose();
    } catch (error) {
      unsubError = error instanceof Error ? error.message : String(error);
    }
    const afterThrowingUnsub = {
      error: unsubError,
      nodes: surface.querySelectorAll('[data-strategl-a11y]').length,
      role: surface.getAttribute('role'),
      active: surface.getAttribute('aria-activedescendant'),
    };
    // Verify surface was removed from activeSurfaces and can be re-attached cleanly.
    const reattached = attachAccessibility(surface, { controller: proxyController, camera });
    reattached.dispose();
    surface.removeAttribute('role');
    surface.removeAttribute('aria-activedescendant');

    return {
      firstVisit,
      afterUpgradeVisit,
      focusOnA,
      focusOnB,
      deferredLives,
      postDisposeActive,
      describeAfterDispose,
      afterBadSub,
      afterThrowingUnsub,
    };
  });

  expect(smallProof.firstVisit).toMatchObject({
    label: 'Node node-0, in root',
    level: '2',
    pos: '2',
    size: '101',
  });
  expect(smallProof.afterUpgradeVisit).toEqual(smallProof.firstVisit);
  expect(smallProof.focusOnA).toBe('root-alpha');
  expect(smallProof.focusOnB).toBe('root-beta');
  expect(smallProof.deferredLives).toContain(
    'Deselected Container root-beta, 1 item. 1 item selected.',
  );
  expect(smallProof.postDisposeActive).toEqual(['keep-me', 'keep-me']);
  expect(smallProof.describeAfterDispose).toBe(0);
  expect(smallProof.afterBadSub).toEqual({
    threw: true,
    nodes: 0,
    role: 'region',
    active: 'saved',
  });
  expect(smallProof.afterThrowingUnsub).toEqual({
    error: 'unsub boom',
    nodes: 0,
    role: 'region',
    active: 'saved',
  });
});
