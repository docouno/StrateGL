import type { Page } from '@playwright/test';
import { expect, frame, openApp, test, waitIdle } from './app-fixture.js';
import {
  allNodesBox,
  button,
  center,
  drag,
  enable,
  lines,
  links,
  marker,
  nodeCenter,
  query,
  saved,
  show,
} from './question-fixture.js';

async function linkAll(page: Page) {
  await enable(page);
  const box = await allNodesBox(page);
  await button(page, 'Box select').click();
  await drag(page, box.from, box.to);
}

test('rejects stale targets and leaves a hidden selection linked when detail changes', async ({
  page,
}) => {
  await linkAll(page);
  const all = ['annex', 'block', 'court', 'depot', 'gate', 'hall', 'tower'];
  expect((await saved(page)).targets).toEqual(all);
  await lines(page).check();
  const hall = await nodeCenter(page, 'hall');
  await page.mouse.click(hall.x, hall.y);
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
  expect((await frame(page)).selection).toEqual(['lower']);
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
  expect(current).toMatchObject({ selection: ['lower'], focusedId: 'hall' });
  await button(page, 'Focus hall').click();
  await expect(surface).toBeFocused();
  expect(await label()).toContain('hall');
  expect((await saved(page)).targets).toEqual(all);
  await waitIdle(page);
  await button(page, 'Center').click();
  await expect(page.locator('.question-message')).toHaveText('Placed at the center.');
  // Press a modifier between DOM focus and the frame that confirms it.
  await surface.evaluate((el) => {
    el.addEventListener(
      'focus',
      () =>
        el.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Shift', shiftKey: true, bubbles: true }),
        ),
      { once: true },
    );
  });
  await button(page, 'Focus hall').click();
  await expect(surface).toBeFocused();
  await expect(page.locator('.question-message')).toHaveText('Focused hall.');
  await expect(marker(page)).not.toBeVisible();
  await page.keyboard.press('Shift');
  await page.mouse.move(640, 360);
  await waitIdle(page);
  await expect(marker(page)).not.toBeVisible();
  await button(page, 'Auto').click();
  await expect(marker(page)).toBeVisible();
});

test('completes focus jump when motion is enabled and pointer hovers the map', async ({ page }) => {
  await openApp(page, query.replace('motion=reduce', 'motion=allow'));
  await show(page).check();
  const hall = await nodeCenter(page, 'hall');
  await page.mouse.click(hall.x, hall.y);
  await button(page, '+ hall').click();
  // Move pointer across another target while focus command resolves with animation enabled.
  const tower = await nodeCenter(page, 'tower');
  await page.mouse.move(tower.x, tower.y);
  await waitIdle(page);
  expect((await frame(page)).hoveredId).toBe('tower');
  await button(page, 'Focus hall').press('Enter');
  await waitIdle(page);
  await expect(page.locator('.question-message')).toHaveText('Focused hall.');
  await expect(page.getByRole('application')).toBeFocused();
  expect((await frame(page)).focusedId).toBe('hall');
});

test('keeps the handle visible when dragging across the last jump destination', async ({
  page,
}) => {
  await enable(page);
  const hall = await nodeCenter(page, 'hall');
  await page.mouse.click(hall.x, hall.y);
  await button(page, '+ hall').click();
  await lines(page).check();
  await button(page, 'Focus hall').click();
  await expect(page.locator('.question-message')).toHaveText('Focused hall.');
  const start = await center(page);
  await page.mouse.move(start.x, start.y);
  await waitIdle(page);
  const before = await frame(page);
  await page.mouse.down();
  await page.mouse.move(438, 360);
  await page.mouse.move(540, 360, { steps: 6 });
  await expect(marker(page)).toBeVisible();
  await page.mouse.up();
  await waitIdle(page);
  await expect(marker(page)).toBeVisible();
  expect(await center(page)).toEqual({ x: 540, y: 360 });
  expect(await links(page)).toEqual(['hall']);
  await expect(page.getByRole('application')).toBeFocused();
  expect(await frame(page)).toMatchObject({
    focusedId: 'hall',
    selection: ['hall'],
    stats: { frameId: before.stats.frameId },
  });
});

test('reuses the selected center while the moving card changes width', async ({ page }) => {
  await enable(page);
  const hall = await nodeCenter(page, 'hall');
  await page.mouse.click(hall.x, hall.y);
  await button(page, '+ hall').click();
  await lines(page).check();
  await button(page, 'External link ↗').click();
  await button(page, 'Focus hall').click();
  await expect(page.locator('.question-message')).toHaveText('Focused hall.');
  await button(page, 'Close panel').click();
  await page.setViewportSize({ width: 220, height: 720 });
  await page.waitForFunction(() => window.appTrace.engine!.getPresentedCamera()?.widthCss === 220);
  await waitIdle(page);
  await expect(marker(page)).toBeVisible();
  const start = await center(page);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(99, 360);
  await expect.poll(() => center(page)).toEqual({ x: 99, y: 360 });
  const read = await page.evaluateHandle(() => {
    const engine = window.appTrace.engine!;
    const pick = engine.pickPresented.bind(engine);
    let calls = 0;
    engine.pickPresented = (...args) => {
      calls++;
      return pick(...args);
    };
    return () => ({ calls, frame: engine.getStats().frameId });
  });
  const before = await read.evaluate((count) => count());
  await page.mouse.move(121, 360, { steps: 8 });
  await page.mouse.move(105, 360, { steps: 8 });
  expect(await center(page)).toEqual({ x: 105, y: 360 });
  expect(await read.evaluate((count) => count())).toEqual(before);
  await page.mouse.up();
  expect(await links(page)).toEqual(['hall']);
});

test('does not steal focus after another command or a subscriber veto', async ({ page }) => {
  await linkAll(page);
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

test('follows the newest focus command even from inside an earlier one', async ({ page }) => {
  await linkAll(page);
  const hall = button(page, 'Focus hall');
  for (const phase of ['measurement', 'bounds', 'camera', 'subscriber', 'return']) {
    await page.evaluate(() => {
      const engine = window.appTrace.engine!;
      engine.interaction.setFocus(null);
      engine.panBy(20, 0);
    });
    await waitIdle(page);
    await hall.evaluate((first: HTMLButtonElement, phase) => {
      const engine = window.appTrace.engine!;
      const tower = document.querySelector<HTMLButtonElement>('[aria-label="Focus tower"]')!;
      first.focus();
      if (phase === 'measurement') {
        const read = engine.getPresentedCamera.bind(engine);
        engine.getPresentedCamera = () => {
          const value = read();
          engine.getPresentedCamera = read;
          tower.click();
          return value;
        };
      } else if (phase === 'bounds') {
        const { interaction } = engine;
        const read = interaction.getTarget;
        interaction.getTarget = (id) => {
          const target = read(id);
          if (id !== 'hall' || target?.kind !== 'node') {
            return target;
          }
          interaction.getTarget = read;
          return {
            ...target,
            get bounds() {
              tower.click();
              return target.bounds;
            },
          };
        };
      } else if (phase === 'camera') {
        const fly = engine.flyToEntity.bind(engine);
        engine.flyToEntity = (...args) => {
          engine.flyToEntity = fly;
          tower.click();
          return fly(...args);
        };
      } else {
        const stop = engine.interaction.subscribe(() => {
          if (engine.interaction.focusedId === 'hall') {
            stop();
            tower.click();
            if (phase === 'return') {
              first.click();
            }
          }
        });
      }
      first.click();
    }, phase);
    await waitIdle(page);
    const id = phase === 'return' ? 'hall' : 'tower';
    await expect(page.locator('.question-message'), phase).toHaveText('Focused ' + id + '.');
    await expect(page.getByRole('application')).toBeFocused();
    expect((await frame(page)).focusedId).toBe(id);
  }
});

test('respects a focus set and cleared within one subscriber notification', async ({ page }) => {
  await linkAll(page);
  const hall = button(page, 'Focus hall');
  await hall.focus();
  await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    const { frameId } = engine.getStats();
    const { interaction } = engine;
    const stop = interaction.subscribe(() => {
      if (engine.getStats().frameId > frameId) {
        stop();
        interaction.setFocus('hall');
        interaction.setFocus(null);
      }
    });
  });
  await page.keyboard.press('Enter');
  await waitIdle(page);
  await expect(hall).toBeFocused();
  expect((await frame(page)).focusedId).toBeNull();
  await expect(page.locator('.question-message')).toHaveText('Focus cancelled.');
});

test('ignores a removed target before React withdraws its button', async ({ page }) => {
  await linkAll(page);
  await button(page, 'Assets').focus();
  const before = await frame(page);
  await button(page, 'Clear').evaluate((clear: HTMLButtonElement) => {
    const hall = document.querySelector<HTMLButtonElement>('[aria-label="Focus hall"]')!;
    clear.click();
    hall.click();
  });
  await waitIdle(page);
  await expect(button(page, 'Focus hall')).toHaveCount(0);
  await expect(button(page, 'Assets')).toBeFocused();
  expect((await saved(page)).targets).toEqual([]);
  expect(await frame(page)).toMatchObject({ origin: before.origin, focusedId: null });
  await page.evaluate(() => window.appTrace.engine!.interaction.select('tower'));
  await waitIdle(page);
  const add = button(page, '+ tower');
  await add.click();
  await expect(button(page, 'Focus tower')).toBeEnabled();
  await add.evaluate((add: HTMLButtonElement) => {
    Array.from(document.querySelectorAll<HTMLButtonElement>('.question-tools button'))
      .find((element) => element.textContent === 'Clear')!
      .click();
    add.click();
  });
  expect((await saved(page)).targets).toEqual(['tower']);
});

for (const move of ['map', 'item', 'both']) {
  test('respects a later focus command during a jump (' + move + ')', async ({ page }) => {
    await linkAll(page);
    const hall = button(page, 'Focus hall');
    const started = await hall.evaluate((target: HTMLButtonElement, move) => {
      const { interaction } = window.appTrace.engine!;
      target.focus();
      target.click();
      if (move !== 'item') {
        document.querySelector<HTMLElement>('[role=application]')!.focus({ preventScroll: true });
      }
      if (move !== 'map') {
        interaction.setFocus('depot');
      }
      return interaction.focusedId;
    }, move);
    if (move !== 'map') {
      expect(started).toBe('depot');
    }
    await waitIdle(page);
    await expect(move === 'item' ? hall : page.getByRole('application')).toBeFocused();
    expect((await frame(page)).focusedId).toBe(started);
    await expect(page.locator('.question-message')).toHaveText('Focus cancelled.');
  });
}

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

test('checks the live destination after synchronous focus listeners', async ({ page }) => {
  await linkAll(page);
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
});

test('checks a desktop blur veto before moving DOM focus', async ({ page }) => {
  await linkAll(page);
  const hall = button(page, 'Focus hall');
  await hall.evaluate((el) => {
    el.addEventListener('blur', () => window.appTrace.engine!.interaction.setFocus(null), {
      once: true,
    });
  });
  await hall.press('Enter');
  await waitIdle(page);
  await expect(page.locator('.question-message')).toContainText('Cannot focus hall');
  await expect(page.getByRole('application')).not.toBeFocused();
});

test('uses the first Escape for a pending focus command and the next for Controls', async ({
  page,
}) => {
  await linkAll(page);
  await button(page, 'Focus hall').evaluate((el: HTMLButtonElement) => {
    el.focus();
    el.click();
    el.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
  });
  await waitIdle(page);
  await expect(page.locator('.question-message')).toHaveText('Focus cancelled.');
  await expect(button(page, 'Controls')).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('application')).not.toBeFocused();
  await page.keyboard.press('Escape');
  await expect(button(page, 'Controls')).toHaveAttribute('aria-expanded', 'false');
});

test('does not focus a map whose visual extent collapsed', async ({ page }) => {
  await linkAll(page);
  await page.locator('.graph-host').evaluate((el: HTMLElement) => {
    el.style.transform = 'scale(0)';
  });
  await button(page, 'Focus tower').press('Enter');
  await waitIdle(page);
  await expect(page.getByRole('application')).not.toBeFocused();
  await expect(page.locator('.question-message')).toHaveText('Target unavailable.');
});

test('requires a target in the window even when its local hit is exact', async ({ page }) => {
  await linkAll(page);
  const surface = page.getByRole('application');
  const status = page.locator('.question-message');
  for (const x of [-1200, -500]) {
    await page.locator('.graph-host').evaluate((host: HTMLElement, x) => {
      host.style.transform = 'translateX(' + x + 'px)';
    }, x);
    await button(page, 'Focus hall').press('Enter');
    await waitIdle(page);
    if (x === -1200) {
      await expect(surface).not.toBeFocused();
      await expect(status).toContainText('Cannot focus hall');
    } else {
      await expect(surface).toBeFocused();
      await expect(status).toHaveText('Focused hall.');
    }
  }
});

test('preserves button focus and prior map focus when target stays obstructed', async ({
  page,
}) => {
  await linkAll(page);
  await page.evaluate(() => window.appTrace.engine!.interaction.setFocus('depot'));
  await waitIdle(page);
  await page.locator('.graph-host').evaluate((host: HTMLElement) => {
    Object.assign(host.style, { width: '128px', height: '64px', inset: '-10px auto auto 1096px' });
  });
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine!.getPresentedCamera()?.widthCss))
    .toBe(128);
  const hall = button(page, 'Focus hall');
  await hall.focus();
  await hall.press('Enter');
  await waitIdle(page);
  await expect(page.locator('.question-message')).toContainText('Cannot focus hall');
  await expect(hall).toBeFocused();
  expect((await frame(page)).focusedId).toBe('depot');
});

test('closes the drawer based on the projected isometric peak of an elevated target', async ({
  page,
}) => {
  await linkAll(page);
  await page
    .getByRole('group', { name: 'Projection' })
    .getByRole('button', { name: 'Isometric' })
    .click();
  await waitIdle(page);
  // Position the host so the map center is below the open drawer (y = 715 > 704),
  // while the elevated isometric tower peak projects strictly inside the open drawer.
  await page.locator('.graph-host').evaluate((host: HTMLElement) => {
    Object.assign(host.style, { width: '500px', height: '600px', inset: '415px auto auto 730px' });
  });
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine!.getPresentedCamera()?.widthCss))
    .toBe(500);
  await waitIdle(page);
  // Verify the precondition: map center is outside the drawer, but tower's projected
  // peak after fitting lands inside the drawer.
  const pre = await page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>('.panel.open')!.getBoundingClientRect();
    const surface = document
      .querySelector<HTMLElement>('[role="application"]')!
      .getBoundingClientRect();
    const centerY = surface.top + surface.height / 2;
    return {
      panelBottom: panel.bottom,
      centerY,
      centerCovered: centerY >= panel.top && centerY < panel.bottom,
    };
  });
  expect(pre.centerCovered).toBe(false);
  await button(page, 'Focus tower').press('Enter');
  await waitIdle(page);
  const peak = await nodeCenter(page, 'tower');
  expect(peak.y).toBeLessThan(pre.panelBottom);
  await expect(page.locator('.question-message')).toHaveText('Focused tower.');
  await expect(page.getByRole('application')).toBeFocused();
  await expect(button(page, 'Controls')).toHaveAttribute('aria-expanded', 'false');
});

test('collapses expanded PerfHud metrics when focusing a target behind them', async ({ page }) => {
  await page.setViewportSize({ width: 440, height: 500 });
  await linkAll(page);
  await button(page, 'Performance and state').click();
  await expect(page.locator('.perf-hud-metrics')).toBeVisible();
  // Verify the expanded metrics table (not the permanent toggle pill) covers
  // the map center (220, 250) where Focus hall lands.
  const pre = await page.evaluate(() => {
    const metrics = document
      .querySelector<HTMLElement>('.perf-hud-metrics')!
      .getBoundingClientRect();
    const toggle = document.querySelector<HTMLElement>('.perf-hud-toggle')!.getBoundingClientRect();
    const inRect = (r: DOMRect) => 220 >= r.left && 220 < r.right && 250 >= r.top && 250 < r.bottom;
    return { inMetrics: inRect(metrics), inToggle: inRect(toggle) };
  });
  expect(pre).toEqual({ inMetrics: true, inToggle: false });
  await button(page, 'Controls').click();
  await button(page, 'Focus hall').press('Enter');
  await waitIdle(page);
  await expect(page.locator('.perf-hud-metrics')).toBeHidden();
  await expect(page.locator('.question-message')).toHaveText('Focused hall.');
  await expect(page.getByRole('application')).toBeFocused();
});

test('focuses a target beside the collapsed nav in an RTL document', async ({ page }) => {
  await linkAll(page);
  await page.evaluate(() => {
    document.documentElement.dir = 'rtl';
  });
  // Place host so the center (960, 35) sits under the left side of the open
  // 350px RTL drawer nav, strictly clear of the right-aligned collapsed tabs.
  await page.locator('.graph-host').evaluate((host: HTMLElement) => {
    Object.assign(host.style, { width: '120px', height: '70px', inset: '0 auto auto 900px' });
  });
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine!.getPresentedCamera()?.widthCss))
    .toBe(120);
  await button(page, 'Focus hall').press('Enter');
  await waitIdle(page);
  await expect(page.locator('.question-message')).toHaveText('Focused hall.');
  await expect(page.getByRole('application')).toBeFocused();
  await expect(button(page, 'Controls')).toHaveAttribute('aria-expanded', 'false');
});

test('reveals an offset map and honors a focus veto while the drawer closes', async ({ page }) => {
  await linkAll(page);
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
