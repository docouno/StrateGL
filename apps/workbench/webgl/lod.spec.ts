import { expect, test, pixelDiff } from './app-fixture.js';
import { mountRenderer } from './renderer-fixture.js';
import type { ExperimentalLodBackend } from 'strategl';
import type { Appearance, Method } from '../src/lod/scene.js';
import type { Cut } from '../src/lod/city.js';

declare global {
  interface Window {
    lod: {
      backend: ExperimentalLodBackend;
      canvas: HTMLCanvasElement;
      prepare(this: void, look: Appearance): void;
      frame(
        this: void,
        pitch: number,
        u: number,
        v: number,
        look: Appearance,
        method: Method,
        t: number | null,
      ): { a: Cut; b: Cut };
    };
  }
}

for (const variant of ['normal', 'no-float'] as const) {
  test(`LOD hides rear geometry and preserves opaque coverage in ${variant}`, async ({ page }) => {
    await mountRenderer(page, variant);
    const result = await page.evaluate(async () => {
      const lab = window.renderLab;
      await lab.ready;
      lab.backend.dispose();
      const backend = lab.api.createExperimentalLodBackend(lab.canvas);
      await new Promise<void>((resolve, reject) => {
        function check() {
          if (backend.state === 'ready') {
            resolve();
            return;
          }
          if (backend.state === 'failed') {
            reject(backend.error ?? new Error('Backend failed'));
            return;
          }
          requestAnimationFrame(check);
        }
        check();
      });
      backend.setTemplate('box', lab.box());
      backend.setMaterialAtlas(lab.atlas());
      const stats = [];
      for (const mode of ['plan', 'isometric'] as const) {
        const rear = mode === 'plan' ? -2 : -2 - 2 * Math.sqrt(1.5);
        for (const id of ['red', 'blue']) {
          const tint = id === 'red' ? [1, 0, 0, 0] : [0, 0, 1, 0];
          // Opaque foreground first and a green sentinel entirely behind it.
          backend.setChunk(id, {
            ...lab.chunk([
              lab.volume([-2, -2, 2, 4, 4, 1, rear, rear, 0, 4, 4, 1], [...tint, 0, 1, 0, 0]),
            ]),
            geometryRevision: mode === 'plan' ? 1 : 2,
          });
        }
        const camera = lab.camera(mode, mode === 'plan' ? 16 : 24);
        const frame = lab.frame(camera, ['red'], [0, 0, 0, 0]);
        const rect = mode === 'plan' ? { x: 48, y: 48 } : { x: 48, y: 12 };
        for (const method of ['composite', 'bayer'] as const) {
          if (
            !backend.drawTransition(frame, {
              method,
              progress: 0.5,
              next: ['blue'],
              ...(method === 'composite' ? { clipCss: new DOMRectReadOnly(40, 8, 48, 64) } : {}),
            })
          ) {
            throw new Error('Transition missed');
          }
          const image = lab.image();
          let errors = 0,
            red = 0,
            blue = 0;
          for (let y = rect.y; y < rect.y + 16; y++) {
            for (let x = rect.x; x < rect.x + 32; x++) {
              const i = 4 * ((127 - y) * 128 + x);
              const r = image[i]!,
                g = image[i + 1]!,
                b = image[i + 2]!,
                a = image[i + 3]!;
              if (g !== 0 || a !== 255) {
                errors++;
              }
              if (method === 'composite') {
                if (Math.abs(r - b) > 1 || r < 170 || r > 190) {
                  errors++;
                }
              } else if (r > 230 && b === 0) {
                red++;
              } else if (b > 230 && r === 0) {
                blue++;
              } else {
                errors++;
              }
            }
          }
          stats.push({ method, errors, red, blue });
        }
      }
      backend.dispose();
      return stats;
    });
    for (const row of result) {
      expect(row.errors).toBe(0);
      if (row.method === 'bayer') {
        expect([row.red, row.blue]).toEqual([256, 256]);
      }
    }
  });
}

test('LOD frontier survives real DPR changes and scissoring preserves neighbouring pixels', async ({
  page,
}) => {
  await page.goto('https://workbench.test/?spike=lod&single');
  await page.waitForFunction(() => window.lod?.backend.state === 'ready');
  const session = await page.context().newCDPSession(page);
  const cuts = [];
  for (const dpr of [1, 2]) {
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: 640,
      height: 360,
      deviceScaleFactor: dpr,
      mobile: false,
    });
    const result = await page.evaluate(() => {
      const { backend, canvas, prepare, frame } = window.lod;
      const gl = canvas.getContext('webgl2')!;
      const sets = [];
      const draws: number[] = [];
      const draw = gl.drawElementsInstanced.bind(gl);
      gl.drawElementsInstanced = (...args) => {
        draws.push(args[4]);
        draw(...args);
      };
      for (const mode of ['plan', 'isometric'] as const) {
        const look: Appearance = {
          mode,
          theme: mode === 'plan' ? 'light' : 'dark',
          skin: mode === 'plan' ? 'roofs' : 'prisms',
          format: mode === 'plan' ? 'tile' : 'blocks',
        };
        prepare(look);
        function pixels(method: Method) {
          const { a, b } = frame(0.345, 202, 110, look, method, 0.5);
          sets.push([...a.open].sort(), [...b.open].sort(), [...b.chunks.keys()].sort());
          const rgba = new Uint8Array(canvas.width * canvas.height * 4);
          gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
          return rgba;
        }
        const full = pixels('full');
        const bounded = pixels('bbox');
        if (!full.every((byte, i) => byte === bounded[i])) {
          throw new Error('Bounds mismatch');
        }
        for (const pitch of [0.5, 1.5, 3.05, 8]) {
          draws.length = 0;
          const { b } = frame(pitch, 202, 110, look, 'swap', null);
          if (pitch === 0.5) {
            const expected = [...b.chunks.values()].map(
              (n) => n.peaks.length + (look.format === 'blocks' ? n.blocks.length : 1),
            );
            if (
              !b.chunks.has('tiny0') ||
              draws.length !== expected.length ||
              draws.some((v, i) => v !== expected[i])
            ) {
              throw new Error('Expected exactly one instanced draw per visible summary');
            }
          }
          sets.push([...b.open].sort(), [...b.chunks.keys()].sort());
        }
      }
      gl.drawElementsInstanced = draw;
      return { sets, width: gl.drawingBufferWidth, renderer: backend.gpuRenderer };
    });
    expect(result.width).toBe(640 * dpr);
    expect(result.renderer).toMatch(/SwiftShader/i);
    expect(result.sets[1]).toEqual(['east', 'west']);
    expect(result.sets[2]).toContain('tiny0');
    cuts.push(result.sets);
  }
  expect(cuts[0]).toEqual(cuts[1]);
});

test('linked LOD panels compare formats, transitions and textured roofs', async ({
  page,
}, info) => {
  // Six captures plus pixel readbacks can exceed a minute on shared SwiftShader workers.
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1281, height: 720 });
  await page.goto('https://workbench.test/?spike=lod');
  const controls = page.locator('section');
  await expect(controls.last().locator('output')).toContainText('rows');
  async function capture(name: string) {
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    return page.screenshot({ path: info.outputPath(name + '.png') });
  }
  async function slider(index: number, value: string) {
    await page.locator('input[type="range"]').nth(index).fill(value);
  }
  await slider(1, '0');
  async function differences() {
    const left = await controls.first().locator('canvas').screenshot();
    const right = await controls.last().locator('canvas').screenshot();
    return pixelDiff(page, left, right);
  }
  await capture('summary');
  expect(await differences()).toBeGreaterThan(10000);
  await controls.last().locator('[name=Summary]').selectOption('blocks');
  await controls.last().locator('[name=Transition]').selectOption('bayer');
  await slider(1, '0.5');
  await capture('midpoint');
  expect(await differences()).toBeGreaterThan(10000);
  await page.locator('[name=Pack]').selectOption('roofs');
  await controls.last().locator('[name=Transition]').selectOption('swap');
  await capture('roofs');
  await slider(0, '13');
  await expect(page.locator('input[type=checkbox]')).not.toBeChecked();
  await expect(controls.first().locator('output')).not.toContainText('→');
  await capture('detail');
  expect(await differences()).toBe(0);
  await page.getByText('Reset', { exact: true }).click();
  await page.locator('[name=View]').selectOption('plan');
  await page.locator('[name=Theme]').selectOption('light');
  await controls.last().locator('[name=Summary]').selectOption('tile');
  await controls.last().locator('[name=Transition]').selectOption('full');
  await slider(1, '0');
  await capture('plan');
  expect(await differences()).toBeGreaterThan(10000);
  await slider(1, '1');
  await capture('coarse');
});

test('different row counts do not resize one comparison panel after submission', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1170, height: 720 });
  await page.goto('https://workbench.test/?spike=lod');
  await expect(page.locator('section output').last()).toContainText('rows');
  const heights = await page
    .locator('canvas')
    .evaluateAll((nodes) =>
      nodes.map((node) => [(node as HTMLCanvasElement).height, node.clientHeight]),
    );
  expect(heights).toHaveLength(2);
  expect(heights[0]![0]).toBeGreaterThan(0);
  expect(new Set(heights.flat()).size).toBe(1);
});
