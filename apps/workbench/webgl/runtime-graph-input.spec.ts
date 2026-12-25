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
    return { changes, engine, graph, scene, options, surface, move, initial, hooks };
  }, kind);
  await rendered(page);
  return lab;
}

for (const action of ['blur', 'move', 'replace graph', 'replace scene'] as const) {
  test(`respects nested input during pointerup when selection triggers ${action}`, async ({
    page,
  }) => {
    const lab = await open(page, action === 'replace scene' ? 'scene' : 'graph');
    const { x, y, hit } = await lab.evaluate(({ hooks, engine, scene, surface, move }, action) => {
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
      return {
        x: clientX,
        y: clientY,
        hit: engine.pickPresented(engine.getStats().frameId, clientX, clientY),
      };
    }, action);
    expect(hit).toMatchObject({ kind: 'node', id: 'A' });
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

test('matches presented picking while a progressive graph is in its overview stage', async ({
  page,
}) => {
  await runtimePage(page);
  const state = await page.evaluateHandle(async () => {
    const { mount } = window.runtimeLab;
    let releaseComplete: (() => void) | undefined;
    let overviewReady!: () => void;
    const overview = new Promise<void>((resolve) => {
      overviewReady = resolve;
    });
    const stages: string[] = [];
    const engine = mount({
      viewMode: 'plan',
      lod: { maxInstances: 4096 },
      onGraphState(event) {
        stages.push(event.stage);
        if (event.stage === 'overview') {
          overviewReady();
        }
      },
      graph: {
        version: { source: 'overview-pick', view: 'v', data: 'd', access: 'a', layout: 'l' },
        input: {
          containers: [
            { id: 'root', parentId: null },
            { id: 'inner', parentId: 'root' },
          ],
          nodes: Array.from({ length: 48 }, (_, i) => ({
            id: 'n-' + i,
            containerId: 'inner',
            heightEnvelope: 1,
          })),
          landmarks: [{ id: 'peak', kind: 'tower', containerId: 'inner', heightEnvelope: 8 }],
          edges: [],
        },
        workerFactory() {
          const worker = new Worker('/layout-worker.mjs', { type: 'module' });
          worker.addEventListener(
            'message',
            (event) => {
              const data = event.data as { delivery?: { phase: string } };
              if (!releaseComplete && data.delivery?.phase === 'complete') {
                event.stopImmediatePropagation();
                releaseComplete = () => {
                  worker.dispatchEvent(new MessageEvent('message', { data }));
                };
              }
            },
            { capture: true },
          );
          return worker;
        },
      },
    });
    await overview;
    return {
      engine,
      stages,
      release: () => releaseComplete?.(),
    };
  });
  await rendered(page);
  const overviewHit = await state.evaluate(({ engine, stages }) => {
    const view = engine.getPresentedCamera()!;
    const target = engine.interaction.getTarget('peak')!;
    const { minU, maxU, minV, maxV } = target.bounds;
    const point = engine.project((minU + maxU) / 2, (minV + maxV) / 2, 0, { x: 0, y: 0 });
    return {
      stages: [...stages],
      viewFrame: view.frameId,
      hit: engine.pickPresented(view.frameId, point.x, point.y),
      stale: engine.pickPresented(view.frameId + 1, point.x, point.y),
    };
  });
  expect(overviewHit.stages).toContain('overview');
  expect(overviewHit.stages).not.toContain('ready');
  expect(overviewHit.stale).toBeNull();
  expect(overviewHit.hit).toMatchObject({ kind: 'landmark', id: 'peak', address: null });
  const beforeComplete = overviewHit.viewFrame;
  await state.evaluate(({ release }) => release());
  await rendered(page, beforeComplete);
  const readyHit = await state.evaluate(({ engine, stages }) => {
    const view = engine.getPresentedCamera()!;
    const target = engine.interaction.getTarget('n-0')!;
    const { minU, maxU, minV, maxV } = target.bounds;
    const point = engine.project((minU + maxU) / 2, (minV + maxV) / 2, 0, { x: 0, y: 0 });
    const hit = engine.pickPresented(view.frameId, point.x, point.y);
    engine.dispose();
    return { stages: [...stages], hit };
  });
  expect(readyHit.stages).toContain('ready');
  expect(readyHit.hit).toMatchObject({
    kind: 'node',
    id: 'n-0',
    address: { kind: 'nodes' },
  });
  await state.dispose();
});
