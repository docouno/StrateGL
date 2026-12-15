import { expect, test, type Page } from '@playwright/test';
import type { CssRect, SpecimenPreview } from 'strategl';
import { rendered, runtimePage } from './runtime-fixture.js';

test('resolves copied preview inputs against the pack active at publication', async ({ page }) => {
  await runtimePage(page);
  const firstFrame = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    const original = lab.pack();
    const assembly = 'replacement';
    const nextPack = {
      ...original,
      assemblies: original.assemblies.map((entry) => ({ ...entry, id: assembly })),
      node: { ...original.node, assembly },
      landmarkFallback: { ...original.landmarkFallback, assembly },
    };
    const first = new Promise<number>((resolve) => {
      lab.mount({
        scene: lab.layout.packScene(lab.scene()),
        worldPack: original,
        onFrame: resolve,
      });
    });
    const previous = await first;
    const originalId = lab.engine.specimens[0]!.id;
    try {
      lab.engine.setPreviews([
        {
          key: 'preview',
          specimenId: originalId,
          mode: 'isometric',
          get rectCss() {
            lab.engine.setWorldPack(nextPack);
            return { x: 10, y: 10, width: 120, height: 110 };
          },
        },
      ]);
      return { previous, rejected: false };
    } catch (error) {
      return {
        previous,
        rejected: error instanceof RangeError && error.message.includes('Unknown preview specimen'),
      };
    }
  });
  expect(firstFrame.rejected).toBe(true);
  await rendered(page, firstFrame.previous);
  expect(await page.evaluate(() => window.runtimeLab.engine.getStats())).toMatchObject({
    state: 'ready',
    previewChunkUploads: 0,
  });
});

const twelveWindows = Array.from({ length: 12 }, (_, index) => ({
  x: 290 + (index % 4) * 86,
  y: 30 + Math.floor(index / 4) * 114,
  width: 76,
  height: 100,
}));

test('uploads a queued preview on the first visible frame after a resize', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.mount({ scene: lab.layout.packScene(lab.scene()) });
  });
  await rendered(page);
  const hidden = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    const { engine, host } = lab;
    const before = engine.getStats().frameId;
    lab.resetTrace();
    await new Promise<void>((done) => {
      setTimeout(() => {
        engine.setPreviews([
          {
            key: 'preview',
            specimenId: engine.specimens[0]!.id,
            mode: 'isometric',
            rectCss: { x: 10, y: 10, width: 120, height: 110 },
          },
        ]);
        Object.assign(host.style, { display: 'none', width: '200px', height: '180px' });
        done();
      });
    });
    await lab.ticks(4);
    const frameId = engine.getStats().frameId;
    const resolves = lab.trace.resolves;
    host.style.removeProperty('display');
    return { before, frameId, resolves };
  });
  expect(hidden).toEqual({ before: hidden.frameId, frameId: hidden.frameId, resolves: 0 });
  await rendered(page, hidden.frameId);
  const shown = await page.evaluate(() => {
    const { gl, engine } = window.runtimeLab;
    return {
      size: [gl.drawingBufferWidth, gl.drawingBufferHeight],
      uploads: engine.getStats().previewChunkUploads,
    };
  });
  expect(shown).toEqual({ size: [200, 180], uploads: 1 });
});

test('composites twelve distinct specimens in one resolve and retains them across a clip or palette change', async ({
  page,
}) => {
  await runtimePage(page);
  await page.evaluate((rectangles) => {
    const lab = window.runtimeLab;
    const fixture = lab.pack();
    const assembly = fixture.assemblies[0]!;
    const variant = assembly.variants[0]!;
    const worldPack = {
      ...fixture,
      assemblies: [
        {
          ...assembly,
          variants: [
            {
              ...variant,
              sizes: Array.from({ length: 6 }, (_value, index) => ({
                ...variant.sizes[0]!,
                footprint: [index + 1, 1] as const,
              })),
            },
          ],
        },
      ],
    };
    const engine = lab.mount({
      scene: lab.layout.packScene(lab.scene()),
      worldPack,
      viewMode: 'plan',
    });
    const windows = engine.specimens.map(({ id }, index): SpecimenPreview => ({
      key: String(index),
      specimenId: id,
      rectCss: rectangles[index]!,
      mode: index % 2 === 0 ? 'plan' : 'isometric',
      theme: 'light',
      monochrome: index % 3 === 1,
      lit: false,
    }));
    engine.setPreviews(windows);
  }, twelveWindows);
  await rendered(page);
  const initial = await page.evaluate((rectangles) => {
    const lab = window.runtimeLab;
    const engine = lab.engine;
    return {
      stats: engine.getStats(),
      uniqueIds: new Set(engine.specimens.map(({ id }) => id)).size,
      contexts: lab.contexts.size,
      resolves: lab.trace.resolves,
      main: lab.pixel(160, 100),
      cards: rectangles.map(({ x, y, width, height }) => ({
        background: lab.pixel(x + 1, y + 1),
        model: lab.area(x + width / 2 - 5, y + height / 2 - 6, 10, 36),
      })),
    };
  }, twelveWindows);
  expect(initial.uniqueIds).toBe(12);
  expect(initial.contexts).toBe(1);
  expect(initial.resolves).toBe(1);
  expect(initial.stats.previewChunkUploads).toBe(12);
  expect(initial.stats.chunkUploads).toBeGreaterThan(0);
  for (const { background, model } of initial.cards) {
    expect(model.some((channel, index) => channel !== background[index % 4])).toBe(true);
  }

  await page.evaluate((rectangles) => {
    const { engine, resetTrace } = window.runtimeLab;
    const first = rectangles[0]!;
    const windows = engine.specimens.map(({ id }, index): SpecimenPreview => ({
      key: String(index),
      specimenId: id,
      rectCss: rectangles[index]!,
      mode: index % 2 === 0 ? 'plan' : 'isometric',
      theme: 'light',
      monochrome: index % 3 === 1,
      lit: index === 0,
      ...(index === 0 ? { clipCss: { ...first, width: 0.75 * first.width } } : {}),
    }));
    resetTrace();
    engine.setPreviews(windows);
    // Mutating caller-owned rectangles after installation cannot change the drawing.
    rectangles[1]!.x = -10_000;
  }, twelveWindows);
  await rendered(page, initial.stats.frameId);
  const revised = await page.evaluate((rectangles) => {
    const lab = window.runtimeLab;
    const stats = lab.engine.getStats();
    const first = rectangles[0]!;
    return {
      stats,
      main: lab.pixel(160, 100),
      clippedAway: lab.pixel(first.x + first.width - 3, first.y + 3),
      retained: lab.pixel(first.x + 3, first.y + 3),
      resolves: lab.trace.resolves,
      writes: lab.trace.writes,
      cards: rectangles.map(({ x, y, width, height }) =>
        lab.area(x + width / 2 - 5, y + height / 2 - 6, 10, 36),
      ),
    };
  }, twelveWindows);
  expect(revised.main).toEqual(initial.main);
  expect(revised.retained).toEqual(initial.cards[0]!.background);
  expect(revised.clippedAway).not.toEqual(revised.retained);
  expect(revised.cards[0]).not.toEqual(initial.cards[0]!.model);
  expect(revised.cards.slice(1)).toEqual(initial.cards.slice(1).map(({ model }) => model));
  expect(revised.resolves).toBe(1);
  expect(revised.stats.chunkUploads).toBe(0);
  expect(revised.stats.previewChunkUploads).toBe(0);
  expect(revised.stats.attributeUploadBytes).toBeGreaterThan(0);
  expect(revised.writes.every(({ method }) => method === 'bufferSubData')).toBe(true);
  expect(revised.writes.reduce((bytes, write) => bytes + write.bytes, 0)).toBe(
    revised.stats.attributeUploadBytes,
  );

  const rejected = await page.evaluate(async () => {
    const { engine, resetTrace, ticks, trace } = window.runtimeLab;
    const specimenId = engine.specimens[0]!.id;
    const view = {
      key: 'valid',
      specimenId,
      mode: 'plan',
      rectCss: { x: 0, y: 0, width: 20, height: 20 },
    } as const;
    const bad = [
      view,
      { ...view, specimenId: 'missing' },
      { ...view, rectCss: { ...view.rectCss, width: -1 } },
    ];
    resetTrace();
    const errors = bad.map((second) => {
      try {
        engine.setPreviews([view, { ...second, key: second === view ? view.key : 'other' }]);
        return false;
      } catch (error) {
        return error instanceof RangeError;
      }
    });
    await ticks(8);
    for (let i = 0; i < 10; i++) {
      engine.getStats();
    }
    return {
      errors,
      stats: engine.getStats(),
      requests: trace.requests,
      draws: trace.draws,
      writes: trace.writes.length,
    };
  });
  expect(rejected.errors).toEqual([true, true, true]);
  expect(rejected.stats).toEqual(revised.stats);
  expect(rejected.stats.idle).toBe(true);
  expect(rejected.requests).toBe(0);
  expect(rejected.draws).toBe(0);
  expect(rejected.writes).toBe(0);

  await page.evaluate(() => window.runtimeLab.engine.setTheme('light', true));
  await rendered(page, revised.stats.frameId);
  const recolored = await page.evaluate((rectangles) => {
    const lab = window.runtimeLab;
    return {
      main: lab.pixel(160, 100),
      writes: lab.trace.writes.length,
      cards: rectangles.map(({ x, y, width, height }) =>
        lab.area(x + width / 2 - 5, y + height / 2 - 6, 10, 36),
      ),
    };
  }, twelveWindows);
  expect(recolored.main).not.toEqual(revised.main);
  expect(recolored.cards).toEqual(revised.cards);
  expect(recolored.writes).toBe(0);
});

async function densityControl(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  return async (deviceScaleFactor: number) => {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 810,
      height: 540,
      mobile: false,
      deviceScaleFactor,
    });
    // CDP changes the DPR value without scheduling media-query notifications.
    // Emulating an unrelated media feature lets Chromium deliver the real events.
    await page.emulateMedia({ colorScheme: deviceScaleFactor === 2 ? 'dark' : 'light' });
  };
}

test('reclips an offset specimen at DPR 1, 2 and 1 while retaining its CSS framing', async ({
  page,
}) => {
  await runtimePage(page);
  const density = await densityControl(page);
  await density(1);
  await page.evaluate(() => {
    const { layout, mount, scene, pack } = window.runtimeLab;
    const engine = mount({ scene: layout.packScene(scene()), worldPack: pack(), viewMode: 'plan' });
    engine.setPreviews([
      {
        key: 'card',
        specimenId: engine.specimens[0]!.id,
        rectCss: { x: 300.25, y: 40.25, width: 160.5, height: 120.5 },
        clipCss: { x: 360.4, y: 42.4, width: 80.25, height: 108.25 },
        mode: 'plan',
        theme: 'light',
      },
    ]);
  });
  await rendered(page);
  const sample = () =>
    page.evaluate(() => {
      const { engine, canvas, gl, pixel, trace } = window.runtimeLab;
      return {
        ratio: window.devicePixelRatio,
        viewport: [window.innerWidth, window.innerHeight],
        buffer: [gl.drawingBufferWidth, gl.drawingBufferHeight],
        css: [canvas.getBoundingClientRect().width, canvas.getBoundingClientRect().height],
        stats: engine.getStats(),
        outside: pixel(356, 80),
        inside: pixel(365, 45),
        specimen: pixel(385, 98),
        control: pixel(280, 80),
        writes: trace.writes.length,
      };
    });
  const one = await sample();
  expect(one.ratio).toBe(1);
  expect(one.outside).toEqual(one.control);
  expect(one.inside).not.toEqual(one.outside);
  expect(one.specimen).not.toEqual(one.inside);
  let frameId = one.stats.frameId;
  const point = await page.evaluate(() =>
    window.runtimeLab.engine.project(1.5, 1.5, 0, { x: 0, y: 0 }),
  );
  for (const ratio of [2, 1]) {
    await page.evaluate(() => window.runtimeLab.resetTrace());
    await density(ratio);
    await rendered(page, frameId);
    const next = await sample();
    expect(next.ratio).toBe(ratio);
    expect(next.stats.dpr).toBe(ratio);
    expect(next.buffer).toEqual(one.buffer.map((edge) => edge * ratio));
    expect(next.viewport).toEqual(one.viewport);
    expect(next.css).toEqual(one.css);
    expect(next.stats.visibleInstances).toBe(one.stats.visibleInstances);
    expect(next.stats.detail).toBe(one.stats.detail);
    expect(next.stats.chunkUploads).toBe(0);
    expect(next.stats.previewChunkUploads).toBe(0);
    expect(next.writes).toBe(0);
    expect(next.outside).toEqual(one.outside);
    expect(next.inside).toEqual(one.inside);
    expect(next.specimen).toEqual(one.specimen);
    await page.mouse.move(point.x, point.y);
    await expect
      .poll(() => page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId))
      .toBe('test-0');
    await page.mouse.move(8, 8);
    await expect
      .poll(() => page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId))
      .toBeNull();
    await expect
      .poll(() => page.evaluate(() => window.runtimeLab.engine.getStats().idle))
      .toBe(true);
    frameId = (await sample()).stats.frameId;
  }
});

const sliver = { x: 99.99, y: 90, width: 0.31, height: 20 };

async function fractionalPreview(page: Page) {
  await runtimePage(page);
  const density = await densityControl(page);
  await density(1);
  const snapshot = await page.evaluateHandle(() => {
    const { api, layout, scene, mount } = window.runtimeLab;
    const snapshot = layout.packScene(scene());
    const engine = mount({
      scene: snapshot,
      viewMode: 'plan',
      lod: { maxInstances: 1_000 },
      worldPack: {
        ...api.Prisms,
        assemblies: api.Prisms.assemblies.map((assembly) => ({
          ...assembly,
          variants: assembly.variants.map((variant) => ({
            ...variant,
            sizes: variant.sizes.map((size) => ({ ...size, ports: [] })),
          })),
        })),
      },
    });
    // Two objects centered at (100, 100) and (320, 100).
    engine.flyTo({ centerU: 3.5, centerV: 2.5, zoom: 110 }, 0);
    return snapshot;
  });
  await rendered(page);
  async function sample() {
    return page.evaluate(() => {
      const { engine, submissions, trace } = window.runtimeLab;
      const { dpr, detail, visibleInstances, submittedInstances, frameId } = engine.getStats();
      return {
        frameId,
        dpr,
        detail,
        visibleInstances,
        submittedInstances,
        actual: submissions.at(-1)!.instances,
        labels: trace.labelDraws.map(({ instances }) => instances),
        hover: engine.interaction.hoveredId,
        selection: engine.interaction.selection,
      };
    });
  }
  const baseline = await sample();
  expect(baseline).toMatchObject({
    detail: 'full',
    visibleInstances: 2,
    actual: baseline.submittedInstances,
  });
  const maxInstances = baseline.submittedInstances + 4;
  await snapshot.evaluate((scene, maxInstances) => {
    const { engine } = window.runtimeLab;
    engine.setScene(scene, { lod: { maxInstances } });
  }, maxInstances);
  await rendered(page, baseline.frameId);
  await snapshot.dispose();
  await page.mouse.move(100, 100);
  await expect.poll(async () => (await sample()).hover).toBe('test-0');
  return {
    maxInstances,
    sample,
    async changeDpr(this: void, dpr: number) {
      const previous = await page.evaluate(() => {
        window.runtimeLab.resetTrace();
        return window.runtimeLab.engine.getStats().frameId;
      });
      await density(dpr);
      await rendered(page, previous);
      return sample();
    },
    async clip(this: void, ...rects: CssRect[]) {
      const previous = await page.evaluate((rects) => {
        const { engine, resetTrace } = window.runtimeLab;
        resetTrace();
        engine.setPreviews(
          rects.map((clipCss, i) => ({
            key: String(i),
            specimenId: engine.specimens[0]!.id,
            mode: 'plan',
            theme: 'light',
            clipCss,
            rectCss: { x: clipCss.x > 200 ? 270 : 50, y: 50, width: 100, height: 100 },
          })),
        );
        return engine.getStats().frameId;
      }, rects);
      await rendered(page, previous);
      return sample();
    },
  };
}

test('uses half-open CSS masks for taps even when the preview raster is empty', async ({
  page,
}) => {
  const { clip, sample, changeDpr } = await fractionalPreview(page);
  for (const labelled of [false, true]) {
    if (labelled) {
      await page.evaluate(() =>
        window.runtimeLab.engine.setLabels([
          { kind: 'node', id: 'test-1', text: 'AB', priority: 1 },
        ]),
      );
    }
    let frame = await clip(sliver);
    for (const dpr of [1, 2, 1]) {
      if (frame.dpr !== dpr) {
        frame = await changeDpr(dpr);
      }
      expect(frame).toMatchObject({ dpr, hover: null, labels: labelled ? [4] : [] });
      await page.mouse.down();
      await page.mouse.up();
      expect(await sample()).toMatchObject({ hover: null, selection: [] });
    }
  }
  const corner = { x: 100, y: 100, width: 10, height: 10 };
  const overlap = { ...corner, x: 105 };
  expect((await clip(corner, overlap)).hover).toBeNull();
  expect((await clip(overlap, corner)).hover).toBeNull();
  expect((await clip({ ...corner, x: 90 })).hover).toBe('test-0');
  expect((await clip({ ...corner, y: 90 })).hover).toBe('test-0');
  await clip();
  await page.mouse.down();
  await page.mouse.up();
  expect((await sample()).selection).toEqual(['test-0']);
});

test('charges exactly one of hover and AB against the last four rows at either DPR', async ({
  page,
}) => {
  const { clip, changeDpr, maxInstances } = await fractionalPreview(page);
  await page.evaluate(() =>
    window.runtimeLab.engine.setLabels([{ kind: 'node', id: 'test-1', text: 'AB', priority: 1 }]),
  );
  const shown = {
    detail: 'full',
    visibleInstances: 2,
    hover: null,
    labels: [4],
    submittedInstances: maxInstances,
  };
  let frame = await clip(sliver);
  for (const dpr of [1, 2, 1]) {
    if (frame.dpr !== dpr) {
      frame = await changeDpr(dpr);
    }
    expect(frame).toMatchObject({ ...shown, dpr });
    // Only at DPR 2 does the clip cover a physical column in the preview pass.
    if (dpr === 2) {
      expect(frame.actual).toBeGreaterThan(maxInstances);
    } else {
      expect(frame.actual).toBe(maxInstances);
    }
    const hover = { ...shown, labels: [], hover: 'test-0', actual: maxInstances };
    expect(await clip({ ...sliver, width: 0 })).toMatchObject(hover);
    expect(await clip()).toMatchObject(hover);
    // Block the A on both sides of the second anchor, leaving the anchor itself clear.
    expect(await clip(sliver, { ...sliver, x: 313.99, y: 55, height: 90 })).toMatchObject({
      ...shown,
      labels: [],
      submittedInstances: maxInstances - 4,
    });
    frame = await clip(sliver);
    expect(frame).toMatchObject(shown);
  }
});

test('clears depth where overlapping windows are redrawn in painter order', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const { mount, layout, scene, pack } = window.runtimeLab;
    const engine = mount({ scene: layout.packScene(scene()), worldPack: pack() });
    const specimenId = engine.specimens[0]!.id;
    const rectCss = { x: 290, y: 70, width: 140, height: 140 };
    engine.setPreviews([
      { key: 'first', specimenId, rectCss, mode: 'plan', theme: 'dark', lit: true },
      {
        key: 'second',
        specimenId,
        rectCss,
        clipCss: { ...rectCss, x: 360, width: 70 },
        mode: 'plan',
        theme: 'light',
      },
    ]);
  });
  await rendered(page);
  const found = await page.evaluate(() => {
    const { pixel, gl, engine } = window.runtimeLab;
    const before = engine.getStats().frameId;
    const colors = {
      first: pixel(354, 140),
      second: pixel(365, 140),
      firstBg: pixel(292, 72),
      secondBg: pixel(428, 72),
    };
    const specimenId = engine.specimens[0]!.id;
    engine.setPreviews([
      {
        key: 'second',
        specimenId,
        rectCss: { x: 290, y: 70, width: 140, height: 140 },
        mode: 'plan',
        theme: 'light',
      },
    ]);
    return { before, colors, error: gl.getError() };
  });
  await rendered(page, found.before);
  const unobstructed = await page.evaluate(() => window.runtimeLab.pixel(365, 140));
  expect(found.error).toBe(0);
  expect(found.colors.firstBg).not.toEqual(found.colors.secondBg);
  expect(found.colors.first).not.toEqual(found.colors.firstBg);
  expect(found.colors.second).not.toEqual(found.colors.secondBg);
  expect(found.colors.second).not.toEqual(found.colors.first);
  expect(found.colors.second).toEqual(unobstructed);
});

test('frames authored specimen heights that round up in the volume recipe', async ({ page }) => {
  await runtimePage(page);
  const views = await page.evaluate(() => {
    const lab = window.runtimeLab;
    const fixture = lab.pack();
    const assembly = fixture.assemblies[0]!;
    const variant = assembly.variants[0]!;
    const worldPack = {
      ...fixture,
      assemblies: [
        {
          ...assembly,
          variants: [
            { ...variant, sizes: variant.sizes.map((size) => ({ ...size, heightEnvelope: 8.1 })) },
          ],
        },
      ],
    };
    const engine = lab.mount({ worldPack, scene: lab.layout.packScene(lab.scene()) });
    const specimen = engine.specimens.find(({ stage }) => stage === 'tower')!;
    const views = (['plan', 'isometric'] as const).map((mode, index): SpecimenPreview => ({
      key: mode,
      specimenId: specimen.id,
      rectCss: { x: 290 + 150 * index, y: 80, width: 140, height: 170 },
      mode,
      theme: 'light',
    }));
    engine.setPreviews(views);
    return views;
  });
  await rendered(page);

  const sample = () =>
    page.evaluate(() => {
      const { engine, pixel, area } = window.runtimeLab;
      return {
        stats: engine.getStats(),
        backgrounds: [pixel(292, 82), pixel(442, 82)],
        models: [area(348, 137, 24, 55), area(498, 137, 24, 55)],
      };
    });
  const before = await sample();
  expect(before.stats.previewChunkUploads).toBe(2);
  for (const [index, model] of before.models.entries()) {
    expect(model.some((channel, i) => channel !== before.backgrounds[index]![i % 4])).toBe(true);
  }

  await page.evaluate((views) => {
    const { engine } = window.runtimeLab;
    const valid = views[0]!;
    try {
      engine.setPreviews([
        { ...valid, theme: 'dark', lit: true },
        { ...views[1]!, specimenId: 'missing' },
      ]);
      throw new Error('Expected the invalid preview batch to throw');
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
    }
    engine.panBy(1, 0);
  }, views);
  await rendered(page, before.stats.frameId);
  const after = await sample();
  expect(after.stats.previewChunkUploads).toBe(0);
  expect(after.stats.attributeUploadBytes).toBe(0);
  expect(after.backgrounds).toEqual(before.backgrounds);
  expect(after.models).toEqual(before.models);
});

test('shows physical rings and independent diagnostics in both projection modes', async ({
  page,
}) => {
  await runtimePage(page);
  const setup = await page.evaluate(() => {
    const { api, mount, layout, scene, pack } = window.runtimeLab;
    const fixture = pack();
    const radius = 0.18;
    const worldPack = {
      ...fixture,
      field: { ...fixture.field, contact: { widthCss: 1.5, radiusWorld: radius } },
    };
    const engine = mount({ worldPack, scene: layout.packScene(scene()) });
    const specimen = engine.specimens[0]!;
    const windows = (['plan', 'isometric'] as const).map((mode, index): SpecimenPreview => ({
      key: mode,
      specimenId: specimen.id,
      rectCss: { x: 20 + 270 * index, y: 35, width: 240, height: 200 },
      mode,
    }));
    engine.setPreviews(windows);
    const { u, v, z } = specimen.ports[0]!;
    const points = windows.map(({ mode, rectCss }) => {
      const camera = api.createViewportCamera({
        mode,
        widthCss: rectCss.width,
        heightCss: rectCss.height,
      });
      camera.fitBounds(
        { minU: 0, minV: 0, minZ: 0, maxU: 1, maxV: 1, maxHeightZ: 3 },
        { paddingCss: 10, durationMs: 0 },
      );
      const screen = (x: number, y: number, z: number) => {
        const projected = camera.project(x, y, z, { x: 0, y: 0 });
        return { x: Math.floor(projected.x + rectCss.x), y: Math.floor(projected.y + rectCss.y) };
      };
      return {
        foot: screen(1.13, 0.5, 0),
        outline: screen(1, 0.75, 0),
        ring: screen(u, v + radius, z),
        port: screen(u, v, z),
        origin: screen(-0.15, 0, 0),
      };
    });
    return points;
  });
  await rendered(page);
  const sample = () =>
    page.evaluate((points) => {
      const lab = window.runtimeLab;
      return {
        stamp: lab.engine.getStats().frameId,
        samples: points.map(({ foot, outline, ring, port, origin }) => ({
          foot: lab.area(foot.x - 1, foot.y - 1, 3, 3),
          outline: lab.area(outline.x - 1, outline.y - 1, 3, 3),
          ring: lab.area(ring.x - 1, ring.y - 1, 3, 3),
          port: lab.area(port.x - 1, port.y - 1, 3, 3),
          origin: lab.area(origin.x - 1, origin.y - 1, 3, 3),
        })),
      };
    }, setup);
  const baseline = await sample();
  for (const specimen of baseline.samples) {
    expect(new Set(specimen.ring).size).toBeGreaterThan(4);
    expect(new Set(specimen.outline).size).toBeGreaterThan(4);
  }
  let stamp = baseline.stamp;
  for (const [flag, region] of [
    ['footprint', 'foot'],
    ['ports', 'port'],
    ['origin', 'origin'],
  ] as const) {
    await page.evaluate((flag) => window.runtimeLab.engine.setDebug({ [flag]: true }), flag);
    await rendered(page, stamp);
    const enabled = await sample();
    stamp = enabled.stamp;
    for (const [index, found] of enabled.samples.entries()) {
      const original = baseline.samples[index]!;
      expect(found[region]).not.toEqual(original[region]);
      for (const control of Object.keys(found) as (keyof typeof found)[]) {
        if (control !== region) {
          expect(found[control]).toEqual(original[control]);
        }
      }
    }
  }
  await page.evaluate(() => window.runtimeLab.engine.setDebug({}));
  await rendered(page, stamp);
  const reset = await sample();
  expect(reset.samples).toEqual(baseline.samples);

  await page.evaluate(() => {
    const { engine, pack } = window.runtimeLab;
    const fixture = pack();
    const assembly = fixture.assemblies[0]!;
    const variant = assembly.variants[0]!;
    engine.setWorldPack({
      ...fixture,
      field: { ...fixture.field, contact: { widthCss: 1.5, radiusWorld: 0.18 } },
      assemblies: [
        {
          ...assembly,
          variants: [{ ...variant, sizes: variant.sizes.map((size) => ({ ...size, ports: [] })) }],
        },
      ],
    });
    const specimenId = engine.specimens[0]!.id;
    engine.setPreviews(
      (['plan', 'isometric'] as const).map((mode, index) => ({
        key: mode,
        specimenId,
        rectCss: { x: 20 + 270 * index, y: 35, width: 240, height: 200 },
        mode,
      })),
    );
  });
  await rendered(page, reset.stamp);
  const withoutPorts = await sample();
  expect(withoutPorts.samples.map(({ ring }) => ring)).not.toEqual(
    baseline.samples.map(({ ring }) => ring),
  );
  await page.evaluate(() => window.runtimeLab.engine.setDebug({ ports: true }));
  await rendered(page, withoutPorts.stamp);
  expect((await sample()).samples).toEqual(withoutPorts.samples);
});

// A neighboring ground page is just beyond the CSS stroke margin. At
// fractional widths the backing size rounds in opposite directions at 1x and 2x.
for (const [mode, height, u, centerU, zoom, maxInstances] of [
  ['plan', 220, 13, 11.37786, 48, 12],
  ['isometric', 480, 12, 9.79087477125514, 96, 13],
] as const) {
  test(`keeps the label budget stable at fractional CSS width in ${mode}`, async ({ page }) => {
    await runtimePage(page);
    const density = await densityControl(page);
    await density(1);
    await page.evaluate(
      ({ mode, height, u, centerU, zoom, maxInstances }) => {
        const { host, layout, mount } = window.runtimeLab;
        host.style.width = '400.25px';
        host.style.height = height + 'px';
        const { scene } = layout.layoutGraph({
          containers: [{ id: 'P', parentId: null }],
          nodes: [{ id: 'N', containerId: 'P' }],
          landmarks: [],
          edges: [],
        });
        const snapshot = layout.packScene({
          ...scene,
          fragments: [{ ...scene.fragments[0]!, u }],
          placements: [{ ...scene.placements[0]!, u: u + 1 }],
        });
        const engine = mount({
          scene: snapshot,
          viewMode: mode,
          theme: 'light',
          lod: { maxInstances },
          labels: [{ kind: 'node', id: 'N', text: 'AB', priority: 1 }],
        });
        engine.flyTo({ centerU, centerV: 1.5, zoom }, 0);
      },
      { mode, height, u, centerU, zoom, maxInstances },
    );
    let last = 0;
    for (const dpr of [1, 2, 1]) {
      if (last) {
        await density(dpr);
      }
      await rendered(page, last);
      const sample = await page.evaluate(() => {
        const { engine, trace, resetTrace, canvas } = window.runtimeLab;
        const { frameId, dpr, detail, visibleInstances, submittedInstances } = engine.getStats();
        const labels = trace.labelDraws.at(-1)?.instances ?? 0;
        resetTrace();
        return {
          frameId,
          dpr,
          width: canvas.width,
          detail,
          visibleInstances,
          submittedInstances,
          labels,
        };
      });
      expect(sample).toMatchObject({
        dpr,
        width: dpr === 1 ? 400 : 801,
        visibleInstances: 1,
        detail: 'coarse',
        submittedInstances: mode === 'plan' ? 9 : 10,
        labels: mode === 'plan' ? 4 : 0,
      });
      last = sample.frameId;
    }
  });
}
