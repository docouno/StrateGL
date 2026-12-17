import { expect, test, type Page } from '@playwright/test';
import type { ViewMode } from 'strategl';
import { openPyramidPart } from 'strategl/layout';
import { expectSeparated, stride } from './labels-geometry.js';
import { destination, destinationAnchors, namedMap } from './packet-names.js';
import { limits, pyramidPage, ready } from './pyramid-fixture.js';
import { openTrace, traceRows } from './trace-fixture.js';

async function observe(page: Page, mode: ViewMode, only?: keyof typeof destination) {
  const initial = namedMap(only ? { [only]: destination[only] } : destination, only);
  const target = await openTrace(page, { mode, initial }, true);
  const anchors = destinationAnchors(initial, target);
  const edges = await page.evaluateHandle(traceRows);
  const result = await edges.evaluate(
    async ({ map, first, last }, { target, anchors, mode }) => {
      const { engine, step, area, pixel, trace, submissions, resetTrace, ticks } =
        window.runtimeLab;
      const { release, calls, edgeReads, locates } = window.pyramidLab;
      const { interaction } = engine;
      map.setEdgeHighlight(last);
      interaction.select('n1');
      interaction.setFocus('n1');
      const project = (u: number, v: number, z = 0) => engine.project(u, v, z, { x: 0, y: 0 });
      function line(u: number, v: number) {
        const p = project(u, v);
        const [r, g, b] = pixel(p.x, p.y);
        return r! > 210 && g! < 45 && b! > 210;
      }
      function sample(index: number) {
        const { u, v, z } = anchors[index]!;
        const { x, y } = project(u, v, z);
        const hash = area(Math.round(x) - 35, Math.round(y) - 34, 70, 42).reduce(
          (h, c) => Math.imul(h ^ c, 16777619),
          2166136261,
        );
        return { x, y, hash };
      }
      function draw() {
        const start = trace.labelDraws.length;
        const stats = step();
        const labels = trace.labelDraws.slice(start);
        const rows = labels.flatMap((d) => d.rows);
        return {
          rows,
          passes: labels.length,
          actual: submissions.at(-1)!.instances,
          submitted: stats.submittedInstances,
          geometry: {
            pose: [project(0, 0), project(1, 1)],
            visible: stats.visibleInstances,
            target: ['n12', 'n13', 'n14'].map((id) => interaction.getTarget(id)?.id),
            cost: stats.submittedInstances - rows.length / 11,
            edge: stats.edgeHighlight,
            detail: stats.detail,
            selection: interaction.selection,
            focus: interaction.focusedId,
          },
        };
      }
      const held = draw();
      const cold = {
        ...held,
        title: sample(0),
        entrance: line(2.5, 1.8),
        writes: trace.labelWrites.map((t) => t.atlas),
      };
      const requests = calls.length;
      release(target);
      for (let i = 0; i < 10 && !interaction.getTarget('n14'); i++) {
        await ticks(1);
        step();
      }
      if (!interaction.getTarget('n14')) {
        throw new Error('Destination did not open');
      }
      interaction.setFocus('n14');
      engine.flyTo({ centerU: 6.5, centerV: 3.5, zoom: mode === 'plan' ? 80 : 160 }, 0);
      const near = draw();
      const close = {
        ...near,
        port: line(8.2, 3),
        names: [sample(1), sample(2)],
        writes: trace.labelWrites.map((t) => [t.atlas, t.hash]),
      };
      resetTrace();
      engine.setLabelsVisible(false);
      const off = draw();
      const empty = [sample(1), sample(2)];
      const exact = line(8.2, 3);
      engine.setLabelsVisible(true);
      const again = draw();
      const repeated = { uploads: trace.labelUploads, writes: trace.writes.length };
      map.setEdgeHighlight(first);
      step();
      const other = [line(5.5, 2.85), line(8.2, 3)];
      const prior = engine.getStats().frameId;
      resetTrace();
      const idle = step(10_000);
      return {
        cold,
        close,
        off,
        empty,
        exact,
        again,
        repeated,
        other,
        reads: calls.map(({ ref }) => ref.partId),
        extra: calls.length - requests,
        edges: edgeReads.length,
        locates: locates.length,
        stable: idle.idle && idle.frameId === prior && !trace.requests,
      };
    },
    { target, anchors, mode },
  );
  await edges.dispose();
  return result;
}

for (const dpr of [1, 2]) {
  test.describe('packet owners at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    for (const mode of ['plan', 'isometric'] as const) {
      test('matches single-owner glyphs, pixels and pointers in ' + mode, async ({ page }) => {
        const all = await observe(page, mode);
        const title = await observe(page, mode, 'B');
        expect(all.cold).toEqual(title.cold);
        expect(all.cold).toMatchObject({
          passes: 1,
          entrance: true,
          geometry: {
            target: ['n12', undefined, undefined],
            edge: { edgeId: 'e14', status: 'portal' },
          },
        });
        expect(all.cold.rows).toHaveLength(7 * stride);
        expect(all.cold.writes).not.toContain('runs');
        expect(all.cold.rows[0]! + 4).toBeCloseTo(all.cold.title.x, 3);
        expect(all.cold.rows[1]! + 9).toBeCloseTo(all.cold.title.y, 3);
        expect(all.close).toMatchObject({
          passes: 1,
          port: true,
          geometry: { target: ['n12', 'n13', 'n14'], selection: ['n1'], focus: 'n14' },
        });
        expect(all).toMatchObject({
          stable: true,
          extra: 0,
          edges: 2,
          locates: 0,
          exact: true,
          other: [true, false],
          repeated: { writes: 0, uploads: 0 },
        });
        expect(all.close.actual).toBe(all.close.submitted);
        expect(all.off.geometry).toEqual(all.close.geometry);
        expect(all.off.rows).toEqual([]);
        expect(all.again.rows).toEqual(all.close.rows);
        const groups = [];
        for (const [i, id] of (['n14', 'n13', 'n12'] as const).entries()) {
          const control = await observe(page, mode, id);
          expect(control.cold.rows).toHaveLength(0);
          expect(control.reads).toEqual(all.reads);
          const { rows, names, writes } = control.close;
          if (id === 'n12' && mode === 'isometric') {
            expect(rows).toEqual([]);
            continue;
          }
          groups.push(rows);
          if (id !== 'n12') {
            const point = names[i]!;
            expect(point).toEqual(all.close.names[i]);
            expect(point.hash).not.toBe(all.empty[i]!.hash);
            expect(rows[0]! + 4).toBeCloseTo(point.x, 3);
            expect(rows[1]! + 9).toBeCloseTo(point.y, 3);
          }
          if (id === 'n14') {
            expect(rows).toHaveLength(3 * stride);
            expect(writes).toHaveLength(1);
            expect(writes[0]![0]).toBe('runs');
            expect(all.close.writes).toContainEqual(writes[0]);
          }
        }
        expectSeparated(groups);
        expect(all.close.rows).toEqual(groups.flat());
      });
    }
  });
}

for (const mode of ['plan', 'isometric'] as const) {
  test(
    'keeps the promoted peak nameless until a single part opens in ' + mode,
    async ({ page }) => {
      const initial = namedMap({ R: 'Root', n: 'Peak', m: 'Landmark' }, 'flat', {
        containers: [{ id: 'R', parentId: null }],
        nodes: [{ id: 'n', containerId: 'R', heightEnvelope: 4, attributes: { metric: 1 } }],
        landmarks: [{ id: 'm', containerId: 'R', kind: 'marker', heightEnvelope: 1 }],
        edges: [],
      });
      const part = openPyramidPart(
        Uint8Array.from(initial.bytes).buffer,
        { kind: 'root', ref: initial.root },
        limits,
      );
      expect(part.children).toEqual([]);
      const marker = part.objects.find((o) => o.id === 'm')!;
      const far = part.summary.fragment;
      await pyramidPage(page, { initial, mode });
      await ready(page);
      const result = await page.evaluate(
        ({ marker, far, mode }) => {
          const { engine, step, trace, resetTrace } = window.runtimeLab;
          const scale = mode === 'plan' ? 1 : 2;
          function pose(p: number) {
            resetTrace();
            engine.flyTo(
              { centerU: far.u + far.spanU / 2, centerV: far.v + far.spanV / 2, zoom: p * scale },
              0,
            );
            const stats = step();
            return {
              detail: stats.detail,
              rows: trace.labelDraws.flatMap((b) => b.rows),
              target: engine.interaction.getTarget('n'),
            };
          }
          const summary = pose(1);
          const full = pose(mode === 'plan' ? 50 : 28);
          const expected = engine.project(
            marker.u + marker.spanU / 2,
            marker.v + marker.spanV / 2,
            marker.height,
            { x: 0, y: 0 },
          );
          return {
            summary,
            full,
            expected,
            restored: pose(1),
            reads: window.pyramidLab.calls.length,
          };
        },
        { marker, far, mode },
      );
      expect(result.summary).toMatchObject({ detail: 'summary', target: { id: 'n' } });
      expect(result.summary.rows).toHaveLength(6 * stride);
      expect(result.summary.rows[0]! + 4).toBeCloseTo(320);
      expect(result.summary.rows[1]! + 9).toBeCloseTo(210);
      expect(result.restored).toEqual(result.summary);
      expect(result.full.rows).toHaveLength((10 + 6) * stride);
      expect(result.full.rows[0]! + 4).toBeCloseTo(result.expected.x, 3);
      expect(result.full.rows[1]! + 9).toBeCloseTo(result.expected.y, 3);
      expect(result.reads).toBe(1);
    },
  );
}

test('keeps uploaded route pages when a visibility change cancels the frame', async ({ page }) => {
  await openTrace(page, { initial: namedMap(), labelsVisible: false });
  const rows = await page.evaluateHandle(traceRows);
  const result = await rows.evaluate(({ last, map }) => {
    const lab = window.runtimeLab;
    const { engine, step, trace, resetTrace } = lab;
    const sizes = () => trace.writes.filter((w) => w.method === 'bufferData').map((w) => w.bytes);
    const before = step().frameId;
    resetTrace();
    let seen = 0;
    lab.afterUpload = ({ method }) => {
      if (method === 'bufferData' && ++seen === 2) {
        delete lab.afterUpload;
        engine.setLabelsVisible(true);
        engine.setLabelsVisible(false);
      }
    };
    map.setEdgeHighlight(last);
    const during = step().frameId;
    const writes = sizes();
    resetTrace();
    const next = step();
    return {
      before,
      during,
      writes,
      retry: sizes(),
      status: next.edgeHighlight,
      after: next.frameId,
    };
  });
  await rows.dispose();
  expect(result.writes).toHaveLength(2);
  expect(result.during).toBe(result.before);
  expect(result.after).toBe(result.before + 1);
  expect(result.status).toEqual({ edgeId: 'e14', status: 'shown' });
  expect(result.retry).toEqual([]);
});

test('spends only the space remaining after the route, hover and debug rows', async ({ page }) => {
  const initial = namedMap({ n14: destination.n14 });
  await openTrace(page, { initial, mode: 'isometric', accent: false, labelsVisible: false });
  const result = await page.evaluate(async () => {
    const { engine, step, submissions, trace, ticks } = window.runtimeLab;
    const { scene } = window.pyramidLab;
    async function run(cap?: number) {
      engine.setLabelsVisible(false);
      if (cap !== undefined) {
        engine.setScene(scene, { lod: { maxInstances: cap } });
        for (let i = 0; i < 20 && !engine.pyramid; i++) {
          await ticks(1);
          step();
        }
      }
      engine.flyTo({ centerU: 10, centerV: 14, zoom: 28 }, 0);
      for (let i = 0; i < 16; i++) {
        const s = step();
        if (s.pyramid?.state === 'ready' && !s.pyramid.detail.pending && s.idle) {
          break;
        }
        await ticks(1);
      }
      const map = engine.pyramid!;
      const edge = await map.loadEntityEdges({ kind: 'edge', edgeId: 'e14' });
      if (edge.status !== 'found') {
        throw new Error('Missing edge');
      }
      const { interaction } = engine;
      engine.setDebug({});
      interaction.select('n14');
      interaction.setFocus('n14');
      const base = step().submittedInstances;
      map.setEdgeHighlight(edge.edge);
      const route = step().submittedInstances;
      interaction.setHover('n13');
      const hover = step().submittedInstances;
      engine.setDebug({ ports: true, origin: true, footprint: true });
      const mandatory = step();
      const start = trace.labelDraws.length;
      engine.setLabelsVisible(true);
      const shown = step();
      return {
        base,
        route,
        hover,
        before: mandatory.submittedInstances,
        after: shown.submittedInstances,
        detail: shown.detail,
        status: shown.edgeHighlight?.status,
        labels: trace.labelDraws.slice(start).map((b) => b.instances),
        actual: submissions.at(-1)!.instances,
      };
    }
    const control = await run();
    return { control, tight: await run(control.before + 2), fits: await run(control.before + 3) };
  });
  const { control, tight, fits } = result;
  expect(control.status).toBe('shown');
  expect(control.route).toBeGreaterThan(control.base);
  expect(control.hover).toBeGreaterThan(control.route);
  expect(control.before).toBeGreaterThan(control.hover);
  expect(control.labels).toEqual([3]);
  expect(control.actual).toBe(control.before + 3);
  expect(fits).toEqual(control);
  expect(tight).toEqual({ ...control, labels: [], after: control.before, actual: control.before });
});

test('preserves picking through a plaque, selection, focus and accessible names', async ({
  page,
}) => {
  await openTrace(page, { initial: namedMap() });
  await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    engine.flyTo({ centerU: 6.5, centerV: 3.5, zoom: 80 }, 0);
    step();
    engine.interaction.setFocus('n14');
    step();
  });
  const surface = page.getByRole('application');
  await surface.focus();
  const item = page.getByRole('treeitem');
  const results = [];
  for (const visible of [true, false]) {
    await page.evaluate((visible) => {
      const { engine, step } = window.runtimeLab;
      engine.setLabelsVisible(visible);
      engine.interaction.clearSelection();
      engine.interaction.setFocus('n14');
      step();
    }, visible);
    // The projected center is (400,210), inside the body beneath the plaque.
    await page.mouse.click(400, 190);
    await page.evaluate(() => window.runtimeLab.step());
    await expect(item).toHaveAttribute('aria-label', 'n14 in B');
    const order = [];
    for (const key of [']', ']', '[', '[']) {
      await surface.press(key);
      await page.evaluate(() => window.runtimeLab.step());
      order.push(await item.getAttribute('aria-label'));
    }
    const current = await page.evaluate(() => {
      const { engine, step, area } = window.runtimeLab;
      const stats = step();
      const { interaction: i } = engine;
      return {
        pose: engine.project(7.5, 3.5, 0, { x: 0, y: 0 }),
        focus: i.focusedId,
        selection: i.selection,
        hover: i.hoveredId,
        detail: stats.detail,
        outline: area(365, 247, 70, 4),
      };
    });
    expect(current).toMatchObject({
      pose: { x: 400, y: 210 },
      focus: 'n14',
      selection: ['n14'],
      hover: 'n14',
    });
    expect(new Set(order).size).toBeGreaterThan(1);
    results.push({ current, order });
  }
  expect(results[0]).toEqual(results[1]);
});
