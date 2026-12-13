import { expect, test, type Page } from '@playwright/test';
import { rendered, runtimePage } from './runtime-fixture.js';

async function open(page: Page, kind: 'graph' | 'scene') {
  await runtimePage(page);
  const lab = await page.evaluateHandle((kind) => {
    const { layout, mount } = window.runtimeLab;
    const input = (id: string) => ({
      containers: [{ id: 'root', parentId: null }],
      nodes: [{ id, containerId: 'root' }],
      landmarks: [],
      edges: [],
    });
    const scene = (id: string) => layout.packScene(layout.layoutGraph(input(id)).scene);
    const graph = (id: string) => ({
      input: input(id),
      version: { source: id, view: 'v', data: 'd', access: 'a', layout: 'l' },
    });
    const options = { lod: { maxInstances: 4096 } };
    const changes: (string | null)[] = [];
    const hooks: { selected?: () => void } = {};
    const initial = kind === 'scene' ? scene('A') : null;
    const engine = mount({
      ...options,
      ...(initial ? { scene: initial } : { graph: graph('A') }),
      viewMode: 'plan',
      interaction: {
        onHoverChange: (event) => changes.push(event.next?.id ?? null),
        onSelectionChange: (event) => {
          if (event.source === 'pointer') {
            hooks.selected?.();
          }
        },
      },
    });
    const surface = window.runtimeLab.canvas.parentElement!;
    function move(id: string) {
      const { minU, maxU, minV, maxV } = engine.interaction.getTarget(id)!.bounds;
      const { x, y } = engine.project((minU + maxU) / 2, (minV + maxV) / 2, 0, { x: 0, y: 0 });
      return new PointerEvent('pointermove', { pointerType: 'mouse', clientX: x, clientY: y });
    }
    function onHit(phase: 'pointerdown' | 'pointermove' | 'pointerup', action: () => void) {
      const node = initial!.nodes[0]!;
      const id = node.id;
      surface.addEventListener(
        phase,
        () => {
          Object.defineProperty(node, 'id', {
            get() {
              Object.defineProperty(node, 'id', { value: id });
              action();
              return id;
            },
          });
        },
        { capture: true, once: true },
      );
    }
    return { changes, engine, graph, scene, options, surface, move, initial, hooks, onHit };
  }, kind);
  await rendered(page);
  return lab;
}

for (const action of ['blur', 'move', 'replace graph', 'replace scene'] as const) {
  test(`respects nested input during pointerup when selection triggers ${action}`, async ({
    page,
  }) => {
    const lab = await open(page, action === 'replace scene' ? 'scene' : 'graph');
    const { x, y } = await lab.evaluate(({ hooks, engine, scene, surface, move }, action) => {
      hooks.selected = () => {
        if (action === 'blur') {
          document.getElementById('sentinel')!.focus();
        } else if (action === 'move') {
          surface.dispatchEvent(
            new PointerEvent('pointermove', { pointerType: 'mouse', clientX: 1, clientY: 1 }),
          );
        } else {
          engine.setScene(scene('B'));
        }
      };
      const { clientX, clientY } = move('A');
      return { x: clientX, y: clientY };
    }, action);
    await page.mouse.click(x, y);
    if (action === 'blur') {
      await expect(page.locator('#sentinel')).toBeFocused();
    }
    const before = await lab.evaluate(({ engine }) => {
      const { frameId } = engine.getStats();
      engine.panBy(1, 1);
      engine.interaction.clearSelection();
      return frameId;
    });
    await rendered(page, before);
    const state = await lab.evaluate(({ engine, changes }) => ({
      replaced: !!engine.interaction.getTarget('B'),
      hover: engine.interaction.hoveredId,
      changes,
    }));
    expect(state.replaced).toBe(action.startsWith('replace'));
    // Only an explicit scene inherits the previous explicit scene's pointer.
    expect(state.hover).toBe(action === 'replace scene' ? 'B' : null);
    if (action === 'blur' || action === 'move') {
      expect(state.changes).toEqual(['A', null]);
    }
  });
}

for (const phase of ['pointerdown', 'pointermove', 'pointerup'] as const) {
  test(`respects nested input during a ${phase} hit test`, async ({ page }) => {
    const lab = await open(page, 'scene');
    const { x, y, center } = await lab.evaluate(({ engine, surface, move }) => {
      surface.focus();
      const { minU, minV, maxV } = engine.interaction.getTarget('A')!.bounds;
      const { x, y } = engine.project(minU, (maxV + minV) / 2, 0, { x: 0, y: 0 });
      return { x: x + 2, y, center: move('A').clientX };
    });
    await page.mouse.move(x, y);
    expect(await lab.evaluate(({ engine }) => engine.interaction.hoveredId)).toBe('A');
    if (phase !== 'pointerdown') {
      await page.mouse.down();
    }
    await lab.evaluate(
      ({ onHit, surface }, { phase, x, y }) => {
        onHit(phase, () => {
          if (phase === 'pointerdown') {
            document.getElementById('sentinel')!.focus();
          } else {
            // Cross the target boundary, staying within the tap radius
            // on move or starting a drag while testing the release.
            surface.dispatchEvent(
              new PointerEvent('pointermove', {
                pointerId: 1,
                pointerType: 'mouse',
                buttons: 1,
                clientX: x - (phase === 'pointermove' ? 3 : 20),
                clientY: y,
              }),
            );
          }
        });
      },
      { phase, x, y },
    );
    if (phase === 'pointerdown') {
      await page.mouse.down();
      expect(await lab.evaluate(({ surface }) => surface.hasPointerCapture(1))).toBe(false);
      await expect(page.locator('#sentinel')).toBeFocused();
    } else if (phase === 'pointermove') {
      await page.mouse.move(x + 1, y);
      expect(await lab.evaluate(({ engine }) => engine.interaction.hoveredId)).toBe('root');
    }
    await page.mouse.up();
    const dx = phase === 'pointerup' ? -20 : 0;
    expect(await lab.evaluate(({ move }) => move('A').clientX)).toBeCloseTo(center + dx);
    expect(await lab.evaluate(({ engine }) => engine.interaction.selection)).toEqual([]);
  });
}

for (const action of ['page', 'button', 'shadow', 'restored', 'redirect', 'blur'] as const) {
  test(`respects focus changes on the first press (${action})`, async ({ page }) => {
    const lab = await open(page, 'scene');
    const focused = await lab.evaluateHandle(({ onHit }, action) => {
      const { host } = window.runtimeLab;
      const next = document.getElementById('sentinel')!;
      const previous = host.appendChild(document.createElement('button'));
      previous.style.cssText = 'position: absolute; left: 700px';
      if (action === 'shadow') {
        // Moving focus between these buttons leaves document.activeElement unchanged.
        const owner = document.body.appendChild(document.createElement('div'));
        host.style.cssText = 'width: 640px; height: 420px';
        next.style.cssText = 'position: absolute; left: 650px';
        owner.attachShadow({ mode: 'closed' }).append(host);
      }
      if (action !== 'page') {
        previous.focus();
      }
      if (action === 'blur') {
        onHit('pointerdown', () => previous.blur());
        return () => document.activeElement === document.body;
      }
      if (action === 'redirect') {
        previous.addEventListener('blur', () => next.focus(), { once: true });
      } else {
        onHit('pointerdown', () => {
          next.focus();
          if (action === 'restored') {
            previous.focus();
          }
        });
      }
      return () => (action === 'restored' ? previous : next).matches(':focus');
    }, action);
    const { x, y } = await lab.evaluate(({ move }) => {
      const { clientX, clientY } = move('A');
      return { x: clientX, y: clientY };
    });
    await page.mouse.move(x, y);
    expect(await lab.evaluate(({ engine }) => engine.interaction.hoveredId)).toBe('A');
    await page.mouse.down();
    expect(await focused.evaluate((check) => check())).toBe(true);
    expect(await lab.evaluate(({ surface }) => surface.hasPointerCapture(1))).toBe(false);
    await page.mouse.up();
    expect(await lab.evaluate(({ engine }) => engine.interaction.selection)).toEqual([]);
    await page.mouse.click(x, y);
    expect(await lab.evaluate(({ surface }) => surface.matches(':focus'))).toBe(true);
    expect(await lab.evaluate(({ engine }) => engine.interaction.selection)).toEqual(['A']);
  });
}

for (const gesture of ['tap', 'pan']) {
  test(`keeps a native ${gesture} during a hover override`, async ({ page }) => {
    const lab = await open(page, 'scene');
    const { x, y } = await lab.evaluate(({ engine, move, onHit }) => {
      onHit('pointerdown', () => engine.interaction.setHover(null));
      const { clientX, clientY } = move('A');
      return { x: clientX, y: clientY };
    });
    await page.mouse.move(x, y);
    await page.mouse.down();
    expect(await lab.evaluate(({ changes }) => changes.slice(0, 2))).toEqual(['A', null]);
    expect(await lab.evaluate(({ surface }) => surface.hasPointerCapture(1))).toBe(true);
    const dx = gesture === 'pan' ? 20 : 0;
    if (dx) {
      await page.mouse.move(x + dx, y);
    }
    await page.mouse.up();
    expect(await lab.evaluate(({ move }) => move('A').clientX)).toBeCloseTo(x + dx);
    expect(await lab.evaluate(({ engine }) => engine.interaction.selection)).toEqual(
      dx ? [] : ['A'],
    );
  });
}

for (const action of ['hover', 'click', 'pan', 'subscriber', 'keyboard subscriber'] as const) {
  test(`rechecks ownership when a ${action} target getter opens another graph`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const lab = await open(page, 'scene');
    const { x, y } = await lab.evaluate(({ move }) => {
      const { clientX, clientY } = move('A');
      return { x: clientX, y: clientY };
    });
    const click = action === 'click' || action === 'subscriber';
    if (click) {
      await page.mouse.move(x, y);
      await page.mouse.down();
    } else if (action === 'keyboard subscriber') {
      await lab.evaluate(({ surface }) => surface.focus());
      await page.keyboard.press('End');
      expect(await lab.evaluate(({ engine }) => engine.interaction.focusedId)).toBe('A');
    } else if (action === 'pan') {
      await page.mouse.move(x + 115, y);
    }
    const probe = await lab.evaluateHandle(({ engine, graph, initial, options }, action) => {
      const interaction = engine.interaction;
      const record = initial!.fragments[0]!;
      const id = record.logicalContainerId;
      let replacedAt = -1;
      let subscriber = false;
      const subscribed = action.endsWith('subscriber');
      if (subscribed) {
        interaction.subscribe(() => {
          if (interaction.selection.length) {
            subscriber = true;
            // A direct call from a host callback must still report the failure.
            interaction.getTarget('A');
          }
        });
      }
      Object.defineProperty(record, 'logicalContainerId', {
        get() {
          if (replacedAt < 0 && (!subscribed || subscriber)) {
            replacedAt = engine.getStats().frameId;
            engine.setGraph(graph('B'), options);
          }
          return id;
        },
      });
      const before = engine.getStats().frameId;
      if (action === 'pan') {
        engine.panBy(115, 0);
      }
      return { before, replacedAt: () => replacedAt };
    }, action);
    if (click) {
      await page.mouse.up();
    } else if (action === 'keyboard subscriber') {
      await page.keyboard.press('Enter');
    } else if (action === 'hover') {
      await page.mouse.move(x, y);
    }
    await expect
      .poll(() => lab.evaluate(({ engine }) => engine.interaction.getTarget('B')?.id))
      .toBe('B');
    const { before, replacedAt } = await probe.evaluate(({ before, replacedAt }) => ({
      before,
      replacedAt: replacedAt(),
    }));
    expect(replacedAt).toBeGreaterThan(0);
    if (action === 'pan') {
      expect(replacedAt).toBe(before);
    }
    const state = () =>
      lab.evaluate(({ engine }) => ({
        hover: engine.interaction.hoveredId,
        selection: engine.interaction.selection,
      }));
    expect(await state()).toEqual({ hover: null, selection: [] });
    await page.mouse.click(x, y);
    expect(await state()).toEqual({ hover: 'B', selection: ['B'] });
    expect(errors).toEqual(
      action.endsWith('subscriber') ? ['Interaction installation changed'] : [],
    );
  });
}

for (const action of ['pointerleave', 'blur'] as const) {
  test(`drops an interrupted hover clear on ${action}`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const lab = await open(page, 'scene');
    const { x, y } = await lab.evaluate(({ engine }) =>
      engine.project(0.5, 0.5, 0, { x: 0, y: 0 }),
    );
    await page.mouse.click(x, y);
    const result = await lab.evaluate(({ engine, graph, initial, options, surface }, action) => {
      const { selection, hoveredId } = engine.interaction;
      const record = initial!.fragments[0]!;
      const u = record.u;
      let replaced = false;
      // Clearing hover rebuilds the still-selected container's outline.
      Object.defineProperty(record, 'u', {
        get() {
          if (!replaced) {
            replaced = true;
            engine.setGraph(graph('B'), options);
          }
          return u;
        },
      });
      if (action === 'blur') {
        surface.blur();
      } else {
        surface.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }));
      }
      return { selection, hoveredId, replaced };
    }, action);
    expect(result).toEqual({ selection: ['root'], hoveredId: 'root', replaced: true });
    await expect
      .poll(() => lab.evaluate(({ engine }) => engine.interaction.getTarget('B')?.id))
      .toBe('B');
    expect(await lab.evaluate(({ engine }) => engine.interaction.hoveredId)).toBeNull();
    expect(errors).toEqual([]);
  });
}

test('aborts a stationary pointer recheck that disposes the engine', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const lab = await open(page, 'scene');
  const before = await lab.evaluate(({ engine, initial, surface, move }) => {
    surface.dispatchEvent(move('A'));
    const node = initial!.nodes[0]!;
    const id = node.id;
    Object.defineProperty(node, 'id', {
      get() {
        engine.dispose();
        return id;
      },
    });
    engine.panBy(1, 1);
    return engine.getStats().frameId;
  });
  await expect.poll(() => lab.evaluate(({ engine }) => engine.getStats().state)).toBe('disposed');
  expect(await lab.evaluate(({ engine }) => engine.getStats().frameId)).toBe(before);
  expect(errors).toEqual([]);
});

test('remembers a pointer exit between explicit scenes and ignores moves before a graph opens', async ({
  page,
}) => {
  const lab = await open(page, 'scene');
  const before = await lab.evaluate(({ engine, scene, options, surface, move }) => {
    surface.dispatchEvent(move('A'));
    engine.setScene(scene('B'), options);
    surface.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }));
    return engine.getStats().frameId;
  });
  await rendered(page, before);
  expect(await lab.evaluate(({ changes }) => changes)).toEqual(['A', null]);
  const next = await lab.evaluate(({ engine, graph, options, surface, move }) => {
    const event = move('B');
    engine.setGraph(graph('C'), options);
    surface.dispatchEvent(event);
    return engine.getStats().frameId;
  });
  await rendered(page, next);
  expect(await lab.evaluate(({ engine }) => engine.interaction.hoveredId)).toBeNull();
  await lab.evaluate(({ surface, move }) => surface.dispatchEvent(move('C')));
  expect(await lab.evaluate(({ changes }) => changes)).toEqual(['A', null, 'C']);
});

test('blocks native navigation from context loss until the graph is presented again', async ({
  page,
}) => {
  await open(page, 'graph');
  await page.mouse.move(160, 160);
  await page.mouse.down();
  const loss = await page.evaluate(async () => {
    const { canvas, engine, gl, ticks } = window.runtimeLab;
    const surface = canvas.parentElement!;
    const point = () => engine.project(0, 0, 0, { x: 0, y: 0 });
    const before = point();
    const frameId = engine.getStats().frameId;
    const captured = surface.hasPointerCapture(1);
    const extension = gl.getExtension('WEBGL_lose_context')!;
    const lost = new Promise<void>((resolve) =>
      canvas.addEventListener('webglcontextlost', () => resolve(), { once: true }),
    );
    extension.loseContext();
    // The drag still has capture in the gap before webglcontextlost is dispatched.
    for (const type of ['pointermove', 'pointerup']) {
      surface.dispatchEvent(
        new PointerEvent(type, {
          pointerId: 1,
          pointerType: 'mouse',
          clientX: 240,
          clientY: 200,
          buttons: type === 'pointermove' ? 1 : 0,
        }),
      );
    }
    const immediate = point();
    await lost;
    const key = new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true });
    const wheel = new WheelEvent('wheel', {
      clientX: 200,
      clientY: 200,
      deltaY: 100,
      cancelable: true,
    });
    surface.dispatchEvent(key);
    surface.dispatchEvent(wheel);
    const during = point();
    engine.panBy(5, 0);
    const requested = point();
    await ticks(1);
    extension.restoreContext();
    return {
      before,
      immediate,
      during,
      requested,
      frameId,
      captured,
      consumed: key.defaultPrevented || wheel.defaultPrevented,
    };
  });
  await page.mouse.up();
  expect(loss.captured).toBe(true);
  expect(loss.immediate).toEqual(loss.before);
  expect(loss.during).toEqual(loss.before);
  expect(loss.consumed).toBe(false);
  expect(loss.requested.x).toBeCloseTo(loss.before.x + 5);
  await rendered(page, loss.frameId);
  const origin = () =>
    page.evaluate(() => window.runtimeLab.engine.project(0, 0, 0, { x: 0, y: 0 }));
  expect(await origin()).toEqual(loss.requested);
  await page.keyboard.press('ArrowRight');
  expect((await origin()).x).toBeCloseTo(loss.requested.x - 48);
});
