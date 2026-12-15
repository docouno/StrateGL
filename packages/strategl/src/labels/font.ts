import { GLYPH_COUNT, glyphIndex, glyphTable, kernPairs, RGB } from './font-data.js';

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
export interface BaseMetrics {
  readonly kind: 0;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly count: number;
  readonly text: string;
  readonly center: number;
}

const STRIDE = 9;
// At 24 texels per em the ordinary ascender and descender fields span 31
// texels. Keep the baseline fixed and grow the box for actual overhangs.
const MIN_HALF_HEIGHT = 31 / 48;

function kerningTable() {
  const values = new Int16Array(GLYPH_COUNT * GLYPH_COUNT);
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

export function isBaseText(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (glyphIndex(text.charCodeAt(i)) < 0) {
      return false;
    }
  }
  return true;
}

export function measureLabel(text: string): BaseMetrics | undefined {
  const table = (metrics ??= glyphTable());
  const pairs = (kerning ??= kerningTable());
  let count = 0;
  let pen = 0;
  let previous = -1;
  let left = 0;
  let right = 0;
  let halfHeight = MIN_HALF_HEIGHT;
  for (let i = 0; i < text.length; i++) {
    const index = glyphIndex(text.charCodeAt(i));
    if (index < 0) {
      return undefined;
    }
    if (previous >= 0) {
      pen += pairs[previous * GLYPH_COUNT + index]! / 1000;
    }
    const offset = index * STRIDE;
    if (index !== 0) {
      const x0 = pen + table[offset + 1]!;
      const x1 = pen + table[offset + 3]!;
      left = Math.min(left, x0);
      right = Math.max(right, x1);
      halfHeight = Math.max(halfHeight, -table[offset + 2]!, table[offset + 4]!);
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
    kind: 0,
    left: left - center,
    top: -halfHeight,
    right: right - center,
    bottom: halfHeight,
    text,
    count,
    center,
  };
}

/** Expand only accepted names. The caller reuses the longest visible line's
 * storage. Only the first line.count entries are live. */
export function writeGlyphs(line: BaseMetrics, out: Glyph[]): void {
  const { text, center } = line;
  const table = metrics!;
  const pairs = kerning!;
  let pen = 0;
  let previous = -1;
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const index = glyphIndex(text.charCodeAt(i));
    if (previous >= 0) {
      pen += pairs[previous * GLYPH_COUNT + index]! / 1000;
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
