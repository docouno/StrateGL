import { writeFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import type { PyramidScene, ViewMode } from 'strategl';
import type { LayoutGraph, PyramidLimits, PyramidLocation, PyramidRef } from 'strategl/layout';
import { fullDelivery, pyramidPage, ready, version } from './pyramid-fixture.js';
import { draw, fork } from './diagram-fixture.js';
import { runtimePage, startFrames } from './runtime-fixture.js';

async function waitEngineIdle(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const stats = window.runtimeLab.engine.getStats();
        return stats.idle && stats.frameId > 0 && stats.detailTransition === null;
      }),
    )
    .toBe(true);
}

async function verifyIdleZeroFps(page: Page, durationMs = 180) {
  const sample = await page.evaluate(async (ms) => {
    const read = () => ({
      frameId: window.runtimeLab.engine.getStats().frameId,
      idle: window.runtimeLab.engine.getStats().idle,
      requests: window.runtimeLab.trace.requests,
    });
    const before = read();
    await new Promise((resolve) => setTimeout(resolve, ms));
    return { before, after: read() };
  }, durationMs);
  expect(sample.before.idle).toBe(true);
  expect(sample.after).toEqual(sample.before);
}

test('R1: isometric 1x1 prism roof anchor hits pickPresented while heightEnvelope misses', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    const base = lab.scene(0, 1);
    const placed = {
      ...base,
      placements: [{ ...base.placements[0]!, heightEnvelope: 1 }],
    };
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
    const presented = engine.getPresentedTarget(view.frameId, 'test-0');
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
    return {
      containers: engine.getPresentedContainers(view.frameId),
      peak: engine.getPresentedTarget(view.frameId, 'n0'),
      objects: engine.queryPresentedObjects(view.frameId, {
        x: 0,
        y: 0,
        width: view.widthCss,
        height: view.heightCss,
      }),
    };
  });
  expect(result.containers).not.toBeNull();
  expect(result.containers).toContainEqual(
    expect.objectContaining({ id: 'R', parentId: null, state: 'open' }),
  );
  expect(result.containers).toContainEqual(
    expect.objectContaining({ id: 'A', parentId: 'R', state: 'summary' }),
  );
  expect(result.containers).toContainEqual(
    expect.objectContaining({ id: 'B', parentId: 'R', state: 'summary' }),
  );
  expect(result.peak).toMatchObject({ kind: 'node', id: 'n0', representation: 'peak' });
  expect(result.objects).not.toBeNull();
  expect(result.objects!.map((o) => [o.id, o.representation])).toContainEqual(['n0', 'peak']);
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
    engine.setTargetHighlights(['n0', 'unloaded-0', 'unloaded-1']);
    return {
      selectionThrew,
      highlighted: engine.highlightedTargetIds,
      selection: engine.interaction.selection,
      callsDelta: calls.length - callsBefore,
      locatesDelta: locates.length - locatesBefore,
    };
  });
  expect(result.selectionThrew).toBe(true);
  expect(result.highlighted).toEqual(['n0', 'unloaded-0', 'unloaded-1']);
  expect(result.selection).toEqual([]);
  expect(result.callsDelta).toBe(0);
  expect(result.locatesDelta).toBe(0);
});

test('presented queries work across PlanDiagram, direct snapshot with previews, LOD transition, and pyramid empty containers', async ({
  page,
}) => {
  await runtimePage(page);
  // 1. PlanDiagram (no objectById map)
  const diagram = draw(fork());
  await page.evaluate((diagram) => {
    const { mount } = window.runtimeLab;
    mount({ scene: diagram, labelsVisible: false });
  }, diagram);
  await waitEngineIdle(page);
  const diagramCheck = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const view = engine.getPresentedCamera()!;
    const checkStep = engine.getPresentedTarget(view.frameId, 'check');
    const sheet = engine.getPresentedTarget(view.frameId, 'sheet');
    const containers = engine.getPresentedContainers(view.frameId)!;
    const objs = engine.queryPresentedObjects(view.frameId, {
      x: 0,
      y: 0,
      width: view.widthCss,
      height: view.heightCss,
    })!;
    return {
      frozen:
        Object.isFrozen(checkStep) &&
        Object.isFrozen(checkStep?.anchor) &&
        Object.isFrozen(checkStep?.bounds),
      checkStep,
      sheet,
      containerIds: containers.map((c) => [c.id, c.state, c.parentId]),
      objectIds: objs.map((o) => [o.id, o.representation]),
      staleNull: engine.getPresentedTarget(view.frameId + 99, 'check'),
    };
  });
  expect(diagramCheck.frozen).toBe(true);
  expect(diagramCheck.checkStep).toMatchObject({
    kind: 'node',
    id: 'check',
    representation: 'exact',
  });
  expect(diagramCheck.sheet).toMatchObject({
    kind: 'container',
    id: 'sheet',
    state: 'open',
    parentId: null,
  });
  expect(diagramCheck.containerIds).toEqual([['sheet', 'open', null]]);
  expect(diagramCheck.objectIds.map(([id]) => id)).toEqual(
    expect.arrayContaining(['check', 'one', 'two', 'join', 'end']),
  );
  expect(diagramCheck.staleNull).toBeNull();

  // 2. Direct snapshot + SpecimenPreview exclusion + reentrant rectCss getter + invalid args
  const previewCheck = await page.evaluate(() => {
    const { engine, layout, api } = window.runtimeLab;
    const placed = layout.buildFlatScene({ nodeCount: 100, seed: 0 });
    engine.setScene(layout.packScene(placed));
    engine.setViewMode('plan');
    engine.flyTo({ centerU: 3, centerV: 3, zoom: 32 }, 0);
    return api.Prisms.id;
  });
  expect(previewCheck).toBe('prisms');
  await waitEngineIdle(page);
  const queryCheck = await page.evaluate(() => {
    const { engine, api } = window.runtimeLab;
    const view = engine.getPresentedCamera()!;
    const cam = api.createViewportCamera(view);
    const n0 = engine.getPresentedTarget(view.frameId, 'node-0')!;
    const pt = cam.project(n0.anchor.u, n0.anchor.v, n0.anchor.z, { x: 0, y: 0 });
    const fullBefore = engine
      .queryPresentedObjects(view.frameId, {
        x: 0,
        y: 0,
        width: view.widthCss,
        height: view.heightCss,
      })!
      .map((o) => o.id);
    // Same-frame container cache identity check.
    const c1 = engine.getPresentedContainers(view.frameId);
    const c2 = engine.getPresentedContainers(view.frameId);
    const sameFrameCached = c1 !== null && c1 === c2;
    let badFrameThrew = false;
    try {
      engine.getPresentedTarget(0, 'node-0');
    } catch (e) {
      badFrameThrew = e instanceof RangeError;
    }
    let badRectThrew = false;
    try {
      engine.queryPresentedObjects(view.frameId, { x: 0, y: 0, width: -1, height: 10 });
    } catch (e) {
      badRectThrew = e instanceof RangeError;
    }
    engine.setPreviews([
      {
        key: 'cover',
        specimenId: engine.specimens[0]!.id,
        mode: 'plan',
        rectCss: { x: pt.x - 20, y: pt.y - 20, width: 40, height: 40 },
      },
    ]);
    return { fullBefore, sameFrameCached, prevFrameId: view.frameId, badFrameThrew, badRectThrew };
  });
  expect(queryCheck.fullBefore).toContain('node-0');
  expect(queryCheck.sameFrameCached).toBe(true);
  expect(queryCheck.badFrameThrew).toBe(true);
  expect(queryCheck.badRectThrew).toBe(true);
  await waitEngineIdle(page);
  const afterPreview = await page.evaluate((prevFrameId) => {
    const { engine } = window.runtimeLab;
    const view = engine.getPresentedCamera()!;
    const staleContainers = engine.getPresentedContainers(prevFrameId);
    const ids = engine
      .queryPresentedObjects(view.frameId, {
        x: 0,
        y: 0,
        width: view.widthCss,
        height: view.heightCss,
      })!
      .map((o) => o.id);
    engine.setPreviews([]);
    // Reentrant rectCss getter clearing the scene must return null safely.
    let getterRan = false;
    const reentrantResult = engine.queryPresentedObjects(view.frameId, {
      x: 0,
      y: 0,
      width: 100,
      get height() {
        getterRan = true;
        engine.setScene(null);
        return 100;
      },
    });
    return { ids, staleContainers, getterRan, reentrantResult };
  }, queryCheck.prevFrameId);
  expect(afterPreview.ids).not.toContain('node-0');
  expect(afterPreview.staleContainers).toBeNull();
  expect(afterPreview.getterRan).toBe(true);
  expect(afterPreview.reentrantResult).toBeNull();

  // 2b. Presented queries during a live LOD detail transition follow the active side.
  const transitionCheck = await page.evaluate(async () => {
    const { engine, layout } = window.runtimeLab;
    const placed = layout.layoutGraph(
      {
        containers: [
          { id: 'root', parentId: null },
          { id: 'a', parentId: 'root' },
        ],
        nodes: [
          {
            id: 'n0',
            containerId: 'a',
            footprint: [2, 2],
            heightEnvelope: 4,
            attributes: { metric: 1 },
          },
          { id: 'n1', containerId: 'a', footprint: [2, 2], attributes: { metric: 0 } },
        ],
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 0, reserveRatio: 0 },
    );
    engine.setReducedMotion(false);
    engine.setScene(layout.packScene(placed), { lod: { maxInstances: 4096 } });
    engine.setViewMode('plan');
    engine.flyTo({ centerU: 4, centerV: 4, zoom: 1.5 }, 0);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    let observedTransition = false;
    let observedActiveB = false;
    let allTransitionFramesOk = true;
    engine.flyTo({ centerU: 4, centerV: 4, zoom: 24 }, 0);
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => requestAnimationFrame(r));
      const stats = engine.getStats();
      if (stats.detailTransition) {
        observedTransition = true;
        if (stats.detailTransition.active === 'b') {
          observedActiveB = true;
        }
        const view = engine.getPresentedCamera();
        const t = view ? engine.getPresentedTarget(view.frameId, 'n0') : null;
        if (
          t === null ||
          t.kind !== 'node' ||
          t.representation !== (stats.detailTransition.active === 'b' ? 'exact' : 'peak')
        ) {
          allTransitionFramesOk = false;
        }
      } else if (observedTransition && stats.idle) {
        break;
      }
    }
    engine.setReducedMotion(true);
    return { observedTransition, observedActiveB, allTransitionFramesOk };
  });
  expect(transitionCheck.observedTransition).toBe(true);
  expect(transitionCheck.observedActiveB).toBe(true);
  expect(transitionCheck.allTransitionFramesOk).toBe(true);
  await waitEngineIdle(page);

  // 3. Pyramid unloaded empty parent (childCount > 0, count === 0) and empty leaf
  const emptyGraph: LayoutGraph = {
    containers: [
      { id: 'root', parentId: null },
      { id: 'emptyParent', parentId: 'root' },
      { id: 'emptyLeaf', parentId: 'emptyParent' },
      { id: 'fullLeaf', parentId: 'root' },
    ],
    nodes: [{ id: 'sole', containerId: 'fullLeaf', footprint: [1, 1], attributes: { metric: 1 } }],
    landmarks: [],
    edges: [],
  };
  const emptyPayload = fullDelivery(emptyGraph, version, { padding: 30, gap: 60 });
  await pyramidPage(page, { mode: 'plan', initial: emptyPayload, cache: emptyPayload.rootCache });
  await ready(page);
  const emptyCheck = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const view = engine.getPresentedCamera()!;
    const containers = engine.getPresentedContainers(view.frameId)!;
    return containers.map((c) => ({ id: c.id, state: c.state, parentId: c.parentId }));
  });
  // Unloaded emptyParent (childCount > 0, count === 0, child part unloaded) must report state: 'summary'.
  expect(emptyCheck).toContainEqual({ id: 'emptyParent', state: 'summary', parentId: 'root' });
});

test('target highlights skip summary peaks, render exact/container contours, survive context restore, and flush drawingFrame resync', async ({
  page,
}) => {
  await runtimePage(page);
  // Build a routed LOD scene with 2 regions and a peak so we verify with real WebGL pixels:
  // - Summary peaks are never highlighted; visible summary containers and exact nodes ARE rendered
  // - Edge highlight + target highlight coexistence + pickPresented + IDLE 0 FPS
  // - Synchronous setTargetHighlights during renderer.draw (drawingFrame -> targetHighlightsDirty)
  // - Context loss/restore preserving rendered target highlight pixels
  // - Direct mode (!lod) hover preemption & restore pixels + full validation & progressive lifecycle
  await page.evaluate(() => {
    const { layout, mount } = window.runtimeLab;
    const graph: LayoutGraph = {
      containers: [
        { id: 'root', parentId: null },
        { id: 'left', parentId: 'root' },
        { id: 'right', parentId: 'root' },
      ],
      nodes: [
        {
          id: 'peakL',
          containerId: 'left',
          footprint: [2, 2],
          heightEnvelope: 4,
          attributes: { metric: 1 },
          ports: [{ id: 'p', side: 'uMax', u: 2, v: 1, z: 0 }],
        },
        { id: 'nodeL', containerId: 'left', footprint: [2, 2], attributes: { metric: 0 } },
        {
          id: 'peakR',
          containerId: 'right',
          footprint: [2, 2],
          heightEnvelope: 4,
          attributes: { metric: 1 },
          ports: [{ id: 'p', side: 'uMin', u: 0, v: 1, z: 0 }],
        },
        { id: 'nodeR', containerId: 'right', footprint: [2, 2], attributes: { metric: 0 } },
      ],
      landmarks: [],
      edges: [
        {
          id: 'bridge',
          directed: true,
          source: { entityId: 'peakL', portId: 'p' },
          target: { entityId: 'peakR', portId: 'p' },
        },
      ],
    };
    const placed = layout.layoutGraph(graph, { minFreeSlots: 0, reserveRatio: 0 });
    const snapshot = layout.packScene(placed);
    const engine = mount({
      scene: snapshot,
      viewMode: 'plan',
      routing: true,
      lod: { maxInstances: 4096 },
    });
    engine.flyTo({ centerU: 15, centerV: 8, zoom: 1.8 }, 0);
  });
  await waitEngineIdle(page);

  // In summary zoom: peakL is promoted peak (NOT exact), so target highlight on peakL must leave
  // its entire bounding-box area unchanged, whereas highlighting container 'left' changes perimeter pixels.
  const summaryCheck = await page.evaluate(async () => {
    const { engine, area, api } = window.runtimeLab;
    const view = engine.getPresentedCamera()!;
    const detail = engine.getStats().detail;
    const peak = engine.getPresentedTarget(view.frameId, 'peakL')!;
    const leftContainer = engine.getPresentedTarget(view.frameId, 'left')!;
    const cam = api.createViewportCamera(view);
    const boxArea = (bounds: typeof peak.bounds, pad: number) => {
      const a = cam.project(bounds.minU, bounds.minV, 0, { x: 0, y: 0 });
      const b = cam.project(bounds.maxU, bounds.maxV, 0, { x: 0, y: 0 });
      const x = Math.max(0, Math.floor(Math.min(a.x, b.x)) - pad);
      const y = Math.max(0, Math.floor(Math.min(a.y, b.y)) - pad);
      const w = Math.min(view.widthCss - x, Math.ceil(Math.abs(b.x - a.x)) + 2 * pad);
      const h = Math.min(view.heightCss - y, Math.ceil(Math.abs(b.y - a.y)) + 2 * pad);
      return area(x, y, w, h);
    };
    const countDiff = (a: number[], b: number[]) => {
      let diff = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) {
          diff++;
        }
      }
      return diff;
    };
    const peakBefore = boxArea(peak.bounds, 6);
    const leftBefore = boxArea(leftContainer.bounds, 6);
    engine.setTargetHighlights(['peakL']);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const peakAfter = boxArea(peak.bounds, 6);
    // Positive control: highlighting summary container 'left' actually draws accent perimeter pixels.
    engine.setTargetHighlights(['left']);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const leftHighlighted = boxArea(leftContainer.bounds, 6);
    engine.setTargetHighlights([]);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const leftCleared = boxArea(leftContainer.bounds, 6);
    return {
      detail,
      representation: peak.kind !== 'container' ? peak.representation : null,
      peakDiff: countDiff(peakBefore, peakAfter),
      leftHighlightDiff: countDiff(leftBefore, leftHighlighted),
      leftClearedDiff: countDiff(leftBefore, leftCleared),
      selection: engine.interaction.selection,
    };
  });
  expect(summaryCheck.detail).toBe('summary');
  expect(summaryCheck.representation).toBe('peak');
  expect(summaryCheck.peakDiff).toBe(0);
  expect(summaryCheck.leftHighlightDiff).toBeGreaterThan(0);
  expect(summaryCheck.leftClearedDiff).toBe(0);
  expect(summaryCheck.selection).toEqual([]);

  // Zoom into full detail, capture baseline pixels for nodeL, then trigger setTargetHighlights
  // synchronously DURING WebGL drawArraysInstanced (drawingFrame === true -> targetHighlightsDirty).
  await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    engine.flyTo({ centerU: 15, centerV: 8, zoom: 16 }, 0);
    engine.setEdgeHighlight('bridge');
  });
  await waitEngineIdle(page);
  const fullCheck = await page.evaluate(async () => {
    const { engine, area, api, gl } = window.runtimeLab;
    const view = engine.getPresentedCamera()!;
    const cam = api.createViewportCamera(view);
    const target = engine.getPresentedTarget(view.frameId, 'nodeL')!;
    const a = cam.project(target.bounds.minU, target.bounds.minV, 0, { x: 0, y: 0 });
    const b = cam.project(target.bounds.maxU, target.bounds.maxV, 0, { x: 0, y: 0 });
    const rx = Math.max(0, Math.floor(Math.min(a.x, b.x)) - 6);
    const ry = Math.max(0, Math.floor(Math.min(a.y, b.y)) - 6);
    const rw = Math.min(view.widthCss - rx, Math.ceil(Math.abs(b.x - a.x)) + 12);
    const rh = Math.min(view.heightCss - ry, Math.ceil(Math.abs(b.y - a.y)) + 12);
    const baseline = area(rx, ry, rw, rh);

    // Hook gl.drawArraysInstanced once to fire setTargetHighlights WHILE drawingFrame === true.
    let hookFired = false;
    const origDraw = gl.drawArraysInstanced.bind(gl);
    gl.drawArraysInstanced = (
      ...args: Parameters<WebGL2RenderingContext['drawArraysInstanced']>
    ) => {
      if (!hookFired) {
        hookFired = true;
        gl.drawArraysInstanced = origDraw;
        engine.setTargetHighlights(['nodeL', 'peakR']);
      }
      return origDraw(...args);
    };
    engine.setTargetHighlights(['trigger-drawing']);
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => requestAnimationFrame(r));
      if (engine.getStats().idle && hookFired) {
        break;
      }
    }
    const highlightedPixels = area(rx, ry, rw, rh);
    let diff = 0;
    for (let i = 0; i < baseline.length; i += 4) {
      if (
        baseline[i] !== highlightedPixels[i] ||
        baseline[i + 1] !== highlightedPixels[i + 1] ||
        baseline[i + 2] !== highlightedPixels[i + 2]
      ) {
        diff++;
      }
    }
    const afterView = engine.getPresentedCamera()!;
    const pt = cam.project(target.anchor.u, target.anchor.v, target.anchor.z, { x: 0, y: 0 });
    const hit = engine.pickPresented(afterView.frameId, pt.x, pt.y);
    return {
      hookFired,
      diff,
      rect: { rx, ry, rw, rh },
      baseline,
      highlightedPixels,
      highlighted: engine.highlightedTargetIds,
      edge: engine.getStats().edgeHighlight,
      selection: engine.interaction.selection,
      hit: hit?.kind === 'node' ? hit.id : null,
    };
  });
  expect(fullCheck.hookFired).toBe(true);
  expect(fullCheck.diff).toBeGreaterThan(0);
  expect(fullCheck.highlighted).toEqual(['nodeL', 'peakR']);
  expect(fullCheck.edge).toEqual({ edgeId: 'bridge', status: 'shown' });
  expect(fullCheck.selection).toEqual([]);
  expect(fullCheck.hit).toBe('nodeL');
  await verifyIdleZeroFps(page);

  // Context loss & restore preserves rendered target highlight pixels (not just the JS array):
  // await webglcontextlost + state='lost', restoreContext(), webglcontextrestored + a strictly
  // newer frameId > beforeLossFrameId before reading post-restore pixels.
  const restoreLifecycle = await page.evaluate(async () => {
    const { engine, canvas, gl } = window.runtimeLab;
    const beforeLossFrameId = engine.getStats().frameId;
    const lost = new Promise<void>((resolve) =>
      canvas.addEventListener('webglcontextlost', () => resolve(), { once: true }),
    );
    const restored = new Promise<void>((resolve) =>
      canvas.addEventListener('webglcontextrestored', () => resolve(), { once: true }),
    );
    const ext = gl.getExtension('WEBGL_lose_context')!;
    ext.loseContext();
    await lost;
    await new Promise((r) => requestAnimationFrame(r));
    const stateWhileLost = engine.getStats().state;
    const presentedWhileLost = engine.getPresentedCamera();
    ext.restoreContext();
    await restored;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => requestAnimationFrame(r));
      const stats = engine.getStats();
      if (
        stats.state === 'ready' &&
        stats.idle &&
        stats.detailTransition === null &&
        stats.frameId > beforeLossFrameId
      ) {
        break;
      }
    }
    return {
      beforeLossFrameId,
      stateWhileLost,
      presentedWhileLost,
      stateAfterRestore: engine.getStats().state,
      afterFrameId: engine.getStats().frameId,
    };
  });
  expect(restoreLifecycle.stateWhileLost).toBe('lost');
  expect(restoreLifecycle.presentedWhileLost).toBeNull();
  expect(restoreLifecycle.stateAfterRestore).toBe('ready');
  expect(restoreLifecycle.afterFrameId).toBeGreaterThan(restoreLifecycle.beforeLossFrameId);
  await waitEngineIdle(page);
  const restoredCheck = await page.evaluate(
    ({ rect, baseline, highlightedPixels }) => {
      const { engine, area } = window.runtimeLab;
      const after = area(rect.rx, rect.ry, rect.rw, rect.rh);
      let diffFromBaseline = 0;
      let diffFromHighlighted = 0;
      for (let i = 0; i < after.length; i += 4) {
        if (
          after[i] !== baseline[i] ||
          after[i + 1] !== baseline[i + 1] ||
          after[i + 2] !== baseline[i + 2]
        ) {
          diffFromBaseline++;
        }
        if (
          after[i] !== highlightedPixels[i] ||
          after[i + 1] !== highlightedPixels[i + 1] ||
          after[i + 2] !== highlightedPixels[i + 2]
        ) {
          diffFromHighlighted++;
        }
      }
      return {
        highlighted: engine.highlightedTargetIds,
        diffFromBaseline,
        diffFromHighlighted,
      };
    },
    {
      rect: fullCheck.rect,
      baseline: fullCheck.baseline,
      highlightedPixels: fullCheck.highlightedPixels,
    },
  );
  expect(restoredCheck.highlighted).toEqual(['nodeL', 'peakR']);
  expect(restoredCheck.diffFromBaseline).toBeGreaterThan(0);
  expect(restoredCheck.diffFromHighlighted).toBe(0);

  // Direct mode (!lod): real pixel proof for target -> hover preemption -> restore, plus full validation & lifecycle matrix.
  const directCheck = await page.evaluate(async () => {
    const { engine, layout, area, api } = window.runtimeLab;
    const placed = layout.buildFlatScene({ nodeCount: 100, seed: 0 });
    engine.setScene(layout.packScene(placed));
    engine.setViewMode('plan');
    engine.flyTo({ centerU: 3, centerV: 3, zoom: 32 }, 0);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const clearedOnReplace = engine.highlightedTargetIds.slice();

    const view = engine.getPresentedCamera()!;
    const cam = api.createViewportCamera(view);
    const n0 = engine.getPresentedTarget(view.frameId, 'node-0')!;
    const a = cam.project(n0.bounds.minU, n0.bounds.minV, 0, { x: 0, y: 0 });
    const b = cam.project(n0.bounds.maxU, n0.bounds.maxV, 0, { x: 0, y: 0 });
    const rx = Math.max(0, Math.floor(Math.min(a.x, b.x)) - 6);
    const ry = Math.max(0, Math.floor(Math.min(a.y, b.y)) - 6);
    const rw = Math.min(view.widthCss - rx, Math.ceil(Math.abs(b.x - a.x)) + 12);
    const rh = Math.min(view.heightCss - ry, Math.ceil(Math.abs(b.y - a.y)) + 12);
    const diffPx = (p: number[], q: number[]) => {
      let d = 0;
      for (let i = 0; i < p.length; i += 4) {
        if (p[i] !== q[i] || p[i + 1] !== q[i + 1] || p[i + 2] !== q[i + 2]) {
          d++;
        }
      }
      return d;
    };

    const basePx = area(rx, ry, rw, rh);
    engine.setTargetHighlights(['node-0', 'node-0', 'node-1']);
    const deduped = engine.highlightedTargetIds;
    const frozen = Object.isFrozen(deduped);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const targetPx = area(rx, ry, rw, rh);

    engine.interaction.setHover('node-0');
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const hoverPx = area(rx, ry, rw, rh);

    engine.interaction.setHover(null);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const restoredPx = area(rx, ry, rw, rh);

    // Validation & reentrant ids getter checks (all preserve current highlights on error).
    const throwsRange = (fn: () => void) => {
      try {
        fn();
        return false;
      } catch (e) {
        return e instanceof RangeError;
      }
    };
    const sparse = new Array<string>(2);
    sparse[1] = 'node-0';
    const validation = {
      nonArray: throwsRange(() =>
        engine.setTargetHighlights(new Set(['node-0']) as unknown as string[]),
      ),
      sparse: throwsRange(() => engine.setTargetHighlights(sparse)),
      emptyString: throwsRange(() => engine.setTargetHighlights([''])),
      nonString: throwsRange(() => engine.setTargetHighlights([123 as unknown as string])),
    };
    // Reentrant getter inside ids[0] issuing a newer setTargetHighlights wins.
    const reentrantInput = new Array<string>(1);
    Object.defineProperty(reentrantInput, 0, {
      enumerable: true,
      get() {
        engine.setTargetHighlights(['node-1']);
        return 'node-0';
      },
    });
    engine.setTargetHighlights(reentrantInput);
    const afterReentrant = engine.highlightedTargetIds.slice();

    // Cleared engine allows [] and rejects nonempty arrays.
    engine.setScene(null);
    const clearedOnNull = engine.highlightedTargetIds.slice();
    engine.setTargetHighlights([]);
    const clearedRejectsNonEmpty = throwsRange(() => engine.setTargetHighlights(['node-0']));

    return {
      clearedOnReplace,
      deduped: deduped.slice(),
      frozen,
      targetVsBase: diffPx(basePx, targetPx),
      hoverVsTarget: diffPx(targetPx, hoverPx),
      restoredVsTarget: diffPx(targetPx, restoredPx),
      validation,
      afterReentrant,
      clearedOnNull,
      clearedRejectsNonEmpty,
    };
  });
  expect(directCheck.clearedOnReplace).toEqual([]);
  expect(directCheck.deduped).toEqual(['node-0', 'node-1']);
  expect(directCheck.frozen).toBe(true);
  expect(directCheck.targetVsBase).toBeGreaterThan(0);
  expect(directCheck.hoverVsTarget).toBeGreaterThan(0);
  expect(directCheck.restoredVsTarget).toBe(0);
  expect(directCheck.validation).toEqual({
    nonArray: true,
    sparse: true,
    emptyString: true,
    nonString: true,
  });
  expect(directCheck.afterReentrant).toEqual(['node-1']);
  expect(directCheck.clearedOnNull).toEqual([]);
  expect(directCheck.clearedRejectsNonEmpty).toBe(true);

  // PlanDiagram rejects even [], and progressive setGraph + revokeGraph clears target highlights.
  const diagramForReject = draw(fork());
  const lifecycleCheck = await page.evaluate(async (diagram) => {
    const { engine } = window.runtimeLab;
    engine.setScene(diagram);
    let diagramRejected = false;
    try {
      engine.setTargetHighlights([]);
    } catch (e) {
      diagramRejected = e instanceof RangeError;
    }
    engine.setGraph(
      {
        input: {
          containers: [{ id: 'root', parentId: null }],
          nodes: [
            { id: 'g0', containerId: 'root', footprint: [1, 1] },
            { id: 'g1', containerId: 'root', footprint: [1, 1] },
          ],
          landmarks: [],
          edges: [],
        },
        version: { source: 'g', view: 'prisms', data: '1', access: 'all', layout: '1' },
      },
      { lod: { maxInstances: 4096 } },
    );
    engine.setTargetHighlights(['g0', 'g1']);
    const duringGraph = engine.highlightedTargetIds.slice();
    let graphPresented = false;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => requestAnimationFrame(r));
      const view = engine.getPresentedCamera();
      const t = view ? engine.getPresentedTarget(view.frameId, 'g0') : null;
      if (t !== null && engine.getStats().idle) {
        graphPresented = true;
        break;
      }
    }
    const afterGraphFrame = engine.highlightedTargetIds.slice();
    engine.revokeGraph();
    const afterRevoke = engine.highlightedTargetIds.slice();
    return { diagramRejected, duringGraph, graphPresented, afterGraphFrame, afterRevoke };
  }, diagramForReject);
  expect(lifecycleCheck.diagramRejected).toBe(true);
  expect(lifecycleCheck.duringGraph).toEqual(['g0', 'g1']);
  expect(lifecycleCheck.graphPresented).toBe(true);
  expect(lifecycleCheck.afterGraphFrame).toEqual(['g0', 'g1']);
  expect(lifecycleCheck.afterRevoke).toEqual([]);
});

test('abort-ignoring late PyramidSource responses cannot leak revoked data after replacement or setScene(null)', async ({
  page,
}) => {
  await runtimePage(page);
  const graphAll: LayoutGraph = {
    containers: [
      { id: 'campus', parentId: null },
      { id: 'orders', parentId: 'campus' },
      { id: 'finance', parentId: 'campus' },
    ],
    nodes: [
      { id: 'requests', containerId: 'orders', footprint: [1, 1] },
      { id: 'returns', containerId: 'finance', footprint: [1, 1] },
    ],
    landmarks: [],
    edges: [],
  };
  const graphRestricted: LayoutGraph = {
    containers: [
      { id: 'campus', parentId: null },
      { id: 'orders', parentId: 'campus' },
    ],
    nodes: [{ id: 'requests', containerId: 'orders', footprint: [1, 1] }],
    landmarks: [],
    edges: [],
  };
  const allData = fullDelivery(
    graphAll,
    { source: 'rev', view: 'prisms', data: '2', access: 'all', layout: '1' },
    { padding: 40, gap: 80 },
  );
  const restrictedData = fullDelivery(
    graphRestricted,
    { source: 'rev', view: 'prisms', data: '2', access: 'restricted', layout: '1' },
    { padding: 40, gap: 80 },
  );

  const result = await page.evaluate(
    async ({ allData, restrictedData }) => {
      const { mount } = window.runtimeLab;
      const pendingResolves: (() => void)[] = [];
      const limits: PyramidLimits = { maxBytes: 2_097_152, maxRecords: 32_768 };

      function makeScene(data: typeof allData, delayNonRoot: boolean): PyramidScene {
        const parts = new Map(data.parts.map((p) => [p.ref.partId, p.bytes]));
        const locs = new Map(data.locations.map((l) => [l.id, l]));
        return {
          limits,
          cache: data.cache,
          source: {
            root: data.root,
            loadPart(ref) {
              const raw = parts.get(ref.partId)!;
              if (delayNonRoot && ref.partId !== data.root.partId) {
                // Intentionally ignore AbortSignal and resolve late with old bytes!
                return new Promise<ArrayBuffer>((resolve) => {
                  pendingResolves.push(() => resolve(new Uint8Array(raw).buffer));
                });
              }
              return Promise.resolve(new Uint8Array(raw).buffer);
            },
            locate(id) {
              const loc = locs.get(id) ?? null;
              if (delayNonRoot) {
                // Intentionally ignore AbortSignal and resolve late!
                return new Promise<PyramidLocation | null>((resolve) => {
                  pendingResolves.push(() => resolve(loc));
                });
              }
              return Promise.resolve(loc);
            },
            loadEntityEdges(header) {
              return Promise.resolve(
                header.kind === 'edge'
                  ? { ...header, status: 'missing' as const }
                  : {
                      ...header,
                      status: 'page' as const,
                      edges: [],
                      complete: true,
                      nextCursor: null,
                    },
              );
            },
          },
        };
      }

      const engine = mount({
        scene: makeScene(allData, true),
        viewMode: 'plan',
        lod: { maxInstances: 32_000 },
      });
      await new Promise<void>((resolve) => {
        const check = () => {
          if (engine.getStats().pyramid?.state === 'ready' && engine.getPresentedCamera()) {
            resolve();
          } else {
            requestAnimationFrame(check);
          }
        };
        requestAnimationFrame(check);
      });
      engine.setTargetHighlights(['requests', 'returns']);
      const revealPromise = engine.pyramid!.reveal('returns');
      await new Promise((r) => setTimeout(r, 20));
      // Switch to restricted variant while old locate/loadPart are still pending.
      engine.setTargetHighlights([]);
      engine.setScene(makeScene(restrictedData, false), { lod: { maxInstances: 32_000 } });
      // Now flush all abort-ignoring late responses from v2-all!
      for (const resolve of pendingResolves.splice(0)) {
        resolve();
      }
      const revealOutcome = await revealPromise;
      await new Promise<void>((resolve) => {
        const check = () => {
          if (
            engine.getStats().pyramid?.state === 'ready' &&
            engine.getPresentedCamera() &&
            engine.getStats().idle
          ) {
            resolve();
          } else {
            requestAnimationFrame(check);
          }
        };
        requestAnimationFrame(check);
      });
      const view = engine.getPresentedCamera()!;
      const restrictedContainers = engine.getPresentedContainers(view.frameId)!.map((c) => c.id);
      const leakedFinance = engine.getPresentedTarget(view.frameId, 'finance');
      const leakedReturns = engine.getPresentedTarget(view.frameId, 'returns');
      const leakedInteraction = engine.interaction.getTarget('returns');

      // Full revocation via setScene(null)
      engine.setScene(null);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        revealOutcome,
        restrictedContainers,
        leakedFinance,
        leakedReturns,
        leakedInteraction,
        afterNullCamera: engine.getPresentedCamera(),
        afterNullHighlights: engine.highlightedTargetIds,
      };
    },
    { allData, restrictedData },
  );

  expect(result.revealOutcome).toBe('cancelled');
  expect(result.restrictedContainers).not.toContain('finance');
  expect(result.leakedFinance).toBeNull();
  expect(result.leakedReturns).toBeNull();
  expect(result.leakedInteraction).toBeNull();
  expect(result.afterNullCamera).toBeNull();
  expect(result.afterNullHighlights).toEqual([]);
});

// Profile B: 3-level 10k-node multi-region precomputed pyramid built directly in browser
// (root -> 8 sectors -> 64 districts = 10,000 nodes), comparing 48 vs 512 targets in plan & isometric.
for (const mode of ['plan', 'isometric'] as const satisfies readonly ViewMode[]) {
  for (const targetCount of [48, 512] as const) {
    test(`Profile B (10k 3-level pyramid): ${mode} · ${targetCount} targets (B1a, B1b, B3, B4)`, async ({
      page,
    }, testInfo) => {
      test.setTimeout(90_000);
      await runtimePage(page);
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.evaluate(() => {
        const host = document.querySelector<HTMLElement>('#host')!;
        host.style.width = '1280px';
        host.style.height = '720px';
      });

      const metrics = await page.evaluate(
        async ({ mode, targetCount }) => {
          const { layout, mount } = window.runtimeLab;
          const LIMITS: PyramidLimits = { maxBytes: 4_194_304, maxRecords: 65_536 };
          const DEFAULT_CACHE: PyramidLimits = { maxBytes: 67_108_864, maxRecords: 2_097_152 };
          const VERSION = {
            source: 'profile-b',
            view: 'prisms',
            data: '1',
            access: 'all',
            layout: '1',
          };
          const REF_RECORDS = 6;
          const descBytes = Object.values(VERSION).reduce((s, v) => s + v.length * 2, 32);

          // Build deterministic 3-level 10,000-node graph: root -> 8 sectors -> 64 districts.
          const containers: LayoutGraph['containers'][number][] = [{ id: 'root', parentId: null }];
          const nodes: LayoutGraph['nodes'][number][] = [];
          const targets: string[] = [];
          const perDistrict = targetCount === 48 ? 0 : 8;
          let total = 0;

          for (let s = 0; s < 8; s++) {
            const sectorId = `sector-${s}`;
            containers.push({ id: sectorId, parentId: 'root' });
            for (let d = 0; d < 8; d++) {
              const districtId = `district-${s}-${d}`;
              containers.push({ id: districtId, parentId: sectorId });
              const districtIndex = s * 8 + d;
              const count = districtIndex < 16 ? 157 : 156;
              for (let k = 0; k < count; k++) {
                const id = `n-${s}-${d}-${k}`;
                nodes.push({
                  id,
                  containerId: districtId,
                  footprint: [1, 1],
                  heightEnvelope: k === count - 1 ? 4 : 1,
                  attributes: { metric: k === count - 1 ? 1 : 0 },
                });
                total++;
                if (targetCount === 48) {
                  if (d < 6 && k === 0) {
                    targets.push(id);
                  }
                } else if (k < perDistrict) {
                  targets.push(id);
                }
              }
            }
          }
          if (total !== 10_000 || targets.length !== targetCount) {
            throw new Error(`Invalid 10k fixture: total=${total}, targets=${targets.length}`);
          }

          const parts = new Map<number, Uint8Array>();
          const refs = new Map<number, PyramidRef>();
          const locations = new Map<string, PyramidLocation>();

          const buildStart = performance.now();
          const root = layout.buildLayoutPyramid(
            { containers, nodes, landmarks: [], edges: [] },
            {
              limits: LIMITS,
              version: VERSION,
              layout: { padding: 12, gap: 24 },
              onLocation(id, terminal) {
                locations.set(id, { version: VERSION, id, terminal });
              },
            },
            (ref, buffer) => {
              parts.set(ref.partId, new Uint8Array(buffer));
              refs.set(ref.partId, ref);
            },
          );
          const buildMs = performance.now() - buildStart;

          // Inspect structure via openPyramidPart to identify exact sector & district part IDs and compute tightCache.
          const rootOpen = layout.openPyramidPart(
            new Uint8Array(parts.get(root.partId)!).buffer,
            { kind: 'root', ref: root },
            LIMITS,
          );
          const sectorPartIds = new Set<number>();
          const leafPartIds = new Set<number>();
          const sectorPaths: {
            sectorId: string;
            sectorPartId: number;
            sectorBytes: number;
            sectorRecords: number;
            maxLeafBytes: number;
            minLeafBytes: number;
            maxLeafRecords: number;
            minLeafRecords: number;
            leafByDistrict: Map<string, number>;
          }[] = [];

          for (const child of rootOpen.children) {
            sectorPartIds.add(child.ref.partId);
            const sectorOpen = layout.openPyramidPart(
              new Uint8Array(parts.get(child.ref.partId)!).buffer,
              { kind: 'child', entry: child },
              LIMITS,
            );
            let maxLeafBytes = 0;
            let minLeafBytes = Infinity;
            let maxLeafRecords = 0;
            let minLeafRecords = Infinity;
            const leafByDistrict = new Map<string, number>();
            for (const leaf of sectorOpen.children) {
              leafPartIds.add(leaf.ref.partId);
              leafByDistrict.set(leaf.summary.id, leaf.ref.partId);
              maxLeafBytes = Math.max(maxLeafBytes, leaf.ref.byteLength);
              minLeafBytes = Math.min(minLeafBytes, leaf.ref.byteLength);
              maxLeafRecords = Math.max(maxLeafRecords, leaf.ref.recordCount);
              minLeafRecords = Math.min(minLeafRecords, leaf.ref.recordCount);
            }
            sectorPaths.push({
              sectorId: child.summary.id,
              sectorPartId: child.ref.partId,
              sectorBytes: child.ref.byteLength,
              sectorRecords: child.ref.recordCount,
              maxLeafBytes,
              minLeafBytes,
              maxLeafRecords,
              minLeafRecords,
              leafByDistrict,
            });
          }

          const baseBytes = descBytes + root.byteLength;
          const baseRecords = REF_RECORDS + root.recordCount;
          const maxPathBytes = sectorPaths.map((s) => s.sectorBytes + s.maxLeafBytes);
          const minPathBytes = sectorPaths.map((s) => s.sectorBytes + s.minLeafBytes);
          const maxPathRecords = sectorPaths.map((s) => s.sectorRecords + s.maxLeafRecords);
          const minPathRecords = sectorPaths.map((s) => s.sectorRecords + s.minLeafRecords);

          let maxTwoBytes = 0;
          let maxTwoRecords = 0;
          for (let i = 0; i < sectorPaths.length; i++) {
            for (let j = i + 1; j < sectorPaths.length; j++) {
              maxTwoBytes = Math.max(maxTwoBytes, baseBytes + maxPathBytes[i]! + maxPathBytes[j]!);
              maxTwoRecords = Math.max(
                maxTwoRecords,
                baseRecords + maxPathRecords[i]! + maxPathRecords[j]!,
              );
            }
          }
          let minThreeBytes = Infinity;
          let minThreeRecords = Infinity;
          for (let i = 0; i < sectorPaths.length; i++) {
            for (let j = i + 1; j < sectorPaths.length; j++) {
              for (let k = j + 1; k < sectorPaths.length; k++) {
                minThreeBytes = Math.min(
                  minThreeBytes,
                  baseBytes + minPathBytes[i]! + minPathBytes[j]! + minPathBytes[k]!,
                );
                minThreeRecords = Math.min(
                  minThreeRecords,
                  baseRecords + minPathRecords[i]! + minPathRecords[j]! + minPathRecords[k]!,
                );
              }
            }
          }
          const tightCache: PyramidLimits = {
            maxBytes: Math.floor((maxTwoBytes + minThreeBytes) / 2),
            maxRecords: Math.floor((maxTwoRecords + minThreeRecords) / 2),
          };
          if (
            !(maxTwoBytes <= tightCache.maxBytes && tightCache.maxBytes < minThreeBytes) ||
            !(maxTwoRecords <= tightCache.maxRecords && tightCache.maxRecords < minThreeRecords)
          ) {
            throw new Error('Tight 3-level cache bounds invalid');
          }

          // Instrumentation counters per run
          let partIdsLoaded: number[] = [];
          let partBytes = 0;
          let locateCalls = 0;

          function makeSource(): PyramidScene['source'] {
            return {
              root,
              loadPart(ref, signal) {
                signal.throwIfAborted();
                partIdsLoaded.push(ref.partId);
                partBytes += ref.byteLength;
                return Promise.resolve(new Uint8Array(parts.get(ref.partId)!).buffer);
              },
              locate(id, signal) {
                signal.throwIfAborted();
                locateCalls++;
                return Promise.resolve(locations.get(id) ?? null);
              },
              loadEntityEdges(header, signal) {
                signal.throwIfAborted();
                return Promise.resolve(
                  header.kind === 'edge'
                    ? { ...header, status: 'missing' as const }
                    : {
                        ...header,
                        status: 'page' as const,
                        edges: [],
                        complete: true,
                        nextCursor: null,
                      },
                );
              },
            };
          }

          async function waitReadyAndIdle(engine: ReturnType<typeof mount>) {
            await new Promise<void>((resolve) => {
              const tick = () => {
                const s = engine.getStats();
                const pending = s.pyramid?.state === 'ready' ? s.pyramid.detail.pending : 1;
                if (
                  s.pyramid?.state === 'ready' &&
                  pending === 0 &&
                  s.idle &&
                  s.detailTransition === null &&
                  engine.getPresentedCamera() !== null
                ) {
                  resolve();
                } else {
                  requestAnimationFrame(tick);
                }
              };
              requestAnimationFrame(tick);
            });
          }

          function countPathVsNeighbor(ids: readonly number[], pathSet: ReadonlySet<number>) {
            let pathParts = 0;
            let neighborParts = 0;
            for (const id of ids) {
              if (pathSet.has(id)) {
                pathParts++;
              } else {
                neighborParts++;
              }
            }
            return { pathParts, neighborParts };
          }

          // --- B1a: fitBounds overview + cold leaf reveal ---
          partIdsLoaded = [];
          partBytes = 0;
          locateCalls = 0;
          const tB1aStart = performance.now();
          const engine = mount({
            scene: { source: makeSource(), limits: LIMITS, cache: DEFAULT_CACHE },
            viewMode: mode,
            reducedMotion: true,
            lod: { maxInstances: 32_000 },
          });
          await waitReadyAndIdle(engine);
          engine.setTargetHighlights(targets);
          await waitReadyAndIdle(engine);
          const b1aWallMs = performance.now() - tB1aStart;
          function verifyTargets(id?: string) {
            const active = engine.highlightedTargetIds;
            if (
              active.length !== targets.length ||
              targets.some((target, index) => active[index] !== target)
            ) {
              throw new Error(
                `Expected ${targetCount} active target IDs, received ${active.length}`,
              );
            }
            if (id) {
              const frame = engine.getPresentedCamera()!;
              const target = engine.getPresentedTarget(frame.frameId, id);
              if (
                !active.includes(id) ||
                !target ||
                target.kind === 'container' ||
                target.representation !== 'exact'
              ) {
                throw new Error('Expected an exact highlighted target: ' + id);
              }
            }
          }
          verifyTargets();
          const b1aStats = engine.getStats();
          const b1aSelectionCount = engine.interaction.selection.length;
          const b1aOverviewParts = partIdsLoaded.slice();
          const b1aBytes = partBytes;
          const b1aLeafPartsLoaded = b1aOverviewParts.filter((id) => leafPartIds.has(id)).length;
          const b1aLocates = locateCalls;

          // Verify cold reveal of target in sector-0/district-0 from B1a overview loads 1 leaf path part.
          const target0 = 'n-0-0-0';
          const path0 = new Set<number>([
            sectorPaths[0]!.sectorPartId,
            sectorPaths[0]!.leafByDistrict.get('district-0-0')!,
          ]);
          const beforeRevealB1a = partIdsLoaded.length;
          const tB1aReveal = performance.now();
          const b1aRevealRes = await engine.pyramid!.reveal(target0);
          await waitReadyAndIdle(engine);
          const b1aRevealWallMs = performance.now() - tB1aReveal;
          verifyTargets(target0);
          const b1aRevealSplit = countPathVsNeighbor(partIdsLoaded.slice(beforeRevealB1a), path0);

          // --- B1b: distant overview (pitchCss(sector.extent) < 6 -> partCalls === 1) + cold 2-level reveal ---
          // Zoom far out first so reopening with the same version keeps camera at distant overview.
          const rootBounds = rootOpen.summary.bounds;
          const centerU = (rootBounds.minU + rootBounds.maxU) / 2;
          const centerV = (rootBounds.minV + rootBounds.maxV) / 2;
          engine.flyTo({ centerU, centerV, zoom: 0.05 }, 0);
          await waitReadyAndIdle(engine);

          partIdsLoaded = [];
          partBytes = 0;
          locateCalls = 0;
          const tB1bStart = performance.now();
          engine.setScene(
            { source: makeSource(), limits: LIMITS, cache: DEFAULT_CACHE },
            { lod: { maxInstances: 32_000 } },
          );
          await waitReadyAndIdle(engine);
          engine.setTargetHighlights(targets);
          await waitReadyAndIdle(engine);
          const b1bWallMs = performance.now() - tB1bStart;
          verifyTargets();
          const b1bOverviewParts = partIdsLoaded.length;
          const b1bBytes = partBytes;
          const b1bOverviewLocates = locateCalls;
          const b1bStats = engine.getStats();
          const b1bSelectionCount = engine.interaction.selection.length;

          // Cold reveal of target0 from distant root-only overview: <= 1 locate, <= 2 path parts
          const b1bBeforeParts = partIdsLoaded.length;
          const b1bBeforeLocates = locateCalls;
          const tB1bReveal = performance.now();
          const b1bRevealRes = await engine.pyramid!.reveal(target0);
          await waitReadyAndIdle(engine);
          const b1bRevealWallMs = performance.now() - tB1bReveal;
          verifyTargets(target0);
          const b1bRevealSplit = countPathVsNeighbor(partIdsLoaded.slice(b1bBeforeParts), path0);
          const b1bRevealLocates = locateCalls - b1bBeforeLocates;
          const b1bFrame = engine.getPresentedCamera()!;
          const b1bTarget = engine.getPresentedTarget(b1bFrame.frameId, target0);
          const b1bCam = window.runtimeLab.api.createViewportCamera(b1bFrame);
          const b1bPt = b1bTarget
            ? b1bCam.project(b1bTarget.anchor.u, b1bTarget.anchor.v, b1bTarget.anchor.z, {
                x: 0,
                y: 0,
              })
            : null;
          const b1bPick = b1bPt ? engine.pickPresented(b1bFrame.frameId, b1bPt.x, b1bPt.y) : null;

          // --- B3: warm repeat reveal from distant overview (zero delta parts & locates) ---
          engine.flyTo({ centerU, centerV, zoom: 0.05 }, 0);
          await waitReadyAndIdle(engine);
          const b3BeforeParts = partIdsLoaded.length;
          const b3BeforeLocates = locateCalls;
          const tB3Start = performance.now();
          const b3RevealRes = await engine.pyramid!.reveal(target0);
          await waitReadyAndIdle(engine);
          const b3WallMs = performance.now() - tB3Start;
          verifyTargets(target0);
          const b3PartsDelta = partIdsLoaded.length - b3BeforeParts;
          const b3LocatesDelta = locateCalls - b3BeforeLocates;

          // --- B4: tight 3-level cache starting from B1b distant overview -> 3 sectors -> eviction -> return ---
          engine.flyTo({ centerU, centerV, zoom: 0.05 }, 0);
          await waitReadyAndIdle(engine);
          partIdsLoaded = [];
          partBytes = 0;
          locateCalls = 0;
          engine.setScene(
            { source: makeSource(), limits: LIMITS, cache: tightCache },
            { lod: { maxInstances: 32_000 } },
          );
          await waitReadyAndIdle(engine);
          engine.setTargetHighlights(targets);
          await waitReadyAndIdle(engine);
          verifyTargets();
          const b4StartParts = partIdsLoaded.length;

          const tB4Start = performance.now();
          const r0 = await engine.pyramid!.reveal('n-0-0-0');
          await waitReadyAndIdle(engine);
          const r1 = await engine.pyramid!.reveal('n-3-0-0');
          await waitReadyAndIdle(engine);
          const r2 = await engine.pyramid!.reveal('n-6-0-0');
          await waitReadyAndIdle(engine);
          verifyTargets('n-6-0-0');
          const b4MidStats = engine.getStats();
          const b4BeforeReturn = partIdsLoaded.length;
          const rReturn = await engine.pyramid!.reveal('n-0-0-0');
          await waitReadyAndIdle(engine);
          const b4WallMs = performance.now() - tB4Start;
          verifyTargets(target0);
          const b4ReturnSplit = countPathVsNeighbor(partIdsLoaded.slice(b4BeforeReturn), path0);
          const b4TotalPartsLoaded = partIdsLoaded.length;
          const b4EndStats = engine.getStats();
          const b4Bytes = partBytes;

          return {
            mode,
            targetCount: engine.highlightedTargetIds.length,
            buildMs,
            tightCache,
            b1a: {
              wallMs: b1aWallMs,
              cpuFramePrepMs: b1aStats.cpuFramePrepMs,
              partCalls: b1aOverviewParts.length,
              bytesLoaded: b1aBytes,
              leafPartsLoaded: b1aLeafPartsLoaded,
              locateCalls: b1aLocates,
              selectionCount: b1aSelectionCount,
              requiredInstances: b1aStats.requiredInstances,
              revealRes: b1aRevealRes,
              revealWallMs: b1aRevealWallMs,
              revealPathParts: b1aRevealSplit.pathParts,
              revealNeighborParts: b1aRevealSplit.neighborParts,
            },
            b1b: {
              wallMs: b1bWallMs,
              cpuFramePrepMs: b1bStats.cpuFramePrepMs,
              overviewPartCalls: b1bOverviewParts,
              bytesLoaded: b1bBytes,
              overviewLocates: b1bOverviewLocates,
              selectionCount: b1bSelectionCount,
              requiredInstances: b1bStats.requiredInstances,
              revealRes: b1bRevealRes,
              revealWallMs: b1bRevealWallMs,
              revealLocates: b1bRevealLocates,
              revealPathParts: b1bRevealSplit.pathParts,
              revealNeighborParts: b1bRevealSplit.neighborParts,
              representation: b1bTarget?.kind !== 'container' ? b1bTarget?.representation : null,
              pickHitId: b1bPick?.kind === 'node' ? b1bPick.id : null,
            },
            b3: {
              wallMs: b3WallMs,
              revealRes: b3RevealRes,
              partsDelta: b3PartsDelta,
              locatesDelta: b3LocatesDelta,
            },
            b4: {
              wallMs: b4WallMs,
              bytesLoaded: b4Bytes,
              startParts: b4StartParts,
              totalPartsLoaded: b4TotalPartsLoaded,
              outcomes: [r0, r1, r2, rReturn],
              midEvictions:
                b4MidStats.pyramid?.state === 'ready' ? b4MidStats.pyramid.detail.evictions : 0,
              endEvictions:
                b4EndStats.pyramid?.state === 'ready' ? b4EndStats.pyramid.detail.evictions : 0,
              residentBytes:
                b4EndStats.pyramid?.state === 'ready' ? b4EndStats.pyramid.detail.residentBytes : 0,
              residentRecords:
                b4EndStats.pyramid?.state === 'ready'
                  ? b4EndStats.pyramid.detail.residentRecords
                  : 0,
              returnPathParts: b4ReturnSplit.pathParts,
              returnNeighborParts: b4ReturnSplit.neighborParts,
              selectionCount: engine.interaction.selection.length,
            },
          };
        },
        { mode, targetCount },
      );

      await writeFile(
        testInfo.outputPath(`overlay-targets-profile-b-${mode}-${targetCount}.json`),
        JSON.stringify(metrics, null, 2) + '\n',
      );

      // Hard deterministic CI assertions (identical for 48 and 512 targets):
      expect(metrics.b1a.partCalls).toBe(9);
      expect(metrics.b1a.leafPartsLoaded).toBe(0);
      expect(metrics.b1a.locateCalls).toBe(0);
      expect(metrics.b1a.selectionCount).toBe(0);
      expect(metrics.b1a.requiredInstances).toBeNull();
      expect(metrics.b1a.revealRes).toBe('focused');
      expect(metrics.b1a.revealPathParts).toBe(1);
      expect(metrics.b1a.revealNeighborParts).toBe(0);

      expect(metrics.b1b.overviewPartCalls).toBe(1);
      expect(metrics.b1b.overviewLocates).toBe(0);
      expect(metrics.b1b.selectionCount).toBe(0);
      expect(metrics.b1b.requiredInstances).toBeNull();
      expect(metrics.b1b.revealRes).toBe('focused');
      expect(metrics.b1b.revealLocates).toBeLessThanOrEqual(1);
      expect(metrics.b1b.revealPathParts).toBe(2);
      expect(metrics.b1b.revealNeighborParts).toBe(0);
      expect(metrics.b1b.representation).toBe('exact');
      expect(metrics.b1b.pickHitId).toBe('n-0-0-0');

      expect(metrics.b3.revealRes).toBe('focused');
      expect(metrics.b3.partsDelta).toBe(0);
      expect(metrics.b3.locatesDelta).toBe(0);

      expect(metrics.b4.startParts).toBe(1);
      expect(metrics.b4.totalPartsLoaded).toBe(9);
      expect(metrics.b4.outcomes).toEqual(['focused', 'focused', 'focused', 'focused']);
      expect(metrics.b4.midEvictions).toBeGreaterThan(0);
      expect(metrics.b4.endEvictions).toBeGreaterThan(metrics.b4.midEvictions);
      expect(metrics.b4.residentBytes).toBeLessThanOrEqual(metrics.tightCache.maxBytes);
      expect(metrics.b4.residentRecords).toBeLessThanOrEqual(metrics.tightCache.maxRecords);
      expect(metrics.b4.returnPathParts).toBeGreaterThanOrEqual(1);
      expect(metrics.b4.returnPathParts).toBeLessThanOrEqual(2);
      expect(metrics.b4.returnNeighborParts).toBe(0);
      expect(metrics.b4.selectionCount).toBe(0);

      await verifyIdleZeroFps(page);
    });
  }
}
