import type { Page } from '@playwright/test';
import type { SceneOptions } from 'strategl';
import type { SceneSnapshot } from 'strategl/layout';
import { expect, frame, openApp, projection, test, waitIdle } from './app-fixture.js';
import {
  allNodesBox,
  key,
  query,
  button,
  show,
  lines,
  marker,
  nodeCenter,
  saved,
  links,
  center,
  drag,
  enable,
  expectContextLoss,
} from './question-fixture.js';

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

for (const replace of [true, false]) {
  test(
    'rejects a resolved visit if the scene is ' + (replace ? 'replaced' : 'removed'),
    async ({ page }) => {
      await openApp(page, query.replace('shared-corridors', 'routed-plan'));
      const plan = await page.evaluateHandle(() => window.appTrace.scene!.diagram!);
      await page.getByLabel('Scene preset').selectOption('shared-corridors');
      await waitIdle(page);
      const same = await show(page).evaluate(
        (toggle: HTMLInputElement, { plan, replace }) => {
          const engine = window.appTrace.engine!;
          const { interaction } = engine;
          const get = interaction.getTarget;
          let retained: boolean | undefined;
          // A nested installation may still owe a notification.
          const stop = interaction.subscribe(() => {
            stop();
            interaction.getTarget = (id) => {
              interaction.getTarget = get;
              const target = get(id);
              if (replace) {
                engine.setScene(plan);
              } else {
                engine.setScene(null);
              }
              retained = interaction === engine.interaction;
              return target;
            };
            toggle.click();
          });
          interaction.select('tower');
          return retained;
        },
        { plan, replace },
      );
      expect(same).toBe(replace);
      await expect(show(page)).toHaveCount(0);
      expect(await saved(page)).toBeNull();
    },
  );
}

test('rejects activation when a benchmark unmounts the switch during scene confirmation', async ({
  page,
}) => {
  await openApp(page, query);
  const removed = await show(page).evaluate((toggle: HTMLInputElement) => {
    const { interaction } = window.appTrace.engine!;
    const get = interaction.getTarget;
    let removed = false;
    interaction.getTarget = (id) => {
      interaction.getTarget = get;
      Array.from(document.querySelectorAll('button'))
        .find((button) => button.textContent === 'Run benchmark')!
        .click();
      removed = !toggle.isConnected;
      document.querySelector<HTMLButtonElement>('.run-state button')!.click();
      return get(id);
    };
    toggle.click();
    return removed;
  });
  expect(removed).toBe(true);
  await expect(show(page)).not.toBeChecked();
  await expect(marker(page)).toHaveCount(0);
  expect(await saved(page)).toBeNull();
});

for (const command of ['Clear', 'Center']) {
  test('drops ' + command + ' if the question closes during its map read', async ({ page }) => {
    await enable(page);
    const hall = await nodeCenter(page, 'hall');
    await page.mouse.click(hall.x, hall.y);
    await waitIdle(page);
    await button(page, '+ hall').click();
    const before = await saved(page);
    const action = button(page, command);
    for (const reason of ['benchmark', 'toggle']) {
      await action.focus();
      const observed = await action.evaluateHandle(
        (target, { command, reason, key }) => {
          const engine = window.appTrace.engine!;
          const result = { interrupted: false };
          function interrupt() {
            if (reason === 'benchmark') {
              const run = Array.from(document.querySelectorAll('button')).find(
                (button) => button.textContent === 'Run benchmark',
              )!;
              run.click();
              result.interrupted =
                !target.isConnected && !document.querySelector('.question-layer');
              document.querySelector<HTMLButtonElement>('.run-state button')!.click();
            } else {
              const toggle = document.querySelector<HTMLInputElement>('.question-tools input')!;
              toggle.click();
              result.interrupted = !(JSON.parse(localStorage.getItem(key)!) as { enabled: boolean })
                .enabled;
              toggle.click();
            }
          }
          target.addEventListener(
            'click',
            () => {
              if (command === 'Clear') {
                const read = engine.getPresentedCamera.bind(engine);
                engine.getPresentedCamera = () => {
                  engine.getPresentedCamera = read;
                  interrupt();
                  return read();
                };
              } else {
                const pick = engine.pickPresented.bind(engine);
                engine.pickPresented = (...args) => {
                  engine.pickPresented = pick;
                  interrupt();
                  return pick(...args);
                };
              }
            },
            { once: true },
          );
          return result;
        },
        { command, reason, key },
      );
      await page.keyboard.press('Enter');
      expect(await observed.jsonValue()).toEqual({ interrupted: true });
      await expect(marker(page)).toBeVisible();
      await expect(button(page, 'Focus hall')).toBeEnabled();
      expect(await saved(page)).toEqual(before);
    }
    await action.press('Enter');
    expect(await saved(page)).toMatchObject(
      command === 'Clear' ? { targets: [] } : { placement: { kind: 'map' } },
    );
  });
}

test('withdraws the field across import cancellation and restores it after a benchmark visit', async ({
  page,
}) => {
  await enable(page);
  const box = await allNodesBox(page);
  await button(page, 'Box select').click();
  await drag(page, box.from, box.to);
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
  // Moving focus inside <main> during an active benchmark must not trigger
  // shared-corridors visit verification or tear down the benchmark scene.
  await page.getByRole('button', { name: 'Performance and state' }).focus();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  await expect(button(page, 'Cancel benchmark')).toBeVisible();
  await expect(page.getByText(/Scene unavailable/)).toHaveCount(0);
  await button(page, 'Cancel benchmark').click();
  await waitIdle(page);
  await expect(marker(page)).toBeVisible();
  await expect(lines(page)).not.toBeChecked();
  expect(await saved(page)).toEqual(before);
  await lines(page).check();
  expect(await links(page)).toEqual(before.targets);
});

function watchNextMap(page: Page) {
  return page.evaluateHandle(() => {
    const engine = window.appTrace.engine!;
    const original = Object.getOwnPropertyDescriptor(engine, 'setScene')!;
    let ref: WeakRef<SceneSnapshot>;
    Object.defineProperty(engine, 'setScene', {
      value(snapshot: SceneSnapshot, options: SceneOptions) {
        Object.defineProperty(engine, 'setScene', original);
        ref = new WeakRef(snapshot);
        engine.setScene(snapshot, options);
      },
    });
    return () => ref.deref();
  });
}

async function enterSharedMap(page: Page) {
  await openApp(page, query.replace('shared-corridors', 'prisms-100'));
  const installed = await watchNextMap(page);
  await page.getByLabel('Scene preset').selectOption('shared-corridors');
  await waitIdle(page);
  await show(page).check();
  expect(await installed.evaluate((read) => !!read())).toBe(true);
  return installed;
}

async function collect(page: Page) {
  const client = await page.context().newCDPSession(page);
  await client.send('HeapProfiler.collectGarbage');
  await client.detach();
}

test('releases the incoming snapshot if disposal interrupts its installation', async ({ page }) => {
  await openApp(page, query.replace('shared-corridors', 'prisms-100'));
  const installed = await watchNextMap(page);
  await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    const stop = engine.interaction.subscribe(() => {
      if (engine.interaction.getTarget('hall')) {
        stop();
        engine.dispose();
      }
    });
  });
  await page.getByLabel('Scene preset').selectOption('shared-corridors');
  await expectContextLoss(page);
  await expect(page.getByRole('alert')).toContainText('Reload');
  await page.evaluate(() => {
    window.appTrace.scene = null;
    window.appTrace.frames.length = 0;
  });
  await button(page, 'Controls').click();
  await button(page, 'Controls').click();
  await collect(page);
  expect(await installed.evaluate((read) => !!read())).toBe(false);
});

for (const visit of [
  'Back from a pyramid',
  'Back from a graph',
  'Back from a revoked graph',
  'navigation during graph revocation',
  'navigation while releasing graph buffers',
  'scene withdrawal',
]) {
  test('drops the previous preview boundary after ' + visit, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 720 });
    await openApp(page, query);
    await show(page).check();
    await button(page, 'Close panel').click();
    const hall = projection(await frame(page)).project(4, 26);
    await page.mouse.click(hall.x, hall.y);
    await button(page, 'Controls').click();
    await button(page, '+ hall').click();
    const preset = page.getByLabel('Scene preset');
    const back = visit !== 'scene withdrawal';
    const previous = page.url();
    if (back) {
      await button(page, 'Close panel').click();
      await page.evaluate(() => history.pushState(null, '', location.href));
      await button(page, 'Controls').click();
      await preset.selectOption(
        visit === 'Back from a pyramid' ? 'precomputed' : 'progressive-mixed',
      );
      await waitIdle(page);
    }
    await button(page, 'Assets').click();
    await page.waitForFunction(() => window.appTrace.previews.length > 0);
    await waitIdle(page);
    if (
      visit === 'navigation during graph revocation' ||
      visit === 'navigation while releasing graph buffers'
    ) {
      await page.evaluate(
        ({ url, duringRelease }) => {
          const engine = window.appTrace.engine!;
          const navigate = () => {
            history.replaceState(null, '', url);
            window.dispatchEvent(new PopStateEvent('popstate'));
          };
          if (duringRelease) {
            // The controller can lose its installation before the graph
            // has reported revocation to the application.
            const gl = window.appTrace.contexts.values().next().value!;
            const remove = gl.deleteBuffer.bind(gl);
            gl.deleteBuffer = (buffer) => {
              gl.deleteBuffer = remove;
              remove(buffer);
              navigate();
            };
          } else {
            const { interaction } = engine;
            const stop = interaction.subscribe(() => {
              if (!interaction.installation) {
                stop();
                navigate();
              }
            });
          }
          engine.revokeGraph();
        },
        { url: previous, duringRelease: visit === 'navigation while releasing graph buffers' },
      );
    } else if (back) {
      if (visit === 'Back from a revoked graph') {
        await page.evaluate(() => window.appTrace.engine!.revokeGraph());
        await expect(page.locator('.assets-wait')).toBeVisible();
      }
      await page.goBack();
      await button(page, 'Controls').click();
    } else {
      await page.evaluate(() => window.appTrace.engine!.setScene(null));
      // The next preview update against the withdrawn scene detects revocation cleanly.
      await page.getByRole('checkbox', { name: 'Ports' }).click();
      await expect(page.locator('.assets-wait')).toContainText('Scene unavailable');
      await button(page, 'Controls').click();
      await preset.selectOption('prisms-100');
      await waitIdle(page);
      await preset.selectOption('shared-corridors');
    }
    await waitIdle(page);
    await expect(preset).toHaveValue('shared-corridors');
    expect(await page.evaluate(() => window.appTrace.previews)).toEqual([]);
    await lines(page).check();
    await button(page, 'Center').click();
    await expect(page.locator('.question-message')).toHaveText('Placed at the center.');
    await button(page, 'Close panel').click();
    await waitIdle(page);
    await expect(marker(page)).toBeVisible();
    await expect.poll(() => links(page)).toEqual(['hall']);
  });
}

test('discards a preview batch revoked while scheduling its first frame', async ({ page }) => {
  await enable(page);
  await waitIdle(page);
  await button(page, 'Assets').evaluate((assets: HTMLButtonElement) => {
    const request = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => {
      window.requestAnimationFrame = request;
      window.appTrace.engine!.setScene(null);
      return request(callback);
    };
    assets.click();
  });
  await expect(page.locator('.assets-wait')).toContainText('Scene unavailable');
  expect(await page.evaluate(() => window.appTrace.previews)).toEqual([]);
  await button(page, 'Controls').click();
  const preset = page.getByLabel('Scene preset');
  await preset.selectOption('prisms-100');
  await waitIdle(page);
  await preset.selectOption('shared-corridors');
  await waitIdle(page);
  await button(page, 'Center').click();
  await expect(page.locator('.question-message')).toHaveText('Placed at the center.');
  await button(page, 'Assets').click();
  await page.waitForFunction(() => window.appTrace.previews.length > 0);
});

for (const interrupt of ['replace', 'cancel']) {
  test('checks the visit after loading the benchmark on ' + interrupt, async ({ page }) => {
    await openApp(page, query.replace('shared-corridors', 'routed-plan'));
    const plan = await page.evaluateHandle(() => window.appTrace.scene!.diagram!);
    const preset = page.getByLabel('Scene preset');
    await preset.selectOption('shared-corridors');
    await waitIdle(page);
    await show(page).check();
    const before = await saved(page);
    const check = await button(page, 'Run benchmark').evaluateHandle(
      (run: HTMLButtonElement, { plan, interrupt }) => {
        const engine = window.appTrace.engine!;
        const { interaction } = engine;
        const get = interaction.getTarget;
        let interrupted = false;
        run.click();
        // A mistaken start should fail immediately instead of running the suite.
        document.hasFocus = () => false;
        interaction.getTarget = (id) => {
          const target = get(id);
          if (id === 'lower' && document.querySelector('.run-state')) {
            interaction.getTarget = get;
            if (interrupt === 'replace') {
              engine.setScene(plan);
            } else {
              document.querySelector<HTMLButtonElement>('.run-state button')!.click();
            }
            interrupted = true;
          }
          return target;
        };
        return () => interrupted;
      },
      { plan, interrupt },
    );
    await expect(page.locator('.run-state')).toHaveCount(0);
    await page.evaluate(() => Reflect.deleteProperty(document, 'hasFocus'));
    expect(await check.evaluate((interrupted) => interrupted())).toBe(true);
    await expect(page.getByRole('link', { name: 'Download report' })).toHaveCount(0);
    if (interrupt === 'replace') {
      await expect(show(page)).toHaveCount(0);
      await expect(page.getByRole('alert')).toContainText('Scene unavailable');
      await preset.selectOption('prisms-100');
      await waitIdle(page);
      await preset.selectOption('shared-corridors');
    }
    await waitIdle(page);
    await expect(marker(page)).toBeVisible();
    expect(await saved(page)).toEqual(before);
  });
}

test('aborts benchmark start when the scene is revoked by focus during benchmark import', async ({
  page,
}) => {
  await enable(page);
  let markStarted!: () => void;
  const importStarted = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let releaseImport!: () => void;
  const importReleased = new Promise<void>((resolve) => {
    releaseImport = resolve;
  });
  const pattern = 'https://workbench.test/assets/benchmark-*.js';
  await page.route(
    pattern,
    async (route) => {
      markStarted();
      await importReleased;
      await route.fallback();
    },
    { times: 1 },
  );
  try {
    await button(page, 'Run benchmark').click();
    await importStarted;
    const framesBefore = await page.evaluate(() => {
      window.appTrace.engine!.setScene(null);
      return window.appTrace.frames.length;
    });
    // Trigger checkAfterFocus while the benchmark module is still loading so
    // verifyVisit transitions source to unavailable before ownsActiveScene runs.
    await page.getByRole('button', { name: 'Performance and state' }).focus();
    await expect(page.getByRole('button', { name: 'Performance and state' })).toContainText(
      'MAP UNAVAILABLE',
    );
    releaseImport();
    await expect(page.locator('.run-state')).toHaveCount(0);
    await expect(show(page)).toHaveCount(0);
    await expect(page.getByRole('alert')).toContainText('Scene unavailable');
    await expect(page.getByText(/Benchmark failed|Diagnostic run|Invalid run/)).toHaveCount(0);
    expect(await page.evaluate(() => window.appTrace.frames.length)).toBe(framesBefore);
  } finally {
    releaseImport();
    await page.unroute(pattern);
  }
});

test('does not resurrect a revoked routed-plan when cancelling benchmark import', async ({
  page,
}) => {
  await openApp(page, query.replace('shared-corridors', 'routed-plan'));
  let markStarted!: () => void;
  const importStarted = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let releaseImport!: () => void;
  const importReleased = new Promise<void>((resolve) => {
    releaseImport = resolve;
  });
  const pattern = 'https://workbench.test/assets/benchmark-*.js';
  await page.route(
    pattern,
    async (route) => {
      markStarted();
      await importReleased;
      await route.fallback();
    },
    { times: 1 },
  );
  try {
    await button(page, 'Run benchmark').click();
    await importStarted;
    await page.evaluate(() => window.appTrace.engine!.setScene(null));
    await button(page, 'Cancel benchmark').click();
    await expect(page.locator('.run-state')).toHaveCount(0);
    await expect(page.getByText('Diagram unavailable.')).toBeVisible();
    await expect(button(page, 'Run benchmark')).toBeDisabled();
    expect(await page.evaluate(() => window.appTrace.engine!.getPresentedCamera())).toBeNull();
  } finally {
    releaseImport();
    await page.unroute(pattern);
  }
});

test('releases the map when a benchmark report outlives the question', async ({ page }) => {
  const installed = await enterSharedMap(page);
  const preset = page.getByLabel('Scene preset');
  await button(page, 'Run benchmark').evaluate((run: HTMLButtonElement) => {
    run.click();
    document.hasFocus = () => false;
  });
  await expect(page.getByText(/Benchmark tab is not active/)).toBeVisible();
  await page.evaluate(() => Reflect.deleteProperty(document, 'hasFocus'));
  await expect(marker(page)).toBeVisible();
  expect(await installed.evaluate((read) => !!read())).toBe(true);
  for (const scene of ['prisms-100', 'spatial-summaries']) {
    await preset.selectOption(scene);
    await waitIdle(page);
  }
  await expect(page.getByRole('link', { name: 'Download report' })).toBeVisible();
  await collect(page);
  expect(await installed.evaluate((read) => !!read())).toBe(false);
});

test('releases the snapshot behind disabled controls after a terminal failure', async ({
  page,
}) => {
  const installed = await enterSharedMap(page);
  await page.evaluate(() => {
    const trace = window.appTrace;
    const [context] = trace.contexts;
    Object.defineProperty(context!, 'clear', {
      value() {
        throw new Error('Injected drawing failure');
      },
    });
    trace.engine!.panBy(5, 0);
  });
  await expect(page.getByRole('alert')).toContainText('Reload');
  await expect(show(page)).toHaveCount(0);
  await page.evaluate(() => {
    window.appTrace.scene = null;
    window.appTrace.frames.length = 0;
  });
  // Let React retire the previous props while the disabled routes stay mounted.
  await button(page, 'Controls').click();
  await button(page, 'Controls').click();
  await expect(button(page, 'A')).toBeDisabled();
  await collect(page);
  expect(await installed.evaluate((read) => !!read())).toBe(false);
});

test('rejects a previous visit even when its IDs, fragments and routes still match', async ({
  page,
}) => {
  const installed = await enterSharedMap(page);
  const earlier = await installed.evaluateHandle((read) => structuredClone(read()!));
  const hall = await nodeCenter(page, 'hall');
  await page.mouse.click(hall.x, hall.y);
  await button(page, '+ hall').click();
  const preset = page.getByLabel('Scene preset');
  await preset.selectOption('placement-modes');
  await waitIdle(page);
  await expect(show(page)).toHaveCount(0);
  await preset.selectOption('shared-corridors');
  await waitIdle(page);
  await lines(page).check();
  await expect.poll(() => links(page)).toEqual(['hall']);
  const sameFragment = await earlier.evaluate((snapshot) => {
    const engine = window.appTrace.engine!;
    const fragment = snapshot.fragments.at(-1)!;
    const target = engine.interaction.getTarget(fragment.logicalContainerId);
    const matches =
      target?.kind === 'container' &&
      target.storage === 'snapshot' &&
      target.fragmentIds[0] === fragment.fragmentId &&
      target.geometryRevision !== snapshot.geometryRevision;
    engine.setScene(snapshot, { routing: true, lod: { maxInstances: 512 } });
    return matches;
  });
  expect(sameFragment).toBe(true);
  await expect(page.getByRole('alert')).toContainText('Scene unavailable');
  await expect(show(page)).toHaveCount(0);
  expect(await links(page)).toEqual([]);
  expect((await saved(page)).targets).toEqual(['hall']);
});

test('withdraws shared commands if a replacement kept the fragment but dropped routing', async ({
  page,
}) => {
  const installed = await enterSharedMap(page);
  const hall = await nodeCenter(page, 'hall');
  await page.mouse.click(hall.x, hall.y);
  await button(page, '+ hall').click();
  await installed.evaluate((read) => window.appTrace.engine!.setScene(structuredClone(read()!)));
  await waitIdle(page);
  await button(page, 'B').click();
  await expect(page.getByRole('alert')).toContainText('Scene unavailable');
  await expect(show(page)).toHaveCount(0);
  await expect(button(page, 'Run benchmark')).toBeDisabled();
  expect((await saved(page)).targets).toEqual(['hall']);
  await page.getByLabel('Scene preset').selectOption('prisms-100');
  await waitIdle(page);
  await page.getByLabel('Scene preset').selectOption('shared-corridors');
  await waitIdle(page);
  await button(page, 'B').click();
  await expect(page.getByText('B ·', { exact: false })).toContainText('shown');
});

test('keeps the original frame when a benchmark preflight temporarily resizes the map', async ({
  page,
}) => {
  await enable(page);
  const before = (await frame(page)).stats.frameId;
  await page.addStyleTag({
    content: `
    main:has(.run-state) .graph-host { transform: scale(0.9) }
    main:has(.panel):not(:focus-within) .graph-host { right: 90px !important }
  `,
  });
  await button(page, 'Run benchmark').click();
  await expect(page.getByText(/Viewport, renderer or display changed/)).toBeVisible();
  await waitIdle(page);
  await expect(marker(page)).toBeVisible();
  await expect(button(page, 'Box select')).toBeEnabled();
  expect((await frame(page)).stats.frameId).toBe(before);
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
  const box = await allNodesBox(page);
  await page.mouse.move(box.from.x, box.from.y);
  await page.mouse.down();
  await page.mouse.move(box.to.x, box.to.y);
  await expect(page.locator('.question-box')).toBeVisible();
  await page.goBack();
  await page.mouse.up();
  await expect(page.locator('.question-field')).toBeHidden();
  expect((await saved(page)).targets).toEqual(['hall']);

  await button(page, 'Box select').click();
  await expect(page.locator('.question-field')).toBeVisible();
  await page.evaluate(() => window.appTrace.engine!.setScene(null));
  // The next user attempt against the revoked map withdraws commands cleanly.
  await page.mouse.click(hall.x, hall.y);
  await expect(page.locator('.question-layer')).toBeHidden();
  await expect(page.getByRole('alert')).toContainText('Scene unavailable');
  await expect(show(page)).toHaveCount(0);
  expect(await links(page)).toEqual([]);
  expect((await saved(page)).targets).toEqual(['hall']);
});

for (const enabled of [true, false]) {
  test(
    'withdraws shared commands and previews after focus revocation with question ' +
      (enabled ? 'on' : 'off'),
    async ({ page }) => {
      if (enabled) {
        await enable(page);
        const hall = await nodeCenter(page, 'hall');
        await page.mouse.click(hall.x, hall.y);
        await button(page, '+ hall').click();
      } else {
        await openApp(page, query);
      }
      await page.getByRole('application').evaluate((surface) => {
        surface.addEventListener(
          'focus',
          () => {
            window.appTrace.engine!.setScene(null);
            // A listener can still reach the old controls before React unmounts them.
            Array.from(document.querySelectorAll('button'))
              .find((el) => el.textContent === 'A')
              ?.click();
          },
          { once: true },
        );
      });
      await button(page, enabled ? 'Focus hall' : 'Close panel').press('Enter');
      await button(page, 'Assets').click();
      await expect(page.getByText(/Scene unavailable. Choose another preset/)).toBeVisible();
      await button(page, 'Controls').click();
      await expect(button(page, 'A')).toHaveCount(0);
      await expect(button(page, 'Run benchmark')).toBeDisabled();
      const preset = page.getByLabel('Scene preset');
      await preset.selectOption('prisms-100');
      await waitIdle(page);
      await preset.selectOption('shared-corridors');
      await waitIdle(page);
      await expect(button(page, 'A')).toBeEnabled();
      await expect(show(page)).toBeChecked({ checked: enabled });
      if (enabled) {
        await expect(button(page, 'Focus hall')).toBeEnabled();
      }
    },
  );
}

test('withdraws a hidden installation removed before its first frame', async ({ page }) => {
  await openApp(page, query.replace('shared-corridors', 'routed-plan'));
  const removed = await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    return new Promise<boolean>((resolve) => {
      const observer = new MutationObserver(() => {
        if (document.querySelector('.question-tools')) {
          observer.disconnect();
          const waiting = !engine.getPresentedCamera() && !!engine.interaction.getTarget('hall');
          engine.setScene(null);
          resolve(waiting);
        }
      });
      observer.observe(document.querySelector('main')!, { childList: true, subtree: true });
      const preset = document.querySelector<HTMLSelectElement>('.controls select')!;
      preset.value = 'shared-corridors';
      preset.dispatchEvent(new Event('change', { bubbles: true }));
    });
  });
  expect(removed).toBe(true);
  await button(page, 'A').click();
  await expect(page.getByRole('alert')).toContainText('Scene unavailable');
  await expect(show(page)).toHaveCount(0);
  await expect(button(page, 'Run benchmark')).toBeDisabled();
});

test('rejects shared commands from a focus listener that replaces the map', async ({ page }) => {
  await openApp(page, query.replace('shared-corridors', 'routed-plan'));
  const plan = await page.evaluateHandle(() => window.appTrace.scene!.diagram!);
  const preset = page.getByLabel('Scene preset');
  await preset.selectOption('shared-corridors');
  await waitIdle(page);
  await show(page).check();
  const hall = await nodeCenter(page, 'hall');
  await page.mouse.click(hall.x, hall.y);
  await button(page, '+ hall').click();
  const started = await plan.evaluate((diagram) => {
    const surface = document.querySelector<HTMLElement>('[role=application]')!;
    surface.addEventListener(
      'focus',
      () => {
        window.appTrace.engine!.setScene(diagram);
        const buttons = Array.from(document.querySelectorAll('button'));
        buttons.find((button) => button.textContent === 'Clear')!.click();
        buttons.find((button) => button.textContent === 'Run benchmark')!.click();
      },
      { once: true },
    );
    surface.focus();
    return !!document.querySelector('.run-state');
  });
  expect(started).toBe(false);
  expect((await saved(page)).targets).toEqual(['hall']);
  await expect(page.getByRole('alert')).toContainText('Scene unavailable');
  await expect(button(page, 'Run benchmark')).toBeDisabled();
  await expect(button(page, 'A')).toHaveCount(0);
  await expect(show(page)).toHaveCount(0);
});

test('removes the question switch on terminal disposal', async ({ page }) => {
  await openApp(page, query);
  await expect(show(page)).not.toBeChecked();
  await page.evaluate(() => window.appTrace.engine!.dispose());
  await expectContextLoss(page);
  await expect(show(page)).toHaveCount(0);
  await expect(page.getByRole('main')).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('Reload');
  await expect(button(page, 'A')).toBeDisabled();
  await expect(page.getByLabel('Scene preset')).toBeDisabled();
  await expect(button(page, 'Light')).toBeDisabled();
});

test('keeps live status mounted across drawer switches, announces in Assets, and marks Column with data-active', async ({
  page,
}) => {
  await enable(page);
  // Column/Return uses data-active rather than aria-pressed since its label changes.
  const columnBtn = button(page, 'Column');
  await expect(columnBtn).not.toHaveAttribute('aria-pressed');
  await expect(columnBtn).not.toHaveAttribute('data-active');
  await columnBtn.click();
  const returnBtn = button(page, 'Return');
  await expect(returnBtn).not.toHaveAttribute('aria-pressed');
  await expect(returnBtn).toHaveAttribute('data-active', 'true');
  await returnBtn.click();

  // Permanent role="status" node stays mounted across drawer close/open and is not an ancestor of role="alert".
  const sameLiveNode = await page.evaluateHandle(() => document.querySelector('.question-live')!);
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new Error('Full');
    };
  });
  await button(page, 'Center').click();
  await expect(page.locator('.question-live[role="status"]')).toHaveText('Placed at the center.');
  await expect(page.locator('.question-live [role="alert"]')).toHaveCount(0);
  await expect(page.locator('.question-message [role="alert"]')).toBeVisible();

  await button(page, 'Close panel').click();
  expect(
    await sameLiveNode.evaluate((node) => node === document.querySelector('.question-live')),
  ).toBe(true);

  // Live status announcements continue working when Assets drawer is open.
  await button(page, 'Assets').click();
  await waitIdle(page);
  await drag(page, await center(page), { x: 260, y: 260 });
  await expect(page.locator('.question-live[role="status"]')).toHaveText('Placed on the map.');
  await expect(page.locator('.panel .question-message')).toContainText('Placed on the map.');
});

test('rejects preview updates when the shared scene was replaced externally', async ({ page }) => {
  await openApp(page, query.replace('shared-corridors', 'routed-plan'));
  const plan = await page.evaluateHandle(() => window.appTrace.scene!.diagram!);
  const preset = page.getByLabel('Scene preset');
  await preset.selectOption('shared-corridors');
  await waitIdle(page);
  await show(page).check();
  await button(page, 'Assets').click();
  await page.waitForFunction(() => window.appTrace.previews.length > 0);
  await waitIdle(page);

  await plan.evaluate((diagram) => window.appTrace.engine!.setScene(diagram));
  await expect(page.locator('.assets-wait')).toContainText('Scene unavailable');
  await button(page, 'Controls').click();
  await expect(show(page)).toHaveCount(0);
});

test('revokes the visit on frame when Show question is off and on focused card click after setScene(null)', async ({
  page,
}) => {
  await openApp(page, query.replace('shared-corridors', 'routed-plan'));
  const plan = await page.evaluateHandle(() => window.appTrace.scene!.diagram!);
  const preset = page.getByLabel('Scene preset');
  await preset.selectOption('shared-corridors');
  await waitIdle(page);
  await expect(show(page)).not.toBeChecked();

  // External scene replacement with Show question disabled revokes visit on next frame.
  await plan.evaluate((diagram) => window.appTrace.engine!.setScene(diagram));
  await expect(show(page)).toHaveCount(0);
  await expect(page.getByRole('alert')).toContainText('Scene unavailable');

  // Reopen shared-corridors, enable question, focus Details button, then revoke externally.
  await preset.selectOption('prisms-100');
  await waitIdle(page);
  await preset.selectOption('shared-corridors');
  await waitIdle(page);
  await show(page).check();
  await button(page, 'Close panel').click();
  const details = button(page, 'Check deadlines · Details');
  await details.focus();
  await page.evaluate(() => window.appTrace.engine!.setScene(null));
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.locator('.question-layer')).toBeHidden();
  await button(page, 'Controls').click();
  await expect(show(page)).toHaveCount(0);
  await expect(page.getByRole('alert')).toContainText('Scene unavailable');
});
