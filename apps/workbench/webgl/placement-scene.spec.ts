import { expect, test } from '@playwright/test';
import type { AssemblyBox } from 'strategl';
import { checkErrors, placementPage, point, slot, step } from './placement-fixture.js';
import { runtimePage, startFrames } from './runtime-fixture.js';

test.afterEach(checkErrors);

const started = { ok: true };
const unavailable = { ok: false, reason: 'unavailable' };

test('keeps hidden port markers out of a chunk exposed by a taller neighbor', async ({ page }) => {
  await runtimePage(page, { manual: true });
  // One more port than an ordinary decoration page can hold.
  const count = 513;
  await page.evaluate((count) => {
    const { host, layout, mount } = window.runtimeLab;
    host.style.width = '352px';
    host.style.height = '224px';
    const ports = Array.from({ length: count }, (_, i) => ({
      id: 'p' + i,
      side: 'vMin' as const,
      u: (i + 0.5) / count,
      v: 0,
      // Separate one cross from the dense row of contact rings.
      z: i === 0 ? 1 : 0,
    }));
    const graph = layout.layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: [
          { id: 'fixed', containerId: 'root', heightEnvelope: 1, ports },
          { id: 'tall', containerId: 'root', heightEnvelope: 12, attributes: { metric: 1 } },
        ],
        landmarks: [],
        edges: [],
      },
      { minFreeSlots: 254, reserveRatio: 0 },
    );
    const scene = layout.packScene({
      ...graph,
      scene: {
        ...graph.scene,
        placements: graph.scene.placements.map((row) => ({
          ...row,
          u: row.entityId === 'fixed' ? 1 : 17,
          v: 1,
        })),
      },
    });
    const engine = mount({
      scene,
      viewMode: 'isometric',
      placement: { baseKey: 'grid', canMove: (id) => id === 'tall' },
    });
    engine.setDebug({ ports: true });
    engine.flyTo({ centerU: 3.5, centerV: -10.5, zoom: 64 }, 0);
  }, count);
  await startFrames(page);
  const proof = await page.evaluate(
    (target) => {
      const { engine, step, resetTrace, trace, area } = window.runtimeLab;
      const editor = engine.placement!;
      function measure() {
        const { visibleInstances, submittedInstances } = step();
        return {
          visibleInstances,
          submittedInstances,
          bytes: trace.writes.reduce((n, w) => n + w.bytes, 0),
        };
      }
      function cycle() {
        resetTrace();
        const move = editor.move('tall', target);
        const forward = measure();
        resetTrace();
        if (!move.ok || !editor.undo(move.transaction).ok) {
          throw new Error('Expected a move and undo');
        }
        return [forward, measure()];
      }
      const baseline = cycle();
      engine.interaction.select('fixed');
      step();
      const selected = cycle();
      engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 64 }, 0);
      const withPorts = step().submittedInstances;
      const on = area(0, 0, 352, 224);
      engine.setDebug({ ports: false });
      const markers = withPorts - step().submittedInstances;
      const off = area(0, 0, 352, 224);
      return { baseline, selected, markers, changed: on.some((c, i) => c !== off[i]) };
    },
    slot(13, 1),
  );
  expect(proof.baseline.map((frame) => frame.visibleInstances)).toEqual([1, 1]);
  expect(proof.selected).toEqual(proof.baseline);
  expect(proof.changed).toBe(true);
  expect(proof.markers).toBe(2 * count);
});

for (const mode of ['plan', 'isometric'] as const) {
  for (const adaptive of [false, true]) {
    test(`relocates the rendered prism and its named port in ${mode} with adaptive=${adaptive}`, async ({
      page,
    }) => {
      await placementPage(page, { mode, adaptive });
      const result = await page.evaluate(
        ({ adaptive, target }) => {
          const { engine, step, pixel, layout } = window.runtimeLab;
          const { graph, options } = window.placementLab;
          const editor = engine.placement!;
          const color = (u: number, v: number, z = 0) => {
            const { x, y } = engine.project(u, v, z, { x: 0, y: 0 });
            return pixel(x, y);
          };
          // Compare the first committed image against the same view without the line.
          // The named exit is offset from the default midpoint on the first half-unit leg.
          const ports = () => [color(1.25, 0.8), color(1.25, 18.8), color(3.5, 0.8)];
          function read() {
            const stats = step();
            const on = ports();
            const roofs = [color(1.5, 1.5, 1.64175), color(1.5, 19.5, 1.64175)];
            engine.setEdgeHighlight(null);
            step();
            const off = ports();
            engine.setEdgeHighlight('out');
            step();
            return {
              line: stats.edgeHighlight,
              ports: on.map((sample, i) => sample.some((c, j) => c !== off[i]![j])),
              roofs,
              visible: stats.visibleInstances,
            };
          }
          engine.setEdgeHighlight('out');
          const before = read();
          const move = editor.move('n0', target);
          if (!move.ok) {
            throw new Error(move.reason);
          }
          const relocated = read();
          engine.setEdgeHighlight('in');
          const reverse = read();
          const undo = editor.undo(move.transaction);
          const returned = read();
          // Rebuild outside the operation. Neither source geometry nor the input is pinned.
          const fresh = layout.packScene({
            ...graph,
            scene: {
              ...graph.scene,
              placements: graph.scene.placements.map((row) =>
                row.entityId === 'n0' ? { ...row, v: 19 } : row,
              ),
            },
          });
          engine.setScene(fresh, {
            placement: options,
            routing: true,
            ...(adaptive && { lod: { maxInstances: 48_000 } }),
          });
          engine.setEdgeHighlight('out');
          const reference = read();
          return { before, relocated, reverse, undo, returned, reference };
        },
        { adaptive, target: slot(1, 19) },
      );
      expect(result.before).toMatchObject({
        line: { edgeId: 'out', status: 'shown' },
        ports: [true, false, true],
        visible: 100,
      });
      expect(result.relocated).toMatchObject({
        line: { edgeId: 'out', status: 'shown' },
        ports: [false, true, true],
      });
      expect(result.relocated.roofs[0]).not.toEqual(result.before.roofs[0]);
      expect(result.relocated.roofs[1]).not.toEqual(result.before.roofs[1]);
      expect(result.relocated).toEqual(result.reference);
      expect(result.reverse).toEqual({
        ...result.relocated,
        line: { edgeId: 'in', status: 'shown' },
      });
      expect(result.undo).toMatchObject({ ok: true, kind: 'undo' });
      expect(result.returned).toEqual(result.before);
    });
  }
}

for (const adaptive of [false, true]) {
  test(`moves presented targets and passive contours across chunks, adaptive=${adaptive}`, async ({
    page,
  }) => {
    await placementPage(page, { adaptive });
    const result = await page.evaluate(
      (destination) => {
        const { engine, step, area } = window.runtimeLab;
        const editor = engine.placement!;
        const rect = (u: number, v: number) => {
          const { x, y } = engine.project(u, v, 0, { x: 0, y: 0 });
          return { x: x - 13, y: y - 13, width: 26, height: 26 };
        };
        const pixels = (v: number) => {
          const { x, y, width, height } = rect(1.5, v);
          return area(x, y, width, height);
        };
        engine.setTargetHighlights(['n0', 'n1']);
        engine.flyTo({ centerU: 3.5, centerV: 10.5, zoom: 18 }, 0);
        const before = step().frameId;
        const original = pixels(1.5);
        const move = editor.move('n0', destination);
        if (!move.ok) {
          throw new Error(move.reason);
        }
        const stale = [
          engine.getPresentedTarget(before, 'n0'),
          engine.queryPresentedObjects(before, rect(1.5, 1.5)),
          engine.getPresentedContainers(before),
        ];
        const current = step().frameId;
        const target = engine.getPresentedTarget(current, 'n0');
        const ids = (u: number, v: number) =>
          engine.queryPresentedObjects(current, rect(u, v))?.map((row) => row.id);
        const rows = [ids(1.5, 1.5), ids(1.5, 19.5), ids(3.5, 1.5)];
        const old = pixels(1.5);
        const moved = pixels(19.5);
        engine.setTargetHighlights(['n1']);
        step();
        const pixelsAtOld = pixels(1.5);
        const noGhost = old.every((byte, i) => byte === pixelsAtOld[i]);
        const plain = pixels(19.5);
        engine.interaction.select('n0');
        engine.setTargetHighlights(['n0', 'n1']);
        step();
        engine.interaction.clearSelection();
        step();
        const restored = pixels(19.5);
        // Resolve the neighbor's first isometric contour after its row was repacked.
        engine.setViewMode('isometric');
        engine.flyTo({ centerU: 3.5, centerV: 1.5, zoom: 48 }, 0);
        step();
        const neighbor = area(301, 145, 38, 84);
        if (!editor.undo(move.transaction).ok) {
          throw new Error('Expected undo');
        }
        step();
        const unchanged = area(301, 145, 38, 84);
        engine.setViewMode('plan');
        engine.flyTo({ centerU: 3.5, centerV: 10.5, zoom: 18 }, 0);
        const undone = step().frameId;
        const afterUndo = pixels(1.5);
        return {
          stale,
          rows,
          noGhost,
          moved: target?.bounds.minV,
          changed: moved.some((byte, i) => byte !== plain[i]),
          restored: moved.every((byte, i) => byte === restored[i]),
          neighbor: neighbor.every((byte, i) => byte === unchanged[i]),
          undone: engine.getPresentedTarget(undone, 'n0')?.bounds.minV,
          original: original.every((byte, i) => byte === afterUndo[i]),
        };
      },
      slot(1, 19),
    );
    expect(result).toEqual({
      stale: [null, null, null],
      rows: [[], ['n0'], ['n1']],
      noGhost: true,
      moved: 19,
      changed: true,
      restored: true,
      neighbor: true,
      undone: 1,
      original: true,
    });
  });

  test(`swaps presented targets and passive contours across chunks, adaptive=${adaptive}`, async ({
    page,
  }) => {
    await placementPage(page, { adaptive, swap: true });
    const result = await page.evaluate(
      (destination) => {
        const { engine, step, area } = window.runtimeLab;
        const editor = engine.placement!;
        const rect = (u: number, v: number) => {
          const { x, y } = engine.project(u, v, 0, { x: 0, y: 0 });
          return { x: x - 13, y: y - 13, width: 26, height: 26 };
        };
        const pixels = (v: number) => {
          const { x, y, width, height } = rect(1.5, v);
          return area(x, y, width, height);
        };
        engine.flyTo({ centerU: 3.5, centerV: 10.5, zoom: 18 }, 0);
        step();
        // Relocate n1 to another chunk first so n0 (1, 1) and n1 (1, 19) swap across chunks.
        const seed = editor.move('n1', destination);
        if (!seed.ok) {
          throw new Error(seed.reason);
        }
        engine.setTargetHighlights(['n0', 'n1']);
        const before = step().frameId;
        const beforeTop = pixels(1.5);
        const beforeBot = pixels(19.5);
        const swap = editor.swap('n0', 'n1', editor.revision);
        if (!swap.ok) {
          throw new Error(swap.reason);
        }
        const stale = [
          engine.getPresentedTarget(before, 'n0'),
          engine.getPresentedTarget(before, 'n1'),
          engine.queryPresentedObjects(before, rect(1.5, 1.5)),
        ];
        const current = step().frameId;
        const afterN0 = engine.getPresentedTarget(current, 'n0')?.bounds.minV;
        const afterN1 = engine.getPresentedTarget(current, 'n1')?.bounds.minV;
        const ids = (v: number) =>
          engine.queryPresentedObjects(current, rect(1.5, v))?.map((row) => row.id);
        const rows = [ids(1.5), ids(19.5)];
        const swappedTop = pixels(1.5);
        const swappedBot = pixels(19.5);
        // Clearing n0 must unhighlight only (1, 19) while keeping n1 highlighted at (1, 1).
        engine.setTargetHighlights(['n1']);
        step();
        const onlyN1Top = pixels(1.5);
        const onlyN1Bot = pixels(19.5);
        // Clearing n1 must unhighlight only (1, 1) while keeping n0 highlighted at (1, 19).
        engine.setTargetHighlights(['n0']);
        step();
        const onlyN0Top = pixels(1.5);
        const onlyN0Bot = pixels(19.5);
        engine.setTargetHighlights(['n0', 'n1']);
        step();
        if (!editor.undo(swap.transaction).ok) {
          throw new Error('Expected undo');
        }
        const undone = step().frameId;
        return {
          stale,
          afterN0,
          afterN1,
          rows,
          n0Moved: swappedBot.some((b, i) => b !== onlyN1Bot[i]),
          n1KeptOnTop: swappedTop.every((b, i) => b === onlyN1Top[i]),
          n1Moved: swappedTop.some((b, i) => b !== onlyN0Top[i]),
          n0KeptOnBot: swappedBot.every((b, i) => b === onlyN0Bot[i]),
          undoneN0: engine.getPresentedTarget(undone, 'n0')?.bounds.minV,
          undoneN1: engine.getPresentedTarget(undone, 'n1')?.bounds.minV,
          restoredTop: beforeTop.every((b, i) => b === pixels(1.5)[i]),
          restoredBot: beforeBot.every((b, i) => b === pixels(19.5)[i]),
        };
      },
      slot(1, 19),
    );
    expect(result).toEqual({
      stale: [null, null, null],
      afterN0: 19,
      afterN1: 1,
      rows: [['n1'], ['n0']],
      n0Moved: true,
      n1KeptOnTop: true,
      n1Moved: true,
      n0KeptOnBot: true,
      undoneN0: 1,
      undoneN1: 19,
      restoredTop: true,
      restoredBot: true,
    });
  });

  test(`requires a visible source for pointing but allows offscreen commands, adaptive=${adaptive}`, async ({
    page,
  }) => {
    await placementPage(page, { mode: 'isometric', adaptive });
    const begin = await page.evaluate(
      (target) => {
        const { engine, step } = window.runtimeLab;
        const editor = engine.placement!;
        editor.move('n0', target);
        step();
        // The top of n3's envelope projects to y=397. Its entire stage is below y=434.
        engine.flyTo({ centerU: 0.375, centerV: -2.625, zoom: 96 }, 0);
        step();
        return editor.begin('n3');
      },
      slot(1, 19),
    );
    const hole = await point(page, 1.5, 1.5);
    await page.mouse.click(hole.x, hole.y);
    await step(page);
    expect(begin).toEqual(unavailable);
    const result = await page.evaluate(
      (target) => {
        const { engine, step } = window.runtimeLab;
        const editor = engine.placement!;
        const before = editor.revision;
        const move = editor.move('n3', target);
        if (!move.ok) {
          throw new Error(move.reason);
        }
        step();
        const visible = editor.begin('n3');
        editor.cancel();
        const undo = editor.undo(move.transaction);
        step();
        return { before, visible, undone: undo.ok, hidden: editor.begin('n3') };
      },
      slot(1, 1),
    );
    expect(result).toEqual({ before: 1, visible: started, undone: true, hidden: unavailable });
  });

  test(`clips the actual stage and detail at the viewport edge, adaptive=${adaptive}`, async ({
    page,
  }) => {
    await placementPage(page, { mode: 'isometric', adaptive, count: 4 });
    await page.evaluate((adaptive) => {
      const { engine, layout, step } = window.runtimeLab;
      const graph = layout.layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: [{ id: 'n0', containerId: 'root', heightEnvelope: 8, attributes: { metric: 0 } }],
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 63, reserveRatio: 0 },
      );
      const scene = layout.packScene({
        ...graph,
        scene: {
          ...graph.scene,
          placements: graph.scene.placements.map((row) => ({ ...row, u: 11, v: 11 })),
        },
      });
      engine.setScene(scene, {
        placement: window.placementLab.options,
        ...(adaptive && { lod: { maxInstances: 18_000 } }),
      });
      engine.flyTo({ centerU: 3.5, centerV: 3.5, zoom: 256 }, 0);
      step();
    }, adaptive);
    await page.mouse.move(320, 210);
    const result = await page.evaluate((adaptive) => {
      const { engine, step } = window.runtimeLab;
      const editor = engine.placement!;
      function probe() {
        const detail = step().detail;
        const hit = engine.interaction.hoveredId;
        const begin = editor.begin('n0');
        editor.cancel();
        return { detail, hit, begin };
      }
      const low = probe();
      engine.patchAttribute('n0', 'metric', 1);
      const high = probe();
      // Assembly coordinates are quantized before placement.
      const roofU = 11 + Math.fround(0.27);
      const roofV = 11 + Math.fround(0.24);
      const top = 8 * Math.fround(0.995);
      function align(zoom: number, u: number, v: number, x: number, y: number) {
        engine.flyTo({ centerU: 11.5, centerV: 11.5, zoom }, 0);
        const p = engine.project(u, v, top, { x: 0, y: 0 });
        engine.panBy(x - p.x, y - p.y);
      }
      align(256, roofU, roofV, 320, 420);
      const roofTangent = probe();
      // This tip enters the viewport but ends before the last pixel center.
      align(256, roofU, roofV, 320, 419.6);
      const subpixel = probe();
      // The analytic shape can reach a pixel center while the rasterized
      // right edge or roof still excludes it. Keep a clearly visible control.
      const lastPixel = [0.51, 0.75].map((width) => {
        engine.setViewMode('plan');
        align(6, 12, 11, width, 210);
        const plan = probe();
        engine.setViewMode('isometric');
        align(256, roofU, roofV, 320.5, 420 - width);
        return { plan: plan.begin, roof: probe().begin };
      });
      const edges = [6, 48].map((scale) => {
        engine.setViewMode('plan');
        align(scale, 11, 11, 640, 210);
        const tangent = probe();
        align(scale, 11, 11, 639, 210);
        const plan = probe();
        engine.setViewMode('isometric');
        // The coarse shell reaches the cell corner. The full roof is inset.
        align(2 * scale, 11, 11, 320, 419);
        const shell = probe();
        align(2 * scale, roofU, roofV, 320, 419);
        const roof = probe();
        // The projected bounding rectangle enters at bottom left, the box does not.
        const full = scale === 48;
        align(2 * scale, full ? roofU : 11, full ? roofV : 11, -scale / 4, 420 - scale / 20);
        return { tangent, plan, shell, roof, corner: probe() };
      });
      if (!adaptive) {
        return { low, high, roofTangent, subpixel, lastPixel, edges };
      }
      // Hold the gesture while the active cut switches under a stationary camera.
      align(24, 11, 11, 320, 419);
      engine.zoomAt(320, 210, 0.5);
      step();
      engine.setReducedMotion(false);
      engine.zoomAt(320, 210, 2);
      step();
      const begin = editor.begin('n0');
      const before = step(90).detail;
      const after = step(1).detail;
      const tail = window.placementLab.previews.slice(-2);
      return {
        low,
        high,
        roofTangent,
        subpixel,
        lastPixel,
        edges,
        cut: { begin, before, after, tail, active: editor.cancel() },
      };
    }, adaptive);
    expect(result.low).toMatchObject({ hit: 'root', begin: unavailable });
    expect(result.high).toMatchObject({ hit: 'n0', begin: started });
    expect(result.roofTangent).toMatchObject({ detail: 'full', begin: unavailable });
    expect(result.subpixel.begin).toEqual(unavailable);
    expect(result.lastPixel).toEqual([
      { plan: unavailable, roof: unavailable },
      { plan: started, roof: started },
    ]);
    for (const [i, edge] of result.edges.entries()) {
      const detail = i === 0 ? 'coarse' : 'full';
      expect(edge).toMatchObject({
        tangent: { begin: unavailable },
        plan: { detail, begin: started },
        shell: { detail, begin: i === 0 ? started : unavailable },
        roof: { detail, begin: started },
        corner: { begin: unavailable },
      });
    }
    if (adaptive) {
      expect(result.cut).toMatchObject({
        begin: started,
        before: 'coarse',
        after: 'full',
        tail: [{ reason: 'cancelled' }, null],
        active: false,
      });
    }
  });

  test(`requires an exposed source behind another prism, adaptive=${adaptive}`, async ({
    page,
  }) => {
    await placementPage(page, { mode: 'isometric', adaptive, count: 4 });
    const result = await page.evaluate((adaptive) => {
      const { engine, layout, step } = window.runtimeLab;
      const graph = layout.layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: [1.65, 4].map((heightEnvelope, i) => ({
            id: 'n' + i,
            containerId: 'root',
            heightEnvelope,
            attributes: { metric: 1 },
          })),
          edges: [],
          landmarks: [],
        },
        { minFreeSlots: 62, reserveRatio: 0 },
      );
      const placements = graph.scene.placements.map((row) => {
        const corner = row.entityId === 'n0' ? 11 : 13;
        return { ...row, u: corner, v: corner };
      });
      engine.setScene(layout.packScene({ ...graph, scene: { ...graph.scene, placements } }), {
        placement: window.placementLab.options,
        ...(adaptive && { lod: { maxInstances: 18_000 } }),
      });
      engine.flyTo({ centerU: 8.75, centerV: 8.75, zoom: 256 }, 0);
      step();
      const editor = engine.placement!;
      function probe(id: string) {
        const begin = editor.begin(id);
        editor.cancel();
        return begin;
      }
      // Only the roof can enter the viewport. The taller neighbor masks it.
      const hidden = probe('n0');
      const move = editor.move('n1', { explicitContainerId: 'root', localU: 1, localV: 13 });
      if (!move.ok) {
        throw new Error(move.reason);
      }
      step();
      const exposed = probe('n0');
      editor.undo(move.transaction);
      step();
      const restored = probe('n0');
      // The leading corner of the taller prism projects to (327.68, 151).
      // The center column at x=320 is hidden even with three pixels of roof exposed.
      engine.flyTo({ centerU: 8.61, centerV: 8.61, zoom: 512 }, 0);
      function cover(y: number) {
        engine.setPreviews([
          {
            key: 'panel',
            specimenId: engine.specimens[0]!.id,
            mode: 'plan',
            rectCss: { x: 0, y, width: 640, height: 420 - y },
          },
        ]);
        step();
        return probe('n1');
      }
      const tip = [cover(151), cover(154)];
      return { hidden, exposed, restored, tip, revision: editor.revision };
    }, adaptive);
    expect(result).toEqual({
      hidden: unavailable,
      exposed: started,
      restored: unavailable,
      tip: [unavailable, started],
      revision: 2,
    });
  });

  test(`accounts for rasterization of a roof in front of the source, adaptive=${adaptive}`, async ({
    page,
  }) => {
    await placementPage(page, { mode: 'isometric', adaptive, count: 4 });
    const result = await page.evaluate((adaptive) => {
      const { engine, layout, step } = window.runtimeLab;
      // The tips project to (320.69,419.1) and (320.69,419.406). Only one
      // pixel could expose the back roof. Its center misses the nearer
      // silhouette by 0.001 CSS pixels before rasterization.
      const scale = 50;
      const lift = Math.sqrt(1.5);
      const front = 4 + (2 - 0.306 / scale) / lift / 0.995;
      const graph = layout.layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: [4, front].map((heightEnvelope, i) => ({
            id: 'n' + i,
            containerId: 'root',
            heightEnvelope,
            attributes: { metric: 1 },
          })),
          edges: [],
          landmarks: [],
        },
        { minFreeSlots: 62, reserveRatio: 0 },
      );
      const placements = graph.scene.placements.map((row) => {
        const corner = row.entityId === 'n0' ? 7 : 9;
        return { ...row, u: corner, v: corner };
      });
      engine.setScene(layout.packScene({ ...graph, scene: { ...graph.scene, placements } }), {
        placement: window.placementLab.options,
        ...(adaptive && { lod: { maxInstances: 18_000 } }),
      });
      const center = 7.255 - lift * 3.98 - 209.1 / scale;
      const offset = (0.03 - 0.69 / scale) / 2;
      engine.flyTo({ centerU: center + offset, centerV: center - offset, zoom: 2 * scale }, 0);
      step();
      const editor = engine.placement!;
      const blocked = editor.begin('n0');
      editor.cancel();
      const moved = editor.move('n1', { explicitContainerId: 'root', localU: 13, localV: 1 });
      step();
      return { moved: moved.ok, blocked, exposed: editor.begin('n0') };
    }, adaptive);
    expect(result).toEqual({ moved: true, blocked: unavailable, exposed: started });
  });

  test(`checks the whole subpixel margin on a narrow mast, adaptive=${adaptive}`, async ({
    page,
  }) => {
    await placementPage(page, { mode: 'isometric', adaptive, count: 4 });
    const result = await page.evaluate((adaptive) => {
      const { engine, api, layout, step, area } = window.runtimeLab;
      const graph = layout.layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: [8, 10].map((heightEnvelope, i) => ({
            id: 'n' + i,
            containerId: 'root',
            heightEnvelope,
            attributes: { metric: i === 0 ? 1 : 0.8 },
          })),
          edges: [],
          landmarks: [],
        },
        { minFreeSlots: 254, reserveRatio: 0 },
      );
      const placements = graph.scene.placements.map((row) => {
        const corner = row.entityId === 'n0' ? 11 : 13;
        return { ...row, u: corner, v: corner };
      });
      const scene = layout.packScene({ ...graph, scene: { ...graph.scene, placements } });
      // Project each mast into [320.5 + left, 320.5 + right] CSS pixels.
      const scale = 32;
      function mast(left: number, right: number, material = 'accent'): AssemblyBox {
        const u = 0.5 + (left + right) / (2 * scale);
        const r = (right - left) / (4 * scale);
        return { min: [u - r, 0.5 - r, 0], max: [u + r, 0.5 + r, 1], material };
      }
      function probe(split: boolean, covered: boolean) {
        const pack = structuredClone(api.Prisms);
        const stages = pack.assemblies[0]!.variants[0]!.stages;
        Object.assign(stages[5]!, {
          boxes: split ? [mast(-0.6, 0.01), mast(0.05, 0.6)] : [mast(-0.6, 0.6)],
        });
        Object.assign(stages[4]!, {
          boxes: [covered ? mast(0.01, 0.05, 'structure') : mast(0.095, 0.7, 'structure')],
        });
        engine.setWorldPack(pack);
        engine.setScene(scene, {
          placement: window.placementLab.options,
          ...(adaptive && { lod: { maxInstances: 48_000 } }),
        });
        engine.flyTo(
          { centerU: 2.75 - 0.25 / scale, centerV: 2.75 + 0.25 / scale, zoom: 2 * scale },
          0,
        );
        step();
        const editor = engine.placement!;
        const start = area(0, 0, 640, 420);
        const differs = () => area(0, 0, 640, 420).some((channel, i) => channel !== start[i]);
        const move = editor.move('n0', { explicitContainerId: 'root', localU: 31, localV: 1 });
        if (!move.ok) {
          throw new Error(move.reason);
        }
        step();
        const visible = differs();
        editor.undo(move.transaction);
        step();
        const restored = !differs();
        const begin = editor.begin('n0');
        editor.cancel();
        return { visible, restored, begin };
      }
      return [probe(true, false), probe(false, true), probe(false, false)];
    }, adaptive);
    const hidden = { visible: false, restored: true, begin: unavailable };
    expect(result).toEqual([hidden, hidden, { visible: true, restored: true, begin: started }]);
  });

  test(`publishes a new hover proposal only when a move changes the hit, adaptive=${adaptive}`, async ({
    page,
  }) => {
    await placementPage(page, { adaptive, controlledHover: true });
    const over = await point(page, 1.5, 1.5);
    await page.mouse.move(over.x, over.y);
    const result = await page.evaluate(
      (target) => {
        const { engine, step } = window.runtimeLab;
        const { interaction, placement } = engine;
        const { hovers } = window.placementLab;
        function move(id: string) {
          const result = placement!.move(id, target);
          if (!result.ok) {
            throw new Error(result.reason);
          }
          step();
          return result.transaction;
        }
        // The host ignores the first proposal. An unrelated move must not repeat it.
        interaction.sync({ hover: null });
        placement!.undo(move('n75'));
        step();
        const count = hovers.length;
        interaction.sync({ hover: 'n0' });
        const local = move('n0');
        interaction.sync({ hover: 'root' });
        placement!.undo(local);
        step();
        return { count, ids: hovers.map((event) => event.next?.id), revision: placement!.revision };
      },
      slot(1, 19),
    );
    expect(result).toEqual({ count: 1, ids: ['n0', 'root', 'n0'], revision: 4 });
  });

  test(`clears label positions when reopening a pinned grid, adaptive=${adaptive}`, async ({
    page,
  }) => {
    await placementPage(page, { adaptive });
    const counts = await page.evaluate(
      ({ adaptive, target }) => {
        const { engine, step, resetTrace, trace } = window.runtimeLab;
        const { scene, options } = window.placementLab;
        const editor = engine.placement!;
        const move = editor.move('n0', target);
        if (!move.ok) {
          throw new Error(move.reason);
        }
        step();
        const labels = [{ kind: 'node' as const, id: 'n0', text: 'Hi', priority: 10 }];
        function draw() {
          resetTrace();
          step();
          return trace.labelDraws.reduce((sum, draw) => sum + draw.instances, 0);
        }
        engine.setLabels(labels);
        engine.flyTo({ centerU: 1.5, centerV: 29.25, zoom: 20 }, 0);
        const before = draw();
        engine.setScene(scene, {
          placement: { ...options, initial: editor.save() },
          routing: true,
          labels,
          ...(adaptive && { lod: { maxInstances: 48_000 } }),
        });
        // At y=7 only a label kept from the preceding frame would fit.
        engine.setLabelsVisible(false);
        engine.flyTo({ centerU: 1.5, centerV: 29.65, zoom: 20 }, 0);
        const hidden = draw();
        engine.setLabelsVisible(true);
        return { before, hidden, visible: draw() };
      },
      { adaptive, target: slot(1, 19) },
    );
    expect(counts.before).toBeGreaterThan(0);
    expect(counts.hidden).toBe(0);
    expect(counts.visible).toBe(0);
  });

  test(`keeps borrowed addresses while hits, labels and hover follow the working rows, adaptive=${adaptive}`, async ({
    page,
  }) => {
    await placementPage(page, { adaptive });
    const origin = await point(page, 1.5, 1.5);
    const destination = await point(page, 1.5, 19.5);
    const neighbor = await point(page, 3.5, 1.5);
    await page.mouse.move(origin.x, origin.y);
    const moved = await page.evaluate(
      (target) => {
        const { engine, step, trace } = window.runtimeLab;
        const { interaction, placement } = engine;
        const prior = interaction.getTarget('n0');
        const other = interaction.getTarget('n1');
        engine.setLabels([{ id: 'n0', kind: 'node', text: 'A', priority: 1 }]);
        step();
        const label = () => trace.labelDraws.at(-1)!.rows[1]!;
        const firstLabel = label();
        const move = placement!.move('n0', target);
        const current = interaction.getTarget('n0');
        const blocked = placement!.move('n1', { ...target, localV: 1 });
        step();
        return {
          hover: interaction.hoveredId,
          prior,
          current,
          other,
          neighbor: interaction.getTarget('n1'),
          move,
          blocked,
          shift: label() - firstLabel,
        };
      },
      slot(1, 19),
    );
    const address = { kind: 'nodes', chunk: 0, row: 0 };
    expect(moved).toMatchObject({
      hover: 'root',
      prior: { id: 'n0', bounds: { minU: 1, minV: 1 }, address },
      current: { id: 'n0', bounds: { minU: 1, minV: 19 }, address },
      move: { ok: true, kind: 'move' },
      blocked: { ok: false, reason: 'unavailable' },
    });
    expect(moved.shift).toBeGreaterThan(240);
    expect(moved.neighbor).toEqual(moved.other);
    await page.mouse.move(neighbor.x, neighbor.y);
    expect(await page.evaluate(() => window.placementLab.hovers.at(-1)?.hit)).toMatchObject({
      id: 'n1',
      geometryRevision: 17,
      address: { ...address, row: 1 },
    });
    await page.mouse.click(destination.x, destination.y);
    expect(await page.evaluate(() => window.placementLab.selections.at(-1)?.hit)).toMatchObject({
      id: 'n0',
      geometryRevision: 17,
      address,
      worldPoint: { u: 1.5, v: 19.5 },
    });
    await page.mouse.move(origin.x, origin.y);
    const restored = await page.evaluate(() => {
      const { engine, step, api } = window.runtimeLab;
      const { scene, changes } = window.placementLab;
      const editor = engine.placement!;
      const patch = engine.patchAttribute('n0', 'metric', 0);
      engine.setTheme('light');
      engine.setWorldPack(api.Prisms);
      step();
      const retained = editor.get('n0');
      const undo = editor.undo(changes[0]!.transaction);
      step();
      const { nodes, origin } = scene.chunks[patch!.chunk]!;
      const rank = nodes.entityIndex[patch!.row]!;
      return {
        patch,
        retained,
        undo,
        hover: engine.interaction.hoveredId,
        selection: engine.interaction.selection,
        owner: [
          scene.nodes[rank]!.id,
          nodes.v[patch!.row]! + origin[1]!,
          scene.nodes[rank]!.attributes.metric,
        ],
        current: editor.get('n0'),
      };
    });
    expect(restored).toMatchObject({
      patch: { ...address, key: 'metric', geometryRevision: 17, attributeRevision: 1 },
      retained: { slot: slot(1, 19), pinned: true },
      undo: { ok: true, kind: 'undo' },
      hover: 'n0',
      selection: ['n0'],
      owner: ['n0', 1, 0],
      current: { slot: slot(1, 1), pinned: false },
    });
  });
}

test('reopens the moved peak after a summary cut and cancels a stale detail transition', async ({
  page,
}) => {
  await placementPage(page, { adaptive: true });
  const result = await page.evaluate(
    (slot) => {
      const { engine, step } = window.runtimeLab;
      const editor = engine.placement!;
      engine.setEdgeHighlight('out');
      engine.interaction.select('n0');
      engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 0.5 }, 0);
      const overview = step();
      const hidden = editor.begin('n0');
      const move = editor.move('n0', slot);
      if (!move.ok) {
        throw new Error(move.reason);
      }
      const moved = step();
      const peak = engine.interaction.getTarget('n0');
      engine.setReducedMotion(false);
      engine.flyTo({ centerU: 1.5, centerV: 19.5, zoom: 12 }, 0);
      step();
      const blending = step(85);
      const undo = editor.undo(move.transaction);
      const shown = step();
      return {
        overview,
        hidden,
        moved,
        peak,
        blending,
        undo,
        shown,
        selection: engine.interaction.selection,
      };
    },
    slot(1, 19),
  );
  expect(result.hidden).toEqual(unavailable);
  for (const frame of [result.overview, result.moved]) {
    expect(frame).toMatchObject({
      detail: 'summary',
      edgeHighlight: { edgeId: 'out', status: 'hidden' },
    });
  }
  expect(result.peak).toMatchObject({ id: 'n0', bounds: { minV: 19 } });
  expect(result.blending.detailTransition).not.toBeNull();
  expect(result.undo).toMatchObject({ ok: true });
  expect(result.shown).toMatchObject({ detailTransition: null });
  expect(result.selection).toEqual(['n0']);
  await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    engine.setReducedMotion(true);
    engine.setViewMode('isometric');
    engine.flyTo({ centerU: 11.5, centerV: 10.5, zoom: 28 }, 0);
  });
  expect(await step(page)).toMatchObject({
    edgeHighlight: { edgeId: 'out', status: 'shown' },
    viewMode: 'isometric',
  });
  const roof = await point(page, 1.5, 1.5, 1.64175);
  await page.mouse.move(roof.x, roof.y);
  expect(await page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId)).toBe('n0');
});
