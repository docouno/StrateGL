import { expect, test } from '@playwright/test';
import type { MapLabel } from 'strategl';
import { expectSeparated, stride } from './labels-geometry.js';
import { runtimePage, startFrames } from './runtime-fixture.js';

test.beforeEach(async ({ page }) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.mount({ scene: lab.layout.packScene(lab.scene()), viewMode: 'plan' });
  });
  await startFrames(page);
});

test('keeps names with their owners across reorder, collision and reveal', async ({ page }) => {
  const cases = await page.evaluate(() => {
    const { engine, layout, scene, resetTrace, trace, area, step } = window.runtimeLab;
    // The pair straddles a chunk boundary at a large translation. No room
    // remains below these anchors, so only one name can be visible at a time.
    const offset = 2 ** 32;
    const input = scene(offset);
    const names: MapLabel[] = input.nodes.map(({ id }, index) => ({
      kind: 'node',
      id,
      priority: 2 - index,
      text: index === 0 ? 'MIRROR' : 'WIDE',
    }));
    return [0, 1, 2].map((stage) => {
      const swap = stage === 2;
      const entries = input.placements.map((row, i) => ({
        ...row,
        u: offset + 15 + (swap ? 1 - i : i),
        v: -offset + 8,
      }));
      engine.setScene(
        layout.packScene({
          ...input,
          fragments: [{ ...input.fragments[0]!, spanU: 32 }],
          nodes: stage ? input.nodes.slice().reverse() : input.nodes,
          placements: stage ? entries.reverse() : entries,
        }),
      );
      engine.flyTo({ centerU: offset + 16, centerV: -offset + 4, zoom: 40 }, 0);
      step();
      const background = area(200, 340, 240, 60);
      function show(labels: MapLabel[], right: boolean) {
        engine.setLabels(labels);
        resetTrace();
        const stats = step();
        const image = area(200, 340, 240, 60);
        const mask: number[] = [];
        for (let i = 0; i < image.length; i += 4) {
          if (
            image[i] !== background[i] ||
            image[i + 1] !== background[i + 1] ||
            image[i + 2] !== background[i + 2]
          ) {
            mask.push(i / 4 - (right ? 140 : 100));
          }
        }
        return {
          mask,
          rows: trace.labelDraws.map((draw) => draw.instances),
          uploads: stats.chunkUploads,
        };
      }
      const winner = show([names[0]!], swap);
      const both = show(stage ? names.slice().reverse() : names, swap);
      const revealed = show([names[1]!], !swap);
      return { winner, both, revealed };
    });
  });
  const first = cases[0]!;
  expect(first.winner.mask.length).toBeGreaterThan(500);
  expect(first.revealed.mask.length).toBeGreaterThan(300);
  expect(first.revealed.mask).not.toEqual(first.winner.mask);
  for (const { winner, both, revealed } of cases) {
    expect(both).toEqual(winner);
    expect(winner).toEqual({ mask: first.winner.mask, rows: [8], uploads: 0 });
    expect(revealed).toEqual({ mask: first.revealed.mask, rows: [6], uploads: 0 });
  }
});

test('limits coverage even when all individual names fit without collisions', async ({ page }) => {
  const proof = await page.evaluate(() => {
    const { engine, layout, scene, resetTrace, trace, step } = window.runtimeLab;
    const input = scene(0, 20);
    const names: MapLabel[] = input.nodes.map(({ id }, i) => ({
      kind: 'node',
      id,
      priority: -i,
      text: 'Row ' + String.fromCharCode(65 + i),
    }));
    engine.setScene(
      layout.packScene({
        ...input,
        fragments: [{ ...input.fragments[0]!, spanU: 20 }],
        placements: input.placements.map((row, i) => ({
          ...row,
          u: 1 + (i % 5) * 4,
          v: 2 + Math.floor(i / 5) * 3,
        })),
      }),
    );
    engine.flyTo({ centerU: 9.5, centerV: 6.5, zoom: 32 }, 0);
    function show(labels: MapLabel[]) {
      engine.setLabels(labels);
      resetTrace();
      step();
      return trace.labelDraws.flatMap((draw) => draw.rows);
    }
    const singles = names.map((name) => show([name]));
    const all = show(names.reverse());
    return { singles, all };
  });

  for (const rows of proof.singles) {
    expect(rows.length).toBe(6 * stride);
  }
  expectSeparated(proof.singles, 4);
  const visible = proof.all.length / (6 * stride);
  expect(visible).toBeGreaterThan(3);
  expect(visible).toBeLessThan(proof.singles.length);
  expect(proof.all).toEqual(proof.singles.slice(0, visible).flat());
});

test('protects ground glyphs from contact rings, diagnostic strokes and neighboring pages', async ({
  page,
}) => {
  const proof = await page.evaluate(() => {
    const { engine, api, layout, scene, resetTrace, trace, area, step } = window.runtimeLab;
    const input = scene(0, 1);
    // Keep the entire footprint off the lettering. The port touches the
    // corridor from the next chunk at v = 16, with its top at v = 15.925.
    function sample(radius: number, zoom: number, port: boolean, debug = false) {
      const v = 16 - radius;
      const world = api.Prisms;
      engine.setWorldPack({
        ...world,
        field: { ...world.field, contact: { ...world.field.contact, radiusWorld: radius } },
      });
      engine.setDebug({ footprint: debug });
      engine.setScene(
        layout.packScene({
          ...input,
          fragments: [{ ...input.fragments[0]!, spanV: 32 }],
          nodes: [
            {
              ...input.nodes[0]!,
              ports: port ? [{ id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 }] : [],
            },
          ],
          placements: [{ ...input.placements[0]!, u: 8, v: 16 }],
          corridors: [
            {
              id: 'lane',
              points: [
                { u: 0.5, v },
                { u: 16.5, v },
              ],
            },
          ],
        }),
      );
      // Footprint diagnostics are emitted for highlighted targets only.
      if (debug) {
        engine.interaction.select('test-0');
      } else {
        engine.interaction.clearSelection();
      }
      engine.flyTo({ centerU: 8.5, centerV: v, zoom }, 0);
      step();
      const background = area(312, 204, 16, 12);
      engine.setLabels([{ id: 'lane', kind: 'corridor', text: 'I', priority: 0 }]);
      resetTrace();
      const { visibleInstances, detail } = step();
      return {
        background,
        named: area(312, 204, 16, 12),
        rows: trace.labelDraws.map((draw) => draw.instances),
        visibleInstances,
        detail,
      };
    }
    const clear = sample(0.075, 512, false);
    const ring = sample(0.075, 512, true);
    const tick = sample(0.075, 512, false, true);
    return {
      clear,
      ring,
      tick,
      outside: sample(0.5, 512, true),
      coarse: sample(6, 7, true),
    };
  });
  const { clear, ring, tick } = proof;
  expect(clear.rows).toEqual([1]);
  for (const obstacle of [ring, tick]) {
    expect(
      clear.background.some(
        (value, i) => value !== clear.named[i] && value !== obstacle.background[i],
      ),
    ).toBe(true);
    expect(obstacle.rows).toEqual([3]);
  }
  expect(proof.outside).toMatchObject({ rows: [3], visibleInstances: 0, detail: 'full' });
  expect(proof.coarse).toMatchObject({ rows: [1], detail: 'coarse' });
});

test('detects an interior obstruction with both ends and the midpoint clear', async ({ page }) => {
  const result = await page.evaluate(() => {
    const { engine, layout, scene, resetTrace, trace, area, step } = window.runtimeLab;
    const input = scene(0, 1);
    engine.setTheme('dark', true);
    function sample(v: number) {
      engine.setScene(
        layout.packScene({
          ...input,
          fragments: [{ ...input.fragments[0]!, spanU: 32 }],
          placements: [{ ...input.placements[0]!, u: 17.5, v }],
          corridors: [
            {
              id: 'lane',
              points: [
                { u: 6, v: 8 },
                { u: 26, v: 8 },
              ],
            },
          ],
        }),
      );
      engine.flyTo({ centerU: 16, centerV: 8, zoom: 12 }, 0);
      step();
      const background = area(240, 200, 160, 20);
      engine.setLabels([{ id: 'lane', kind: 'corridor', text: 'MMMMMMMM', priority: 0 }]);
      resetTrace();
      step();
      return {
        background,
        named: area(240, 200, 160, 20),
        rows: trace.labelDraws.map((draw) => draw.instances),
      };
    }
    const clear = sample(12);
    const blocked = sample(7.5);
    const columns = clear.named.flatMap((value, i) =>
      value !== clear.background[i] ? [(Math.floor(i / 4) % 160) - 80] : [],
    );
    const hits = clear.named.flatMap((value, i) =>
      value !== clear.background[i] && clear.background[i] !== blocked.background[i]
        ? [(Math.floor(i / 4) % 160) - 80]
        : [],
    );
    return {
      spans: [Math.min(...columns), Math.min(...hits), Math.max(...hits), Math.max(...columns)],
      rows: [clear.rows, blocked.rows],
    };
  });
  const [left, first, last, right] = result.spans;
  expect(left).toBeLessThan(-45);
  expect(right).toBeGreaterThan(45);
  expect(first).toBeGreaterThan(12);
  expect(last).toBeGreaterThan(first!);
  expect(last).toBeLessThan(35);
  expect(result.rows).toEqual([[8], [10]]);
});
