import type { Page } from '@playwright/test';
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

function button(page: Page, name: string) {
  return page.getByRole('button', { name, exact: true });
}

async function press(page: Page, name: string) {
  await button(page, name).press('Enter');
  await waitIdle(page);
}

const crop = { x: 400, y: 96, width: 480, height: 528 };

for (const dpr of [1, 2]) {
  test.describe('sheet at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    test('reads every label and direction before tracing @snapshot', async ({ page }) => {
      const theme = dpr === 1 ? 'dark' : 'light';
      await openApp(
        page,
        'scene=routed-plan&drawer=controls&labels=0&night=' + (theme === 'dark' ? 1 : 0),
      );
      for (const revision of ['a', 'b']) {
        if (revision === 'b') {
          await press(page, 'Switch to B');
        }
        const sample = await frame(page);
        expect(sample.stats).toMatchObject({
          viewMode: 'plan',
          visibleInstances: 5,
          edgeHighlight: null,
        });
        expect(projection(sample).pitch).toBe(48);
        await expect(page).toHaveScreenshot('routed-plan-' + revision + '-' + theme + '.png', {
          clip: crop,
          scale: 'device',
        });
      }
    });
    test('lights exactly the chosen strokes and the merged tail on each revision', async ({
      page,
    }) => {
      await openApp(page, 'scene=routed-plan&drawer=controls&night=' + (dpr === 1 ? 1 : 0));
      for (const revision of ['a', 'b']) {
        if (revision === 'b') {
          await press(page, 'Switch to B');
        }
        const base = await frame(page);
        const image = () => page.screenshot({ clip: crop });
        const off = await image();
        const active: Buffer[] = [];
        for (const [name, extra] of [
          ['Yes', 10],
          ['No', 12],
        ] as const) {
          await press(page, name);
          await expect(button(page, name)).toHaveAttribute('aria-pressed', 'true');
          const current = await frame(page);
          expect(current.stats.submittedInstances).toBe(base.stats.submittedInstances + extra);
          expect(current.stats.edgeHighlight).toBeNull();
          active.push(await image());
        }
        await press(page, 'Clear');
        expect(await pixelDiff(page, off, await image())).toBe(0);
        const issues = await page.evaluate(
          async ({ images, x, y, right }) => {
            const decoded = await Promise.all(
              images.map(async (image) => {
                const bytes = Uint8Array.from(atob(image), (c) => c.charCodeAt(0));
                const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
                const { width, height } = bitmap;
                const ctx = new OffscreenCanvas(width, height).getContext('2d')!;
                ctx.drawImage(bitmap, 0, 0);
                bitmap.close();
                return ctx.getImageData(0, 0, width, height);
              }),
            );
            const failures: string[] = [];
            // Compare the entire crop, including labels, unused branches and
            // blank shortcuts. Only a selected shaft or wing may change.
            type Segment = [number, number, number, number];
            function down(u: number, from: number, to: number): Segment[] {
              return [
                [u, from, u, to],
                [u, to, u - 4 / 48, to - 8 / 48],
                [u, to, u + 4 / 48, to - 8 / 48],
              ];
            }
            const left: Segment[] = [...down(0, 1.5, 3.5), [0, 4.5, 0, 5.5]];
            const side: Segment[] = [
              [1.5, 0.75, right, 0.75],
              ...down(right, 0.75, 3.5),
              [right, 4.5, right, 5.5],
              [right, 5.5, 0, 5.5],
            ];
            const shared = [...down(0, 5.5, 6.5), ...down(0, 7.5, 8.5)];
            const dpr = devicePixelRatio;
            const original = decoded[0]!;
            for (const [i, branch] of [left, side].entries()) {
              const current = decoded[i + 1]!;
              const { width, height } = original;
              const allowed = new Uint8Array(width * height);
              const changed = (p: number) =>
                [0, 1, 2].some((c) => current.data[4 * p + c] !== original.data[4 * p + c]);
              for (const [a, b, c, d] of [...branch, ...shared]) {
                const length = Math.hypot(c - a, d - b) * 48 * dpr;
                for (let j = 0; j <= length; j++) {
                  const px = Math.floor((x + 48 * (a + ((c - a) * j) / length)) * dpr);
                  const py = Math.floor((y + 48 * (b + ((d - b) * j) / length)) * dpr);
                  if (
                    j >= 2 * dpr &&
                    j <= length - 2 * dpr &&
                    !changed(px + width * py) &&
                    failures.length < 5
                  ) {
                    failures.push('Missing accent at ' + px + ',' + py);
                  }
                  const r = 3 * dpr;
                  for (let row = py - r; row <= py + r; row++) {
                    allowed.fill(1, row * width + px - r, row * width + px + r + 1);
                  }
                }
              }
              for (let p = 0; p < allowed.length; p++) {
                if (!allowed[p] && changed(p)) {
                  failures.push(
                    'Unexpected change at ' + (p % width) + ',' + Math.floor(p / width),
                  );
                  break;
                }
              }
            }
            return failures;
          },
          {
            images: [off, ...active].map((buffer) => buffer.toString('base64')),
            x: base.origin.x - crop.x,
            y: base.origin.y - crop.y,
            right: revision === 'a' ? 4 : 4.875,
          },
        );
        expect(issues).toEqual([]);
      }
    });
  });
}

test('reads the new title on the same surface and drops references to a removed step', async ({
  page,
}) => {
  await openApp(page, 'scene=routed-plan&mode=isometric&drawer=controls');
  expect(page.url()).toContain('scene=routed-plan&mode=plan');
  await expect(button(page, 'Isometric')).toBeDisabled();
  await expect(button(page, 'Plan')).toBeDisabled();
  await expect(page.getByRole('checkbox', { name: 'Labels' })).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Highlight edge' })).toHaveCount(0);
  const surface = page.getByRole('application');
  const item = page.getByRole('treeitem');
  const canvas = await page.locator('canvas').elementHandle();
  await press(page, 'Apply');
  await expect(item).toHaveAttribute('aria-label', 'Apply');
  await expect(item).toHaveAttribute('aria-selected', 'true');
  await press(page, 'Yes');
  await press(page, 'Switch to B');
  await expect(button(page, 'Clear')).toHaveAttribute('aria-pressed', 'true');
  expect(await frame(page)).toMatchObject({
    selection: ['apply'],
    focusedId: 'apply',
    stats: { viewMode: 'plan' },
  });
  await surface.focus();
  await expect(item).toHaveAttribute('aria-label', 'Apply the reviewed changes');
  await expect(item).toHaveAttribute('aria-selected', 'true');
  await press(page, 'No');
  await press(page, 'Switch to A');
  await surface.focus();
  await expect(item).toHaveAttribute('aria-label', 'Apply');
  await expect(button(page, 'Clear')).toHaveAttribute('aria-pressed', 'true');
  await press(page, 'Skip');
  await expect(item).toHaveAttribute('aria-label', 'Skip');
  await press(page, 'No');
  await press(page, 'Switch to B');
  expect(await frame(page)).toMatchObject({ selection: [], focusedId: null });
  await expect(surface).not.toHaveAttribute('aria-activedescendant');
  await expect(button(page, 'Clear')).toHaveAttribute('aria-pressed', 'true');
  await expect(button(page, 'Skip')).toHaveCount(0);
  await expect(button(page, 'Hold for review')).toBeEnabled();
  await press(page, 'No');
  await press(page, 'Switch to A');
  expect(await frame(page)).toMatchObject({ selection: [], focusedId: null });
  await expect(button(page, 'Clear')).toHaveAttribute('aria-pressed', 'true');
  expect(await canvas.evaluate((el) => el === document.querySelector('canvas'))).toBe(true);
  expect(await page.evaluate(() => window.appTrace.contexts.size)).toBe(1);
});

test('enters through a map, returns to reading and restores map settings on exit', async ({
  page,
}) => {
  await openApp(page, 'scene=shared-corridors&drawer=controls&labels=0');
  await press(page, 'A');
  const chooser = page.getByLabel('Scene preset');
  await chooser.selectOption('routed-plan');
  await waitIdle(page);
  expect((await frame(page)).stats).toMatchObject({ viewMode: 'plan', edgeHighlight: null });
  await press(page, 'Switch to B');
  await press(page, 'Yes');
  await zoomTo(page, 3);
  const overview = button(page, 'Overview · Zoom in to read');
  await expect(overview).toBeVisible();
  await overview.click();
  await waitIdle(page);
  await expect(overview).toHaveCount(0);
  expect(projection(await frame(page)).pitch).toBe(48);
  await expect(button(page, 'Yes')).toHaveAttribute('aria-pressed', 'true');
  await chooser.selectOption('labels-sparse');
  await waitIdle(page);
  await expect(page.getByRole('checkbox', { name: 'Labels' })).not.toBeChecked();
  expect((await frame(page)).stats.viewMode).toBe('isometric');
  await chooser.selectOption('routed-plan');
  await waitIdle(page);
  await expect(button(page, 'Skip')).toBeEnabled();
  await expect(button(page, 'Clear')).toHaveAttribute('aria-pressed', 'true');
  await chooser.selectOption('shared-corridors');
  await waitIdle(page);
  await expect(button(page, 'Off')).toHaveAttribute('aria-pressed', 'true');
  await press(page, 'B');
  expect((await frame(page)).stats.edgeHighlight?.edgeId).toBe('B');
});

test('hits only the diamond, follows a real pan and never repaints an idle sheet', async ({
  page,
}) => {
  await openApp(page, 'scene=routed-plan');
  const view = projection(await frame(page));
  for (const [u, v, id] of [
    [-1.25, 0.12, 'sheet/1'],
    [1.25, 1.38, 'sheet/1'],
    [0, 0.75, 'check'],
    [0, 4, 'apply'],
  ] as const) {
    const { x, y } = view.project(u, v);
    await page.mouse.move(x, y);
    await expect.poll(async () => (await frame(page)).hoveredId).toBe(id);
    await page.mouse.click(x, y);
    await expect.poll(async () => (await frame(page)).selection).toEqual([id]);
  }
  await page.mouse.move(650, 420);
  await page.mouse.down();
  await page.mouse.move(721, 399, { steps: 5 });
  await page.mouse.up();
  await waitIdle(page);
  const next = await frame(page);
  expect(next.origin.x).toBeCloseTo(view.project(0, 0).x + 71);
  expect(next.origin.y).toBeCloseTo(view.project(0, 0).y - 21);
  expect(next.selection).toEqual(['apply']);
  const sample = () =>
    page.evaluate(() => {
      const { frames, requests, writes } = window.appTrace;
      return { frames: frames.length, requests, writes };
    });
  const first = await sample();
  await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 220)));
  expect(await sample()).toEqual(first);
});

test('keeps the reading indicator stable after many small pan deltas', async ({ page }) => {
  await openApp(page, 'scene=routed-plan');
  const start = await frame(page);
  await page.mouse.move(650, 420);
  await page.mouse.down();
  await page.mouse.move(602, 420);
  await page.mouse.move(592, 420, { steps: 10 });
  await page.mouse.up();
  await waitIdle(page);
  const moved = await frame(page);
  expect(moved.origin.x).toBeCloseTo(start.origin.x - 58, 8);
  expect(projection(moved).pitch).toBeCloseTo(48, 8);
  const overview = button(page, 'Overview · Zoom in to read');
  await expect(overview).toHaveCount(0);
  await zoomTo(page, 47.9);
  await expect(overview).toBeVisible();
});

test('keeps focus distinct from a monochrome path and a full title @snapshot', async ({ page }) => {
  await openApp(page, 'scene=routed-plan&mono=1&drawer=controls');
  await press(page, 'Apply');
  await press(page, 'Switch to B');
  await press(page, 'No');
  await expect(page).toHaveScreenshot('routed-plan-focus.png', { clip: crop });
});

test('keeps overview and the chosen step clear of expanded metrics', async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 280 });
  await openApp(page, 'scene=routed-plan');
  await press(page, 'Performance and state');
  await page.getByRole('application').focus();
  await page.keyboard.press('-');
  const overview = button(page, 'Overview · Zoom in to read');
  await expect(overview).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(overview).toBeFocused();
  expect(
    await overview.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return document.elementFromPoint(rect.x + rect.width / 2, rect.bottom - 1) === node;
    }),
  ).toBe(true);
  await page.setViewportSize({ width: 360, height: 420 });
  await press(page, 'Controls');
  await press(page, 'Switch to B');
  await press(page, 'Apply the reviewed changes');
  expect(
    await page.evaluate(
      () =>
        document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest('.perf-hud') === null,
    ),
  ).toBe(true);
  await expect(page.getByRole('treeitem')).toHaveAttribute(
    'aria-label',
    'Apply the reviewed changes',
  );
});

test('cancels the old switch press without losing the new trace or keyboard focus', async ({
  page,
}) => {
  await openApp(page, 'scene=routed-plan&drawer=controls');
  await button(page, 'Switch to B').hover();
  await page.mouse.down();
  await page.keyboard.press('Enter');
  await expect(button(page, 'Switch to A')).toBeFocused();
  await press(page, 'Yes');
  await page.mouse.up();
  await waitIdle(page);
  await expect(button(page, 'Yes')).toBeFocused();
  await expect(button(page, 'Yes')).toHaveAttribute('aria-pressed', 'true');
  await expect(button(page, 'Switch to A')).toBeVisible();
});

test('keeps focus handed to the surface during a revision change', async ({ page }) => {
  await openApp(page, 'scene=routed-plan&drawer=controls');
  await press(page, 'Skip');
  await page.evaluate(() => {
    const interaction = window.appTrace.interaction!();
    const stop = interaction.subscribe(() => {
      if (interaction.focusedId === null) {
        stop();
        document.querySelector<HTMLElement>('[role="application"]')!.focus();
      }
    });
  });
  await press(page, 'Switch to B');
  await expect(button(page, 'Switch to A')).toBeVisible();
  await expect(page.getByRole('application')).toBeFocused();
});

test('cancels presses on the previous revision when switching the plan', async ({ page }) => {
  await openApp(page, 'scene=routed-plan&drawer=controls');
  for (const [command, revision] of [
    ['No', 'B'],
    ['Read plan', 'A'],
    ['Ready?', 'B'],
  ] as const) {
    await button(page, command).hover();
    await page.mouse.down();
    await press(page, 'Switch to ' + revision);
    await page.mouse.up();
    await waitIdle(page);
    await expect(button(page, 'Switch to ' + (revision === 'A' ? 'B' : 'A'))).toBeFocused();
    await expect(button(page, 'Clear')).toHaveAttribute('aria-pressed', 'true');
    expect((await frame(page)).selection).toEqual([]);
  }
});

test('uses the reading scale around each step in a narrow viewport', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 420 });
  await openApp(page, 'scene=routed-plan');
  const point = async (u: number, v: number) => {
    const view = projection(await frame(page));
    expect(view.pitch).toBe(48);
    const center = view.project(u, v);
    expect(center.x).toBeCloseTo(180, 4);
    expect(center.y).toBeCloseTo(210, 4);
  };
  await point(0, 0.75);
  await press(page, 'Controls');
  await press(page, 'Apply');
  await point(0, 4);
  await press(page, 'Controls');
  await press(page, 'Switch to B');
  await point(0, 4);
  await press(page, 'Close panel');
  for (const [text, u, v] of [
    ['Ready?', 0, 0.75],
    ['Apply the reviewed changes', 0, 4],
    ['Hold for review', 4.875, 4],
    ['Record result', 0, 7],
    ['Done', 0, 9],
  ] as const) {
    await press(page, 'Controls');
    await press(page, text);
    await expect(page.getByRole('treeitem')).toHaveAttribute('aria-label', text);
    await expect(button(page, 'Controls')).toHaveAttribute('aria-expanded', 'false');
    await point(u, v);
  }
  await press(page, 'Controls');
  await press(page, 'Yes');
  await press(page, 'Close panel');
  await zoomTo(page, 8);
  const overview = button(page, 'Overview · Zoom in to read');
  await expect(overview).toBeVisible();
  await press(page, 'Controls');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(overview).toBeHidden();
  await expect(page.getByRole('application')).toBeFocused();
  await expect(button(page, 'Yes')).toHaveAttribute('aria-pressed', 'true');
  await press(page, 'Close panel');
  await overview.press('d');
  await expect(overview).toBeHidden();
  await expect(page.getByRole('application')).toBeFocused();
  await page.keyboard.press('Escape');
  await press(page, 'Overview · Zoom in to read');
  await point(0, 9);
});

test('normalizes history entries and starts a fresh visit at A', async ({ page }) => {
  await openApp(page, 'scene=prisms-100&drawer=controls');
  const original = page.url();
  await page.evaluate(() => {
    history.pushState(null, '', '?scene=routed-plan&mode=isometric&drawer=controls');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(button(page, 'Skip')).toBeVisible();
  expect(page.url()).toContain('mode=plan');
  await press(page, 'Switch to B');
  await page.goBack();
  await waitIdle(page);
  expect(page.url()).toBe(original);
  expect((await frame(page)).stats).toMatchObject({ viewMode: 'isometric', visibleInstances: 101 });
  await page.goForward();
  await waitIdle(page);
  await expect(button(page, 'Skip')).toBeVisible();
  expect((await frame(page)).stats.viewMode).toBe('plan');
  await press(page, 'Switch to B');
  await page.reload();
  await waitIdle(page);
  await expect(button(page, 'Skip')).toBeVisible();
});

test('uncovers the complete sheet when the drawer obscures just one branch', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 640 });
  await openApp(page, 'scene=routed-plan&drawer=controls');
  await press(page, 'Switch to B');
  await press(page, 'No');
  await press(page, 'Read plan');
  await expect(button(page, 'Controls')).toHaveAttribute('aria-expanded', 'false');
  expect(projection(await frame(page)).pitch).toBe(48);
});

test('reads the focused step clear of the HUD when only the bare sheet fits', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 516 });
  await openApp(page, 'scene=routed-plan&drawer=controls');
  await press(page, 'Done');
  await press(page, 'Controls');
  await press(page, 'Read plan');
  const end = projection(await frame(page)).project(0, 9);
  expect(end.y).toBeCloseTo(258);
  const hud = await page.locator('.perf-hud').boundingBox();
  expect(end.y + 24).toBeLessThan(hud!.y);
});

test('does not send diagram readers to an absent Map ID field', async ({ page }) => {
  await openApp(page, 'scene=routed-plan&drawer=assets');
  const cards = page.locator('.specimen-card');
  await expect(cards.first()).toBeDisabled();
  await expect(cards.first()).toHaveAccessibleDescription('No matching instance in this scene');
  await expect(page.getByText('Use Map ID in Controls')).toHaveCount(0);
});
