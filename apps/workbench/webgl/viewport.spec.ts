import { expect, test, type Page } from '@playwright/test';
import type { ViewMode, ViewportCamera } from 'strategl';

declare global {
  interface Window {
    camera: ViewportCamera;
    detachViewport: () => void;
    refreshSize: () => void;
    framesDrawn: number;
  }
}

async function mount(page: Page, mode: ViewMode = 'isometric', css = '') {
  await page.route('https://viewport.test/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (/^\/[\w-]+\.mjs$/.test(path)) {
      await route.fulfill({
        path: '../../packages/strategl/dist' + path,
        contentType: 'text/javascript',
      });
      return;
    }
    await route.fulfill({
      contentType: 'text/html',
      body: `
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <script type="importmap">{"imports":{"strategl":"/index.mjs"}}</script>
      <style>
        body { margin: 0 } #host { position: absolute; left: 30px; top: 20px; transform-origin: 0 0 }
        #surface { width: 200px; height: 100px; touch-action: none } ${css}
      </style>
      <div id="host"><div id="surface" tabindex="0"><input style="width: 20px"></div></div>`,
    });
  });
  await page.goto('https://viewport.test/');
  return page.evaluate(async (initialMode) => {
    const { attachViewportNavigation, createFrameLoop, createViewportCamera } =
      await import('strategl');
    window.framesDrawn = 0;
    const loop = createFrameLoop((t) => {
      if (camera.advance(t)) {
        loop.invalidate();
      }
      window.framesDrawn++;
    });
    const camera = createViewportCamera({ mode: initialMode, invalidate: loop.invalidate });
    window.camera = camera;
    const nav = attachViewportNavigation(document.getElementById('surface')!, camera);
    window.refreshSize = () => nav.refreshSize();
    window.detachViewport = () => {
      nav.dispose();
      loop.dispose();
    };
    return [camera.widthCss, camera.heightCss];
  }, mode);
}

async function pose(page: Page) {
  return page.evaluate(
    () => [window.camera.centerU, window.camera.centerV, window.camera.zoom] as const,
  );
}

test('refresh restores the observed border box after a rounded transform estimate', async ({
  page,
}) => {
  await mount(
    page,
    'plan',
    '#host { transform: scale(1.1100049,1) } #surface { width: 3600.484375px }',
  );
  const width = () => page.evaluate(() => window.camera.widthCss);
  await expect.poll(width).toBe(3600.484375);
  await page.evaluate(() => window.refreshSize());
  await expect.poll(width).toBe(3600.484375);
});

test('a queued observation cannot roll back a newer synchronous refresh', async ({ page }) => {
  await mount(page, 'plan', '#surface { width: 640px }');
  const widths = await page.evaluate(async () => {
    const { attachViewportNavigation, createViewportCamera } = await import('strategl');
    window.detachViewport();
    const surface = document.querySelector<HTMLElement>('#surface')!;
    const widths: number[] = [];
    const camera = createViewportCamera({
      invalidate() {
        widths.push(camera.widthCss);
      },
    });
    const nav = attachViewportNavigation(surface, camera);
    requestAnimationFrame(() => {
      surface.style.width = '200px';
      setTimeout(() => {
        surface.style.width = '300px';
        nav.refreshSize();
      });
    });
    for (let i = 0; i < 10; i++) {
      await new Promise<void>((done) => requestAnimationFrame(() => done()));
    }
    nav.dispose();
    return widths;
  });
  expect(widths).toEqual([640, 300]);
});

test('uses the same current scale for pan with or without a final move event', async ({ page }) => {
  await mount(page, 'plan', '#host { transform: scale(2) }');
  const cdp = await page.context().newCDPSession(page);
  try {
    const surfacePosition = () =>
      page.evaluate(() => window.camera.project(0, 0, 0, { x: 0, y: 0 }).x);
    for (const move of [undefined, 120, 124]) {
      const start = await page.evaluate(() => {
        const host = document.querySelector<HTMLElement>('#host')!;
        host.style.transform = 'scale(2)';
        window.camera.flyTo({ centerU: 0, centerV: 0, zoom: 1 }, 0);
        return window.camera.project(0, 0, 0, { x: 0, y: 0 }).x;
      });
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: 100,
        y: 80,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      await page.locator('#host').evaluate((host) => {
        host.style.transform = 'scale(4)';
      });
      if (move !== undefined) {
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: move,
          y: 80,
          button: 'left',
          buttons: 1,
        });
      }
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: 124,
        y: 80,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });
      expect(await surfacePosition()).toBeCloseTo(start + 6);
    }
  } finally {
    await cdp.detach();
  }
});

test('applies the release delta of a captured drag beyond the viewport', async ({ page }) => {
  await mount(page, 'plan', '#host { transform: scaleX(4) } #surface { width: 80px }');
  const cdp = await page.context().newCDPSession(page);
  try {
    const surfacePosition = () =>
      page.evaluate(() => window.camera.project(0, 0, 0, { x: 0, y: 0 }).x);
    const start = await surfacePosition();
    await page.mouse.move(318, 80);
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: 318,
      y: 80,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: 338,
      y: 80,
      button: 'left',
      buttons: 1,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: 358,
      y: 80,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
    expect(await surfacePosition()).toBeCloseTo(start + 10);
  } finally {
    await cdp.detach();
  }
});

for (const mode of ['isometric', 'plan'] as const) {
  test(`tracks the wheel anchor, drag and focused screen axes in ${mode}`, async ({ page }) => {
    await mount(page, mode, '#host { transform: scale(2) }');
    const before = await pose(page);
    const anchor = await page.evaluate(() =>
      window.camera.unproject(140, 60, 0, { u: 0, v: 0, z: 0 }),
    );
    // Local (140,60) under transform, away from the focused editor.
    await page.mouse.move(310, 140);
    await page.mouse.wheel(0, -100);
    await expect.poll(async () => (await pose(page))[2]).toBeCloseTo(before[2] * Math.exp(0.2), 9);
    const projected = () =>
      page.evaluate((p) => window.camera.project(p.u, p.v, 0, { x: 0, y: 0 }), anchor);
    expect((await projected()).x).toBeCloseTo(140, 9);
    expect((await projected()).y).toBeCloseTo(60, 9);
    await page.mouse.down();
    await page.mouse.move(350, 120);
    await page.mouse.up();
    expect((await projected()).x).toBeCloseTo(160, 9);
    expect((await projected()).y).toBeCloseTo(50, 9);
    await page.keyboard.press('ArrowRight');
    expect((await projected()).x).toBeCloseTo(112, 9);
    expect((await projected()).y).toBeCloseTo(50, 9);
    await page.keyboard.press('=');
    expect((await pose(page))[2]).toBeCloseTo(before[2] * Math.exp(0.2) * 1.25, 9);
    await page.locator('input').focus();
    const untouched = await pose(page);
    await page.keyboard.press('ArrowLeft');
    expect(await pose(page)).toEqual(untouched);

    // Transforms do not cause layout resizes. Read the new visual rect on the next event.
    await page.locator('#host').evaluate((el) => {
      el.style.transform = 'scale(1.5)';
    });
    await page.mouse.move(180, 95);
    await page.mouse.wheel(0, 100);
    await expect.poll(async () => (await pose(page))[2]).toBeLessThan(untouched[2]);
    expect((await pose(page)).slice(0, 2)).toEqual(untouched.slice(0, 2));
  });
}

test('updates fractional physical dimensions, tracks reduced motion and detaches the host', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(
    await mount(
      page,
      'plan',
      '#surface { display: none; writing-mode: vertical-rl; padding: 2px; border: 1px solid; width: 201.5px }',
    ),
  ).toEqual([0, 0]);
  const surface = page.locator('#surface');
  await surface.evaluate((el) => {
    el.style.display = 'block';
  });
  await expect
    .poll(() => page.evaluate(() => [window.camera.widthCss, window.camera.heightCss]))
    .toEqual([207.5, 106]);
  const start = await page.evaluate(() => {
    const before = window.framesDrawn;
    window.camera.flyTo({ centerU: 10, centerV: 20, zoom: 128 });
    return before;
  });
  await expect.poll(() => page.evaluate(() => window.framesDrawn)).toBe(start + 1);
  expect(await pose(page)).toEqual([10, 20, 128]);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await page.evaluate(() => window.camera.flyTo({ centerU: 50, centerV: -2, zoom: 32 }, 60_000));
  expect((await pose(page))[2]).toBeGreaterThan(32);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(() => pose(page)).toEqual([50, -2, 32]);
  const drawn = await page.evaluate(() => {
    window.detachViewport();
    window.detachViewport();
    return window.framesDrawn;
  });
  await surface.evaluate((el) => {
    el.style.width = '400px';
  });
  await surface.focus();
  await page.keyboard.press('ArrowRight');
  await page.mouse.move(140, 100);
  await page.mouse.wheel(0, 100);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  expect(await pose(page)).toEqual([50, -2, 32]);
  expect(await page.evaluate(() => [window.camera.widthCss, window.framesDrawn])).toEqual([
    207.5,
    drawn,
  ]);
});

for (const dpr of [1, 2, 3]) {
  test(`keeps both projection scales in CSS pixels at DPR ${dpr}`, async ({ browser }) => {
    const context = await browser.newContext({ deviceScaleFactor: dpr });
    try {
      const page = await context.newPage();
      const size = await mount(
        page,
        'isometric',
        '#surface { box-sizing: content-box; width: 200.5px; padding: 2px; border: 1px solid }',
      );
      expect(size).toEqual([206.5, 106]);
      const metrics = await page.evaluate(() => {
        const cam = window.camera;
        const iso = cam.cellPitchCss();
        const isoPoint = cam.project(1, 0, 0, { x: 0, y: 0 });
        cam.setViewMode('plan');
        return [
          window.devicePixelRatio,
          iso,
          isoPoint.x,
          isoPoint.y,
          cam.cellPitchCss(),
          cam.project(1, 0, 0, { x: 0, y: 0 }).x,
        ];
      });
      expect(metrics).toEqual([dpr, Math.sqrt(1280), 135.25, 69, 32, 135.25]);
    } finally {
      await context.close();
    }
  });
}

async function touchInput(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 3 });
  return (
    type: 'touchStart' | 'touchEnd' | 'touchMove' | 'touchCancel',
    points: [number, number, number][],
  ) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: points.map(([id, x, y]) => ({ id, x: 30 + 2 * x, y: 20 + 2 * y })),
    });
}

test('keeps the previous pinch midpoint under the moving pair on a scaled surface', async ({
  page,
}) => {
  await mount(page, 'plan', '#host { transform: scale(2) }');
  const touch = await touchInput(page);
  const anchor = await page.evaluate(() =>
    window.camera.unproject(75, 50, 0, { u: 0, v: 0, z: 0 }),
  );
  await touch('touchStart', [
    [1, 50, 50],
    [2, 100, 50],
  ]);
  await touch('touchMove', [
    [1, 60, 60],
    [2, 160, 60],
  ]);
  await expect.poll(async () => (await pose(page))[2]).toBeCloseTo(64, 8);
  const position = await page.evaluate(
    (p) => window.camera.project(p.u, p.v, 0, { x: 0, y: 0 }),
    anchor,
  );
  expect(position.x).toBeCloseTo(110, 8);
  expect(position.y).toBeCloseTo(60, 8);
  await touch('touchEnd', []);
  const before = await pose(page);
  await touch('touchStart', [[3, 120, 70]]);
  await touch('touchCancel', []);
  expect(await pose(page)).toEqual(before);
});

test('normalizes wheel units, clamps extreme deltas and leaves modified shortcuts alone', async ({
  page,
}) => {
  await mount(page, 'plan');
  const results = await page.evaluate(() => {
    const surface = document.getElementById('surface')!;
    const wheel = (deltaMode: number, deltaY: number, ctrlKey = false) => {
      const e = new WheelEvent('wheel', {
        deltaMode,
        deltaY,
        ctrlKey,
        bubbles: true,
        cancelable: true,
        clientX: 130,
        clientY: 70,
      });
      surface.dispatchEvent(e);
      return [e.defaultPrevented, window.camera.zoom];
    };
    surface.focus();
    surface.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', ctrlKey: true, bubbles: true }),
    );
    return [
      wheel(1, -2),
      wheel(2, 1, true),
      wheel(2, 1e30),
      wheel(2, -1e30),
      window.camera.centerU,
    ];
  });
  expect(results).toEqual([
    [true, 32 * Math.exp(0.064)],
    [true, 32 * Math.exp(0.064) * Math.exp(-0.2)],
    [true, 1 / 256],
    [true, 4096],
    0,
  ]);
});

test('rebases drag across a collapsed visual rect and releases capture on blur and dispose', async ({
  page,
}) => {
  await mount(page, 'plan');
  const host = page.locator('#host');
  await page.mouse.move(130, 70);
  await page.mouse.down();
  const id = await page.evaluate(() => {
    const surface = document.getElementById('surface')!;
    // Chromium assigns pointerId 1 to its mouse.
    return surface.hasPointerCapture(1);
  });
  expect(id).toBe(true);
  await host.evaluate((el) => {
    el.style.transform = 'scale(0)';
  });
  await page.mouse.move(200, 100);
  await host.evaluate((el) => {
    el.style.transform = '';
  });
  await page.mouse.move(160, 70);
  expect(await pose(page)).toEqual([0, 0, 32]);
  await page.mouse.move(192, 70);
  expect(await pose(page)).toEqual([-1, 0, 32]);
  await page.locator('input').focus();
  await page.mouse.move(210, 70);
  expect(await pose(page)).toEqual([-1, 0, 32]);
  await page.mouse.up();
  await page.mouse.move(130, 70);
  await page.mouse.down();
  const captured = await page.evaluate(() => {
    const surface = document.getElementById('surface')!;
    const before = surface.hasPointerCapture(1);
    window.detachViewport();
    return [before, surface.hasPointerCapture(1)];
  });
  expect(captured).toEqual([true, false]);
  await page.mouse.move(190, 95);
  await page.mouse.up();
  expect(await pose(page)).toEqual([-1, 0, 32]);
});

test('pans two simultaneous contacts through a clamp and a transient coincidence', async ({
  page,
}) => {
  await mount(page, 'plan', '#host { transform: scale(2) }');
  const touch = await touchInput(page);
  for (const [zoom, spacing, delta] of [
    [4096, 50, 10],
    [32, 30, -30],
  ] as const) {
    await page.evaluate((z) => window.camera.flyTo({ centerU: 0, centerV: 0, zoom: z }, 0), zoom);
    await touch('touchStart', [
      [1, 70, 50],
      [2, 70 + spacing, 50],
    ]);
    await touch('touchMove', [
      [1, 70 + delta, 50],
      [2, 70 + spacing + delta, 50],
    ]);
    const [u, v, z] = await pose(page);
    expect(u).toBeCloseTo(-delta / zoom, 10);
    expect(v).toBeCloseTo(0, 10);
    expect(z).toBeCloseTo(zoom, 10);
    await touch('touchEnd', []);
  }
});

test('measures a fractional border box including reserved scrollbar gutters at attach', async ({
  page,
}) => {
  const sizes = await mount(
    page,
    'plan',
    '#host {transform: scale(2)} #surface {width:160.5px; padding:8px; border:2px solid; overflow:scroll; scrollbar-gutter:stable}',
  );
  expect(sizes).toEqual([180.5, 120]);
});

test('leaves navigation to an editor inside a shadow root', async ({ page }) => {
  await mount(page, 'plan');
  await page.locator('#surface').evaluate((el) => {
    const root = el.attachShadow({ mode: 'open' });
    root.innerHTML = '<input value="abcde">';
    const input = root.querySelector('input')!;
    input.focus();
    input.setSelectionRange(2, 2);
  });
  await page.keyboard.press('ArrowRight');
  expect(
    await page
      .locator('#surface')
      .evaluate((el) => el.shadowRoot!.querySelector('input')!.selectionStart),
  ).toBe(3);
  await page.mouse.move(60, 30);
  await page.mouse.down();
  await page.mouse.move(85, 30);
  await page.mouse.up();
  const wheelAllowed = await page.locator('#surface').evaluate((surface) =>
    surface.shadowRoot!.querySelector('input')!.dispatchEvent(
      new WheelEvent('wheel', {
        deltaY: -100,
        bubbles: true,
        cancelable: true,
        composed: true,
      }),
    ),
  );
  expect(wheelAllowed).toBe(true);
  expect(await pose(page)).toEqual([0, 0, 32]);
});

for (const onFocus of ['dispose', 'redirect'] as const) {
  test(`releases a newly captured pointer when focus handlers ${onFocus}`, async ({ page }) => {
    await mount(page, 'plan');
    await page.locator('#surface').evaluate((surface, action) => {
      surface.addEventListener(
        'focus',
        () => {
          if (action === 'dispose') {
            window.detachViewport();
          } else {
            surface.querySelector('input')!.focus();
          }
        },
        { once: true },
      );
    }, onFocus);
    await page.mouse.move(130, 70);
    await page.mouse.down();
    await page.mouse.move(180, 70);
    expect(await page.locator('#surface').evaluate((el) => el.hasPointerCapture(1))).toBe(false);
    expect(await pose(page)).toEqual([0, 0, 32]);
    await page.mouse.up();
  });
}

test('updates physical dimensions when only the writing axes change', async ({ page }) => {
  expect(
    await mount(
      page,
      'plan',
      '#surface { width:auto; height:auto; inline-size:280.5px; block-size:124.25px } #host.vertical { writing-mode:vertical-rl }',
    ),
  ).toEqual([280.5, 124.25]);
  await page.locator('#host').evaluate((el) => el.classList.add('vertical'));
  await expect
    .poll(() => page.evaluate(() => [window.camera.widthCss, window.camera.heightCss]))
    .toEqual([124.25, 280.5]);
  expect(
    await page.evaluate(() => {
      window.camera.fitBounds(
        { minU: 0, maxU: 10, minV: 0, maxV: 1, minZ: 0, maxHeightZ: 0 },
        { durationMs: 0 },
      );
      return window.camera.zoom;
    }),
  ).toBe(12.425);
  const sizes = await page.evaluate(() => {
    // A stylesheet rule can change without any DOM mutations.
    const sheet = document.styleSheets[0]!;
    sheet.insertRule('#surface {writing-mode:horizontal-tb}', sheet.cssRules.length);
    window.refreshSize();
    const before = [window.camera.widthCss, window.camera.heightCss];
    window.detachViewport();
    sheet.deleteRule(sheet.cssRules.length - 1);
    window.refreshSize();
    return [before, [window.camera.widthCss, window.camera.heightCss]];
  });
  expect(sizes).toEqual([
    [280.5, 124.25],
    [280.5, 124.25],
  ]);
});

test('measures the rendered border box across fractional padding and nested scales', async ({
  page,
}) => {
  for (const width of [0.109375, 160.109375]) {
    const size = await mount(
      page,
      'plan',
      `#host {transform:scale(1.75,2)} #surface {width:${width}px; height:20px; padding:0 .2px; scale:50% 125%}`,
    );
    const physical = await page.locator('#surface').evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return [rect.width / (1.75 * 0.5), rect.height / (2 * 1.25)];
    });
    expect(size).toEqual(physical);
    expect(physical[0]).toBeGreaterThan(0);
    const refreshed = await page.evaluate(() => {
      window.refreshSize();
      return [window.camera.widthCss, window.camera.heightCss];
    });
    expect(refreshed).toEqual(physical);
  }
});

test('follows writing axes after the mounted surface moves to a different parent', async ({
  page,
}) => {
  await mount(
    page,
    'plan',
    '#surface { width:auto; height:auto; inline-size:280.5px; block-size:124.25px } .vertical {writing-mode:vertical-rl}',
  );
  await page.evaluate(() => {
    const next = document.body.appendChild(document.createElement('section'));
    next.id = 'next';
    next.moveBefore(document.getElementById('surface')!, null);
  });
  await page.locator('#next').evaluate((el) => el.classList.add('vertical'));
  await expect
    .poll(() => page.evaluate(() => [window.camera.widthCss, window.camera.heightCss]))
    .toEqual([124.25, 280.5]);
  expect(
    await page.evaluate(() => {
      window.camera.fitBounds(
        { minU: 0, maxU: 10, minV: 0, maxV: 1, minZ: 0, maxHeightZ: 0 },
        { durationMs: 0 },
      );
      return window.camera.zoom;
    }),
  ).toBe(12.425);
});

for (const move of ['microtask', 'shadow-root'] as const) {
  test(`reconnects a surface after a ${move} move with unchanged logical dimensions`, async ({
    page,
  }) => {
    await mount(page, 'plan');
    await page.evaluate(async (kind) => {
      const s = document.getElementById('surface')!;
      s.style.cssText = 'width:auto;height:auto;inline-size:280.5px;block-size:124.25px';
      if (kind === 'shadow-root') {
        document.getElementById('host')!.attachShadow({ mode: 'open' }).append(s);
      }
      window.refreshSize();
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      const next = document.body.appendChild(document.createElement('section'));
      next.id = 'next';
      if (kind === 'microtask') {
        s.remove();
        await Promise.resolve();
      }
      next.append(s);
    }, move);
    await expect.poll(() => page.evaluate(() => window.camera.widthCss)).toBe(280.5);
    await page.locator('#next').evaluate((el) => {
      el.style.writingMode = 'vertical-rl';
    });
    await expect
      .poll(() => page.evaluate(() => [window.camera.widthCss, window.camera.heightCss]))
      .toEqual([124.25, 280.5]);
  });
}

test('measures a modal viewport inside the browser top layer', async ({ page }) => {
  await mount(page, 'plan', '#host {transform:scale(2)}');
  const sizes = await page.evaluate(() => {
    const s = document.getElementById('surface')!;
    const modal = document.getElementById('host')!.appendChild(document.createElement('dialog'));
    modal.append(s);
    modal.showModal();
    window.refreshSize();
    return [window.camera.widthCss, window.camera.heightCss];
  });
  expect(sizes).toEqual([200, 100]);
});

test('pans across text without starting native selection or drag', async ({ page }) => {
  await mount(page, 'plan');
  await page.locator('#surface').evaluate((surface) => {
    surface.textContent = 'Center (0.00, 0.00) viewport';
  });
  for (const x of [32, 48]) {
    await page.mouse.move(x, 28);
    await page.mouse.down();
    await page.mouse.move(x + 120, 28, { steps: 10 });
    await page.mouse.up();
  }
  expect(await pose(page)).toEqual([-240 / 32, 0, 32]);
  expect(await page.evaluate(() => getSelection()?.toString())).toBe('');
});

test('accepts navigation in a non-editable viewport embedded in an editor', async ({ page }) => {
  await mount(page, 'plan');
  await page.evaluate(() => {
    document.body.contentEditable = 'true';
    document.getElementById('host')!.contentEditable = 'false';
  });
  await page.locator('#surface').focus();
  await page.keyboard.press('ArrowRight');
  expect(await pose(page)).toEqual([1.5, 0, 32]);
  await page.mouse.move(130, 70);
  await page.mouse.down();
  await page.mouse.move(178, 70);
  await page.mouse.up();
  expect(await pose(page)).toEqual([0, 0, 32]);
  await page.mouse.wheel(0, -100);
  await expect.poll(async () => (await pose(page))[2]).toBeCloseTo(32 * Math.exp(0.2), 9);

  await page.locator('#surface').evaluate((surface) => {
    surface.setAttribute('contenteditable', 'true');
    surface.focus();
  });
  const before = await pose(page);
  await page.keyboard.press('ArrowRight');
  expect(await pose(page)).toEqual(before);
});

test('resumes pinch from the contact positions after a consumed move', async ({ page }) => {
  await mount(page, 'plan', '#host { transform: scale(2) }');
  const touch = await touchInput(page);
  const pair = (x: number): [number, number, number][] => [
    [1, 40, 50],
    [2, x, 50],
  ];
  await touch('touchStart', pair(100));
  await touch('touchMove', pair(120));
  const firstZoom = (32 * 80) / 60;
  await expect.poll(async () => (await pose(page))[2]).toBeCloseTo(firstZoom, 9);
  const surface = page.locator('#surface');
  await surface.evaluate((el) => {
    el.addEventListener(
      'pointermove',
      (event) => {
        event.preventDefault();
        el.setAttribute('data-move-consumed', '');
      },
      { capture: true, once: true },
    );
  });
  await touch('touchMove', pair(140));
  await expect(surface).toHaveAttribute('data-move-consumed', '');
  expect((await pose(page))[2]).toBeCloseTo(firstZoom, 9);
  await touch('touchMove', pair(141));
  await expect.poll(async () => (await pose(page))[2]).toBeCloseTo((firstZoom * 101) / 100, 9);
  await touch('touchEnd', []);
});

test('leaves label activation and disclosure controls to the browser', async ({ page }) => {
  await mount(page, 'plan');
  await page.locator('#surface').evaluate((surface) => {
    surface.innerHTML = `
      <label for="grid"><span>Show grid</span></label><input id="grid" type="checkbox">
      <details id="settings"><summary><span>Settings</span></summary>Grid size</details>
      <details id="implicit">Details content</details>`;
  });
  const checkbox = page.locator('#grid');
  await page.getByText('Show grid').click();
  await expect(checkbox).toBeChecked();
  await expect(checkbox).toBeFocused();
  await page.getByText('Settings').click();
  await expect(page.locator('#settings')).toHaveAttribute('open', '');
  await page.locator('#implicit').click({ position: { x: 8, y: 8 } });
  await expect(page.locator('#implicit')).toHaveAttribute('open', '');
  expect(await pose(page)).toEqual([0, 0, 32]);
});
