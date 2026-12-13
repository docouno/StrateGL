import { expect, test, type Page } from '@playwright/test';
import { rendered, runtimePage, startFrames } from './runtime-fixture.js';

async function mountScene(page: Page, mode: 'plan' | 'isometric' = 'plan'): Promise<void> {
  await runtimePage(page);
  await page.evaluate((viewMode) => {
    const lab = window.runtimeLab;
    lab.mount({
      scene: lab.layout.packScene(lab.scene()),
      viewMode,
      worldPack: lab.pack(),
    });
  }, mode);
  await rendered(page);
}

async function nodePoint(page: Page, z = 0): Promise<{ x: number; y: number }> {
  return page.evaluate(
    (height) => window.runtimeLab.engine.project(1.5, 1.5, height, { x: 0, y: 0 }),
    z,
  );
}

async function selection(page: Page): Promise<readonly string[]> {
  return page.evaluate(() => window.runtimeLab.engine.interaction.selection);
}

async function hover(page: Page): Promise<string | null> {
  return page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId);
}

test('preserves a native tap and detail hysteresis when changing scene accents', async ({
  page,
}) => {
  await runtimePage(page);
  const updateAccents = await page.evaluateHandle(() => {
    const lab = window.runtimeLab;
    const scene = lab.layout.packScene(lab.scene());
    const engine = lab.mount({ scene, viewMode: 'plan' });
    return () => {
      const { frameId } = engine.getStats();
      engine.setScene(scene, { containerAccents: new Map([['root', '#00ff00']]) });
      return frameId;
    };
  });
  await rendered(page);
  for (const zoom of [7, 9]) {
    const before = await page.evaluate((zoom) => {
      const { engine } = window.runtimeLab;
      const { frameId } = engine.getStats();
      engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom }, 0);
      return frameId;
    }, zoom);
    await rendered(page, before);
  }
  const detail = () => page.evaluate(() => window.runtimeLab.engine.getStats().detail);
  expect(await detail()).toBe('coarse');

  const point = await nodePoint(page);
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await rendered(page, await updateAccents.evaluate((update) => update()));
  await page.mouse.up();

  expect(await selection(page)).toEqual(['test-0']);
  expect(await detail()).toBe('coarse');
});

test('picks the displayed scene at a fractional size with CSS zoom', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    Object.assign(lab.host.style, { width: '300.5px', zoom: '1.25' });
    lab.mount({ scene: lab.layout.packScene(lab.scene()), viewMode: 'plan' });
  });
  await rendered(page);
  const { x, y } = await nodePoint(page);
  await page.mouse.move(x * 1.25, y * 1.25);
  await expect.poll(() => hover(page)).toBe('test-0');
  await page.mouse.down();
  await page.mouse.up();
  expect(await selection(page)).toEqual(['test-0']);
});

for (const width of [680, 320]) {
  test(`checks the displayed target during a transient resize to ${width}px`, async ({ page }) => {
    await mountScene(page);
    const { x, y } = await nodePoint(page);
    await page.evaluate((width) => {
      const { engine, host } = window.runtimeLab;
      engine.interaction.select('test-1');
      window.addEventListener(
        'pointerup',
        () => {
          host.style.width = width + 'px';
        },
        { capture: true, once: true },
      );
      window.addEventListener(
        'pointerup',
        () => {
          host.style.removeProperty('width');
        },
        { once: true },
      );
    }, width);
    await page.mouse.click(x, y);
    await page.evaluate(() => window.runtimeLab.ticks(3));
    // At half width the displayed canvas has moved test-0 out from under
    // the pointer, even though no frame will ever use that size.
    expect(await selection(page)).toEqual(width === 680 ? ['test-0'] : ['test-1']);
  });
}

test.describe('scaled viewport at DPR 2', () => {
  test.use({ deviceScaleFactor: 2 });

  test('keeps exactly four CSS pixels within tap radius when press resizes the host', async ({
    page,
  }) => {
    await runtimePage(page);
    await page.evaluate(() => {
      const { layout, host, mount } = window.runtimeLab;
      Object.assign(host.style, {
        width: '390px',
        height: '120px',
        transformOrigin: '0 0',
        transform: 'scale(2, 1.5)',
      });
      const engine = mount({
        scene: layout.packScene(layout.buildFlatScene({ nodeCount: 100 })),
        viewMode: 'plan',
      });
      const { minU, maxU, minV, maxV } = engine.interaction.getTarget('node-0')!.bounds;
      engine.flyTo({ centerU: (minU + maxU) / 2, centerV: (minV + maxV) / 2, zoom: 150 }, 0);
      window.addEventListener(
        'pointerdown',
        () => {
          host.style.width = '200.71875px';
        },
        {
          capture: true,
          once: true,
        },
      );
    });
    await rendered(page);
    await page.mouse.move(199, 90);
    await page.mouse.down();
    await expect.poll(() => page.evaluate(() => window.runtimeLab.gl.drawingBufferWidth)).toBe(401);
    await page.mouse.move(207, 90);
    await page.mouse.up();
    expect(await selection(page)).toEqual(['node-0']);
  });

  test('pans on a settled surface just beyond four CSS pixels', async ({ page }) => {
    await mountScene(page);
    await page.evaluate(() => {
      Object.assign(window.runtimeLab.host.style, {
        width: '320px',
        transform: 'scaleX(1.999995)',
        transformOrigin: '0 0',
      });
    });
    await expect.poll(() => page.evaluate(() => window.runtimeLab.gl.drawingBufferWidth)).toBe(640);
    const before = await nodePoint(page);
    await page.mouse.move(100, 100);
    await page.mouse.down();
    await page.mouse.move(108, 100);
    await page.mouse.up();
    expect((await nodePoint(page)).x - before.x).toBeGreaterThan(4);
  });

  test('keeps a diagonal movement of exactly four CSS pixels within tap radius', async ({
    page,
  }) => {
    await mountScene(page);
    await page.evaluate(() => {
      const { engine, host } = window.runtimeLab;
      engine.interaction.select('test-0');
      Object.assign(host.style, { transform: 'scale(7.25)', transformOrigin: '0 0' });
    });
    const before = await nodePoint(page);
    await page.mouse.move(100, 100);
    await page.mouse.down();
    await page.mouse.move(121, 120);
    await page.mouse.up();
    expect(await nodePoint(page)).toEqual(before);
    expect(await selection(page)).not.toContain('test-0');
  });

  test('arbitrates a CSS tap, drag, and graph focus without duplicate selection', async ({
    page,
  }) => {
    await mountScene(page);
    const point = await nodePoint(page);
    await page.evaluate(() => {
      Object.assign(window.runtimeLab.host.style, {
        transform: 'scale(2, 1.5)',
        transformOrigin: '0 0',
      });
    });
    const x = point.x * 2;
    const y = point.y * 1.5;
    await page.mouse.move(x, y);
    await expect.poll(() => hover(page)).toBe('test-0');
    await page.mouse.down();
    await page.mouse.move(x + 8, y, { steps: 4 });
    await page.mouse.up();
    expect(await selection(page)).toEqual(['test-0']);
    expect(await nodePoint(page)).toEqual(point);

    await page.keyboard.down('Shift');
    await page.mouse.click(x, y);
    await page.keyboard.up('Shift');
    expect(await selection(page)).toEqual([]);

    await page.mouse.down();
    await page.mouse.move(x + 20, y);
    expect((await nodePoint(page)).x).toBeCloseTo(point.x + 10);
    await page.mouse.move(x, y);
    await page.mouse.up();
    expect(await selection(page)).toEqual([]);

    await page.keyboard.press('ArrowRight');
    expect((await nodePoint(page)).x).toBeCloseTo(point.x - 48);
    await page.keyboard.press('Home');
    const focused = await page.evaluate(() => window.runtimeLab.engine.interaction.focusedId);
    expect(focused).not.toBeNull();
    const before = await nodePoint(page);
    await page.keyboard.press('Shift+ArrowRight');
    expect(await nodePoint(page)).toEqual(before);
    await page.keyboard.press('Enter');
    expect(await selection(page)).toEqual([
      await page.evaluate(() => window.runtimeLab.engine.interaction.focusedId),
    ]);
  });
});

test('selects by touch tap and suppresses selection for pinch and cancellation', async ({
  page,
}) => {
  await mountScene(page);
  const { x, y } = await nodePoint(page);
  const projectNext = () =>
    page.evaluate(() => window.runtimeLab.engine.project(2.5, 1.5, 0, { x: 0, y: 0 }));
  const before = await projectNext();
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
    const first = { id: 1, x, y };
    const second = { id: 2, x: x + 24, y };

    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [first] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    expect(await selection(page)).toEqual(['test-0']);
    await page.evaluate(() => window.runtimeLab.engine.interaction.clearSelection());

    const button = (await page.locator('#sentinel').boundingBox())!;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [
        first,
        { id: 2, x: button.x + button.width / 2, y: button.y + button.height / 2 },
      ],
    });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    expect(await selection(page)).toEqual([]);

    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [first, second],
    });
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [first, { ...second, x: x + 46 }],
    });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    expect(await selection(page)).toEqual([]);
    // The stationary contact keeps its world point while pitch increases.
    const after = await nodePoint(page);
    expect(Math.abs(after.x - x)).toBeLessThan(1);
    expect((await projectNext()).x - after.x).toBeGreaterThan(before.x - x);

    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ id: 1, ...after }],
    });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    expect(await selection(page)).toEqual([]);
  } finally {
    await cdp.detach();
  }
});

test('switches running camera flights between explicit and system motion preferences', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.mount({
      scene: lab.layout.packScene(lab.scene()),
      viewMode: 'plan',
      reducedMotion: false,
    });
  });
  await rendered(page);

  const start = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 60 }, 60_000);
    return engine.getStats().frameId;
  });
  await rendered(page, start);
  expect(await nodePoint(page)).not.toEqual({ x: 320, y: 210 });
  await page.evaluate(() => window.runtimeLab.engine.setReducedMotion('system'));
  expect(await nodePoint(page)).toEqual({ x: 320, y: 210 });
  await expect.poll(() => page.evaluate(() => window.runtimeLab.engine.getStats().idle)).toBe(true);

  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() => window.runtimeLab.ticks(2));
  const next = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    engine.flyTo({ centerU: 3.5, centerV: 1.5, zoom: 60 }, 60_000);
    return engine.getStats().frameId;
  });
  await rendered(page, next);
  expect(await nodePoint(page)).not.toEqual({ x: 200, y: 210 });
  await page.evaluate(() => window.runtimeLab.engine.setReducedMotion(true));
  expect(await nodePoint(page)).toEqual({ x: 200, y: 210 });
  await expect.poll(() => page.evaluate(() => window.runtimeLab.engine.getStats().idle)).toBe(true);
});

for (const reverted of [false, true]) {
  test(`keeps the wheel anchor when the pending viewport ${reverted ? 'reverts' : 'settles'}`, async ({
    page,
  }) => {
    await runtimePage(page);
    await page.evaluate(() => {
      const { host, layout, mount, scene } = window.runtimeLab;
      Object.assign(host.style, { width: '320px', height: '200px' });
      const engine = mount({ scene: layout.packScene(scene()), viewMode: 'plan' });
      engine.flyTo({ centerU: 0, centerV: 0, zoom: 100 }, 0);
    });
    await rendered(page);
    const before = await page.evaluate((reverted) => {
      const { engine, host, canvas } = window.runtimeLab;
      const { frameId } = engine.getStats();
      host.style.width = '640px';
      for (const deltaY of reverted ? [-100] : [-100, -100]) {
        canvas.dispatchEvent(
          new WheelEvent('wheel', {
            clientX: 120,
            clientY: 100,
            deltaY,
            bubbles: true,
            cancelable: true,
          }),
        );
      }
      engine.setViewMode('plan');
      if (reverted) {
        host.style.width = '320px';
      }
      return frameId;
    }, reverted);
    await rendered(page, before);
    const x = await page.evaluate(
      (u) => window.runtimeLab.engine.project(u, 0, 0, { x: 0, y: 0 }).x,
      reverted ? -0.4 : -1,
    );
    expect(x).toBeCloseTo(120, 8);
  });
}

test('picks the displayed camera when a pan is waiting for its frame', async ({ page }) => {
  await mountScene(page, 'isometric');
  const before = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 80 }, 0);
    return engine.getStats().frameId;
  });
  await rendered(page, before);
  const point = await nodePoint(page, 1);
  await page.mouse.move(point.x, point.y);
  await expect.poll(() => hover(page)).toBe('test-0');
  const displayed = await page.evaluate(() => {
    const { engine, holdFrames } = window.runtimeLab;
    holdFrames(true);
    engine.panBy(120, 0);
    return engine.getStats().frameId;
  });
  await page.mouse.click(point.x, point.y);
  expect(await selection(page)).toEqual(['test-0']);
  expect(await page.evaluate(() => window.runtimeLab.engine.getStats().frameId)).toBe(displayed);
  await page.evaluate(() => window.runtimeLab.holdFrames(false));
  await rendered(page, displayed);
  await page.mouse.click(point.x, point.y);
  expect(await selection(page)).not.toEqual(['test-0']);
});

test('uses canceled travel for tap classification without applying its camera delta', async ({
  page,
}) => {
  await mountScene(page);
  const { x, y } = await nodePoint(page);
  const cancelAt = Math.round(x) + 24;
  await page.evaluate((cancelAt) => {
    window.addEventListener(
      'pointermove',
      (event) => {
        if (event.buttons && event.clientX === cancelAt) {
          event.preventDefault();
        }
      },
      { capture: true },
    );
  }, cancelAt);
  const startX = Math.round(x);
  await page.mouse.move(startX, y);
  await page.mouse.down();
  await page.mouse.move(cancelAt, y);
  expect((await nodePoint(page)).x).toBeCloseTo(x);
  await page.mouse.move(cancelAt + 1, y);
  expect((await nodePoint(page)).x).toBeCloseTo(x + 1);
  await page.mouse.move(startX, y);
  await page.mouse.up();
  expect(await selection(page)).toEqual([]);
});

test('drops queued pointer notifications when a callback invalidates the displayed scene', async ({
  page,
}) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    const events: string[] = [];
    function record(event: string) {
      events.push(event);
      lab.host.dataset['releaseEvents'] = JSON.stringify(events);
    }
    const engine = lab.mount({
      scene: lab.layout.packScene(lab.scene()),
      viewMode: 'plan',
      interaction: {
        defaultSelection: ['test-0'],
        onSelectionChange() {
          record('selection');
          engine.setScene(lab.layout.packScene(lab.scene(200)));
        },
        onBackgroundClick() {
          record('background');
        },
      },
    });
  });
  await rendered(page);
  await page.mouse.click(2, 2);
  expect(await selection(page)).toEqual([]);
  await expect(page.locator('#host')).toHaveAttribute('data-release-events', '["selection"]');
});

for (const change of ['an isometric edit', 'a WorldPack replacement'] as const) {
  test(`picks the shown plan after ${change}`, async ({ page }) => {
    await mountScene(page);
    const point = await nodePoint(page);
    const displayed = await page.evaluate((change) => {
      const lab = window.runtimeLab;
      const engine = lab.engine;
      lab.holdFrames(true);
      if (change === 'an isometric edit') {
        engine.patchAttribute('test-0', 'metric', 1);
      } else {
        engine.setWorldPack(lab.api.Prisms);
      }
      engine.panBy(400, 0);
      return engine.getStats().frameId;
    }, change);
    await page.mouse.click(point.x, point.y);
    expect(await selection(page)).toEqual(['test-0']);
    expect(await page.evaluate(() => window.runtimeLab.engine.getStats().frameId)).toBe(displayed);
    await page.evaluate(() => window.runtimeLab.holdFrames(false));
    await rendered(page, displayed);
    await page.mouse.click(point.x, point.y);
    expect(await selection(page)).not.toEqual(['test-0']);
  });
}

test('delivers only stable plan taps when onFrame replaces the WorldPack', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.mount({
      scene: lab.layout.packScene(lab.scene()),
      viewMode: 'plan',
      interaction: {
        onSelectionChange(event) {
          lab.host.dataset.mode = event.mode;
        },
      },
      onFrame() {
        if (lab.host.dataset.replacePack !== undefined) {
          delete lab.host.dataset.replacePack;
          lab.engine.setWorldPack(lab.pack());
          lab.engine.panBy(400, 0);
        }
      },
    });
  });
  await rendered(page);
  const old = await nodePoint(page);
  const displayed = await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.holdFrames(true);
    lab.host.style.width = '700px';
    lab.host.dataset.replacePack = '';
    return lab.engine.getStats().frameId;
  });
  await expect.poll(async () => (await nodePoint(page)).x).toBeCloseTo(old.x + 30);
  const resized = await nodePoint(page);
  // The stretched and the newly rendered footprints overlap at this midpoint.
  // The new center still lies outside the stretched footprint before drawing.
  const stretched = (old.x * 700) / 640;
  await page.mouse.click((stretched + resized.x) / 2, resized.y);
  await page.keyboard.down('Shift');
  await page.mouse.click(resized.x, resized.y);
  await page.keyboard.up('Shift');
  expect(await selection(page)).toEqual([]);
  await page.evaluate(() => window.runtimeLab.holdFrames(false));
  await rendered(page, displayed + 1);
  expect(await selection(page)).toEqual(['test-0']);
  await expect(page.locator('#host')).toHaveAttribute('data-mode', 'replace');
});

for (const timing of ['during press', 'during release', 'from onFrame'] as const) {
  test(`preserves an isometric tap through a resize ${timing}`, async ({ page }) => {
    await runtimePage(page);
    await page.evaluate((timing) => {
      const { layout, host, mount, api } = window.runtimeLab;
      Object.assign(host.style, { width: '220px', height: '180px' });
      let resizeNextFrame = false;
      function resize(): void {
        Object.assign(host.style, { width: '200px', height: '180px' });
      }
      const engine = mount({
        scene: layout.packScene(layout.buildFlatScene({ nodeCount: 100 })),
        viewMode: 'isometric',
        onFrame() {
          if (resizeNextFrame) {
            resizeNextFrame = false;
            resize();
          }
        },
        interaction: {
          onBackgroundClick() {
            host.dataset.background = 'clicked';
          },
        },
      });
      const { minU, maxU, minV, maxV } = engine.interaction.getTarget('node-0')!.bounds;
      engine.flyTo({ centerU: (minU + maxU) / 2, centerV: (minV + maxV) / 2, zoom: 150 }, 0);
      if (timing === 'during press') {
        window.addEventListener('pointerdown', resize, { capture: true, once: true });
      }
      window.addEventListener(
        'pointerup',
        () => {
          if (timing === 'during release') {
            resize();
          } else if (timing === 'from onFrame') {
            resizeNextFrame = true;
          }
          engine.setWorldPack(api.Prisms);
        },
        { capture: true, once: true },
      );
    }, timing);
    await rendered(page);
    await page.mouse.move(106, 80);
    expect(await hover(page)).toBe('node-0');
    await page.mouse.down();
    if (timing === 'during press') {
      await expect
        .poll(() => page.evaluate(() => window.runtimeLab.gl.drawingBufferWidth))
        .toBe(200);
    }
    await page.mouse.move(109, 80);
    await page.mouse.up();
    await expect.poll(() => selection(page)).toEqual(['node-0']);
    expect(await page.locator('#host').getAttribute('data-background')).toBeNull();
  });
}

test('never assigns a press to a new tower while the shown silhouette is unavailable', async ({
  page,
}) => {
  await mountScene(page, 'isometric');
  const before = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    engine.flyTo({ centerU: 2.5, centerV: 1.5, zoom: 80 }, 0);
    return engine.getStats().frameId;
  });
  await rendered(page, before);
  const tower = await nodePoint(page, 2.95);
  await page.mouse.move(tower.x, tower.y);
  expect(await hover(page)).not.toBe('test-0');
  const displayed = await page.evaluate(() => {
    const { engine, holdFrames } = window.runtimeLab;
    holdFrames(true);
    engine.interaction.select('test-1');
    engine.patchAttribute('test-0', 'metric', 1);
    return engine.getStats().frameId;
  });
  await page.mouse.click(tower.x, tower.y);
  expect(await selection(page)).toEqual(['test-1']);
  await page.evaluate(() => window.runtimeLab.holdFrames(false));
  await rendered(page, displayed);
  await expect.poll(() => hover(page)).toBe('test-0');
  expect(await selection(page)).toEqual(['test-1']);
  await page.mouse.click(tower.x, tower.y);
  expect(await selection(page)).toEqual(['test-0']);
});

for (const path of ['direct', 'LOD']) {
  for (const nested of ['focus', 'blur', 'move'] as const) {
    test(`preserves the latest ${path} hover across a nested ${nested}`, async ({ page }) => {
      await runtimePage(page, { manual: true });
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      const probe = await page.evaluateHandle(
        ({ path, nested }) => {
          const { layout, mount } = window.runtimeLab;
          const scene = layout.packScene(
            layout.layoutGraph({
              containers: [{ id: 'owner', parentId: null }],
              nodes: [{ id: 'tower', containerId: 'owner' }],
              landmarks: [],
              edges: [],
            }).scene,
          );
          const changes: (string | null)[] = [];
          const engine = mount({
            scene,
            ...(path === 'LOD' && { lod: { maxInstances: 4096 } }),
            viewMode: 'plan',
            interaction: { onHoverChange: (event) => changes.push(event.next?.id ?? null) },
          });
          engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 60 }, 0);
          const surface = window.runtimeLab.canvas.parentElement!;
          const fragment = scene.fragments[0]!;
          let fired = false;
          function arm() {
            surface.focus();
            // A leave rebuilds the selected owner's bounds. A move onto
            // the tower reads the container ID while validating the hit.
            const field = nested === 'focus' ? 'u' : 'logicalContainerId';
            const value = fragment[field];
            Object.defineProperty(fragment, field, {
              get() {
                if (!fired) {
                  fired = true;
                  if (nested === 'focus') {
                    engine.interaction.setFocus('tower');
                  } else if (nested === 'blur') {
                    surface.blur();
                  } else {
                    surface.dispatchEvent(
                      new PointerEvent('pointermove', {
                        pointerType: 'mouse',
                        clientX: 1,
                        clientY: 1,
                      }),
                    );
                  }
                }
                return value;
              },
            });
          }
          return { arm, changes, fired: () => fired };
        },
        { path, nested },
      );
      await startFrames(page);
      const leave = nested === 'focus';
      if (leave) {
        const { x, y } = await page.evaluate(() =>
          window.runtimeLab.engine.project(0.4, 0.4, 0, { x: 0, y: 0 }),
        );
        await page.mouse.click(x, y);
        expect(await selection(page)).toEqual(['owner']);
      } else {
        await page.mouse.move(1, 1);
      }
      expect(await hover(page)).toBe(leave ? 'owner' : null);
      await probe.evaluate(({ arm }) => {
        window.runtimeLab.step();
        arm();
      });
      const { x, y } = leave ? { x: 720, y: 460 } : await nodePoint(page);
      await page.mouse.move(x, y);
      const result = await probe.evaluate(({ fired, changes }) => {
        const { engine, step } = window.runtimeLab;
        step();
        engine.panBy(1, 1);
        engine.interaction.clearSelection();
        const { idle } = step();
        return { fired: fired(), changes, focus: engine.interaction.focusedId, idle };
      });
      expect(errors).toEqual([]);
      expect(result).toEqual({
        fired: true,
        changes: leave ? ['owner', null] : [],
        focus: leave ? 'tower' : null,
        idle: true,
      });
      expect(await hover(page)).toBeNull();
    });
  }

  for (const phase of ['hover', 'press', 'release check', 'release hit']) {
    test(`rechecks a shape edit during a ${path} ${phase} pick`, async ({ page }) => {
      await runtimePage(page, { manual: true });
      const probe = await page.evaluateHandle(
        ({ path, phase }) => {
          const { layout, mount } = window.runtimeLab;
          const scene = layout.packScene(
            layout.layoutGraph({
              containers: [{ id: 'owner', parentId: null }],
              nodes: [{ id: 'tower', containerId: 'owner' }],
              landmarks: [],
              edges: [],
            }).scene,
          );
          const clicks: string[] = [];
          const engine = mount({
            scene,
            ...(path === 'LOD' && { lod: { maxInstances: 4096 } }),
            viewMode: 'isometric',
            interaction: {
              onSelectionChange: (event) => clicks.push(event.source),
            },
          });
          engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 12 }, 0);
          const node = scene.nodes[0]!;
          // A release checks the ID before resolving the complete click hit.
          // Only the latter needs the container of a stable object.
          const field = phase === 'release hit' ? 'containerId' : 'attributes';
          const value = node[field];
          let edited = false;
          function arm() {
            Object.defineProperty(node, field, {
              get() {
                if (!edited) {
                  edited = true;
                  engine.patchAttribute('tower', 'metric', 1);
                }
                return value;
              },
            });
          }
          return { arm, clicks, edited: () => edited };
        },
        { path, phase },
      );
      await startFrames(page);
      // The base stays on the tower. Its new top covers the owner's ground.
      const base = phase === 'release hit';
      const { x, y } = await nodePoint(page, base ? 0.36 : 0.995);
      await page.mouse.move(x, y);
      const initial = base ? 'tower' : 'owner';
      expect(await hover(page)).toBe(initial);
      if (phase.startsWith('release')) {
        await page.mouse.down();
      }
      await probe.evaluate(({ arm }) => arm());
      if (phase === 'hover') {
        await page.mouse.move(x, y);
      } else if (phase === 'press') {
        await page.mouse.down();
      } else {
        await page.mouse.up();
      }
      expect(await probe.evaluate(({ edited }) => edited())).toBe(true);
      expect(await hover(page)).toBe(initial);
      expect(await selection(page)).toEqual([]);
      await page.evaluate((phase) => {
        const { engine, step } = window.runtimeLab;
        if (phase === 'release check') {
          // A transient edit never reached the screen. The owner kept the tap.
          engine.patchAttribute('tower', 'metric', 0);
        }
        step();
      }, phase);
      if (phase === 'press') {
        await page.mouse.up();
      }
      expect(await hover(page)).toBe(phase === 'release check' ? 'owner' : 'tower');
      expect(await selection(page)).toEqual(phase.startsWith('release') ? [initial] : []);
      expect(await probe.evaluate(({ clicks }) => clicks)).toEqual(
        phase.startsWith('release') ? ['pointer'] : [],
      );
    });
  }
}

for (const scenario of [
  'in order',
  'across reentrant replacement',
  'after an observer throws',
] as const) {
  test(`reconciles deferred taps ${scenario}`, async ({ page }) => {
    await runtimePage(page);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const selected: string[][] = [];
    await page.exposeFunction('recordRuntimeTap', (ids: string[]) => {
      selected.push(ids);
    });
    await page.evaluate((scenario) => {
      const lab = window.runtimeLab;
      const record = Reflect.get(window, 'recordRuntimeTap') as (
        ids: readonly string[],
      ) => Promise<void>;
      lab.mount({
        scene: lab.layout.packScene(lab.scene()),
        worldPack: lab.pack(),
        interaction: {
          onSelectionChange(event) {
            if (event.source === 'pointer') {
              record(event.next).catch((error: unknown) => reportError(error));
              if (event.target?.id === 'test-0') {
                if (scenario === 'across reentrant replacement') {
                  lab.engine.setScene(lab.layout.packScene(lab.scene(0, 2, 1)));
                } else if (scenario === 'after an observer throws') {
                  throw new Error('test tap observer');
                }
              }
            }
          },
        },
      });
    }, scenario);
    await rendered(page);
    const before = await page.evaluate(() => {
      const { engine } = window.runtimeLab;
      engine.flyTo({ centerU: 2.5, centerV: 1.5, zoom: 80 }, 0);
      return engine.getStats().frameId;
    });
    await rendered(page, before);

    const first = await nodePoint(page, 0.5);
    await page.mouse.move(first.x, first.y);
    expect(await hover(page)).toBe('test-0');
    const pending = await page.evaluate(() => {
      const { engine, holdFrames, host } = window.runtimeLab;
      holdFrames(true);
      // The canvas stretches slightly. Both addresses stay valid while
      // dispatch waits for the next presentation at the settled size.
      host.style.width = '642px';
      return {
        second: engine.project(3.5, 1.5, 0.5, { x: 0, y: 0 }),
        frame: engine.getStats().frameId,
      };
    });
    for (const { x, y } of [first, pending.second]) {
      await page.mouse.click(x, y);
    }
    expect(await selection(page)).toEqual([]);
    expect(selected).toEqual([]);
    expect(await page.evaluate(() => window.runtimeLab.engine.getStats().frameId)).toBe(
      pending.frame,
    );
    await page.evaluate(() => window.runtimeLab.holdFrames(false));
    await rendered(page, pending.frame);
    await page.evaluate(() => window.runtimeLab.ticks(2));
    expect(selected).toEqual(
      scenario === 'across reentrant replacement' ? [['test-0']] : [['test-0'], ['test-1']],
    );
    expect(errors).toEqual(scenario === 'after an observer throws' ? ['test tap observer'] : []);
  });
}

test('uses the presented preview clip for stationary hover, native wheel, and tap eligibility', async ({
  page,
}) => {
  await mountScene(page);
  const { x, y } = await nodePoint(page);
  async function setPreview(clip: 'outside' | 'inside' | null): Promise<void> {
    const frame = await page.evaluate(
      ({ x, y, clip }) => {
        const { engine } = window.runtimeLab;
        const id = engine.getStats().frameId;
        engine.setPreviews(
          clip === null
            ? []
            : [
                {
                  key: 'overlay',
                  specimenId: engine.specimens[0]!.id,
                  rectCss: { x: x - 20, y: y - 20, width: 40, height: 40 },
                  clipCss:
                    clip === 'inside'
                      ? { x: x - 8, y: y - 8, width: 16, height: 16 }
                      : { x: x - 20, y: y - 20, width: 8, height: 8 },
                  mode: 'plan',
                },
              ],
        );
        return id;
      },
      { x, y, clip },
    );
    await rendered(page, frame);
  }

  await setPreview('outside');
  await page.mouse.move(x, y);
  await expect.poll(() => hover(page)).toBe('test-0');
  await page.mouse.down();
  await setPreview('inside');
  await setPreview(null);
  await page.mouse.up();
  expect(await selection(page)).toEqual([]);
  expect(await hover(page)).toBe('test-0');

  await setPreview('inside');
  expect(await hover(page)).toBeNull();
  const wheel = await page.evaluate(
    ({ x, y }) => {
      const { canvas } = window.runtimeLab;
      const event = new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        deltaY: -120,
      });
      canvas.dispatchEvent(event);
      return event.defaultPrevented;
    },
    { x, y },
  );
  expect(wheel).toBe(false);
  await page.mouse.click(x, y);
  expect(await selection(page)).toEqual([]);
  expect(await nodePoint(page)).toEqual({ x, y });

  await setPreview('outside');
  await expect.poll(() => hover(page)).toBe('test-0');
  await page.mouse.click(x, y);
  expect(await selection(page)).toEqual(['test-0']);
});

for (const initial of [10, 24]) {
  test(
    'rechecks a direct press using the displayed detail at zoom ' + initial,
    async ({ page }) => {
      await runtimePage(page);
      await page.evaluate(() => {
        const lab = window.runtimeLab;
        lab.mount({ scene: lab.layout.packScene(lab.scene(0, 1)), viewMode: 'isometric' });
      });
      await rendered(page);
      async function pose(center: number, zoom: number) {
        const previous = await page.evaluate(
          ({ center, zoom }) => {
            const { engine } = window.runtimeLab;
            const { frameId } = engine.getStats();
            engine.flyTo({ centerU: center, centerV: center, zoom }, 0);
            return frameId;
          },
          { center, zoom },
        );
        await rendered(page, previous);
        expect(await page.evaluate(() => window.runtimeLab.engine.getStats().detail)).toBe(
          zoom === 10 ? 'coarse' : 'full',
        );
      }
      await pose(1.5, initial);
      const { x, y } = await nodePoint(page);
      await page.mouse.move(x, y);
      await page.mouse.down();
      // At this point the Coarse shell still covers the center, while the Full shape misses.
      await pose(-0.2, initial === 10 ? 24 : 10);
      await pose(1.5, initial);
      await page.mouse.up();
      expect(await selection(page)).toEqual(initial === 10 ? [] : ['test-0']);
    },
  );
}
