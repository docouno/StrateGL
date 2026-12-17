import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { expectSeparated, labelBounds, stride } from './labels-geometry.js';
import { runtimePage, startFrames } from './runtime-fixture.js';
import { namedMap } from './packet-names.js';
import { openTrace } from './trace-fixture.js';

const fonts = {
  Regular: '395fa5ab8d40c8eba390ced528744ea75a7f69aabf3e68b6f925ca0e39a27370',
  Bold: '626655e94dd82f3f42549daf995c921b0915fa8ab1f4b839559e8892ea41d240',
};

// Hold real browser requests independently. Even a failed map font has to
// settle while the page-wide FontFaceSet is still waiting for something else.
async function holdFont(page: Page, family: string, fail = false) {
  const style = family === 'SecondMapFace' ? 'Bold' : 'Regular';
  const file = await readFile(
    '/usr/share/fonts/truetype/liberation/LiberationMono-' + style + '.ttf',
  );
  expect(createHash('sha256').update(file).digest('hex')).toBe(fonts[style]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const url = 'https://runtime.test/' + family + '.ttf';
  await page.route(url, async (route) => {
    await gate;
    if (fail) {
      await route.abort();
    } else {
      await route.fulfill({ contentType: 'font/ttf', body: file });
    }
  });
  const request = page.waitForRequest(url);
  const face = await page.evaluateHandle(
    ({ family, url }) => {
      const face = new FontFace(family, 'url(' + url + ')', { display: 'swap' });
      document.fonts.add(face);
      void face.load().catch(() => undefined);
      return face;
    },
    { family, url },
  );
  await request;
  expect(await face.evaluate((face) => face.status)).toBe('loading');
  return async (last = false) => {
    release();
    const status = await face.evaluate(async (face, last) => {
      await face.loaded.catch(() => undefined);
      if (last) {
        await document.fonts.ready;
      }
      await window.runtimeLab.ticks(2);
      return face.status;
    }, last);
    expect(status).toBe(fail ? 'error' : 'loaded');
    await face.dispose();
  };
}

async function setup(page: Page, fail = false) {
  await runtimePage(page, { manual: true });
  const unrelated = await holdFont(page, 'Unrelated');
  const map = await holdFont(page, 'MapFace', fail);
  const fixture = await page.evaluateHandle(() => {
    const { host, mount, layout, scene, resetTrace, trace, area, step } = window.runtimeLab;
    host.style.fontFamily = 'SecondMapFace, MapFace, Inter, "Segoe UI", system-ui, sans-serif';
    const input = scene();
    const snapshot = layout.packScene({
      ...input,
      placements: input.placements.map((row, i) => ({ ...row, u: 1 + i * 4, v: 8 })),
    });
    const station = {
      kind: 'node',
      id: 'test-0',
      text: 'محطة Central ABC 12',
      priority: 2,
    } as const;
    const icon = { ...station, id: 'test-1', text: '👩‍🚀', priority: 1 };
    const engine = mount({ scene: snapshot, viewMode: 'plan', labels: [station, icon] });
    function space(distance: number) {
      const zoom = distance / 4;
      // Anchor y = 398. Neither name can move to a second row below it.
      engine.flyTo({ centerU: 3.5, centerV: 8.5 - 188 / zoom, zoom }, 0);
    }
    space(160);
    function sample(text: string = station.text) {
      const { frameId, idle, chunkUploads } = step();
      const context = document.createElement('canvas').getContext('2d')!;
      context.direction = 'rtl';
      context.font = '32px ' + getComputedStyle(host).fontFamily;
      const result = {
        frameId,
        idle,
        chunkUploads,
        width: context.measureText(text).width / 2,
        loading: document.fonts.status === 'loading',
        rows: trace.labelDraws.flatMap((draw) => draw.rows),
        uploads: trace.labelWrites.map(({ hash }) => hash),
        requests: trace.requests,
        pixels: area(120, 350, 360, 60).reduce((h, c) => Math.imul(h ^ c, 16777619), 2166136261),
      };
      resetTrace();
      return result;
    }
    return { space, sample, station, icon };
  });
  await startFrames(page);
  const first = await fixture.evaluate(({ sample }) => sample());
  expect(first).toMatchObject({ loading: true, idle: true });
  expect(first.rows).toHaveLength(6 * stride);
  expect(first.uploads).toHaveLength(2);
  return { fixture, first, map, unrelated };
}

test('rechecks collisions on font completion before the rest of the page settles', async ({
  page,
}) => {
  const { fixture, first, map, unrelated } = await setup(page);
  // A retained neighbor survives a 3px gap but cannot re-enter there.
  const contact = (first.rows[stride + 2]! + first.rows[4 * stride + 2]!) / 2;
  const { hysteresis, before } = await fixture.evaluate(({ space, sample }, contact) => {
    const hysteresis = [3, 1, 3, 5].map((gap) => {
      space(contact + gap);
      return sample().rows.length;
    });
    space(contact + 8);
    return { hysteresis, before: sample() };
  }, contact);
  expect(hysteresis).toEqual([6, 3, 3, 6].map((count) => count * stride));
  expect(before.rows).toHaveLength(6 * stride);
  const neighbor = before.rows.slice(3 * stride);
  expectSeparated([before.rows.slice(0, 3 * stride), neighbor], 2);
  expect(before.uploads).toEqual([]);

  await map();
  const after = await fixture.evaluate(({ sample }) => sample());
  expect(after).toMatchObject({
    frameId: before.frameId + 1,
    requests: 1,
    idle: true,
    loading: true,
    chunkUploads: 0,
  });
  expect(after.rows).toHaveLength(3 * stride);
  expect(after.rows.slice(0, stride)).toEqual(before.rows.slice(0, stride));
  expect(after.width).toBeGreaterThan(before.width + 20);
  const growth = after.rows[stride + 2]! - before.rows[stride + 2]!;
  expect(Math.abs(growth - (after.width - before.width))).toBeLessThan(2);
  expect(labelBounds(after.rows).x1).toBeGreaterThan(labelBounds(neighbor).x0);
  expect(after.pixels).not.toBe(before.pixels);
  expect(after.uploads).toHaveLength(1);
  expect(first.uploads).not.toContain(after.uploads[0]);
  await unrelated(true);
  const stable = await fixture.evaluate(({ sample }) => sample());
  expect(stable).toMatchObject({
    frameId: after.frameId,
    requests: 0,
    uploads: [],
    idle: true,
    loading: false,
    pixels: after.pixels,
  });

  // Shorten the actual string. The other name must become eligible again.
  const narrow = await fixture.evaluate(({ sample, station, icon }) => {
    window.runtimeLab.engine.setLabels([icon, { ...station, text: 'محطة A 12' }]);
    return sample();
  });
  expect(narrow.rows.slice(3 * stride)).toEqual(neighbor);
  expectSeparated([narrow.rows.slice(0, 3 * stride), neighbor], 2);

  // The emoji fix the outer ink extents. A second face changes the middle
  // letters while keeping the same advances, quad and texture coordinates.
  const text = '👩‍🚀 Aa1 👩‍🚀';
  const regular = await fixture.evaluate(({ station, sample }, text) => {
    window.runtimeLab.engine.setLabels([{ ...station, text }]);
    return sample(text);
  }, text);
  const bold = await holdFont(page, 'SecondMapFace');
  await bold(true);
  const changed = await fixture.evaluate(({ sample }, text) => sample(text), text);
  expect(changed).toMatchObject({ requests: 1, width: regular.width, rows: regular.rows });
  expect(changed.uploads).toHaveLength(1);
  expect(changed.uploads).not.toEqual(regular.uploads);
  expect(changed.pixels).not.toBe(regular.pixels);

  // The host can reinstall the same loaded face with narrower coverage.
  // Family, order and face identity stay unchanged. Only the pixels differ.
  const limited = await fixture.evaluate(async ({ sample, station }, text) => {
    const face = Array.from(document.fonts).find((face) => face.family === 'SecondMapFace')!;
    document.fonts.delete(face);
    face.unicodeRange = 'U+0042';
    document.fonts.add(face);
    await document.fonts.ready;
    window.runtimeLab.engine.setLabels([{ ...station, text, priority: 3 }]);
    return sample(text);
  }, text);
  expect(limited).toMatchObject({
    width: regular.width,
    rows: regular.rows,
    pixels: regular.pixels,
    uploads: regular.uploads,
  });
  await fixture.dispose();
});

for (const order of ['font first', 'context first', 'failed font'] as const) {
  test('restores only the retained name with a late font, ' + order, async ({ page }) => {
    const failed = order === 'failed font';
    const { fixture, first, map, unrelated } = await setup(page, failed);
    const extension = await fixture.evaluateHandle(async ({ station }) => {
      const { engine, canvas, gl, resetTrace } = window.runtimeLab;
      const extension = gl.getExtension('WEBGL_lose_context')!;
      const lost = new Promise<void>((resolve) =>
        canvas.addEventListener('webglcontextlost', () => resolve(), { once: true }),
      );
      engine.setLabels([station]);
      extension.loseContext();
      await lost;
      resetTrace();
      return extension;
    });
    const contextFirst = order === 'context first';
    if (!contextFirst) {
      await map();
      expect(await page.evaluate(() => window.runtimeLab.trace.requests)).toBe(0);
    }
    await extension.evaluate((ext) => ext.restoreContext());
    await extension.dispose();
    await startFrames(page, first.frameId);
    const restored = await fixture.evaluate(({ sample }) => sample());
    expect(restored).toMatchObject({ frameId: first.frameId + 1, idle: true, loading: true });
    expect(restored.rows).toHaveLength(3 * stride);
    expect(restored.uploads).toHaveLength(1);
    expect(restored.rows.slice(0, stride)).toEqual(first.rows.slice(0, stride));
    if (contextFirst || failed) {
      expect(restored.uploads[0]).toBe(first.uploads[0]);
    } else {
      expect(first.uploads).not.toContain(restored.uploads[0]);
    }

    if (contextFirst) {
      await map();
    }
    const current = await fixture.evaluate(({ sample }) => sample());
    expect(current).toMatchObject({
      frameId: restored.frameId + Number(contextFirst),
      requests: Number(contextFirst),
      idle: true,
      loading: true,
    });
    const active = contextFirst ? current : restored;
    expect(active.rows).toHaveLength(3 * stride);
    expect(active.uploads).toHaveLength(1);
    if (!failed) {
      expect(active.width).toBeGreaterThan(first.width + 20);
      expect(first.uploads).not.toContain(active.uploads[0]);
    }

    const repeated = await fixture.evaluate(({ sample }) => {
      const { engine } = window.runtimeLab;
      engine.panBy(1, 0);
      const shifted = sample();
      engine.panBy(-1, 0);
      return { shifted, back: sample() };
    });
    expect(repeated.shifted.rows).toHaveLength(3 * stride);
    expect(repeated.shifted.uploads).toEqual([]);
    expect(repeated.back).toMatchObject({ rows: active.rows, uploads: [], pixels: active.pixels });

    // Rebuild from scratch with the settled font and the surviving name
    // alone. Compare both the actual upload and the final composited image.
    const reference = await fixture.evaluate(({ sample, station }) => {
      const { engine, step, resetTrace } = window.runtimeLab;
      engine.setLabels([]);
      step();
      resetTrace();
      engine.setLabels([station]);
      return sample();
    });
    expect(active).toMatchObject({ pixels: reference.pixels, uploads: reference.uploads });
    await unrelated(true);
    expect(await fixture.evaluate(({ sample }) => sample())).toMatchObject({
      frameId: reference.frameId,
      requests: 0,
      uploads: [],
      idle: true,
      loading: false,
    });
    await fixture.dispose();
  });
}

test('keeps fallback pixels on font error when the unrelated face settles first', async ({
  page,
}) => {
  const { fixture, first, map, unrelated } = await setup(page, true);
  await unrelated();
  expect(await fixture.evaluate(({ sample }) => sample())).toMatchObject({
    frameId: first.frameId,
    requests: 0,
    uploads: [],
    loading: true,
  });
  await map(true);
  expect(await fixture.evaluate(({ sample }) => sample())).toMatchObject({
    frameId: first.frameId + 1,
    requests: 1,
    uploads: [],
    idle: true,
    loading: false,
    pixels: first.pixels,
    rows: first.rows,
  });
  await fixture.dispose();
});

for (const action of ['clear', 'replace', 'dispose'] as const) {
  test('ignores a pending face after ' + action, async ({ page }) => {
    const { fixture, first, map, unrelated } = await setup(page);
    const frameId = await page.evaluate((action) => {
      const { layout, engine, scene, step, resetTrace } = window.runtimeLab;
      if (action === 'clear') {
        engine.setLabels([]);
      }
      if (action === 'replace') {
        engine.setScene(layout.packScene(scene()));
      }
      if (action === 'dispose') {
        engine.dispose();
      }
      const { frameId } = step();
      resetTrace();
      return frameId;
    }, action);
    await map();
    await unrelated(true);
    expect(await fixture.evaluate(({ sample }) => sample())).toMatchObject({
      frameId,
      requests: 0,
      rows: [],
      uploads: [],
    });
    if (action !== 'dispose') {
      // A quiet font change must still invalidate the old metrics for later use.
      const fresh = await fixture.evaluate(({ station, sample }) => {
        window.runtimeLab.engine.setLabels([station]);
        return sample();
      });
      expect(fresh.rows[stride + 2]).toBeGreaterThan(first.rows[stride + 2]! + 20);
      expect(fresh.uploads).toHaveLength(1);
      expect(first.uploads).not.toContain(fresh.uploads[0]);
    }
    await fixture.dispose();
  });
}

for (const state of ['visible', 'hidden', 'revoked'] as const) {
  test('settles a delayed map face with packet labels ' + state, async ({ page }) => {
    const names = { n14: 'محطة Central ABC 12', n13: '👩‍🚀' };
    await openTrace(page, { initial: namedMap(names), labelsVisible: false });
    const finish = await holdFont(page, 'MapFace');
    const before = await page.evaluate((rowSize) => {
      const { canvas, engine, trace, resetTrace, step } = window.runtimeLab;
      canvas.parentElement!.style.fontFamily = 'MapFace, Inter, "Segoe UI", system-ui, sans-serif';
      function space(distance: number) {
        const zoom = distance / 2;
        engine.flyTo({ centerU: 6.5, centerV: 3.5 - 188 / zoom, zoom }, 0);
      }
      engine.setLabelsVisible(true);
      space(160);
      resetTrace();
      step();
      const together = trace.labelDraws[0]!.rows;
      const distance = (together[rowSize + 2]! + together[4 * rowSize + 2]!) / 2 + 8;
      space(distance);
      resetTrace();
      step();
      return { distance, rows: trace.labelDraws[0]!.rows };
    }, stride);
    expect(before.rows).toHaveLength(6 * stride);
    expect(before.rows[0]! + 4).toBeCloseTo(320 + before.distance / 2, 3);
    const id = await page.evaluate((state) => {
      const { engine, step, resetTrace } = window.runtimeLab;
      if (state === 'hidden') {
        engine.setLabelsVisible(false);
      }
      if (state === 'revoked') {
        engine.setScene(null);
      }
      const id = step().frameId;
      resetTrace();
      return id;
    }, state);
    await finish(true);
    const after = await page.evaluate((state) => {
      const { engine, step, trace } = window.runtimeLab;
      const first = step();
      const quiet = { id: first.frameId, requests: trace.requests, uploads: trace.labelUploads };
      if (state === 'hidden') {
        engine.setLabelsVisible(true);
      }
      const next = step();
      return {
        quiet,
        id: next.frameId,
        draws: trace.labelDraws.map((d) => d.rows),
        uploads: trace.labelUploads,
        geometry: next.chunkUploads,
        idle: next.idle,
      };
    }, state);
    if (state !== 'visible') {
      expect(after.quiet).toEqual({ id, requests: 0, uploads: 0 });
    }
    if (state === 'revoked') {
      expect(after.draws).toEqual([]);
      expect(after.id).toBe(id);
    } else {
      expect(after).toMatchObject({ idle: true, geometry: 0, id: id + 1, uploads: 1 });
      expect(after.draws).toHaveLength(1);
      const [rows] = after.draws;
      expect(rows).toHaveLength(3 * stride);
      expect(rows!.slice(0, stride)).toEqual(before.rows.slice(0, stride));
      expect(rows![stride + 2]).toBeGreaterThan(before.rows[stride + 2]! + 20);
    }
  });
}

test('updates a hidden dictionary silently and measures only the active name on return', async ({
  page,
}) => {
  const { fixture, first, map, unrelated } = await setup(page);
  const hidden = await fixture.evaluate(({ station, sample }) => {
    const { engine } = window.runtimeLab;
    engine.setLabelsVisible(false);
    const before = sample();
    engine.setLabels([{ ...station, priority: 5 }]);
    return { before, after: sample() };
  });
  expect(hidden.after).toMatchObject({
    frameId: hidden.before.frameId,
    requests: 0,
    uploads: [],
    rows: [],
  });
  await map();
  await unrelated(true);
  const shown = await fixture.evaluate(({ sample }) => {
    const silent = sample();
    window.runtimeLab.engine.setLabelsVisible(true);
    return { silent, next: sample() };
  });
  expect(shown.silent).toMatchObject({ frameId: hidden.before.frameId, requests: 0, rows: [] });
  expect(shown.next.frameId).toBe(hidden.before.frameId + 1);
  expect(shown.next.rows).toHaveLength(3 * stride);
  expect(shown.next.rows[stride + 2]).toBeGreaterThan(first.rows[stride + 2]! + 20);
  await fixture.dispose();
});
