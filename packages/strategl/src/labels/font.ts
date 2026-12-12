import { glyphTable, HALF_HEIGHT, kernPairs, RGB } from './font-data.js';

export { FONT_HEIGHT, FONT_RANGE, FONT_WIDTH } from './font-data.js';

export interface Glyph {
  left: number;
  top: number;
  right: number;
  bottom: number;
  u0: number;
  v0: number;
  u1: number;
  v1: number;
}

/** All positions are in em from the label center, with positive y down. */
export interface LabelMetrics {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly count: number;
  readonly text: string;
  readonly center: number;
}

const FIRST = 32;
const COUNT = 95;
const STRIDE = 9;

function kerningTable() {
  const values = new Int16Array(COUNT * COUNT);
  const pairs = kernPairs();
  for (let i = 0; i < pairs.length; i += 2) {
    values[pairs[i]!] = pairs[i + 1]!;
  }
  return values;
}

let metrics: Float32Array | undefined;
let kerning: Int16Array | undefined;
let pixels: Uint8Array<ArrayBuffer> | undefined;

export function fontPixels(): Uint8Array<ArrayBuffer> {
  if (!pixels) {
    const raw = atob(RGB);
    const rgba = new Uint8Array((raw.length / 3) * 4);
    for (let i = 0, j = 0; i < raw.length; i += 3, j += 4) {
      rgba[j] = raw.charCodeAt(i);
      rgba[j + 1] = raw.charCodeAt(i + 1);
      rgba[j + 2] = raw.charCodeAt(i + 2);
      rgba[j + 3] = 255;
    }
    pixels = rgba;
  }
  return pixels;
}

export function measureLabel(text: string): LabelMetrics | undefined {
  if (/[^ -~]/u.test(text)) {
    return undefined;
  }
  const table = (metrics ??= glyphTable());
  const pairs = (kerning ??= kerningTable());
  let count = 0;
  let pen = 0;
  let previous = -1;
  let left = 0;
  let right = 0;
  for (let i = 0; i < text.length; i++) {
    const index = text.charCodeAt(i) - FIRST;
    if (previous >= 0) {
      pen += pairs[previous * COUNT + index]! / 1000;
    }
    const offset = index * STRIDE;
    if (index !== 0) {
      const x0 = pen + table[offset + 1]!;
      const x1 = pen + table[offset + 3]!;
      left = Math.min(left, x0);
      right = Math.max(right, x1);
      count++;
    }
    pen += table[offset]!;
    previous = index;
  }
  if (!count) {
    return undefined;
  }

  // Include leading and trailing spaces as well as overhanging glyph quads.
  right = Math.max(right, pen);
  const center = (left + right) / 2;
  return {
    left: left - center,
    top: -HALF_HEIGHT,
    right: right - center,
    bottom: HALF_HEIGHT,
    text,
    count,
    center,
  };
}

/** Expand only accepted names. The caller reuses the longest visible line's
 * storage. Only the first line.count entries are live. */
export function writeGlyphs(line: LabelMetrics, out: Glyph[]): void {
  const { text, center } = line;
  const table = metrics!;
  const pairs = kerning!;
  let pen = 0;
  let previous = -1;
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const index = text.charCodeAt(i) - FIRST;
    if (previous >= 0) {
      pen += pairs[previous * COUNT + index]! / 1000;
    }
    const offset = index * STRIDE;
    if (index !== 0) {
      const glyph = (out[count++] ??= {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        u0: 0,
        v0: 0,
        u1: 0,
        v1: 0,
      });
      glyph.left = pen + table[offset + 1]! - center;
      glyph.top = table[offset + 2]!;
      glyph.right = pen + table[offset + 3]! - center;
      glyph.bottom = table[offset + 4]!;
      glyph.u0 = table[offset + 5]!;
      glyph.v0 = table[offset + 6]!;
      glyph.u1 = table[offset + 7]!;
      glyph.v1 = table[offset + 8]!;
    }
    pen += table[offset]!;
    previous = index;
  }
}
