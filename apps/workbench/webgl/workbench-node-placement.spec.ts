import type { BrowserContext, Page } from '@playwright/test';
import { Prisms, type PlacementEditor, type ScreenPoint } from 'strategl';
import type { LayoutTransaction, PlacementState } from 'strategl/layout';
import { layoutGraph, packScene } from 'strategl/layout';
import {
  connectApp,
  expect,
  frame,
  openApp,
  pixelDiff,
  projection,
  test,
  waitForMapDetails,
  waitIdle,
  zoomTo,
} from './app-fixture.js';
import { enable, marker, saved as savedQuestion, setTargetSet, show } from './question-fixture.js';

const key = 'strategl.workbench.placement';
const plan = 'scene=placement&mode=plan&motion=reduce';
const controls = '&drawer=controls';
const named = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const actions = (page: Page) => page.getByRole('group', { name: 'Node placement' });
const status = (page: Page) => actions(page).getByRole('status');
const raw = (page: Page) => page.evaluate((name) => localStorage.getItem(name), key);

async function saved(page: Page) {
  return JSON.parse((await raw(page))!) as {
    state: PlacementState;
    transaction: LayoutTransaction | null;
  };
}

async function tab(context: BrowserContext, run: (page: Page) => Promise<void>, observe = true) {
  const page = await context.newPage();
  const verify = await connectApp(page, observe);
  try {
    await run(page);
  } finally {
    try {
      await verify();
    } finally {
      await page.close();
    }
  }
}

function points(sample: Awaited<ReturnType<typeof frame>>) {
  const { project } = projection(sample);
  return {
    roof: (u: number, v: number, height = 1.5) => project(u + 0.5, v + 0.5, height * 0.995),
    floor: (u: number, v: number) => project(u + 0.5, v + 0.5),
    // A.out is on the vMax side. Sample inside the first half-unit segment.
    exit: (u: number, v: number) => project(u + 0.5, v + 1.25),
  };
}

function sample(page: Page, { x, y }: ScreenPoint) {
  return page.screenshot({
    clip: { x: Math.floor(x) - 2, y: Math.floor(y) - 2, width: 5, height: 5 },
  });
}

async function position(page: Page, u: number, v: number, pinned: boolean) {
  await waitIdle(page);
  const observed = await page.evaluate(() => {
    const { readTarget, readPlace } = window.appTrace;
    return {
      place: readPlace!('A'),
      nodes: ['A', 'B', 'Gate', 'Pier'].map((id) => {
        const { minU, minV, maxU, maxV } = readTarget!(id)!.bounds;
        return [id, minU, minV, maxU, maxV];
      }),
    };
  });
  expect(observed).toEqual({
    place: { slot: { explicitContainerId: 'Harbor', localU: u, localV: v }, pinned },
    nodes: [
      ['A', u, v, u + 1, v + 1],
      ['B', 3, 1, 4, 2],
      ['Gate', 3, 13, 4, 14],
      ['Pier', 7, 13, 8, 14],
    ],
  });
}

async function hover(page: Page, point: ScreenPoint, id: string) {
  await page.mouse.move(point.x, point.y);
  await expect.poll(async () => (await frame(page)).hoveredId).toBe(id);
}

async function select(page: Page, point: ScreenPoint, id = 'A') {
  await page.mouse.click(point.x, point.y);
  await expect.poll(async () => (await frame(page)).selection).toEqual([id]);
  expect(await page.evaluate(() => window.appTrace.lastHit)).toMatchObject({
    source: 'pointer',
    kind: 'node',
    id,
    containerId: 'Harbor',
  });
}

async function drag(page: Page, start: ScreenPoint, end: ScreenPoint) {
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y);
}

function holdFrames(page: Page) {
  return page.evaluateHandle(() => {
    const original = window.requestAnimationFrame.bind(window);
    const pending: FrameRequestCallback[] = [];
    window.requestAnimationFrame = (callback) => -pending.push(callback);
    return () => {
      window.requestAnimationFrame = original;
      for (const callback of pending) {
        window.requestAnimationFrame(callback);
      }
      return pending.length;
    };
  });
}

async function moveAcross(page: Page) {
  const { roof, floor } = points(await frame(page));
  await drag(page, roof(1, 1), floor(5, 17));
  await expect(status(page)).toContainText('A → (5, 17) · Free slot');
  await waitIdle(page);
  expect(await raw(page)).toBeNull();
  await page.mouse.up();
  await expect(status(page)).toContainText('Moved A to (5, 17).');
  await position(page, 5, 17, true);
}

test('isolates overlay questions and saved moves across scene changes', async ({ page }) => {
  await enable(page);
  await setTargetSet(page, 'group:tag-review');
  const question = await savedQuestion(page);
  const preset = page.getByLabel('Scene preset');
  const highlights = () => page.evaluate(() => window.appTrace.engine!.highlightedTargetIds);
  const ids = await highlights();
  expect(ids.length).toBeGreaterThan(0);
  await preset.selectOption('placement');
  await waitIdle(page);
  await expect(marker(page)).toHaveCount(0);
  await expect(show(page)).toHaveCount(0);
  expect(await highlights()).toEqual([]);
  await moveAcross(page);
  const move = await raw(page);
  await preset.selectOption('shared-corridors');
  await waitIdle(page);
  await expect(actions(page)).toHaveCount(0);
  await expect(show(page)).toHaveCount(0);
  expect(await highlights()).toEqual([]);
  await preset.selectOption('overlay-regions');
  await expect(marker(page)).toBeVisible();
  await expect.poll(highlights).toEqual(ids);
  expect(await savedQuestion(page)).toEqual(question);
  expect(await raw(page)).toBe(move);
  await preset.selectOption('placement');
  await position(page, 5, 17, true);
  expect(await highlights()).toEqual([]);
});

async function verifyHighlight(page: Page) {
  const sampleFrame = await frame(page);
  expect(sampleFrame.stats.edgeHighlight).toEqual({ edgeId: 'Link', status: 'shown' });
  const { exit } = points(sampleFrame);
  const port = exit(5, 17);
  const previous = exit(1, 1);
  const active = await sample(page, port);
  const cleared = await sample(page, previous);
  await named(page, 'Off').click();
  await waitIdle(page);
  expect(await pixelDiff(page, active, await sample(page, port))).toBeGreaterThan(0);
  expect(await pixelDiff(page, cleared, await sample(page, previous))).toBe(0);
  await named(page, 'Link').click();
  await waitIdle(page);
}

for (const adaptive of [true, false]) {
  const variant = adaptive ? 'adaptive' : 'direct';
  const query = plan + controls + (adaptive ? '' : '&lod=0');
  test(
    'moves, restores and undoes a pin on the ' + variant + ' grid',
    async ({ context }, info) => {
      test.setTimeout(90_000);
      await tab(context, async (page) => {
        await openApp(page, query);
        await position(page, 1, 1, false);
        const initial = await frame(page);
        const { roof, floor } = points(initial);
        const vacant = await sample(page, roof(5, 17));
        await select(page, roof(1, 1));
        await expect(status(page)).toContainText('A · (1, 1) · Automatic');
        await named(page, 'Link').click();
        await waitIdle(page);
        const address = await page.evaluate(() => window.appTrace.readTarget!('A'));
        expect(address).toMatchObject({
          kind: 'node',
          storage: 'snapshot',
          address: { kind: 'nodes', row: 0 },
        });
        await moveAcross(page);
        expect(await pixelDiff(page, vacant, await sample(page, roof(5, 17)))).toBeGreaterThan(0);
        expect(await frame(page)).toMatchObject({
          origin: initial.origin,
          unit: initial.unit,
          selection: ['A'],
        });
        const current = await page.evaluate(() => window.appTrace.readTarget!('A'));
        expect(
          current?.kind === 'node' && current.storage === 'snapshot' && current.address,
        ).toEqual(address?.kind === 'node' && address.storage === 'snapshot' && address.address);
        await hover(page, floor(1, 1), 'Harbor');
        await hover(page, roof(5, 17), 'A');
        await verifyHighlight(page);
        if (adaptive) {
          const overview = await zoomTo(page, 0.5);
          expect(overview).toMatchObject({
            selection: ['A'],
            stats: { detail: 'summary', edgeHighlight: { status: 'hidden' } },
          });
          expect((await zoomTo(page, projection(initial).pitch)).selection).toEqual(['A']);
        }
        await named(page, 'Isometric').click();
        await position(page, 5, 17, true);
        await verifyHighlight(page);
        const iso = points(await frame(page));
        await hover(page, iso.roof(5, 17), 'A');
        await named(page, 'Choose destination').click();
        await expect(page.getByRole('application')).toBeFocused();
        const next = iso.floor(5, 15);
        await page.mouse.move(next.x, next.y);
        await expect(status(page)).toContainText('A → (5, 15) · Free slot');
        await page.screenshot({ path: info.outputPath('destination-' + variant + '.png') });
        await page.mouse.click(next.x, next.y);
        await expect(status(page)).toContainText('A · (5, 15) · Pinned');
        await position(page, 5, 15, true);
        expect(await saved(page)).toMatchObject({
          state: { revision: 2, undoOf: [{ nodeId: 'A', from: { pinned: true } }] },
          transaction: { revision: 2, forward: [{ from: { slot: { localV: 17 } } }] },
        });
        expect(
          await page.evaluate(() => {
            const { contexts, sceneChanges, selectionChanges } = window.appTrace;
            return [contexts.size, sceneChanges, selectionChanges];
          }),
        ).toEqual([1, 1, 1]);
      });
      await tab(context, async (page) => {
        await openApp(page, query.replace('mode=plan', 'mode=isometric').replace(controls, ''));
        await position(page, 5, 15, true);
        expect((await frame(page)).selection).toEqual([]);
        await expect(status(page)).toContainText('Restored saved layout.');
        const { floor, roof } = points(await frame(page));
        await select(page, roof(5, 15));
        await named(page, 'Undo').click();
        await position(page, 5, 17, true);
        await expect(status(page)).toContainText('A · (5, 17) · Pinned');
        await expect(named(page, 'Undo')).toBeDisabled();
        await hover(page, floor(5, 15), 'Harbor');
        await hover(page, roof(5, 17), 'A');
        expect(await saved(page)).toMatchObject({
          state: { revision: 3, undoOf: null },
          transaction: null,
        });
      });
      await tab(context, async (page) => {
        await openApp(page, query + '&edit=0');
        await position(page, 5, 17, true);
        await expect(named(page, 'Choose destination')).toHaveCount(0);
        await expect(named(page, 'Undo')).toHaveCount(0);
        const before = await frame(page);
        const { roof, floor } = points(before);
        const data = await raw(page);
        await drag(page, roof(5, 17), floor(5, 15));
        await page.mouse.up();
        await waitIdle(page);
        expect((await frame(page)).origin).not.toEqual(before.origin);
        expect(await raw(page)).toBe(data);
        await page.getByLabel('Scene preset').selectOption('shared-corridors');
        await waitIdle(page);
        await expect(actions(page)).toHaveCount(0);
        expect(await page.evaluate(() => window.appTrace.readPlace!('tower'))).toBeUndefined();
        expect(new URL(page.url()).searchParams.has('edit')).toBe(false);
        expect(new URL(page.url()).searchParams.has('lod')).toBe(false);
      });
    },
  );
}

test('chooses a destination without diagnostics and restores automatic mode after reopening', async ({
  context,
}) => {
  // Obtain the screen positions once, then use an identical clean page with
  // no observer or diagnostic selection callback.
  let start: ScreenPoint;
  let end: ScreenPoint;
  await tab(context, async (page) => {
    await openApp(page, plan);
    const { roof, floor } = points(await frame(page));
    start = roof(1, 1);
    end = floor(5, 15);
    await select(page, floor(3, 13), 'Gate');
    await expect(status(page)).toContainText('Locked');
    await expect(named(page, 'Choose destination')).toBeDisabled();
    await page.getByLabel('Edit placement').uncheck();
    await expect(named(page, 'Choose destination')).toHaveCount(0);
    await page.getByLabel('Edit placement').check();
    expect(await raw(page)).toBeNull();
  });
  await tab(
    context,
    async (page) => {
      await page.goto('https://workbench.test/?' + plan);
      await expect(named(page, 'Performance and state')).toHaveText('IDLE 0 FPS');
      expect(await page.evaluate(() => typeof window.__observeWorkbench)).toBe('undefined');
      await page.mouse.click(start.x, start.y);
      await expect(status(page)).toContainText('A · (1, 1) · Automatic');
      await named(page, 'Choose destination').click();
      await page.mouse.click(end.x, end.y);
      await expect(status(page)).toContainText('A · (5, 15) · Pinned');
      expect((await saved(page)).state.revision).toBe(1);
    },
    false,
  );
  await tab(context, async (page) => {
    await openApp(page, plan);
    await position(page, 5, 15, true);
    await named(page, 'Undo').click();
    await position(page, 1, 1, false);
    await select(page, start);
    await expect(status(page)).toContainText('A · (1, 1) · Automatic');
    expect(await saved(page)).toMatchObject({
      state: { revision: 2, patch: { nodePins: [] }, undoOf: null },
      transaction: null,
    });
  });
});

// The replacement can accept the same saved pin under the same key.
function foreignHarbor() {
  return packScene(
    layoutGraph(
      {
        containers: [{ id: 'Harbor', parentId: null }],
        nodes: Array.from({ length: 65 }, (_, i) => ({
          id: i ? 'n' + i : 'A',
          containerId: 'Harbor',
        })),
        edges: [],
        landmarks: [],
      },
      { minFreeSlots: 16 },
    ),
  );
}

async function expectWithdrawn(page: Page, record: string | null) {
  await expect(page.getByRole('alert')).toContainText('Scene unavailable');
  await expect(actions(page)).toHaveCount(0);
  await expect(named(page, 'Reset placement')).toHaveCount(0);
  await expect(named(page, 'Link')).toHaveCount(0);
  expect(await page.evaluate(() => window.appTrace.readTarget!('A'))).toBeNull();
  expect(await raw(page)).toBe(record);
}

async function undoAfterNotice(page: Page) {
  await position(page, 5, 17, true);
  const warning = page.getByRole('alert');
  const message = 'Notification failed. Listener interrupted';
  await expect(warning).toContainText(message);
  await expect(named(page, 'Undo')).toBeEnabled();
  const { floor } = points(await frame(page));
  await select(page, floor(5, 17));
  await named(page, 'Choose destination').click();
  const next = floor(5, 15);
  await page.mouse.move(next.x, next.y);
  await expect(status(page)).toContainText('Free slot');
  await expect(warning).toContainText(message);
  await page.keyboard.press('Escape');
  await named(page, 'Undo').click();
  await position(page, 1, 1, false);
  await expect(warning).toContainText(message);
}

for (const replacement of ['read-only', 'editable', 'notification'] as const) {
  test(
    'checks the restored grid after interruption by a listener, case=' + replacement,
    async ({ page }) => {
      await openApp(page, plan + controls);
      await moveAcross(page);
      const record = await raw(page);
      const preset = page.getByLabel('Scene preset');
      await preset.selectOption('prisms-100');
      await waitIdle(page);
      const seen = await page.evaluateHandle(
        ({ snapshot, replacement }) => {
          const engine = window.appTrace.engine!;
          const revisions: number[] = [];
          const stop = engine.interaction.subscribe(() => {
            if (engine.placement) {
              stop();
              revisions.push(engine.placement.revision);
              if (replacement === 'notification') {
                throw new RangeError('Listener interrupted');
              }
              const initial = engine.placement.save();
              engine.setScene(
                snapshot,
                replacement === 'editable'
                  ? { placement: { baseKey: initial.baseKey, initial, canMove: () => true } }
                  : {},
              );
              revisions.push(engine.placement?.revision ?? -1);
            }
          });
          return revisions;
        },
        { snapshot: foreignHarbor(), replacement },
      );
      await preset.selectOption('placement');
      expect(await raw(page)).toBe(record);
      if (replacement === 'notification') {
        expect(await seen.jsonValue()).toEqual([1]);
        await undoAfterNotice(page);
      } else {
        expect(await seen.jsonValue()).toEqual([1, replacement === 'editable' ? 1 : -1]);
        await expectWithdrawn(page, record);
      }
    },
  );
}

for (const timing of ['subscriber', 'idle']) {
  test(
    'withdraws reset and routing when a blocked grid is replaced at ' + timing,
    async ({ page }) => {
      await openApp(page, 'scene=prisms-100' + controls);
      await page.evaluate((name) => localStorage.setItem(name, '{'), key);
      if (timing === 'subscriber') {
        await page.evaluate((snapshot) => {
          const engine = window.appTrace.engine!;
          const stop = engine.interaction.subscribe(() => {
            if (engine.interaction.getTarget('Harbor')) {
              stop();
              engine.setScene(snapshot);
            }
          });
        }, foreignHarbor());
      }
      await page.getByLabel('Scene preset').selectOption('placement');
      if (timing === 'idle') {
        await position(page, 1, 1, false);
        await expect(named(page, 'Reset placement')).toBeEnabled();
        await expect(named(page, 'Link')).toBeEnabled();
        await page.evaluate(
          (snapshot) => window.appTrace.engine!.setScene(snapshot),
          foreignHarbor(),
        );
      }
      await expectWithdrawn(page, '{');
    },
  );
}

for (const [source, action] of [
  ['preclear', 'replace'],
  ['drakon', 'replace'],
  ['preclear', 'notify'],
  ['drakon', 'notify'],
  ['upload', 'replace'],
  ['preclear', 'replace-throw'],
  ['drakon', 'replace-throw'],
  ['upload', 'replace-throw'],
  ['blocked', 'replace-throw'],
  ['prisms', 'nested-placement-error'],
] as const) {
  test(`checks grid ownership during the first upload, ${source} / ${action}`, async ({ page }) => {
    await openApp(page, plan + controls);
    await moveAcross(page);
    if (source === 'blocked') {
      await page.evaluate((name) => localStorage.setItem(name, '{'), key);
    }
    const record = await raw(page);
    const preset = page.getByLabel('Scene preset');
    await preset.selectOption(source === 'drakon' ? 'drakon' : 'prisms-100');
    await waitIdle(page);
    const revision = await page.evaluateHandle(
      ({ source, action, snapshot }) => {
        const engine = window.appTrace.engine!;
        if (source === 'preclear' || source === 'blocked') {
          engine.setScene(null);
        }
        let foreign: PlacementEditor | null = null;
        if (action === 'nested-placement-error') {
          const stop = engine.interaction.subscribe(() => {
            if (!engine.placement) {
              return;
            }
            stop();
            engine.setScene(snapshot, {
              placement: {
                baseKey: 'other-base',
                initial: engine.placement.save(),
                canMove: () => true,
              },
            });
          });
          return () => engine.placement?.revision;
        }
        const [gl] = window.appTrace.contexts;
        const write = gl!.bufferData.bind(gl);
        Object.defineProperty(gl!, 'bufferData', {
          configurable: true,
          value(...args: Parameters<typeof write>) {
            write(...args);
            if (!engine.placement) {
              return;
            }
            Object.defineProperty(gl!, 'bufferData', { value: write });
            const initial = engine.placement.save();
            function replace() {
              foreign = engine.setScene(snapshot, {
                placement: {
                  baseKey: initial.baseKey,
                  ...(source !== 'blocked' && { initial }),
                  canMove: () => true,
                },
              });
            }
            if (source === 'upload') {
              replace();
              if (action === 'replace-throw') {
                throw new RangeError('Listener interrupted');
              }
              return;
            }
            // Subscribe to the new controller before it announces the restored grid.
            const stop = engine.interaction.subscribe(() => {
              stop();
              if (action === 'notify') {
                throw new RangeError('Listener interrupted');
              }
              replace();
              if (action === 'replace-throw') {
                throw new RangeError('Listener interrupted');
              }
            });
          },
        });
        return () => foreign?.revision;
      },
      { source, action, snapshot: foreignHarbor() },
    );
    await preset.selectOption('placement');
    if (action === 'notify') {
      expect(await raw(page)).toBe(record);
      await undoAfterNotice(page);
    } else if (action === 'nested-placement-error') {
      expect(await raw(page)).toBe(record);
      await position(page, 5, 17, true);
      await expect(page.getByRole('alert')).toContainText('Notification failed.');
      await expect(named(page, 'Undo')).toBeEnabled();
      await named(page, 'Undo').click();
      await position(page, 1, 1, false);
    } else if (source === 'upload' && action === 'replace-throw') {
      await expect(page.getByRole('alert')).toContainText('Workbench unavailable');
      await expect(actions(page)).toHaveCount(0);
      await expect(named(page, 'Reset placement')).toHaveCount(0);
      await expect(named(page, 'Link')).toHaveCount(0);
      expect(await raw(page)).toBe(record);
      expect(await revision.evaluate((read) => read())).toBe(1);
    } else {
      await expectWithdrawn(page, record);
      expect(await revision.evaluate((read) => read())).toBe(source === 'blocked' ? 0 : 1);
    }
  });
}

test('withdraws grid commands when a map abort installs a matching foreign editor', async ({
  page,
}) => {
  await openApp(page, plan + controls);
  await moveAcross(page);
  const record = await raw(page);
  const revision = await page.evaluateHandle(
    ({ snapshot, initial }) => {
      let foreign: PlacementEditor | null = null;
      const observe = window.__observeWorkbench!;
      window.__observeWorkbench = (event) => {
        observe(event);
        if (event.type === 'part') {
          window.__observeWorkbench = observe;
          event.signal.addEventListener('abort', () => {
            foreign = window.appTrace.engine!.setScene(snapshot, {
              placement: { baseKey: initial.baseKey, initial, canMove: () => true },
            });
          });
        }
      };
      return () => foreign?.revision;
    },
    { snapshot: foreignHarbor(), initial: (await saved(page)).state },
  );
  const preset = page.getByLabel('Scene preset');
  await preset.selectOption('precomputed');
  await waitForMapDetails(page);
  await waitIdle(page);
  await preset.selectOption('placement');
  await expectWithdrawn(page, record);
  expect(await revision.evaluate((read) => read())).toBe(1);
});

test('retires a focused Undo if the grid was revoked before the keypress', async ({ page }) => {
  await openApp(page, plan + controls);
  await moveAcross(page);
  const record = await raw(page);
  await named(page, 'Undo').focus();
  await page.evaluate(() => window.appTrace.engine!.setScene(null));
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert')).toContainText('Scene unavailable');
  await expect(actions(page)).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement?.textContent?.trim() ?? null)).toBe(
    'Controls',
  );
  expect(await raw(page)).toBe(record);
  const preset = page.getByLabel('Scene preset');
  await preset.selectOption('prisms-100');
  await waitIdle(page);
  await preset.selectOption('placement');
  await position(page, 5, 17, true);
  await expect(named(page, 'Undo')).toBeEnabled();
});

test('retires a focused Link after revocation or foreign replacement during context loss', async ({
  page,
}) => {
  await openApp(page, plan + controls);
  const link = named(page, 'Link');
  await link.focus();
  await page.evaluate(() => window.appTrace.engine!.setScene(null));
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert')).toContainText('Scene unavailable');
  await expect(named(page, 'Link')).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement?.textContent?.trim() ?? null)).toBe(
    'Controls',
  );

  // Also guard Link when the scene is replaced while WebGL context is lost.
  await page.getByLabel('Scene preset').selectOption('prisms-100');
  await waitIdle(page);
  await page.getByLabel('Scene preset').selectOption('placement');
  await waitIdle(page);
  const routedForeign = packScene(
    layoutGraph(
      {
        containers: [{ id: 'Harbor', parentId: null }],
        nodes: [
          { id: 'A', containerId: 'Harbor' },
          { id: 'Z', containerId: 'Harbor' },
        ],
        edges: [
          { id: 'Link', source: { entityId: 'A' }, target: { entityId: 'Z' }, directed: true },
        ],
        landmarks: [],
      },
      { minFreeSlots: 4 },
    ),
  );
  const extension = await page.evaluateHandle((snapshot) => {
    const [gl] = window.appTrace.contexts;
    const ext = gl!.getExtension('WEBGL_lose_context')!;
    ext.loseContext();
    window.appTrace.engine!.setScene(snapshot, { routing: true });
    return ext;
  }, routedForeign);
  await named(page, 'Link').click();
  await expect(page.getByRole('alert')).toContainText('Scene unavailable');
  expect(await page.evaluate(() => window.appTrace.engine!.highlightedEdgeId)).toBeNull();
  await extension.evaluate((ext) => ext.restoreContext());
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine?.getStats().state))
    .toBe('ready');
  await page.evaluate(() => {
    const trace = window.appTrace;
    const [gl] = trace.contexts;
    trace.losses = 0;
    trace.errors = trace.errors.filter((error) => error !== gl!.CONTEXT_LOST_WEBGL);
  });
});

for (const scene of ['routed-plan', 'drakon']) {
  test('keeps the saved grid and undo when visiting ' + scene, async ({ page }) => {
    await openApp(page, plan + controls);
    await moveAcross(page);
    await named(page, 'Isometric').click();
    await waitIdle(page);
    const record = await raw(page);
    const preset = page.getByLabel('Scene preset');
    await preset.selectOption(scene);
    await waitIdle(page);
    await expect(actions(page)).toHaveCount(0);
    expect(await page.evaluate(() => window.appTrace.readPlace!('A'))).toBeUndefined();
    expect((await frame(page)).stats.viewMode).toBe('plan');
    if (scene === 'drakon') {
      await named(page, 'Guarded').click();
      await waitIdle(page);
      await named(page, 'Late').click();
      await expect(page.getByRole('list', { name: 'Visits' })).toContainText('Discard A');
    } else {
      await named(page, 'Yes').click();
      await expect(named(page, 'Yes')).toHaveAttribute('aria-pressed', 'true');
      await named(page, 'Switch to B').click();
      await expect(named(page, 'Switch to A')).toBeVisible();
    }
    await preset.selectOption('placement');
    await position(page, 5, 17, true);
    expect((await frame(page)).stats.viewMode).toBe('isometric');
    expect(await raw(page)).toBe(record);
    await named(page, 'Undo').click();
    await position(page, 1, 1, false);
  });
}

test('keeps grid A and its undo separate from a flowchart step with the same ID', async ({
  page,
}) => {
  await openApp(page, plan + controls + '&lod=0');
  await moveAcross(page);
  await select(page, points(await frame(page)).roof(5, 17));
  await named(page, 'Choose destination').click();
  await expect(named(page, 'Cancel')).toBeEnabled();
  const record = await raw(page);
  const preset = page.getByLabel('Scene preset');
  await preset.selectOption('mermaid-flowchart');
  await waitIdle(page);
  await expect(actions(page)).toHaveCount(0);
  expect(await page.evaluate(() => window.appTrace.readPlace!('A'))).toBeUndefined();
  expect(await frame(page)).toMatchObject({ selection: [], focusedId: null });
  await named(page, 'Request refund · A').press('Enter');
  const source = page.getByRole('textbox', { name: 'Mermaid source' });
  await source.fill((await source.inputValue()).replace('Request refund', 'Review refund'));
  await named(page, 'Apply').press('Enter');
  await waitIdle(page);
  await expect(page.getByRole('treeitem')).toHaveAttribute('aria-label', 'Review refund');
  await source.fill('draft');
  await source.press('Escape');
  await expect(source).toBeFocused();
  await preset.selectOption('placement');
  await position(page, 5, 17, true);
  expect(await frame(page)).toMatchObject({ selection: [], focusedId: null });
  await expect(named(page, 'Cancel')).toBeDisabled();
  expect(await raw(page)).toBe(record);
  await named(page, 'Undo').click();
  await position(page, 1, 1, false);
});

test('prevents dropping through the Workbench heading', async ({ page }) => {
  await openApp(page, plan + controls);
  const { floor } = points(await frame(page));
  await drag(page, floor(1, 1), floor(15, 17));
  await page.mouse.up();
  await position(page, 15, 17, true);
  const before = await raw(page);
  const target = points(await zoomTo(page, 18)).floor(5, 17);
  // Place the free slot behind the heading while the source stays exposed.
  await drag(page, { x: 840, y: 640 }, { x: 840 + 110 - target.x, y: 640 + 35 - target.y });
  await page.mouse.up();
  await waitIdle(page);
  const view = points(await frame(page));
  const hidden = view.floor(5, 17);
  const heading = (await page.getByRole('heading', { level: 1 }).boundingBox())!;
  expect(hidden.x).toBeGreaterThan(heading.x);
  expect(hidden.x).toBeLessThan(heading.x + heading.width);
  expect(hidden.y).toBeGreaterThan(heading.y);
  expect(hidden.y).toBeLessThan(heading.y + heading.height);
  await drag(page, view.floor(15, 17), hidden);
  await page.mouse.up();
  await position(page, 15, 17, true);
  expect(await raw(page)).toBe(before);
});

test('exposes A next to the heading on a short screen', async ({ page }) => {
  await page.setViewportSize({ width: 580, height: 300 });
  await openApp(page, plan);
  const { roof } = points(await frame(page));
  const { x, y } = roof(1, 1);
  const heading = (await page.getByRole('heading', { level: 1 }).boundingBox())!;
  expect(x).toBeGreaterThan(heading.x + heading.width);
  expect(
    await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.localName, { x, y }),
  ).toBe('canvas');
  await moveAcross(page);
});

const harbor = (localU: number, localV: number, pinned: boolean) => ({
  slot: { explicitContainerId: 'Harbor', localU, localV },
  pinned,
});

async function pairAt(page: Page, expected: ReturnType<typeof harbor>[]) {
  await waitIdle(page);
  const observed = await page.evaluate((places) => {
    const { engine, readPlace, readTarget } = window.appTrace;
    const frameId = engine!.getStats().frameId;
    return ['A', 'B'].map((id, i) => {
      const { localU, localV } = places[i]!.slot;
      const { x, y } = engine!.project(localU + 0.5, localV + 0.5, 0.16, { x: 0, y: 0 });
      const hit = engine!.pickPresented(frameId, x, y);
      const target = readTarget!(id)!;
      return {
        place: readPlace!(id),
        hit: hit?.kind === 'node' ? hit.id : null,
        bounds: target.bounds,
      };
    });
  }, expected);
  expect(observed).toMatchObject(
    expected.map((place, i) => ({
      place,
      hit: i === 0 ? 'A' : 'B',
      bounds: { minU: place.slot.localU, minV: place.slot.localV },
    })),
  );
}

async function pairLink(page: Page, places: ReturnType<typeof harbor>[]) {
  // Request the route again on this editor. An existing highlight can be
  // correct even if a later request still reads one old endpoint.
  await named(page, 'Off').click();
  await waitIdle(page);
  const base = await frame(page);
  const a = places[0]!.slot;
  const b = places[1]!.slot;
  const exit = points(base).exit(a.localU, a.localV);
  const entry = projection(base).project(b.localU + 0.5, b.localV - 0.25);
  const clearExit = await sample(page, exit);
  const clearEntry = await sample(page, entry);
  await named(page, 'Link').click();
  await waitIdle(page);
  expect((await frame(page)).stats.edgeHighlight).toEqual({ edgeId: 'Link', status: 'shown' });
  expect(await pixelDiff(page, clearExit, await sample(page, exit))).toBeGreaterThan(0);
  expect(await pixelDiff(page, clearEntry, await sample(page, entry))).toBeGreaterThan(0);
}

test('prompts a retry after releasing an exchange before the arrows appear', async ({ page }) => {
  await openApp(page, plan);
  const { floor } = points(await frame(page));
  const resume = await holdFrames(page);
  await drag(page, floor(1, 1), floor(3, 1));
  await page.mouse.up();
  expect(await resume.evaluate((release) => release())).toBeGreaterThan(0);
  await pairAt(page, [harbor(1, 1, false), harbor(3, 1, false)]);
  expect(await page.evaluate(() => window.appTrace.engine!.placement!.revision)).toBe(0);
  expect(await raw(page)).toBeNull();
  await expect(named(page, 'Cancel')).toBeDisabled();
  await expect(status(page)).toContainText('Retry and wait for markers before releasing.');
});

test('swaps A and B in Harbor, follows Link and undoes both after reopening', async ({
  context,
}, info) => {
  test.setTimeout(90_000);
  const before = [harbor(1, 1, false), harbor(3, 1, false)];
  const after = [harbor(3, 1, true), harbor(1, 1, false)];
  await tab(context, async (page) => {
    await openApp(page, plan + controls);
    const { floor } = points(await frame(page));
    await select(page, floor(1, 1));
    await named(page, 'Link').click();
    await waitIdle(page);
    const writes = await page.evaluateHandle((name) => {
      const changes: string[] = [];
      const save = Reflect.get(Storage.prototype, 'setItem');
      Storage.prototype.setItem = function (key, value) {
        if (key === name && this === localStorage) {
          changes.push(value);
        }
        return save.call(this, key, value);
      };
      return changes;
    }, key);
    await drag(page, floor(1, 1), floor(3, 1));
    await expect(status(page)).toContainText('Swap · A → (3, 1) Pinned B → (1, 1) Automatic');
    await pairAt(page, before);
    expect(await raw(page)).toBeNull();
    expect(await page.evaluate(() => window.appTrace.engine!.placement!.revision)).toBe(0);
    await page.screenshot({ path: info.outputPath('swap-preview-plan.png') });
    await page.mouse.up();
    await expect(status(page)).toContainText('Swapped · A → (3, 1) Pinned B → (1, 1) Automatic');
    await pairAt(page, after);
    expect(await writes.jsonValue()).toEqual([await raw(page)]);
    await writes.dispose();
    expect(await saved(page)).toMatchObject({
      state: {
        revision: 1,
        patch: { nodePins: [{ nodeId: 'A', ...after[0]!.slot }] },
        automaticSlots: [{ nodeId: 'B', ...after[1]!.slot }],
        undoOf: [
          { nodeId: 'A', from: before[0] },
          { nodeId: 'B', from: before[1] },
        ],
      },
      transaction: {
        forward: [
          { nodeId: 'A', to: after[0] },
          { nodeId: 'B', to: after[1] },
        ],
      },
    });
    expect((await frame(page)).selection).toEqual(['A']);
    expect((await frame(page)).stats.edgeHighlight?.status).toBe('shown');
    await page.screenshot({ path: info.outputPath('swapped-plan.png') });
    await pairLink(page, after);
    await hover(page, floor(1, 1), 'B');
    await select(page, floor(1, 1), 'B');
    await expect(status(page)).toContainText('B · (1, 1) · Automatic');
    await select(page, floor(3, 1));
    await expect(status(page)).toContainText('A · (3, 1) · Pinned');
    await named(page, 'Isometric').click();
    await pairAt(page, after);
    const pitch = projection(await frame(page)).pitch;
    expect((await zoomTo(page, 0.5)).stats.detail).toBe('summary');
    await zoomTo(page, pitch);
    await pairAt(page, after);
    await page.screenshot({ path: info.outputPath('swapped-isometric.png') });
  });
  await tab(context, async (page) => {
    await openApp(page, plan + controls);
    await pairAt(page, after);
    await pairLink(page, after);
    await named(page, 'Undo').click();
    await pairAt(page, before);
    await expect(status(page)).toContainText(
      'Restored · A → (1, 1) Automatic B → (3, 1) Automatic',
    );
    await expect(page.getByRole('application')).toBeFocused();
    await pairLink(page, before);
    expect(await saved(page)).toMatchObject({
      state: { revision: 2, patch: { nodePins: [] }, automaticSlots: [], undoOf: null },
      transaction: null,
    });
  });
  await tab(context, async (page) => {
    await openApp(page, plan);
    await pairAt(page, before);
    await expect(named(page, 'Undo')).toBeDisabled();
  });
});

test('swaps with an already pinned neighbor across the chunk boundary in either order', async ({
  context,
}, info) => {
  test.setTimeout(90_000);
  const single = [harbor(5, 17, true), harbor(3, 1, false)];
  const double = [harbor(3, 1, true), harbor(5, 17, true)];
  await tab(context, async (page) => {
    await openApp(page, plan);
    await moveAcross(page);
    const { floor } = points(await frame(page));
    await select(page, floor(3, 1), 'B');
    await named(page, 'Choose destination').click();
    await expect(page.getByRole('application')).toBeFocused();
    const other = floor(5, 17);
    await page.mouse.move(other.x, other.y);
    await expect(status(page)).toContainText('Swap · B → (5, 17) Pinned A → (3, 1) Pinned');
    await pairAt(page, single);
    await page.mouse.down();
    await page.mouse.up();
    await pairAt(page, double);
    expect((await frame(page)).selection).toEqual(['B']);
    expect((await saved(page)).state.automaticSlots).toEqual([]);
  });
  await tab(context, async (page) => {
    await openApp(page, plan + controls);
    await pairAt(page, double);
    await named(page, 'Undo').click();
    await pairAt(page, single);
    const { floor } = points(await frame(page));
    await drag(page, floor(3, 1), floor(5, 17));
    await pairAt(page, single);
    await page.mouse.up();
    await pairAt(page, double);
    await named(page, 'Isometric').click();
    await pairAt(page, double);
    const { roof } = points(await frame(page));
    await hover(page, roof(5, 17, 1), 'B');
    await drag(page, roof(3, 1), roof(5, 17, 1));
    await expect(status(page)).toContainText('Swap · A → (5, 17) Pinned B → (3, 1) Pinned');
    await pairAt(page, double);
    await page.screenshot({ path: info.outputPath('swap-preview-isometric.png') });
    await page.mouse.up();
    await pairAt(page, [single[0]!, harbor(3, 1, true)]);
    await named(page, 'Undo').click();
    await pairAt(page, double);
  });
});

test('shows both destinations with Controls closed and keeps protected targets and undo intact', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await openApp(page, plan);
  const { floor } = points(await frame(page));
  await select(page, floor(1, 1));
  await named(page, 'Choose destination').click();
  const other = floor(3, 1);
  await page.mouse.move(other.x, other.y);
  await expect(status(page)).toContainText('Swap · A → (3, 1) Pinned B → (1, 1) Automatic');
  await waitIdle(page);
  await page.mouse.down();
  await page.mouse.up();
  const after = [harbor(3, 1, true), harbor(1, 1, false)];
  await pairAt(page, after);
  const stored = await raw(page);
  for (const u of [3, 7]) {
    await drag(page, other, floor(u, 13));
    await expect(status(page)).toContainText('This node is locked.');
    await waitIdle(page);
    await page.mouse.up();
    await pairAt(page, after);
    await expect(named(page, 'Undo')).toBeEnabled();
    expect(await raw(page)).toBe(stored);
    expect((await frame(page)).selection).toEqual(['A']);
  }
  await page.screenshot({ path: info.outputPath('locked.png') });
  await named(page, 'Undo').click();
  await position(page, 1, 1, false);
});

for (const height of [700, 740]) {
  test(`keeps both swap targets clear and a save conflict visible at 360×${height}`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 360, height });
    await openApp(page, plan);
    const { floor } = points(await frame(page));
    await page.evaluate((name) => localStorage.setItem(name, 'newer'), key);
    const panel = page.locator('.placement-panel');
    const before = await panel.boundingBox();
    await drag(page, floor(1, 1), floor(3, 1));
    await expect(status(page)).toContainText('Swap · A → (3, 1) Pinned B → (1, 1) Automatic');
    await expect(status(page)).toBeInViewport({ ratio: 1 });
    await waitIdle(page);
    expect(await panel.boundingBox()).toEqual(before);
    await page.screenshot({ path: info.outputPath('swap-narrow-preview.png') });
    await page.mouse.up();
    await pairAt(page, [harbor(3, 1, true), harbor(1, 1, false)]);
    await expect(status(page)).toContainText('Swapped · A → (3, 1) Pinned B → (1, 1) Automatic');
    await expect(status(page)).toBeInViewport({ ratio: 1 });
    await expect(actions(page).getByRole('alert')).toBeInViewport({ ratio: 1 });
    expect(await raw(page)).toBe('newer');
    await page.screenshot({ path: info.outputPath('swap-narrow.png') });
  });
}

test('skips placement actions covered by Assets in the tab order', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await openApp(page, plan);
  await moveAcross(page);
  const record = await raw(page);
  const surface = page.getByRole('application');
  const reset = named(page, 'Reset placement');
  await select(page, points(await frame(page)).roof(5, 17));
  await expect(surface).toBeFocused();
  await page.keyboard.press('d');
  await expect(named(page, 'Assets')).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  expect(await raw(page)).toBe(record);
  await expect(named(page, 'Controls')).toHaveAttribute('aria-expanded', 'true');
  await expect(reset).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(surface).toBeFocused();

  await reset.focus();
  await page.keyboard.press('d');
  await expect(surface).toBeFocused();
  await expect(actions(page)).toBeHidden();
  await page.setViewportSize({ width: 580, height: 740 });
  await expect(actions(page)).toBeHidden();
  await page.setViewportSize({ width: 1280, height: 740 });
  await expect(reset).toBeVisible();
  await reset.click();
  await position(page, 1, 1, false);
  expect(await raw(page)).toBeNull();
});

test.describe('disabled placement actions', () => {
  test.use({ hasTouch: true });

  for (const input of ['mouse', 'touch'] as const) {
    test(`a ${input} press that cancels destination mode cannot activate its disabled target`, async ({
      page,
    }) => {
      await openApp(page, plan + (input === 'touch' ? controls : ''));
      await moveAcross(page);
      await select(page, points(await frame(page)).roof(5, 17));
      const record = await raw(page);
      for (const name of ['Reset placement', 'Undo', 'Choose destination']) {
        await named(page, 'Choose destination').click();
        const target = named(page, name);
        await expect(target).toBeDisabled();
        const box = (await target.boundingBox())!;
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        if (input === 'mouse') {
          await page.mouse.click(x, y);
        } else {
          await page.touchscreen.tap(x, y);
        }
        expect(await raw(page)).toBe(record);
        await expect(target).toBeEnabled();
        await expect(status(page)).toContainText('Move cancelled.');
        await position(page, 5, 17, true);
      }
      const undo = named(page, 'Undo');
      if (input === 'mouse') {
        await undo.click();
      } else {
        await undo.tap();
      }
      await position(page, 1, 1, false);
    });
  }
});

for (const drawer of ['closed', 'controls'] as const) {
  test(`keeps Undo visible when resizing with the panel ${drawer}`, async ({ page }) => {
    await openApp(page, plan);
    await moveAcross(page);
    if (drawer === 'controls') {
      await named(page, 'Controls').click();
    }
    const undo = named(page, 'Undo');
    await named(page, 'Reset placement').focus();
    await page.keyboard.press('Tab');
    await expect(undo).toBeFocused();
    await expect(undo).toBeInViewport({ ratio: 1 });
    await page.setViewportSize(
      drawer === 'controls' ? { width: 760, height: 320 } : { width: 360, height: 240 },
    );
    await waitIdle(page);
    await expect(undo).toBeFocused();
    await expect(undo).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Enter');
    await position(page, 1, 1, false);
    expect((await saved(page)).state.revision).toBe(2);
    const surface = page.getByRole('application');
    await expect(surface).toBeFocused();
    await named(page, 'Reset placement').press('Enter');
    expect(await raw(page)).toBeNull();
    await expect(surface).toBeFocused();
    await page.keyboard.press('Home');
    await expect.poll(async () => (await frame(page)).focusedId).not.toBeNull();
  });
}

for (const operation of ['move', 'swap']) {
  test(`keeps a focused Reset and its refusal visible after a ${operation} in a short window`, async ({
    page,
  }) => {
    await openApp(page, plan);
    if (operation === 'move') {
      await moveAcross(page);
    } else {
      const { floor } = points(await frame(page));
      await drag(page, floor(1, 1), floor(3, 1));
      await waitIdle(page);
      await page.mouse.up();
      await pairAt(page, [harbor(3, 1, true), harbor(1, 1, false)]);
    }
    await page.evaluate((name) => localStorage.setItem(name, 'another tab'), key);
    const reset = named(page, 'Reset placement');
    await reset.focus();
    for (const [width, height] of [
      [320, 150],
      [320, 240],
      [600, 221],
      [760, 150],
    ] as const) {
      await page.setViewportSize({ width, height });
      await waitIdle(page);
      await expect(reset).toBeFocused();
      await expect(reset).toBeInViewport({ ratio: 1 });
      await page.keyboard.press('Enter');
      const warning = actions(page).getByRole('alert');
      await expect(warning).toContainText('Reload');
      await expect(warning).toBeInViewport({ ratio: 1 });
      await expect(reset).toBeFocused();
      await expect(reset).toBeInViewport({ ratio: 1 });
      expect(await raw(page)).toBe('another tab');
    }
  });
}

for (const width of [320, 760]) {
  test(`keeps every line of the Undo warning above expanded metrics at ${width}×150`, async ({
    page,
  }) => {
    await openApp(page, plan);
    await moveAcross(page);
    await select(page, points(await frame(page)).roof(3, 1), 'B');
    await page.evaluate((name) => localStorage.removeItem(name), key);
    const toggle = named(page, 'Performance and state');
    await toggle.click();
    if (width === 760) {
      await named(page, 'Assets').click();
    }
    await page.setViewportSize({ width, height: 150 });
    await waitIdle(page);
    await named(page, 'Undo').press('Enter');
    await position(page, 1, 1, false);
    await expect(page.getByRole('application', { name: 'Spatial graph' })).toBeFocused();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const warning = actions(page).getByRole('alert');
    await expect(warning).toContainText('Unsaved changes.');
    const lines = await warning.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return Array.from(range.getClientRects(), ({ x, y, width, height }) =>
        element.contains(document.elementFromPoint(x + width / 2, y + height / 2)),
      );
    });
    expect(lines.length).toBeGreaterThan(1);
    expect(lines).not.toContain(false);
    // Keep the selected node summary accessible even while a storage alert is shown.
    const summary = actions(page).locator('.placement-feedback strong');
    await expect(summary).toBeVisible();
    await expect(summary).toBeInViewport({ ratio: 1 });
    await expect(summary).toContainText('B · (3, 1) · Automatic');
    await toggle.focus();
    await expect(toggle).toBeFocused();
    expect(
      await page.getByRole('region', { name: 'Renderer metrics' }).evaluate((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }),
    ).toBe(true);
  });
}

test('returns focus to the map only when narrowing beside Assets hides the focused command', async ({
  page,
}) => {
  await openApp(page, plan);
  await moveAcross(page);
  const assets = named(page, 'Assets');
  await assets.click();
  for (const control of [named(page, 'Reset placement'), assets]) {
    await page.setViewportSize({ width: 760, height: 320 });
    await expect(actions(page)).toBeVisible();
    await control.focus();
    await expect(control).toBeFocused();
    await page.setViewportSize({ width: 697, height: 320 });
    await expect(actions(page)).toBeHidden();
    await expect(
      control === assets ? assets : page.getByRole('application', { name: 'Spatial graph' }),
    ).toBeFocused();
  }
});

test('keeps focused placement actions clear of expanded metrics', async ({ page }) => {
  await openApp(page, plan);
  await select(page, points(await frame(page)).roof(1, 1));
  const surface = page.getByRole('application');
  const edit = page.getByRole('checkbox', { name: 'Edit placement' });
  const choose = named(page, 'Choose destination');
  const metrics = named(page, 'Performance and state');
  await metrics.click();
  await surface.focus();
  await page.keyboard.press('d');
  await expect(named(page, 'Assets')).toHaveAttribute('aria-expanded', 'true');

  async function expectExposed(control: typeof choose) {
    await expect(control).toBeFocused();
    await expect(metrics).toHaveAttribute('aria-expanded', 'true');
    await expect(metrics).toBeInViewport({ ratio: 1 });
    await expect(control).toBeInViewport({ ratio: 1 });
    expect(
      await control.evaluate((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }),
    ).toBe(true);
  }

  await page.setViewportSize({ width: 760, height: 320 });
  await page.keyboard.press('Tab');
  await expectExposed(edit);
  await page.keyboard.press('Space');
  await expect(edit).not.toBeChecked();
  await page.keyboard.press('Space');
  await page.keyboard.press('Tab');
  await expectExposed(choose);

  await page.keyboard.press('d');
  await expect(named(page, 'Assets')).toHaveAttribute('aria-expanded', 'false');
  await page.setViewportSize({ width: 1280, height: 720 });
  await surface.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expectExposed(choose);
  await page.setViewportSize({ width: 360, height: 300 });
  await expectExposed(choose);
  expect(await raw(page)).toBeNull();
});

test('cancels the preview or pending release before giving Escape to Controls', async ({
  page,
}) => {
  await openApp(page, plan + controls);
  const { roof, floor } = points(await frame(page));
  const start = roof(1, 1);
  const end = floor(5, 17);
  await select(page, start);
  const panel = named(page, 'Controls');
  const choose = named(page, 'Choose destination');
  const cancel = named(page, 'Cancel');
  await choose.click();
  await expect(cancel).toBeEnabled();
  await cancel.click();
  await expect(status(page)).toContainText('Move cancelled.');
  await choose.click();
  await page.mouse.move(end.x, end.y);
  await expect(status(page)).toContainText('Free slot');
  await page.keyboard.down('Escape');
  await page.keyboard.down('Escape');
  await page.keyboard.up('Escape');
  await expect(panel).toHaveAttribute('aria-expanded', 'true');
  await expect(cancel).toBeDisabled();
  await expect(status(page)).toContainText('Move cancelled.');
  await waitIdle(page);

  // Release with no frame showing this destination, then cancel before the
  // browser submits the pending preview. Replay all requested callbacks.
  const resume = await holdFrames(page);
  await drag(page, start, end);
  await page.mouse.up();
  expect(await status(page).textContent()).toContain('Free slot');
  await page.keyboard.press('Escape');
  expect(await resume.evaluate((release) => release())).toBeGreaterThan(0);
  await expect(panel).toHaveAttribute('aria-expanded', 'true');
  await expect(status(page)).toContainText('Move cancelled.');
  await position(page, 1, 1, false);
  expect((await frame(page)).selection).toEqual(['A']);
  expect(await raw(page)).toBeNull();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveAttribute('aria-expanded', 'false');
  await expect(choose).toBeVisible();
  expect((await frame(page)).selection).toEqual(['A']);
  await moveAcross(page);
});

test('reflects the current edit mode before the first move', async ({ page }) => {
  await page.setViewportSize({ width: 680, height: 640 });
  await openApp(page, plan + '&edit=0');
  const edit = page.getByLabel('Edit placement');
  await expect(status(page)).toContainText('Editing is off.');
  await edit.focus();
  await page.keyboard.press('Space');
  await expect(edit).toBeChecked();
  await expect(status(page)).toContainText('Gate and Pier stay fixed.');
  await named(page, 'Assets').click();
  await expect(page.getByRole('status').filter({ hasText: 'Gate and Pier' })).toBeVisible();
  await named(page, 'Assets').click();
  await edit.uncheck();
  await expect(status(page)).toContainText('Editing is off.');
});

test('explains a lane refusal on the first destination click', async ({ page }) => {
  await openApp(page, plan);
  const { floor } = points(await frame(page));
  await select(page, floor(1, 1));
  await named(page, 'Choose destination').click();
  const lane = floor(4, 17);
  await page.mouse.click(lane.x, lane.y);
  await expect(named(page, 'Cancel')).toBeDisabled();
  await expect(status(page)).toContainText('Point inside a grid slot.');
  const open = floor(5, 17);
  await page.mouse.click(open.x, open.y);
  await expect.poll(async () => (await frame(page)).selection).toEqual(['Harbor']);
  await position(page, 1, 1, false);
  expect(await raw(page)).toBeNull();
});

test('keeps the first successful move visible when Reset appears', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 280 });
  await openApp(page, plan + controls);
  await moveAcross(page);
  await expect(status(page)).toBeInViewport({ ratio: 1 });
  expect((await saved(page)).state.revision).toBe(1);
});

test('keeps Controls scrolled when selection changes without new placement feedback', async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 320 });
  await openApp(page, plan + controls);
  await moveAcross(page);
  await named(page, 'Run benchmark').scrollIntoViewIfNeeded();
  const scroll = page.locator('.controls-scroll');
  const before = await scroll.evaluate((element) => element.scrollTop);
  await expect(status(page)).not.toBeInViewport();
  const { frameId } = (await frame(page)).stats;
  await page.setViewportSize({ width: 760, height: 300 });
  await expect.poll(async () => (await frame(page)).stats.frameId).toBeGreaterThan(frameId);
  await waitIdle(page);
  expect(await scroll.evaluate((element) => element.scrollTop)).toBe(before);
  await select(page, points(await frame(page)).floor(5, 17));
  await expect(status(page)).toContainText('A · (5, 17) · Pinned');
  await expect(status(page)).toContainText('Moved A to (5, 17).');
  expect(await scroll.evaluate((element) => element.scrollTop)).toBe(before);
});

test('reveals a new destination after scrolling during a move', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 320 });
  await openApp(page, plan + controls);
  const { floor } = points(await frame(page));
  await select(page, floor(1, 1));
  await named(page, 'Choose destination').click();
  await named(page, 'Run benchmark').scrollIntoViewIfNeeded();
  await expect(status(page)).not.toBeInViewport();
  const slot = floor(5, 17);
  await page.mouse.move(slot.x, slot.y);
  await expect(status(page)).toContainText('Free slot');
  await expect(status(page)).toBeInViewport({ ratio: 1 });
  await page.mouse.click(slot.x, slot.y);
  await position(page, 5, 17, true);
  await expect(status(page)).toContainText('Moved A to (5, 17).');
  await expect(status(page)).toBeInViewport({ ratio: 1 });
});

for (const [drawer, width, height, scroll] of [
  ['assets', 697, 640, false],
  ['controls', 760, 320, false],
  ['controls', 1280, 640, true],
] as const) {
  test(`shows placement feedback beside ${drawer} at ${width}×${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openApp(page, plan + '&drawer=' + drawer);
    if (scroll) {
      await named(page, 'Run benchmark').scrollIntoViewIfNeeded();
    }

    // The map stays usable beside the drawer. A newer record prevents saving.
    await page.evaluate((name) => localStorage.setItem(name, '{'), key);
    const { floor } = points(await frame(page));
    await drag(page, floor(1, 1), floor(5, 17));
    const feedback = page.getByRole('status').filter({ hasText: '(5, 17)' });
    await expect(feedback).toContainText('Free slot');
    await expect(feedback).toBeInViewport({ ratio: 1 });
    await page.mouse.up();
    await position(page, 5, 17, true);
    await expect(feedback).toContainText('Moved A to (5, 17).');
    await expect(feedback).toBeInViewport({ ratio: 1 });
    const warning = page.getByRole('alert');
    await expect(warning).toContainText('Unsaved changes.');
    await expect(warning).toBeInViewport({ ratio: 1 });
    expect(await raw(page)).toBe('{');

    if (drawer === 'assets') {
      await page.setViewportSize({ width, height: 240 });
      await expect(warning).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole('region', { name: 'Specimen catalog' })).toBeVisible();
    }

    await page.reload();
    await waitIdle(page);
    await expect(warning).toContainText('Cannot read saved placement.');
    await expect(warning).toBeInViewport({ ratio: 1 });
  });
}

test('keeps Assets specimen list steady when previewing and committing a swap at 697×640', async ({
  page,
}) => {
  await page.setViewportSize({ width: 697, height: 640 });
  await openApp(page, plan + '&drawer=assets');
  const list = page.locator('.specimen-list');
  const beforeBox = await list.boundingBox();
  expect(beforeBox).not.toBeNull();
  const { floor } = points(await frame(page));
  await drag(page, floor(1, 1), floor(3, 1));
  const feedback = page.locator('.panel > .placement-feedback [role="status"]');
  await expect(feedback).toContainText('Swap · A → (3, 1)');
  await expect(feedback).toContainText('B → (1, 1)');
  const duringBox = await list.boundingBox();
  expect(duringBox).toEqual(beforeBox);
  await page.mouse.up();
  await waitIdle(page);
  await expect(feedback).toContainText('Swapped · A → (3, 1) Pinned');
  await expect(feedback).toContainText('B → (1, 1) Automatic');
  const places = await page.evaluate(() => ({
    a: window.appTrace.readPlace!('A'),
    b: window.appTrace.readPlace!('B'),
  }));
  expect(places).toEqual({
    a: { slot: { explicitContainerId: 'Harbor', localU: 3, localV: 1 }, pinned: true },
    b: { slot: { explicitContainerId: 'Harbor', localU: 1, localV: 1 }, pinned: false },
  });
});

for (const drawer of ['Assets', 'Controls']) {
  test(`keeps the conflict and focused Reset visible with ${drawer} open`, async ({ page }) => {
    await page.setViewportSize({ width: 760, height: 240 });
    await openApp(page, plan);
    await moveAcross(page);
    await page.evaluate((name) => localStorage.removeItem(name), key);
    await named(page, 'Performance and state').click();
    await named(page, drawer).click();

    const reset = named(page, 'Reset placement');
    const warning = actions(page).getByRole('alert');
    await reset.press('Enter');
    await expect(warning).toContainText('Reload');
    await expect(warning).toBeInViewport({ ratio: 1 });
    await expect(reset).toBeFocused();
    await expect(reset).toBeInViewport({ ratio: 1 });

    await named(page, 'Undo').click();
    await position(page, 1, 1, false);
    await expect(status(page)).toBeInViewport({ ratio: 1 });
    await expect(warning).toContainText('Unsaved changes.');
    await expect(warning).toBeInViewport({ ratio: 1 });
    // The failed reset repeats the same warning after the panel has scrolled.
    await reset.click();
    await expect(reset).toBeFocused();
    await expect(reset).toBeInViewport({ ratio: 1 });
    await expect(warning).toBeInViewport({ ratio: 1 });
    expect(await raw(page)).toBeNull();
  });
}

test('keeps the offscreen hint and save warning next to the focused command', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 240 });
  await openApp(page, plan);
  await moveAcross(page);
  await select(page, points(await frame(page)).floor(5, 17));
  await page.evaluate((name) => localStorage.removeItem(name), key);
  await page.setViewportSize({ width: 320, height: 240 });
  await page.getByRole('application').focus();
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('ArrowDown');
  }
  await waitIdle(page);
  await named(page, 'Performance and state').click();
  const reset = named(page, 'Reset placement');
  const warning = actions(page).getByRole('alert');
  await reset.click();
  await expect(warning).toContainText('Reload');
  for (const command of [named(page, 'Choose destination'), reset]) {
    await command.press('Enter');
    await expect(command).toBeFocused();
    await expect(command).toBeInViewport({ ratio: 1 });
    await expect(status(page)).toBeInViewport({ ratio: 1 });
    await expect(warning).toBeInViewport({ ratio: 1 });
    await expect(status(page)).toContainText('Show the node and target slot.');
  }
  expect(await raw(page)).toBeNull();
});

test('preserves a newer layout from another tab across local undo, move and reset', async ({
  page,
  context,
}) => {
  await openApp(page, plan);
  await moveAcross(page);
  await tab(context, async (other) => {
    await openApp(other, plan);
    const { floor } = points(await frame(other));
    await drag(other, floor(3, 1), floor(1, 1));
    await other.mouse.up();
    await expect(status(other)).toContainText('Moved B to (1, 1).');
    await waitIdle(other);
  });
  await page.bringToFront();
  const latest = await raw(page);
  const warning = actions(page).getByRole('alert');
  await named(page, 'Undo').click();
  await position(page, 1, 1, false);
  await expect(warning).toContainText('Unsaved changes.');
  await expect(warning).toContainText('Reload');
  expect(await raw(page)).toBe(latest);

  const { floor } = points(await frame(page));
  await drag(page, floor(1, 1), floor(5, 15));
  await page.mouse.up();
  await expect(status(page)).toContainText('Moved A to (5, 15).');
  await position(page, 5, 15, true);
  await named(page, 'Reset placement').click();
  await expect(warning).toContainText('Unsaved changes.');
  expect(await raw(page)).toBe(latest);

  await page.reload();
  await waitIdle(page);
  await expect(warning).toHaveCount(0);
  await select(page, points(await frame(page)).floor(1, 1), 'B');
  await named(page, 'Undo').click();
  await position(page, 5, 17, true);
  expect((await saved(page)).state.revision).toBe(3);
});

test('rejects a stale undo independently and preserves the record until an explicit reset', async ({
  page,
}) => {
  await openApp(page, plan);
  await moveAcross(page);
  const pair = await saved(page);
  const stale = JSON.stringify({ ...pair, transaction: { ...pair.transaction, revision: 2 } });
  await page.evaluate(([key, text]) => localStorage.setItem(key!, text!), [key, stale]);
  await page.reload();
  await position(page, 5, 17, true);
  await named(page, 'Undo').click();
  await expect(status(page)).toContainText('This move does not match the saved layout.');
  await expect(named(page, 'Undo')).toBeFocused();
  expect(await raw(page)).toEqual(stale);
  await position(page, 5, 17, true);

  const wrongBase = JSON.stringify({ ...pair, state: { ...pair.state, baseKey: 'other' } });
  const fixed = ['Gate', 'Pier'].map((nodeId) =>
    JSON.stringify({
      state: {
        ...pair.state,
        undoOf: null,
        patch: { nodePins: [{ ...pair.state.patch.nodePins[0], nodeId }] },
      },
      transaction: null,
    }),
  );
  const automatic = ['Gate', 'Pier'].map((nodeId) =>
    JSON.stringify({
      state: {
        ...pair.state,
        undoOf: null,
        patch: { nodePins: [] },
        automaticSlots: [{ ...pair.state.patch.nodePins[0], nodeId }],
      },
      transaction: null,
    }),
  );
  const undoOfFixed = (
    [
      ['Gate', 3, 13],
      ['Pier', 7, 13],
    ] as const
  ).map(([nodeId, localU, localV]) =>
    JSON.stringify({
      state: {
        ...pair.state,
        automaticSlots: [],
        undoOf: [
          {
            nodeId: 'A',
            from: {
              slot: { explicitContainerId: 'Harbor', localU, localV },
              pinned: false,
            },
          },
          {
            nodeId,
            from: {
              slot: {
                explicitContainerId: 'Harbor',
                localU: pair.state.patch.nodePins[0]!.localU,
                localV: pair.state.patch.nodePins[0]!.localV,
              },
              pinned: false,
            },
          },
        ],
      },
      transaction: null,
    }),
  );
  for (const text of [wrongBase, '{invalid', ...fixed, ...automatic, ...undoOfFixed]) {
    await page.evaluate(
      ({ key, text }) => {
        localStorage.setItem(key, text);
        localStorage.setItem('another-preset', 'untouched');
      },
      { key, text },
    );
    await page.reload();
    await position(page, 1, 1, false);
    await expect(actions(page).getByRole('alert')).toContainText('Showing the original layout.');
    await expect(page.getByLabel('Edit placement')).toHaveCount(0);
    await expect(named(page, 'Undo')).toHaveCount(0);
    await expect(named(page, 'Choose destination')).toHaveCount(0);
    const before = await frame(page);
    const { floor } = points(before);
    await drag(page, floor(1, 1), floor(5, 17));
    await page.mouse.up();
    await position(page, 1, 1, false);
    expect((await frame(page)).origin).not.toEqual(before.origin);
    expect(await page.evaluate(() => window.appTrace.engine!.placement!.revision)).toBe(0);
    expect(await raw(page)).toBe(text);
    await named(page, 'Reset placement').click();
    await position(page, 1, 1, false);
    await expect(page.getByLabel('Edit placement')).toBeChecked();
    expect(await raw(page)).toBeNull();
    expect(await page.evaluate(() => localStorage.getItem('another-preset'))).toBe('untouched');
  }
});

test('retains the unsaved warning through a failed reset until undo saves successfully', async ({
  page,
}) => {
  await openApp(page, plan);
  const restore = await page.evaluateHandle(() => {
    const proto = Storage.prototype;
    const setItem = Object.getOwnPropertyDescriptor(proto, 'setItem')!;
    const removeItem = Object.getOwnPropertyDescriptor(proto, 'removeItem')!;
    const deny = () => {
      throw new DOMException('Write denied', 'QuotaExceededError');
    };
    proto.setItem = deny;
    proto.removeItem = deny;
    return () => {
      Object.defineProperties(proto, { setItem, removeItem });
    };
  });
  await moveAcross(page);
  const warning = actions(page).getByRole('alert');
  await expect(warning).toContainText('Unsaved changes.');
  await named(page, 'Reset placement').click();
  await expect(warning).toContainText('Cannot clear saved placement.');
  await expect(warning).toContainText('Unsaved changes.');
  await position(page, 5, 17, true);
  expect(await raw(page)).toBeNull();
  await restore.evaluate((enable) => enable());
  await named(page, 'Undo').click();
  await position(page, 1, 1, false);
  await expect(warning).toHaveCount(0);
  expect((await saved(page)).state.revision).toEqual(2);
});

test('keeps the original view read-only when browser storage is inaccessible', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      get() {
        throw new DOMException('Storage denied', 'SecurityError');
      },
    });
  });
  await openApp(page, plan + controls);
  const warning = actions(page).getByRole('alert');
  await expect(warning).toContainText('Cannot read saved placement.');
  await expect(named(page, 'Choose destination')).toHaveCount(0);
  await named(page, 'Reset placement').click();
  await expect(warning).toContainText('Cannot clear saved placement.');
  await select(page, points(await frame(page)).roof(1, 1));
  await page.getByLabel('Scene preset').selectOption('nested-graph');
  await waitIdle(page);
  await expect(actions(page)).toHaveCount(0);
});

for (const width of [320, 760]) {
  test(`keeps summary, 2-line alert and focused command visible simultaneously in open Controls at ${width}×150`, async ({
    page,
  }) => {
    await openApp(page, plan + controls);
    await moveAcross(page);
    await select(page, points(await frame(page)).roof(3, 1), 'B');
    await page.evaluate((name) => localStorage.removeItem(name), key);
    await page.setViewportSize({ width, height: 150 });
    await waitIdle(page);
    await named(page, 'Undo').click();
    await position(page, 1, 1, false);
    const choose = named(page, 'Choose destination');
    await choose.focus();
    await expect(choose).toBeFocused();
    const visible = await page.evaluate(() => {
      const scroll = document.querySelector('.controls-scroll')!.getBoundingClientRect();
      const summary = document
        .querySelector('.controls .placement-feedback strong')!
        .getBoundingClientRect();
      const alertEl = document.querySelector('.controls .placement-feedback [role="alert"]')!;
      const alert = alertEl.getBoundingClientRect();
      const lineHeight = parseFloat(getComputedStyle(alertEl).lineHeight) || 12;
      const button = document.activeElement!.getBoundingClientRect();
      const inside = (rect: DOMRect) =>
        rect.height > 0 && rect.top >= scroll.top - 0.5 && rect.bottom <= scroll.bottom + 0.5;
      return {
        summary: inside(summary),
        alert: inside(alert),
        button: inside(button),
        multiline: alert.height > lineHeight * 1.4,
        text: alertEl.textContent,
      };
    });
    expect(visible.summary).toBe(true);
    expect(visible.alert).toBe(true);
    expect(visible.button).toBe(true);
    expect(visible.multiline).toBe(true);
    expect(visible.text).toContain('Unsaved changes.');
  });
}

test('keeps Harbor usable across pre-event context loss, pack switch with nested error, and foreign error', async ({
  page,
}) => {
  // 1. Pre-event loseContext() synchronously before switching preset to placement.
  await openApp(page, 'scene=prisms-100&mode=plan&drawer=controls');
  const extension = await page.evaluateHandle(() => {
    const [gl] = window.appTrace.contexts;
    const ext = gl!.getExtension('WEBGL_lose_context')!;
    ext.loseContext();
    const select = document.querySelector<HTMLSelectElement>('select')!;
    select.value = 'placement';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return ext;
  });
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine?.getStats().state))
    .toBe('lost');
  await extension.evaluate((ext) => ext.restoreContext());
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine?.getStats().state))
    .toBe('ready');
  await page.evaluate(() => {
    const trace = window.appTrace;
    const [gl] = trace.contexts;
    trace.losses = 0;
    trace.errors = trace.errors.filter((error) => error !== gl!.CONTEXT_LOST_WEBGL);
  });
  await waitIdle(page);
  await expect(actions(page)).toHaveCount(1);
  await expect(named(page, 'Link')).toBeEnabled();
  await position(page, 1, 1, false);

  // 2. Saved revision 1 + nested setWorldPack during bufferData + nested PlacementError stays revision 1 with Undo.
  await moveAcross(page);
  const record = await raw(page);
  const preset = page.getByLabel('Scene preset');
  await preset.selectOption('prisms-100');
  await waitIdle(page);
  await page.evaluate(
    ({ snapshot, wrongKey, pack }) => {
      const engine = window.appTrace.engine!;
      const [gl] = window.appTrace.contexts;
      const write = gl!.bufferData.bind(gl);
      Object.defineProperty(gl!, 'bufferData', {
        configurable: true,
        value(...args: Parameters<typeof write>) {
          write(...args);
          if (!engine.placement) {
            return;
          }
          Object.defineProperty(gl!, 'bufferData', { value: write });
          engine.setWorldPack(pack);
          const stop = engine.interaction.subscribe(() => {
            stop();
            engine.setScene(snapshot, {
              placement: {
                baseKey: wrongKey,
                initial: engine.placement!.save(),
                canMove: () => true,
              },
            });
          });
        },
      });
    },
    { snapshot: foreignHarbor(), wrongKey: 'incompatible-nested-key', pack: Prisms },
  );
  await preset.selectOption('placement');
  await position(page, 5, 17, true);
  await expect(named(page, 'Undo')).toBeEnabled();
  expect(await raw(page)).toBe(record);

  // 3. Foreign grid replacing Harbor during bufferData + foreign subscriber PlacementError must not clobber foreign editor.
  await preset.selectOption('prisms-100');
  await waitIdle(page);
  const foreignCheck = await page.evaluateHandle(
    ({ snapshot }) => {
      const engine = window.appTrace.engine!;
      const [gl] = window.appTrace.contexts;
      let foreign: PlacementEditor | null = null;
      const write = gl!.bufferData.bind(gl);
      Object.defineProperty(gl!, 'bufferData', {
        configurable: true,
        value(...args: Parameters<typeof write>) {
          write(...args);
          if (!engine.placement) {
            return;
          }
          Object.defineProperty(gl!, 'bufferData', { value: write });
          const saved = engine.placement.save();
          const stop = engine.interaction.subscribe(() => {
            stop();
            engine.setScene(snapshot, {
              placement: {
                baseKey: 'incompatible-foreign-key',
                initial: saved,
                canMove: () => true,
              },
            });
          });
          foreign = engine.setScene(snapshot, {
            placement: {
              baseKey: saved.baseKey,
              initial: saved,
              canMove: () => true,
            },
          });
        },
      });
      return () => ({
        withdrawn: engine.placement === null,
        revision: foreign?.revision ?? -1,
      });
    },
    { snapshot: foreignHarbor() },
  );
  await preset.selectOption('placement');
  await expectWithdrawn(page, record);
  expect(await foreignCheck.evaluate((read) => read())).toEqual({ withdrawn: true, revision: 1 });
});

test('keeps demo ownership consistent across rejected preset rollbacks, foreign clearInteraction, interaction rotation, and terminal focus loss', async ({
  page,
}) => {
  // 1. Rejected placement -> nested-graph preserves Harbor demo, edit toggle and selection binding.
  await openApp(page, plan + controls);
  await moveAcross(page);
  const preset = page.getByLabel('Scene preset');
  await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    const real = engine.setScene.bind(engine);
    engine.setScene = (...args: unknown[]) => {
      engine.setScene = real;
      const first = args[0];
      if (first && typeof first === 'object' && 'geometryRevision' in first) {
        args[0] = { ...(first as Record<string, unknown>), geometryRevision: -1 };
      }
      return Reflect.apply(real, engine, args) as null;
    };
  });
  await preset.selectOption('nested-graph');
  await expect(page.getByRole('alert').first()).toContainText('Could not apply settings');
  await select(page, points(await frame(page)).roof(3, 1), 'B');
  await expect(page.locator('.controls .placement-feedback strong')).toContainText('B ·');
  await page.getByLabel('Edit placement').uncheck();
  const blockedMove = await page.evaluate(() =>
    window.appTrace.engine!.placement!.move('A', {
      explicitContainerId: 'Harbor',
      localU: 5,
      localV: 15,
    }),
  );
  expect(blockedMove).toEqual({ ok: false, reason: 'denied' });
  await page.getByLabel('Edit placement').check();
  await named(page, 'Choose destination').click();
  await expect(named(page, 'Cancel')).toBeEnabled();
  await named(page, 'Cancel').click();

  // 2. Rejected placement-modes -> placement keeps placement-modes live on focus and edge commands.
  await preset.selectOption('placement-modes');
  await waitIdle(page);
  await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    const real = engine.setScene.bind(engine);
    engine.setScene = (...args: unknown[]) => {
      engine.setScene = real;
      const first = args[0];
      if (first && typeof first === 'object' && 'geometryRevision' in first) {
        args[0] = { ...(first as Record<string, unknown>), geometryRevision: -1 };
      }
      return Reflect.apply(real, engine, args) as null;
    };
  });
  await preset.selectOption('placement');
  await expect(page.getByRole('alert').first()).toContainText('Could not apply settings');
  await page.getByRole('application').focus();
  await waitIdle(page);
  await named(page, 'Cross').click();
  await waitIdle(page);
  expect(await page.evaluate(() => window.appTrace.engine!.highlightedEdgeId)).toBe('Cross');

  // 3. Rejected drakon -> placement keeps DRAKON interaction tracking intact.
  await preset.selectOption('drakon');
  await waitIdle(page);
  await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    const real = engine.setScene.bind(engine);
    engine.setScene = (...args: unknown[]) => {
      const first = args[0];
      if (first && typeof first === 'object' && 'geometryRevision' in first) {
        engine.setScene = real;
        args[0] = { ...(first as Record<string, unknown>), geometryRevision: -1 };
      }
      return Reflect.apply(real, engine, args) as null;
    };
  });
  await preset.selectOption('placement');
  await expect(page.getByRole('alert').first()).toContainText('Could not apply settings');
  await page.getByRole('button', { name: 'Address to Process' }).click();
  await waitIdle(page);
  await expect(page.getByRole('button', { name: 'Follow to Process' })).toBeVisible();

  // 4. Interaction rotation + foreign PlacementError during prisms-100 -> placement does not enter blocked fallback.
  await preset.selectOption('prisms-100');
  await waitIdle(page);
  const record = await raw(page);
  const savedState = (JSON.parse(record!) as { state: PlacementState }).state;
  await page.evaluate(
    ({ snapshot, saved }) => {
      const engine = window.appTrace.engine!;
      const [gl] = window.appTrace.contexts;
      const write = gl!.bufferData.bind(gl);
      Object.defineProperty(gl!, 'bufferData', {
        configurable: true,
        value(...args: Parameters<typeof write>) {
          write(...args);
          Object.defineProperty(gl!, 'bufferData', { value: write });
          engine.setScene(null);
          engine.setScene(snapshot);
          const stop = engine.interaction.subscribe(() => {
            stop();
            engine.setScene(snapshot, {
              placement: {
                baseKey: 'wrong-key-after-rotation',
                initial: saved,
                canMove: () => true,
              },
            });
          });
        },
      });
    },
    { snapshot: foreignHarbor(), saved: savedState },
  );
  await preset.selectOption('placement');
  await expectWithdrawn(page, record);
  await expect(page.locator('.placement-actions')).toHaveCount(0);

  // 4b. Foreign editable grid matching Harbor/geometryRevision during prisms-100 -> placement is not mutated by clearInteraction.
  await preset.selectOption('prisms-100');
  await waitIdle(page);
  const foreignClear = await page.evaluateHandle(
    ({ snapshot, saved }) => {
      const engine = window.appTrace.engine!;
      const real = engine.setScene.bind(engine);
      let foreignEditor: PlacementEditor | null = null;
      let clearedForeign = false;
      engine.setScene = (...args: unknown[]) => {
        const result = Reflect.apply(real, engine, args) as PlacementEditor | null;
        const first = args[0] as { geometryRevision?: number } | null;
        if (
          first &&
          typeof first === 'object' &&
          typeof first.geometryRevision === 'number' &&
          result
        ) {
          engine.setScene = real;
          const rev = first.geometryRevision;
          const matching = {
            ...snapshot,
            geometryRevision: rev,
            chunks: snapshot.chunks.map((chunk) => ({ ...chunk, geometryRevision: rev })),
          };
          foreignEditor = real(matching, {
            placement: { baseKey: saved.baseKey, initial: saved, canMove: () => true },
          });
          engine.interaction.select('A');
          engine.interaction.subscribe(() => {
            if (engine.placement === foreignEditor && engine.interaction.selection.length === 0) {
              clearedForeign = true;
              engine.interaction.select('A');
            }
          });
        }
        return result;
      };
      return () => ({
        clearedForeign,
        keptForeign: engine.placement === null,
        foreignRevision: foreignEditor?.revision ?? -1,
      });
    },
    { snapshot: foreignHarbor(), saved: savedState },
  );
  await preset.selectOption('placement');
  await expectWithdrawn(page, record);
  expect(await foreignClear.evaluate((read) => read())).toEqual({
    clearedForeign: false,
    keptForeign: true,
    foreignRevision: 1,
  });

  // 5. Terminal render failure while Choose destination is focused returns focus to Controls button.
  await openApp(page, plan + controls);
  await select(page, points(await frame(page)).roof(5, 17), 'A');
  const choose = named(page, 'Choose destination');
  await choose.focus();
  await expect(choose).toBeFocused();
  await page.evaluate(() => {
    const [gl] = window.appTrace.contexts;
    Object.defineProperty(gl!, 'clear', {
      configurable: true,
      value() {
        throw new Error('fatal gl clear');
      },
    });
    window.appTrace.engine!.setTheme('light');
  });
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine!.getStats().state))
    .toBe('failed');
  expect(await page.evaluate(() => document.activeElement?.textContent?.trim() ?? null)).toBe(
    'Controls',
  );
});

test('rejects foreign editable grids on non-editable presets/diagrams, refreshes Harbor rollback, and preserves focus on rejected popstate and Reset OOM', async ({
  page,
}) => {
  // 1. Foreign editable grid on placement -> placement-modes is not accepted or cleared as placement-modes.
  await openApp(page, plan + controls);
  const preset = page.getByLabel('Scene preset');
  const foreignModes = packScene(
    layoutGraph({
      containers: [
        { id: 'root', parentId: null },
        { id: 'west', parentId: 'root' },
        { id: 'east', parentId: 'root' },
        { id: 'inner', parentId: 'west' },
        { id: 'wing', parentId: 'east' },
      ],
      nodes: [
        { id: 'tower', containerId: 'inner' },
        { id: 'gate', containerId: 'west' },
        { id: 'wing-0', containerId: 'wing' },
      ],
      landmarks: [],
      edges: [],
    }),
  );
  const foreignModesCheck = await page.evaluateHandle((snapshot) => {
    const engine = window.appTrace.engine!;
    const real = engine.setScene.bind(engine);
    let foreignEditor: PlacementEditor | null = null;
    let clearedWhileForeign = false;
    let matchedFragment = false;
    engine.setScene = (...args: unknown[]) => {
      const result = Reflect.apply(real, engine, args) as PlacementEditor | null;
      const first = args[0] as {
        geometryRevision?: number;
        fragments?: readonly { logicalContainerId: string; fragmentId: string }[];
      } | null;
      if (
        first &&
        typeof first === 'object' &&
        typeof first.geometryRevision === 'number' &&
        first.fragments?.at(-1)?.logicalContainerId === 'wing'
      ) {
        engine.setScene = real;
        const rev = first.geometryRevision;
        const matching = {
          ...snapshot,
          geometryRevision: rev,
          chunks: snapshot.chunks.map((chunk) => ({ ...chunk, geometryRevision: rev })),
        };
        matchedFragment =
          matching.fragments.at(-1)?.fragmentId === first.fragments.at(-1)?.fragmentId;
        foreignEditor = real(matching, {
          placement: { baseKey: 'foreign-modes', canMove: () => true },
        });
        engine.interaction.select('gate');
        engine.interaction.setFocus('gate');
        engine.interaction.subscribe(() => {
          if (engine.placement === foreignEditor && engine.interaction.selection.length === 0) {
            clearedWhileForeign = true;
          }
        });
      }
      return result;
    };
    return () => ({
      matchedFragment,
      clearedWhileForeign,
      withdrawn: engine.placement === null,
    });
  }, foreignModes);
  await preset.selectOption('placement-modes');
  await expect(page.getByRole('alert').first()).toContainText('Scene unavailable');
  await expect(named(page, 'Cross')).toHaveCount(0);
  expect(await foreignModesCheck.evaluate((read) => read())).toEqual({
    matchedFragment: true,
    clearedWhileForeign: false,
    withdrawn: true,
  });

  // 2. Foreign editable grid reusing a DRAKON container ID withdraws DRAKON commands.
  await preset.selectOption('drakon');
  await waitIdle(page);
  const drakonSheetId = await page.evaluate(() => {
    const { interaction } = window.appTrace.engine!;
    for (let i = 1; i < 64; i++) {
      const id = 'sheet/' + i;
      if (interaction.getTarget(id)?.kind === 'container') {
        return id;
      }
    }
    return null;
  });
  expect(drakonSheetId).not.toBeNull();
  const foreignDrakon = packScene(
    layoutGraph({
      containers: [{ id: drakonSheetId!, parentId: null }],
      nodes: [
        { id: 'processAddr', containerId: drakonSheetId! },
        { id: 'process', containerId: drakonSheetId! },
      ],
      landmarks: [],
      edges: [],
    }),
  );
  await page.evaluate((snapshot) => {
    const engine = window.appTrace.engine!;
    engine.setScene(snapshot, {
      placement: { baseKey: 'foreign-drakon', canMove: () => true },
    });
    engine.interaction.select('processAddr');
  }, foreignDrakon);
  await expect(page.getByRole('button', { name: 'Follow to Process' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Address to Process' })).toHaveCount(0);
  expect(await page.evaluate(() => window.appTrace.engine!.placement)).toBeNull();

  // 2b. Foreign editable grid reusing a Mermaid container ID withdraws diagram and keeps recovery draft.
  await preset.selectOption('mermaid-flowchart');
  await waitIdle(page);
  const draftField = page.getByRole('textbox', { name: 'Mermaid source' });
  await expect(draftField).toBeVisible();
  const originalMermaid = await draftField.inputValue();
  const editedMermaid = originalMermaid + '\n  A --> Z';
  await draftField.fill(editedMermaid);
  const mermaidSheetId = await page.evaluate(() => {
    const { interaction } = window.appTrace.engine!;
    for (let i = 1; i < 64; i++) {
      const id = 'mermaid:' + i;
      if (interaction.getTarget(id)?.kind === 'container') {
        return id;
      }
    }
    return null;
  });
  expect(mermaidSheetId).not.toBeNull();
  const foreignMermaid = packScene(
    layoutGraph({
      containers: [{ id: mermaidSheetId!, parentId: null }],
      nodes: [{ id: 'A', containerId: mermaidSheetId! }],
      landmarks: [],
      edges: [],
    }),
  );
  await page.evaluate((snapshot) => {
    const engine = window.appTrace.engine!;
    engine.setScene(snapshot, {
      placement: { baseKey: 'foreign-mermaid', canMove: () => true },
    });
    engine.interaction.select('A');
  }, foreignMermaid);
  await expect(page.locator('.plan-notice')).toHaveText('Diagram unavailable.');
  await expect(draftField).toHaveJSProperty('readOnly', true);
  await expect(draftField).toHaveValue(editedMermaid);

  // 3. Rejected placement -> nested-graph refreshes PlacementControls if selection/move changed during the switch.
  await openApp(page, plan + controls);
  await select(page, points(await frame(page)).roof(1, 1), 'A');
  await expect(page.locator('.controls .placement-feedback strong')).toContainText('A · (1, 1)');
  await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    const real = engine.setScene.bind(engine);
    engine.setScene = (...args: unknown[]) => {
      engine.setScene = real;
      engine.placement!.move('A', { explicitContainerId: 'Harbor', localU: 5, localV: 17 });
      engine.interaction.select('B');
      engine.interaction.setFocus('B');
      const first = args[0];
      if (first && typeof first === 'object' && 'geometryRevision' in first) {
        args[0] = { ...(first as Record<string, unknown>), geometryRevision: -1 };
      }
      return Reflect.apply(real, engine, args) as null;
    };
  });
  await page.getByLabel('Scene preset').selectOption('nested-graph');
  await expect(page.getByRole('alert').first()).toContainText('Could not apply settings');
  await expect(page.locator('.controls .placement-feedback strong')).toContainText(
    'B · (3, 1) · Automatic',
  );
  await expect(named(page, 'Undo')).toBeEnabled();
  await expect(named(page, 'Reset placement')).toBeVisible();
  await named(page, 'Choose destination').click();
  await expect(status(page)).toContainText('B · Point inside a grid slot.');
  await named(page, 'Cancel').click();

  // 4. Rejected popstate while Choose destination is focused restores DOM focus to Controls instead of BODY.
  const choose = named(page, 'Choose destination');
  await choose.focus();
  await expect(choose).toBeFocused();
  await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    const real = engine.setScene.bind(engine);
    engine.setScene = (...args: unknown[]) => {
      engine.setScene = real;
      const first = args[0];
      if (first && typeof first === 'object' && 'geometryRevision' in first) {
        args[0] = { ...(first as Record<string, unknown>), geometryRevision: -1 };
      }
      return Reflect.apply(real, engine, args) as null;
    };
    history.replaceState(
      history.state,
      '',
      location.pathname + '?scene=nested-graph&drawer=controls',
    );
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.getByRole('alert').first()).toContainText('Could not apply settings');
  expect(await page.evaluate(() => document.activeElement?.textContent?.trim() ?? null)).toBe(
    'Controls',
  );

  // 5. Synchronous OUT_OF_MEMORY during Reset placement returns focus to Controls instead of inert surface.
  const reset = named(page, 'Reset placement');
  await reset.focus();
  await expect(reset).toBeFocused();
  await page.evaluate(() => {
    const [gl] = window.appTrace.contexts;
    const realGetError = gl!.getError.bind(gl);
    let armed = true;
    Object.defineProperty(gl!, 'getError', {
      configurable: true,
      value() {
        if (armed) {
          armed = false;
          return gl!.OUT_OF_MEMORY;
        }
        return realGetError();
      },
    });
  });
  await reset.click();
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine!.getStats().state))
    .toBe('failed');
  expect(await page.evaluate(() => document.activeElement?.textContent?.trim() ?? null)).toBe(
    'Controls',
  );
  await page.evaluate(() => {
    const trace = window.appTrace;
    const [gl] = trace.contexts;
    trace.errors = trace.errors.filter((error) => error !== gl!.OUT_OF_MEMORY);
  });

  // 6. Delayed (queueMicrotask) foreign editable grid on placement-modes (including setScene(null) controller swap)
  //    is withdrawn and does not carry foreign IDs when switching to Docked.
  for (const clearFirst of [false, true]) {
    await openApp(page, plan + controls);
    await page.evaluate(
      ({ snapshot, clearFirst }) => {
        const engine = window.appTrace.engine!;
        const real = engine.setScene.bind(engine);
        let rev = -1;
        engine.setScene = (...args: unknown[]) => {
          const first = args[0] as {
            geometryRevision?: number;
            fragments?: readonly { logicalContainerId: string }[];
          } | null;
          if (
            first &&
            typeof first === 'object' &&
            typeof first.geometryRevision === 'number' &&
            first.fragments?.at(-1)?.logicalContainerId === 'wing'
          ) {
            rev = first.geometryRevision;
            engine.setScene = real;
          }
          return Reflect.apply(real, engine, args) as PlacementEditor | null;
        };
        const stop = engine.interaction.subscribe(() => {
          if (rev >= 0 && engine.interaction.getTarget('wing')) {
            stop();
            const matching = {
              ...snapshot,
              geometryRevision: rev,
              chunks: snapshot.chunks.map((chunk) => ({ ...chunk, geometryRevision: rev })),
            };
            queueMicrotask(() => {
              if (clearFirst) {
                real(null);
              }
              real(matching, {
                placement: { baseKey: 'delayed-foreign-modes', canMove: () => true },
              });
              engine.interaction.select('gate');
              engine.interaction.setFocus('gate');
            });
          }
        });
      },
      { snapshot: foreignModes, clearFirst },
    );
    await page.getByLabel('Scene preset').selectOption('placement-modes');
    await expect(page.getByRole('alert').first()).toContainText('Scene unavailable');
    await expect(named(page, 'Cross')).toHaveCount(0);
    expect(await page.evaluate(() => window.appTrace.engine!.placement)).toBeNull();
    // Switching to Docked mounts cleanly without carrying the foreign selection/focus.
    await page.getByRole('button', { name: 'Docked' }).click();
    await expect(named(page, 'Cross')).toBeVisible();
    expect(
      await page.evaluate(() => ({
        selection: window.appTrace.engine!.interaction.selection,
        focusedId: window.appTrace.engine!.interaction.focusedId,
        placementNull: window.appTrace.engine!.placement === null,
      })),
    ).toEqual({ selection: [], focusedId: null, placementNull: true });
  }

  // 7. Already-focused Assets card (Stage 6 targeting shared ID 'A') after setScene(null) + foreign editable grid
  //    does not call flyToEntity or mutate foreign focus, withdraws cards, and moves focus to Controls.
  await openApp(page, 'scene=placement&mode=plan&motion=reduce&drawer=assets');
  const stage6Card = page.getByRole('button', {
    name: 'Focus prism · node · Stage 6 · 1 × 1 in scene',
  });
  await stage6Card.focus();
  await expect(stage6Card).toBeFocused();
  const foreignAsset = await page.evaluate((snapshot) => {
    const engine = window.appTrace.engine!;
    const hadAOriginally = engine.interaction.getTarget('A') !== null;
    const focusedCard = document.activeElement as HTMLButtonElement;
    engine.setScene(null);
    engine.setScene(snapshot, {
      placement: { baseKey: 'foreign-assets-harbor', canMove: () => true },
    });
    const hasAInForeign = engine.interaction.getTarget('A') !== null;
    engine.interaction.setFocus('n1');
    let flyCalls = 0;
    let focusChangedBeforeWithdraw = false;
    const foreignController = engine.interaction;
    foreignController.subscribe(() => {
      if (engine.interaction === foreignController && foreignController.focusedId !== 'n1') {
        focusChangedBeforeWithdraw = true;
      }
    });
    const realFly = engine.flyToEntity.bind(engine);
    engine.flyToEntity = (...args) => {
      flyCalls++;
      return realFly(...args);
    };
    // Trigger the already-focused card synchronously before the next frame auto-withdraws it.
    focusedCard.click();
    return {
      hadAOriginally,
      hasAInForeign,
      flyCalls,
      focusChangedBeforeWithdraw,
      placementNull: engine.placement === null,
      activeText: document.activeElement?.textContent?.trim() ?? null,
    };
  }, foreignHarbor());
  await expect(
    page.getByText('Scene unavailable. Choose another preset in Controls.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: /Focus prism/ })).toHaveCount(0);
  expect(foreignAsset).toEqual({
    hadAOriginally: true,
    hasAInForeign: true,
    flyCalls: 0,
    focusChangedBeforeWithdraw: false,
    placementNull: true,
    activeText: 'Controls',
  });

  // 8. history.back() to edit=0 and popstate hitting OUT_OF_MEMORY both move lost placement focus to Controls.
  await openApp(page, 'scene=placement&mode=plan&motion=reduce&drawer=controls&edit=0');
  await page.evaluate(() => {
    history.pushState(history.state, '', location.pathname + location.search + '#step');
  });
  await page.getByLabel('Edit placement').check();
  await select(page, points(await frame(page)).roof(1, 1), 'A');
  const chooseBack = named(page, 'Choose destination');
  await chooseBack.focus();
  await expect(chooseBack).toBeFocused();
  await page.evaluate(() => {
    history.back();
  });
  await expect(named(page, 'Choose destination')).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement?.textContent?.trim() ?? null)).toBe(
    'Controls',
  );

  await page.getByLabel('Edit placement').check();
  await select(page, points(await frame(page)).roof(1, 1), 'A');
  const chooseOom = named(page, 'Choose destination');
  await chooseOom.focus();
  await expect(chooseOom).toBeFocused();
  await page.evaluate(() => {
    const [gl] = window.appTrace.contexts;
    const realGetError = gl!.getError.bind(gl);
    let armed = true;
    Object.defineProperty(gl!, 'getError', {
      configurable: true,
      value() {
        if (armed) {
          armed = false;
          return gl!.OUT_OF_MEMORY;
        }
        return realGetError();
      },
    });
    history.replaceState(
      history.state,
      '',
      location.pathname + '?scene=placement-modes&drawer=controls',
    );
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine!.getStats().state))
    .toBe('failed');
  expect(await page.evaluate(() => document.activeElement?.textContent?.trim() ?? null)).toBe(
    'Controls',
  );
  await page.evaluate(() => {
    const trace = window.appTrace;
    const [gl] = trace.contexts;
    trace.errors = trace.errors.filter((error) => error !== gl!.OUT_OF_MEMORY);
  });

  // 9. Foreign ownership symmetry: synchronous popstate edit=0 after setScene(null)+foreignHarbor, bare setScene(null)
  //    during WebGL context loss on placement-modes, reentrant popstate inside Assets flyToEntity() (preserving focus
  //    and recovering DOM focus to Controls), read-only foreignModes rollback, and setPreviews scroll after setScene(null).
  await openApp(page, 'scene=placement&mode=plan&motion=reduce&drawer=controls&edit=0');
  await page.getByLabel('Edit placement').check();
  const syncBackOutcome = await page.evaluate((snapshot) => {
    const engine = window.appTrace.engine!;
    engine.setScene(null);
    engine.setScene(snapshot, {
      placement: { baseKey: 'foreign-back-harbor', canMove: () => true },
    });
    history.replaceState(
      history.state,
      '',
      location.pathname + '?scene=placement&mode=plan&motion=reduce&drawer=controls&edit=0',
    );
    window.dispatchEvent(new PopStateEvent('popstate'));
    return { syncPlacementNull: engine.placement === null };
  }, foreignHarbor());
  expect(syncBackOutcome).toEqual({ syncPlacementNull: true });
  await expect(page.getByRole('alert').first()).toContainText('Scene unavailable');

  // Bare setScene(null) during WebGL context loss (no foreign frame on restore -> exercises onStateChange('ready')).
  await openApp(page, 'scene=placement-modes&mode=plan&motion=reduce&drawer=controls');
  await expect(named(page, 'Cross')).toBeVisible();
  const lostModesExt = await page.evaluateHandle(() => {
    const [gl] = window.appTrace.contexts;
    const ext = gl!.getExtension('WEBGL_lose_context')!;
    ext.loseContext();
    return ext;
  });
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine?.getStats().state))
    .toBe('lost');
  await page.evaluate(() => {
    window.appTrace.engine!.setScene(null);
  });
  await lostModesExt.evaluate((ext) => ext.restoreContext());
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine?.getStats().state))
    .toBe('ready');
  await page.evaluate(() => {
    const trace = window.appTrace;
    const [gl] = trace.contexts;
    trace.losses = 0;
    trace.errors = trace.errors.filter((error) => error !== gl!.CONTEXT_LOST_WEBGL);
  });
  await expect(page.getByRole('alert').first()).toContainText('Scene unavailable');
  await expect(named(page, 'Cross')).toHaveCount(0);

  await openApp(page, 'scene=placement&mode=plan&motion=reduce&drawer=assets');
  const stage6Nav = page.getByRole('button', {
    name: 'Focus prism · node · Stage 6 · 1 × 1 in scene',
  });
  await stage6Nav.focus();
  await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    const realFly = engine.flyToEntity.bind(engine);
    let navigated = false;
    engine.flyToEntity = (...args) => {
      if (!navigated) {
        navigated = true;
        engine.flyToEntity = realFly;
        const ok = realFly(...args);
        history.replaceState(
          history.state,
          '',
          location.pathname + '?scene=placement&mode=plan&lod=0&motion=reduce&drawer=controls',
        );
        window.dispatchEvent(new PopStateEvent('popstate'));
        window.appTrace.engine!.interaction.setFocus('B');
        return ok;
      }
      return realFly(...args);
    };
  });
  await stage6Nav.press('Enter');
  expect(
    await page.evaluate(() => ({
      focusedId: window.appTrace.engine!.interaction.focusedId,
      activeText: document.activeElement?.textContent?.trim() ?? null,
    })),
  ).toEqual({ focusedId: 'B', activeText: 'Controls' });

  await openApp(page, 'scene=placement-modes&mode=plan&motion=reduce&drawer=controls');
  await expect(named(page, 'Cross')).toBeVisible();
  await page.evaluate((snapshot) => {
    const engine = window.appTrace.engine!;
    const wing = engine.interaction.getTarget('wing');
    if (wing?.kind !== 'container' || wing.storage !== 'snapshot') {
      throw new Error('Expected snapshot wing container');
    }
    const rev = wing.geometryRevision;
    const readOnlyForeign = {
      ...snapshot,
      geometryRevision: rev,
      chunks: snapshot.chunks.map((chunk) => ({ ...chunk, geometryRevision: rev })),
    };
    let armed = true;
    const stop = engine.interaction.subscribe(() => {
      if (armed && engine.interaction.getTarget('Harbor')) {
        armed = false;
        stop();
        engine.setScene(readOnlyForeign, { routing: true });
        throw new Error('rollback foreign modes');
      }
    });
  }, foreignModes);
  await page.getByLabel('Scene preset').selectOption('placement');
  await expect(page.getByRole('alert').first()).toContainText('Scene unavailable');
  await expect(named(page, 'Cross')).toHaveCount(0);

  // Assets scroll / setPreviews after engine.setScene(null) withdraws cleanly without uncaught RangeError.
  await openApp(page, 'scene=placement&mode=plan&motion=reduce&drawer=assets');
  await expect(page.locator('.specimen-list')).toBeVisible();
  await page.evaluate(() => {
    window.appTrace.engine!.setScene(null);
    const list = document.querySelector<HTMLElement>('.specimen-list')!;
    list.scrollTop = 48;
    list.dispatchEvent(new Event('scroll'));
  });
  await expect(
    page.getByText('Scene unavailable. Choose another preset in Controls.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: /Focus prism/ })).toHaveCount(0);
});

test('refuses to delete a newer tab layout on Reset after an unreadable startup', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const real = window.localStorage;
    let denied = true;
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        if (denied) {
          throw new DOMException('Storage denied', 'SecurityError');
        }
        return real;
      },
    });
    (window as unknown as { __restoreStorage: () => void }).__restoreStorage = () => {
      denied = false;
    };
  });
  await openApp(page, plan + controls);
  const warning = actions(page).getByRole('alert');
  await expect(warning).toContainText('Cannot read saved placement.');
  await page.evaluate((name) => {
    (window as unknown as { __restoreStorage: () => void }).__restoreStorage();
    window.localStorage.setItem(name, '{"newer":true}');
  }, key);
  await named(page, 'Reset placement').click();
  await expect(warning).toContainText('Saved placement changed. Reload to use the latest layout.');
  expect(await raw(page)).toBe('{"newer":true}');
});

test('recovers DOM focus when edge actions, placement actions, or Assets controls disable or unmount', async ({
  page,
}) => {
  // 1. Focused Choose destination button recovers to map when selection clears, and to Controls on context loss.
  await openApp(page, plan + controls);
  await page.evaluate(() => window.appTrace.engine!.interaction.select('A'));
  const choose = named(page, 'Choose destination');
  await expect(choose).toBeEnabled();
  await choose.focus();
  await page.evaluate(() => window.appTrace.engine!.interaction.clearSelection());
  await expect(choose).toBeDisabled();
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('role') ?? null))
    .toBe('application');

  await page.evaluate(() => window.appTrace.engine!.interaction.select('A'));
  await expect(choose).toBeEnabled();
  await choose.focus();
  const ext = await page.evaluateHandle(() => {
    const [gl] = window.appTrace.contexts;
    const lost = gl!.getExtension('WEBGL_lose_context')!;
    lost.loseContext();
    return lost;
  });
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine?.getStats().state))
    .toBe('lost');
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.textContent?.trim() ?? null))
    .toBe('Controls');
  await ext.evaluate((lost) => lost.restoreContext());
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine?.getStats().state))
    .toBe('ready');
  await page.evaluate(() => {
    const trace = window.appTrace;
    const [gl] = trace.contexts;
    trace.losses = 0;
    trace.errors = trace.errors.filter((error) => error !== gl!.CONTEXT_LOST_WEBGL);
  });

  // 2. Focused .edge-actions button recovers to Controls on terminal WebGL failure (disabled, still mounted).
  const linkBtn = named(page, 'Link');
  await linkBtn.focus();
  await page.evaluate(() => {
    const [gl] = window.appTrace.contexts;
    Object.defineProperty(gl!, 'clear', {
      configurable: true,
      value() {
        throw new Error('edge fail gl clear');
      },
    });
    window.appTrace.engine!.setTheme('light');
  });
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine?.getStats().state))
    .toBe('failed');
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.textContent?.trim() ?? null))
    .toBe('Controls');

  // 3. Focused Assets <select> recovers to Controls on foreign scene withdrawal,
  //    and Reset placement encountering foreign replacement lands on Controls (not stripped surface).
  await openApp(page, 'scene=placement&mode=plan&motion=reduce&drawer=assets');
  const foreignReset = packScene(
    layoutGraph({
      containers: [{ id: 'other', parentId: null }],
      nodes: [{ id: 'x0', containerId: 'other' }],
      landmarks: [],
      edges: [],
    }),
  );
  const projSelect = page.getByLabel('Preview projection');
  await projSelect.focus();
  await page.evaluate((snapshot) => {
    window.appTrace.engine!.setScene(snapshot, {
      placement: { baseKey: 'foreign-assets', canMove: () => true },
    });
  }, foreignReset);
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.textContent?.trim() ?? null))
    .toBe('Controls');

  await openApp(page, plan + controls);
  await moveAcross(page);
  const foreignReset2 = packScene(
    layoutGraph({
      containers: [{ id: 'other', parentId: null }],
      nodes: [{ id: 'x0', containerId: 'other' }],
      landmarks: [],
      edges: [],
    }),
  );
  await page.evaluate((snapshot) => {
    const engine = window.appTrace.engine!;
    const real = engine.setScene.bind(engine);
    let armed = true;
    engine.setScene = ((...args: unknown[]) => {
      const result = real(...(args as Parameters<typeof real>));
      if (armed && args[0] !== null) {
        armed = false;
        engine.setScene = real;
        real(snapshot, { placement: { baseKey: 'foreign-reset', canMove: () => true } });
      }
      return result;
    }) as typeof engine.setScene;
  }, foreignReset2);
  const resetBtn = named(page, 'Reset placement');
  await resetBtn.focus();
  await page.keyboard.press('Enter');
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.textContent?.trim() ?? null))
    .toBe('Controls');

  // 4. Non-null onSource unmount of Assets on Mermaid sheet withdrawal recovers focus to Controls,
  //    and Escape does not cancel a foreign PlacementEditor not owned by Workbench.
  await openApp(page, 'scene=mermaid-flowchart&mode=plan&motion=reduce&drawer=assets');
  const foreignMermaid = packScene(
    layoutGraph({
      containers: [{ id: 'other', parentId: null }],
      nodes: [{ id: 'x0', containerId: 'other' }],
      landmarks: [],
      edges: [],
    }),
  );
  const mermaidSelect = page.getByLabel('Preview projection');
  await mermaidSelect.focus();
  await page.evaluate((snapshot) => window.appTrace.engine!.setScene(snapshot), foreignMermaid);
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.textContent?.trim() ?? null))
    .toBe('Controls');
  // Close the drawer while the session is already unavailable, then mount a foreign editable grid.
  await page.keyboard.press('Escape');
  const foreignEsc = packScene(
    layoutGraph({
      containers: [{ id: 'other', parentId: null }],
      nodes: [{ id: 'x0', containerId: 'other' }],
      landmarks: [],
      edges: [],
    }),
  );
  const beforeFrame = await page.evaluate((snapshot) => {
    const engine = window.appTrace.engine!;
    const prev = engine.getStats().frameId;
    const editor = engine.setScene(snapshot, {
      placement: { baseKey: 'foreign-esc', canMove: () => true },
    });
    return { installed: !!editor, prev };
  }, foreignEsc);
  expect(beforeFrame.installed).toBe(true);
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine!.getStats().frameId))
    .toBeGreaterThan(beforeFrame.prev);
  const escapeForeign = await page.evaluate(() => {
    const editor = window.appTrace.engine!.placement!;
    const began = editor.begin('x0');
    // Dispatch Escape on document.body so Workbench's window shortcut sees it without blurring surface.
    const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.body.dispatchEvent(ev);
    return { began, prevented: ev.defaultPrevented, stillActive: editor.cancel() };
  });
  expect(escapeForeign).toEqual({ began: { ok: true }, prevented: false, stillActive: true });
});

for (const [label, viewport, query, target] of [
  ['mobile 360x740 plan', { width: 360, height: 740 }, plan + controls, [5, 17]],
  [
    'compact 680x640 isometric',
    { width: 680, height: 640 },
    'scene=placement&mode=isometric&motion=reduce' + controls,
    [5, 17],
  ],
] as const) {
  test(`closes narrow Controls before starting Choose destination on ${label}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await openApp(page, query);
    // Select movable node A on the canvas, then reopen narrow Controls over the map.
    await named(page, 'Controls').click();
    await expect(named(page, 'Controls')).toHaveAttribute('aria-expanded', 'false');
    await select(page, points(await frame(page)).roof(1, 1));
    await named(page, 'Controls').click();
    await expect(named(page, 'Controls')).toHaveAttribute('aria-expanded', 'true');
    const choose = named(page, 'Choose destination');
    await expect(choose).toBeEnabled();
    await choose.click();
    await expect(named(page, 'Controls')).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('application')).toBeFocused();
    await expect(status(page)).toContainText('Point inside a grid slot.');
    const dest = points(await frame(page)).floor(target[0], target[1]);
    await page.mouse.click(dest.x, dest.y);
    await position(page, target[0], target[1], true);
  });
}

test('keeps narrow Controls open to show Scene unavailable if Choose destination runs after foreign replacement', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await openApp(page, plan + controls);
  await named(page, 'Controls').click();
  await expect(named(page, 'Controls')).toHaveAttribute('aria-expanded', 'false');
  await select(page, points(await frame(page)).roof(1, 1));
  await named(page, 'Controls').click();
  await expect(named(page, 'Controls')).toHaveAttribute('aria-expanded', 'true');
  const choose = named(page, 'Choose destination');
  await expect(choose).toBeEnabled();
  await page.evaluate(() => window.appTrace.engine!.setScene(null));
  await choose.click();
  await expect(named(page, 'Controls')).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('alert')).toContainText('Scene unavailable');
  await expect(page.getByRole('alert')).toBeVisible();
});
