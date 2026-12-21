import { LABEL_STRIDE, type LabelBatches } from '../render/label-batch.js';
import { FONT_HEIGHT, FONT_RANGE, FONT_WIDTH, fontPixels } from './font-pixels.js';
import type { Glyph } from './font.js';

type Batches = { -readonly [K in keyof LabelBatches]: LabelBatches[K] };

export function createBatches(): Batches {
  return {
    font: { width: FONT_WIDTH, height: FONT_HEIGHT, range: FONT_RANGE, pixels: fontPixels },
    lightInk: false,
    msdf: false,
    sdf: undefined,
    runs: undefined,
    ground: new Float32Array(),
    groundCount: 0,
    screen: new Float32Array(),
    screenCount: 0,
  };
}

export function quad(
  data: Float32Array,
  row: number,
  x: number,
  y: number,
  ux: number,
  uy: number,
  vx: number,
  vy: number,
  kind: number,
  u0 = 0,
  v0 = 0,
  u1 = 1,
  v1 = 1,
): void {
  const i = row * LABEL_STRIDE;
  data[i] = x;
  data[i + 1] = y;
  data[i + 2] = ux;
  data[i + 3] = uy;
  data[i + 4] = vx;
  data[i + 5] = vy;
  data[i + 6] = u0;
  data[i + 7] = v0;
  data[i + 8] = u1;
  data[i + 9] = v1;
  data[i + 10] = kind;
}

export function emitGlyphs(
  data: Float32Array,
  row: number,
  glyphs: readonly Glyph[],
  first: number,
  end: number,
  kind: number,
  x: number,
  centerY: number,
  ux: number,
  uy: number,
  vx: number,
  vy: number,
): void {
  for (let i = first; i < end; i++) {
    const g = glyphs[i]!;
    const w = g.right - g.left;
    const h = g.bottom - g.top;
    quad(
      data,
      row++,
      x + ux * g.left + vx * g.top,
      centerY + uy * g.left + vy * g.top,
      w * ux,
      w * uy,
      h * vx,
      h * vy,
      kind,
      g.u0,
      g.v0,
      g.u1,
      g.v1,
    );
  }
}
