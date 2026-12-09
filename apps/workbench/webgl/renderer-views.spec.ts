import { expect, test } from '@playwright/test';
import type { RenderPalette, RenderSubview, SrgbColor } from 'strategl';
import { mountRenderer } from './renderer-fixture.js';

test('validates resource IDs after capturing the main view and additional windows', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { backend } = lab;
    await lab.ready;
    const camera = lab.camera('plan', 32);
    const frame = lab.frame(camera, ['main']);
    backend.setChunk('main', lab.chunk());
    lab.reset();
    let rejected = false;
    try {
      backend.draw({
        ...frame,
        get views() {
          backend.setChunk('main', null);
          return [];
        },
      });
    } catch (error) {
      rejected = error instanceof RangeError;
    }
    const rejectedDraws = lab.trace.draws;
    backend.setChunk('card', lab.chunk());
    const card: RenderSubview = {
      camera,
      chunks: ['card'],
      background: [0, 0, 0, 1],
      rectCss: { x: 0, y: 0, width: 32, height: 32 },
    };
    let reads = 0;
    const drew = backend.draw({
      ...frame,
      chunks: [],
      get views() {
        if (++reads === 2) {
          backend.setChunk('card', null);
        }
        return [card];
      },
    });
    let coerced = 0;
    const channel = {
      valueOf() {
        coerced++;
        return 0;
      },
    };
    let invalidColorRejected = false;
    try {
      backend.draw({
        ...frame,
        chunks: ['card'],
        background: [channel, 0, 0, 1] as unknown as SrgbColor,
      });
    } catch (error) {
      invalidColorRejected = error instanceof RangeError;
    }
    const nextDraw = backend.draw({ ...frame, chunks: [] });
    return {
      rejected,
      rejectedDraws,
      reads,
      drew,
      invalidColorRejected,
      coerced,
      nextDraw,
      state: backend.state,
      error: backend.error,
    };
  });
  expect(proof).toEqual({
    rejected: true,
    rejectedDraws: 0,
    reads: 1,
    drew: true,
    invalidColorRejected: true,
    coerced: 0,
    nextDraw: true,
    state: 'ready',
    error: null,
  });
});

test('composites clipped views with one resolve and independent palette and depth state', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { api, backend, trace } = lab;
    lab.resize(128, 128, 1.5);
    await lab.ready;
    const white: SrgbColor = [1, 1, 1, 1];
    const green: SrgbColor = [0, 1, 0, 1];
    const red: SrgbColor = [1, 0, 0, 1];
    const blue: SrgbColor = [0, 0, 1, 1];
    const palette: RenderPalette = {
      field: white,
      outline: white,
      hairline: null,
      contact: white,
      accent: red,
    };

    backend.setTemplate('box', lab.box());
    backend.setMaterialAtlas(lab.atlas());
    backend.setChunk('main', lab.chunk([lab.volume([-64, -64, 10, 128, 128, 1], [0, 0, 1, 0])]));
    backend.setChunk('card', lab.chunk([lab.volume([-8, -8, 0, 16, 16, 1], [-1, 0, 0, 0])]), {
      preview: true,
    });
    backend.setOverlay(
      'card',
      lab.line([[-16, 6, 0, 16, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]], 1.5, white),
    );

    const frame = lab.frame(lab.camera('plan', 1), ['main']);
    const card: RenderSubview = {
      rectCss: { x: 8, y: 16, width: 64, height: 64 },
      camera: api.createViewportCamera({ mode: 'plan', zoom: 2, widthCss: 64, heightCss: 64 }),
      chunks: ['card'],
      background: blue,
      palette,
    };
    backend.draw({ ...frame, views: [card] });
    const first = lab.image();
    const redPixel = lab.pixel(60, 72);
    const initialUploads = [backend.chunkUploads, backend.previewChunkUploads];
    const clipCss = { x: 24, y: 16, width: 32, height: 64 };
    backend.draw({ ...frame, views: [{ ...card, clipCss }] });
    const clipped = lab.image();
    let changed = 0;
    for (let y = 24; y < 120; y++) {
      for (let x = 36; x < 84; x++) {
        const i = ((lab.canvas.height - 1 - y) * lab.canvas.width + x) * 4;
        if (first.slice(i, i + 4).some((value, channel) => value !== clipped[i + channel])) {
          changed++;
        }
      }
    }

    lab.reset();
    let resolves = 0;
    const drawArrays = lab.gl.drawArrays.bind(lab.gl);
    Object.defineProperty(lab.gl, 'drawArrays', {
      value: (...args: Parameters<WebGL2RenderingContext['drawArrays']>) => {
        resolves++;
        drawArrays(...args);
      },
    });
    backend.draw({
      ...frame,
      views: [
        { ...card, clipCss },
        {
          ...card,
          clipCss: { ...clipCss, x: 40, width: 16 },
          palette: { ...palette, accent: green },
        },
      ],
    });
    const clippedProof = {
      changed,
      redPixel,
      left: lab.pixel(52, 72),
      right: lab.pixel(68, 72),
      clippedOut: lab.pixel(35, 72),
      initialUploads,
      warmUploads: [
        backend.chunkUploads,
        backend.previewChunkUploads,
        backend.attributeUploadBytes,
      ],
      writes: trace.writes.length,
      resolves,
      error: lab.gl.getError(),
    };
    backend.draw({
      ...frame,
      views: [
        {
          ...card,
          rectCss: { ...card.rectCss, x: -8e307, width: 1.6e308 },
          camera: api.createViewportCamera({
            mode: 'plan',
            zoom: 2,
            widthCss: 1.6e308,
            heightCss: 64,
          }),
        },
      ],
    });
    return {
      ...clippedProof,
      largeRectPixel: lab.pixel(8, 72),
      largeRectError: lab.gl.getError(),
    };
  });

  expect(proof.changed).toBe(0);
  expect(proof.redPixel).toEqual([255, 0, 0, 255]);
  expect(proof.left).toEqual([255, 0, 0, 255]);
  expect(proof.right).toEqual([0, 255, 0, 255]);
  expect(proof.clippedOut).toEqual([0, 0, 255, 255]);
  expect(proof.initialUploads).toEqual([1, 1]);
  expect(proof.warmUploads).toEqual([0, 0, 0]);
  expect(proof.writes).toBe(0);
  expect(proof.resolves).toBe(1);
  expect(proof.error).toBe(0);
  expect(proof.largeRectPixel).toEqual([255, 0, 0, 255]);
  expect(proof.largeRectError).toBe(0);
});
