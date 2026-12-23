import type { Page } from '@playwright/test';
import type { ScreenPoint } from 'strategl';
import type { Question } from '../src/question/state.js';
import { expect, frame, openApp, projection, test, waitIdle } from './app-fixture.js';

const key = 'strategl.workbench.shared-corridors.question';
const query = 'scene=shared-corridors&mode=plan&motion=reduce&drawer=controls';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const show = (page: Page) => page.getByRole('checkbox', { name: 'Show question' });
const lines = (page: Page) => page.getByRole('checkbox', { name: 'Show lines' });
const marker = (page: Page) => page.locator('.question-marker');
const saved = (page: Page) =>
  page.evaluate((key) => JSON.parse(localStorage.getItem(key)!) as Question, key);
const links = (page: Page) =>
  page
    .locator('.question-lines line')
    .evaluateAll((elements) => elements.map((line) => line.getAttribute('data-target')).sort());

// Fixed fixture centers and measured heights, independent of the host projection code.
const centers: Record<string, [number, number, number]> = {
  hall: [4, 26, 0.36],
  depot: [7, 26, 0.36],
  gate: [5, 23, 0.36],
  court: [5, 10, 0.36],
  tower: [10, 9.5, 3.98],
  block: [6, 5, 0.72],
  annex: [5, 14.5, 0.36],
};

async function center(page: Page) {
  const rect = (await marker(page).boundingBox())!;
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

async function drag(page: Page, from: ScreenPoint, to: ScreenPoint) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

async function enable(page: Page) {
  await openApp(page, query);
  await expect(show(page)).not.toBeChecked();
  await show(page).check();
  await expect(marker(page)).toBeVisible();
}

async function expectContextLoss(page: Page) {
  await page.waitForFunction(() => window.appTrace.losses > 0);
  expect(
    await page.evaluate(() => {
      const trace = window.appTrace;
      const gl = [...trace.contexts][0]!;
      gl.getError();
      const failed = trace.errors.filter((code) => code !== gl.CONTEXT_LOST_WEBGL);
      const losses = trace.losses;
      trace.errors.length = trace.losses = 0;
      return { losses, failed };
    }),
  ).toEqual({ losses: 1, failed: [] });
}

test('keeps one question across reload, presentation changes and both target actions', async ({
  page,
}, info) => {
  await enable(page);
  const initial = await frame(page);
  const { project } = projection(initial);
  const hall = project(4, 26);
  expect(await saved(page)).toMatchObject({ targets: [], placement: { kind: 'auto' } });
  await page.mouse.click(hall.x, hall.y);
  await waitIdle(page);
  expect((await saved(page)).targets).toEqual([]);
  await button(page, '+ hall').click();
  await button(page, '+ hall').click();
  expect((await saved(page)).targets).toEqual(['hall']);
  await button(page, 'Box select').click();
  await drag(page, project(11, 11), project(4, 8));
  expect((await saved(page)).targets).toEqual(['court', 'tower']);
  await lines(page).check();
  await expect.poll(() => links(page)).toEqual(['court', 'tower']);
  await page.screenshot({ path: info.outputPath('links.png') });
  const from = await center(page);
  await drag(page, { x: from.x + 4, y: from.y + 6 }, { x: 324, y: 226 });
  expect(await center(page)).toEqual({ x: 320, y: 220 });
  expect((await frame(page)).origin).toEqual(initial.origin);
  expect((await frame(page)).selection).toEqual(['hall']);
  const before = await saved(page);
  if (before.placement.kind !== 'map') {
    throw new Error('Expected the committed drag position');
  }
  await button(page, 'Icon').click();
  await button(page, 'Check deadlines · Details').click();
  await expect(page.getByRole('dialog')).toContainText('court, tower');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await page
    .getByRole('group', { name: 'Projection' })
    .getByRole('button', { name: 'Isometric' })
    .click();
  await page
    .getByRole('group', { name: 'Orientation' })
    .getByRole('button', { name: 'Isometric' })
    .click();
  await button(page, 'Column').click();
  await button(page, 'External link ↗').click();
  await waitIdle(page);
  await page.screenshot({ path: info.outputPath('column.png') });
  const after = await saved(page);
  expect(after).toEqual({
    ...before,
    orientation: 'isometric',
    size: 'icon',
    action: 'external',
    column: true,
  });
  await page.reload();
  await waitIdle(page);
  await expect(show(page)).toBeChecked();
  await expect(lines(page)).not.toBeChecked();
  await expect(marker(page)).toHaveCount(1);
  await expect(page.locator('.question-column')).toBeVisible();
  await button(page, 'Close panel').click();
  const link = page.getByRole('link', { name: /Open documentation/ });
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  const url = 'https://github.com/docouno/StrateGL/blob/main/docs/workbench.md';
  await page.context().route(url, (route) => route.fulfill({ body: 'Documentation' }));
  const [popup] = await Promise.all([page.waitForEvent('popup'), link.click()]);
  await expect(popup).toHaveURL(url);
  await popup.close();
  await button(page, 'Controls').click();
  await button(page, 'Return').click();
  expect(await saved(page)).toEqual({ ...after, column: false });
  const anchor = projection(await frame(page)).project(before.placement.u, before.placement.v);
  const restored = await center(page);
  expect(Math.hypot(anchor.x - restored.x, anchor.y - restored.y)).toBeLessThan(1);
  await button(page, 'Auto').click();
  await button(page, 'Focus tower').click();
  await expect(page.getByRole('application')).toBeFocused();
  await expect(page.locator('.question-message')).toHaveText('Focused tower.');
  await button(page, 'Focus court').press('Enter');
  await expect(page.locator('.question-message')).toHaveText('Focused court.');
  await waitIdle(page);
  expect((await frame(page)).focusedId).toBe('court');
  expect((await saved(page)).targets).toEqual(['court', 'tower']);
  await show(page).uncheck();
  await expect(marker(page)).toHaveCount(0);
  await show(page).check();
  await expect(lines(page)).not.toBeChecked();
  await button(page, 'Clear').click();
  expect((await saved(page)).targets).toEqual([]);
});

test('accepts only explicit edits and commits once after a successful release', async ({
  page,
}) => {
  await enable(page);
  const writes = await page.evaluateHandle((key) => {
    const log: string[] = [];
    const write = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem')!
      .value as Storage['setItem'];
    Storage.prototype.setItem = function (name, value) {
      if (name === key) {
        log.push(value);
      }
      write.call(this, name, value);
    };
    return log;
  }, key);
  const initial = await frame(page);
  const { project } = projection(initial);
  const p = project(4, 26);
  await button(page, 'Place').click();
  await page.mouse.click(p.x, p.y);
  expect((await saved(page)).targets).toEqual([]);
  expect((await frame(page)).selection).toEqual([]);
  expect(await writes.jsonValue()).toHaveLength(1);
  await button(page, 'Auto').click();
  await page.mouse.click(p.x, p.y);
  await waitIdle(page);
  await button(page, '+ hall').click();
  await button(page, '+ hall').click();
  await page.mouse.click(696, 236);
  await waitIdle(page);
  await expect(button(page, '+ tower')).toBeEnabled();
  expect((await saved(page)).targets).toEqual(['hall']);
  await button(page, 'Box select').click();
  await drag(page, project(3, 8), project(4, 9));
  await expect(page.locator('.question-message')).toContainText('No visible centers');
  expect((await saved(page)).targets).toEqual(['hall']);
  expect(await writes.jsonValue()).toHaveLength(3);
  const original = await saved(page);
  const handle = await center(page);
  await marker(page).click();
  for (const interrupt of ['Escape', 'capture', 'blur', 'outside', 'cancel']) {
    await page.mouse.move(handle.x, handle.y);
    await page.mouse.down();
    await page.mouse.move(451, 248);
    const at = await center(page);
    expect(Math.hypot(at.x - 451, at.y - 248), interrupt).toBeLessThan(0.1);
    if (interrupt === 'Escape') {
      await page.keyboard.press('Escape');
    }
    if (interrupt === 'capture') {
      await marker(page).evaluate((node) => node.releasePointerCapture(1));
    }
    if (interrupt === 'blur') {
      await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    }
    if (interrupt === 'outside') {
      await page.mouse.move(-3, -8);
    }
    if (interrupt === 'cancel') {
      await marker(page).dispatchEvent('pointercancel', { pointerId: 1 });
    }
    await page.mouse.up();
    expect(await center(page), interrupt).toEqual(handle);
    expect(await saved(page)).toEqual(original);
  }
  await button(page, 'Box select').click();
  await page.mouse.move(490, 90);
  await page.mouse.down();
  await page.mouse.move(725, 285);
  await expect(page.locator('.question-box')).toBeVisible();
  await page.keyboard.down('Escape');
  await page.keyboard.down('Escape');
  await page.keyboard.up('Escape');
  await page.mouse.up();
  await expect(page.locator('.question-field')).not.toBeVisible();
  await expect(button(page, 'Close panel')).toBeVisible();
  expect(await writes.jsonValue()).toHaveLength(3);
  await waitIdle(page);
  expect(await frame(page)).toMatchObject({ origin: initial.origin, selection: ['tower'] });
  await drag(page, { x: 450, y: 200 }, { x: 505, y: 230 });
  await waitIdle(page);
  expect((await frame(page)).origin.x).toBeGreaterThan(initial.origin.x + 40);
  expect(await saved(page)).toEqual(original);
});

test('rejects stale targets and leaves a hidden selection linked when detail changes', async ({
  page,
}) => {
  await enable(page);
  await button(page, 'Box select').click();
  await drag(page, { x: 490, y: 80 }, { x: 790, y: 655 });
  const all = ['annex', 'block', 'court', 'depot', 'gate', 'hall', 'tower'];
  expect((await saved(page)).targets).toEqual(all);
  await lines(page).check();
  await page.mouse.click(562, 606);
  await waitIdle(page);
  await expect(button(page, '+ hall')).toBeEnabled();
  await page.evaluate(() =>
    window.appTrace.engine!.flyTo({ centerU: 4, centerV: 26, zoom: 2.4 }, 0),
  );
  await waitIdle(page);
  expect((await frame(page)).stats.detail).toBe('summary');
  await expect(button(page, '+ Selected')).toBeDisabled();
  const active = await links(page);
  expect(active).toContain('tower');
  expect(active).not.toContain('hall');
  await page.mouse.click(640, 360);
  await waitIdle(page);
  expect((await frame(page)).selection).toEqual(['map/1/lower']);
  await button(page, 'Focus hall').press('Space');
  await expect(page.locator('.question-message')).toHaveText('Focused hall.');
  await waitIdle(page);
  expect(await links(page)).toContain('hall');
  const current = await frame(page);
  const surface = page.getByRole('application');
  const label = () =>
    surface.evaluate((el) =>
      document
        .getElementById(el.getAttribute('aria-activedescendant')!)
        ?.getAttribute('aria-label'),
    );
  expect(await label()).toContain('hall');
  expect(current).toMatchObject({ selection: ['map/1/lower'], focusedId: 'hall' });
  await button(page, 'Focus hall').click();
  await expect(surface).toBeFocused();
  expect(await label()).toContain('hall');
  expect((await saved(page)).targets).toEqual(all);
  await button(page, 'Center').click();
  await button(page, 'Focus hall').click();
  await expect(surface).toBeFocused();
  await expect(marker(page)).not.toBeVisible();
  await button(page, 'Auto').click();
  await expect(marker(page)).toBeVisible();
});

test('does not steal focus after another command or a subscriber veto', async ({ page }) => {
  await enable(page);
  await button(page, 'Box select').click();
  await drag(page, { x: 490, y: 80 }, { x: 790, y: 655 });
  const hall = button(page, 'Focus hall');
  await hall.evaluate((el: HTMLButtonElement) => {
    el.focus();
    el.click();
    el.blur();
  });
  await waitIdle(page);
  await expect(page.getByRole('application')).not.toBeFocused();
  expect((await frame(page)).focusedId).toBeNull();
  await page.evaluate(() => window.appTrace.engine!.panBy(10, 0));
  await waitIdle(page);
  await hall.evaluate((el: HTMLButtonElement) => {
    el.click();
    document.querySelector<HTMLElement>('.panel nav button')!.focus();
  });
  await waitIdle(page);
  await expect(button(page, 'Assets')).toBeFocused();
  expect((await frame(page)).focusedId).toBeNull();
  await page.evaluate(() => {
    const { interaction } = window.appTrace.engine!;
    const stop = interaction.subscribe(() => {
      if (interaction.focusedId === 'hall') {
        stop();
        interaction.setFocus(null);
      }
    });
  });
  await hall.click();
  await waitIdle(page);
  await expect(page.locator('.question-message')).toContainText('Cannot focus');
  expect((await frame(page)).focusedId).toBeNull();
  await hall.evaluate((el: HTMLButtonElement) => {
    el.click();
    document.querySelector<HTMLButtonElement>('[aria-label="Focus tower"]')!.click();
  });
  await waitIdle(page);
  expect((await frame(page)).focusedId).toBe('tower');
  await hall.evaluate((el: HTMLButtonElement) => {
    el.addEventListener(
      'blur',
      () => document.querySelector<HTMLButtonElement>('[aria-label="Focus depot"]')!.click(),
      { once: true },
    );
    el.focus();
    el.click();
  });
  await waitIdle(page);
  await expect(page.locator('.question-message')).toHaveText('Focused depot.');
  expect((await frame(page)).focusedId).toBe('depot');
  await hall.evaluate((el: HTMLButtonElement) => {
    el.click();
    for (const scene of ['prisms-100', 'shared-corridors']) {
      history.pushState(null, '', '?scene=' + scene + '&mode=plan&drawer=controls');
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  });
  await waitIdle(page);
  await expect(marker(page)).toBeVisible();
  expect((await frame(page)).focusedId).toBeNull();
  await expect(lines(page)).not.toBeChecked();
});

test('can continue in memory after denied storage and reject malformed reloads', async ({
  page,
}) => {
  await page.addInitScript((key) => localStorage.setItem(key, '{"enabled":true}'), key);
  await openApp(page, query);
  await expect(page.getByRole('alert')).toContainText('Invalid saved question');
  await expect(show(page)).not.toBeChecked();
  expect(await saved(page)).toEqual({ enabled: true });
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new Error('Full');
    };
  });
  await show(page).check();
  await expect(page.getByRole('alert')).toContainText('lost on reload');
  await button(page, 'Close panel').click();
  await drag(page, await center(page), { x: 312, y: 380 });
  await expect(page.locator('.question-message')).toContainText('Placed on the map');
  await expect(page.getByRole('alert')).toContainText('lost on reload');
  await button(page, 'Controls').click();
  await button(page, 'Column').click();
  await page.getByLabel('Scene preset').selectOption('prisms-100');
  await waitIdle(page);
  await expect(marker(page)).toHaveCount(0);
  await page.getByLabel('Scene preset').selectOption('shared-corridors');
  await waitIdle(page);
  await expect(page.locator('.question-column')).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('lost on reload');
  expect(await saved(page)).toEqual({ enabled: true });
});

async function touches(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
  const touch = (
    type: 'touchStart' | 'touchEnd' | 'touchMove' | 'touchCancel',
    ...points: ScreenPoint[]
  ) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: points.map((p, id) => ({ id: id + 1, ...p })),
    });
  return { touch, cdp };
}

test('rejects the interrupting pointer click but accepts the next independent command', async ({
  page,
}) => {
  await enable(page);
  await button(page, 'Box select').click();
  await drag(page, { x: 480, y: 76 }, { x: 780, y: 650 });
  const at = await center(page);
  const { touch, cdp } = await touches(page);
  try {
    const linked = await saved(page);
    expect(linked.targets).toHaveLength(7);
    const clear = button(page, 'Clear');
    await clear.scrollIntoViewIfNeeded();
    const bounds = (await clear.boundingBox())!;
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(440, 205);
    await touch('touchStart', {
      x: bounds.x + bounds.width / 2,
      y: bounds.y + bounds.height / 2,
    });
    await touch('touchEnd');
    await page.mouse.up();
    await waitIdle(page);
    expect(await saved(page)).toEqual(linked);

    await touch('touchStart', at);
    await touch('touchMove', { x: 440, y: 205 });
    await clear.click();
    await touch('touchEnd');
    expect(await saved(page)).toEqual(linked);
    await clear.press('Enter');
    expect((await saved(page)).targets).toEqual([]);
    await button(page, 'Column').click();
    expect((await saved(page)).column).toBe(true);
  } finally {
    await cdp.detach();
  }
});

test('keeps touch capture exclusive and returns the map to one-finger navigation', async ({
  page,
}) => {
  await enable(page);
  const { touch, cdp } = await touches(page);
  try {
    const initial = await frame(page);
    const handle = await center(page);
    const at = { x: 355, y: 360 };
    await touch('touchStart', handle);
    await touch('touchMove', at);
    await touch('touchEnd');
    expect(await center(page)).toEqual(at);
    const moved = await saved(page);
    for (const cancel of [true, false]) {
      await touch('touchStart', at);
      const next = { x: 480, y: 380 };
      await touch('touchMove', next);
      expect(await center(page)).toEqual(next);
      if (cancel) {
        await touch('touchCancel');
      } else {
        await touch('touchStart', next, { x: 540, y: 420 });
        await touch('touchMove', { x: 490, y: 380 }, { x: 665, y: 475 });
        await touch('touchEnd');
      }
      expect(await saved(page)).toEqual(moved);
      expect(await center(page)).toEqual(at);
    }
    await button(page, 'Box select').click();
    await touch('touchStart', { x: 490, y: 80 });
    await touch('touchMove', { x: 780, y: 258 });
    await touch('touchEnd');
    await waitIdle(page);
    expect((await saved(page)).targets).toEqual(['block', 'court', 'tower']);
    expect(await frame(page)).toMatchObject({
      selection: [],
      origin: initial.origin,
      unit: initial.unit,
    });
    await touch('touchStart', { x: 500, y: 500 });
    await touch('touchMove', { x: 550, y: 520 });
    await touch('touchEnd');
    await waitIdle(page);
    expect((await frame(page)).origin.x).toBeGreaterThan(initial.origin.x + 35);
  } finally {
    await cdp.detach();
  }
});

test('matches a full scan of the displayed centers in both projections', async ({ page }) => {
  await enable(page);
  for (const mode of ['plan', 'isometric'] as const) {
    await page.evaluate((mode) => {
      const engine = window.appTrace.engine!;
      engine.setViewMode(mode);
      engine.flyTo({ centerU: 7.5, centerV: 15, zoom: mode === 'plan' ? 20 : 36 }, 0);
    }, mode);
    await waitIdle(page);
    const { project } = projection(await frame(page));
    const points = Object.entries(centers).map(([id, coords]) => ({ id, ...project(...coords) }));
    const visible = await page.evaluate((points) => {
      const engine = window.appTrace.engine!;
      const { frameId } = engine.getPresentedCamera()!;
      return points.filter(({ id, x, y }) => {
        const hit = engine.pickPresented(frameId, x, y);
        return hit?.kind === 'node' && hit.id === id;
      });
    }, points);
    expect(visible.some((p) => p.id === 'block')).toBe(mode === 'plan');
    expect(visible.some((p) => p.id === 'hall')).toBe(true);
    for (const [x, y] of [
      [250, 100],
      [500, 122],
      [575, 213],
      [603, 255],
    ] as const) {
      const expected = visible
        .filter((p) => p.x >= x && p.y >= y && p.x <= 880 && p.y <= 670)
        .map((p) => p.id)
        .sort();
      if ((await saved(page)).targets.length) {
        await button(page, 'Clear').click();
      }
      await button(page, 'Box select').click();
      await drag(page, { x: 880, y: 670 }, { x, y });
      expect((await saved(page)).targets).toEqual(expected);
    }
  }
});

test('updates the displayed endpoints on every frame, including an exact blend tie', async ({
  page,
}) => {
  await openApp(page, query.replace('motion=reduce', 'motion=allow'));
  await show(page).check();
  await button(page, 'Box select').click();
  await drag(page, { x: 490, y: 80 }, { x: 790, y: 655 });
  await lines(page).check();
  await waitIdle(page);
  const samples = await page.evaluate(() => {
    const { engine } = window.appTrace;
    const e = engine!;
    let time = Math.ceil(performance.now());
    const now = performance.now.bind(performance);
    const request = window.requestAnimationFrame.bind(window);
    const queue: FrameRequestCallback[] = [];
    window.requestAnimationFrame = (callback) => queue.push(callback);
    performance.now = () => time;
    const measure = () => {
      const frame = window.appTrace.frames.at(-1)!;
      const from = document.querySelector('.question-marker')!.getBoundingClientRect();
      const links = Array.from(
        document.querySelectorAll<SVGLineElement>('.question-lines line'),
        (el) => ({
          id: el.dataset.target!,
          x: el.x2.baseVal.value,
          y: el.y2.baseVal.value,
          error: Math.hypot(
            el.x1.baseVal.value - from.left - from.width / 2,
            el.y1.baseVal.value - from.top - from.height / 2,
          ),
        }),
      );
      return { frame, links };
    };
    const frames = [measure()];
    function step(ms = 0) {
      time += ms;
      for (const callback of queue.splice(0)) {
        callback(time);
      }
      frames.push(measure());
    }
    try {
      e.panBy(44, -29);
      frames.push(measure());
      step();
      e.flyTo({ centerU: 4, centerV: 26, zoom: 2.4 }, 0);
      step();
      step(45);
      step(45);
      step(1);
      step(89);
      e.flyTo({ centerU: 7.5, centerV: 15, zoom: 20 }, 0);
      step();
      step(180);
      e.setViewMode('isometric');
      step();
      step(180);
      e.panBy(-25, 40);
      step();
    } finally {
      performance.now = now;
      window.requestAnimationFrame = request;
      for (const callback of queue) {
        request(callback);
      }
    }
    return frames;
  });
  expect(samples[0]).toEqual(samples[1]);
  expect(samples[2]!.frame.origin.x).toBeCloseTo(samples[0]!.frame.origin.x + 44);
  const tie = samples.find((sample) => sample.frame.stats.detailTransition?.weightB === 0.5);
  expect(tie?.frame.stats.detailTransition?.active).toBe('a');
  expect(tie?.links.map((p) => p.id)).toContain('hall');
  expect(samples.some((sample) => sample.frame.stats.detailTransition?.active === 'b')).toBe(true);
  for (const { frame, links } of samples) {
    const overview = frame.stats.detail === 'summary';
    const ids = links.map((p) => p.id);
    expect(ids).toContain('tower');
    expect(ids.includes('hall')).toBe(!overview);
    if (frame.stats.viewMode === 'isometric') {
      expect(ids).not.toContain('block');
    }
    for (const point of links) {
      const target = projection(frame).project(...centers[point.id]!);
      expect(point.error).toBeLessThan(1);
      expect(
        Math.hypot(point.x - target.x, point.y - target.y),
        point.id + ' on frame ' + frame.stats.frameId,
      ).toBeLessThan(1);
    }
  }
  expect(samples.at(-1)!.frame.stats.viewMode).toBe('isometric');
});

test('maps CSS transforms both ways and keeps previews and lost frames out of the hit set', async ({
  page,
}) => {
  await enable(page);
  await page.evaluate(() => {
    Object.assign(document.querySelector<HTMLElement>('.graph-host')!.style, {
      inset: '30px auto auto 41px',
      width: '1135.5px',
      height: '666.25px',
      transform: 'scale(0.74,0.86)',
      transformOrigin: '0 0',
    });
  });
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine!.getPresentedCamera()?.widthCss))
    .toBeCloseTo(1135.5);
  await waitIdle(page);
  const rect = (await page.getByRole('application').boundingBox())!;
  const toClient = ({ x, y }: ScreenPoint) => ({ x: rect.x + x * 0.74, y: rect.y + y * 0.86 });
  const project = projection(await frame(page)).project;
  const hall = toClient(project(4, 26));
  await button(page, 'Box select').click();
  await drag(page, toClient(project(3, 25)), toClient(project(5.5, 27)));
  await lines(page).check();
  expect(await links(page)).toEqual(['hall']);
  await drag(page, await center(page), { x: 251, y: 210 });
  const moved = await center(page);
  expect(Math.hypot(moved.x - 251, moved.y - 210)).toBeLessThan(1);
  const ends = await page.locator('.question-lines line').evaluate((node: SVGLineElement) => {
    const matrix = node.getScreenCTM()!;
    return [
      new DOMPoint(node.x1.baseVal.value, node.y1.baseVal.value),
      new DOMPoint(node.x2.baseVal.value, node.y2.baseVal.value),
    ].map((point) => {
      const { x, y } = point.matrixTransform(matrix);
      return { x, y };
    });
  });
  for (const [i, p] of [moved, hall].entries()) {
    expect(Math.hypot(p.x - ends[i]!.x, p.y - ends[i]!.y)).toBeLessThan(1);
  }
  await page.evaluate(
    ({ x, y }) => {
      const e = window.appTrace.engine!;
      e.setPreviews([
        {
          mode: 'plan',
          key: 'test',
          specimenId: e.specimens[0]!.id,
          rectCss: { x: x - 40, y: y - 40, width: 80, height: 80 },
        },
      ]);
    },
    project(4, 26),
  );
  await waitIdle(page);
  expect(await links(page)).toEqual([]);
  await page.evaluate(() => window.appTrace.engine!.setPreviews([]));
  await waitIdle(page);
  expect(await links(page)).toEqual(['hall']);
  const ext = await page.evaluateHandle(() =>
    [...window.appTrace.contexts][0]!.getExtension('WEBGL_lose_context')!,
  );
  await ext.evaluate((gl) => gl.loseContext());
  await expect(marker(page)).not.toBeVisible();
  expect(await links(page)).toEqual([]);
  await expect(button(page, 'Focus hall')).toBeDisabled();
  await ext.evaluate((gl) => gl.restoreContext());
  await expect(marker(page)).toBeVisible();
  await expect.poll(() => links(page)).toEqual(['hall']);
  await expectContextLoss(page);
  await waitIdle(page);
  await page.evaluate(() => window.appTrace.engine!.panBy(-350, 0));
  await waitIdle(page);
  await expect(marker(page)).not.toBeVisible();
  expect(await links(page)).toEqual([]);
  await button(page, 'Auto').click();
  await expect(marker(page)).toBeVisible();
  expect(await links(page)).toEqual(['hall']);
});

test('keeps links aligned through host transforms and a withdrawn resize without a new frame', async ({
  page,
}) => {
  await enable(page);
  const hall = projection(await frame(page)).project(4, 26);
  await page.mouse.click(hall.x, hall.y);
  await waitIdle(page);
  await button(page, '+ hall').click();
  await lines(page).check();
  await button(page, 'Center').click();
  const initial = await frame(page);
  const host = page.locator('.graph-host');
  await host.evaluate((el: HTMLElement) => {
    el.style.transform = 'translate(-46px, 30px) scale(0.7, 0.8)';
  });
  const rect = (await page.getByRole('application').boundingBox())!;
  const pin = await center(page);
  expect(pin.x).toBeCloseTo(594, 1);
  expect(pin.y).toBeCloseTo(390, 1);
  const end = await page.locator('.question-lines line').evaluate((el: SVGLineElement) => {
    const point = el.getPointAtLength(el.getTotalLength()).matrixTransform(el.getScreenCTM()!);
    return { x: point.x, y: point.y };
  });
  expect(end.x).toBeCloseTo(rect.x + hall.x * 0.7, 1);
  expect(end.y).toBeCloseTo(rect.y + hall.y * 0.8, 1);
  async function withdrawResize() {
    const unavailable = await host.evaluate((el: HTMLElement) => {
      el.style.right = '90px';
      const view = window.appTrace.engine!.getPresentedCamera();
      document.querySelector<HTMLButtonElement>('[aria-label="Focus hall"]')!.click();
      el.style.right = '';
      return view;
    });
    expect(unavailable).toBeNull();
    await expect(button(page, 'Focus hall')).toBeEnabled();
    await waitIdle(page);
    expect((await frame(page)).focusedId).toBeNull();
  }
  await withdrawResize();
  await expect(page.locator('.question-lines line')).toBeVisible();
  expect((await frame(page)).stats.frameId).toBe(initial.stats.frameId);

  // An offscreen marker cannot signal recovery through its own size.
  await page.evaluate(() => window.appTrace.engine!.panBy(1500, 0));
  await waitIdle(page);
  await expect(marker(page)).not.toBeVisible();
  const outside = await frame(page);
  await withdrawResize();
  expect((await frame(page)).stats.frameId).toBe(outside.stats.frameId);
});

test('withdraws the field across import cancellation and restores it after a benchmark visit', async ({
  page,
}) => {
  await enable(page);
  await button(page, 'Box select').click();
  await drag(page, { x: 490, y: 80 }, { x: 790, y: 655 });
  await lines(page).check();
  const before = await saved(page);
  const run = button(page, 'Run benchmark');
  const id = (await frame(page)).stats.frameId;
  expect(
    await run.evaluate((button: HTMLButtonElement) => {
      button.click();
      const hidden = !document.querySelector('.question-layer');
      document.querySelector<HTMLButtonElement>('.run-state button')!.click();
      return hidden;
    }),
  ).toBe(true);
  await expect(marker(page)).toBeVisible();
  expect((await frame(page)).stats.frameId).toBe(id);
  await expect(lines(page)).not.toBeChecked();
  await run.evaluate((button: HTMLButtonElement) => {
    button.click();
    document.hasFocus = () => false;
  });
  await expect(page.getByText(/Benchmark tab is not active/)).toBeVisible();
  await page.evaluate(() => Reflect.deleteProperty(document, 'hasFocus'));
  await waitIdle(page);
  await expect(marker(page)).toBeVisible();
  await run.click();
  await page.waitForFunction(() => window.appTrace.frames.at(-1)!.stats.visibleInstances === 101);
  await expect(marker(page)).toHaveCount(0);
  await button(page, 'Cancel benchmark').click();
  await waitIdle(page);
  await expect(marker(page)).toBeVisible();
  await expect(lines(page)).not.toBeChecked();
  expect(await saved(page)).toEqual(before);
  await lines(page).check();
  expect(await links(page)).toEqual(before.targets);
});

test('allows keyboard placement and accessible focus under a narrow drawer', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 360, height: 720 });
  await enable(page);
  const surface = page.getByRole('application');
  await button(page, 'Close panel').click();
  await surface.press('Home');
  await surface.press(']');
  await surface.press(']');
  await surface.press('Enter');
  await waitIdle(page);
  const [id] = (await frame(page)).selection;
  expect(id).toBe('block');
  await surface.press('ArrowRight');
  await waitIdle(page);
  await button(page, 'Controls').press('Enter');
  await button(page, '+ block').press('Enter');
  await button(page, 'Center').press('Space');
  const status = await page.locator('.question-message').boundingBox();
  const scroll = await page.locator('.controls-scroll').boundingBox();
  expect(status!.y).toBeGreaterThanOrEqual(scroll!.y + scroll!.height);
  await button(page, 'Close panel').press('Enter');
  expect(await center(page)).toEqual({ x: 180, y: 360 });
  await button(page, 'Controls').press('Enter');
  await button(page, 'Focus block').press('Enter');
  await expect(surface).toBeFocused();
  await expect(page.locator('.question-message')).toHaveText('Focused block.');
  await expect(button(page, 'Controls')).toHaveAttribute('aria-expanded', 'false');
  await expect(surface).toHaveAttribute('aria-activedescendant', /.+/);
  await button(page, 'Controls').click();
  await button(page, 'Column').click();
  await button(page, 'Focus block').press('Enter');
  await expect(surface).toBeFocused();
  await expect(page.locator('.question-column')).not.toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.locator('.question-column')).toBeVisible();
  await button(page, 'Controls').click();
  await button(page, 'Auto').click();
  await button(page, 'Place').click();
  await expect(button(page, 'Controls')).toHaveAttribute('aria-expanded', 'false');
  await page.mouse.click(100, 300);
  expect(await center(page)).toEqual({ x: 100, y: 300 });
  await page.screenshot({ path: info.outputPath('narrow.png') });
  expect((await saved(page)).targets).toEqual(['block']);
});

test('cancels the box when a camera move precedes release, the surface resizes or the scene changes', async ({
  page,
}) => {
  await page.addInitScript(() => {
    // Queue a camera move before the field receives the first release.
    function pan(event: PointerEvent) {
      if (event.target instanceof Element && event.target.matches('.question-field')) {
        window.removeEventListener('pointerup', pan, true);
        window.appTrace.engine!.panBy(20, 0);
      }
    }
    window.addEventListener('pointerup', pan, true);
  });
  await enable(page);
  const before = await saved(page);
  const initial = await frame(page);
  for (const reason of ['pan', 'resize', 'scene']) {
    await button(page, 'Box select').click();
    await page.mouse.move(350, 120);
    await page.mouse.down();
    await page.mouse.move(780, 600);
    await expect(page.locator('.question-box')).toBeVisible();
    if (reason === 'resize') {
      await page.setViewportSize({ width: 1150, height: 700 });
    } else if (reason === 'scene') {
      await page.getByLabel('Scene preset').selectOption('nested-graph');
    }
    await page.mouse.up();
    await waitIdle(page);
    if (reason === 'pan') {
      expect((await frame(page)).origin.x).toBeCloseTo(initial.origin.x + 20);
    }
    await expect(page.locator('.question-field')).not.toBeVisible();
    expect(await saved(page)).toEqual(before);
    expect((await frame(page)).selection).toEqual([]);
  }
});

test('cancels pending placement and selection on a change of coordinates', async ({ page }) => {
  await enable(page);
  const before = await saved(page);
  const handle = await center(page);
  await page.mouse.move(handle.x, handle.y);
  await page.mouse.down();
  await page.locator('.graph-host').evaluate((host: HTMLElement) => {
    host.style.transform = 'translate(20px, 20px)';
  });
  await page.mouse.up();
  expect(await saved(page)).toEqual(before);
  await button(page, 'Box select').click();
  await page.setViewportSize({ width: 1100, height: 690 });
  await waitIdle(page);
  await expect(page.locator('.question-field')).toBeHidden();
  await expect(page.locator('.question-message')).not.toContainText('Drag a box');
  await button(page, 'Place').click();
  await page
    .getByRole('group', { name: 'Projection' })
    .getByRole('button', { name: 'Isometric' })
    .click();
  await waitIdle(page);
  await expect(page.locator('.question-field')).toBeHidden();
  await page.mouse.click(512, 345);
  expect(await saved(page)).toEqual(before);
});

test('cancels a box on same-scene history and withdraws input without another frame', async ({
  page,
}) => {
  await enable(page);
  const hall = projection(await frame(page)).project(4, 26);
  await page.mouse.click(hall.x, hall.y);
  await button(page, '+ hall').click();
  await lines(page).check();
  await expect.poll(() => links(page)).toEqual(['hall']);
  await page.evaluate(() => history.pushState(null, '', '#other'));
  await button(page, 'Box select').click();
  await page.mouse.move(485, 80);
  await page.mouse.down();
  await page.mouse.move(795, 630);
  await expect(page.locator('.question-box')).toBeVisible();
  await page.goBack();
  await page.mouse.up();
  await expect(page.locator('.question-field')).toBeHidden();
  expect((await saved(page)).targets).toEqual(['hall']);

  await button(page, 'Box select').click();
  await expect(page.locator('.question-field')).toBeVisible();
  await page.evaluate(() => window.appTrace.engine!.setScene(null));
  await expect(page.locator('.question-layer')).toBeHidden();
  await expect(button(page, 'Focus hall')).toBeDisabled();
  expect(await links(page)).toEqual([]);
  await show(page).uncheck();
  await show(page).check();
  await expect(button(page, 'Box select')).toBeDisabled();
  await expect(marker(page)).toBeHidden();
});

test('removes the question switch on terminal disposal', async ({ page }) => {
  await openApp(page, query);
  await expect(show(page)).not.toBeChecked();
  await page.evaluate(() => window.appTrace.engine!.dispose());
  await expectContextLoss(page);
  await expect(show(page)).toHaveCount(0);
  await expect(page.getByRole('main')).toBeVisible();
});

test('checks the live destination and accessible item after synchronous focus listeners', async ({
  page,
}) => {
  await enable(page);
  await button(page, 'Box select').click();
  await drag(page, { x: 490, y: 80 }, { x: 790, y: 655 });
  await page.evaluate(() => {
    const e = window.appTrace.engine!;
    const stop = e.interaction.subscribe(() => {
      if (e.interaction.focusedId === 'hall') {
        stop();
        e.panBy(50, 0);
      }
    });
  });
  const surface = page.getByRole('application');
  await button(page, 'Focus hall').click();
  await expect(page.locator('.question-message')).toContainText('Cannot focus');
  await expect(surface).not.toBeFocused();
  for (const change of ['aria-hidden', 'hidden', 'inert', 'visibility', 'other']) {
    await surface.evaluate((element, change) => {
      element.addEventListener(
        'focus',
        () => {
          const active = document.getElementById(element.getAttribute('aria-activedescendant')!)!;
          if (change === 'visibility') {
            active.style.visibility = 'hidden';
          } else if (change === 'other') {
            const other = active.cloneNode() as HTMLElement;
            other.id = 'other';
            other.setAttribute('aria-label', 'Node depot');
            active.after(other);
            element.setAttribute('aria-activedescendant', other.id);
          } else {
            active.setAttribute(change, 'true');
          }
        },
        { once: true },
      );
    }, change);
    await button(page, 'Focus tower').click();
    await waitIdle(page);
    await expect(surface).toBeFocused();
    expect(await page.locator('.question-message').textContent(), change).toContain(
      'Cannot focus tower',
    );
    await surface.evaluate((element, change) => {
      const active = document.getElementById(element.getAttribute('aria-activedescendant')!)!;
      active.style.visibility = '';
      active.removeAttribute(change);
    }, change);
  }
});

test('reveals an offset map and honors a focus veto while the drawer closes', async ({ page }) => {
  await enable(page);
  await button(page, 'Box select').click();
  await drag(page, { x: 490, y: 80 }, { x: 790, y: 655 });
  await page.locator('.graph-host').evaluate((host: HTMLElement) => {
    Object.assign(host.style, { width: '500px', height: '600px', inset: '80px auto auto 730px' });
  });
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine!.getPresentedCamera()?.widthCss))
    .toBe(500);
  const surface = page.getByRole('application');
  await button(page, 'Focus hall').press('Enter');
  await waitIdle(page);
  await expect(surface).toBeFocused();
  expect(await page.evaluate(() => !!document.elementFromPoint(980, 380)?.closest('aside'))).toBe(
    false,
  );
  await button(page, 'Controls').click();
  const tower = button(page, 'Focus tower');
  await tower.evaluate((el) => {
    el.addEventListener('blur', () => window.appTrace.engine!.interaction.setFocus(null), {
      once: true,
    });
  });
  await tower.press('Enter');
  await waitIdle(page);
  await expect(page.locator('.question-message')).toContainText('Cannot focus tower');
  await expect(surface).not.toBeFocused();
  expect((await frame(page)).focusedId).toBeNull();
});
