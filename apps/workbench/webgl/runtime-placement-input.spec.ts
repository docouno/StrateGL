import { expect, test, type Page } from '@playwright/test';
import type { PickResult, ViewMode } from 'strategl';
import { createEdgeRouter, layoutGraph, type PlacementMode } from 'strategl/layout';
import { placementGraph } from '../src/placement-graph.js';
import { runtimePage, startFrames } from './runtime-fixture.js';

// Give the bar enough height to take the peak when the tower shrinks.
const graph = {
  ...placementGraph,
  nodes: placementGraph.nodes.map((node) =>
    node.id === 'bar' ? { ...node, heightEnvelope: 2 } : node,
  ),
};

async function openPlacement(page: Page, placement: PlacementMode, viewMode: ViewMode) {
  const reference = layoutGraph(graph, { placementMode: () => placement });
  const result = createEdgeRouter(reference).route('Cross');
  if (result.status !== 'routed') {
    throw new Error('Expected a route between the two named ports');
  }
  await runtimePage(page, { manual: true });
  const probe = await page.evaluateHandle(
    ({ graph, placement, viewMode, path, positions }) => {
      const { api, layout, mount, step, pixel, host, submissions } = window.runtimeLab;
      const accent = api.Prisms.palettes.dark.accent.slice(0, 3).map((channel) => 255 * channel);
      const scene = layout.packScene(layout.layoutGraph(graph, { placementMode: () => placement }));
      const root = scene.fragments[0]!;
      const west = scene.fragments.find((f) => f.logicalContainerId === 'west')!;
      const east = scene.fragments.find((f) => f.logicalContainerId === 'east')!;
      let hit: PickResult | null = null;
      const selections: string[] = [];
      const engine = mount({
        scene,
        routing: true,
        viewMode,
        theme: 'dark',
        interaction: {
          onHoverChange: (event) => {
            hit = event.hit;
          },
          onSelectionChange: (event) => selections.push(event.source),
        },
      });
      const { interaction } = engine;
      const surface = host.querySelector<HTMLElement>('[role="application"]')!;
      function pose(detail: boolean) {
        const zoom = (detail ? 10 : 0.125) * (viewMode === 'plan' ? 1 : 2);
        engine.flyTo({ centerU: root.spanU / 2, centerV: root.spanV / 2, zoom }, 0);
      }
      function project(u: number, v: number, z = 0) {
        return engine.project(u, v, z, { x: 0, y: 0 });
      }
      function state() {
        const active = document.getElementById(surface.getAttribute('aria-activedescendant')!);
        const { detail, edgeHighlight, dpr, submittedInstances } = engine.getStats();
        return {
          detail,
          edgeHighlight,
          dpr,
          submittedInstances,
          actual: submissions.at(-1)!.instances,
          selection: interaction.selection,
          focus: interaction.focusedId,
          hover: interaction.hoveredId,
          label: active?.getAttribute('aria-label'),
          selections: [...selections],
          hit,
        };
      }
      function trace(adaptive: boolean) {
        if (adaptive) {
          engine.setScene(scene, { routing: true, lod: { maxInstances: 512 } });
          pose(true);
          step();
        }
        engine.setEdgeHighlight('Cross');
        step();
        // Sample each leg of the headless path through the opening, including
        // chunk cuts. Leave one CSS pixel at each end for antialiased joins.
        const gaps = [];
        for (let i = 1; i < path.length; i++) {
          const a = path[i - 1]!,
            b = path[i]!;
          const start = project(a.u, a.v),
            end = project(b.u, b.v);
          const length = Math.hypot(end.x - start.x, end.y - start.y);
          for (let j = 1; j <= length - 1; j += 0.5) {
            const x = start.x + ((end.x - start.x) * j) / length;
            const y = start.y + ((end.y - start.y) * j) / length;
            const rgb = pixel(x, y);
            if (accent.some((value, k) => Math.abs(rgb[k]! - value) > 22)) {
              gaps.push({ i, x, y, rgb });
              break;
            }
          }
        }
        return { ...state(), gaps };
      }
      function peak(id: string, z: number) {
        const row = positions.find((p) => p.entityId === id)!;
        const u = row.u + (id === 'bar' ? 1.5 : 0.5),
          v = row.v + 0.5;
        return { ...project(u, v, z), u, v };
      }
      pose(true);
      return {
        state,
        pose,
        trace,
        peak,
        // The middle of the shared edge is also on the highlighted route.
        seam: () =>
          [-0.25, 0, 0.25].map((du) => project(west.u + west.spanU + du, east.v + east.spanV / 2)),
      };
    },
    {
      graph,
      placement,
      viewMode,
      path: result.route.points,
      positions: reference.scene.placements,
    },
  );
  await startFrames(page);
  return probe;
}

for (const dpr of [1, 2]) {
  test.describe('Placement input at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    for (const mode of ['plan', 'isometric'] as const) {
      for (const placement of ['separated', 'continuous', 'docked'] as const) {
        test(`tracks the ${placement} crossing and peak in ${mode}`, async ({ page }) => {
          const probe = await openPlacement(page, placement, mode);
          const shown = { edgeId: 'Cross', status: 'shown' };
          for (const adaptive of [false, true]) {
            const frame = await probe.evaluate(({ trace }, adaptive) => trace(adaptive), adaptive);
            expect(frame).toMatchObject({
              detail: 'full',
              dpr,
              edgeHighlight: shown,
              submittedInstances: frame.actual,
              gaps: [],
            });
            if (adaptive) {
              expect(frame.actual).toBeLessThanOrEqual(512);
            }
            const targets = [];
            const presentedTargets = [];
            for (const { x, y } of await probe.evaluate(({ seam }) => seam())) {
              await page.mouse.move(x, y);
              targets.push(await probe.evaluate(({ state }) => state().hover));
              presentedTargets.push(
                await page.evaluate(
                  ({ x, y }) => {
                    const engine = window.runtimeLab.engine;
                    const view = engine.getPresentedCamera();
                    const hit = view ? engine.pickPresented(view.frameId, x, y) : null;
                    return hit && 'id' in hit ? hit.id : null;
                  },
                  { x, y },
                ),
              );
            }
            const expectedSeam =
              placement === 'separated' ? ['west', 'west', 'root'] : ['west', 'wing', 'wing'];
            expect(targets).toEqual(expectedSeam);
            expect(presentedTargets).toEqual(expectedSeam);
            if (!adaptive) {
              await page.mouse.move(2, 2);
            }
          }

          await page.getByRole('application').focus();
          await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus('gate'));
          await page.keyboard.press('Enter');
          await page.mouse.down();
          const swap = await probe.evaluate(({ state, pose }) => {
            const { step } = window.runtimeLab;
            step();
            pose(false);
            const pending = state();
            step();
            const closed = state();
            pose(true);
            step();
            return { pending, closed };
          });
          const selected = { selection: ['gate'], selections: ['keyboard'] };
          const detail = {
            ...selected,
            focus: 'gate',
            label: 'Node gate, in west',
            edgeHighlight: shown,
          };
          expect(swap.pending).toMatchObject(detail);
          expect(swap.closed).toMatchObject({
            ...selected,
            focus: 'root',
            label: 'Container root, 1 item',
            detail: 'summary',
            edgeHighlight: { edgeId: 'Cross', status: 'hidden' },
          });
          // The same target returned, but it disappeared during the press.
          await page.mouse.up();
          expect(await probe.evaluate(({ state }) => state())).toMatchObject(detail);

          await probe.evaluate(({ pose }) => {
            pose(false);
            window.runtimeLab.step();
          });
          for (const [id, containerId, z] of [
            ['tower', 'inner', 4 * 0.995],
            ['bar', 'wing', 2 * 0.868],
          ] as const) {
            const point = await probe.evaluate(
              ({ peak }, { id, z }) => {
                const { engine, step } = window.runtimeLab;
                if (id === 'bar') {
                  engine.patchAttribute('tower', 'metric', 0);
                  step();
                }
                return peak(id, z);
              },
              { id, z },
            );
            await page.mouse.move(point.x, point.y);
            const frame = await probe.evaluate(({ state }) => state());
            const presentedHit = await page.evaluate(
              ({ x, y }) => {
                const engine = window.runtimeLab.engine;
                const view = engine.getPresentedCamera()!;
                return engine.pickPresented(view.frameId, x, y);
              },
              { x: point.x, y: point.y },
            );
            expect(frame).toMatchObject({
              ...selected,
              hover: id,
              hit: { kind: 'node', id, containerId, fragmentId: 'p:' + containerId },
              edgeHighlight: { edgeId: 'Cross', status: 'hidden' },
            });
            expect(presentedHit).toMatchObject({
              kind: 'node',
              id,
              containerId,
              fragmentId: 'p:' + containerId,
              address: frame.hit?.kind === 'node' ? frame.hit.address : null,
            });
            expect(presentedHit!.worldPoint.u).toBeCloseTo(point.u, 2);
            expect(presentedHit!.worldPoint.v).toBeCloseTo(point.v, 2);
            expect(presentedHit!.worldPoint.z).toBeCloseTo(mode === 'plan' ? 0 : z);
            expect(frame.hit!.worldPoint.u).toBeCloseTo(point.u, 2);
            expect(frame.hit!.worldPoint.v).toBeCloseTo(point.v, 2);
            expect(frame.hit!.worldPoint.z).toBeCloseTo(mode === 'plan' ? 0 : z);
          }
          await page.keyboard.press('End');
          expect(await probe.evaluate(({ state }) => state())).toMatchObject({
            ...selected,
            focus: 'bar',
            label: 'Node bar, in root',
          });
          const idle = await page.evaluate(() => {
            const { engine, step, trace } = window.runtimeLab;
            const { frameId } = step();
            const after = step(10_000);
            engine.dispose();
            return {
              idle: after.idle,
              extraFrames: after.frameId - frameId,
              buffers: trace.createdBuffers - trace.deletedBuffers,
            };
          });
          expect(idle).toEqual({ idle: true, extraFrames: 0, buffers: 0 });
          await probe.dispose();
        });
      }
    }
  });
}

test('restores a docked passage and the active route after context loss', async ({ page }) => {
  const probe = await openPlacement(page, 'docked', 'isometric');
  const before = await probe.evaluate(async ({ trace, state, seam }) => {
    const { engine, canvas, gl, ticks, step, area } = window.runtimeLab;
    trace(true);
    engine.interaction.select('gate');
    engine.interaction.setFocus('gate');
    const { frameId } = step();
    const { x, y } = seam()[1]!;
    const prior = { frameId, pixels: area(x - 16, y - 10, 32, 20), state: state() };
    const ext = gl.getExtension('WEBGL_lose_context')!;
    const lost = new Promise((done) =>
      canvas.addEventListener('webglcontextlost', done, { once: true }),
    );
    ext.loseContext();
    await lost;
    await ticks(2);
    ext.restoreContext();
    return prior;
  });
  await startFrames(page, before.frameId);
  const restored = await probe.evaluate(({ state, seam }) => {
    const { engine, area } = window.runtimeLab;
    const { x, y } = seam()[1]!;
    const current = { pixels: area(x - 16, y - 10, 32, 20), state: state() };
    engine.dispose();
    return current;
  });
  expect(before.state).toMatchObject({
    selection: ['gate'],
    focus: 'gate',
    edgeHighlight: { edgeId: 'Cross', status: 'shown' },
  });
  expect(restored).toEqual({ pixels: before.pixels, state: before.state });
  await probe.dispose();
});

test('keeps Cross and Inner readable as the owning branches change independently', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(
    ({ graph }) => {
      const { layout, mount } = window.runtimeLab;
      mount({
        scene: layout.packScene(layout.layoutGraph(graph)),
        routing: true,
        theme: 'dark',
        viewMode: 'plan',
      });
    },
    { graph: placementGraph },
  );
  await startFrames(page);
  const frames = await page.evaluate(
    ({ graph }) => {
      const { layout, api, engine, submissions, pixel, step } = window.runtimeLab;
      const modes = ['separated', 'continuous', 'docked'] as const;
      const frames = [];
      engine.interaction.select('west');
      for (const root of modes) {
        for (const west of modes) {
          const scene = layout.packScene(
            layout.layoutGraph(graph, { placementMode: ({ id }) => (id === 'west' ? west : root) }),
          );
          engine.setScene(scene, { routing: true, lod: { maxInstances: 512 } });
          engine.flyTo({ centerU: 10, centerV: 9, zoom: 20 }, 0);
          for (const id of ['Cross', 'Inner']) {
            engine.setEdgeHighlight(id);
            const { edgeHighlight, submittedInstances, idle } = step();
            const sample = (u: number, v: number) => {
              const { x, y } = engine.project(u, v, 0, { x: 0, y: 0 });
              return pixel(x, y)[0]!;
            };
            const gap = id === 'Cross' && root === 'docked' ? sample(11, 9.25) : null;
            const wall = gap === null ? null : sample(11, 8.75);
            const portal =
              id === 'Cross'
                ? root === 'docked'
                  ? sample(11, 9.5)
                  : null
                : west === 'docked'
                  ? sample(6.5, 11)
                  : null;
            frames.push({
              id,
              root,
              west,
              edgeHighlight,
              submittedInstances,
              actual: submissions.at(-1)!.instances,
              idle,
              gap,
              wall,
              portal,
              accent: api.Prisms.palettes.dark.accent[0] * 255,
            });
          }
        }
      }
      engine.dispose();
      return frames;
    },
    { graph: placementGraph },
  );
  expect(frames).toHaveLength(18);
  for (const frame of frames) {
    expect(frame).toMatchObject({
      idle: true,
      edgeHighlight: { edgeId: frame.id, status: 'shown' },
      submittedInstances: frame.actual,
    });
    if (frame.portal !== null) {
      expect(Math.abs(frame.portal - frame.accent)).toBeLessThan(12);
    }
    if (frame.gap !== null) {
      expect(frame.gap).toBeGreaterThan(110);
      expect(frame.wall! - frame.gap).toBeGreaterThan(36);
    }
  }
});
