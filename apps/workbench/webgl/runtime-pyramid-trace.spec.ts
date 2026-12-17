import { expect, test } from '@playwright/test';
import { createEdgeRouter, layoutGraph } from 'strategl/layout';
import { stride } from './labels-geometry.js';
import { destinationAnchors, namedMap } from './packet-names.js';
import { openTrace, traceGraph, traceRows } from './trace-fixture.js';

function referencePaths() {
  const router = createEdgeRouter(layoutGraph(traceGraph()));
  function route(id: string) {
    const result = router.route(id);
    if (result.status !== 'routed') {
      throw new Error('Unroutable reference ' + id);
    }
    return result.route.points;
  }
  const first = route('e13');
  const last = route('e14');
  const entrance = first.findIndex((p) => p.u === 2.5 && p.v === 1.5);
  expect(entrance).toBeGreaterThan(0);
  expect(first[0]).toEqual({ u: 6.5, v: 19 });
  expect(first[entrance + 1]).toEqual({ u: 2.5, v: 2.5 });
  expect(last.slice(0, entrance + 2)).toEqual(first.slice(0, entrance + 2));
  expect(first.at(-1)).toEqual({ u: 5.5, v: 3 });
  expect(last.slice(-2)).toEqual([
    { u: 8.5, v: 3 },
    { u: 8, v: 3 },
  ]);
  return { first, last, common: [...first.slice(0, entrance + 1), { u: 2.5, v: 2 }] };
}

for (const dpr of [1, 2]) {
  test.describe('trace pixels at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    for (const mode of ['plan', 'isometric'] as const) {
      test(
        'extends a single shared entrance to the chosen named port in ' + mode,
        async ({ page }) => {
          const paths = referencePaths();
          const target = await openTrace(page, { mode }, true);
          const handle = await page.evaluateHandle(traceRows);
          const result = await handle.evaluate(
            async ({ first, last, map }, { target, paths }) => {
              const { engine, step, pixel, trace, submissions } = window.runtimeLab;
              const { interaction } = engine;
              const { release, calls, edgeReads, locates } = window.pyramidLab;
              interaction.select('n1');
              interaction.setFocus('n1');
              step();
              const before = calls.length;
              function point(u: number, v: number) {
                return engine.project(u, v, 0, { x: 0, y: 0 });
              }
              function accent(u: number, v: number) {
                const { x, y } = point(u, v);
                const [r, g, b] = pixel(x, y);
                return r! > 210 && g! < 45 && b! > 210;
              }
              function gaps(path: typeof paths.first) {
                let misses = 0;
                for (let i = 1; i < path.length; i++) {
                  const a = path[i - 1]!,
                    b = path[i]!;
                  // Sample both sides of every cut and join, including the v=16 seam.
                  const n = Math.ceil(Math.hypot(a.u - b.u, a.v - b.v) * 32);
                  // Skip only the antialiased end caps, never interior corners.
                  const start = point(a.u, a.v),
                    end = point(b.u, b.v);
                  const cap = Math.ceil(n / Math.hypot(start.x - end.x, start.y - end.y));
                  for (let j = i === 1 ? cap : 0; j <= n - (i === path.length - 1 ? cap : 0); j++) {
                    if (!accent(a.u + ((b.u - a.u) * j) / n, a.v + ((b.v - a.v) * j) / n)) {
                      misses++;
                    }
                  }
                }
                return misses;
              }
              function show(edge: typeof first | null) {
                const start = trace.writes.length;
                map.setEdgeHighlight(edge);
                const id = engine.highlightedEdgeId;
                const frame = step();
                return {
                  id,
                  highlight: frame.edgeHighlight,
                  frameId: frame.frameId,
                  dpr: frame.dpr,
                  submitted: frame.submittedInstances,
                  actual: submissions.at(-1)!.instances,
                  pose: [point(0, 0), point(1, 1)],
                  selection: interaction.selection,
                  focus: interaction.focusedId,
                  visible: ['n1', 'n12', 'n13', 'n14'].map((id) => !!interaction.getTarget(id)),
                  writes: trace.writes.length - start,
                  missing: [gaps(paths.common), gaps(paths.first), gaps(paths.last)],
                  ends: [accent(5.5, 2.85), accent(8.35, 3)],
                };
              }
              const cold = [show(first), show(last), show(null), show(first), show(first)];
              release(target);
              for (let i = 0; i < 8 && !interaction.getTarget('n13'); i++) {
                await new Promise((resolve) => setTimeout(resolve, 0));
                step();
              }
              const warm = [show(first), show(last), show(null), show(first), show(first)];
              const idle = step(10_000);
              return {
                cold,
                warm,
                frameId: idle.frameId,
                idle: idle.idle,
                reads: calls.length - before,
                edges: edgeReads.length,
                locates: locates.length,
              };
            },
            { target, paths },
          );
          const { cold, warm } = result;
          expect(result).toMatchObject({
            idle: true,
            edges: 2,
            reads: 0,
            locates: 0,
            frameId: warm[4]!.frameId,
          });
          for (const list of [cold, warm]) {
            const exact = list === warm;
            for (const [i, frame] of list.entries()) {
              const id = ['e13', 'e14', null, 'e13', 'e13'][i];
              expect(frame).toMatchObject({
                id,
                dpr,
                highlight: id ? { edgeId: id, status: exact ? 'shown' : 'portal' } : null,
                selection: ['n1'],
                focus: 'n1',
                pose: cold[0]!.pose,
                visible: [true, true, exact, exact],
                submitted: frame.actual,
              });
              if (id) {
                expect(frame.missing[0]).toBe(0);
                if (exact) {
                  expect(frame.missing[id === 'e13' ? 1 : 2]).toBe(0);
                }
              } else {
                expect(frame.missing[0]).toBeGreaterThan(100);
              }
              expect(frame.ends).toEqual([exact && id === 'e13', exact && id === 'e14']);
            }
            expect(list[4]!.frameId).toBe(list[3]!.frameId);
            expect(list[4]!.writes).toBe(0);
          }
          expect(cold[0]!.writes).toBeGreaterThan(1);
          expect(cold[1]!.writes).toBe(0);
          expect(cold[0]!.submitted).toBe(cold[1]!.submitted);
          expect(warm[1]!.writes).toBeGreaterThan(0);
          await handle.dispose();
        },
      );
    }
  });
}

for (const mode of ['plan', 'isometric'] as const) {
  test(
    'prices one line against the active cut throughout a reversible blend in ' + mode,
    async ({ page }) => {
      const initial = namedMap();
      const target = await openTrace(page, { mode, initial }, true);
      // Capture the title before the packet containing the peak's name
      // arrives. Both names use five glyphs from the same MSDF atlas.
      const title = await page.evaluate((target) => {
        const { engine, trace } = window.runtimeLab;
        const rows = trace.labelDraws.at(-1)!.rows;
        engine.setLabelsVisible(false);
        window.pyramidLab.release(target);
        return rows;
      }, target);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const { step, engine } = window.runtimeLab;
            step();
            return !!engine.interaction.getTarget('n14');
          }),
        )
        .toBe(true);
      const handle = await page.evaluateHandle(traceRows);
      const reference = { mode, anchors: destinationAnchors(initial, target) };
      const { off, on, labelled } = await handle.evaluate(({ first, map }, { mode, anchors }) => {
        const { engine, step, submissions, trace } = window.runtimeLab;
        const { interaction } = engine;
        interaction.select('R');
        interaction.setFocus('R');
        function pose(pitch: number) {
          engine.flyTo(
            {
              centerU: 10,
              centerV: 14,
              zoom: mode === 'plan' ? pitch : (2 * pitch) / Math.sqrt(1.25),
            },
            0,
          );
        }
        function sample(ms = 0) {
          const start = trace.labelDraws.length;
          const {
            detail,
            detailTransition,
            edgeHighlight,
            submittedInstances,
            visibleInstances,
            idle,
          } = step(ms);
          const anchor = anchors[detail === 'summary' ? 0 : 1]!;
          return {
            detail,
            detailTransition,
            edgeHighlight,
            submittedInstances,
            visibleInstances,
            idle,
            actual: submissions.at(-1)!.instances,
            labels: trace.labelDraws.slice(start).map((b) => b.rows),
            anchor: engine.project(anchor.u, anchor.v, anchor.z, { x: 0, y: 0 }),
            selection: interaction.selection,
            focus: interaction.focusedId,
            targets: ['n1', 'n13', 'n0', 'n12', 'B', 'A1'].map((id) => !!interaction.getTarget(id)),
            pose: engine.project(0, 0, 0, { x: 0, y: 0 }),
          };
        }
        function run(active: boolean) {
          map.setEdgeHighlight(active ? first : null);
          pose(2.2);
          const frames = [sample()];
          engine.setReducedMotion(false);
          for (const ms of [45, 90, 135]) {
            pose(4);
            frames.push(sample(), sample(ms));
            pose(2.2);
            frames.push(sample(250));
            for (let t = ms; t > 0; t -= 45) {
              frames.push(sample(45));
            }
          }
          for (const pitch of [4, 2.2]) {
            pose(pitch);
            frames.push(sample(), sample(90), sample(45), sample(45));
          }
          engine.setReducedMotion(true);
          pose(4);
          frames.push(sample());
          pose(2.2);
          frames.push(sample());
          return frames;
        }
        const off = run(false);
        const on = run(true);
        engine.setLabelsVisible(true);
        return { off, on, labelled: run(true) };
      }, reference);
      const pairs = on.flatMap((f) =>
        f.detailTransition ? [[f.detailTransition.weightB, f.detailTransition.active]] : [],
      );
      expect(pairs).toEqual(
        expect.arrayContaining([
          [0.25, 'a'],
          [0.5, 'a'],
          [0.5, 'b'],
          [0.75, 'b'],
        ]),
      );
      const portalCost = on[0]!.actual - off[0]!.actual;
      const fullCost = on.at(-2)!.actual - off.at(-2)!.actual;
      expect(portalCost).toBeGreaterThan(0);
      expect(fullCost).toBeGreaterThan(portalCost);
      const glyphUVs = (rows: number[]) =>
        rows.filter((_, i) => i >= 2 * stride && i % stride >= 6 && i % stride < 10);
      for (const [i, sample] of on.entries()) {
        const control = off[i]!;
        const { detailTransition: pair, actual } = control;
        const exact = control.detail !== 'summary';
        const cost = exact ? fullCost : portalCost;
        const ink = exact ? [2, 1, 4] : [2, 1, 0, 0, 0, 0, 0];
        const shown = sample.detailTransition;
        const rows = labelled[i]!.labels[0]!;
        expect(rows.filter((_, k) => k % stride === 10)).toEqual(ink);
        expect(rows[0]! + 4).toBeCloseTo(sample.anchor.x, 3);
        expect(rows[1]! + Math.sign(rows[5]!) * 9).toBeCloseTo(sample.anchor.y, 3);
        if (!exact) {
          expect(glyphUVs(rows)).toEqual(glyphUVs(title));
        }
        expect(labelled[i]).toEqual({
          ...sample,
          labels: [rows],
          submittedInstances: sample.submittedInstances + ink.length,
          actual: sample.actual + ink.length,
          detailTransition: shown && {
            ...shown,
            submittedA: shown.submittedA + (shown.active === 'a' ? ink.length : 0),
            submittedB: shown.submittedB + (shown.active === 'b' ? ink.length : 0),
          },
        });
        expect(sample).toEqual({
          ...control,
          edgeHighlight: { status: exact ? 'shown' : 'portal', edgeId: 'e13' },
          submittedInstances: actual + cost,
          actual: actual + cost,
          detailTransition: pair && {
            ...pair,
            submittedA: pair.submittedA + (pair.active === 'a' ? cost : 0),
            submittedB: pair.submittedB + (pair.active === 'b' ? cost : 0),
          },
        });
      }
      expect(on.at(-1)).toMatchObject({ idle: true, detailTransition: null });
      await handle.dispose();
    },
  );

  for (const exact of [true, false]) {
    test(
      'uploads no partial line below the ' + (exact ? 'full' : 'portal') + ' price in ' + mode,
      async ({ page }) => {
        await openTrace(page, { mode });
        const result = await page.evaluate(
          async ({ mode, exact }) => {
            const { engine, step, trace, submissions } = window.runtimeLab;
            const { scene } = window.pyramidLab;
            async function run(cap?: number) {
              if (cap !== undefined) {
                engine.setScene(scene, { lod: { maxInstances: cap } });
                for (let i = 0; i < 16 && !engine.pyramid; i++) {
                  await new Promise((resolve) => setTimeout(resolve, 0));
                  step();
                }
              }
              const pitch = exact ? 4 : 2.2;
              engine.flyTo(
                {
                  centerU: 10,
                  centerV: 14,
                  zoom: mode === 'plan' ? pitch : (2 * pitch) / Math.sqrt(1.25),
                },
                0,
              );
              for (let i = 0; i < 16; i++) {
                const stats = step();
                if (
                  stats.pyramid?.state === 'ready' &&
                  !stats.pyramid.detail.pending &&
                  stats.idle
                ) {
                  break;
                }
                await new Promise((resolve) => setTimeout(resolve, 0));
              }
              const map = engine.pyramid!;
              const result = await map.loadEntityEdges({ kind: 'edge', edgeId: 'e13' });
              if (result.status !== 'found') {
                throw Error('Missing edge');
              }
              engine.interaction.select('R');
              const mandatory = step().submittedInstances;
              const start = trace.writes.length;
              map.setEdgeHighlight(result.edge);
              const frame = step();
              const writes = trace.writes.length - start;
              const actual = submissions.at(-1)!.instances;
              engine.interaction.clearSelection();
              const recovered = step();
              return {
                mandatory,
                actual,
                writes,
                stats: frame.submittedInstances,
                status: frame.edgeHighlight?.status,
                retry: recovered.edgeHighlight?.status,
                extra: trace.writes.length - start - writes,
              };
            }
            const baseline = await run();
            return {
              baseline,
              short: await run(baseline.actual - 1),
              fits: await run(baseline.actual),
            };
          },
          { mode, exact },
        );
        const { baseline, short, fits } = result;
        const status = exact ? 'shown' : 'portal';
        expect(baseline.status).toBe(status);
        expect(baseline.writes).toBeGreaterThan(0);
        expect(short).toMatchObject({
          status: 'budget',
          actual: baseline.mandatory,
          stats: baseline.mandatory,
          writes: 0,
          retry: status,
        });
        expect(short.extra).toBeGreaterThanOrEqual(baseline.writes);
        expect(fits).toMatchObject({
          status,
          actual: baseline.actual,
          stats: baseline.actual,
          writes: baseline.writes,
        });
      },
    );
  }
}
