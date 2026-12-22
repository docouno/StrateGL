import { expect, test } from '@playwright/test';
import type { LayoutGraph } from 'strategl/layout';
import { runtimePage, startFrames } from './runtime-fixture.js';

function rooms(
  side: number,
  size: number,
  i: number,
  j: number,
  middle?: 'open' | 'solid',
): LayoutGraph {
  const children = Array.from({ length: side ** 2 }, (_, k) => ({ id: 'c' + k, parentId: 'r' }));
  const v = middle === 'solid' ? 0.5 : size / 2;
  return {
    containers: [{ id: 'r', parentId: null }, ...children],
    landmarks: [],
    nodes: children.flatMap<LayoutGraph['nodes'][number]>(({ id: containerId }, k) =>
      middle === 'open' && k === 1
        ? Array.from({ length: 4 }, (_, m) => ({ id: 'b' + m, containerId }))
        : [
            {
              id: 'n' + k,
              containerId,
              footprint: [size, size],
              ports: [
                { id: 'p', side: 'uMax', u: size, v, z: 0 },
                { id: 'q', side: 'uMin', u: 0, v, z: 0 },
              ],
            },
          ],
    ),
    edges: [
      {
        id: 'go',
        source: { entityId: 'n' + i, portId: 'p' },
        target: { entityId: 'n' + j, portId: 'q' },
        directed: true,
        weight: 0,
      },
      {
        id: 'back',
        source: { entityId: 'n' + j, portId: 'q' },
        target: { entityId: 'n' + i, portId: 'p' },
        directed: true,
        weight: 0,
      },
    ],
  };
}

for (const dpr of [1, 2]) {
  test.describe('Doors at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    test('keeps grid guides under both walls at chunk cuts', async ({ page }) => {
      await runtimePage(page, { manual: true });
      const probe = await page.evaluateHandle(
        (graph) => {
          const { layout, mount, step, pixel, submissions } = window.runtimeLab;
          const scene = layout.packScene(
            layout.layoutGraph(graph, {
              minFreeSlots: 0,
              reserveRatio: 0,
              placementMode: () => 'docked',
            }),
          );
          const engine = mount({ scene, viewMode: 'isometric', theme: 'dark' });
          return (adaptive: boolean) => {
            if (adaptive) {
              engine.setScene(scene, { lod: { maxInstances: 4096 } });
            }
            return [true, false].map((vertical) => {
              const centerU = vertical ? 7 : 16;
              const centerV = vertical ? 16 : 7;
              engine.flyTo({ centerU, centerV, zoom: 64 }, 0);
              const { dpr, idle, submittedInstances } = step();
              // Probe the two backing pixels nearest the projected wall axis.
              const { x, y } = engine.project(centerU, centerV, 0, { x: 0, y: 0 });
              const wall = [-0.5, 0.5].map(
                (d) => pixel(x + d / dpr, y + (vertical ? -d : d) / dpr)[0]!,
              );
              const guide = engine.project(vertical ? 6.5 : 16, vertical ? 16 : 6.5, 0, { x, y });
              return {
                wall,
                guide: pixel(guide.x, guide.y)[0]!,
                submittedInstances,
                actual: submissions.at(-1)!.instances,
                idle,
              };
            });
          };
        },
        rooms(3, 3, 0, 2),
      );
      await startFrames(page);
      for (const adaptive of [false, true]) {
        for (const frame of await probe.evaluate((draw, adaptive) => draw(adaptive), adaptive)) {
          expect(frame.idle).toBe(true);
          expect(frame.submittedInstances).toBe(frame.actual);
          expect(frame.guide).toBeGreaterThan(70);
          expect(frame.guide).toBeLessThan(155);
          expect(Math.min(...frame.wall)).toBeGreaterThan(220);
        }
      }
      await page.evaluate(() => window.runtimeLab.engine.dispose());
    });

    for (const viewMode of ['plan', 'isometric'] as const) {
      test(
        'keeps the opening distinct under the complete outline in ' + viewMode,
        async ({ page }) => {
          await runtimePage(page, { manual: true });
          const probe = await page.evaluateHandle(
            ({ viewMode, open, solid }) => {
              const { api, layout, mount, step, host, pixel, submissions } = window.runtimeLab;
              host.style.height = '480px';
              const pack = (graph: LayoutGraph) =>
                layout.packScene(
                  layout.layoutGraph(graph, {
                    minFreeSlots: 0,
                    reserveRatio: 0,
                    placementMode: () => 'docked',
                  }),
                );
              const direct = pack(open);
              const outside = pack(solid);
              const engine = mount({ scene: direct, routing: true, viewMode });
              const { interaction } = engine;
              const project = (u: number, v: number) => engine.project(u, v, 0, { x: 0, y: 0 });
              function install(adaptive: boolean, theme: 'dark' | 'light', detour: boolean) {
                interaction.setFocus(null);
                interaction.clearSelection();
                engine.setScene(
                  detour ? outside : direct,
                  adaptive ? { routing: true, lod: { maxInstances: 4096 } } : { routing: true },
                );
                engine.setTheme(theme);
                engine.flyTo(
                  { centerU: 9.5, centerV: 4.5, zoom: viewMode === 'plan' ? 20 : 40 },
                  0,
                );
                engine.setEdgeHighlight('go');
                step();
                return project(7.25, 4.25);
              }
              function inspect(
                theme: 'dark' | 'light',
                role: 'idle' | 'A' | 'B' | 'both' | 'focus' | 'outside' | 'hover',
              ) {
                if (role === 'A' || role === 'both') {
                  interaction.select('c0');
                }
                if (role === 'B') {
                  interaction.select('c1');
                }
                if (role === 'both') {
                  interaction.select('c1', 'add');
                }
                if (role === 'focus') {
                  interaction.clearSelection();
                  interaction.setFocus('c1');
                }
                const { submittedInstances, edgeHighlight, idle, dpr } = step();
                const p = api.Prisms.palettes[theme];
                const base = p.field[0] * 255;
                const contrast = (p.outline[0] - p.field[0]) * 255;
                // Integrate contrast across the wall normal. Sampling the
                // center alone cannot distinguish the two opaque stroke weights.
                function sample(u: number, v: number) {
                  const { x, y } = project(u, v);
                  const axis = project(u, v + 1);
                  const dx = axis.y - y,
                    dy = x - axis.x,
                    n = Math.hypot(dx, dy);
                  let sum = 0;
                  let peak = 0;
                  for (let s = -3; s <= 3; s += 0.125) {
                    const ink = (pixel(x + (s * dx) / n, y + (s * dy) / n)[0]! - base) / contrast;
                    sum += ink / 8;
                    peak = Math.max(peak, ink);
                  }
                  return { sum, peak };
                }
                const accent = (u: number, v: number) => {
                  const { x, y } = project(u, v);
                  const rgb = pixel(x, y);
                  return p.accent.slice(0, 3).every((c, k) => Math.abs(rgb[k]! - c * 255) < 20);
                };
                const path =
                  role === 'outside'
                    ? [accent(6.5, 2), accent(9.5, 1.5), accent(12.5, 2)]
                    : [accent(7, 4.5), accent(9.5, 4.5), accent(12, 4.5)];
                return {
                  role,
                  gap: sample(7, 4.25),
                  next: sample(12, 4.25),
                  wall: sample(7, 3.5),
                  edge: sample(2, 3.5),
                  path,
                  focus: interaction.focusedId,
                  hover: interaction.hoveredId,
                  selection: interaction.selection,
                  edgeHighlight,
                  submittedInstances,
                  idle,
                  dpr,
                  actual: submissions.at(-1)!.instances,
                };
              }
              return { install, inspect };
            },
            { viewMode, open: rooms(3, 3, 0, 2, 'open'), solid: rooms(3, 3, 0, 2, 'solid') },
          );
          await startFrames(page);
          for (const theme of ['dark', 'light'] as const) {
            for (const adaptive of [false, true]) {
              const at = await probe.evaluate(
                ({ install }, { adaptive, theme }) => install(adaptive, theme, false),
                { adaptive, theme },
              );
              await page.mouse.move(at.x, at.y);
              const hover = await probe.evaluate(
                ({ inspect }, theme) => inspect(theme, 'hover'),
                theme,
              );
              await page.mouse.move(690, 100);
              const frames = await probe.evaluate(
                ({ inspect, install }, { adaptive, theme }) => {
                  const frames = (['idle', 'A', 'B', 'both', 'focus'] as const).map((role) =>
                    inspect(theme, role),
                  );
                  install(adaptive, theme, true);
                  frames.push(inspect(theme, 'outside'));
                  return frames;
                },
                { adaptive, theme },
              );
              expect(hover.hover).toBe('c1');
              for (const result of [...frames, hover]) {
                const reason = JSON.stringify({ theme, adaptive, result });
                expect(result, reason).toMatchObject({
                  idle: true,
                  dpr,
                  edgeHighlight: { edgeId: 'go', status: 'shown' },
                  submittedInstances: result.actual,
                  path: [true, true, true],
                });
                expect(result.wall.peak - result.gap.peak, reason).toBeGreaterThan(0.08);
                if (result.role === 'idle') {
                  expect(result.gap.peak, reason).toBeLessThan(0.08);
                  expect(result.next.peak, reason).toBeLessThan(0.08);
                  expect(result.wall.sum - result.edge.sum, reason).toBeGreaterThan(0.4);
                }
                if (['A', 'B', 'both', 'hover'].includes(result.role)) {
                  expect(result.gap.peak, reason).toBeGreaterThan(0.08);
                }
                if (result.role === 'focus') {
                  expect(result.focus).toBe('c1');
                }
              }
            }
          }
          await page.evaluate(() => window.runtimeLab.engine.dispose());
        },
      );
    }
  });
}

test('shares the selected outline of sixteen coincident rooms', async ({ page }) => {
  await runtimePage(page, { manual: true });
  const base = rooms(3, 3, 0, 2, 'open');
  const ids = ['c0', ...Array.from({ length: 15 }, (_, i) => 'w' + i)];
  const graph = {
    ...base,
    containers: [...base.containers, ...ids.slice(1).map((id, i) => ({ id, parentId: ids[i]! }))],
    nodes: base.nodes.map((n) => (n.id === 'n0' ? { ...n, containerId: ids.at(-1)! } : n)),
  };
  await page.evaluate(
    ({ graph, ids }) => {
      const { layout, mount } = window.runtimeLab;
      const scene = layout.packScene(
        layout.layoutGraph(graph, {
          minFreeSlots: 0,
          reserveRatio: 0,
          placementMode: () => 'docked',
        }),
      );
      mount({
        scene,
        routing: true,
        viewMode: 'plan',
        theme: 'dark',
        interaction: { defaultSelection: ids },
      });
    },
    { graph, ids },
  );
  await startFrames(page);
  for (const adaptive of [false, true]) {
    const results = await page.evaluate(
      ({ adaptive, graph, ids }) => {
        const { layout, engine, step, pixel, submissions } = window.runtimeLab;
        if (adaptive) {
          const scene = layout.packScene(
            layout.layoutGraph(graph, {
              minFreeSlots: 0,
              reserveRatio: 0,
              placementMode: () => 'docked',
            }),
          );
          engine.setScene(scene, { routing: true, lod: { maxInstances: 4096 } });
        }
        const { interaction } = engine;
        engine.flyTo({ centerU: 7, centerV: 4.5, zoom: 20 }, 0);
        engine.setEdgeHighlight('go');
        function draw() {
          const { submittedInstances, edgeHighlight } = step();
          const { x, y } = engine.project(7, 4.25, 0, { x: 0, y: 0 });
          return {
            count: submittedInstances,
            actual: submissions.at(-1)!.instances,
            status: edgeHighlight?.status,
            selected: interaction.selection.length,
            gap: pixel(x, y)[0]!,
            wall: pixel(x, y - 15)[0]!,
          };
        }
        const full = draw();
        interaction.setFocus(ids.at(-1)!);
        const focused = draw();
        interaction.setFocus(null);
        interaction.select(ids.at(-1)!);
        const one = draw();
        interaction.clearSelection();
        const none = draw();
        for (const id of ids) {
          interaction.select(id, 'add');
        }
        const again = draw();
        return { full, focused, one, none, again };
      },
      { adaptive, graph, ids },
    );
    const { full, focused, one, none, again } = results;
    expect(full).toMatchObject({
      status: 'shown',
      selected: 16,
      count: none.count + 4,
      actual: none.count + 4,
    });
    expect(full.gap).toBeGreaterThan(none.gap + 55);
    expect(full.wall).toBeGreaterThan(full.gap + 40);
    expect(focused.count).toBe(full.count);
    expect(one).toEqual({ ...full, selected: 1 });
    expect(again).toEqual(full);
  }
  await page.evaluate(() => window.runtimeLab.engine.dispose());
});

test('admits only complete routes with their visible openings at the exact limit', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  const graph = rooms(4, 3, 0, 7);
  const probe = await page.evaluateHandle(
    ({ graph }) => {
      const { layout, mount, step, host, pixel, submissions } = window.runtimeLab;
      host.style.height = '480px';
      const fresh = () =>
        layout.packScene(
          layout.layoutGraph(graph, {
            minFreeSlots: 0,
            reserveRatio: 0,
            placementMode: () => 'docked',
          }),
        );
      const engine = mount({ scene: fresh(), routing: true, viewMode: 'plan', theme: 'dark' });
      function draw(id?: string | null) {
        if (id !== undefined) {
          engine.setEdgeHighlight(id);
        }
        const { edgeHighlight, submittedInstances, idle } = step();
        const red = (u: number, v: number) => {
          const { x, y } = engine.project(u, v, 0, { x: 0, y: 0 });
          return pixel(x, y)[0]!;
        };
        return {
          edgeHighlight,
          count: submittedInstances,
          actual: submissions.at(-1)!.instances,
          idle,
          gaps: [red(9.25, 7), red(17, 9.25)],
          walls: [red(8.5, 7), red(17, 8.5)],
        };
      }
      function install(maxInstances: number) {
        engine.setScene(fresh(), { routing: true, lod: { maxInstances } });
        engine.flyTo({ centerU: 7, centerV: 3.5, zoom: 20 }, 0);
        return draw(null);
      }
      return { draw, install };
    },
    { graph },
  );
  await startFrames(page);
  for (const limit of [73, 74, 75]) {
    const { base, active, switched, cleared } = await probe.evaluate(({ install, draw }, limit) => {
      const base = install(limit);
      const active = draw('go');
      const { engine } = window.runtimeLab;
      engine.setEdgeHighlight(null);
      engine.setEdgeHighlight('go');
      const switched = draw('back');
      const cleared = draw(null);
      return { base, active, switched, cleared };
    }, limit);
    const fits = limit >= 74;
    expect(base).toMatchObject({ count: 60, actual: 60, edgeHighlight: null });
    expect(Math.min(...base.gaps)).toBeGreaterThan(180);
    for (const result of [active, switched]) {
      expect(result).toMatchObject({
        idle: true,
        count: fits ? 74 : 60,
        actual: fits ? 74 : 60,
        edgeHighlight: { status: fits ? 'shown' : 'budget' },
      });
      expect(result.walls).toEqual(base.walls);
      if (fits) {
        expect(Math.max(...result.gaps)).toBeLessThan(160);
      } else {
        expect(result.gaps).toEqual(base.gaps);
      }
    }
    expect(switched.edgeHighlight?.edgeId).toBe('back');
    expect(cleared).toEqual(base);
  }
  const before = await probe.evaluate(async ({ draw, install }) => {
    const { engine, gl, canvas, ticks } = window.runtimeLab;
    install(74);
    const shown = draw('go');
    const { frameId } = engine.getStats();
    const ext = gl.getExtension('WEBGL_lose_context')!;
    const lost = new Promise((done) =>
      canvas.addEventListener('webglcontextlost', done, { once: true }),
    );
    ext.loseContext();
    await lost;
    await ticks(2);
    ext.restoreContext();
    return { shown, frameId };
  });
  await startFrames(page, before.frameId);
  expect(await probe.evaluate(({ draw }) => draw())).toEqual(before.shown);
  expect(await probe.evaluate(({ draw }) => draw(null))).toMatchObject({
    actual: 60,
    edgeHighlight: null,
  });
  await page.evaluate(() => window.runtimeLab.engine.dispose());
});
