import type { Locator, Page } from '@playwright/test';
import { expect, frame, openApp, pixelDiff, projection, test, waitIdle } from './app-fixture.js';

const query = 'scene=drakon&mode=plan&drawer=controls';
const viewport = { width: 1600, height: 1000 };
const crop = { x: 48, y: 64, width: 1140, height: 872 };

function button(page: Page, name: string) {
  return page.getByRole('button', { name, exact: true });
}
async function press(page: Page, name: string) {
  await button(page, name).press('Enter');
  await waitIdle(page);
}
async function sheet(page: Page) {
  return page.evaluate(() => window.appTrace.scene!.diagram!);
}

test.describe('reading at 48 CSS pixels per unit', () => {
  test.use({ viewport });
  test('reads all three sources with accents off @snapshot', async ({ page }) => {
    await openApp(page, query);
    for (const edition of ['Before', 'Guarded', 'Inverted']) {
      if (edition !== 'Before') {
        await press(page, edition);
      }
      await expect(button(page, 'Off')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByRole('list', { name: 'Visits' })).toHaveCount(0);
      expect(projection(await frame(page)).pitch).toBe(48);
      await expect(page).toHaveScreenshot('drakon-' + edition.toLowerCase() + '.png', {
        clip: crop,
      });
    }
  });

  test.describe('monochrome', () => {
    test.use({ deviceScaleFactor: 2 });
    test('keeps tips and answers distinct in the light theme @snapshot', async ({ page }) => {
      await openApp(page, query + '&night=0&mono=1');
      await press(page, 'Guarded');
      expect(projection(await frame(page)).pitch).toBe(48);
      await expect(page).toHaveScreenshot('drakon-light-mono.png', { clip: crop, scale: 'device' });
    });
  });
});

const p = 'request load retry processAddr process';
const r = 'request load retry wait retryAddr ' + p;
const f = 'finishAddr finish release end';
const names: Record<string, string> = {
  request: 'Request',
  load: 'Load A',
  retry: 'Retry?',
  wait: 'Wait',
  retryAddr: 'Address to Request',
  processAddr: 'Address to Process',
  process: 'Process',
  show: 'Show A',
  drop: 'Discard A',
  finishAddr: 'Address to Finish',
  finish: 'Finish',
  release: 'Release request',
  end: 'End',
};
const cases = {
  Before: [
    [p + ' show ' + f, 'No', 'A'],
    [p + ' show ' + f, 'No', 'A'],
    [r + ' show ' + f, 'Yes No', 'A'],
  ],
  Guarded: [
    [p + ' guard drop ' + f, 'No Yes', 'B'],
    [p + ' guard show ' + f, 'No No', 'A'],
    [r + ' guard show ' + f, 'Yes No No', 'A'],
  ],
  Inverted: [
    [p + ' guard drop ' + f, 'No No', 'B'],
    [p + ' guard show ' + f, 'No Yes', 'A'],
    [r + ' guard show ' + f, 'Yes No Yes', 'A'],
  ],
} as const;

// Check every interior pixel of each expected shaft and forbid changes
// anywhere else in the sheet, including the frame, unused arms and blank gaps.
async function compare(page: Page, off: Buffer, on: Buffer, ids: string[]) {
  const d = await sheet(page);
  const links = new Set<string>();
  for (let i = 1; i < ids.length; i++) {
    const from = ids[i - 1]!,
      to = ids[i]!;
    const matches = d.connections.filter(
      (c) => c.source.entityId === from && c.target.entityId === to,
    );
    if (from.endsWith('Addr')) {
      expect(d.connections.some((c) => c.source.entityId === from)).toBe(false);
      continue;
    }
    expect(matches, from + ' to ' + to).toHaveLength(1);
    const link = matches[0]!;
    expect(link.source.portId).toBe(to === 'wait' || to === 'drop' ? 'right' : 'down');
    for (const id of link.segments) {
      links.add(id);
    }
  }
  const view = projection(await frame(page));
  expect(view.pitch).toBe(48);
  const segments = d.segments.map(({ from, to, id }) => {
    const a = view.project(from.u, from.v),
      b = view.project(to.u, to.v);
    for (const point of [a, b]) {
      expect(point.x).toBeGreaterThan(crop.x + 4);
      expect(point.y).toBeGreaterThan(crop.y + 4);
      expect(point.x).toBeLessThan(crop.x + crop.width - 4);
      expect(point.y).toBeLessThan(crop.y + crop.height - 4);
    }
    return { id, a, b, active: links.has(id) };
  });
  const errors = await page.evaluate(
    async ({ images, segments, crop }) => {
      const [base, next] = await Promise.all(
        images.map(async (image) => {
          const bitmap = await createImageBitmap(
            new Blob([Uint8Array.from(atob(image), (c) => c.charCodeAt(0))], { type: 'image/png' }),
          );
          const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
          ctx.drawImage(bitmap, 0, 0);
          bitmap.close();
          return ctx.getImageData(0, 0, crop.width, crop.height).data;
        }),
      );
      const errors: string[] = [];
      const allowed = new Uint8Array(crop.width * crop.height);
      function changed(p: number) {
        return (
          base![4 * p] !== next![4 * p] ||
          base![4 * p + 1] !== next![4 * p + 1] ||
          base![4 * p + 2] !== next![4 * p + 2]
        );
      }
      // Interior pixels on a selected stroke carry the dark theme accent.
      // Erasing a stroke also changes its pixels, but loses the path.
      function accented(p: number) {
        return next![4 * p] === 81 && next![4 * p + 1] === 204 && next![4 * p + 2] === 195;
      }
      for (const { a, b, id, active } of segments) {
        const length = Math.hypot(b.x - a.x, b.y - a.y);
        for (let j = 0; j <= length; j++) {
          const x = Math.floor(a.x + ((b.x - a.x) * j) / length - crop.x);
          const y = Math.floor(a.y + ((b.y - a.y) * j) / length - crop.y);
          if (j >= 4 && length - j >= 4 && errors.length < 5) {
            const p = y * crop.width + x;
            if (changed(p) !== active || (active && !accented(p))) {
              errors.push(id + ' at ' + x + ',' + y);
            }
          }
          if (active) {
            for (let row = y - 3; row <= y + 3; row++) {
              allowed.fill(1, row * crop.width + x - 3, row * crop.width + x + 4);
            }
          }
        }
      }
      for (let p = 0; p < allowed.length; p++) {
        if (!allowed[p] && changed(p)) {
          errors.push(
            'Unexpected highlight at ' + (p % crop.width) + ',' + Math.floor(p / crop.width),
          );
          break;
        }
      }
      return errors;
    },
    { images: [off.toString('base64'), on.toString('base64')], segments, crop },
  );
  expect(errors).toEqual([]);
}

for (const edition of ['Before', 'Guarded', 'Inverted'] as const) {
  test('traces all actual strokes, visits and answers for ' + edition, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openApp(page, query);
    if (edition !== 'Before') {
      await press(page, edition);
    }
    const before = await frame(page);
    const changes = await page.evaluate(() => window.appTrace.sceneChanges);
    const image = () => page.screenshot({ clip: crop });
    const off = await image();
    for (const [index, scenario] of ['Late', 'Current', 'Retry'].entries()) {
      const [path, answers, result] = cases[edition][index]!;
      const ids = path.split(' '),
        replies = answers.split(' ');
      await press(page, scenario);
      const visits = page.getByRole('list', { name: 'Visits' }).getByRole('button');
      const labels = ids.map((id) => {
        const text =
          id === 'guard' ? (edition === 'Inverted' ? 'Current?' : 'Cancelled?') : names[id]!;
        return text + (id === 'retry' || id === 'guard' ? replies.shift() : '');
      });
      await expect(visits).toHaveText(labels);
      await expect(page.getByText('Visible map ' + result, { exact: true })).toBeVisible();
      const after = await frame(page);
      expect(after.origin).toEqual(before.origin);
      expect(await page.evaluate(() => window.appTrace.readStats!().idle)).toBe(true);
      await compare(page, off, await image(), ids);
      await press(page, 'Off');
      expect(await pixelDiff(page, off, await image())).toBe(0);
    }
    expect(await page.evaluate(() => window.appTrace.sceneChanges)).toBe(changes);
  });
}

async function center(page: Page, id: string) {
  const node = (await sheet(page)).steps.find((s) => s.id === id)!;
  return projection(await frame(page)).project(
    node.u + node.footprint[0] / 2,
    node.v + node.footprint[1] / 2,
  );
}
async function visibleStep(page: Page, id: string) {
  await waitIdle(page);
  const { steps, connections } = await sheet(page);
  const step = steps.find((s) => s.id === id)!;
  const { project } = projection(await frame(page));
  const top = project(step.u, step.v);
  const bottom = project(step.u + step.footprint[0], step.v + step.footprint[1]);
  const answers = connections.flatMap(({ source, exit }) =>
    source.entityId === id && exit ? [project(exit.u, exit.v)] : [],
  );
  // Sample the center, corners and edge midpoints through the focus stroke.
  const exposed = await page.evaluate(
    ({ top, bottom, answers }) => {
      const canvas = document.querySelector('canvas')!;
      const surface = canvas.parentElement!;
      for (const x of [top.x - 2, (top.x + bottom.x) / 2, bottom.x + 2]) {
        for (const y of [top.y - 2, (top.y + bottom.y) / 2, bottom.y + 2]) {
          if (!surface.contains(document.elementFromPoint(x, y))) {
            return false;
          }
        }
      }
      return answers.every(({ x, y }) =>
        [x - 14, x, x + 14].every((u) =>
          [y - 8, y, y + 8].every((v) => surface.contains(document.elementFromPoint(u, v))),
        ),
      );
    },
    { top, bottom, answers },
  );
  expect(exposed, id + ' at ' + JSON.stringify({ top, bottom })).toBe(true);
}

async function centered(page: Page, id: string) {
  await waitIdle(page);
  const size = page.viewportSize()!;
  const point = await center(page, id);
  expect(point.x).toBeCloseTo(size.width / 2);
  expect(point.y).toBeCloseTo(size.height / 2);
  expect(projection(await frame(page)).pitch).toBe(48);
  await expect(page.getByRole('application')).toBeFocused();
  expect(await frame(page)).toMatchObject({ selection: [id], focusedId: id });
}

test('follows a repeated pointer selection and keeps the trace through an inversion', async ({
  page,
}) => {
  await page.setViewportSize(viewport);
  await openApp(page, query);
  await press(page, 'Guarded');
  await press(page, 'Late');
  const point = await center(page, 'retryAddr');
  await page.mouse.move(point.x, point.y);
  await expect(button(page, 'Follow to Request')).toHaveCount(0);
  await page.mouse.click(point.x, point.y);
  await expect(button(page, 'Follow to Request')).toBeVisible();
  await page.mouse.click(point.x, point.y);
  await press(page, 'Inverted');
  await expect(button(page, 'Follow to Request')).toBeEnabled();
  await expect(button(page, 'Late')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('Visible map B')).toBeVisible();
  await button(page, 'Follow to Request').click();
  await centered(page, 'request');
  await expect(button(page, 'Follow to Request')).toHaveCount(0);
  await expect(page.getByRole('treeitem')).toHaveAttribute(
    'aria-label',
    'Request, downward pentagon with crossbar',
  );
  await expect(button(page, 'Late')).toHaveAttribute('aria-pressed', 'true');
});

test.describe('selecting an address near the top edge', () => {
  test.use({ viewport: { width: 320, height: 368 }, hasTouch: true });

  for (const input of ['keyboard', 'mouse', 'touch']) {
    test(`keeps Follow clear of the address selected by ${input}`, async ({ page }) => {
      await openApp(page, query);
      await press(page, 'Branch Request');
      const surface = page.getByRole('application');
      for (let i = 0; i < 3; i++) {
        await surface.press('Shift+ArrowDown');
      }
      await waitIdle(page);
      const from = await center(page, 'processAddr');
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(64, 88, { steps: 5 });
      await page.mouse.up();
      await visibleStep(page, 'processAddr');
      const { x, y } = await center(page, 'processAddr');
      expect(await frame(page)).toMatchObject({ selection: ['request'], focusedId: 'processAddr' });

      if (input === 'touch') {
        // A tap sends a click after pointerup has already selected the address.
        await page.touchscreen.tap(x, y);
      } else if (input === 'mouse') {
        await page.mouse.click(x, y);
        await waitIdle(page);
        await page.mouse.click(x, y);
      } else {
        await surface.press('Enter');
      }
      await waitIdle(page);
      expect((await frame(page)).selection).toEqual(['processAddr']);
      await visibleStep(page, 'processAddr');
      await button(page, 'Follow to Process').click();
      await centered(page, 'process');
    });
  }
});

test.describe('held touch on a sheet command', () => {
  test.use({ viewport, hasTouch: true });

  async function midpoint(target: Locator) {
    await expect(target).toBeInViewport({ ratio: 1 });
    const { x, y, width, height } = (await target.boundingBox())!;
    return { x: x + width / 2, y: y + height / 2 };
  }

  async function touchAcrossKey(
    page: Page,
    point: { x: number; y: number },
    action: () => Promise<void>,
    end: 'touchEnd' | 'touchCancel' = 'touchEnd',
  ) {
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await action();
      await cdp.send('Input.dispatchTouchEvent', { type: end, touchPoints: [] });
      await waitIdle(page);
    } finally {
      await cdp.detach();
    }
  }

  test('does not follow a different address selected during the touch', async ({ page }) => {
    await openApp(page, query);
    const header = await midpoint(page.locator('.follow-address'));
    await touchAcrossKey(page, header, () => press(page, 'Address to Request'));
    await centered(page, 'retryAddr');
    await touchAcrossKey(page, header, () => press(page, 'Address to Process'));
    await centered(page, 'processAddr');
    await button(page, 'Follow to Process').tap();
    await centered(page, 'process');
  });

  test('allows a fresh tap after cancellation on the heading', async ({ page }) => {
    await openApp(page, query);
    const header = await midpoint(page.locator('.follow-address'));
    await touchAcrossKey(page, header, () => press(page, 'Address to Request'), 'touchCancel');
    await button(page, 'Follow to Request').tap();
    await centered(page, 'request');
  });

  test('does not activate a visit that moved under the finger', async ({ page }) => {
    await openApp(page, query);
    const point = await midpoint(button(page, 'Branch Request'));
    await touchAcrossKey(page, point, () => press(page, 'Late'));
    await expect(button(page, 'Late')).toBeFocused();
    expect((await frame(page)).selection).toEqual([]);
    await page.getByRole('list', { name: 'Visits' }).getByRole('button', { name: 'Load A' }).tap();
    await centered(page, 'load');
  });

  test('does not press a button revealed over the sheet', async ({ page }) => {
    await openApp(page, query);
    const point = await midpoint(button(page, 'Guarded'));
    await press(page, 'Close panel');
    await touchAcrossKey(page, point, () => press(page, 'Controls'));
    await expect(button(page, 'Before')).toHaveAttribute('aria-pressed', 'true');
  });

  test('ends address and editor commands on history navigation between sheets', async ({
    page,
  }) => {
    await openApp(page, 'scene=mermaid-flowchart&drawer=controls');
    const field = page.getByRole('textbox', { name: 'Mermaid source' });
    const first = await field.inputValue();
    const edit = first.replace('Issue refund', 'Send refund');
    await field.fill(edit);
    await press(page, 'Apply');
    await press(page, 'Send refund · C');
    await field.fill(edit + '\nBAD');
    await press(page, 'Apply');
    await expect(page.getByRole('alert')).toContainText('Edit rejected');
    const apply = await button(page, 'Apply').elementHandle();
    await page.evaluate(() => {
      history.pushState(null, '', '?scene=drakon&drawer=controls');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitIdle(page);
    await apply.evaluate((el) => (el as HTMLElement).click());
    await expect(field).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await frame(page)).toMatchObject({ selection: [], focusedId: null });
    await press(page, 'Guarded');
    await press(page, 'Address to Process');
    await press(page, 'Late');
    const held = await midpoint(button(page, 'Follow to Process'));
    await touchAcrossKey(page, held, async () => {
      await page.goBack();
      await waitIdle(page);
    });
    await expect(field).toHaveValue(first);
    await expect(button(page, 'Apply')).toBeDisabled();
    await expect(button(page, 'Clear')).toHaveAttribute('aria-pressed', 'true');
    await expect(button(page, 'Follow to Process')).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await frame(page)).toMatchObject({ selection: [], focusedId: null });
    await page.goForward();
    await waitIdle(page);
    await expect(button(page, 'Before')).toHaveAttribute('aria-pressed', 'true');
    await expect(button(page, 'Off')).toHaveAttribute('aria-pressed', 'true');
    expect(await page.evaluate(() => window.appTrace.contexts.size)).toBe(1);
  });

  test('does not reverse a revision switch on the other sheet', async ({ page }) => {
    await openApp(page, 'scene=routed-plan&drawer=controls');
    const point = await midpoint(button(page, 'Switch to B'));
    await touchAcrossKey(page, point, () => press(page, 'Switch to B'));
    await expect(button(page, 'Switch to A')).toBeFocused();
    await button(page, 'Switch to A').tap();
    await expect(button(page, 'Switch to B')).toBeVisible();
  });

  for (const [key, scene, control] of [
    ['d', 'drakon', 'A'],
    ['r', 'routed-plan', 'A'],
    ['d', 'drakon', 'Reduced motion'],
  ] as const) {
    test(`does not carry a press on ${control} from the map into ${scene}`, async ({ page }) => {
      await openApp(page, 'scene=shared-corridors&drawer=controls');
      const preset = page.getByLabel('Scene preset');
      await preset.focus();
      const point = await midpoint(
        control === 'A' ? button(page, control) : page.getByLabel(control),
      );
      await touchAcrossKey(page, point, async () => {
        await page.keyboard.press(key);
        await waitIdle(page);
      });
      await expect(preset).toHaveValue(scene);
      await expect(preset).toBeFocused();
      if (scene === 'drakon') {
        await expect(button(page, 'Before')).toHaveAttribute('aria-pressed', 'true');
      } else {
        await expect(button(page, 'Switch to B')).toBeVisible();
      }
    });
  }
});

for (const stage of ['selection', 'focus'] as const) {
  test(`finishes Follow when the ${stage} notification throws`, async ({ page }) => {
    await openApp(page, query);
    await press(page, 'Late');
    await press(page, 'Address to Request');
    await page.evaluate((stage) => {
      const interaction = window.appTrace.engine!.interaction;
      const stop = interaction.subscribe(() => {
        const id = stage === 'selection' ? interaction.selection[0] : interaction.focusedId;
        if (id === 'request') {
          stop();
          throw new Error('test observer');
        }
      });
    }, stage);
    await press(page, 'Follow to Request');
    await centered(page, 'request');
    await expect(page.getByRole('alert')).toContainText('Notification failed. test observer');
    await expect(button(page, 'Late')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('Visible map A', { exact: true })).toBeVisible();
  });
}

test('follows an address from the virtual tree with Enter, Space and Tab', async ({ page }) => {
  await openApp(page, query);
  const surface = page.getByRole('application');
  const item = page.getByRole('treeitem');
  await press(page, 'Branch Request');
  await surface.press(']');
  await expect(item).toHaveAttribute('aria-label', 'Process, downward pentagon');
  await visibleStep(page, 'process');
  await surface.press('[');
  for (const name of ['Load A', 'Retry?', 'Process, upward pentagon']) {
    await surface.press('Shift+ArrowDown');
    await expect(item).toHaveAttribute('aria-label', name);
  }
  await visibleStep(page, 'processAddr');
  expect(await frame(page)).toMatchObject({ selection: ['request'], focusedId: 'processAddr' });
  await expect(button(page, 'Follow to Process')).toHaveCount(0);
  await surface.press('Enter');
  await expect(item).toHaveAttribute('aria-selected', 'true');
  await expect(button(page, 'Follow to Process')).toBeVisible();
  await surface.press('Space');
  const follow = button(page, 'Follow to Process');
  const before = await follow.screenshot();
  await surface.press('Tab');
  await expect(follow).toBeFocused();
  expect(await pixelDiff(page, before, await follow.screenshot())).toBeGreaterThan(200);
  await page.keyboard.press('Enter');
  await centered(page, 'process');
  await expect(item).toHaveAttribute('aria-label', 'Process, downward pentagon');
  await surface.press('Shift+ArrowDown');
  await surface.press('Shift+ArrowDown');
  await expect(item).toHaveAttribute('aria-label', 'Finish, upward pentagon');
  await visibleStep(page, 'finishAddr');
  await surface.press('Shift+Space');
  await expect(button(page, 'Follow to Finish')).toHaveCount(0);
  await surface.press('Space');
  await expect(button(page, 'Follow to Finish')).toBeVisible();
  await surface.press('Tab');
  await page.keyboard.press('Enter');
  await centered(page, 'finish');
});

test('replays the active case after real edits and drops removed steps', async ({ page }) => {
  await page.setViewportSize(viewport);
  await openApp(page, query);
  const visits = page.getByRole('list', { name: 'Visits' });
  await press(page, 'Late');
  await expect(page.getByText('Visible map A')).toBeVisible();
  for (const edition of ['Guarded', 'Inverted', 'Before'] as const) {
    await press(page, edition);
    const [path, , result] = cases[edition][0];
    await expect(button(page, 'Late')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('Visible map ' + result)).toBeVisible();
    await expect(visits.getByRole('button')).toHaveCount(path.split(' ').length);
    const active = await page.screenshot({ clip: crop });
    await press(page, 'Off');
    await compare(page, await page.screenshot({ clip: crop }), active, path.split(' '));
    await press(page, 'Late');
  }
  await press(page, 'Guarded');
  await visits.getByRole('button', { name: /Cancelled/ }).click();
  await centered(page, 'guard');
  await press(page, 'Inverted');
  expect(await frame(page)).toMatchObject({ selection: ['guard'], focusedId: 'guard' });
  await expect(page.getByRole('treeitem')).toHaveAttribute('aria-label', 'Current?');
  await press(page, 'Before');
  expect(await frame(page)).toMatchObject({ selection: [], focusedId: null });
  expect(await page.evaluate(() => window.appTrace.readTarget!('guard'))).toBeNull();
  await expect(visits).not.toContainText('Current?');
  expect(await center(page, 'request')).toEqual({ x: viewport.width / 2, y: viewport.height / 2 });
  await expect(button(page, 'Late')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('Visible map A')).toBeVisible();
});

test('keeps the trace when a listener installs the same sheet during publication', async ({
  page,
}) => {
  await page.setViewportSize(viewport);
  await openApp(page, query);
  await press(page, 'Late');
  await page.evaluate(() => {
    const observe = window.__observeWorkbench!;
    window.__observeWorkbench = (event) => {
      observe(event);
      if (event.type === 'scene' && event.revision === 'Guarded') {
        window.__observeWorkbench = observe;
        window.appTrace.engine!.setScene(event.diagram!);
      }
    };
  });
  await press(page, 'Guarded');
  await expect(button(page, 'Late')).toHaveAttribute('aria-pressed', 'true');
  const active = await page.screenshot({ clip: crop });
  await press(page, 'Off');
  await compare(
    page,
    await page.screenshot({ clip: crop }),
    active,
    cases.Guarded[0][0].split(' '),
  );
});

test('rejects invalid sources in place and keeps a usable address and path', async ({ page }) => {
  await page.setViewportSize(viewport);
  await openApp(page, query);
  await press(page, 'Guarded');
  await press(page, 'Address to Process');
  await press(page, 'Current');
  const previous = await frame(page);
  const changes = await page.evaluate(() => window.appTrace.sceneChanges);
  const before = await page.screenshot({ clip: crop });
  for (const [probe, diagnostic] of [
    ['Missing address', /missing-address at retryAddr.*removed/],
    ['Unsupported loop', /unsupported at request.body\[0\].*loop/],
  ] as const) {
    await press(page, probe);
    const error = page.getByRole('alert');
    await expect(error).toContainText(diagnostic);
    await expect(error).toContainText('Still showing Guarded');
    await expect(error).toBeInViewport({ ratio: 1 });
    await expect(button(page, 'Follow to Process')).toBeEnabled();
    await expect(button(page, 'Current')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('Visible map A')).toBeVisible();
    expect(await page.evaluate(() => window.appTrace.sceneChanges)).toBe(changes);
    expect(await frame(page)).toMatchObject({
      selection: ['processAddr'],
      focusedId: 'processAddr',
      origin: previous.origin,
      unit: previous.unit,
    });
    expect(await pixelDiff(page, before, await page.screenshot({ clip: crop }))).toBe(0);
  }
  await press(page, 'Inverted');
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect((await sheet(page)).geometryRevision).toBe(5);
  await press(page, 'Follow to Process');
  await centered(page, 'process');
  await expect(button(page, 'Current')).toHaveAttribute('aria-pressed', 'true');
});

test('does not deliver an old press to a new sheet or address command', async ({ page }) => {
  await page.setViewportSize(viewport);
  await openApp(page, query);
  await button(page, 'Address to Request').hover();
  await page.mouse.down();
  await press(page, 'Guarded');
  await page.mouse.up();
  await waitIdle(page);
  expect((await frame(page)).selection).toEqual([]);
  const point = await center(page, 'retryAddr');
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await press(page, 'Inverted');
  await page.mouse.up();
  await waitIdle(page);
  await expect(button(page, 'Follow to Request')).toHaveCount(0);
  await press(page, 'Address to Request');
  const follow = button(page, 'Follow to Request');
  await follow.hover();
  await page.mouse.down();
  await press(page, 'Guarded');
  await page.mouse.up();
  await waitIdle(page);
  await expect(follow).toBeVisible();
  expect(await frame(page)).toMatchObject({ selection: ['retryAddr'], focusedId: 'retryAddr' });
  await follow.click();
  await centered(page, 'request');
});

test('cancels the overview press when keyboard input installs another edition', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openApp(page, query);
  await press(page, 'Address to Request');
  await press(page, 'Fit');
  await button(page, 'Overview · Zoom in to read').hover();
  await page.mouse.down();
  await press(page, 'Guarded');
  const pitch = projection(await frame(page)).pitch;
  expect(pitch).toBeLessThan(48);
  await page.mouse.up();
  await waitIdle(page);
  await expect(button(page, 'Guarded')).toBeFocused();
  expect(projection(await frame(page)).pitch).toBe(pitch);
  await button(page, 'Overview · Zoom in to read').click();
  await centered(page, 'retryAddr');
});

test('keeps the keyboard edition when a source button is still held', async ({ page }) => {
  await openApp(page, query);
  await press(page, 'Late');
  await button(page, 'Before').hover();
  await page.mouse.down();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(button(page, 'Guarded')).toBeFocused();
  await page.mouse.up();
  await waitIdle(page);
  await expect(button(page, 'Guarded')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('Visible map B')).toBeVisible();
});

for (const labels of ['unchanged', 'hidden']) {
  test(`fits the same sheet beside the drawer restored by Back with map labels ${labels}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 980, height: 600 });
    await openApp(page, query);
    await press(page, 'Guarded');
    await press(page, 'Fit');
    const fitted = await center(page, 'finish');
    await page.evaluate(() => {
      location.hash = 'review';
    });
    if (labels === 'hidden') {
      const preset = page.getByLabel('Scene preset');
      await preset.selectOption('labels-sparse');
      await page.getByLabel('Labels', { exact: true }).uncheck();
      await preset.selectOption('drakon');
      await press(page, 'Guarded');
    }
    await press(page, 'Close panel');
    if (labels === 'hidden') {
      // Fit once at full width before restoring the drawer and map setting together.
      await page.evaluate(() => {
        location.hash = 'wide';
      });
      await page.goBack();
    }
    await page.goBack();
    await expect(button(page, 'Guarded')).toHaveAttribute('aria-pressed', 'true');
    await visibleStep(page, 'finish');
    expect(await center(page, 'finish')).toEqual(fitted);
  });
}

test('uncovers the destination of Follow during a drawer change', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 650 });
  await openApp(page, query);
  await press(page, 'Address to Process');
  await button(page, 'Follow to Process').evaluate((follow: HTMLButtonElement) => {
    history.pushState(null, '', '?scene=drakon&drawer=controls&night=0');
    window.dispatchEvent(new PopStateEvent('popstate'));
    follow.click();
  });
  await centered(page, 'process');
  await visibleStep(page, 'process');
  expect(new URL(page.url()).searchParams.has('drawer')).toBe(false);
});

for (const action of ['Read', 'Close panel']) {
  test(`withdraws review commands when focus revokes the sheet after ${action}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 920 });
    await openApp(page, query);
    await press(page, 'Guarded');
    await press(page, 'Address to Process');
    await expect(button(page, 'Follow to Process')).toBeVisible();
    await button(page, action).focus();
    await page.getByRole('application').evaluate((surface) => {
      surface.addEventListener('focus', () => window.appTrace.engine!.setScene(null), {
        once: true,
      });
    });
    await page.keyboard.press('Enter');
    await expect(button(page, 'Follow to Process')).toHaveCount(0);
    await button(page, 'Controls').click();
    await expect(button(page, 'Run benchmark')).toBeDisabled();
    await expect(button(page, 'Read')).toHaveCount(0);
  });
}

test('withdraws the sheet if restoring focus on the new revision revokes it', async ({ page }) => {
  await openApp(page, query);
  await button(page, 'Guarded').focus();
  await page.evaluate(() => {
    window.addEventListener('focus', () => window.appTrace.engine!.setScene(null), {
      capture: true,
      once: true,
    });
  });
  await page.keyboard.press('Enter');
  await expect(button(page, 'Run benchmark')).toBeDisabled();
  await expect(button(page, 'Guarded')).toHaveCount(0);
  await expect(page.locator('canvas')).toHaveCount(1);
});

test('keeps the incoming drawer when a step selection navigates to the review', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 720 });
  await openApp(page, 'scene=routed-plan&drawer=controls');
  await page.evaluate(() => {
    const interaction = window.appTrace.engine!.interaction;
    const stop = interaction.subscribe(() => {
      if (interaction.selection[0] === 'apply') {
        stop();
        history.pushState(null, '', '?scene=drakon&drawer=controls&night=0');
        window.dispatchEvent(new PopStateEvent('popstate'));
      }
    });
  });
  await press(page, 'Apply');
  await expectReviewDrawer(page);
});

test('keeps the incoming drawer when an asset loses focus and opens the review', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 720 });
  for (const fail of [true, false]) {
    await openApp(page, 'scene=multi-footprint&drawer=assets&motion=reduce');
    await page.evaluate((fail) => {
      const interaction = window.appTrace.engine!.interaction;
      interaction.setFocus('root');
      const stop = interaction.subscribe(() => {
        if (interaction.focusedId === null) {
          stop();
          history.pushState(null, '', '?scene=drakon&drawer=controls&night=0');
          window.dispatchEvent(new PopStateEvent('popstate'));
          if (fail) {
            throw new Error('outgoing asset listener');
          }
        }
      });
    }, fail);
    await page.locator('.specimen-card:enabled').first().press('Enter');
    await waitIdle(page);
    await expectReviewDrawer(page);
  }
});

async function expectReviewDrawer(page: Page) {
  await expect(button(page, 'Controls')).toHaveAttribute('aria-expanded', 'true');
  await expect(button(page, 'Before')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('application')).not.toBeFocused();
  expect(new URL(page.url()).searchParams.get('drawer')).toBe('controls');
}

async function visibleControl(page: Page) {
  const focused = page.locator(':focus');
  await expect(focused).toBeInViewport({ ratio: 1 });
  expect(
    await focused.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    }),
  ).toBe(true);
}

test('keeps keyboard focus visible as a rejected edit changes the height of the drawer', async ({
  page,
}) => {
  for (const size of [
    { width: 320, height: 150 },
    { width: 600, height: 174 },
    { width: 390, height: 710 },
    { width: 1280, height: 720 },
  ]) {
    await page.setViewportSize(size);
    await openApp(page, query);
    await button(page, 'Guarded').click();
    const command = button(page, 'Unsupported loop');
    for (let i = 0; i < 24 && !(await command.evaluate((el) => el.matches(':focus'))); i++) {
      await page.keyboard.press('Tab');
    }
    await expect(command).toBeFocused();
    await visibleControl(page);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('alert')).toBeInViewport({ ratio: 1 });
    await expect(command).toBeFocused();
    await visibleControl(page);
    await page.keyboard.press('Shift+Tab');
    await expect(button(page, 'Missing address')).toBeFocused();
    await visibleControl(page);
  }
});

test('keeps the alert and commands accessible after a long notification error', async ({
  page,
}) => {
  await page.setViewportSize({ width: 600, height: 280 });
  await openApp(page, query);
  await press(page, 'Guarded');
  await press(page, 'Address to Request');
  await press(page, 'Controls');
  const message = 'A listener could not locate the previously selected step. '.repeat(9);
  await page.evaluate((message) => {
    const stop = window.appTrace.engine!.interaction.subscribe(() => {
      stop();
      throw new Error(message);
    });
  }, message);
  await press(page, 'Inverted');
  const alert = page.getByRole('alert');
  await expect(alert).toContainText(message);
  await expect(button(page, 'Inverted')).toBeFocused();
  await visibleControl(page);
  await page.keyboard.press('Tab');
  await expect(button(page, 'Off')).toBeFocused();
  await visibleControl(page);
  await page.getByLabel('Scene preset').press('Shift+Tab');
  await expect(alert).toBeFocused();
  await page.keyboard.press('End');
  await expect.poll(() => alert.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Scene preset')).toBeFocused();
  await visibleControl(page);
});

test('reveals only the final keyboard focus after a subscriber intervenes', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 300 });
  await openApp(page, query);
  await press(page, 'Branch Request');
  await centered(page, 'request');
  await page.evaluate(() => {
    const interaction = window.appTrace.engine!.interaction;
    const stop = interaction.subscribe(() => {
      if (interaction.focusedId === 'process') {
        stop();
        interaction.setFocus('request');
      }
    });
  });
  await page.keyboard.press(']');
  await centered(page, 'request');
  await page.keyboard.press(']');
  await visibleStep(page, 'process');
  expect((await frame(page)).focusedId).toBe('process');
});

test('leaves room for the focus outline between the selected step and drawer', async ({ page }) => {
  for (const width of [841, 860]) {
    await page.setViewportSize({ width, height: 500 });
    await openApp(page, query);
    await press(page, 'Address to Request');
    await visibleStep(page, 'retryAddr');
    await expect(button(page, 'Controls')).toHaveAttribute('aria-expanded', String(width === 860));
  }
});

test('keeps the address and branch outlines clear of the header and HUD', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 150 });
  await openApp(page, query);
  await press(page, 'Address to Request');
  await visibleStep(page, 'retryAddr');
  await press(page, 'Follow to Request');
  await visibleStep(page, 'request');
});

test('keeps both answers visible on keyboard traversal and Read beside the drawer', async ({
  page,
}) => {
  await page.setViewportSize({ width: 860, height: 500 });
  await openApp(page, query);
  await press(page, 'Guarded');
  await press(page, 'Branch Request');
  const surface = page.getByRole('application');
  await surface.press(']');
  await surface.press('Shift+ArrowDown');
  await visibleStep(page, 'guard');
  await expect(button(page, 'Controls')).toHaveAttribute('aria-expanded', 'false');
  await press(page, 'Controls');
  await press(page, 'Read');
  await visibleStep(page, 'guard');
  expect(await frame(page)).toMatchObject({ focusedId: 'guard', selection: ['request'] });
});

for (const [width, height] of [
  [320, 300],
  [320, 224],
  [320, 180],
  [320, 150],
  [390, 208],
  [400, 192],
  [480, 192],
  [568, 220],
] as const) {
  test(`keeps both answers clear of the HUD and viewport at ${width} × ${height}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await openApp(page, query);
    await press(page, 'Branch Request');
    const surface = page.getByRole('application');
    await surface.press('Shift+ArrowDown');
    await surface.press('Shift+ArrowDown');
    await visibleStep(page, 'retry');
    await press(page, 'Controls');
    await press(page, 'Read');
    await visibleStep(page, 'retry');
    expect(projection(await frame(page)).pitch).toBe(48);
  });
}

test('reads the sheet below Follow and centers the address when space runs out', async ({
  page,
}) => {
  await page.setViewportSize({ width: 720, height: 870 });
  await openApp(page, query);
  await press(page, 'Address to Request');
  await press(page, 'Controls');
  await press(page, 'Read');
  await expect(page.getByRole('application')).toBeFocused();
  await expect(button(page, 'Follow to Request')).toBeVisible();
  expect(projection(await frame(page)).pitch).toBe(48);
  expect(await frame(page)).toMatchObject({ selection: ['retryAddr'], focusedId: 'retryAddr' });
  for (const step of (await sheet(page)).steps) {
    await visibleStep(page, step.id);
  }

  await page.setViewportSize({ width: 720, height: 840 });
  await press(page, 'Controls');
  await press(page, 'Read');
  await centered(page, 'retryAddr');
  await press(page, 'Follow to Request');
  await centered(page, 'request');
});

test('keeps overview, reading, repeated visits and the address command usable on a phone', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 710 });
  await openApp(page, query);
  const closed = () => expect(button(page, 'Controls')).toHaveAttribute('aria-expanded', 'false');
  const overview = 'Overview · Zoom in to read';
  const surface = page.getByRole('application');
  const changes = () => page.evaluate(() => window.appTrace.sceneChanges);
  expect(projection(await frame(page)).pitch).toBeLessThan(48);
  await press(page, 'Fit');
  await closed();
  await expect(button(page, overview)).toBeVisible();
  await press(page, overview);
  expect(await center(page, 'request')).toEqual({ x: 195, y: 355 });
  expect((await frame(page)).selection).toEqual([]);
  await press(page, 'Controls');
  await press(page, 'Guarded');
  expect(projection(await frame(page)).pitch).toBe(48);
  expect(await center(page, 'request')).toEqual({ x: 195, y: 355 });
  const count = await changes();
  await press(page, 'Address to Request');
  await closed();
  await centered(page, 'retryAddr');
  expect((await center(page, 'request')).y).toBeLessThan(0);
  await surface.press('ArrowLeft');
  await surface.press('-');
  await waitIdle(page);
  await expect(button(page, overview)).toBeVisible();
  expect((await frame(page)).selection).toEqual(['retryAddr']);
  await press(page, 'Controls');
  await button(page, 'Follow to Request').click();
  await centered(page, 'request');
  await closed();
  await press(page, 'Controls');
  await press(page, 'Retry');
  const visits = page.getByRole('list', { name: 'Visits' });
  await expect(visits.getByRole('button', { name: 'Load A' })).toHaveCount(2);
  await visits.getByRole('button', { name: 'Load A' }).last().click();
  await centered(page, 'load');
  await closed();
  await press(page, 'Controls');
  await press(page, 'Fit');
  await closed();
  expect(projection(await frame(page)).pitch).toBeLessThan(48);
  await press(page, 'Controls');
  await press(page, 'Read');
  await closed();
  await centered(page, 'load');
  await press(page, 'Controls');
  await button(page, 'Missing address').click();
  await expect(page.getByRole('alert')).toBeInViewport({ ratio: 1 });
  for (let i = 0; i < 10; i++) {
    await page.keyboard.press('Shift+Tab');
    await visibleControl(page);
  }
  expect(await changes()).toBe(count);
});

test('enters each preset afresh through history and the scene picker on a single surface', async ({
  page,
}) => {
  await openApp(page, 'scene=prisms-100&drawer=controls');
  const original = page.url();
  await page.evaluate(() => {
    history.pushState(null, '', '?scene=drakon&mode=isometric&drawer=controls');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await waitIdle(page);
  expect(page.url()).toContain('mode=plan');
  await expect(button(page, 'Isometric')).toBeDisabled();
  await press(page, 'Inverted');
  await press(page, 'Address to Finish');
  await press(page, 'Late');
  const previous = await button(page, 'Follow to Finish').elementHandle();
  await page.goBack();
  await waitIdle(page);
  expect(page.url()).toBe(original);
  await previous.evaluate((el) => (el as HTMLElement).click());
  await expect(button(page, 'Follow to Finish')).toHaveCount(0);
  expect(await frame(page)).toMatchObject({
    stats: { viewMode: 'isometric', visibleInstances: 101 },
    selection: [],
  });
  await page.goForward();
  await waitIdle(page);
  for (const name of ['Before', 'Off']) {
    await expect(button(page, name)).toHaveAttribute('aria-pressed', 'true');
  }
  expect(await frame(page)).toMatchObject({
    stats: { viewMode: 'plan' },
    selection: [],
    focusedId: null,
  });
  const picker = page.getByRole('combobox', { name: 'Scene preset' });
  await press(page, 'Address to Request');
  await picker.selectOption('routed-plan');
  await waitIdle(page);
  await expect(button(page, 'Follow to Request')).toHaveCount(0);
  await expect(button(page, 'Skip')).toBeEnabled();
  await press(page, 'Yes');
  await picker.selectOption('prisms-100');
  await waitIdle(page);
  await expect(button(page, 'Isometric')).toBeEnabled();
  expect(await frame(page)).toMatchObject({
    stats: { viewMode: 'isometric', visibleInstances: 101 },
    selection: [],
  });
  await expect(page.locator('canvas')).toHaveCount(1);
  expect(await page.evaluate(() => window.appTrace.contexts.size)).toBe(1);
});

test('fits a complete sheet beside the controls on short screens', async ({ page }) => {
  for (const size of [
    { width: 600, height: 174 },
    { width: 320, height: 150 },
    { width: 1280, height: 174 },
  ]) {
    await page.setViewportSize(size);
    await openApp(page, query);
    await press(page, 'Guarded');
    await press(page, 'Fit');
    const { project } = projection(await frame(page));
    const bounds = await page.evaluate(
      (id) => window.appTrace.readTarget!(id)!.bounds,
      (await sheet(page)).containerId,
    );
    const a = project(bounds.minU, bounds.minV);
    const b = project(bounds.maxU, bounds.maxV);
    // There is room for a recognizable overview even with both shortcuts.
    expect(b.y - a.y).toBeGreaterThan(size.height * 0.4);
    expect(a.x).toBeGreaterThan(0);
    expect(a.y).toBeGreaterThan(0);
    expect(b.x).toBeLessThan(size.width);
    expect(b.y).toBeLessThan(size.height);
    const overlays = page.locator('.brand, .plan-overview, .panel, .perf-hud');
    for (const overlay of await overlays.all()) {
      const r = (await overlay.boundingBox())!;
      expect(a.x < r.x + r.width && b.x > r.x && a.y < r.y + r.height && b.y > r.y).toBe(false);
    }
    await button(page, 'Overview · Zoom in to read').click();
    await waitIdle(page);
    expect(projection(await frame(page)).pitch).toBe(48);
  }
});

test('keeps keyboard focus and the fitted title clear of controls on small screens', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openApp(page, query);
  const surface = page.getByRole('application');
  await press(page, 'Guarded');
  await press(page, 'Branch Request');
  await surface.press(']');
  await surface.press('Shift+ArrowDown');
  await visibleStep(page, 'guard');
  expect(await frame(page)).toMatchObject({ selection: ['request'], focusedId: 'guard' });
  for (const size of [
    { width: 1024, height: 640 },
    { width: 390, height: 420 },
  ]) {
    await page.setViewportSize(size);
    await press(page, 'Fit');
    await visibleStep(page, 'title');
    await visibleStep(page, 'end');
  }
  await press(page, 'Controls');
  await press(page, 'Branch Request');
  await surface.press(']');
  await visibleStep(page, 'process');
  expect(await frame(page)).toMatchObject({ selection: ['request'], focusedId: 'process' });
});

test('reveals keyboard focus and metrics over a narrow drawer', async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 400 });
  await openApp(page, query);
  const run = button(page, 'Run benchmark');
  const hud = button(page, 'Performance and state');
  const metrics = page.getByRole('region', { name: 'Renderer metrics' });
  const exposed = (element: Element) => {
    const { left, top, width, height } = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  };
  await run.press('Tab');
  await expect(hud).toBeFocused();
  await expect(hud).toHaveCSS('outline-style', 'solid');
  expect(await hud.evaluate(exposed)).toBe(true);
  await page.keyboard.press('Enter');
  expect(await metrics.evaluate(exposed)).toBe(true);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Shift+Tab');
  await expect(run).toBeFocused();
  expect(await run.evaluate(exposed)).toBe(true);
});

for (const [width, height] of [
  [320, 150],
  [600, 280],
] as const) {
  test(`keeps Follow and Overview above expanded metrics at ${width} × ${height}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await openApp(page, query);
    await press(page, 'Address to Request');
    await page.getByRole('application').press('-');
    await waitIdle(page);
    await button(page, 'Performance and state').click();
    await expect(page.getByRole('region', { name: 'Renderer metrics' })).toBeVisible();
    const overview = button(page, 'Overview · Zoom in to read');
    const metrics = page.getByRole('region', { name: 'Renderer metrics' });
    const rect = (await overview.boundingBox())!;
    expect(rect.y + rect.height).toBeLessThan((await metrics.boundingBox())!.y);
    await overview.click();
    await centered(page, 'retryAddr');

    await button(page, 'Performance and state').click();
    const follow = button(page, 'Follow to Request');
    const address = (await follow.boundingBox())!;
    expect(address.y + address.height).toBeLessThan((await metrics.boundingBox())!.y);
    await expect(metrics.getByText('Backend')).toBeInViewport();
    await press(page, 'Controls');
    await button(page, 'Run benchmark').press('Tab');
    await expect(metrics).toBeFocused();
    await page.keyboard.press('End');
    await expect(metrics.getByText('p95 frame')).toBeInViewport();
    await follow.click();
    await centered(page, 'request');
  });
}

for (const preset of ['routed-plan', 'mermaid-flowchart', 'multi-footprint'] as const) {
  test(`retires the sheet and its listeners before opening ${preset}`, async ({ page }) => {
    await openApp(page, query);
    await press(page, 'Late');
    await press(page, 'End');
    const previous = await page.evaluateHandle(() => {
      const interaction = window.appTrace.engine!.interaction;
      interaction.setHover('end');
      interaction.subscribe(() => {
        throw new Error('Retired sheet listener');
      });
      return interaction;
    });
    await page.getByLabel('Scene preset').selectOption(preset);
    await waitIdle(page);
    expect(await previous.evaluate((old) => old === window.appTrace.engine!.interaction)).toBe(
      false,
    );
    expect(await frame(page)).toMatchObject({ selection: [], focusedId: null, hoveredId: null });
    await expect(page.getByRole('alert')).toHaveCount(0);
    if (preset === 'routed-plan') {
      await press(page, 'Done');
      expect(await frame(page)).toMatchObject({ selection: ['end'], focusedId: 'end' });
    }
  });
}

for (const restored of ['selection', 'focus', 'hover'] as const) {
  test(`drops ${restored} restored by a listener on the previous map`, async ({ page }) => {
    await openApp(page, 'scene=prisms-100&drawer=controls');
    await page.evaluate((restored) => {
      const interaction = window.appTrace.engine!.interaction;
      interaction.setHover('node-1');
      const stop = interaction.subscribe(() => {
        if (interaction.selection.length || interaction.focusedId || interaction.hoveredId) {
          return;
        }
        stop();
        if (restored === 'selection') {
          interaction.select('node-1');
        } else if (restored === 'focus') {
          interaction.setFocus('node-1');
        } else {
          interaction.setHover('node-1');
        }
        throw new Error('test observer');
      });
    }, restored);
    await page.getByLabel('Scene preset').selectOption('multi-footprint');
    await waitIdle(page);
    expect(await page.evaluate(() => window.appTrace.readTarget!('node-1'))).toBeTruthy();
    await expect(page.getByRole('alert')).toContainText('Notification failed. test observer');
    expect(await frame(page)).toMatchObject({ selection: [], focusedId: null, hoveredId: null });
  });
}

test('drops the interaction of an unrecognized sheet before switching presets', async ({
  page,
}) => {
  await openApp(page, query);
  await press(page, 'Late');
  await press(page, 'End');
  expect(await frame(page)).toMatchObject({ selection: ['end'], focusedId: 'end' });
  await page.evaluate(() => {
    const { engine, scene } = window.appTrace;
    const other = { ...scene!.diagram!, containerId: 'other' };
    const stop = engine!.interaction.subscribe(() => {
      stop();
      engine!.setScene(other);
    });
  });
  await button(page, 'Guarded').click();
  await expect(page.getByText('Diagram unavailable.')).toBeVisible();
  await expect(button(page, 'Run benchmark')).toBeDisabled();
  await page.getByRole('combobox', { name: 'Scene preset' }).selectOption('routed-plan');
  await waitIdle(page);
  await expect(button(page, 'Done')).toBeEnabled();
  expect(await frame(page)).toMatchObject({ selection: [], focusedId: null, hoveredId: null });
});

for (const [preset, phase, navigate] of [
  ['multi-footprint', 'clear', null],
  ['multi-footprint', 'withdraw', 'routed-plan'],
  ['multi-footprint', 'withdraw-throw', 'routed-plan'],
  ['multi-footprint', 'install', 'routed-plan'],
  ['multi-footprint', 'install', 'mermaid-flowchart'],
  ['multi-footprint', 'install', 'nested-graph'],
  ['progressive-mixed', 'install', null],
  ['progressive-mixed', 'install', 'routed-plan'],
  ['progressive-mixed', 'install', 'nested-graph'],
] as const) {
  const destination = navigate ?? preset;
  test(`reaches ${destination} after a subscriber intervenes during ${phase} on ${preset}`, async ({
    page,
  }) => {
    await openApp(page, 'scene=prisms-100&drawer=controls');
    const picker = page.getByRole('combobox', { name: 'Scene preset' });
    await page.evaluate(
      ({ phase, navigate }) => {
        window.appTrace.engine!.interaction.select('node-0');
        const { engine, readTarget } = window.appTrace;
        let next = navigate;
        const stop = engine!.interaction.subscribe(() => {
          if (phase !== 'clear' && readTarget!('node-0')) {
            return;
          }
          // Exercise a second failure on the queued map as well.
          if (next !== 'nested-graph') {
            stop();
          }
          if (phase === 'withdraw' || phase === 'withdraw-throw') {
            engine!.setScene(null);
          }
          if (next) {
            history.replaceState(null, '', '?scene=' + next + '&night=0&drawer=controls');
            next = null;
            window.dispatchEvent(new PopStateEvent('popstate'));
          }
          if (phase !== 'withdraw') {
            throw new Error('test observer');
          }
        });
      },
      { phase, navigate },
    );
    await picker.selectOption(preset);
    await expect(picker).toHaveValue(destination);
    if (navigate) {
      await expect(button(page, 'Light')).toHaveAttribute('aria-pressed', 'true');
    }
    if (destination === 'routed-plan' || destination === 'mermaid-flowchart') {
      await expect(button(page, 'Clear')).toBeEnabled();
      await expect(page.getByRole('alert')).toHaveCount(0);
    } else {
      if (destination === 'progressive-mixed') {
        await page.waitForFunction(() => window.appTrace.graph.at(-1)?.stage === 'ready');
      }
      await expect(page.getByRole('alert')).toContainText('Notification failed. test observer');
    }
    await waitIdle(page);
    const id = {
      'multi-footprint': 'node-1',
      'progressive-mixed': 'tower',
      'nested-graph': 'direct',
      'routed-plan': 'check',
      'mermaid-flowchart': 'A',
    }[destination];
    expect(await page.evaluate(() => window.appTrace.readTarget!('node-0'))).toBeNull();
    expect(await page.evaluate((id) => window.appTrace.readTarget!(id), id)).toBeTruthy();
    await picker.selectOption('drakon');
    await waitIdle(page);
    await expect(button(page, 'Before')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await press(page, 'Late');
    await expect(page.getByText('Visible map A', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => window.appTrace.readTarget!('request'))).toBeTruthy();
    await expect(page.locator('canvas')).toHaveCount(1);
  });
}

test('rejects a second snapshot with the same root during a preset switch', async ({ page }) => {
  const { layoutGraph, packScene } = await import('strategl/layout');
  const other = packScene(
    layoutGraph({
      containers: [{ id: 'root', parentId: null }],
      nodes: [{ id: 'other', containerId: 'root' }],
      edges: [],
      landmarks: [],
    }),
  );
  await openApp(page, 'scene=prisms-100&drawer=controls');
  const probe = await page.evaluateHandle((replacement) => {
    const observed = { replaced: false };
    const { engine, readTarget } = window.appTrace;
    const stop = engine!.interaction.subscribe(() => {
      if (readTarget!('tower')) {
        stop();
        engine!.setScene(replacement);
        observed.replaced = !!readTarget!('other');
      }
    });
    return observed;
  }, other);
  await page.getByLabel('Scene preset').selectOption('shared-corridors');
  expect(await probe.jsonValue()).toEqual({ replaced: true });
  await expect(page.getByRole('alert')).toContainText('Scene unavailable');
  await expect(page.getByRole('group', { name: 'Highlight edge' })).toHaveCount(0);
  expect(await page.evaluate(() => window.appTrace.readTarget!('root'))).toBeNull();
});

test('withdraws map actions when the requested scene was not installed', async ({ page }) => {
  await openApp(page, 'scene=prisms-100&drawer=controls');
  const picker = page.getByRole('combobox', { name: 'Scene preset' });
  await page.evaluate(() => {
    const { engine } = window.appTrace;
    const stop = engine!.interaction.subscribe(() => {
      stop();
      engine!.setScene(null);
    });
  });
  await picker.selectOption('multi-footprint');
  await expect(page.getByRole('alert')).toContainText('Scene unavailable');
  await expect(button(page, 'Run benchmark')).toBeDisabled();
  expect(await page.evaluate(() => window.appTrace.readTarget!('node-1'))).toBeNull();
  await button(page, 'Assets').click();
  await expect(
    page.getByText('Scene unavailable. Choose another preset in Controls.'),
  ).toBeVisible();
  await button(page, 'Controls').click();
  await picker.selectOption('drakon');
  await waitIdle(page);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await press(page, 'Late');
  await expect(page.getByText('Visible map A', { exact: true })).toBeVisible();
});
