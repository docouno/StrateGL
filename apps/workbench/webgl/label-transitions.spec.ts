import { writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type { MapLabel } from 'strategl';
import { summaryPage } from './runtime-summaries-fixture.js';
import { neighbors } from './summary-graph.js';

// Ground plus one open region and its closed neighbor cost 128/130 rows.
// Two open regions cost 168. Leave space for both names in either projection.
const regions = {
  manual: true,
  graph: neighbors(['L', 'R']),
  center: 'P',
  maxInstances: 148,
  pitch: 2.5,
};
const labels: MapLabel[] = [
  { kind: 'container', id: 'L', text: 'Bay', priority: 2 },
  { kind: 'node', id: 'l1', text: 'Jetty', priority: 3 },
  { kind: 'container', id: 'R', text: 'Elm', priority: 1 },
  // These two targets remain addressable even when neither may have a label.
  { kind: 'container', id: 'P', text: 'Parent', priority: 9 },
  { kind: 'node', id: 'r0', text: 'Peak', priority: 8 },
];

for (const mode of ['plan', 'isometric'] as const) {
  test('draws only the active names through all three reversals in ' + mode, async ({ page }) => {
    await summaryPage(page, { ...regions, mode });
    const { off, all, owners } = await page.evaluate((labels) => {
      const { engine, canvas, step, submissions, area, resetTrace, trace } = window.runtimeLab;
      const { pose, point } = window.summaryLab;
      function run(input: 'off' | 'all' | 'owners') {
        engine.setLabels(input === 'all' ? labels : []);
        function frame(ms: number, weight: number, side: 'a' | 'b', pitch: number) {
          const left = side === 'a' ? 'L' : 'l1';
          if (input === 'owners') {
            engine.setLabels(labels.filter(({ id }) => id === left || id === 'R'));
          }
          resetTrace();
          const { detailTransition, submittedInstances, visibleInstances, detail } = step(ms);
          const right = point('R');
          const anchor = point(left, side === 'b' ? 1 : 0);
          return {
            weight,
            side,
            pitch,
            detailTransition,
            submittedInstances,
            visibleInstances,
            detail,
            actual: submissions.at(-1)!.instances,
            draws: trace.draws,
            labels: trace.labelDraws.map(({ order, instances }) => ({ order, instances })),
            // Only the right half has unchanged geometry behind it in dimetry.
            neighbor: area(Math.round(right.x), Math.round(right.y) - 33, 16, 22),
            changing: area(Math.round(anchor.x) - 20, Math.round(anchor.y) - 36, 40, 26),
            png: input === 'off' ? '' : canvas.toDataURL().split(',')[1]!,
          };
        }
        const frames = [];
        for (const ms of [45, 90, 135]) {
          const side = ms > 90 ? 'b' : 'a';
          pose(6, 'P');
          frames.push(frame(0, 0, 'a', 6));
          for (let t = 45; t <= ms; t += 45) {
            frames.push(frame(45, t / 180, t > 90 ? 'b' : 'a', 6));
          }
          // The reversal freezes the published weight. On the way down
          // from 3/4 the child still owns the tie, unlike on the way up.
          pose(2.5, 'P');
          frames.push(frame(250, ms / 180, side, 2.5));
          for (let t = ms - 45; t >= 0; t -= 45) {
            frames.push(frame(45, t / 180, t === 90 ? 'b' : 'a', 2.5));
          }
        }
        return frames;
      }
      return { off: run('off'), all: run('all'), owners: run('owners') };
    }, labels);
    for (const [i, frame] of all.entries()) {
      const { weight, side, detailTransition, actual, pitch } = frame;
      const base = off[i]!;
      const a = side === 'a';
      // Two plates, two pointers, Elm and either Bay or Jetty.
      const cost = a ? 10 : 12;
      expect(frame.detail).toBe(a ? 'summary' : 'mixed');
      expect(frame.visibleInstances).toBe(a ? 2 : 65);
      expect(frame.labels).toEqual([{ order: frame.draws - 2, instances: cost }]);
      expect(actual).toBe(frame.submittedInstances);
      expect(actual).toBe(base.actual + cost);
      if (weight) {
        const { submittedA, submittedB } = base.detailTransition!;
        expect(detailTransition).toEqual({
          active: side,
          weightB: weight,
          submittedA: submittedA + (a ? cost : 0),
          submittedB: submittedB + (a ? 0 : cost),
        });
        expect(actual).toBe(submittedA + submittedB + cost);
        expect(
          Math.max(detailTransition!.submittedA, detailTransition!.submittedB),
        ).toBeLessThanOrEqual(regions.maxInstances);
      } else {
        expect(detailTransition).toBeNull();
      }
      expect(frame.png === owners[i]!.png, 'owner pixels at frame ' + i).toBe(true);
      for (const key of ['neighbor', 'changing'] as const) {
        const changed = frame[key].filter((value, j) => value !== base[key][j]).length;
        expect(changed).toBeGreaterThan(300);
      }
      // The stationary neighbor's pixels must not fade with either scene.
      expect(frame.neighbor).toEqual(all.find((f) => f.pitch === pitch)!.neighbor);
      if (i >= all.length - 8) {
        const path = test.info().outputPath(`reversal-${i}-${weight}-${side}.png`);
        await writeFile(path, Buffer.from(frame.png, 'base64'));
      }
    }
  });
}

test('retargets a pan from one region to the next and settles with reduced motion', async ({
  page,
}) => {
  await summaryPage(page, regions);
  const frames = await page.evaluate((labels) => {
    const { step, engine, trace, resetTrace } = window.runtimeLab;
    function frame(ms = 0) {
      resetTrace();
      const { detail, detailTransition, idle } = step(ms);
      return {
        detail,
        active: detailTransition?.active,
        idle,
        names: trace.labelDraws.map((d) => d.instances),
      };
    }
    // r0 sits at the left edge after the pan. A named interior row fits in R.
    engine.setLabels([...labels, { kind: 'node', id: 'r4', text: 'Yard', priority: 10 }]);
    window.summaryLab.pose(6, 'P');
    step();
    const before = frame(45);
    // Move the gap between L and R to x=0. Only R remains in the view.
    engine.panBy(-320, 0);
    const clipped = frame();
    const opening = frame(90);
    engine.setReducedMotion(true);
    const settled = frame();
    engine.panBy(-640, 0);
    return [before, clipped, opening, settled, frame()];
  }, labels);
  expect(frames).toMatchObject([
    { detail: 'summary', active: 'a', names: [10] },
    { detail: 'summary', names: [5] },
    { detail: 'summary', active: 'a', names: [5] },
    { detail: 'coarse', active: undefined, idle: true, names: [6] },
    { detail: 'empty', idle: true, names: [] },
  ]);
});

test('charges only complete labels and never takes space from mandatory coverage', async ({
  page,
}) => {
  await summaryPage(page, {
    manual: true,
    pitch: 2,
    graph: {
      containers: [{ id: 'R', parentId: null }],
      nodes: [{ id: 'n', containerId: 'R' }],
      edges: [],
      landmarks: [],
    },
  });
  const result = await page.evaluate(() => {
    const { engine, step, area, submissions, resetTrace, trace } = window.runtimeLab;
    const { scene } = window.summaryLab;
    const cost = submissions.at(-1)!.instances;
    const control = area(290, 160, 60, 60);
    return [-1, 3, 4].map((extra) => {
      resetTrace();
      engine.setScene(scene, {
        lod: { maxInstances: cost + extra },
        labels: [{ kind: 'container', id: 'R', text: 'AB', priority: 1 }],
      });
      const { detail, requiredInstances, submittedInstances } = step();
      return {
        detail,
        requiredInstances,
        submittedInstances,
        actual: submissions.at(-1)!.instances,
        draws: trace.labelDraws.map((d) => d.instances),
        changed: area(290, 160, 60, 60).some((value, i) => value !== control[i]),
      };
    });
  });
  expect(result).toEqual([
    {
      detail: 'empty',
      requiredInstances: 6,
      submittedInstances: 0,
      actual: 0,
      draws: [],
      changed: true,
    },
    {
      detail: 'summary',
      requiredInstances: null,
      submittedInstances: 6,
      actual: 6,
      draws: [],
      changed: false,
    },
    {
      detail: 'summary',
      requiredInstances: null,
      submittedInstances: 10,
      actual: 10,
      draws: [4],
      changed: true,
    },
  ]);
});

test('preserves the accessible focus path when labels change at the midpoint', async ({ page }) => {
  await summaryPage(page, { manual: true, format: true, pitch: 12, center: 'n3' });
  await page.getByRole('application').focus();
  const frames = await page.evaluate(() => {
    const { engine, host, step, trace, resetTrace } = window.runtimeLab;
    const { pose } = window.summaryLab;
    const names: MapLabel[] = [
      { kind: 'container', id: 'A', text: 'Bay', priority: 1 },
      { kind: 'node', id: 'n3', text: 'Pier', priority: 2 },
    ];
    function read(ms: number) {
      resetTrace();
      const { detailTransition } = step(ms);
      const surface = host.querySelector('[role="application"]')!;
      const current = document.getElementById(surface.getAttribute('aria-activedescendant')!)!;
      return {
        id: engine.interaction.focusedId,
        name: current.getAttribute('aria-label'),
        focused: document.activeElement === surface,
        active: detailTransition?.active,
        draws: trace.labelDraws.map((d) => d.instances),
      };
    }
    engine.interaction.setFocus('n3');
    engine.setLabels(names);
    pose(0.5, 'n3');
    step();
    const tie = read(90);
    engine.setLabels([]);
    const off = read(0);
    engine.setLabels(names);
    const parent = read(45);
    pose(12, 'n3');
    step();
    return [tie, off, parent, read(45), read(1)];
  });
  const child = { id: 'n3', name: 'n3 in A1', focused: true, active: 'a', draws: [6] };
  const parent = { id: 'A', name: 'A children 1', focused: true, active: 'b', draws: [5] };
  expect(frames).toEqual([child, { ...child, draws: [] }, parent, parent, child]);
});

test('does not repeat an open parent title on its direct summary', async ({ page }) => {
  await summaryPage(page, {
    manual: true,
    graph: {
      containers: [
        { id: 'R', parentId: null },
        { id: 'C', parentId: 'R' },
      ],
      nodes: [
        { id: 'direct', containerId: 'R' },
        { id: 'nested', containerId: 'C' },
      ],
      edges: [],
      landmarks: [],
    },
  });
  const result = await page.evaluate(() => {
    const { engine, step, trace, resetTrace } = window.runtimeLab;
    engine.setReducedMotion(true);
    engine.setLabels([
      { kind: 'container', id: 'R', text: 'Root', priority: 2 },
      { kind: 'node', id: 'direct', text: 'Bay', priority: 1 },
    ]);
    return [0.5, 2, 4].map((pitch) => {
      window.summaryLab.pose(pitch);
      resetTrace();
      const { visibleInstances, detail } = step();
      return { visibleInstances, detail, draws: trace.labelDraws.map((d) => d.instances) };
    });
  });
  expect(result).toEqual([
    { visibleInstances: 1, detail: 'summary', draws: [6] },
    { visibleInstances: 2, detail: 'summary', draws: [] },
    { visibleInstances: 2, detail: 'coarse', draws: [5] },
  ]);
});
