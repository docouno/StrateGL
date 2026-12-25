import type { Page } from '@playwright/test';
import type { PyramidScene } from 'strategl';
import {
  applyMermaid,
  expect,
  frame,
  openApp,
  pixelDiff,
  projection,
  test,
  waitIdle,
  zoomTo,
} from './app-fixture.js';
import { down, expectTraces, type Segment } from './plan-traces.js';
import { delivery, limits } from './pyramid-fixture.js';
import { expectContextLoss } from './question-fixture.js';

const query = 'scene=mermaid-flowchart&drawer=controls';
const a = `flowchart TD
  A[Request refund] --> B{Expired?}
  B -->|No| C[Issue refund]
  B -->|Yes| D[Explain refusal]
  C --> E[Notify buyer]
  D --> E`;
const b = a.replace('C[Issue refund]', 'X[Check order]\n  X --> C[Issue refund]');
const crop = { x: 392, y: 100, width: 496, height: 520 };
const input = (page: Page) => page.getByRole('textbox', { name: 'Mermaid source' });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

async function trackEditor(page: Page) {
  const field = await input(page).evaluateHandle((node) => new WeakRef(node));
  return async () => {
    // React can finish cleaning up a removed field after the first collection.
    await expect
      .poll(async () => {
        await page.requestGC();
        return field.evaluate((ref) => ref.deref() === undefined);
      })
      .toBe(true);
  };
}

async function press(page: Page, name: string) {
  await button(page, name).press('Enter');
  await waitIdle(page);
}

async function apply(page: Page, text: string) {
  await input(page).fill(text);
  await press(page, 'Apply');
}

function expectedPath(x: number, edited: boolean): Segment[] {
  const end = edited ? 8.5 : 6.5;
  const port = Math.sign(x) * 0.5;
  const extra = edited && x < 0;
  return [
    ...down(0, 1, 2),
    [Math.sign(x) * 1.625, 2.75, x, 2.75],
    ...down(x, 2.75, 4.5),
    ...(extra ? down(x, 5.5, 6.5) : []),
    [x, extra ? 7.5 : 5.5, x, end - 0.5],
    [x, end - 0.5, port, end - 0.5],
    ...down(port, end - 0.5, end),
  ];
}

for (const dpr of [1, 2]) {
  test.describe('Mermaid at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    test('reads both complete revisions before tracing either path @snapshot', async ({ page }) => {
      const theme = dpr === 1 ? 'dark' : 'light';
      await openApp(page, query + '&labels=0&night=' + (dpr === 1 ? 1 : 0));
      await expect(input(page)).toHaveValue(a);
      for (const edited of [false, true]) {
        if (edited) {
          await apply(page, b);
        }
        const base = await frame(page);
        expect(projection(base).pitch).toBe(48);
        expect(base.stats).toMatchObject({
          viewMode: 'plan',
          visibleInstances: edited ? 6 : 5,
          edgeHighlight: null,
        });
        await expect(page).toHaveScreenshot(
          'mermaid-' + (edited ? 'b' : 'a') + '-' + theme + '.png',
          { clip: crop, scale: 'device' },
        );
      }
    });
    test('traces just the requested shafts and wings through the correct merge port', async ({
      page,
    }) => {
      await openApp(page, query + '&night=' + (dpr === 1 ? 1 : 0));
      const image = () => page.screenshot({ clip: crop });
      for (const edited of [false, true]) {
        if (edited) {
          await apply(page, b);
        }
        const base = await frame(page);
        const off = await image();
        const active: Buffer[] = [];
        for (const name of [edited ? 'No → X' : 'No → C', 'Yes → D']) {
          await press(page, name);
          await expect(button(page, name)).toHaveAttribute('aria-pressed', 'true');
          active.push(await image());
        }
        await press(page, 'Clear');
        expect(await pixelDiff(page, off, await image())).toBe(0);
        await expectTraces(page, base.origin, crop, off, active, [
          expectedPath(-3, edited),
          expectedPath(3, edited),
        ]);
      }
    });
  });
}

test('retains the moved step, updates its accessible name and drops a removed selection', async ({
  page,
}) => {
  await openApp(page, query + '&mode=isometric');
  expect(page.url()).toContain('scene=mermaid-flowchart&mode=plan');
  await expect(button(page, 'Isometric')).toBeDisabled();
  await expect(button(page, 'Apply')).toBeDisabled();
  const surface = page.getByRole('application');
  const item = page.getByRole('treeitem');
  const canvas = await page.locator('canvas').elementHandle();
  const initial = await frame(page);
  const c = projection(initial).project(-3, 5);
  await page.mouse.click(c.x, c.y);
  await expect.poll(async () => (await frame(page)).selection).toEqual(['C']);
  await page.mouse.move(20, 300);
  await press(page, 'Issue refund · C');
  await expect(item).toHaveAttribute('aria-label', 'Issue refund');
  await press(page, 'No → C');
  await press(page, 'Yes → D');
  expect((await frame(page)).origin).toEqual(initial.origin);
  await apply(page, b);
  await expect(button(page, 'Clear')).toHaveAttribute('aria-pressed', 'true');
  const revised = await frame(page);
  expect(revised).toMatchObject({ selection: ['C'], focusedId: 'C' });
  const view = projection(revised);
  expect(view.project(-3, 7).y).toBeGreaterThan(c.y);
  // Picking X first makes a stale hit on C from the previous revision fail.
  for (const [id, v] of [
    ['X', 5],
    ['C', 7],
  ] as const) {
    const point = view.project(-3, v);
    await page.mouse.click(point.x, point.y);
    await expect
      .poll(() => page.evaluate(() => window.appTrace.lastHit))
      .toMatchObject({
        source: 'pointer',
        id,
        containerId: 'mermaid:2',
      });
    await expect.poll(async () => (await frame(page)).selection).toEqual([id]);
  }
  await press(page, 'Issue refund · C');
  await apply(page, b.replace('Issue refund', 'Send refund'));
  await surface.focus();
  await expect(item).toHaveAttribute('aria-label', 'Send refund');
  await expect(item).toHaveAttribute('aria-selected', 'true');
  await press(page, 'Check order · X');
  await expect(item).toHaveAttribute('aria-label', 'Check order');
  await press(page, 'No → X');
  await apply(page, a);
  expect(await frame(page)).toMatchObject({ selection: [], focusedId: null });
  await expect(surface).not.toHaveAttribute('aria-activedescendant');
  await expect(button(page, 'Check order · X')).toHaveCount(0);
  await expect(button(page, 'Clear')).toHaveAttribute('aria-pressed', 'true');
  expect(await canvas.evaluate((el) => el === document.querySelector('canvas'))).toBe(true);
  expect(await page.evaluate(() => window.appTrace.contexts.size)).toBe(1);
});

test('follows new exit labels and destinations even when all step IDs survive', async ({
  page,
}) => {
  await openApp(page, query);
  await press(page, 'No → C');
  const swapped = a.replace('No|', 'Yes|').replace('Yes| D', 'No| D');
  for (const [text, name, target] of [
    [swapped, 'Yes → C', 'C'],
    [
      swapped
        .replace('C[Issue refund]', 'D[Explain refusal]')
        .replace('No| D[Explain refusal]', 'No| C[Issue refund]'),
      'Yes → D',
      'D',
    ],
  ] as const) {
    await apply(page, text);
    await expect(button(page, 'Clear')).toHaveAttribute('aria-pressed', 'true');
    const base = await frame(page);
    const off = await page.screenshot({ clip: crop });
    await press(page, name);
    await expectTraces(
      page,
      base.origin,
      crop,
      off,
      [await page.screenshot({ clip: crop })],
      [expectedPath(-3, false)],
    );
    const point = projection(base).project(-3, 5);
    await page.mouse.click(point.x, point.y);
    await expect.poll(async () => (await frame(page)).selection).toEqual([target]);
    await page.mouse.move(20, 300);
    await waitIdle(page);
  }
});

for (const [width, height] of [
  [320, 520],
  [568, 320],
] as const) {
  test(`returns keyboard focus to rejected text at ${width} × ${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openApp(page, query);
    const field = input(page);
    await field.press('Control+End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('BAD');
    await page.keyboard.press('Tab');
    await expect(button(page, 'Apply')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('alert')).toBeInViewport({ ratio: 1 });
    await expect(field).toBeFocused();
    await expect(field).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Shift+Home');
    await page.keyboard.type('E --> F[Finish]');
    await expect(field).toHaveValue(a + '\nE --> F[Finish]');
    await expect(page.getByRole('alert')).toHaveCount(0);
  });
}

test('marks rejected text across drawers and leaves the installed drawing and commands intact', async ({
  page,
}) => {
  await openApp(page, query);
  await apply(page, b);
  await press(page, 'Check order · X');
  await press(page, 'No → X');
  const before = await frame(page);
  const image = () => page.screenshot({ clip: crop });
  const off = await image();
  const counters = () =>
    page.evaluate(() => {
      const { requests, frames, writes, sceneChanges, scene } = window.appTrace;
      return { requests, frames: frames.length, writes, sceneChanges, scene };
    });
  const stable = await counters();
  expect(stable).toMatchObject({
    sceneChanges: 2,
    scene: { preset: 'mermaid-flowchart', revision: 2, nodes: 6, edges: 6 },
  });
  const bad = b + '\nE -.-> F[Invalid]';
  await input(page).fill(bad);
  await input(page).press('End');
  await input(page).press('d');
  await input(page).press('Backspace');
  await input(page).press('Escape');
  await expect(input(page)).toBeFocused();
  await expect(input(page)).toHaveValue(bad);
  const status = page.locator('.plan-notice');
  await expect(status).toHaveText('Unapplied draft. Showing revision 2.');
  await press(page, 'Apply');
  await expect(page.getByRole('alert')).toContainText('Line 8.');
  await expect(button(page, 'No → X')).toHaveAttribute('aria-pressed', 'true');
  await press(page, 'Close panel');
  await expect(status).toBeVisible();
  await expect(status).toHaveText('Draft rejected. Showing revision 2.');
  expect(await pixelDiff(page, off, await image())).toBe(0);
  expect(await frame(page)).toMatchObject({
    origin: before.origin,
    selection: ['X'],
    focusedId: 'X',
  });
  await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 220)));
  expect(await counters()).toEqual(stable);
  await press(page, 'Assets');
  await expect(status).toBeVisible();
  await expect(page.locator('.specimen-card').first()).toBeDisabled();
  await press(page, 'Controls');
  await press(page, 'Light');
  await expect(input(page)).toHaveValue(bad);
  expect(page.url()).not.toContain('Invalid');
  await press(page, 'Yes → D');
  await apply(page, a);
  await expect(status).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(button(page, 'No → C')).toBeEnabled();
  expect(await frame(page)).toMatchObject({ selection: [], focusedId: null });
});

test('releases the focused editor when history hides Controls but keeps the draft', async ({
  page,
}) => {
  await openApp(page, 'scene=mermaid-flowchart&drawer=closed');
  await page.evaluate(() => {
    history.pushState(null, '', '?scene=mermaid-flowchart&drawer=controls');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  const draft = a + '\nBAD';
  await apply(page, draft);
  await expect(input(page)).toBeFocused();
  const expectReleased = await trackEditor(page);
  await page.goBack();
  await expect(input(page)).toHaveCount(0);
  await expectReleased();
  await page.goForward();
  await expect(input(page)).toHaveValue(draft);
  await expect(page.getByRole('alert')).toContainText('Line 7.');
});

test('retains the map projection across both sheets and starts a fresh visit after history navigation', async ({
  page,
}) => {
  await openApp(page, 'scene=prisms-100&drawer=controls');
  const scene = page.getByLabel('Scene preset');
  await scene.selectOption('routed-plan');
  await waitIdle(page);
  await scene.selectOption('mermaid-flowchart');
  await waitIdle(page);
  await apply(page, b);
  const full = await frame(page);
  await press(page, 'Request refund · A');
  expect((await frame(page)).origin).toEqual(full.origin);
  await scene.selectOption('spatial-summaries');
  await waitIdle(page);
  expect(await frame(page)).toMatchObject({
    stats: { viewMode: 'isometric' },
    selection: [],
    focusedId: null,
  });
  const map = page.url();
  await page.evaluate(() => {
    history.pushState(null, '', '?scene=mermaid-flowchart&mode=isometric&drawer=controls');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(input(page)).toHaveValue(a);
  expect(page.url()).toContain('mode=plan');
  await apply(page, b);
  await input(page).fill('draft');
  const expectReleased = await trackEditor(page);
  await page.goBack();
  await waitIdle(page);
  expect(page.url()).toBe(map);
  await expectReleased();
  await page.goForward();
  await waitIdle(page);
  await expect(input(page)).toHaveValue(a);
  await apply(page, b);
  await page.reload();
  await waitIdle(page);
  await expect(input(page)).toHaveValue(a);
  await scene.selectOption('routed-plan');
  await waitIdle(page);
  await expect(button(page, 'Switch to B')).toBeEnabled();
  await expect(input(page)).toHaveCount(0);
});

test('finishes the step and leaves the document after a selection notification throws', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 520 });
  await openApp(page, query);
  await page.evaluate(() => {
    const { interaction } = window.appTrace.engine!;
    const stop = interaction.subscribe(() => {
      if (interaction.selection.includes('D')) {
        stop();
        throw new Error('test selection notification');
      }
    });
  });
  await press(page, 'Explain refusal · D');
  const current = await frame(page);
  expect(current).toMatchObject({ selection: ['D'], focusedId: 'D' });
  expect(projection(current).project(3, 5)).toEqual({ x: 180, y: 260 });
  await expect(page.locator('.plan-notice')).toHaveText('Notification failed. Showing revision 1.');
  await press(page, 'Controls');
  await expect(page.getByRole('alert')).toContainText('test selection notification');
  const preset = page.getByLabel('Scene preset');
  await preset.selectOption('spatial-summaries');
  await waitIdle(page);
  expect(await frame(page)).toMatchObject({ selection: [], focusedId: null });
  await preset.selectOption('mermaid-flowchart');
  await expect(input(page)).toHaveValue(a);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

async function revokeOnD(page: Page) {
  await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    const { interaction } = engine;
    const stop = interaction.subscribe(() => {
      if (interaction.selection.includes('D')) {
        stop();
        engine.setScene(null);
      }
    });
  });
}

async function installB(page: Page) {
  const sheet = await applyMermaid(page, b);
  return sheet.evaluate((ref) => ref.deref()!);
}

for (const reset of [false, true]) {
  test(`waits for the reinstalled sheet and watches its controller (reset = ${reset})`, async ({
    page,
  }) => {
    await openApp(page, query);
    const previous = await installB(page);
    await page.evaluate(
      ({ previous, reset }) => {
        const engine = window.appTrace.engine!;
        const { interaction } = engine;
        const stop = interaction.subscribe(() => {
          if (interaction.getTarget('mermaid:3')) {
            stop();
            if (reset) {
              engine.setScene(null);
            }
            engine.setScene(previous);
            if (reset) {
              // This listener runs first if the app adopts the subscriber's controller.
              const early = engine.interaction;
              early.subscribe(() => {
                if (early.selection.includes('D')) {
                  engine.setScene(null);
                }
              });
            }
            throw new Error('Reverted by a subscriber');
          }
        });
      },
      { previous, reset },
    );
    await press(page, 'No → X');
    await input(page).fill(a);
    const status = await button(page, 'Apply').evaluate(async (apply: HTMLButtonElement) => {
      apply.click();
      // Flush the discrete React update before the next animation frame.
      await Promise.resolve();
      return document.querySelector('.plan-notice')?.textContent;
    });
    expect(status).toBe('Draft rejected. Installed revision 2. Waiting for a frame.');
    await waitIdle(page);
    await expect(page.locator('.plan-notice')).toHaveText('Draft rejected. Showing revision 2.');
    await expect(button(page, 'Clear')).toHaveAttribute('aria-pressed', 'true');
    await expect(input(page)).toHaveValue(a);
    const view = projection(await frame(page));
    expect.soft(view.pitch).toBe(48);
    await revokeOnD(page);
    const point = view.project(3, 5);
    await page.mouse.click(point.x, point.y);
    await expect(page.locator('.plan-notice')).toHaveText('Diagram unavailable.');
    await expect(input(page)).toHaveJSProperty('readOnly', true);
    await expect(button(page, 'Run benchmark')).toBeDisabled();
  });
}

test('keeps the active path when a step listener reloads the same document', async ({ page }) => {
  await openApp(page, query);
  const previous = await installB(page);
  await press(page, 'No → X');
  const reloaded = await button(page, 'Issue refund · C').evaluate(
    (step: HTMLButtonElement, sheet) => {
      const engine = window.appTrace.engine!;
      const { interaction } = engine;
      let done = false;
      const stop = interaction.subscribe(() => {
        if (interaction.selection.includes('C')) {
          stop();
          engine.setScene(sheet);
          done = true;
        }
      });
      step.click();
      return done;
    },
    previous,
  );
  expect(reloaded).toBe(true);
  await waitIdle(page);
  await expect(button(page, 'No → X')).toHaveAttribute('aria-pressed', 'true');
  const on = await page.screenshot({ clip: crop });
  await press(page, 'Clear');
  expect(await pixelDiff(page, on, await page.screenshot({ clip: crop }))).toBeGreaterThan(0);
  await press(page, 'No → X');
  expect(await pixelDiff(page, on, await page.screenshot({ clip: crop }))).toBe(0);
});

test('keeps the draft if a canvas selection revokes the sheet with Assets open', async ({
  page,
}) => {
  await openApp(page, query);
  // Subscribe before the edit so that replacing the watch on every Apply
  // would let this listener remove it before it can observe the click.
  await revokeOnD(page);
  await apply(page, b);
  const draft = b + '\nBAD';
  await apply(page, draft);
  await press(page, 'Assets');
  const point = projection(await frame(page)).project(3, 5);
  await page.mouse.click(point.x, point.y);
  await expect(page.locator('.plan-notice')).toHaveText('Diagram unavailable.');
  await expect(page.getByRole('region', { name: 'Specimen catalog' })).toHaveCount(0);
  await button(page, 'Controls').click();
  await expect(input(page)).toHaveValue(draft);
  await expect(input(page)).toHaveJSProperty('readOnly', true);
  await expect(button(page, 'Run benchmark')).toBeDisabled();
  await expect(button(page, 'No → C')).toHaveCount(0);
  await page.getByLabel('Scene preset').selectOption('spatial-summaries');
  await waitIdle(page);
  expect(await page.evaluate(() => !!window.appTrace.readTarget!('A'))).toBe(true);
});

const otherGraph = {
  input: {
    containers: [{ id: 'foreign', parentId: null }],
    nodes: [{ id: 'Z', containerId: 'foreign' }],
    landmarks: [],
    edges: [],
  },
  version: { source: 'foreign', view: 'flat', data: '1', access: '1', layout: 'test' },
};

for (const action of ['Apply', 'click with Assets open']) {
  test(`keeps the draft if a graph replaces the diagram during ${action}`, async ({ page }) => {
    await openApp(page, query);
    await press(page, 'Issue refund · C');
    await input(page).fill(b);
    await page.evaluate(
      ({ apply, graph }) => {
        const engine = window.appTrace.engine!;
        const { interaction } = engine;
        const stop = interaction.subscribe(() => {
          if (apply ? interaction.getTarget('mermaid:2') : interaction.selection.includes('D')) {
            stop();
            engine.setGraph(graph, { lod: { maxInstances: 48000 } });
            if (!apply) {
              engine.revokeGraph();
            }
          }
        });
      },
      { apply: action === 'Apply', graph: otherGraph },
    );
    if (action === 'Apply') {
      const expectReleased = await trackEditor(page);
      await press(page, 'Apply');
      await page.waitForFunction(() => !!window.appTrace.readTarget?.('Z'));
      await waitIdle(page);
      await expectReleased();
    } else {
      await press(page, 'Assets');
      expect(await page.evaluate(() => window.appTrace.previews.length)).toBeGreaterThan(0);
      const point = projection(await frame(page)).project(3, 5);
      await page.mouse.click(point.x, point.y);
      await expect(page.locator('.plan-notice')).toHaveText('Diagram unavailable.');
      await expect(page.getByRole('region', { name: 'Specimen catalog' })).toHaveCount(0);
      await button(page, 'Controls').click();
      expect(await page.evaluate(() => window.appTrace.previews.length)).toBe(0);
    }
    await expect(input(page)).toHaveValue(b);
    await expect(input(page)).toHaveJSProperty('readOnly', true);
    await expect(page.locator('.plan-notice')).toHaveText('Diagram unavailable.');
    await expect(button(page, 'Run benchmark')).toBeDisabled();
    await page.getByLabel('Scene preset').selectOption('spatial-summaries');
    await waitIdle(page);
    expect(await page.evaluate(() => !!window.appTrace.readTarget!('A'))).toBe(true);
  });
}

test('clears the specimen windows if another sheet replaces the diagram', async ({ page }) => {
  await openApp(page, query);
  const sheet = await installB(page);
  await press(page, 'Assets');
  const clip = await page.evaluate((sheet) => {
    const { engine, previews } = window.appTrace;
    const { interaction } = engine!;
    const stop = interaction.subscribe(() => {
      if (interaction.selection.includes('D')) {
        stop();
        engine!.setScene({ ...sheet, containerId: 'other' });
      }
    });
    return previews[0]!.clipCss!;
  }, sheet);
  const point = projection(await frame(page)).project(3, 5);
  await page.mouse.click(point.x, point.y);
  await expect(page.locator('.plan-notice')).toHaveText('Diagram unavailable.');
  await press(page, 'Close panel');
  const hit = await page.evaluate(({ x, y, width, height }) => {
    const engine = window.appTrace.engine!;
    const { frameId } = engine.getPresentedCamera()!;
    return engine.pickPresented(frameId, x + width / 2, y + height / 2);
  }, clip);
  expect(hit?.kind).toBe('background');
  const closed = await page.screenshot({ clip });
  await page.evaluate(() => window.appTrace.engine!.setPreviews([]));
  await waitIdle(page);
  expect(await pixelDiff(page, closed, await page.screenshot({ clip }))).toBe(0);
  expect(await page.evaluate(() => window.appTrace.previews.length)).toBe(0);
});

test('starts a new visit even if the outgoing map installs another sheet on abort', async ({
  page,
}) => {
  await openApp(page, query);
  const sheet = await installB(page);
  const cancelled = await page.evaluateHandle((sheet) => {
    const engine = window.appTrace.engine!;
    const observe = window.__observeWorkbench!;
    const state = { aborted: false, notifications: 0 };
    window.__observeWorkbench = (event) => {
      observe(event);
      if (event.type === 'part') {
        window.__observeWorkbench = observe;
        event.signal.addEventListener('abort', () => {
          state.aborted = true;
          engine.setScene({ ...sheet, containerId: 'other' });
          const early = engine.interaction;
          early.select('A');
          early.setFocus('A');
          early.setHover('A');
          early.subscribe(() => {
            state.notifications++;
            if (early.selection.includes('D')) {
              engine.setScene(null);
            }
          });
        });
      }
    };
    return state;
  }, sheet);
  const preset = page.getByLabel('Scene preset');
  await preset.selectOption('precomputed');
  await page.waitForFunction(() => !!window.appTrace.engine?.pyramid);
  await waitIdle(page);
  await preset.selectOption('mermaid-flowchart');
  await waitIdle(page);
  expect(await cancelled.jsonValue()).toEqual({ aborted: true, notifications: 0 });
  const current = await frame(page);
  expect.soft(current).toMatchObject({ selection: [], focusedId: null, hoveredId: null });
  const point = projection(current).project(3, 5);
  await page.mouse.click(point.x, point.y);
  await waitIdle(page);
  expect(await frame(page)).toMatchObject({ selection: ['D'], stats: { visibleInstances: 5 } });
  await expect(input(page)).toHaveValue(a);
});

for (const [preset, target, phase] of [
  ['spatial-summaries', 'n2', 'loading'],
  ['progressive-mixed', 'tower', 'ready'],
] as const) {
  test(`can leave a cancelled map for ${preset} without inheriting its listeners`, async ({
    page,
  }) => {
    await openApp(page, query);
    const sheet = await installB(page);
    const { root, bytes, cache } = delivery();
    const result = await page.evaluateHandle(
      ({ sheet, root, bytes, cache, limits, phase }) => {
        const engine = window.appTrace.engine!;
        const state = { reads: 0, cancellations: 0, notifications: 0 };
        const options = { lod: { maxInstances: 48000 } };
        function cancel() {
          state.cancellations++;
          if (state.cancellations > 1) {
            return;
          }
          // Try to reopen the map, then publish a sheet with shared IDs.
          engine.setScene(scene, options);
          engine.setScene({ ...sheet, containerId: 'other' });
          const early = engine.interaction;
          early.select('A');
          early.setFocus('A');
          early.setHover('A');
          early.subscribe(() => {
            state.notifications++;
          });
        }
        const scene: PyramidScene = {
          limits,
          cache,
          source: {
            root,
            locate: () => Promise.resolve(null),
            loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
            loadPart(_, signal) {
              state.reads++;
              signal.addEventListener('abort', cancel, { once: true });
              if (phase === 'ready') {
                return Promise.resolve(Uint8Array.from(bytes).buffer);
              }
              return new Promise<ArrayBuffer>((_, reject) => {
                signal.addEventListener('abort', () => reject(new Error('Cancelled')), {
                  once: true,
                });
              });
            },
          },
        };
        engine.setScene(scene, options);
        return state;
      },
      { sheet, root, bytes, cache, limits, phase },
    );
    await expect(input(page)).toHaveJSProperty('readOnly', true);
    await page.waitForFunction(
      (phase) => window.appTrace.engine!.getStats().pyramid?.state === phase,
      phase,
    );
    await page.getByLabel('Scene preset').selectOption(preset);
    await page.waitForFunction((id) => !!window.appTrace.readTarget?.(id), target);
    await waitIdle(page);
    expect
      .soft(await frame(page))
      .toMatchObject({ selection: [], focusedId: null, hoveredId: null });
    await page.evaluate((id) => window.appTrace.engine!.interaction.select(id), target);
    await waitIdle(page);
    expect(await frame(page)).toMatchObject({ selection: [target] });
    expect(await result.jsonValue()).toEqual({ reads: 1, cancellations: 1, notifications: 0 });
  });
}

test('retires graph listeners before opening a diagram', async ({ page }) => {
  await openApp(page, 'scene=progressive-mixed&drawer=controls');
  await page.waitForFunction(() => window.appTrace.readTarget?.('tower'));
  const graph = await page.evaluateHandle((other) => {
    const engine = window.appTrace.engine!;
    const { interaction } = engine;
    function oldListener() {
      throw new Error('Old graph listener');
    }
    interaction.select('tower');
    interaction.subscribe(oldListener);
    const observe = window.__observeWorkbench!;
    window.__observeWorkbench = (event) => {
      observe(event);
      if (event.type === 'graph' && event.stage === 'revoked') {
        window.__observeWorkbench = observe;
        engine.setGraph(other, { lod: { maxInstances: 48000 } });
        engine.interaction.subscribe(oldListener);
      }
    };
    return interaction;
  }, otherGraph);
  await page.getByLabel('Scene preset').selectOption('mermaid-flowchart');
  await press(page, 'Issue refund · C');
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(await graph.evaluate((old) => old.getTarget('C'))).toBeNull();
  // Only the original graph belonged to the Workbench preset.
  expect(
    await page.evaluate(() => window.appTrace.graph.filter((e) => e.stage === 'revoked')),
  ).toHaveLength(1);
  expect(await frame(page)).toMatchObject({ selection: ['C'], focusedId: 'C' });
});

test('keeps the rejected source available after rendering fails until the visit ends', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 520 });
  await openApp(page, 'scene=routed-plan&drawer=controls');
  // The preset selector replaces the current entry. Keep one to go back to.
  await page.goto(page.url() + '#edit');
  const preset = page.getByLabel('Scene preset');
  await preset.selectOption('mermaid-flowchart');
  await waitIdle(page);
  const draft = a + '\nBAD';
  await apply(page, draft);
  const metrics = button(page, 'Performance and state');
  await metrics.click();
  await expect(button(page, 'Controls')).toHaveAttribute('aria-expanded', 'false');
  await page.getByText('Submitted instances', { exact: true }).click({ trial: true });
  await button(page, 'Controls').click();
  await expect(metrics).toHaveAttribute('aria-expanded', 'false');
  await page.evaluate(() => {
    const [gl] = window.appTrace.contexts;
    Object.defineProperty(gl!, 'clear', {
      value() {
        throw new Error('Draw failed');
      },
    });
  });
  await button(page, 'No → C').press('Enter');
  const field = input(page);
  await expect(field).toHaveJSProperty('readOnly', true);
  await button(page, 'Close panel').click();
  await metrics.click();
  await expect(page.getByRole('alert')).toContainText('Rendering failed. Open Controls');
  await page.getByText('Backend', { exact: true }).click({ trial: true });
  await button(page, 'Controls').click();
  await expect(metrics).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('alert')).toContainText('Rendering failed');
  await expect(field).toHaveValue(draft);
  await field.click();
  await field.press('Control+a');
  expect(
    await field.evaluate((el: HTMLTextAreaElement) => el.selectionEnd - el.selectionStart),
  ).toBe(draft.length);

  await page.goBack();
  await expect(preset).toHaveValue('routed-plan');
  await expect(field).toHaveCount(0);
  await expect(page.getByRole('alert')).toContainText('Reload');
  await page.goForward();
  await expect(preset).toHaveValue('mermaid-flowchart');
  await expect(field).toHaveCount(0);
  await expect(preset).toBeDisabled();
  await page.reload();
  await expect(field).toHaveValue(a);
});

test('keeps the rejected draft notice clear of the drawing when reading a branch', async ({
  page,
}) => {
  await page.setViewportSize({ width: 599, height: 500 });
  await openApp(page, query);
  await apply(page, b);
  await press(page, 'Controls');
  await press(page, 'Explain refusal · D');
  const view = projection(await frame(page));
  const title = view.project(0, 0.5);
  const clip = { x: Math.round(title.x) - 70, y: Math.round(title.y) - 20, width: 140, height: 40 };
  expect(clip.y).toBeGreaterThan(0);
  const before = await page.screenshot({ clip });
  await press(page, 'Controls');
  await apply(page, b + '\nBAD');
  await press(page, 'Read plan');
  const status = page.locator('.plan-notice');
  await expect(status).toHaveText('Draft rejected. Showing revision 2.');
  expect((await status.boundingBox())!.y).toBeGreaterThan(clip.y + clip.height);
  expect(await pixelDiff(page, before, await page.screenshot({ clip }))).toBe(0);
});

test('keeps both exits visible at the exact reading height', async ({ page }) => {
  await page.setViewportSize({ width: 384, height: 344 });
  await openApp(page, query);
  // The accent on Ё extends the sheet to 232 CSS px including its margins.
  await apply(page, 'flowchart TD\nX{i} -->|i| Y[i]\nX -->|Ё| Z[i]');
  await press(page, 'Controls');
  await press(page, 'i · Z');
  const view = projection(await frame(page));
  expect(view.pitch).toBe(48);
  expect(view.project(-2, 3).x).toBe(96);
  expect(view.project(2, 3).x).toBe(288);

  await page.setViewportSize({ width: 384, height: 343 });
  await press(page, 'Controls');
  await press(page, 'i · Z');
  expect(projection(await frame(page)).project(2, 3).x).toBe(192);
});

test('keeps keyboard commands in view beside a long branch ID', async ({ page }) => {
  await page.setViewportSize({ width: 568, height: 320 });
  await openApp(page, query);
  const target = 'W'.repeat(1000);
  await apply(page, 'flowchart TD\nA{X} -->|L| B[Y]\nA -->|R| ' + target + '[Y]');
  await press(page, 'Controls');
  await input(page).focus();
  for (const name of [
    'Read plan',
    'L → B',
    'R → ' + target,
    'Clear',
    'X · A',
    'Y · B',
    'Y · ' + target,
  ]) {
    await page.keyboard.press('Tab');
    await expect(button(page, name)).toBeFocused();
    await expect(button(page, name)).toBeInViewport({ ratio: 1 });
  }
  const step = button(page, 'Y · ' + target);
  const end = await step.evaluate((el) => el.scrollHeight - el.clientHeight);
  expect(end).toBeGreaterThan(0);
  await page.keyboard.press('End');
  await expect(step).toHaveJSProperty('scrollTop', end);
  await page.keyboard.press('Enter');
  await waitIdle(page);
  expect((await frame(page)).focusedId).toBe(target);
});

test('wraps long commands and returns from overview to a focused step on a small screen', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 520 });
  await openApp(page, query);
  const title = 'W'.repeat(32);
  const target = 'Z'.repeat(48);
  const long = a
    .replace('D[Explain refusal]', target + '[' + title + ']')
    .replace('D --> E', target + ' --> E')
    .replace('Yes', title);
  await apply(page, long);
  await expect(button(page, 'Controls')).toHaveAttribute('aria-expanded', 'false');
  await press(page, 'Controls');
  expect(
    await page.locator('.controls-scroll').evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBe(true);
  await press(page, title + ' → ' + target);
  await press(page, title + ' · ' + target);
  await expect(page.getByRole('treeitem')).toHaveAttribute('aria-label', title);
  const focused = await frame(page);
  expect(focused).toMatchObject({ selection: [target], focusedId: target });
  await press(page, 'Controls');
  await input(page).fill(long + '\n');
  await press(page, 'Close panel');
  await zoomTo(page, 10);
  const overview = button(page, 'Overview · Zoom in to read');
  await expect(overview).toBeVisible();
  const status = page.locator('.plan-notice');
  await expect(status).toBeVisible();
  const box = (await overview.boundingBox())!;
  const tools = (await page.getByRole('navigation', { name: 'Workbench tools' }).boundingBox())!;
  expect(box.y).toBeGreaterThan(tools.y + tools.height);
  expect(box.y + box.height).toBeLessThan((await status.boundingBox())!.y);
  await overview.click();
  await waitIdle(page);
  expect(projection(await frame(page)).pitch).toBe(48);
  expect((await frame(page)).origin).toEqual(focused.origin);
  await press(page, 'Controls');
  await expect(input(page)).toHaveValue(long + '\n');
});

test('keeps the unsaved Mermaid draft read-only after external engine disposal', async ({
  page,
}) => {
  await openApp(page, query);
  const draft = a + '\n  E --> F[Recovered]';
  await input(page).fill(draft);
  await page.evaluate(() => window.appTrace.engine!.dispose());
  await expectContextLoss(page);
  const field = input(page);
  await expect(field).toHaveValue(draft);
  await expect(field).toHaveJSProperty('readOnly', true);
  await expect(page.locator('.plan-notice')).toHaveText('Diagram unavailable.');
  await expect(button(page, 'Apply')).toHaveCount(0);
});
