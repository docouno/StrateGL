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
  center,
  enable,
  enableOrdersFixed,
  lines,
  links,
  marker,
  matchSelect,
  nodeCenter,
  query,
  saved,
  setTargetSet,
  show,
  targetSetSelect,
  waitHostReady,
} from './question-fixture.js';

test('opens a collapsed region from its badge, hides the badge, and transfers focus safely to the map surface', async ({
  page,
}) => {
  await enable(page);
  const warehouseBadge = badge(page, 'warehouse');
  await expect(warehouseBadge).toBeVisible();
  await expect(warehouseBadge).toHaveText('20+');
  await expect(warehouseBadge).toHaveAttribute('data-completeness', 'partial');
  await expect(warehouseBadge).toHaveAttribute(
    'aria-label',
    'Warehouse: at least 20 matches (partial count), open region',
  );

  // Activate the badge by keyboard so initiatedFromBadge handles the hidden-badge focus drop.
  await warehouseBadge.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.question-message')).toHaveText('Opened Warehouse.');
  await waitIdle(page);
  await expect(warehouseBadge).toHaveCount(0);
  await expect(page.getByRole('application')).toBeFocused();
  expect((await frame(page)).selection).toEqual([]);
  // Match picker is now filtered to Warehouse matches.
  await expect(matchSelect(page)).toHaveValue('bay-01');
});

for (const motion of ['reduce', 'allow'] as const) {
  test(`reveals a cold match from overview (motion=${motion}), draws one exact line, and focuses surface without selecting`, async ({
    page,
  }) => {
    await openApp(page, query.replace('motion=reduce', 'motion=' + motion));
    await show(page).check();
    await waitHostReady(page);
    expect(await links(page)).toEqual([]);
    await matchSelect(page).selectOption('bay-01');
    await button(page, 'Focus match ↗').click();
    await expect(page.locator('.question-message')).toHaveText('Focused bay-01.');
    await waitIdle(page);
    await expect(page.getByRole('application')).toBeFocused();
    expect((await frame(page)).focusedId).toBe('bay-01');
    expect((await frame(page)).selection).toEqual([]);
    await expect(lines(page)).toBeChecked();
    expect(await links(page)).toEqual(['bay-01']);

    // Confirm exact representation and CPU silhouette hit on the presented frame.
    const verified = await page.evaluate(() => {
      const engine = window.appTrace.engine!;
      const view = engine.getPresentedCamera()!;
      const target = engine.getPresentedTarget(view.frameId, 'bay-01');
      if (!target || target.kind === 'container') {
        return null;
      }
      const pt = engine.project(target.anchor.u, target.anchor.v, target.anchor.z, { x: 0, y: 0 });
      const hit = engine.pickPresented(view.frameId, pt.x, pt.y);
      return { representation: target.representation, hitId: hit?.kind === 'node' ? hit.id : null };
    });
    expect(verified).toEqual({ representation: 'exact', hitId: 'bay-01' });
  });
}

test('keeps focus flow intact across repeat jumps, dragging handle over destination, and narrow drawer', async ({
  page,
}) => {
  await enableOrdersFixed(page);
  const req = await nodeCenter(page, 'requests');
  await page.mouse.click(req.x, req.y);
  await waitIdle(page);
  await button(page, '+ requests').click();
  await waitHostReady(page);
  await lines(page).check();
  await button(page, 'Focus requests').click();
  await expect(page.locator('.question-message')).toHaveText('Focused requests.');
  await waitIdle(page);
  const start = await center(page);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(438, 360);
  await page.mouse.move(540, 360, { steps: 6 });
  await expect(marker(page)).toBeVisible();
  await page.mouse.up();
  await waitIdle(page);
  expect(await center(page)).toEqual({ x: 540, y: 360 });
  expect(await links(page)).toEqual(['requests']);
  await expect(page.getByRole('application')).toBeFocused();
  expect((await saved(page))!.fixedTargets).toEqual(['requests']);
});

for (const id of ['bay-01', 'warehouse']) {
  test(`Escape after the focus commit rolls back ${id} before keyboard activation`, async ({
    page,
  }) => {
    await enable(page, query.replace('motion=reduce', 'motion=allow'));
    await matchSelect(page).selectOption('bay-01');
    const action =
      id === 'bay-01'
        ? button(page, 'Focus match ↗')
        : page.locator('.question-tools button[data-container-id="warehouse"]');
    await action.focus();
    await page.evaluate((id) => {
      const { interaction } = window.appTrace.engine!;
      const stop = interaction.subscribe(() => {
        if (interaction.focusedId === id) {
          stop();
          // Cancel after the focus commit, before the next transition frame.
          queueMicrotask(() => {
            document.activeElement!.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
            );
          });
        }
      });
    }, id);
    await action.press('Enter');
    await expect(page.locator('.question-message')).toHaveText('Focus cancelled.');
    await waitIdle(page);
    await expect(action).toBeFocused();
    expect((await frame(page)).focusedId).toBeNull();
    await expect(lines(page)).not.toBeChecked();
    const surface = page.getByRole('application');
    await expect(surface).not.toHaveAttribute('aria-activedescendant');
    await surface.press('Space');
    await waitIdle(page);
    expect((await frame(page)).selection).toEqual([]);
  });
}

for (const timing of ['before', 'after', 'after returning to Warehouse'] as const) {
  test(`Escape preserves map focus while detail is pending (set ${timing})`, async ({ page }) => {
    await enable(page);
    const focusRoot = () =>
      page.evaluate(() => window.appTrace.engine!.interaction.setFocus('campus'));
    if (timing === 'before') {
      await focusRoot();
      await waitIdle(page);
    }
    let release!: () => void;
    const detail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/v1-all/3.bin', async (route) => {
      await detail;
      await route.fallback();
    });
    const warehouse = page.locator('.question-tools button[data-container-id="warehouse"]');
    await warehouse.press('Enter');
    await page.waitForFunction(() => {
      const engine = window.appTrace.engine!;
      const map = engine.getStats().pyramid;
      return (
        engine.interaction.focusedId === 'warehouse' &&
        map?.state === 'ready' &&
        map.detail.pending === 1
      );
    });
    if (timing !== 'before') {
      await focusRoot();
    }
    if (timing === 'after returning to Warehouse') {
      await page.evaluate(() => window.appTrace.engine!.interaction.setFocus('warehouse'));
    }
    await page.keyboard.press('Escape');
    release();
    await expect(page.locator('.question-message')).toHaveText('Focus cancelled.');
    await waitIdle(page);
    await expect(warehouse).toHaveAttribute('aria-pressed', 'false');
    const expected = timing === 'after returning to Warehouse' ? 'warehouse' : 'campus';
    expect((await frame(page)).focusedId).toBe(expected);
    await page.getByRole('application').press('Space');
    await expect.poll(async () => (await frame(page)).selection).toEqual([expected]);
  });
}

for (const id of ['returns', 'orders']) {
  test(`keeps a direct focus on ${id} when it interrupts a reveal of the same target`, async ({
    page,
  }) => {
    await enable(page);
    await setTargetSet(page, 'group:tag-review');
    const action =
      id === 'returns'
        ? button(page, 'Focus returns')
        : page.locator('.question-tools button[data-container-id="orders"]');
    if (id === 'returns') {
      await action.press('Enter');
      await expect(page.locator('.question-message')).toHaveText('Focused returns.');
      await page.evaluate(() => window.appTrace.engine!.interaction.setFocus(null));
      await waitIdle(page);
    }
    await action.focus();
    await action.evaluate((el: HTMLButtonElement, id) => {
      el.click();
      queueMicrotask(() => window.appTrace.engine!.interaction.setFocus(id));
    }, id);
    await expect(page.locator('.question-message')).toHaveText('Focus cancelled.');
    await waitIdle(page);
    await expect(action).toBeFocused();
    expect((await frame(page)).focusedId).toBe(id);
  });
}

for (const phase of ['subscriber', 'queued escape', 'blur']) {
  test(`keeps a newer focus after moving away and back during ${phase}`, async ({ page }) => {
    await enable(page);
    await setTargetSet(page, 'group:tag-review');
    const first = button(page, 'Focus returns');
    await first.focus();
    await first.evaluate((first: HTMLButtonElement, phase) => {
      const { interaction } = window.appTrace.engine!;
      function move() {
        interaction.setFocus('campus');
        interaction.setFocus('returns');
      }
      if (phase === 'blur') {
        first.addEventListener('blur', move, { once: true });
      } else {
        const stop = interaction.subscribe(() => {
          if (interaction.focusedId === 'returns') {
            stop();
            move();
            if (phase === 'queued escape') {
              document.querySelector<HTMLButtonElement>('[aria-label="Focus audit"]')!.click();
              first.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
              );
            }
          }
        });
      }
      first.click();
    }, phase);
    await expect(page.locator('.question-message')).toHaveText(
      /Focus cancelled|Cannot focus|Focused returns/,
    );
    await waitIdle(page);
    expect((await frame(page)).focusedId).toBe('returns');
    const surface = page.getByRole('application');
    await expect(surface).not.toBeFocused();
    await expect(lines(page)).not.toBeChecked();
    await surface.press('Space');
    await expect.poll(async () => (await frame(page)).selection).toEqual(['returns']);
  });
}

test('does not steal focus on blur veto or Escape, leaves Show lines off on failure, and restores prior focus safely when obstructed', async ({
  page,
}) => {
  allowAbortedOverlayRequests(page);
  // First verify Escape cancels an in-flight animated jump in overview mode without
  // stealing focus, closing Controls, or eagerly enabling Show lines!
  await enable(page, query.replace('motion=reduce', 'motion=allow'));
  await matchSelect(page).selectOption('bay-01');
  const focusMatch = button(page, 'Focus match ↗');
  await focusMatch.focus();
  await focusMatch.press('Enter');
  await page.keyboard.press('Escape');
  await waitIdle(page);
  await expect(page.locator('.panel')).not.toHaveClass(/\bclosed\b/);
  await expect(page.getByRole('application')).not.toBeFocused();
  await expect(lines(page)).not.toBeChecked();
  expect(await links(page)).toEqual([]);

  await page.evaluate(() => localStorage.clear());
  await enableOrdersFixed(page);
  for (const id of ['requests', 'order-64']) {
    const pt = await nodeCenter(page, id);
    await page.mouse.click(pt.x, pt.y);
    await waitIdle(page);
    await button(page, '+ ' + id).click();
  }
  await waitHostReady(page);

  // Blur veto rejects DOM focus transfer and leaves Show lines untouched.
  const focusReq = button(page, 'Focus requests');
  await focusReq.evaluate((el) => {
    el.addEventListener('blur', () => window.appTrace.engine!.interaction.setFocus(null), {
      once: true,
    });
  });
  await focusReq.press('Enter');
  await waitIdle(page);
  await expect(page.locator('.question-message')).toContainText('Cannot focus requests');
  await expect(page.getByRole('application')).not.toBeFocused();
  await expect(lines(page)).not.toBeChecked();

  // Collapsed host rejects jump without stealing focus.
  await page.locator('.graph-host').evaluate((el: HTMLElement) => {
    el.style.transform = 'scale(0)';
  });
  await button(page, 'Focus order-64').press('Enter');
  await waitIdle(page);
  await expect(page.getByRole('application')).not.toBeFocused();
  await expect(page.locator('.question-message')).toContainText('Cannot focus order-64');
  await page.locator('.graph-host').evaluate((el: HTMLElement) => {
    el.style.transform = '';
  });

  // Obstructed target under permanent drawer nav preserves button focus and safely rolls back prior focus.
  await page.evaluate(() => window.appTrace.engine!.interaction.setFocus('order-64'));
  await waitIdle(page);
  await page.locator('.graph-host').evaluate((host: HTMLElement) => {
    Object.assign(host.style, { width: '128px', height: '64px', inset: '-10px auto auto 1096px' });
  });
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine!.getPresentedCamera()?.widthCss))
    .toBe(128);
  await focusReq.focus();
  await focusReq.press('Enter');
  await waitIdle(page);
  await expect(page.locator('.question-message')).toContainText('Cannot focus requests');
  await expect(focusReq).toBeFocused();
  // Rejected jump rolls back focus from 'requests' (clearing to null when prior 'order-64' is off-screen at the tiny 128x64 viewport).
  expect((await frame(page)).focusedId).not.toBe('requests');
});

for (const move of ['map', 'item', 'both', 'clear']) {
  test(`respects a later focus command in the same task (${move})`, async ({ page }) => {
    await enable(page);
    await setTargetSet(page, 'group:tag-review');
    const first = button(page, 'Focus returns');
    const surface = page.getByRole('application');
    await first.focus();
    await first.evaluate((target: HTMLButtonElement, move) => {
      const { interaction } = window.appTrace.engine!;
      target.click();
      if (move === 'map' || move === 'both') {
        document.querySelector<HTMLElement>('[role=application]')!.focus();
      }
      if (move !== 'map') {
        interaction.setFocus('campus');
        if (move === 'clear') {
          interaction.setFocus(null);
        }
      }
    }, move);
    await waitIdle(page);
    expect((await frame(page)).focusedId).toBe(
      move === 'map' || move === 'clear' ? null : 'campus',
    );
    await expect(move === 'map' || move === 'both' ? surface : first).toBeFocused();
    await expect(page.locator('.question-message')).toHaveText('Focus cancelled.');
  });
}

for (const move of ['focus', 'clear', 'button', 'escape', 'fixed']) {
  test(`cancels the queued reveal when rollback triggers ${move}`, async ({ page }) => {
    await enable(page);
    await setTargetSet(page, 'group:tag-review');
    const reads: string[] = [];
    page.on('request', (request) => {
      if (/\/(location\/audit\.json|2\.bin)$/.test(request.url())) {
        reads.push(request.url());
      }
    });
    const first = button(page, 'Focus returns');
    await first.focus();
    await first.evaluate((first: HTMLButtonElement, move) => {
      const { interaction } = window.appTrace.engine!;
      let issued = false;
      const stop = interaction.subscribe(() => {
        if (!issued && interaction.focusedId === 'returns') {
          issued = true;
          document.querySelector<HTMLButtonElement>('[aria-label="Focus audit"]')!.click();
        } else if (issued && interaction.focusedId === null) {
          stop();
          if (move === 'button') {
            document.querySelector<HTMLButtonElement>('[aria-label="Focus bay-01"]')!.focus();
          } else if (move === 'escape') {
            first.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
            );
          } else if (move === 'fixed') {
            const select = document.querySelector<HTMLSelectElement>('.question-tools select')!;
            select.value = 'fixed';
            select.dispatchEvent(new Event('change', { bubbles: true }));
          } else {
            interaction.setFocus('campus');
            if (move === 'clear') {
              interaction.setFocus(null);
            }
          }
        }
      });
      first.click();
    }, move);
    if (move === 'fixed') {
      await expect(targetSetSelect(page)).toHaveValue('fixed');
      await waitHostReady(page);
    } else {
      await expect(page.locator('.question-message')).toHaveText('Focus cancelled.');
    }
    await waitIdle(page);
    expect(reads).toEqual([]);
    await expect(page.locator('.question-message')).not.toContainText('audit');
    await expect(page.getByRole('application')).not.toBeFocused();
    expect((await frame(page)).focusedId).toBe(move === 'focus' ? 'campus' : null);
    if (move === 'fixed') {
      expect((await saved(page))!.source.kind).toBe('fixed');
    } else {
      await expect(move === 'button' ? button(page, 'Focus bay-01') : first).toBeFocused();
    }
  });
}

for (const phase of [
  'measurement',
  'subscriber',
  'return',
  'blur',
  'veto',
  'nested-clear',
  'prior-clear',
  'prior-return',
  'nested-return',
  'selection',
]) {
  test(`honors nested focus commands during ${phase}`, async ({ page }) => {
    await enable(page);
    await setTargetSet(page, 'group:tag-review');
    await lines(page).check();
    const first = button(page, 'Focus returns');
    await first.focus();
    await first.evaluate((first: HTMLButtonElement, phase) => {
      const engine = window.appTrace.engine!;
      const { interaction } = engine;
      const next = document.querySelector<HTMLButtonElement>('[aria-label="Focus audit"]')!;
      if (phase === 'measurement') {
        const read = engine.getPresentedCamera.bind(engine);
        engine.getPresentedCamera = () => {
          const value = read();
          engine.getPresentedCamera = read;
          next.click();
          return value;
        };
      } else if (phase === 'blur') {
        first.addEventListener('blur', () => next.click(), { once: true });
      } else {
        const stop = interaction.subscribe(() => {
          if (interaction.focusedId === 'returns') {
            stop();
            if (phase === 'veto') {
              interaction.setFocus(null);
              return;
            }
            if (phase === 'prior-clear' || phase === 'prior-return') {
              interaction.setFocus('campus');
              interaction.setFocus(phase === 'prior-return' ? 'returns' : null);
            }
            next.click();
            if (phase === 'return') {
              first.click();
            } else if (phase === 'nested-clear' || phase === 'nested-return') {
              interaction.setFocus('campus');
              interaction.setFocus(phase === 'nested-return' ? 'returns' : null);
            } else if (phase === 'selection') {
              interaction.setHover('campus');
              interaction.select('campus');
            }
          }
        });
      }
      first.click();
    }, phase);
    const status = page.locator('.question-message');
    if (phase === 'veto' || phase === 'nested-clear' || phase === 'nested-return') {
      await expect(status).toHaveText(/Focus cancelled|Cannot focus/);
      await waitIdle(page);
      expect((await frame(page)).focusedId).toBe(phase === 'nested-return' ? 'returns' : null);
      await expect(first).toBeFocused();
      return;
    }
    const expected = phase === 'return' ? 'returns' : 'audit';
    await expect(status).toHaveText('Focused ' + expected + '.');
    await waitIdle(page);
    expect((await frame(page)).focusedId).toBe(expected);
    await expect(page.getByRole('application')).toBeFocused();
    expect(await links(page)).toEqual([expected]);
  });
}

test('handles sequential focus commands, zero pickPresented during card drag, and native select without pointerup', async ({
  page,
}) => {
  await enableOrdersFixed(page);
  for (const id of ['requests', 'order-64']) {
    const pt = await nodeCenter(page, id);
    await page.mouse.click(pt.x, pt.y);
    await waitIdle(page);
    await button(page, '+ ' + id).click();
  }
  await waitHostReady(page);

  // Reentrant focus: clicking Focus requests then immediately Focus order-64 focuses order-64.
  await page.evaluate(() => {
    const btns = [...document.querySelectorAll<HTMLButtonElement>('.question-targets button')];
    const reqBtn = btns.find((b) => b.getAttribute('aria-label') === 'Focus requests')!;
    const ordBtn = btns.find((b) => b.getAttribute('aria-label') === 'Focus order-64')!;
    reqBtn.click();
    ordBtn.click();
  });
  await expect(page.locator('.question-message')).toHaveText('Focused order-64.');
  await waitIdle(page);
  expect((await frame(page)).focusedId).toBe('order-64');

  // Dragging the question card with Show lines enabled calls pickPresented zero times during move frames
  // (verifying linkedFrame/linkedKey exact-line cache reuse) and persists the moved map placement.
  await lines(page).check();
  await expect.poll(() => links(page)).toEqual(['order-64']);
  const start = await center(page);
  await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    const orig = engine.pickPresented.bind(engine);
    let moves = 0;
    (window as unknown as { __dragPicks?: () => number }).__dragPicks = () => {
      engine.pickPresented = orig;
      return moves;
    };
    engine.pickPresented = (...args) => {
      moves++;
      return orig(...args);
    };
  });
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 80, start.y + 40, { steps: 6 });
  const movePicks = await page.evaluate(() =>
    (window as unknown as { __dragPicks: () => number }).__dragPicks(),
  );
  await page.mouse.up();
  await waitIdle(page);
  expect(movePicks).toBe(0);
  const moved = await center(page);
  expect(moved.x).toBeCloseTo(start.x + 80, 1);
  expect(moved.y).toBeCloseTo(start.y + 40, 1);
  expect((await saved(page))!.placement.kind).toBe('map');

  // Native <select> skipping pointerup (mouse change, touch cancel without change, and contextmenu + Escape)
  // must NOT block subsequent touch or keyboard Box select / Center controls.
  await page.evaluate(() => {
    const select = document.querySelector<HTMLSelectElement>('.question-tools select')!;
    select.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        pointerId: 42,
        pointerType: 'mouse',
        isPrimary: true,
        button: 0,
        buttons: 1,
      }),
    );
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await button(page, 'Center').press('Enter');
  await expect(page.locator('.question-message')).toHaveText('Placed at the center.');

  // Touch-dismissing <select> without a value change (no pointerup, no change, no blur) must not deadlock
  // the next primary touch on a button in .question-tools.
  const centerBtn = button(page, 'Center');
  const touchUnblocked = await centerBtn.evaluate((btn: HTMLElement) => {
    const select = document.querySelector<HTMLSelectElement>('.question-tools select')!;
    select.focus();
    select.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        pointerId: 51,
        pointerType: 'touch',
        isPrimary: true,
        button: 0,
        buttons: 1,
      }),
    );
    // Next primary touch gets a new pointerId (52) and must NOT be default-prevented as a second finger.
    const nextDown = new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      pointerId: 52,
      pointerType: 'touch',
      isPrimary: true,
      button: 0,
      buttons: 1,
    });
    btn.dispatchEvent(nextDown);
    btn.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        cancelable: true,
        pointerId: 52,
        pointerType: 'touch',
        isPrimary: true,
        button: 0,
        buttons: 0,
      }),
    );
    return !nextDown.defaultPrevented;
  });
  expect(touchUnblocked).toBe(true);

  // Right-click contextmenu + Escape without mouse movement clears active contacts for keyboard controls.
  await page.evaluate(() => {
    const surface = document.querySelector<HTMLElement>('[role="application"]')!;
    surface.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        pointerId: 60,
        pointerType: 'mouse',
        isPrimary: true,
        button: 2,
        buttons: 2,
      }),
    );
    surface.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  });
  await page.keyboard.press('Escape');
  await button(page, 'Box select').press('Enter');
  await expect(page.locator('.question-message')).toContainText('Drag a box around node centers');
  await page.keyboard.press('Escape');
});

test('closes narrow drawer and collapses PerfHud metrics when focusing a target behind them', async ({
  page,
}) => {
  await enableOrdersFixed(page);
  const req = await nodeCenter(page, 'requests');
  await page.mouse.click(req.x, req.y);
  await waitIdle(page);
  await button(page, '+ requests').click();
  await waitHostReady(page);
  await page.setViewportSize({ width: 440, height: 500 });
  await button(page, 'Close panel').click();
  await button(page, 'Performance and state').click();
  await expect(page.locator('.perf-hud-metrics')).toBeVisible();
  await button(page, 'Controls').click();
  await expect(page.locator('.panel')).not.toHaveClass(/\bclosed\b/);
  await button(page, 'Focus requests').press('Enter');
  await waitIdle(page);
  await expect(page.locator('.panel')).toHaveClass(/\bclosed\b/);
  await expect(page.locator('.perf-hud-metrics')).toBeHidden();
  await expect(page.locator('.question-message')).toHaveText('Focused requests.');
  await expect(page.getByRole('application')).toBeFocused();
});

for (const missing of [false, true]) {
  test(
    'clears focus after an obstructed reveal when the previous target is ' +
      (missing ? 'missing on lookup' : 'resident but offscreen'),
    async ({ page }) => {
      await enable(page, query.replace('cache=default', 'cache=tight'));
      for (const id of ['requests', 'audit', 'bay-01']) {
        await matchSelect(page).selectOption(id);
        await button(page, 'Focus match ↗').click();
        await expect(page.locator('.question-message')).toHaveText('Focused ' + id + '.');
        await waitIdle(page);
      }
      // Keep the new target behind the drawer even after a successful map reveal.
      await page.locator('.graph-host').evaluate((host: HTMLElement) => {
        Object.assign(host.style, {
          width: '128px',
          height: '64px',
          inset: '-10px auto auto 1096px',
        });
      });
      await expect
        .poll(() => page.evaluate(() => window.appTrace.engine!.getPresentedCamera()?.widthCss))
        .toBe(128);
      expect((await frame(page)).focusedId).toBe('bay-01');
      // Tight cache evicts audit. Simulate a missing previous target only at rollback.
      const rollback = await page.evaluateHandle((missing) => {
        const interaction = window.appTrace.engine!.interaction;
        const { getTarget, setFocus } = interaction;
        const trace = { lookedUp: false, triedRestore: false };
        interaction.getTarget = (id) => {
          if (id === 'bay-01' && interaction.focusedId === 'requests') {
            trace.lookedUp = true;
            if (missing) {
              return null;
            }
          }
          return getTarget(id);
        };
        interaction.setFocus = (id, source) => {
          if (id === 'bay-01') {
            trace.triedRestore = true;
          }
          setFocus(id, source);
        };
        return trace;
      }, missing);
      await matchSelect(page).selectOption('requests');
      const focusBtn = button(page, 'Focus match ↗');
      await focusBtn.focus();
      await focusBtn.press('Enter');
      await waitIdle(page);
      await expect(page.locator('.question-message')).toContainText('Cannot focus requests');
      await expect(focusBtn).toBeFocused();
      await expect
        .poll(() => page.evaluate(() => window.appTrace.engine!.interaction.focusedId))
        .toBeNull();
      expect(await rollback.jsonValue()).toEqual({ lookedUp: true, triedRestore: !missing });
      expect(
        await page.evaluate(() => {
          const { getTarget } = window.appTrace.engine!.interaction;
          return [!!getTarget('audit'), !!getTarget('bay-01')];
        }),
      ).toEqual([false, true]);
    },
  );
}

test('ignores a focus button from the render before Clear', async ({ page }) => {
  await enableOrdersFixed(page);
  const point = await nodeCenter(page, 'returns');
  await page.mouse.click(point.x, point.y);
  await waitIdle(page);
  await button(page, '+ returns').click();
  await button(page, 'Focus returns').waitFor();
  await button(page, 'Assets').focus();
  const before = await frame(page);
  await button(page, 'Clear').evaluate((clear: HTMLButtonElement) => {
    const obsolete = document.querySelector<HTMLButtonElement>('[aria-label="Focus returns"]')!;
    clear.click();
    obsolete.click();
  });
  await expect(button(page, 'Focus returns')).toHaveCount(0);
  await waitIdle(page);
  expect((await saved(page))!.fixedTargets).toEqual([]);
  expect(await frame(page)).toMatchObject({ origin: before.origin, focusedId: before.focusedId });
  await expect(button(page, 'Assets')).toBeFocused();
});

test('keyboard activation of a badge reveals the map on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 500, height: 720 });
  await enable(page);
  await badge(page, 'orders').press('Enter');
  await expect(page.locator('.question-message')).toHaveText('Opened Orders.');
  await expect(button(page, 'Controls')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('application')).toBeFocused();
});
