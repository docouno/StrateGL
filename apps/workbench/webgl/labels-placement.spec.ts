import { writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type { MapLabel } from 'strategl';
import { expectSeparated, labelBounds, stride } from './labels-geometry.js';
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
      text: index === 0 ? 'とうきょう駅' : '東京車站',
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
      function show(labels: MapLabel[]) {
        engine.setLabels(labels);
        resetTrace();
        const stats = step();
        const pointer = trace.labelDraws[0]!.rows;
        const x = pointer[0]! + pointer[2]! / 2;
        const image = area(200, 340, 240, 60);
        const mask: number[] = [];
        for (let i = 0; i < image.length; i += 4) {
          if (
            image[i] !== background[i] ||
            image[i + 1] !== background[i + 1] ||
            image[i + 2] !== background[i + 2]
          ) {
            mask.push(i / 4 - (x - 200));
          }
        }
        return {
          x,
          mask,
          ink: btoa(String.fromCharCode(...area(x - 60, 350, 120, 45))),
          rows: trace.labelDraws.map((draw) => draw.instances),
          uploads: stats.chunkUploads,
        };
      }
      const winner = show([names[0]!]);
      const equal = show([names[0]!, { ...names[1]!, text: names[0]!.text }]);
      const both = show(stage ? names.slice().reverse() : names);
      const promoted = show([names[0]!, { ...names[1]!, priority: 3 }]);
      const revealed = show([names[1]!]);
      // The translucent plate reveals the background at this specific anchor.
      // Capture both spellings there before moving the owners across the seam.
      const opposite = stage === 0 && {
        winner: show([{ ...names[1]!, text: names[0]!.text }]),
        revealed: show([{ ...names[0]!, text: names[1]!.text }]),
      };
      return { winner, equal, both, promoted, revealed, swap, opposite };
    });
  });
  const first = cases[0]!;
  expect(first.winner.mask.length).toBeGreaterThan(500);
  expect(first.revealed.mask.length).toBeGreaterThan(300);
  expect(first.revealed.mask).not.toEqual(first.winner.mask);
  if (!first.opposite) {
    throw new Error('Missing cross-anchor reference');
  }
  expect(first.winner.ink).not.toEqual(first.opposite.revealed.ink);
  expect(first.revealed.ink).not.toEqual(first.opposite.winner.ink);
  for (const { winner, equal, both, promoted, revealed, swap } of cases) {
    expect(equal).toEqual(winner);
    expect(both).toEqual(winner);
    expect(promoted).toEqual(revealed);
    const reference = swap ? first.opposite : first;
    expect(winner).toEqual({
      x: swap ? 340 : 300,
      mask: first.winner.mask,
      ink: reference.winner.ink,
      rows: [8],
      uploads: 0,
    });
    expect(revealed).toEqual({
      x: swap ? 300 : 340,
      mask: first.revealed.mask,
      ink: reference.revealed.ink,
      rows: [6],
      uploads: 0,
    });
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
      text: '👩‍🚀 ' + String.fromCharCode(65 + i),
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
    const capture = () => window.runtimeLab.canvas.toDataURL().split(',')[1]!;
    show([]);
    const off = capture();
    const singles = names.map((name) => show([name]));
    const all = show(names.reverse());
    return { singles, all, off, on: capture() };
  });

  for (const state of ['off', 'on'] as const) {
    await writeFile(
      test.info().outputPath('area-' + state + '.png'),
      Buffer.from(proof[state], 'base64'),
    );
  }
  for (const rows of proof.singles) {
    expect(rows.length).toBe(3 * stride);
    expect(rows[2 * stride + 10]).toBe(4);
  }
  expectSeparated(proof.singles, 4);
  const visible = proof.all.length / (3 * stride);
  expect(visible).toBeGreaterThan(3);
  expect(visible).toBeLessThan(proof.singles.length);
  // A released run may return at different UVs. Compare every CSS corner.
  const geometry = (rows: number[]) => rows.filter((_, i) => i % stride < 6);
  expect(geometry(proof.all)).toEqual(geometry(proof.singles.slice(0, visible).flat()));
  const area = (count: number) =>
    proof.singles.slice(0, count).reduce((sum, rows) => {
      const { x0, x1, y0, y1 } = labelBounds(rows);
      return sum + (x1 - x0 + 4) * (y1 - y0 + 4);
    }, 0);
  const quota = 640 * 420 * 0.06 * 0.98;
  expect(area(visible)).toBeLessThanOrEqual(quota);
  expect(area(visible + 1)).toBeGreaterThan(quota);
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

test.describe('multilingual bounds at DPR 2', () => {
  test.use({ deviceScaleFactor: 2 });

  test('moves the entire word when a volume touches only its last ink', async ({ page }) => {
    const result = await page.evaluate(() => {
      const { engine, layout, scene, resetTrace, trace, area, step } = window.runtimeLab;
      const input = scene(0, 1);
      const id = input.nodes[0]!.id;
      function sample(u: number, blocked: boolean) {
        engine.setScene(
          layout.packScene({
            ...input,
            fragments: [{ ...input.fragments[0]!, spanU: 32 }],
            placements: [{ ...input.placements[0]!, u, v: blocked ? 7.5 : 13.5 }],
            corridors: [
              {
                id,
                points: [
                  { u: 6, v: 8 },
                  { u: 26, v: 8 },
                ],
              },
            ],
          }),
        );
        engine.flyTo({ centerU: 16, centerV: 8, zoom: 16 }, 0);
        step();
        const pixels = () => area(200, 190, 240, 40);
        const background = pixels();
        const signs: MapLabel[] = [{ id, kind: 'corridor', text: 'Gate 12 محطة', priority: 1 }];
        if (!blocked) {
          // A node and a corridor may independently own text at the same ID.
          signs.push({ id, kind: 'node', text: '北京', priority: 2 });
        }
        engine.setLabels(signs);
        resetTrace();
        const { dpr } = step();
        return {
          dpr,
          background,
          named: pixels(),
          rows: trace.labelDraws.map(({ rows }) => rows),
        };
      }
      const clear = sample(16, false);
      const visible: number[] = [];
      for (let i = 0; i < clear.named.length; i++) {
        if (clear.named[i] !== clear.background[i]) {
          visible.push(i);
        }
      }
      const x = (i: number) => 200 + (Math.floor(i / 4) % 240);
      const end = Math.max(...visible.map(x));
      const blocked = sample(16 + (end - 320 - 7) / 16, true);
      const hits = visible.filter((i) => clear.background[i] !== blocked.background[i]).map(x);
      return {
        dpr: clear.dpr,
        end,
        start: Math.min(...hits),
        last: Math.max(...hits),
        clear: clear.rows,
        blocked: blocked.rows,
      };
    });
    expect(result.dpr).toBe(2);
    expect(result.end).toBeGreaterThan(345);
    expect(result.start).toBeGreaterThan(result.end - 12);
    expect(result.last).toBe(result.end);
    expect(result.clear.map((rows) => rows.length / stride)).toEqual([1, 4]);
    expect(result.clear[0]![10]).toBe(4);
    expect(result.clear[1]![stride * 2 + 10]).toBe(3);
    expectSeparated(result.clear, 2);
    expect(result.blocked.map((rows) => rows.length / stride)).toEqual([3]);
    const [pointer] = result.blocked;
    expect(pointer![0]! + pointer![2]! / 2).toBe(320);
    expect(pointer![stride * 2 + 10]).toBe(4);
  });
});
