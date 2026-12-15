import { writeFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import type { MapLabel, ScreenPoint, ViewMode } from 'strategl';
import {
  expect,
  frame,
  openApp,
  pixelDiff,
  snapshot,
  test,
  waitIdle,
  zoomTo,
} from './app-fixture.js';
import { expectSeparated, stride } from './labels-geometry.js';
import { captureFonts, restoreFonts } from './multilingual-fonts.js';
import { runtimePage, startFrames } from './runtime-fixture.js';

test('changes labels in place and preserves the camera @snapshot', async ({ page }) => {
  for (const [preset, mode, night] of [
    ['sparse', 'isometric', 1],
    ['dense', 'plan', 0],
  ] as const) {
    await openApp(page, `scene=labels-${preset}&mode=${mode}&night=${night}&labels=1`);
    await snapshot(page, `labels-${preset}-${mode}.png`);
    await page.getByRole('button', { name: 'Controls', exact: true }).click();
    const toggle = page.getByRole('checkbox', { name: 'Labels' });
    await expect(toggle).toBeChecked();
    const before = await frame(page);
    const crop = { clip: { x: 420, y: 210, width: 440, height: 300 } };
    const on = await page.screenshot(crop);
    await toggle.uncheck();
    await waitIdle(page);
    expect(new URL(page.url()).searchParams.get('labels')).toBe('0');
    expect(await pixelDiff(page, on, await page.screenshot(crop))).toBeGreaterThan(300);
    await toggle.check();
    await waitIdle(page);
    expect(await pixelDiff(page, on, await page.screenshot(crop))).toBe(0);
    expect(await frame(page)).toMatchObject({
      origin: before.origin,
      unit: before.unit,
      stats: { chunkUploads: 0, visibleInstances: before.stats.visibleInstances },
    });
    expect(await page.evaluate(() => window.appTrace.sceneChanges)).toBe(1);
  }
});

test('switches the URL dictionary on the installed scene and restores it on reload', async ({
  page,
}) => {
  await openApp(page, 'scene=labels-regions&mode=plan&motion=reduce');
  // A dictionary change must preserve even a non-default pose.
  const before = await zoomTo(page, 2.5);
  const control = await page.evaluate(() => window.appTrace.scene!);
  expect(control.labels!.find(({ id }) => id === 'L')?.text).toBe('Bay');
  const crop = { clip: { x: 420, y: 210, width: 440, height: 300 } };
  const old = await page.screenshot(crop);
  await page.evaluate(() => {
    const url = new URL(location.href);
    url.searchParams.set('names', 'multilingual');
    history.pushState(null, '', url);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await waitIdle(page);
  const updated = await page.evaluate(() => window.appTrace.scene!);
  expect(updated.labels!.find(({ id }) => id === 'L')?.text).toBe('北京');
  expect(updated.nested).toEqual(control.nested);
  expect(await frame(page)).toMatchObject({
    origin: before.origin,
    unit: before.unit,
    stats: { chunkUploads: 0, visibleInstances: before.stats.visibleInstances },
  });
  const named = await page.screenshot(crop);
  expect(await pixelDiff(page, old, named)).toBeGreaterThan(300);
  for (const labels of ['0', '1']) {
    await page.evaluate((labels) => {
      const url = new URL(location.href);
      url.searchParams.set('labels', labels);
      history.pushState(null, '', url);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, labels);
    await waitIdle(page);
    expect(await frame(page)).toMatchObject({ origin: before.origin, unit: before.unit });
    const delta = await pixelDiff(page, named, await page.screenshot(crop));
    if (labels === '0') {
      expect(delta).toBeGreaterThan(300);
    } else {
      expect(delta).toBe(0);
    }
  }
  await page.reload();
  await waitIdle(page);
  expect(await page.evaluate(() => window.appTrace.scene!.labels)).toEqual(updated.labels);
  await zoomTo(page, 2.5);
  expect(await pixelDiff(page, named, await page.screenshot(crop))).toBe(0);
});

// Replay the exact data from the shipped Workbench. A manual clock keeps the
// camera and its history identical with and without text, even under software GL.
async function replay(page: Page, mode: ViewMode, labels: readonly MapLabel[], dpr: number) {
  const samples = await page.evaluate(
    ({ mode, labels }) => {
      const { engine, canvas, trace, resetTrace, step, submissions } = window.runtimeLab;
      const scale = mode === 'plan' ? 1 : 2;
      engine.setLabels(labels);
      engine.flyTo({ centerU: 16, centerV: 8, zoom: 24 * scale }, 0);
      return [0, 40, 80, 120, 160].map((time) => {
        if (time === 40) {
          engine.flyTo({ centerU: 16.5, centerV: 8.5, zoom: 34 * scale }, 160);
        }
        resetTrace();
        const stats = step(time === 0 ? 0 : 40);
        return {
          time,
          idle: stats.idle,
          dpr: stats.dpr,
          pose: [16, 17].map((u) => engine.project(u, 8, 0, { x: 0, y: 0 })),
          rows: trace.labelDraws.map((draw) => draw.rows),
          submitted: stats.submittedInstances,
          actual: submissions.at(-1)!.instances,
          // Capture before the compositor discards the drawing buffer.
          png: canvas.toDataURL().split(',')[1]!,
        };
      });
    },
    { mode, labels },
  );
  for (const sample of samples) {
    expect(sample.dpr).toBe(dpr);
    expect(sample.idle).toBe(sample.time === 0 || sample.time === 160);
    expect(sample.actual).toBe(sample.submitted);
    const name = `dpr${dpr}-${sample.time}ms-${labels.length ? 'on' : 'off'}.png`;
    await writeFile(test.info().outputPath(name), Buffer.from(sample.png, 'base64'));
  }
  expect(samples[0]!.pose[0]).toEqual({ x: 640, y: 360 });
  expect(samples.at(-1)!.pose[1]!.x - samples.at(-1)!.pose[0]!.x).toBeCloseTo(34);
  return samples;
}

async function corridorProof(page: Page, mode: ViewMode, labels: readonly MapLabel[]) {
  const result = await page.evaluate(
    ({ mode, labels }) => {
      const { engine, area, pixel, trace, resetTrace, step } = window.runtimeLab;
      const iso = mode === 'isometric';
      function capture(id?: string) {
        engine.setLabels(labels.filter((name) => name.id === id));
        resetTrace();
        const stats = step();
        return {
          pixels: area(560, 280, 160, 160),
          // Probe every physical row, including the join with the plaque.
          join: Array.from({ length: 10 * stats.dpr }, (_, i) =>
            pixel(640, 360 - (i + 0.5) / stats.dpr),
          ),
          draw: trace.labelDraws.slice(),
          volumes: trace.indexedOrders.slice(),
          uploads: stats.chunkUploads,
        };
      }

      engine.flyTo({ centerU: 16, centerV: 8, zoom: iso ? 48 : 24 }, 0);
      const tall = capture();
      const named = capture('bay');
      engine.patchAttribute('tower', 'metric', 0);
      const lowered = capture('bay');
      const low = capture();
      engine.flyTo({ centerU: 9, centerV: 8, zoom: iso ? 48 : 24 }, 0);
      const plain = capture();
      const pier = capture('pier');
      engine.patchAttribute('tower', 'metric', 1);
      step();

      function mask(a: number[], b: number[]) {
        const points: { x: number; y: number; i: number }[] = [];
        for (let i = 0; i < a.length; i += 4) {
          if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) {
            points.push({ x: ((i / 4) % 160) - 80, y: Math.floor(i / 640) - 80, i });
          }
        }
        return points;
      }
      // Project each changed pixel onto the authored U/V axis and its normal.
      // In plan the vertical street reads bottom to top. In dimetry it slopes up.
      function ground(a: typeof named, b: typeof plain, vertical: boolean) {
        const [u, v]: [number, number] = iso
          ? [1, vertical ? -0.5 : 0.5]
          : vertical
            ? [0, -1]
            : [1, 0];
        const length = Math.hypot(u, v);
        const changed = mask(a.pixels, b.pixels);
        const along = changed.map(({ x, y }) => (x * u + y * v) / length);
        const across = changed.map(({ x, y }) => (y * u - x * v) / length);
        const tower = new Set(mask(tall.pixels, low.pixels).map((p) => p.i));
        const hits = along.filter((_, i) => tower.has(changed[i]!.i));
        return {
          left: Math.min(...along),
          right: Math.max(...along),
          distance: Math.max(...across.map(Math.abs)),
          overlap: hits.length ? [Math.min(...hits), Math.max(...hits)] : [],
          count: changed.length,
          beforeVolumes: a.draw[0]!.order < Math.min(...a.volumes),
          rows: a.draw.map((draw) => draw.instances),
        };
      }
      const fallback = mask(named.pixels, tall.pixels);
      return {
        bay: ground(lowered, low, false),
        pier: ground(pier, plain, true),
        raised: {
          rows: named.draw.map((draw) => draw.instances),
          afterVolumes: named.draw[0]!.order > Math.max(...named.volumes),
          pointer: named.join.every((color, i) =>
            color.some((value, j) => value !== tall.join[i]![j]),
          ),
          above: fallback.filter((p) => p.y < -10).length,
        },
        patchUploads: lowered.uploads,
      };
    },
    { mode, labels },
  );
  for (const [name, proof, rows] of [
    ['Gate 12 محطة', result.bay, 1],
    ['東京駅', result.pier, 3],
  ] as const) {
    expect(proof, name).toMatchObject({ rows: [rows], beforeVolumes: true });
    expect(proof.left).toBeLessThan(-20);
    expect(proof.right).toBeGreaterThan(20);
    expect(proof.distance).toBeLessThan(12);
    expect(proof.count).toBeGreaterThan(120);
  }
  expect(result.patchUploads).toBe(0);
  if (mode === 'isometric') {
    // At least the final letter was under the taller silhouette, never the center.
    expect(result.bay.overlap[0]).toBeGreaterThan(10);
    expect(result.bay.overlap[1]).toBeGreaterThan(result.bay.right - 8);
    expect(result.raised).toMatchObject({
      rows: [3],
      afterVolumes: true,
      pointer: true,
    });
    expect(result.raised.above).toBeGreaterThan(600);
  } else {
    expect(result.bay.overlap).toEqual([]);
    expect(result.raised).toMatchObject({ rows: [1], afterVolumes: false });
  }
}

for (const mode of ['plan', 'isometric'] as const) {
  for (const density of ['sparse', 'dense']) {
    test(`compares ${density} map labels in motion and at rest in ${mode}`, async ({ page }) => {
      test.setTimeout(120_000);
      const night = mode === 'isometric';
      await openApp(
        page,
        `scene=labels-${density}&mode=${mode}&night=${Number(night)}&names=multilingual`,
      );
      const { nested, labels } = await page.evaluate(() => window.appTrace.scene!);
      expect(labels!.find((l) => l.id === 'bay')?.text).toBe('Gate 12 محطة');
      const fonts = await captureFonts(page);
      await runtimePage(page, { manual: true });
      await restoreFonts(page, fonts);
      await page.evaluate(
        ({ nested, mode, night }) => {
          const lab = window.runtimeLab;
          lab.host.style.width = '1280px';
          lab.host.style.height = '720px';
          lab
            .mount({
              scene: lab.layout.packScene(nested!),
              viewMode: mode,
              reducedMotion: false,
              theme: night ? 'dark' : 'light',
            })
            .flyTo({ centerU: 16, centerV: 8, zoom: 1 }, 0);
        },
        { nested, mode, night },
      );
      await startFrames(page);
      const frames: { rows: number[][]; pose: ScreenPoint[] }[][] = [];
      for (const dpr of [1, 2]) {
        if (dpr === 2) {
          const before = await page.evaluate(() => {
            window.runtimeLab.resetTrace();
            return window.runtimeLab.engine.getStats().frameId;
          });
          const client = await page.context().newCDPSession(page);
          await client.send('Emulation.setDeviceMetricsOverride', {
            width: 1280,
            height: 720,
            deviceScaleFactor: 2,
            mobile: false,
          });
          // Prompt Chromium to flush its resolution query after CDP changes DPR.
          await page.emulateMedia({ colorScheme: 'dark' });
          await startFrames(page, before);
          expect(
            await page.evaluate(() => {
              const { trace } = window.runtimeLab;
              return { rows: trace.labelDraws.map((draw) => draw.rows), writes: trace.labelWrites };
            }),
          ).toEqual({ rows: frames[0]!.at(-1)!.rows, writes: [] });
        }
        if (density === 'sparse') {
          await corridorProof(page, mode, labels!);
        }
        const off = await replay(page, mode, [], dpr);
        const on = await replay(page, mode, labels!, dpr);
        for (const [i, sample] of on.entries()) {
          const bare = off[i]!;
          expect(bare.rows).toEqual([]);
          expect(sample.pose).toEqual(bare.pose);
          expect(sample.actual - bare.actual).toBe(sample.rows.flat().length / stride);
          expect(sample.png === bare.png).toBe(false);
          const [ground, screen] = sample.rows;
          // Only the shaped title moves above the tower. The three
          // Japanese glyphs stay aligned with the vertical corridor.
          const kinds = (rows: number[]) => rows.filter((_, j) => j % stride === 10);
          expect(kinds(ground!)).toEqual(mode === 'plan' ? [4, 3, 3, 3] : [3, 3, 3]);
          const groups =
            mode === 'plan' ? [ground!.slice(0, stride), ground!.slice(stride)] : [ground!];
          for (let j = 0; j < screen!.length; j += stride) {
            if (screen![j + 10] === 2) {
              groups.push([]);
            } // Each plate starts with a pointer.
            groups.at(-1)!.push(...screen!.slice(j, j + stride));
          }
          const iso = mode === 'isometric';
          expect(groups.slice(0, 5).map(kinds)).toEqual([
            iso ? [3, 3, 3] : [4],
            iso ? [2, 1, 4] : [3, 3, 3],
            [2, 1, 4],
            [2, 1, 0, 0, 0, 0, 0],
            [2, 1, 3, 3],
          ]);
          // The hall and the street both have a single shaped quad. Check
          // the pointer tips against their owners throughout the flight.
          const [bay, next] = sample.pose;
          const scale = next!.x - bay!.x;
          const pointerX = (index: number) => groups[index]![0]! + 4;
          if (iso) {
            expect(pointerX(1)).toBeCloseTo(bay!.x, 3);
          }
          expect(pointerX(2)).toBeCloseTo(bay!.x + scale * (iso ? 8.5 : 4.5), 3);
          expect(pointerX(3)).toBeCloseTo(bay!.x - scale * 11.5, 3);
          expect(pointerX(4)).toBeCloseTo(bay!.x + scale * (iso ? 17.5 : 13), 3);
          expect(groups.length).toBeGreaterThanOrEqual(density === 'dense' ? 8 : 5);
          expectSeparated(groups);
        }
        frames.push(on.map(({ rows, pose }) => ({ rows, pose })));
      }
      // All submitted CSS positions, UVs and placements must match, even in flight.
      expect(frames[1]).toEqual(frames[0]);
    });
  }
}
