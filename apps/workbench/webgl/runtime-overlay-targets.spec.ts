import { expect, test } from '@playwright/test';
import { fullDelivery, pyramidPage, ready } from './pyramid-fixture.js';
import { runtimePage, startFrames } from './runtime-fixture.js';

test('R1: isometric 1x1 prism roof anchor hits pickPresented while heightEnvelope misses', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    const placed = lab.scene(0, 1);
    placed.placements[0]!.heightEnvelope = 1;
    const engine = lab.mount({ scene: lab.layout.packScene(placed), viewMode: 'isometric' });
    engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 64 }, 0);
  });
  await startFrames(page);
  const result = await page.evaluate(() => {
    const { engine, api } = window.runtimeLab;
    const view = engine.getPresentedCamera()!;
    const cam = api.createViewportCamera(view);
    const target = engine.interaction.getTarget('test-0')!;
    const u = (target.bounds.minU + target.bounds.maxU) / 2;
    const v = (target.bounds.minV + target.bounds.maxV) / 2;
    const envPoint = cam.project(u, v, target.bounds.maxHeightZ, { x: 0, y: 0 });
    const envHit = engine.pickPresented(view.frameId, envPoint.x, envPoint.y);
    const presented = (
      engine as unknown as {
        getPresentedTarget?: (frameId: number, id: string) => { anchor: { u: number; v: number; z: number } } | null;
      }
    ).getPresentedTarget?.(view.frameId, 'test-0');
    const roofPoint = presented
      ? cam.project(presented.anchor.u, presented.anchor.v, presented.anchor.z, { x: 0, y: 0 })
      : null;
    const roofHit = roofPoint ? engine.pickPresented(view.frameId, roofPoint.x, roofPoint.y) : null;
    return { envHit, presented, roofHit };
  });
  expect(result.envHit?.kind === 'node' && result.envHit.id === 'test-0').toBe(false);
  expect(result.presented).not.toBeNull();
  expect(result.presented!.anchor.z).toBeCloseTo(0.36, 5);
  expect(result.roofHit).toMatchObject({ kind: 'node', id: 'test-0' });
});

test('R2: pyramid summary exposes presented containers, peak representation, and rect query', async ({
  page,
}) => {
  await pyramidPage(page, { mode: 'plan', initial: fullDelivery() });
  await ready(page);
  const result = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const view = engine.getPresentedCamera()!;
    const api = engine as unknown as {
      getPresentedContainers?: (frameId: number) => readonly unknown[] | null;
      getPresentedTarget?: (frameId: number, id: string) => { representation?: string } | null;
      queryPresentedObjects?: (
        frameId: number,
        rect: { x: number; y: number; width: number; height: number },
      ) => readonly unknown[] | null;
    };
    return {
      containers: api.getPresentedContainers?.(view.frameId) ?? null,
      peak: api.getPresentedTarget?.(view.frameId, 'n0') ?? null,
      objects:
        api.queryPresentedObjects?.(view.frameId, {
          x: 0,
          y: 0,
          width: view.widthCss,
          height: view.heightCss,
        }) ?? null,
    };
  });
  expect(result.containers).not.toBeNull();
  expect(result.peak?.representation).toBe('peak');
  expect(result.objects).not.toBeNull();
});

test('R3: non-selecting target highlights accept unloaded IDs without selection or I/O', async ({
  page,
}) => {
  await pyramidPage(page, { mode: 'plan' });
  await ready(page);
  const result = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const { calls, locates } = window.pyramidLab;
    const callsBefore = calls.length;
    const locatesBefore = locates.length;
    let selectionThrew = false;
    try {
      engine.interaction.sync({
        installation: engine.pyramid!,
        selection: ['unloaded-0', 'unloaded-1'],
      });
    } catch (error) {
      selectionThrew = error instanceof RangeError;
    }
    const api = engine as unknown as {
      setTargetHighlights?: (ids: readonly string[]) => void;
      highlightedTargetIds?: readonly string[];
    };
    const hasApi = typeof api.setTargetHighlights === 'function';
    if (hasApi) {
      api.setTargetHighlights!(['n0', 'unloaded-0', 'unloaded-1']);
    }
    return {
      selectionThrew,
      hasApi,
      highlighted: api.highlightedTargetIds ?? null,
      selection: engine.interaction.selection,
      callsDelta: calls.length - callsBefore,
      locatesDelta: locates.length - locatesBefore,
    };
  });
  expect(result.selectionThrew).toBe(true);
  expect(result.hasApi).toBe(true);
  expect(result.highlighted).toEqual(['n0', 'unloaded-0', 'unloaded-1']);
  expect(result.selection).toEqual([]);
  expect(result.callsDelta).toBe(0);
  expect(result.locatesDelta).toBe(0);
});
