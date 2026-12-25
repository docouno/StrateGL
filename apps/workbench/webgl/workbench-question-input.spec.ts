import type { Page } from '@playwright/test';
import type { ScreenPoint } from 'strategl';
import { expect, frame, openApp, projection, test, waitIdle } from './app-fixture.js';
import {
  allNodesBox,
  key,
  button,
  show,
  marker,
  nodeCenter,
  saved,
  center,
  drag,
  enable,
  query,
} from './question-fixture.js';

test.describe('question checkbox labels', () => {
  test.use({ hasTouch: true });

  for (const action of ['click', 'tap'] as const) {
    test(`accepts a ${action} on the label for its own checkbox`, async ({ page }) => {
      await openApp(page, query);
      const question = page.getByText('Show question', { exact: true });
      await question[action]();
      await expect(show(page)).toBeChecked();
      await button(page, 'Box select').click();
      const box = await allNodesBox(page);
      await drag(page, box.from, box.to);
      const lines = page.getByText('Show lines', { exact: true });
      await lines[action]();
      await expect(page.locator('.question-lines line')).toHaveCount(7);
      await lines[action]();
      await expect(page.locator('.question-lines line')).toHaveCount(0);
      await question[action]();
      await expect(show(page)).not.toBeChecked();
      expect((await saved(page)).targets).toHaveLength(7);
    });
  }
});

test('only links the named selection if it survives the anchor check', async ({ page }) => {
  await enable(page);
  const hallPoint = await nodeCenter(page, 'hall');
  await page.mouse.click(hallPoint.x, hallPoint.y);
  const hall = button(page, '+ hall');
  await hall.evaluate((element: HTMLButtonElement) => {
    const { interaction } = window.appTrace.engine!;
    const stop = interaction.subscribe(() => {
      stop();
      // The previous button is still mounted until React commits.
      element.click();
    });
    interaction.select('tower');
  });
  const tower = button(page, '+ tower');
  await expect(tower).toBeEnabled();
  expect((await saved(page)).targets).toEqual([]);

  await tower.evaluate((element) => {
    element.addEventListener('click', () => window.appTrace.engine!.interaction.select('hall'), {
      capture: true,
      once: true,
    });
  });
  await tower.press('Enter');
  await expect(hall).toBeEnabled();
  expect((await saved(page)).targets).toEqual([]);

  await hall.evaluate((element) => {
    const engine = window.appTrace.engine!;
    element.addEventListener(
      'click',
      () => {
        const pick = engine.pickPresented.bind(engine);
        engine.pickPresented = (...args) => {
          engine.pickPresented = pick;
          const hit = pick(...args);
          engine.interaction.clearSelection();
          return hit;
        };
      },
      { once: true },
    );
  });
  await hall.press('Enter');
  await expect(button(page, '+ Selected')).toBeDisabled();
  expect((await saved(page)).targets).toEqual([]);
  await page.evaluate(() => window.appTrace.engine!.interaction.select('tower'));
  await tower.click();
  expect((await saved(page)).targets).toEqual(['tower']);
});

test('confirms the named selection after the last scene check', async ({ page }) => {
  await enable(page);
  const add = button(page, '+ tower');
  // Interrupt each owner check in turn until a click runs uninterrupted.
  for (let step = 1; ; step++) {
    await page.evaluate(() => window.appTrace.engine!.interaction.select('tower'));
    await waitIdle(page);
    const changed = await add.evaluate((element: HTMLButtonElement, step) => {
      const { interaction } = window.appTrace.engine!;
      const get = interaction.getTarget;
      let reads = 0;
      interaction.getTarget = (id) => {
        if (++reads === step) {
          interaction.getTarget = get;
          interaction.select('hall');
        }
        return get(id);
      };
      element.click();
      interaction.getTarget = get;
      return reads === step;
    }, step);
    if (!changed) {
      break;
    }
    await expect(button(page, '+ hall')).toBeEnabled();
    expect((await saved(page)).targets).toEqual([]);
  }
  expect((await saved(page)).targets).toEqual(['tower']);
});

test('releases temporary target observers across scene changes', async ({ page }) => {
  await openApp(page, query.replace('shared-corridors', 'placement-modes'));
  const observer = await page.evaluateHandle(() => {
    const { interaction } = window.appTrace.engine!;
    const get = interaction.getTarget;
    let active = true;
    let calls = 0;
    interaction.getTarget = (id) => {
      if (!active) {
        calls++;
      }
      return get(id);
    };
    return {
      release() {
        active = false;
        interaction.getTarget = get;
        return interaction === window.appTrace.engine!.interaction;
      },
      calls: () => calls,
    };
  });
  await page.getByLabel('Scene preset').selectOption('shared-corridors');
  await waitIdle(page);
  expect(await observer.evaluate((watch) => watch.release())).toBe(true);
  await show(page).check();
  const tower = await nodeCenter(page, 'tower');
  await page.mouse.click(tower.x, tower.y);
  await button(page, '+ tower').press('Enter');
  expect((await saved(page)).targets).toEqual(['tower']);
  expect(await observer.evaluate((watch) => watch.calls())).toBe(0);
});

test('requires a visible frame after resolving the selection and its owner', async ({ page }) => {
  await enable(page);
  const tower = await nodeCenter(page, 'tower');
  await page.mouse.click(tower.x, tower.y);
  const add = button(page, '+ tower');
  await add.evaluate((element: HTMLButtonElement) => {
    const engine = window.appTrace.engine!;
    const pick = engine.pickPresented.bind(engine);
    engine.pickPresented = (...args) => {
      engine.pickPresented = pick;
      const hit = pick(...args);
      const { interaction } = engine;
      const get = interaction.getTarget;
      interaction.getTarget = (id) => {
        interaction.getTarget = get;
        document.querySelector<HTMLElement>('.graph-host')!.style.width = '0px';
        return get(id);
      };
      return hit;
    };
    element.click();
  });
  await expect(button(page, '+ Selected')).toBeDisabled();
  expect((await saved(page)).targets).toEqual([]);
  await page.locator('.graph-host').evaluate((host) => host.style.removeProperty('width'));
  await expect(add).toBeEnabled();
  await add.press('Enter');
  expect((await saved(page)).targets).toEqual(['tower']);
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
  const tower = await nodeCenter(page, 'tower');
  await page.mouse.click(tower.x, tower.y);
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
  const box = await allNodesBox(page);
  await button(page, 'Box select').click();
  await drag(page, box.from, box.to);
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

    // Both rejected releases can still generate clicks, even when the
    // original pointer has already started a second contact.
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(440, 205);
    await touch('touchStart', {
      x: bounds.x + bounds.width / 2,
      y: bounds.y + bounds.height / 2,
    });
    await page.mouse.up();
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await touch('touchEnd');
    await page.mouse.up();
    expect(await saved(page)).toEqual(linked);
    await clear.press('Enter');
    expect((await saved(page)).targets).toEqual([]);
    await button(page, 'Column').click();
    expect((await saved(page)).column).toBe(true);
  } finally {
    await cdp.detach();
  }
});

test('keeps the rejected release out of the controls when the question is turned off', async ({
  page,
}) => {
  await enable(page);
  const toggle = show(page);
  await toggle.focus();
  const hit = (await toggle.boundingBox())!;
  const at = await center(page);
  const { touch, cdp } = await touches(page);
  try {
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(320, 230);
    await touch('touchStart', { x: hit.x + hit.width / 2, y: hit.y + hit.height / 2 });
    await page.keyboard.press('Space');
    await expect(toggle).not.toBeChecked();
    await touch('touchEnd');
    await page.mouse.up();
    expect((await saved(page)).enabled).toBe(false);
    await toggle.click();
    await expect(marker(page)).toBeVisible();
  } finally {
    await cdp.detach();
  }
});

test('rejects every button click until the interrupting pointer is released', async ({ page }) => {
  await enable(page);
  const box = await allNodesBox(page);
  await button(page, 'Box select').click();
  await drag(page, box.from, box.to);
  const clear = button(page, 'Clear');
  await clear.scrollIntoViewIfNeeded();
  const hit = (await clear.boundingBox())!;
  const { touch, cdp } = await touches(page);
  try {
    await touch('touchStart', await center(page));
    await touch('touchMove', { x: 420, y: 205 });
    await page.mouse.move(hit.x + hit.width / 2, hit.y + hit.height / 2);
    await page.mouse.down({ button: 'middle' });
    for (let i = 0; i < 2; i++) {
      await page.mouse.down();
      await page.mouse.up();
    }
    await page.mouse.up({ button: 'middle' });
    await touch('touchEnd');
    expect((await saved(page)).targets).toHaveLength(7);
    await clear.click();
    expect((await saved(page)).targets).toEqual([]);
  } finally {
    await cdp.detach();
  }
});

test('keeps a mouse chord from the map out of the question controls', async ({ page }) => {
  await enable(page);
  const hall = await nodeCenter(page, 'hall');
  await page.mouse.click(hall.x, hall.y);
  await button(page, '+ hall').click();
  const clear = button(page, 'Clear');
  await clear.scrollIntoViewIfNeeded();
  const hit = (await clear.boundingBox())!;
  const { touch, cdp } = await touches(page);
  try {
    await touch('touchStart', { x: 400, y: 390 });
    await touch('touchMove', { x: 480, y: 435 });
    await page.mouse.move(320, 270);
    await page.mouse.down({ button: 'middle' });
    await page.mouse.click(hit.x + hit.width / 2, hit.y + hit.height / 2);
    await page.mouse.up({ button: 'middle' });
    await touch('touchEnd');
    expect((await saved(page)).targets).toEqual(['hall']);
    await clear.click();
    expect((await saved(page)).targets).toEqual([]);
  } finally {
    await cdp.detach();
  }
});

test('requires a new press after a question action takes capture from a pan', async ({ page }) => {
  await enable(page);
  const details = button(page, 'Check deadlines · Details');
  await page.mouse.move(355, 240);
  await page.mouse.down();
  await page.mouse.move(425, 310);
  await details.evaluate((node) => node.setPointerCapture(1));
  await page.mouse.up();
  await waitIdle(page);
  await expect(page.getByRole('dialog')).toBeHidden();
  await details.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
});

test('rejects a middle click on the link while a finger owns the handle', async ({ page }) => {
  await enable(page);
  await button(page, 'External link ↗').click();
  await page.context().route('https://github.com/**', (route) => route.fulfill({ body: 'Guide' }));
  const clicks = await page.evaluateHandle(() => {
    const prevented: boolean[] = [];
    window.addEventListener('auxclick', (event) => prevented.push(event.defaultPrevented), true);
    return prevented;
  });
  const { touch, cdp } = await touches(page);
  try {
    await touch('touchStart', await center(page));
    await page.getByRole('link', { name: /Open documentation/ }).click({ button: 'middle' });
    await touch('touchEnd');
    expect(await clicks.jsonValue()).toEqual([true]);
    expect(page.context().pages()).toHaveLength(1);
  } finally {
    await cdp.detach();
  }
});

test('checks capture ownership before a first move or release', async ({ page }) => {
  await enable(page);
  const before = await saved(page);
  const box = await allNodesBox(page);
  const field = page.locator('.question-field');
  for (const mode of ['drag', 'Place', 'Box select']) {
    const drag = mode === 'drag';
    if (!drag) {
      await button(page, mode).click();
    }
    const start = drag ? await center(page) : box.from;
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    const captured = await (drag ? marker(page) : field).evaluate((target, transfer) => {
      if (!target.hasPointerCapture(1)) {
        return false;
      }
      if (transfer) {
        document.querySelector('[role="application"]')!.setPointerCapture(1);
      } else {
        target.releasePointerCapture(1);
      }
      return !target.hasPointerCapture(1);
    }, !drag);
    expect(captured).toBe(true);
    if (mode !== 'Place') {
      await page.mouse.move(box.to.x, box.to.y);
      await expect(field).toBeHidden();
      expect(await center(page)).toEqual({ x: 54, y: 100 });
    }
    await page.mouse.up();
    await expect(field).toBeHidden();
    expect(await saved(page), mode).toEqual(before);
  }
});

test('consumes the original click after another button takes capture', async ({ page }) => {
  await enable(page);
  const hall = await nodeCenter(page, 'hall');
  await page.mouse.click(hall.x, hall.y);
  await waitIdle(page);
  await button(page, '+ hall').click();
  const clear = button(page, 'Clear');
  const box = await allNodesBox(page);
  for (const mode of ['drag', 'Place', 'Box select']) {
    if (mode !== 'drag') {
      await button(page, mode).click();
    }
    const start = mode === 'drag' ? await center(page) : box.from;
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    if (mode !== 'Place') {
      await page.mouse.move(450, 250);
    }
    await clear.evaluate((control) => control.setPointerCapture(1));
    await page.mouse.up();
    expect(await saved(page)).toMatchObject({ targets: ['hall'], placement: { kind: 'auto' } });
  }
  await clear.click();
  expect((await saved(page)).targets).toEqual([]);
});

async function holdFrames(page: Page) {
  const resume = await page.evaluateHandle(() => {
    const request = window.requestAnimationFrame.bind(window);
    const queue: FrameRequestCallback[] = [];
    window.requestAnimationFrame = (callback) => queue.push(callback);
    return () => {
      window.requestAnimationFrame = request;
      queue.forEach((callback) => request(callback));
    };
  });
  return () => resume.evaluate((release) => release());
}

test('disarms the field if the map rejects a new command or first point', async ({ page }) => {
  await enable(page);
  const original = await saved(page);
  for (const mode of ['Place', 'Box select']) {
    await button(page, mode).click();
    await waitIdle(page);
    const resume = await holdFrames(page);
    await page.evaluate(
      (id) => window.appTrace.engine!.setEdgeHighlight(id),
      mode === 'Place' ? 'A' : 'B',
    );
    if (mode === 'Place') {
      await page.mouse.click(375, 250);
    } else {
      await button(page, 'Center').evaluate((control: HTMLButtonElement) => control.click());
    }
    await resume();
    await waitIdle(page);
    await expect(page.locator('.question-message')).toContainText('Wait for a stable map.');
    await expect(button(page, mode)).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('.question-field')).toBeHidden();
  }
  expect(await saved(page)).toEqual(original);
});

for (const interrupt of ['blur', 'pointercancel', 'new box']) {
  test('drops a press interrupted before capture by ' + interrupt, async ({ page }) => {
    await page.addInitScript((interrupt) => {
      window.addEventListener(
        'pointerdown',
        (event) => {
          if (
            !(event.target instanceof Element) ||
            !event.target.matches('.question-marker, .question-field')
          ) {
            return;
          }
          const { interaction } = window.appTrace.engine!;
          const get = interaction.getTarget;
          interaction.getTarget = (id) => {
            interaction.getTarget = get;
            if (interrupt === 'pointercancel') {
              window.dispatchEvent(
                new PointerEvent('pointercancel', { pointerId: event.pointerId }),
              );
            } else {
              window.dispatchEvent(new Event('blur'));
              if (interrupt === 'new box') {
                Array.from(document.querySelectorAll('button'))
                  .find((button) => button.textContent === 'Box select')!
                  .click();
              }
            }
            return get(id);
          };
        },
        true,
      );
    }, interrupt);
    await enable(page);
    const before = await saved(page);
    if (interrupt === 'pointercancel') {
      const box = await allNodesBox(page);
      await button(page, 'Box select').click();
      await drag(page, box.from, box.to);
    } else {
      await drag(page, await center(page), { x: 400, y: 200 });
    }
    expect(await saved(page)).toEqual(before);
    await expect(page.locator('.question-field')).toBeVisible({ visible: interrupt === 'new box' });
    await page.keyboard.press('Escape');
    const hall = await nodeCenter(page, 'hall');
    await page.mouse.click(hall.x, hall.y);
    await waitIdle(page);
    expect((await frame(page)).selection).toEqual(['hall']);
  });
}

for (const release of ['pending', 'immediate']) {
  test('keeps a newer box during ' + release + ' confirmation of a release', async ({ page }) => {
    await enable(page);
    if (release === 'pending') {
      await page.evaluate(() => window.appTrace.engine!.setReducedMotion(false));
    }
    const box = button(page, 'Box select');
    for (let step = 1; ; step++) {
      const point = await center(page);
      if (release === 'pending') {
        const hall = await nodeCenter(page, 'hall');
        await page.mouse.move(hall.x, hall.y);
      }
      await waitIdle(page);
      const resume = release === 'pending' ? await holdFrames(page) : null;
      await page.mouse.move(point.x, point.y);
      await page.mouse.down();
      await page.mouse.move(400, 200);
      if (resume) {
        await page.mouse.up();
      }
      expect((await saved(page)).placement.kind).toBe('auto');
      const interrupted = await box.evaluateHandle(
        (element: HTMLButtonElement, { step, key }) => {
          const engine = window.appTrace.engine!;
          const { interaction } = engine;
          const get = interaction.getTarget;
          const before = localStorage.getItem(key);
          let count = 0;
          interaction.getTarget = (id) => {
            if (
              engine.getStats().idle &&
              localStorage.getItem(key) === before &&
              ++count === step
            ) {
              interaction.getTarget = get;
              element.click();
            }
            return get(id);
          };
          return () => {
            interaction.getTarget = get;
            return count === step;
          };
        },
        { step, key },
      );
      if (resume) {
        await resume();
      } else {
        await page.mouse.up();
      }
      await waitIdle(page);
      if (!(await interrupted.evaluate((stop) => stop()))) {
        expect(step).toBeGreaterThan(1);
        break;
      }
      expect((await saved(page)).placement.kind).toBe('auto');
      await expect(page.locator('.question-field')).toBeVisible();
      await page.keyboard.press('Escape');
    }
    expect((await saved(page)).placement.kind).toBe('map');
  });
}

test('distinguishes a cleared hover from a queued flight at release', async ({ page }) => {
  await enable(page);
  await page.evaluate(() => window.appTrace.engine!.setReducedMotion(false));
  for (const fly of [false, true]) {
    await button(page, 'Auto').click();
    const point = await center(page);
    const hall = await nodeCenter(page, 'hall');
    await page.mouse.move(hall.x, hall.y);
    await waitIdle(page);
    expect((await frame(page)).hoveredId).toBe('hall');
    const resume = await holdFrames(page);
    await page.mouse.move(point.x, point.y);
    if (fly) {
      await page.evaluate(() => window.appTrace.engine!.flyToEntity('hall', { durationMs: 240 }));
    }
    await page.mouse.down();
    await page.mouse.move(400, 200);
    await page.mouse.up();
    await resume();
    await waitIdle(page);
    expect((await saved(page)).placement.kind).toBe(fly ? 'auto' : 'map');
  }
});

for (const action of ['Place', 'Center']) {
  test('ignores a stale ' + action + ' command after entering the column', async ({ page }) => {
    await enable(page);
    await button(page, 'Place').click();
    await page.mouse.click(260, 244);
    const before = await saved(page);
    expect(before.placement.kind).toBe('map');
    const hall = projection(await frame(page)).project(4, 26);
    await page.mouse.move(hall.x, hall.y);
    await waitIdle(page);
    expect((await frame(page)).hoveredId).toBe('hall');
    await button(page, 'Column').evaluate((column: HTMLButtonElement, action) => {
      const buttons = column.parentElement!.querySelectorAll('button');
      const other = Array.from(buttons).find((item) => item.textContent === action)!;
      const { interaction } = window.appTrace.engine!;
      const stop = interaction.subscribe(() => {
        if (!interaction.hoveredId) {
          stop();
          column.click();
          other.click();
        }
      });
    }, action);
    await page.mouse.move(410, 244);
    await expect(button(page, 'Return')).toBeVisible();
    await expect(page.locator('.question-field')).toBeHidden();
    await page.mouse.click(hall.x, hall.y);
    await waitIdle(page);
    expect(await saved(page)).toEqual({ ...before, column: true });
    expect((await frame(page)).selection).toEqual(['hall']);
    await button(page, 'Box select').click();
    await expect(page.locator('.question-field')).toBeVisible();
  });
}

test('ends the armed action when linking the current selection', async ({ page }) => {
  await enable(page);
  const hall = projection(await frame(page)).project(4, 26);
  await page.mouse.click(hall.x, hall.y);
  await waitIdle(page);
  for (const mode of ['Box select', 'Place']) {
    await button(page, mode).click();
    await button(page, '+ hall').click();
    await expect(page.locator('.question-field')).toBeHidden();
    await expect(button(page, mode)).toHaveAttribute('aria-pressed', 'false');
    expect((await saved(page)).targets).toEqual(['hall']);
  }
});

test('keeps the active field below the drawer when tabbing', async ({ page }) => {
  await enable(page);
  await button(page, 'Place').click();
  await button(page, 'Close panel').click();
  await page.keyboard.press('Tab');
  const bounds = (await button(page, 'Controls').boundingBox())!;
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await expect(button(page, 'Close panel')).toBeVisible();
  expect((await saved(page)).placement).toEqual({ kind: 'auto' });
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
    const upper = await allNodesBox(page, ['block', 'court', 'tower'], 10);
    await button(page, 'Box select').click();
    await touch('touchStart', upper.from);
    await touch('touchMove', upper.to);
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

test('recovers from a lost pointerup without self-colliding on the same pointer', async ({
  page,
}) => {
  await enable(page);
  const hall = await nodeCenter(page, 'hall');
  await page.mouse.click(hall.x, hall.y);
  await waitIdle(page);
  await button(page, '+ hall').click();
  expect((await saved(page)).targets).toEqual(['hall']);

  // Move over Clear first so no intervening pointermove clears the stale entry
  // before the next pointerdown exercises active.delete(pointerId) directly.
  const clearBox = (await button(page, 'Clear').boundingBox())!;
  const clearCenter = { x: clearBox.x + clearBox.width / 2, y: clearBox.y + clearBox.height / 2 };
  await page.mouse.move(clearCenter.x, clearCenter.y);

  // Simulate a lost mouse release (pointerdown without matching pointerup).
  await page.evaluate(() => {
    window.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        button: 0,
        buttons: 1,
        bubbles: true,
      }),
    );
  });

  // Subsequent direct press on Clear with the same mouse pointer must succeed.
  await page.mouse.down();
  await page.mouse.up();
  expect((await saved(page)).targets).toEqual([]);
  // Subsequent drag of the handle must also succeed.
  const dest = { x: 340, y: 240 };
  await drag(page, await center(page), dest);
  expect(await center(page)).toEqual(dest);
  expect((await saved(page)).placement.kind).toBe('map');
});

test('cancels cleanly when setPointerCapture throws a DOMException', async ({ page }) => {
  await enable(page);
  const before = await saved(page);
  await page.evaluate(() => {
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'setPointerCapture')!;
    Object.defineProperty(Element.prototype, 'setPointerCapture', {
      configurable: true,
      value() {
        Object.defineProperty(Element.prototype, 'setPointerCapture', desc);
        throw new DOMException('Invalid pointer', 'NotFoundError');
      },
    });
  });
  await drag(page, await center(page), { x: 400, y: 260 });
  expect(await saved(page)).toEqual(before);
  await expect(page.locator('.question-field')).toBeHidden();

  // The next normal drag succeeds without any stuck pointer state.
  await drag(page, await center(page), { x: 380, y: 260 });
  expect(await center(page)).toEqual({ x: 380, y: 260 });
  expect((await saved(page)).placement.kind).toBe('map');
});

test('disarms Place or Box select when toggled off while a frame is pending', async ({ page }) => {
  await enable(page);
  for (const mode of ['Place', 'Box select'] as const) {
    await button(page, mode).click();
    await expect(button(page, mode)).toHaveAttribute('aria-pressed', 'true');
    const resume = await holdFrames(page);
    await page.evaluate(() => window.appTrace.engine!.panBy(10, 0));
    await button(page, mode).click();
    await resume();
    await waitIdle(page);
    await expect(button(page, mode)).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('.question-field')).toBeHidden();
    await expect(page.locator('.question-message')).toHaveText('Cancelled.');
  }
});
