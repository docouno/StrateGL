import { expect, test } from '@playwright/test';
import { layoutGraph } from 'strategl/layout';
import {
  cleared,
  delivery,
  descriptor,
  limits,
  pyramidPage,
  readState,
  ready,
  version,
} from './pyramid-fixture.js';
import { summaryGraph } from './summary-graph.js';
import { rendered, runtimePage } from './runtime-fixture.js';

for (const mode of ['plan', 'isometric'] as const) {
  test(
    'matches the same local cut and replaces the promoted object in ' + mode,
    async ({ page }) => {
      await pyramidPage(page, { mode });
      await ready(page);
      const before = await page.evaluate(
        ({ mode, graph }) => {
          const { engine, step, layout, area, trace } = window.runtimeLab;
          const { scene, states } = window.pyramidLab;
          const { interaction } = engine;
          const target = interaction.getTarget('n0');
          const hidden = ['A1', 'A2', 'n1', 'n9'];
          const misses = hidden.map((id) => {
            let rejected = false;
            try {
              interaction.select(id);
            } catch {
              rejected = true;
            }
            return [interaction.getTarget(id), rejected, engine.flyToEntity(id)];
          });
          const pose = {
            centerU: 11,
            centerV: 14,
            zoom: mode === 'plan' ? 0.5 : 1 / Math.sqrt(1.25),
          };
          engine.flyTo(pose, 0);
          const overview = step();
          const sample = area(295, 185, 50, 50);
          engine.setScene(layout.packScene(layout.layoutGraph(graph).scene), {
            lod: { maxInstances: 32_000 },
          });
          engine.flyTo(pose, 0);
          const local = step();
          const reference = area(295, 185, 50, 50);
          engine.setScene(scene, { lod: { maxInstances: 32_000 } });
          return {
            target,
            misses,
            overview,
            local,
            states: states.slice(0, 2),
            // Both views have the same silhouette and coverage. Chunked and continuous
            // perimeters can round differently at a seam, but an empty map cannot pass.
            difference: sample.filter((x, i) => x !== reference[i]).length,
            colors: new Set(new Uint32Array(Uint8Array.from(reference).buffer)).size,
            gpuReads: trace.reads,
            frames: window.runtimeLab.frames.length,
          };
        },
        { mode, graph: summaryGraph() },
      );
      expect(before.states).toEqual(['loading', 'ready']);
      expect(before.target).toMatchObject({
        storage: 'pyramid',
        kind: 'node',
        fragmentId: 'p:A1',
        containerId: 'A1',
        version,
        address: { version, source: 'peak' },
      });
      expect(before.target).not.toHaveProperty('fragmentIndex');
      expect(before.misses).toEqual(Array(4).fill([null, true, false]));
      for (const frame of [before.overview, before.local]) {
        expect(frame).toMatchObject({ visibleInstances: 2, detail: 'summary' });
      }
      expect(before.colors).toBeGreaterThan(5);
      expect(before.difference).toBeLessThan(12);
      expect(before.gpuReads).toBe(before.frames);

      await ready(page);
      const surface = page.getByRole('application');
      await surface.press('End');
      await surface.press('Enter');
      expect(await page.evaluate(readState)).toMatchObject({
        focusedId: 'n0',
        active: 'n0 in A',
        selection: ['n0'],
      });
      const graph = summaryGraph();
      const changed = {
        ...graph,
        nodes: graph.nodes.map((item) =>
          item.id === 'n0' ? { ...item, attributes: { metric: 0 } } : item,
        ),
      };
      const placement = layoutGraph(changed).scene.placements.find(
        ({ entityId }) => entityId === 'n9',
      )!;
      const changedVersion = { ...version, data: '2' };
      const previous = await page.evaluate(
        (replacement) => {
          const { engine, step } = window.runtimeLab;
          engine.panBy(4, 5);
          step();
          const point = engine.project(0, 0, 0, { x: 0, y: 0 });
          engine.setScene(window.pyramidLab.prepare(replacement), {
            lod: { maxInstances: 32_000 },
          });
          return point;
        },
        delivery(changed, changedVersion),
      );
      expect(await page.evaluate(readState)).toEqual({ ...cleared, status: 'loading' });
      await ready(page);
      const after = await page.evaluate(({ u, v }) => {
        const { engine } = window.runtimeLab;
        return {
          previous: engine.interaction.getTarget('n0'),
          target: engine.interaction.getTarget('n9'),
          origin: engine.project(0, 0, 0, { x: 0, y: 0 }),
          top: engine.project(u + 0.5, v + 0.5, 2.985, { x: 0, y: 0 }),
        };
      }, placement);
      expect(after.origin).toEqual(previous);
      expect(after.previous).toBeNull();
      expect(after.target).toMatchObject({ version: changedVersion, id: 'n9', containerId: 'A2' });
      await page.mouse.click(after.top.x, after.top.y);
      expect(await page.evaluate(() => window.pyramidLab.selections.at(-1))).toMatchObject({
        previous: [],
        next: ['n9'],
        hit: {
          storage: 'pyramid',
          id: 'n9',
          version: changedVersion,
          address: { version: changedVersion },
        },
      });
      await surface.press('End');
      expect(await page.evaluate(readState)).toMatchObject({ active: 'n9 in A' });

      const reduced = { ...changed, nodes: changed.nodes.filter((item) => item.id !== 'n9') };
      await page.evaluate(
        (replacement) => {
          const { engine, step } = window.runtimeLab;
          engine.flyTo({ centerU: -1_000_000, centerV: 0, zoom: 30 }, 0);
          step();
          engine.setScene(window.pyramidLab.prepare(replacement), {
            lod: { maxInstances: 32_000 },
          });
        },
        delivery(reduced, { ...changedVersion, access: 'b' }),
      );
      await ready(page);
      expect(await page.evaluate(readState)).toMatchObject({
        active: null,
        selection: [],
        focusedId: null,
        root: 'R',
        visible: true,
      });
      expect(
        await page.evaluate(() => window.runtimeLab.engine.interaction.getTarget('n9')),
      ).toBeNull();

      await page.evaluate(
        (replacement) => {
          window.runtimeLab.engine.setScene(window.pyramidLab.prepare(replacement), {
            lod: { maxInstances: 32_000 },
          });
        },
        delivery(
          reduced,
          { ...changedVersion, access: 'b', layout: '2' },
          { origin: { u: 1_000_000, v: 1_000_000 } },
        ),
      );
      await ready(page);
      const displaced = await page.evaluate(() => {
        const { engine, step } = window.runtimeLab;
        const point = engine.project(1_000_011, 1_000_014, 0, { x: 0, y: 0 });
        const stats = step();
        return { point, idle: stats.idle, calls: window.pyramidLab.calls.length };
      });
      expect(displaced.calls).toBe(5);
      expect(displaced.idle).toBe(true);
      expect(displaced.point.x).toBeCloseTo(320);
      expect(displaced.point.y).toBeGreaterThan(100);
      expect(displaced.point.y).toBeLessThan(320);
    },
  );

  test(
    'publishes the dominant cut and revokes both transition sides in ' + mode,
    async ({ page }) => {
      await pyramidPage(page, { mode, motion: true });
      await ready(page);
      const surface = page.getByRole('application');
      await surface.press('End');
      const transition = await page.evaluate((mode) => {
        const { step, engine, submissions } = window.runtimeLab;
        const stats = engine.getStats();
        const zoom = mode === 'plan' ? 0.2 : 0.4 / Math.sqrt(1.25);
        engine.flyTo({ centerU: 11, centerV: 14, zoom }, 0);
        step();
        function read(ms: number) {
          const { detailTransition, visibleInstances, submittedInstances } = step(ms);
          return {
            detailTransition,
            visibleInstances,
            submittedInstances,
            instances: submissions.at(-1)!.instances,
            active: document
              .querySelector('[role="treeitem"][aria-label]')
              ?.getAttribute('aria-label'),
          };
        }
        return { stats, tie: read(90), changed: read(45) };
      }, mode);
      expect(transition.stats).toMatchObject({ visibleInstances: 2, detailTransition: null });
      expect(transition.tie).toMatchObject({
        detailTransition: { weightB: 0.5, active: 'a' },
        visibleInstances: 2,
        active: 'n0 in A',
      });
      expect(transition.changed).toMatchObject({
        detailTransition: { weightB: 0.75, active: 'b' },
        visibleInstances: 1,
        active: 'n0 in R',
      });
      expect(transition.changed.submittedInstances).toBe(transition.changed.instances);
      await page.evaluate(() => window.runtimeLab.engine.setScene(null));
      expect(await page.evaluate(readState)).toEqual({ ...cleared, status: null });
      await page.evaluate(() => window.runtimeLab.step(180));
      expect(await page.evaluate(readState)).toEqual({ ...cleared, status: null });
      expect(await page.evaluate(() => window.pyramidLab.calls.length)).toBe(1);
    },
  );
}

test('repaints a color-only data change with the same geometry and hit', async ({ page }) => {
  await runtimePage(page);
  const probe = await page.evaluateHandle(
    ({ graph, limits, version, overhead }) => {
      const { pack, layout, mount } = window.runtimeLab;
      const worldPack = pack();
      function prepare(color: string, data: string) {
        let bytes!: ArrayBuffer;
        const nodes = graph.nodes.map((node) => ({
          ...node,
          attributes: { ...node.attributes, color, height: 1 },
        }));
        const root = layout.buildLayoutPyramid(
          { ...graph, nodes },
          { limits, version: { ...version, data }, worldPack },
          (_, buffer) => {
            bytes = buffer;
          },
        );
        return {
          source: {
            root,
            loadEntityEdges: () => Promise.reject(new Error('Unexpected edge request')),
            locate: () => Promise.resolve(null),
            loadPart: () => Promise.resolve(bytes),
          },
          limits,
          cache: {
            maxBytes: root.byteLength + overhead.maxBytes,
            maxRecords: root.recordCount + overhead.maxRecords,
          },
        };
      }
      const lod = { maxInstances: 32_000 };
      const engine = mount({ scene: prepare('#b02020', '1'), worldPack, lod, viewMode: 'plan' });
      function sample() {
        const { x, y } = engine.project(4.5, 19.5, 0, { x: 0, y: 0 });
        return { pixel: window.runtimeLab.pixel(x, y), target: engine.interaction.getTarget('n0') };
      }
      return () => {
        const value = sample();
        if (
          engine.getStats().pyramid?.state === 'ready' &&
          value.target?.storage === 'pyramid' &&
          value.target.version.data === '1'
        ) {
          engine.setScene(prepare('#2020b0', '2'), { lod });
        }
        return value;
      };
    },
    { graph: summaryGraph(), limits, version, overhead: descriptor(version) },
  );
  await rendered(page);
  const a = await probe.evaluate((sample) => sample());
  await expect
    .poll(() => page.evaluate(() => window.runtimeLab.engine.getStats().pyramid?.state))
    .toBe('ready');
  const b = await probe.evaluate((sample) => sample());
  expect(a.target).toMatchObject({ id: 'n0', version: { data: '1' } });
  expect(b.target).toMatchObject({ id: 'n0', version: { data: '2' } });
  expect(a.target!.bounds).toEqual(b.target!.bounds);
  expect(a.pixel[0]).toBeGreaterThan(a.pixel[2]!);
  expect(b.pixel[2]).toBeGreaterThan(b.pixel[0]!);
});
