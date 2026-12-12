import { expect, test, type Page } from '@playwright/test';
import type { ViewMode } from 'strategl';
import { runtimePage, startFrames } from './runtime-fixture.js';

async function openScene(page: Page, viewMode: ViewMode = 'plan') {
  await runtimePage(page, { manual: true });
  await page.evaluate((viewMode) => {
    const { mount, layout, scene, pack } = window.runtimeLab;
    const engine = mount({
      scene: layout.packScene(scene()),
      worldPack: pack(),
      lod: { maxInstances: 20 },
      reducedMotion: false,
      viewMode,
    });
    engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: viewMode === 'plan' ? 5 : 9 }, 0);
  }, viewMode);
  await startFrames(page);
}

for (const mode of ['plan', 'isometric'] as const) {
  test('accounts for both views, one highlight and one preview in ' + mode, async ({ page }) => {
    await openScene(page, mode);
    const proof = await page.evaluate(() => {
      const { engine, gl, step, trace, resetTrace, submissions } = window.runtimeLab;
      engine.interaction.select('root');
      engine.setPreviews([
        {
          key: 'preview',
          specimenId: engine.specimens[0]!.id,
          rectCss: { x: 8, y: 8, width: 64, height: 64 },
          mode: 'isometric',
        },
      ]);
      engine.zoomAt(320, 210, 2.2);
      const start = step();
      resetTrace();

      // A clear starts one view. A fullscreen triangle starts either the
      // composite (followed by highlights) or the final canvas resolve.
      const ids = new Map<object, number>();
      function id(resource: object | null) {
        if (!resource) {
          return 0;
        }
        if (!ids.has(resource)) {
          ids.set(resource, ids.size + 1);
        }
        return ids.get(resource)!;
      }
      function target() {
        return id(gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null);
      }
      function attachment(point: number) {
        return id(
          gl.getFramebufferAttachmentParameter(
            gl.FRAMEBUFFER,
            point,
            gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME,
          ) as object | null,
        );
      }
      function begin(mask?: number) {
        const fbo = target();
        return {
          fbo,
          color: fbo && attachment(gl.COLOR_ATTACHMENT0),
          depth: fbo && attachment(gl.DEPTH_ATTACHMENT),
          viewport: [...(gl.getParameter(gl.VIEWPORT) as Int32Array)],
          clipped: gl.isEnabled(gl.SCISSOR_TEST),
          cleared:
            mask === (gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT) &&
            Boolean(gl.getParameter(gl.DEPTH_WRITEMASK)),
          weight:
            gl.isEnabled(gl.BLEND) && mask === undefined
              ? (gl.getParameter(gl.BLEND_COLOR) as Float32Array)[3]
              : null,
          indexed: 0,
          arrays: 0,
        };
      }
      const passes: ReturnType<typeof begin>[] = [];
      const clear = gl.clear.bind(gl);
      gl.clear = (mask) => {
        passes.push(begin(mask));
        clear(mask);
      };
      for (const method of [
        'drawArrays',
        'drawArraysInstanced',
        'drawElementsInstanced',
      ] as const) {
        const draw: unknown = Reflect.get(gl, method);
        if (typeof draw !== 'function') {
          throw new Error('Missing draw method ' + method);
        }
        Object.defineProperty(gl, method, {
          value(...args: number[]) {
            if (method === 'drawArrays') {
              passes.push(begin());
            } else {
              const pass = passes.at(-1)!;
              if (pass.fbo !== target()) {
                throw new Error('Unaccounted framebuffer change');
              }
              if (method === 'drawElementsInstanced') {
                pass.indexed += args[4]!;
              } else {
                pass.arrays += args[3]!;
              }
            }
            Reflect.apply(draw, gl, args);
          },
        });
      }
      function sample(ms: number) {
        const stats = step(ms);
        return { stats, passes: passes.splice(0), actual: submissions.at(-1)!.instances };
      }
      const samples = [sample(45), sample(90)];
      const end = sample(45);
      return { start, samples, end, trace, error: gl.getError() };
    });
    expect(proof.start).toMatchObject({ detail: 'coarse', detailTransition: null });
    expect(proof.error).toBe(0);
    expect(proof.trace.resolves).toBe(3);
    const full = { viewport: [0, 0, 640, 420], clipped: false };
    const screen = { ...full, fbo: 0, cleared: false };
    const card = { viewport: [8, 348, 64, 64], clipped: true, cleared: true };
    for (const [i, { stats, passes, actual }] of proof.samples.entries()) {
      // Both retain the same two IDs and field (one quad, four sides).
      // Full adds two footprints. The selected field has just one contour.
      const a = passes[0]!;
      const b = passes[1]!;
      const weightB = i ? 0.75 : 0.25;
      expect(passes).toMatchObject([
        { ...full, cleared: true, indexed: 2, arrays: 5 },
        { ...full, cleared: true, indexed: 2, arrays: 13 },
        { ...full, fbo: a.fbo, weight: weightB, indexed: 0, arrays: 4 },
        { ...card, fbo: a.fbo },
        screen,
      ]);
      expect(a.fbo).not.toBe(b.fbo);
      expect(a.color).not.toBe(b.color);
      expect(a.depth).toBeGreaterThan(0);
      expect(b.depth).toBe(a.depth);
      expect(stats).toMatchObject({
        detailTransition: {
          weightB,
          active: i ? 'b' : 'a',
          submittedA: i ? 7 : 11,
          submittedB: i ? 19 : 15,
        },
        submittedInstances: 26,
        visibleInstances: 2,
      });
      const preview = passes[3]!;
      expect(preview.indexed).toBeGreaterThan(0);
      expect(actual).toBe(stats.submittedInstances + preview.indexed + preview.arrays);
    }
    expect(proof.end.passes).toMatchObject([{ ...full, cleared: true }, card, screen]);
    expect(proof.end.stats).toMatchObject({
      detail: 'full',
      detailTransition: null,
      submittedInstances: 19,
      idle: true,
    });
  });
}

test('reuses resident pages and one spare color until disposal during a blend', async ({
  page,
}) => {
  await openScene(page);
  const proof = await page.evaluate(async () => {
    const { gl, engine, trace, frames, step, resetTrace, ticks } = window.runtimeLab;
    const created: object[] = [];
    const live = new Set<object>();
    for (const type of ['Texture', 'Framebuffer', 'Renderbuffer'] as const) {
      const create = gl[`create${type}`].bind(gl);
      const remove = gl[`delete${type}`].bind(gl);
      gl[`create${type}`] = () => {
        const item = create();
        created.push(item);
        live.add(item);
        return item;
      };
      gl[`delete${type}`] = (item: object | null) => {
        if (item) {
          live.delete(item);
        }
        remove(item);
      };
    }
    function move(zoom: number) {
      engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom }, 0);
      step();
    }
    engine.interaction.select('root');
    engine.setReducedMotion(true);
    move(11);
    move(5);
    engine.setReducedMotion(false);
    move(11);
    const atZero = created.length;
    step(90);
    step(90);
    const offset = frames.length;
    resetTrace();
    move(5);
    engine.panBy(1, -1);
    step(45);
    step(135);
    move(11);
    engine.panBy(-1, 1);
    const before = step(45);
    const writes = trace.writes.length;
    const draws = trace.draws;
    engine.dispose();
    step(180);
    await ticks(3);
    return {
      atZero,
      created: created.map((item) => item.constructor.name).sort(),
      live: live.size,
      writes,
      frames: frames.slice(offset),
      before,
      after: engine.getStats(),
      extraDraws: trace.draws - draws,
    };
  });
  expect(proof).toMatchObject({
    atZero: 0,
    created: ['WebGLFramebuffer', 'WebGLTexture'],
    live: 0,
    writes: 0,
    extraDraws: 0,
    before: { detailTransition: { weightB: 0.25 } },
    after: { state: 'disposed', frameId: proof.before.frameId },
  });
  expect(proof.frames.filter((frame) => frame.detailTransition)).toHaveLength(2);
  for (const frame of proof.frames) {
    expect(frame).toMatchObject({ chunkUploads: 0, attributeUploadBytes: 0 });
  }
});

test('applies theme and color edits to both sides without restarting motion', async ({ page }) => {
  await openScene(page);
  const proof = await page.evaluate(() => {
    const { engine, step, pixel } = window.runtimeLab;
    function sample(ms: number) {
      const { detailTransition, attributeUploadBytes } = step(ms);
      return {
        weight: detailTransition?.weightB ?? null,
        attributeUploadBytes,
        center: pixel(320, 210),
        background: pixel(1, 1),
      };
    }
    engine.zoomAt(320, 210, 2.2);
    step();
    const before = sample(45);
    engine.patchAttribute('test-0', 'color', '#2030b0');
    engine.setTheme('light');
    return { before, patched: sample(0), later: sample(90), end: sample(45) };
  });
  const { before, patched, later, end } = proof;
  expect([before.weight, patched.weight, later.weight, end.weight]).toEqual([
    0.25,
    0.25,
    0.75,
    null,
  ]);
  expect(before.center).not.toEqual(end.center);
  expect(before.background).not.toEqual(end.background);
  for (const frame of [patched, later]) {
    expect(frame.center).toEqual(end.center);
    expect(frame.background).toEqual(end.background);
  }
  expect(patched.attributeUploadBytes).toBeGreaterThan(0);
  expect(later.attributeUploadBytes).toBe(0);
});

test('rechecks the spare after resizes and discards the pair at zero size', async ({ page }) => {
  await openScene(page);
  const proof = await page.evaluate(async () => {
    const { gl, engine, host, step, ticks } = window.runtimeLab;
    const checks: number[] = [];
    const check = gl.checkFramebufferStatus.bind(gl);
    gl.checkFramebufferStatus = (target) => {
      checks.push(gl.drawingBufferWidth);
      return check(target);
    };
    async function resize(width: number) {
      host.style.width = width + 'px';
      await ticks(3);
      return step();
    }

    engine.zoomAt(320, 210, 2.2);
    step();
    step(45);
    const resized = await resize(500);
    step(135);
    await resize(640);
    await resize(500);
    engine.zoomAt(250, 210, 0.5);
    step();
    const restarted = step(45);
    const hidden = await resize(0);
    const revealed = await resize(500);
    return { checks, resized, restarted, hidden, revealed, error: gl.getError() };
  });
  // Initial B, A+B, two single-view changes, B again at its old size.
  expect(proof.checks).toEqual([640, 500, 500, 640, 500, 500]);
  expect(proof.error).toBe(0);
  expect(proof.resized.detailTransition?.weightB).toBe(0.25);
  expect(proof.restarted.detailTransition?.weightB).toBe(0.25);
  expect(proof.hidden.frameId).toBe(proof.restarted.frameId);
  expect(proof.revealed).toMatchObject({ detail: 'coarse', detailTransition: null, idle: true });
});

test('updates both drawing targets when DPR changes during a blend', async ({ page }) => {
  await openScene(page);
  await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    engine.zoomAt(320, 210, 2.2);
    step();
    step(45);
  });
  const session = await page.context().newCDPSession(page);
  await session.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 720,
    deviceScaleFactor: 2,
    mobile: false,
  });
  // CDP updates devicePixelRatio without dispatching pending media queries.
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(() => page.evaluate(() => window.runtimeLab.step().dpr)).toBe(2);
  const proof = await page.evaluate(() => {
    const { gl, step } = window.runtimeLab;
    return {
      stats: step(90),
      size: [gl.drawingBufferWidth, gl.drawingBufferHeight],
      error: gl.getError(),
    };
  });
  expect(proof).toMatchObject({
    stats: { detailTransition: { weightB: 0.75 }, submittedInstances: 22 },
    size: [1280, 840],
    error: 0,
  });
});

for (const fault of ['allocation', 'completeness'] as const) {
  test(
    'stops without publishing a partial frame on spare FBO ' + fault + ' failure',
    async ({ page }) => {
      await openScene(page);
      const proof = await page.evaluate((fault) => {
        const { engine, api, gl, step, frames, trace, resetTrace } = window.runtimeLab;
        engine.zoomAt(320, 210, 2.2);
        const before = step();
        resetTrace();
        if (fault === 'allocation') {
          Object.defineProperty(gl, 'createTexture', { value: () => null });
        } else {
          gl.checkFramebufferStatus = () => gl.FRAMEBUFFER_INCOMPLETE_ATTACHMENT;
        }
        step(45);
        const after = step(180);
        return {
          before,
          after,
          code: after.error instanceof api.WebGL2Error ? after.error.code : null,
          callbacks: frames.length,
          resolves: trace.resolves,
          retries: trace.requests,
        };
      }, fault);
      expect(proof).toMatchObject({
        after: {
          state: 'failed',
          frameId: proof.before.frameId,
          submittedInstances: proof.before.submittedInstances,
          detailTransition: null,
        },
        code: 'GPU_RESOURCE_FAILED',
        callbacks: proof.before.frameId,
        resolves: 0,
        retries: 0,
      });
    },
  );
}

test('rejects a loss between views and restores current data into a fresh pair', async ({
  page,
}) => {
  await openScene(page);
  const loss = await page.evaluate(async () => {
    const { canvas, engine, gl, frames, step, ticks, pixel, resetTrace, trace } = window.runtimeLab;
    const { interaction } = engine;
    interaction.setFocus('test-1');
    step();
    const color = pixel(320, 210);
    engine.zoomAt(320, 210, 0.4);
    step();
    const before = step(45);
    // The next frame would hand control to Summary, hiding test-1.
    const extension = gl.getExtension('WEBGL_lose_context')!;
    const lost = new Promise((resolve) =>
      canvas.addEventListener('webglcontextlost', resolve, { once: true }),
    );
    const clear = gl.clear.bind(gl);
    let clears = 0;
    gl.clear = (mask) => {
      if (++clears === 2) {
        gl.clear = clear;
        extension.loseContext();
      } else {
        clear(mask);
      }
    };
    step(90);
    if (clears !== 2) {
      throw new Error('Second target was never reached');
    }
    await lost;
    resetTrace();
    engine.patchAttribute('test-0', 'color', '#2030b0');
    engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 5 }, 0);
    await ticks(2);
    const proof = {
      before,
      color,
      after: step(180),
      callbacks: frames.length,
      focus: interaction.focusedId,
      writes: trace.writes.length,
      requests: trace.requests,
    };
    extension.restoreContext();
    return proof;
  });
  expect(loss.before.detailTransition?.weightB).toBe(0.25);
  expect(loss).toMatchObject({
    after: {
      state: 'lost',
      frameId: loss.before.frameId,
      detailTransition: loss.before.detailTransition,
      visibleInstances: 2,
    },
    callbacks: loss.before.frameId,
    focus: 'test-1',
    writes: 0,
    requests: 0,
  });
  await startFrames(page, loss.before.frameId);
  const proof = await page.evaluate(() => {
    const { engine, pixel, step, gl, contexts } = window.runtimeLab;
    const first = engine.getStats();
    const color = pixel(320, 210);
    let spares = 0;
    const create = gl.createFramebuffer.bind(gl);
    gl.createFramebuffer = () => {
      spares++;
      return create();
    };
    engine.zoomAt(320, 210, 2.2);
    step();
    const mid = step(90);
    const end = step(90);
    return { first, color, mid, end, spares, contexts: contexts.size, error: gl.getError() };
  });
  expect(proof).toMatchObject({
    first: {
      state: 'ready',
      frameId: loss.before.frameId + 1,
      detailTransition: null,
      idle: true,
    },
    mid: { detailTransition: { weightB: 0.5 }, chunkUploads: 0, attributeUploadBytes: 0 },
    end: { detail: 'full', detailTransition: null, idle: true },
    spares: 1,
    contexts: 1,
    error: 0,
  });
  expect(proof.first.chunkUploads).toBeGreaterThan(0);
  expect(loss.color[0]!).toBeGreaterThan(loss.color[2]!);
  expect(proof.color[2]!).toBeGreaterThan(proof.color[0]!);
});

test('keeps a rejected install out of the blend and settles each new installation', async ({
  page,
}) => {
  await openScene(page);
  const proof = await page.evaluate(() => {
    const { engine, layout, pack, scene, step } = window.runtimeLab;
    const next = layout.packScene(scene());
    function change(zoom: number) {
      engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom }, 0);
      step();
      return step(45).detailTransition?.weightB;
    }

    const first = change(11);
    let rejected = false;
    try {
      engine.setScene(next, { lod: { maxInstances: 0 } });
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      rejected = true;
    }
    const continued = step(45).detailTransition?.weightB;
    engine.setWorldPack(pack());
    const installed = step(1);
    const second = change(5);
    engine.setScene(next, { lod: { maxInstances: 20 } });
    const replaced = step(1);
    const third = change(20);
    engine.setViewMode('isometric');
    const projected = step(1);
    return { rejected, continued, weights: [first, second, third], installed, replaced, projected };
  });
  const single = { detailTransition: null, idle: true };
  expect(proof).toMatchObject({
    rejected: true,
    continued: 0.5,
    weights: [0.25, 0.25, 0.25],
    installed: { ...single, detail: 'full' },
    replaced: { ...single, detail: 'coarse' },
    projected: { ...single, viewMode: 'isometric' },
  });
});
