import { expect, test } from '@playwright/test';
import { rendered, runtimePage } from './runtime-fixture.js';

test('drains earlier WebGL errors only when taking over a canvas', async ({ page }) => {
  await runtimePage(page);
  const proof = await page.evaluate(() => {
    const lab = window.runtimeLab;
    const prototype = WebGL2RenderingContext.prototype;
    const getError = Reflect.get(prototype, 'getError');
    const createProgram = Reflect.get(prototype, 'createProgram');
    const beforePrograms: number[][] = [];
    const started = new Set<WebGL2RenderingContext>();
    let errors: number[] = [];
    prototype.getError = function () {
      const error = getError.call(this);
      if (!started.has(this)) {
        errors.push(error);
      }
      return error;
    };
    prototype.createProgram = function () {
      if (!started.has(this)) {
        started.add(this);
        beforePrograms.push(errors);
        errors = [];
      }
      return createProgram.call(this);
    };
    try {
      lab.mount({ scene: lab.layout.packScene(lab.scene()) });
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl2')!;
      gl.enable(0xffffffff);
      const backend = lab.api.createWebGL2Backend(canvas);
      backend.dispose();
      return { beforePrograms, expected: [gl.INVALID_ENUM, gl.NO_ERROR] };
    } finally {
      prototype.getError = getError;
      prototype.createProgram = createProgram;
    }
  });
  expect(proof.beforePrograms).toEqual([[], proof.expected]);
  await rendered(page);
});

test('prepares only the private target before linking and rechecks the first layout', async ({
  page,
}) => {
  await runtimePage(page);
  const pending = await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.faults.holdPrograms = true;
    const prototype = WebGL2RenderingContext.prototype;
    const clear = Reflect.get(prototype, 'clear');
    const program = Reflect.get(prototype, 'createProgram');
    const events: string[] = [];
    prototype.clear = function (mask) {
      events.push(this.getParameter(this.DRAW_FRAMEBUFFER_BINDING) ? 'offscreen' : 'visible');
      clear.call(this, mask);
    };
    prototype.createProgram = function () {
      events.push('program');
      return program.call(this);
    };
    try {
      const engine = lab.mount({ scene: lab.layout.packScene(lab.scene()) });
      const initial = [lab.gl.drawingBufferWidth, lab.gl.drawingBufferHeight];
      lab.host.style.width = '372px';
      return { initial, events, frame: engine.getStats().frameId, resolves: lab.trace.resolves };
    } finally {
      prototype.clear = clear;
      prototype.createProgram = program;
      lab.faults.holdPrograms = false;
    }
  });
  expect(pending).toMatchObject({ initial: [640, 420], frame: 0, resolves: 0 });
  expect(pending.events.slice(0, 2)).toEqual(['offscreen', 'program']);
  expect(pending.events).not.toContain('visible');
  await rendered(page);
  expect(await page.evaluate(() => window.runtimeLab.gl.drawingBufferWidth)).toBe(372);
});

test('defers initial storage for hidden, fractional and oversized surfaces', async ({ page }) => {
  await runtimePage(page);
  const pending = await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.faults.holdPrograms = true;
    const prototype = WebGL2RenderingContext.prototype;
    const storage = Reflect.get(prototype, 'renderbufferStorage');
    let allocations = 0;
    prototype.renderbufferStorage = function (...args) {
      allocations++;
      storage.apply(this, args);
    };
    try {
      for (const [width, height] of [
        [0, 100],
        [123.5, 100],
        [5000, 10],
        [3000, 2000],
      ]) {
        Object.assign(lab.host.style, { width: width + 'px', height: height + 'px' });
        const engine = lab.mount({ scene: lab.layout.packScene(lab.scene()) });
        engine.dispose();
      }
      return { allocations, leaked: lab.host.querySelectorAll('canvas').length };
    } finally {
      prototype.renderbufferStorage = storage;
    }
  });
  expect(pending).toEqual({ allocations: 0, leaked: 0 });
});

test('rejects an incomplete prepared target before ready or publication', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.mount({ scene: lab.layout.packScene(lab.scene()) });
    lab.gl.checkFramebufferStatus = () => lab.gl.FRAMEBUFFER_INCOMPLETE_ATTACHMENT;
  });
  await expect
    .poll(() => page.evaluate(() => window.runtimeLab.engine.getStats().state))
    .toBe('failed');
  const proof = await page.evaluate(() => {
    const { engine, states, trace, api } = window.runtimeLab;
    const { error, frameId } = engine.getStats();
    return {
      code: error instanceof api.WebGL2Error ? error.code : null,
      states: states.map(({ event }) => event),
      resolves: trace.resolves,
      frameId,
    };
  });
  expect(proof).toEqual({
    code: 'GPU_RESOURCE_FAILED',
    states: ['failed'],
    resolves: 0,
    frameId: 0,
  });
});

test('preserves a pending entity fit when updating the current snapshot accents', async ({
  page,
}) => {
  await runtimePage(page);
  const accepted = await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.host.style.display = 'none';
    const scene = lab.layout.packScene(lab.scene(1_000_000, 1));
    const engine = lab.mount({ scene, viewMode: 'plan' });
    const accepted = engine.flyToEntity('test-0', { paddingCss: 16, durationMs: 0 });
    engine.setScene(scene, { containerAccents: new Map([['root', '#00ff00']]) });
    lab.host.style.removeProperty('display');
    return accepted;
  });
  expect(accepted).toBe(true);
  await rendered(page);
  const result = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    return {
      visible: engine.getStats().visibleInstances,
      center: engine.project(1_000_001.5, -999_998.5, 0, { x: 0, y: 0 }),
    };
  });
  expect(result).toEqual({ visible: 1, center: { x: 320, y: 210 } });
});

test('preserves the first automatic fit through an empty loading scene', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.host.style.display = 'none';
    const engine = lab.mount({ scene: lab.layout.packScene(lab.scene(1_000_000, 1)) });
    const empty = { ...lab.scene(0, 0), containers: [], fragments: [] };
    engine.setScene(lab.layout.packScene(empty));
    engine.setScene(lab.layout.packScene(lab.scene(1_000_000, 2)));
    lab.host.style.removeProperty('display');
  });
  await rendered(page);
  expect(await page.evaluate(() => window.runtimeLab.engine.getStats().visibleInstances)).toBe(2);
});

for (const { name, hidden, width, height, bounds } of [
  {
    name: 'reveal at a smaller size',
    hidden: true,
    width: 200,
    height: 180,
    bounds: [
      { x: 30, y: 20 },
      { x: 170, y: 160 },
    ],
  },
  {
    name: 'reveal at the previous size',
    hidden: true,
    width: 640,
    height: 420,
    bounds: [
      { x: 130, y: 20 },
      { x: 510, y: 400 },
    ],
  },
  {
    name: 'visible return to the previous size',
    hidden: false,
    width: 640,
    height: 420,
    bounds: [
      { x: 130, y: 20 },
      { x: 510, y: 400 },
    ],
  },
]) {
  test(`fits and updates the drawing buffer on ${name}`, async ({ page }) => {
    await runtimePage(page);
    const submissions = await page.evaluateHandle(() => {
      const lab = window.runtimeLab;
      const frames: { id: number; buffer: number[] }[] = [];
      lab.mount({
        scene: lab.layout.packScene(lab.scene()),
        viewMode: 'plan',
        onFrame(id) {
          frames.push({ id, buffer: [lab.gl.drawingBufferWidth, lab.gl.drawingBufferHeight] });
        },
      });
      return frames;
    });
    await rendered(page);
    const { accepted, frameId } = await page.evaluate(
      ({ hidden, width, height }) =>
        new Promise<{ accepted: boolean; frameId: number }>((done) => {
          setTimeout(() => {
            const { engine, host } = window.runtimeLab;
            const { frameId } = engine.getStats();
            engine.setTheme('light');
            Object.assign(host.style, {
              display: hidden ? 'none' : '',
              width: '200px',
              height: '180px',
            });
            const accepted = engine.flyToEntity('test-0', { paddingCss: 20, durationMs: 0 });
            Object.assign(host.style, { display: '', width: `${width}px`, height: `${height}px` });
            done({ accepted, frameId });
          });
        }),
      { hidden, width, height },
    );
    expect(accepted).toBe(true);
    await rendered(page, frameId);
    const actual = await page.evaluate(async () => {
      const { engine, ticks } = window.runtimeLab;
      await ticks(4);
      const { minU, minV, maxU, maxV } = engine.interaction.getTarget('test-0')!.bounds;
      return [
        engine.project(minU, minV, 0, { x: 0, y: 0 }),
        engine.project(maxU, maxV, 0, { x: 0, y: 0 }),
      ];
    });
    expect(actual).toEqual(bounds);
    expect(
      await submissions.evaluate((frames, after) => frames.filter(({ id }) => id > after), frameId),
    ).toEqual([{ id: frameId + 1, buffer: [width, height] }]);
  });
}

test('stops scheduling frames when a resized surface ends hidden after a fit', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.mount({ scene: lab.layout.packScene(lab.scene()), viewMode: 'plan' });
  });
  await rendered(page);
  const result = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    const { engine, host } = lab;
    const before = engine.getStats().frameId;
    await new Promise<void>((done) => {
      setTimeout(() => {
        engine.setTheme('light');
        Object.assign(host.style, { width: '200px', height: '180px' });
        engine.flyToEntity('test-0', { paddingCss: 20, durationMs: 0 });
        host.style.display = 'none';
        done();
      });
    });
    await lab.ticks(4);
    lab.resetTrace();
    engine.panBy(1, 0);
    await lab.ticks(4);
    return { frames: engine.getStats().frameId - before, requests: lab.trace.requests };
  });
  expect(result).toEqual({ frames: 0, requests: 0 });
});

for (const timing of ['during RAF', 'before RAF'] as const) {
  for (const visibility of ['hidden', 'auto'] as const) {
    test(`returns to idle when a resize ${timing} is followed by skipped ${visibility} layout`, async ({
      page,
    }) => {
      await runtimePage(page);
      await page.evaluate(() => {
        const { host, layout, mount, scene } = window.runtimeLab;
        host.style.width = '320px';
        mount({ scene: layout.packScene(scene()) });
      });
      await rendered(page);
      const { before, hidden } = await page.evaluate(
        async ({ timing, visibility }) => {
          const { engine, host, ticks } = window.runtimeLab;
          const before = engine.getStats().frameId;
          if (timing === 'before RAF') {
            host.style.width = '640px';
            engine.flyToEntity('test-0', { paddingCss: 20, durationMs: 0 });
          } else {
            requestAnimationFrame(() => {
              host.style.width = '640px';
            });
          }
          engine.setTheme('light');
          requestAnimationFrame(() => {
            if (visibility === 'auto') {
              Object.assign(host.style, { position: 'absolute', top: '20000px' });
            }
            host.style.contentVisibility = visibility;
          });
          await ticks(8);
          const { frameId, idle } = engine.getStats();
          return { before, hidden: { frameId, idle } };
        },
        { timing, visibility },
      );
      expect(hidden).toEqual({ frameId: before, idle: true });

      await page.evaluate(() => {
        const { host } = window.runtimeLab;
        host.style.width = '320px';
        host.style.removeProperty('content-visibility');
        host.style.removeProperty('position');
        host.style.removeProperty('top');
      });
      await rendered(page, before);
      expect(await page.evaluate(() => window.runtimeLab.gl.drawingBufferWidth)).toBe(320);
    });
  }
}

for (const visibility of ['hidden', 'auto'] as const) {
  test(`renders at the observed size after a peer skips ${visibility} layout`, async ({ page }) => {
    await runtimePage(page);
    await page.evaluate(() => {
      const { host, layout, mount, scene } = window.runtimeLab;
      host.style.width = '320px';
      mount({ scene: layout.packScene(scene()), viewMode: 'plan' });
    });
    await rendered(page);

    const result = await page.evaluate(async (visibility) => {
      const { engine, gl, host, ticks } = window.runtimeLab;
      const before = engine.getStats().frameId;
      const peer = document.createElement('div');
      peer.style.width = '3px';
      document.body.append(peer);
      const observer = new ResizeObserver(([entry]) => {
        if (entry?.contentRect.width === 5) {
          if (visibility === 'auto') {
            Object.assign(host.style, { position: 'absolute', top: '20000px' });
          }
          host.style.contentVisibility = visibility;
          observer.disconnect();
        }
      });
      observer.observe(peer);
      await ticks(3);

      host.style.width = '640px';
      peer.style.width = '5px';
      engine.fitBounds(
        { minU: 0, minV: 0, minZ: 0, maxU: 1000, maxV: 1, maxHeightZ: 0 },
        { durationMs: 0, paddingCss: 20 },
      );
      await ticks(8);
      const skipped = { frameId: engine.getStats().frameId, idle: engine.getStats().idle };

      if (visibility === 'auto') {
        window.scrollTo(0, 19950);
      } else {
        host.style.removeProperty('content-visibility');
      }
      await ticks(12);
      const min = engine.project(0, 0, 0, { x: 0, y: 0 });
      const max = engine.project(1000, 0, 0, { x: 0, y: 0 });
      return {
        before,
        skipped,
        revealed: {
          frameId: engine.getStats().frameId,
          idle: engine.getStats().idle,
          backing: [gl.drawingBufferWidth, gl.drawingBufferHeight],
          fittedWidth: max.x - min.x,
        },
      };
    }, visibility);
    expect(result.skipped).toEqual({ frameId: result.before, idle: true });
    expect(result.revealed).toEqual({
      frameId: result.before + 1,
      idle: true,
      backing: [640, 420],
      fittedWidth: 600,
    });
  });
}

for (const axis of ['width', 'height'] as const) {
  test(`stays idle when a collapsed SVG ${axis} reports a tiny positive length`, async ({
    page,
  }) => {
    await runtimePage(page);
    const simulated = await page.evaluateHandle(() => {
      const { layout, mount, scene } = window.runtimeLab;
      // Simulate the browser's length resolution from the start of the mount.
      const prototype = SVGLength.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value')!;
      let tiny = 0;
      Object.defineProperty(prototype, 'value', {
        ...descriptor,
        get(this: SVGLength) {
          const value = descriptor.get!.call(this) as number;
          if (value === 0) {
            tiny++;
            return Math.fround(1e-20);
          }
          return value;
        },
      });
      mount({ scene: layout.packScene(scene()) });
      return () => {
        Object.defineProperty(prototype, 'value', descriptor);
        return tiny;
      };
    });
    await rendered(page);

    const result = await page.evaluate(async (axis) => {
      const { canvas, engine, gl, host, resetTrace, ticks, trace } = window.runtimeLab;
      const snapshot = () => ({
        frameId: engine.getStats().frameId,
        idle: engine.getStats().idle,
        backing: [gl.drawingBufferWidth, gl.drawingBufferHeight],
      });
      const before = snapshot();
      host.style[axis] = '0px';
      await ticks(8);
      const collapsed = snapshot();
      const cssSize = canvas.getBoundingClientRect()[axis];
      resetTrace();
      engine.setTheme('light');
      await ticks(4);
      const updated = snapshot();
      const hiddenRequests = trace.requests;
      host.style.removeProperty(axis);
      await ticks(8);
      return { before, collapsed, cssSize, updated, hiddenRequests, revealed: snapshot() };
    }, axis);

    expect(await simulated.evaluate((restore) => restore())).toBeGreaterThan(0);
    expect(result.cssSize).toBe(0);
    expect(result.collapsed).toEqual(result.before);
    expect(result.updated).toEqual(result.before);
    expect(result.hiddenRequests).toBe(0);
    expect(result.revealed).toEqual({ ...result.before, frameId: result.before.frameId + 1 });
  });
}

test('uses the new CSS size in the first frame after a theme update and resize', async ({
  page,
}) => {
  await runtimePage(page);
  const submitted = await page.evaluateHandle(() => {
    const lab = window.runtimeLab;
    const buffers: number[][] = [];
    lab.mount({
      scene: lab.layout.packScene(lab.scene()),
      onFrame() {
        buffers.push([lab.gl.drawingBufferWidth, lab.gl.drawingBufferHeight]);
      },
    });
    return buffers;
  });
  await rendered(page);
  const before = await page.evaluate(
    () =>
      new Promise<number>((done) => {
        setTimeout(() => {
          const { engine, host } = window.runtimeLab;
          const { frameId } = engine.getStats();
          engine.setTheme('light');
          Object.assign(host.style, { width: '200.25px', height: '180.75px' });
          done(frameId);
        });
      }),
  );
  await rendered(page, before);
  expect(await submitted.evaluate((sizes) => sizes[1])).toEqual([200, 181]);
});

test('keeps presenting at the current size while the host layout animates', async ({ page }) => {
  await runtimePage(page);
  const submitted = await page.evaluateHandle(() => {
    const lab = window.runtimeLab;
    const samples: { css: number; backing: number }[] = [];
    lab.mount({
      scene: lab.layout.packScene(lab.scene()),
      onFrame() {
        const { width } = lab.canvas.getBoundingClientRect();
        samples.push({ css: width, backing: lab.gl.drawingBufferWidth });
      },
    });
    return samples;
  });
  await rendered(page);
  await page.evaluate(async () => {
    const { engine, host, ticks } = window.runtimeLab;
    const animation = host.animate([{ width: '640px' }, { width: '320px' }], {
      duration: 1000,
      iterations: Infinity,
      direction: 'alternate',
    });
    engine.setTheme('light');
    await ticks(12);
    animation.cancel();
  });
  const samples = await submitted.evaluate((values) => values.slice(1));
  expect(new Set(samples.map(({ backing }) => backing)).size).toBeGreaterThan(2);
  for (const { css, backing } of samples) {
    expect(backing).toBe(Math.round(css));
  }
});

test('a changing transform on a zoomed host leaves drawing available', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.host.style.zoom = '1.25';
    lab.mount({ scene: lab.layout.packScene(lab.scene()) });
  });
  await rendered(page);
  const result = await page.evaluate(async () => {
    const { engine, host, ticks, gl } = window.runtimeLab;
    const before = engine.getStats().frameId;
    const animation = host.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.5)' }], {
      duration: 1200,
      iterations: Infinity,
    });
    await ticks(3);
    engine.setTheme('light');
    await ticks(6);
    const result = { frames: engine.getStats().frameId - before, width: gl.drawingBufferWidth };
    animation.cancel();
    return result;
  });
  expect(result).toEqual({ frames: 1, width: 640 });
});

test('presents the first frame while the host changes only its visual transform', async ({
  page,
}) => {
  await runtimePage(page);
  const frameId = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    Object.assign(lab.host.style, { width: '320px', height: '200px' });
    let turns = 0;
    function animate(): void {
      setTimeout(() => {
        lab.host.style.transform = `scale(${1 + turns / 100})`;
      });
      if (++turns < 18) {
        requestAnimationFrame(animate);
      }
    }
    requestAnimationFrame(animate);
    const engine = lab.mount({ scene: lab.layout.packScene(lab.scene()) });
    await lab.ticks(12);
    return engine.getStats().frameId;
  });
  expect(frameId).toBeGreaterThan(0);
});

test('presents a fractionally sized and zoomed host under host styles', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    const styles = document.createElement('style');
    styles.textContent = '#host > div { transition: all 150ms linear } svg { max-width: 24px }';
    document.head.append(styles);
    Object.assign(lab.host.style, { zoom: '1.25', width: '301.231px', height: '109.764px' });
    lab.mount({ scene: lab.layout.packScene(lab.scene()) });
  });
  await rendered(page);
  expect(
    await page.evaluate(() => {
      const { gl } = window.runtimeLab;
      return [gl.drawingBufferWidth, gl.drawingBufferHeight];
    }),
  ).toEqual([301, 110]);
});

test('draws when an idle fractional resize crosses a backing-pixel boundary', async ({
  browser,
}) => {
  const page = await browser.newPage({ deviceScaleFactor: 3 });
  try {
    await runtimePage(page);
    await page.evaluate(() => {
      const { host, layout, mount, scene } = window.runtimeLab;
      Object.assign(host.style, {
        width: '320.15625px',
        height: '120px',
        zoom: '4',
        transform: 'scale(0.25)',
      });
      mount({ scene: layout.packScene(scene()) });
    });
    await rendered(page);
    expect(await page.evaluate(() => window.runtimeLab.gl.drawingBufferWidth)).toBe(960);
    await page.evaluate(() => {
      window.runtimeLab.host.style.width = '320.16796875px';
    });
    await expect.poll(() => page.evaluate(() => window.runtimeLab.gl.drawingBufferWidth)).toBe(961);
  } finally {
    await page.close();
  }
});

test('rounds backing dimensions directly from physical layout units', async ({ browser }) => {
  const page = await browser.newPage({ deviceScaleFactor: 2.75 });
  try {
    await runtimePage(page);
    await page.evaluate(() => {
      const { host, layout, mount, scene } = window.runtimeLab;
      Object.assign(host.style, { width: '128.546px', height: '100px', zoom: '1.375' });
      mount({ scene: layout.packScene(scene()) });
    });
    await rendered(page);
    expect(
      await page.evaluate(() => {
        const { gl, canvas } = window.runtimeLab;
        return [canvas.getBoundingClientRect().width, gl.drawingBufferWidth];
      }),
    ).toEqual([176.75, 354]);
  } finally {
    await page.close();
  }
});

for (const reverted of [false, true]) {
  test(`matches backing pixels when a fractional resize ${reverted ? 'reverts' : 'settles'}`, async ({
    page,
  }) => {
    await runtimePage(page);
    const sizes = await page.evaluateHandle((reverted) => {
      const lab = window.runtimeLab;
      Object.assign(lab.host.style, { zoom: '4', width: '3600.49609375px', height: '120px' });
      if (reverted) {
        lab.host.style.transform = 'translateX(250000px)';
      }
      const widths: number[] = [];
      lab.mount({
        scene: lab.layout.packScene(lab.scene()),
        onFrame() {
          widths.push(lab.gl.drawingBufferWidth);
        },
      });
      return widths;
    }, reverted);
    await rendered(page);
    const before = await page.evaluate((reverted) => {
      const { engine, host } = window.runtimeLab;
      const { frameId } = engine.getStats();
      requestAnimationFrame(() => {
        host.style.width = '3600.5px';
        if (reverted) {
          setTimeout(() => {
            host.style.width = '3600.49609375px';
          });
        }
      });
      engine.setTheme('light');
      return frameId;
    }, reverted);
    await rendered(page, before);
    expect(await sizes.evaluate((widths) => widths.slice(0, 2))).toEqual([
      3600,
      reverted ? 3600 : 3601,
    ]);
  });
}

test('fits against the live size after a peer observer changes the layout', async ({ browser }) => {
  const page = await browser.newPage({ deviceScaleFactor: 2 });
  try {
    await runtimePage(page);
    await page.evaluate(() => {
      const lab = window.runtimeLab;
      Object.assign(lab.host.style, { zoom: '4', width: '900px', height: '1100px' });
      lab.mount({ scene: lab.layout.packScene(lab.scene()), viewMode: 'plan' });
    });
    await rendered(page);

    const result = await page.evaluate(async () => {
      const { engine, host, gl, ticks } = window.runtimeLab;
      const peer = document.createElement('div');
      const sibling = document.createElement('aside');
      sibling.append(peer);
      host.after(sibling);
      peer.style.width = '3px';
      const observer = new ResizeObserver(([entry]) => {
        if (entry?.contentRect.width === 5) {
          host.style.width = '1000.24609375px';
          observer.disconnect();
        }
      });
      observer.observe(peer);
      await ticks(2);
      requestAnimationFrame(() => {
        host.style.width = '1000.25px';
        peer.style.width = '5px';
        engine.fitBounds(
          { minU: 0, minV: 0, minZ: 0, maxU: 1000, maxV: 1, maxHeightZ: 0 },
          { paddingCss: 500.124, durationMs: 0 },
        );
      });
      engine.setTheme('light');
      await ticks(5);
      const backing = [gl.drawingBufferWidth, gl.drawingBufferHeight];
      host.style.width = '1100px';
      await ticks(5);
      const width =
        engine.project(1000, 0, 0, { x: 0, y: 0 }).x - engine.project(0, 0, 0, { x: 0, y: 0 }).x;
      return { backing, width };
    });
    expect(result.backing).toEqual([2000, 2200]);
    expect(result.width).toBeCloseTo(99.752);
  } finally {
    await page.close();
  }
});

test('allows an onFrame resize without entering the browser observer delivery loop', async ({
  page,
}) => {
  await runtimePage(page);
  const active = await page.evaluateHandle(() => {
    const lab = window.runtimeLab;
    const errors: string[] = [];
    window.addEventListener('error', ({ message }) => {
      errors.push(message);
    });
    lab.mount({
      scene: lab.layout.packScene(lab.scene()),
      onFrame(id) {
        if (id === 2) {
          lab.host.style.height = '180px';
        }
      },
    });
    return errors;
  });
  await rendered(page);
  await page.evaluate(() => {
    const { host, engine } = window.runtimeLab;
    requestAnimationFrame(() => {
      host.style.width = '500px';
    });
    engine.setTheme('light');
  });
  await rendered(page, 2);
  expect(await active.jsonValue()).toEqual([]);
});

test('waits for padding to fit on a fractionally scaled host and avoids repeated draws', async ({
  page,
}) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    Object.assign(lab.host.style, {
      width: '200px',
      height: '180px',
      transform: 'scale(1.3333333333, 1.2345644)',
    });
    lab.mount({ scene: lab.layout.packScene(lab.scene()), viewMode: 'plan' });
  });
  await rendered(page);
  const { frameId, earlyRequests } = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    const { engine } = lab;
    lab.resetTrace();
    const { frameId } = engine.getStats();
    engine.flyToEntity('test-0', { paddingCss: 90, durationMs: 0 });
    await lab.ticks(4);
    const earlyRequests = lab.trace.requests;
    lab.host.style.height = '240px';
    return { frameId, earlyRequests };
  });
  expect(earlyRequests).toBe(0);
  await rendered(page, frameId);
  const result = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    const { engine } = lab;
    const topLeft = engine.project(1, 1, 0, { x: 0, y: 0 });
    const bottomRight = engine.project(2, 2, 0, { x: 0, y: 0 });
    lab.resetTrace();
    engine.flyToEntity('test-0', { paddingCss: 90, durationMs: 0 });
    await lab.ticks(4);
    return {
      topLeft,
      bottomRight,
      repeatedRequests: lab.trace.requests,
    };
  });
  expect(result).toEqual({
    topLeft: { x: 90, y: 110 },
    bottomRight: { x: 110, y: 130 },
    repeatedRequests: 0,
  });
});

test('distinguishes a fractional layout step from transform rounding before a fit', async ({
  page,
}) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    Object.assign(lab.host.style, {
      width: '80px',
      height: '3000px',
      transform: 'scale(1,1.2345644)',
    });
    lab.mount({ scene: lab.layout.packScene(lab.scene()), viewMode: 'plan' });
  });
  await rendered(page);
  const before = await page.evaluate(() => {
    const { engine, host } = window.runtimeLab;
    const { frameId } = engine.getStats();
    host.style.height = '2999.984375px';
    engine.fitBounds(
      { minU: 0, minV: 0, minZ: 0, maxU: 1, maxV: 1000, maxHeightZ: 0 },
      {
        paddingCss: 20,
        durationMs: 0,
      },
    );
    host.style.height = '600px';
    return frameId;
  });
  await rendered(page, before);
  const height = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    return engine.project(1, 1000, 0, { x: 0, y: 0 }).y - engine.project(0, 0, 0, { x: 0, y: 0 }).y;
  });
  expect(height).toBeCloseTo(560);
});

test('uses the resized box for the first automatic fit after an empty scene', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    const empty = { ...lab.scene(0, 0), containers: [], fragments: [] };
    lab.mount({ scene: lab.layout.packScene(empty), viewMode: 'plan' });
  });
  await rendered(page);
  const frameId = await page.evaluate(() => {
    const { engine, host, layout, scene } = window.runtimeLab;
    const { frameId } = engine.getStats();
    Object.assign(host.style, { display: 'none', width: '200px', height: '180px' });
    engine.setScene(layout.packScene(scene(1_000_000, 2)));
    host.style.removeProperty('display');
    return frameId;
  });
  await rendered(page, frameId);
  const result = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    return {
      corner: engine.project(1_000_000, -1_000_000, 0, { x: 0, y: 0 }),
      visible: engine.getStats().visibleInstances,
    };
  });
  expect(result).toEqual({ corner: { x: 18, y: 8 }, visible: 2 });
});

test('uses the latest size when a host observer adjusts the box before setting a fit', async ({
  page,
}) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    const observer = new ResizeObserver(([entry]) => {
      if (entry?.contentRect.width === 300) {
        lab.host.style.width = '500px';
        observer.disconnect();
      }
    });
    observer.observe(lab.host);
    lab.mount({ scene: lab.layout.packScene(lab.scene()), viewMode: 'plan' });
  });
  await rendered(page);
  const before = await page.evaluate(() => {
    const { engine, host } = window.runtimeLab;
    const { frameId } = engine.getStats();
    host.style.width = '300px';
    engine.fitBounds(
      { minU: 0, minV: 0, minZ: 0, maxU: 1000, maxV: 1, maxHeightZ: 0 },
      {
        paddingCss: 20,
        durationMs: 0,
      },
    );
    return frameId;
  });
  await rendered(page, before);
  const actual = await page.evaluate(() => {
    const { engine, gl } = window.runtimeLab;
    const left = engine.project(0, 0, 0, { x: 0, y: 0 }).x;
    const right = engine.project(1000, 0, 0, { x: 0, y: 0 }).x;
    return { span: right - left, width: gl.drawingBufferWidth };
  });
  expect(actual).toEqual({ span: 460, width: 500 });
});

test.describe('wide viewport at reduced device density', () => {
  test.use({ deviceScaleFactor: 0.1 });

  test('keeps a fit pending when an earlier observer removes the remaining padding space', async ({
    page,
  }) => {
    await runtimePage(page);
    await page.evaluate(() => {
      const lab = window.runtimeLab;
      Object.assign(lab.host.style, { width: '5200px', height: '5500px' });
      const observer = new ResizeObserver(([entry]) => {
        if (entry?.contentRect.width === 5000.015625) {
          lab.host.style.width = '5000px';
          observer.disconnect();
        }
      });
      observer.observe(lab.host);
      lab.mount({ scene: lab.layout.packScene(lab.scene()), viewMode: 'plan' });
    });
    await rendered(page);
    const before = await page.evaluate(() => {
      const { engine, host } = window.runtimeLab;
      const { frameId } = engine.getStats();
      host.style.width = '5000.015625px';
      engine.fitBounds(
        { minU: 0, minV: 0, minZ: 0, maxU: 1000, maxV: 1, maxHeightZ: 0 },
        {
          paddingCss: 2500,
          durationMs: 0,
        },
      );
      return frameId;
    });
    await rendered(page, before);
    const narrowed = await page.evaluate(() => {
      const { engine, host } = window.runtimeLab;
      const { frameId } = engine.getStats();
      host.style.width = '5400px';
      return frameId;
    });
    await rendered(page, narrowed);
    const span = await page.evaluate(() => {
      const { engine } = window.runtimeLab;
      return (
        engine.project(1000, 0, 0, { x: 0, y: 0 }).x - engine.project(0, 0, 0, { x: 0, y: 0 }).x
      );
    });
    expect(span).toBeCloseTo(400);
  });
});

test('resolves an entity fit against a scene installed while reading fit options', async ({
  page,
}) => {
  await runtimePage(page);
  const accepted = await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.host.style.display = 'none';
    const engine = lab.mount({ scene: lab.layout.packScene(lab.scene()), viewMode: 'plan' });
    const accepted = engine.flyToEntity('test-0', {
      get paddingCss() {
        engine.setScene(lab.layout.packScene(lab.scene(1_000_000, 1)));
        return 20;
      },
      durationMs: 0,
    });
    lab.host.style.removeProperty('display');
    return accepted;
  });
  expect(accepted).toBe(true);
  await rendered(page);
  expect(
    await page.evaluate(() =>
      window.runtimeLab.engine.project(1_000_001.5, -999_998.5, 0, { x: 0, y: 0 }),
    ),
  ).toEqual({ x: 320, y: 210 });
});

for (const stage of ['before', 'after']) {
  test(`drops an entity fit if its lookup loses the scene ${stage} reading options`, async ({
    page,
  }) => {
    await runtimePage(page);
    const accepted = await page.evaluate((stage) => {
      const { layout, mount, scene } = window.runtimeLab;
      const engine = mount({ scene: layout.packScene(scene()), viewMode: 'plan' });
      const { interaction } = engine;
      const resolve = interaction.getTarget;
      let phase = 'before';
      interaction.getTarget = (id) => {
        const target = resolve(id);
        if (phase === stage) {
          interaction.getTarget = resolve;
          engine.setScene(layout.packScene(scene(1000, 1)));
          engine.flyTo({ centerU: 1000, centerV: -1000, zoom: 5 }, 0);
        }
        return target;
      };
      return engine.flyToEntity('test-0', {
        get durationMs() {
          phase = 'after';
          return 0;
        },
      });
    }, stage);
    await rendered(page);
    const center = await page.evaluate(() =>
      window.runtimeLab.engine.project(1000, -1000, 0, { x: 0, y: 0 }),
    );
    expect({ accepted, center }).toEqual({ accepted: false, center: { x: 320, y: 210 } });
  });
}

test('returns false for a missing fit target without reading options', async ({ page }) => {
  await runtimePage(page);
  const accepted = await page.evaluate(() => {
    const lab = window.runtimeLab;
    const engine = lab.mount({ scene: lab.layout.packScene(lab.scene()) });
    return engine.flyToEntity('absent', {
      get paddingCss(): number {
        throw new Error('fit options were read for an absent target');
      },
    });
  });
  expect(accepted).toBe(false);
});

test('rejects an unrepresentable fit before deferring it on a hidden surface', async ({ page }) => {
  await runtimePage(page);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const rejected = await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.host.style.display = 'none';
    const engine = lab.mount({ scene: lab.layout.packScene(lab.scene()), viewMode: 'isometric' });
    let rejected = false;
    try {
      engine.fitBounds({
        minU: -1e308,
        maxU: -1e308,
        minV: -1e308,
        maxV: -1e308,
        minZ: 1e308,
        maxHeightZ: 1e308,
      });
    } catch (error) {
      rejected = error instanceof Error && error.message === 'Non-finite centerU';
    }
    lab.host.style.removeProperty('display');
    return rejected;
  });
  expect(rejected).toBe(true);
  await rendered(page);
  expect(errors).toEqual([]);
});

test('keeps plan fits independent of the isometric height projection', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.mount({ scene: lab.layout.packScene(lab.scene()), viewMode: 'plan' });
  });
  await rendered(page);
  const center = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    engine.fitBounds(
      { minU: 100, maxU: 130, minV: 24, maxV: 50, minZ: 1.5e308, maxHeightZ: 1.5e308 },
      {
        durationMs: 0,
      },
    );
    return engine.project(115, 37, 0, { x: 0, y: 0 });
  });
  expect(center).toEqual({ x: 320, y: 210 });
});

test('preserves the camera when reading a fit option disposes the engine', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.mount({ scene: lab.layout.packScene(lab.scene()), viewMode: 'plan' });
  });
  await rendered(page);
  const result = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const target = engine.interaction.getTarget('test-0')!;
    const before = engine.project(8, 8, 0, { x: 0, y: 0 });
    let rejected = false;
    try {
      engine.fitBounds(target.bounds, {
        get paddingCss() {
          engine.dispose();
          return 10;
        },
        durationMs: 0,
      });
    } catch (error) {
      rejected = error instanceof Error && error.message === 'Engine is disposed';
    }
    return { before, after: engine.project(8, 8, 0, { x: 0, y: 0 }), rejected };
  });
  expect(result.rejected).toBe(true);
  expect(result.after).toEqual(result.before);
});

test('mounts a far scene, keeps template state transactional, and releases its private context', async ({
  page,
}) => {
  await runtimePage(page);
  const initial = await page.evaluate(() => {
    const lab = window.runtimeLab;
    const scene = lab.layout.packScene(lab.scene(1_000_000));
    lab.host.style.width = '0px';
    lab.host.style.height = '0px';
    lab.faults.noContext = true;
    let failed = false;
    try {
      lab.mount({ scene });
    } catch (error) {
      failed = error instanceof lab.api.WebGL2Error;
    }
    const clean = lab.host.querySelector('canvas') === null;
    lab.faults.noContext = false;
    const engine = lab.mount({ scene });
    let duplicate = false;
    try {
      lab.api.mount(lab.host, { scene: lab.layout.packScene(lab.scene()) });
    } catch (error) {
      duplicate = error instanceof RangeError;
    }
    return { failed, clean, duplicate, stats: engine.getStats() };
  });
  expect(initial).toMatchObject({
    failed: true,
    clean: true,
    duplicate: true,
    stats: {
      backend: 'webgl2',
      frameId: 0,
      visibleInstances: 0,
      frameAtMs: null,
      frameTimeMs: null,
    },
  });
  await expect
    .poll(() => page.evaluate(() => window.runtimeLab.engine.getStats().state))
    .toBe('ready');
  const smallFrame = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    lab.host.style.width = '12px';
    lab.host.style.height = '12px';
    await lab.ticks(3);
    lab.host.style.removeProperty('width');
    lab.host.style.removeProperty('height');
    return lab.engine.getStats().frameId;
  });
  await rendered(page, smallFrame);
  const mounted = await page.evaluate(() => {
    const { engine, canvas } = window.runtimeLab;
    return {
      point: engine.project(1_000_001.5, -999_998.5, 0.25, { x: 0, y: 0 }),
      size: [canvas.width, canvas.height],
      stats: engine.getStats(),
    };
  });
  expect(mounted.size).toEqual([640, 420]);
  expect(mounted.point.x).toBeGreaterThan(0);
  expect(mounted.point.y).toBeGreaterThan(0);
  expect(mounted.point.x).toBeLessThan(640);
  expect(mounted.point.y).toBeLessThan(420);
  expect(mounted.stats).toMatchObject({
    state: 'ready',
    viewMode: 'isometric',
    visibleInstances: 2,
  });

  const previous = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const before = engine.getStats().frameId;
    engine.setViewMode('plan');
    engine.flyTo({ centerU: 1_000_003, centerV: -999_998, zoom: 60 }, 0);
    return before;
  });
  await rendered(page, previous);
  const baseline = await page.evaluate(() => {
    const { engine, pixel } = window.runtimeLab;
    const a = engine.project(1_000_001.5, -999_998.5, 0, { x: 0, y: 0 });
    return { id: engine.getStats().frameId, color: pixel(a.x, a.y), point: a };
  });
  const result = await page.evaluate(() => {
    const lab = window.runtimeLab;
    const engine = lab.engine;
    const busy = document.body.appendChild(document.createElement('div'));
    busy.style.cssText = 'width: 80px; height: 80px';
    const newScene = lab.layout.packScene(lab.scene(1_000_000, 2, 4));
    // The first ground chunk fits the renderer; the second exceeds its origin limit.
    const u = 2 ** 53 - 16;
    const validLayout = lab.layout.packScene({
      origin: { u, v: 0 },
      containers: [{ id: 'root', parentId: null }],
      fragments: [
        {
          fragmentId: 'root',
          logicalContainerId: 'root',
          spatialHostId: 'root',
          role: 'primary',
          u,
          v: 0,
          spanU: 48,
          spanV: 16,
        },
      ],
      nodes: [],
      placements: [],
      landmarks: [],
      edges: [],
      corridors: [],
      routes: [],
    });
    let preflightError: string | null = null;
    const writes = lab.trace.writes.length;
    try {
      engine.setScene(validLayout);
    } catch (error) {
      preflightError = error instanceof Error ? error.message : null;
    }
    const preflightWrites = lab.trace.writes.length - writes;
    let wrongScene = false;
    let wrongRevision = false;
    let missingAttributes = false;
    let wrongPack = false;
    let borrowed = false;
    let other: ReturnType<typeof lab.api.mount> | undefined;
    try {
      engine.setScene({ ...newScene, chunks: [] });
    } catch {
      wrongScene = true;
    }
    try {
      engine.setScene({
        ...newScene,
        chunks: [{ ...newScene.chunks[0]!, attributeRevision: -1 }, ...newScene.chunks.slice(1)],
      });
    } catch {
      wrongRevision = true;
    }
    const incomplete = structuredClone(newScene);
    Reflect.deleteProperty(incomplete.nodes[0]!, 'attributes');
    try {
      engine.setScene(incomplete);
    } catch (error) {
      missingAttributes = error instanceof RangeError;
    }
    try {
      engine.setWorldPack({ ...lab.api.Prisms, assemblies: [] });
    } catch {
      wrongPack = true;
    }
    try {
      other = lab.api.mount(busy, { scene: newScene });
      engine.setScene(newScene);
    } catch {
      borrowed = true;
    } finally {
      other?.dispose();
      busy.remove();
    }
    const preserved = engine.interaction.getTarget('test-0')?.bounds.minU;
    engine.setScene(newScene);
    return {
      preflightError,
      preflightWrites,
      wrongScene,
      wrongRevision,
      missingAttributes,
      wrongPack,
      borrowed,
      preserved,
      bound: newScene.geometryRevision,
    };
  });
  expect(result).toEqual({
    preflightError: 'Invalid chunk origin',
    preflightWrites: 0,
    wrongScene: true,
    wrongRevision: true,
    missingAttributes: true,
    wrongPack: true,
    borrowed: true,
    preserved: 1_000_001,
    bound: 0,
  });
  await rendered(page, baseline.id);
  const replacement = await page.evaluate(({ x, y }) => {
    const { engine, pixel } = window.runtimeLab;
    const next = engine.project(1_000_005.5, -999_998.5, 0, { x: 0, y: 0 });
    return { location: pixel(next.x, next.y), former: pixel(x, y), id: engine.getStats().frameId };
  }, baseline.point);
  expect(replacement.former).not.toEqual(baseline.color);
  expect(replacement.location).toEqual(baseline.color);

  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.engine.setScene(
      lab.layout.packScene({ ...lab.scene(0, 0), fragments: [], containers: [] }),
    );
  });
  await rendered(page, replacement.id);
  await expect.poll(() => page.evaluate(() => window.runtimeLab.engine.getStats().idle)).toBe(true);
  const disposed = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    const engine = lab.engine;
    const old = lab.gl;
    const privateCanvas = lab.canvas;
    const liveNeighbor = document.createElement('canvas').getContext('webgl2')!;
    const loses = old.getExtension('WEBGL_lose_context') !== null;
    const empty = engine.getStats();
    engine.dispose();
    engine.dispose();
    let rejected = false;
    try {
      engine.panBy(1, 0);
    } catch {
      rejected = true;
    }
    await lab.ticks(3);
    const remount = lab.mount({ scene: lab.layout.packScene(lab.scene()) });
    const check = {
      empty: empty.visibleInstances === 0,
      rejected,
      removed: !privateCanvas.isConnected,
      hostContent: lab.host.querySelector('#sentinel') !== null,
      released: loses && old.isContextLost(),
      neighbor: !liveNeighbor.isContextLost(),
      state: engine.getStats().state,
      notifications: lab.states.filter(({ event }) => event === 'disposed').length,
    };
    remount.dispose();
    return check;
  });
  expect(disposed).toEqual({
    empty: true,
    rejected: true,
    removed: true,
    hostContent: true,
    released: true,
    neighbor: true,
    state: 'disposed',
    notifications: 1,
  });
});

test('reports backend failure before a frame and no frame after dispose during initialization', async ({
  page,
}) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.faults.failLink = true;
    lab.mount({ scene: lab.layout.packScene(lab.scene()) });
  });
  await expect
    .poll(() => page.evaluate(() => window.runtimeLab.engine.getStats().state))
    .toBe('failed');
  const proof = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    const failed = lab.engine.getStats();
    lab.engine.dispose();
    lab.faults.failLink = false;
    lab.faults.noRendererInfo = true;
    const newEngine = lab.mount({ scene: lab.layout.packScene(lab.scene()) });
    newEngine.dispose();
    await lab.ticks(4);
    return {
      failed: failed.frameId,
      message: failed.error?.message,
      frames: lab.frames.length,
      states: lab.states.map(({ event, stats }) => [event, stats.state]),
      canvas: lab.host.querySelector('canvas') === null,
    };
  });
  expect(proof).toMatchObject({
    failed: 0,
    frames: 0,
    states: [
      ['failed', 'failed'],
      ['disposed', 'disposed'],
      ['disposed', 'disposed'],
    ],
    canvas: true,
  });
  expect(proof.message).toBeTruthy();
});

test('submits the current scene when a host scene observer throws', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.mount({ scene: lab.layout.packScene(lab.scene(0, 100)) });
  });
  await rendered(page);
  const observed = await page.evaluate(() => {
    const lab = window.runtimeLab;
    const engine = lab.engine;
    const previous = engine.getStats().frameId;
    engine.interaction.subscribe(() => {
      throw new Error('test scene observer');
    });
    try {
      engine.setScene(lab.layout.packScene(lab.scene(0, 2)));
      return { previous, threw: false };
    } catch (error) {
      return { previous, threw: (error as Error).message === 'test scene observer' };
    }
  });
  expect(observed.threw).toBe(true);
  await rendered(page, observed.previous);
  expect(await page.evaluate(() => window.runtimeLab.engine.getStats().visibleInstances)).toBe(2);
});

test('draws when the CSS surface is wider than the drawing buffer', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.host.style.width = '20000px';
    lab.host.style.height = '20px';
    lab.mount({ scene: lab.layout.packScene(lab.scene(0, 1)), viewMode: 'plan' });
  });
  await rendered(page);
  const result = await page.evaluate(() => {
    const lab = window.runtimeLab;
    return {
      css: lab.canvas.getBoundingClientRect().width,
      buffer: lab.gl.drawingBufferWidth,
      windowDpr: window.devicePixelRatio,
      stats: lab.engine.getStats(),
    };
  });
  expect(result.css).toBe(20000);
  expect(result.buffer).toBeGreaterThan(0);
  expect(result.buffer).toBeLessThan(result.css * result.windowDpr);
  expect(result.stats.dpr).toBe(result.windowDpr);
  expect(result.stats).toMatchObject({ state: 'ready', idle: true, visibleInstances: 1 });
});

test('arbitrates reentrant ownership before publishing a prepared scene', async ({ page }) => {
  await runtimePage(page);
  const result = await page.evaluate(() => {
    const lab = window.runtimeLab;
    const scene = lab.layout.packScene(lab.scene());
    const next = lab.layout.packScene(lab.scene(0, 1));
    const other = document.createElement('div');
    document.body.append(other);
    class ReentrantAccents extends Map<string, string> {
      constructor(private readonly reenter: () => void) {
        super();
      }

      override [Symbol.iterator]() {
        this.reenter();
        return super[Symbol.iterator]();
      }
    }
    const rejected = (operation: () => void) => {
      try {
        operation();
        return false;
      } catch (error) {
        return error instanceof RangeError;
      }
    };
    const mountRejected = rejected(() => {
      lab.api.mount(lab.host, {
        scene,
        containerAccents: new ReentrantAccents(() => lab.mount({ scene })),
      });
    });
    const engine = lab.engine;
    const sceneRejected = rejected(() => {
      engine.setScene(next, {
        containerAccents: new ReentrantAccents(() => lab.api.mount(other, { scene: next })),
      });
    });
    const changedBindingRejected = rejected(() => {
      engine.setScene(lab.layout.packScene(lab.scene(0, 1)), {
        containerAccents: new ReentrantAccents(() => engine.setWorldPack(lab.pack())),
      });
    });
    return {
      mountRejected,
      sceneRejected,
      changedBindingRejected,
      stillMounted: engine.interaction.getTarget('test-1') !== null,
      canvases: [
        lab.host.querySelectorAll('canvas').length,
        other.querySelectorAll('canvas').length,
      ],
    };
  });
  expect(result).toEqual({
    mountRejected: true,
    sceneRejected: true,
    changedBindingRejected: true,
    stillMounted: true,
    canvases: [1, 1],
  });
  await rendered(page);
});

test('stops queued interaction observers when a subscriber disposes the engine', async ({
  page,
}) => {
  await runtimePage(page);
  const notifications = await page.evaluate(() => {
    const lab = window.runtimeLab;
    const events: string[] = [];
    const engine = lab.mount({
      scene: lab.layout.packScene(lab.scene()),
      interaction: { onSelectionChange: () => events.push('selection') },
      onStateChange: (state) => events.push(state),
    });
    engine.interaction.subscribe(() => {
      events.push('first');
      engine.dispose();
    });
    engine.interaction.subscribe(() => events.push('second'));
    engine.interaction.select('test-0');
    return events;
  });
  expect(notifications).toEqual(['first', 'disposed']);
});
