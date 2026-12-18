import { srgbToLinear } from '../color.js';
import { LABEL_ATLAS_SIZE as SIZE, LABEL_CELL as CELL } from '../render/label-batch.js';
import type { Stamp } from './atlas.js';
import type { BaseMetrics } from './font.js';

export interface DynamicMetrics {
  /** Ink variants with an unsafe or empty mask at this font revision. */
  rejected: number;
  readonly needsComparison: boolean;
  readonly kind: 3 | 4;
  readonly text: string;
  readonly count: number;
  readonly em: number;
  readonly direction: 'ltr' | 'rtl';
  readonly stamp: Stamp;
  readonly right: number;
  readonly bottom: number;
}

export type LabelMetrics = BaseMetrics | DynamicMetrics;

// A texel outside the quad isolates linear filtering. Five texels inside it
// contain the distance field and the ground halo at two texels per CSS px.
const PAD = 5;
const SIMPLE = /^[\u4e00-\u9fff\u3041-\u3096\u30a1-\u30fa\uac00-\ud7a3]+$/u;

export function drawable(text: string): boolean {
  return text.length <= 1024 && !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(text);
}

function bounds(m: TextMetrics, limit: number): Stamp | undefined {
  const left = Math.floor(Math.min(0, -m.actualBoundingBoxLeft)) - PAD;
  const top = Math.floor(-m.actualBoundingBoxAscent) - PAD;
  const width = Math.ceil(Math.max(m.width, m.actualBoundingBoxRight)) + PAD - left;
  const height = Math.ceil(m.actualBoundingBoxDescent) + PAD - top;
  if (!(
    width > 2 * PAD &&
    width + 2 <= limit &&
    height > 2 * PAD &&
    height + 2 <= CELL &&
    m.width >= 0
  )) {
    return;
  }
  return { left, top, width, height, advance: m.width };
}

function hasInk(data: Uint8ClampedArray, stamp: Stamp): boolean {
  const stride = Math.ceil((stamp.width + 2) / CELL) * CELL;
  let ink = false;
  for (let i = 3; i < data.length; i += 4) {
    if (!data[i]) {
      continue;
    }
    const x = (i >> 2) % stride,
      y = Math.floor((i >> 2) / stride);
    if (x < PAD || y < PAD || x > stamp.width - PAD + 1 || y > stamp.height - PAD + 1) {
      return false;
    }
    ink = true;
  }
  return ink;
}

interface Raster {
  isContextLost(): boolean;
  measure(text: string, em: number, phase: 'bounds' | 'shape'): DynamicMetrics | undefined;
  glyph(text: string, em: number): { data: Uint8ClampedArray; stamp: Stamp } | undefined;
  run(line: DynamicMetrics, lightInk: boolean): Uint8ClampedArray | undefined;
  dispose(): void;
}

export function createRaster(
  surface: HTMLElement,
  family: string,
  frame: { readonly cancelled: boolean },
): Raster | undefined {
  const doc = surface.ownerDocument;
  const canvas = doc.createElement('canvas');
  canvas.width = SIZE;
  canvas.height = CELL;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return;
  }
  const bdi = doc.createElement('bdi');
  bdi.dir = 'auto';
  const pens: number[] = [];

  function direction(text: string) {
    bdi.textContent = text;
    try {
      return bdi.matches(':dir(rtl)') ? 'rtl' : 'ltr';
    } finally {
      bdi.textContent = '';
    }
  }

  function setup(em: number, dir: 'ltr' | 'rtl', lightInk: boolean) {
    // A restored 2D context has reset all of its drawing state.
    ctx!.textAlign = 'left';
    ctx!.textBaseline = 'alphabetic';
    ctx!.font = em + 'px ' + family;
    ctx!.direction = dir;
    ctx!.fillStyle = lightInk ? '#f3f3f3' : '#181818';
  }

  // Canvas calls can re-enter the host and revoke the text mid-comparison.
  function draw(text: string, stamp: Stamp, split = false) {
    if (frame.cancelled) {
      return;
    }
    const width = Math.ceil((stamp.width + 2) / CELL) * CELL;
    ctx!.clearRect(0, 0, SIZE, CELL);
    const x = 1 - stamp.left,
      y = 1 - stamp.top;
    if (split) {
      for (let i = 0; i < text.length && !frame.cancelled; i++) {
        ctx!.fillText(text[i]!, x + pens[i]!, y);
      }
    } else if (!frame.cancelled) {
      ctx!.fillText(text, x, y);
    }
    return frame.cancelled ? undefined : ctx!.getImageData(0, 0, width, CELL).data;
  }

  // Nominally independent characters may still trigger font substitutions.
  // Compare the entire shaped line with the individual draws at their pens.
  function simpleStamp(text: string, m: TextMetrics, whole: Stamp): Stamp | undefined {
    if (text.length === 1) {
      return whole.width + 2 <= CELL ? whole : undefined;
    }
    let pen = 0;
    let left = Infinity,
      top = Infinity,
      right = -Infinity,
      bottom = -Infinity;
    let x0 = whole.left,
      y0 = whole.top,
      x1 = x0 + whole.width,
      y1 = y0 + whole.height;
    for (let i = 0; i < text.length; i++) {
      if (frame.cancelled) {
        return;
      }
      const g = ctx!.measureText(text[i]!);
      const stamp = bounds(g, CELL);
      if (!stamp) {
        return;
      }
      left = Math.min(left, pen - g.actualBoundingBoxLeft);
      right = Math.max(right, pen + g.actualBoundingBoxRight);
      top = Math.min(top, -g.actualBoundingBoxAscent);
      bottom = Math.max(bottom, g.actualBoundingBoxDescent);
      x0 = Math.min(x0, pen + stamp.left);
      x1 = Math.max(x1, pen + stamp.left + stamp.width);
      y0 = Math.min(y0, stamp.top);
      y1 = Math.max(y1, stamp.top + stamp.height);
      pens[i] = pen;
      pen += g.width;
    }
    if (
      Math.max(
        Math.abs(pen - m.width),
        Math.abs(left + m.actualBoundingBoxLeft),
        Math.abs(right - m.actualBoundingBoxRight),
        Math.abs(top + m.actualBoundingBoxAscent),
        Math.abs(bottom - m.actualBoundingBoxDescent),
      ) > 1
    ) {
      return;
    }
    const line = draw(text, whole);
    const parts = draw(text, whole, true);
    if (!line || !parts) {
      return;
    }
    for (let i = 3; i < line.length; i += 4) {
      if (line[i] !== parts[i]) {
        return;
      }
    }
    return { left: x0, top: y0, width: x1 - x0, height: y1 - y0, advance: pen };
  }

  return {
    isContextLost: () => ctx.isContextLost?.() === true,
    measure(text: string, em: number, phase: 'bounds' | 'shape'): DynamicMetrics | undefined {
      const simple = SIMPLE.test(text);
      const dir = simple ? 'ltr' : direction(text);
      setup(em, dir, false);
      if (frame.cancelled) {
        return;
      }
      const metrics = ctx.measureText(text);
      const whole = bounds(metrics, SIZE);
      if (!whole) {
        return;
      }
      const needsComparison = simple && text.length > 1 && phase === 'bounds';
      const split = simple && !needsComparison ? simpleStamp(text, metrics, whole) : undefined;
      const stamp = split ?? whole;
      return {
        rejected: 0,
        needsComparison,
        text,
        em,
        direction: dir,
        stamp,
        kind: split ? 3 : 4,
        count: split ? text.length : 1,
        right: stamp.width / (2 * em),
        bottom: stamp.height / (2 * em),
      };
    },
    glyph(text: string, em: number) {
      setup(em, 'ltr', false);
      if (frame.cancelled) {
        return;
      }
      const stamp = bounds(ctx.measureText(text), CELL);
      if (!stamp) {
        return;
      }
      const data = draw(text, stamp);
      return data && hasInk(data, stamp) ? { data, stamp } : undefined;
    },
    run(line: DynamicMetrics, lightInk: boolean) {
      setup(line.em, line.direction, lightInk);
      const data = draw(line.text, line.stamp);
      if (!data || !hasInk(data, line.stamp)) {
        return;
      }
      // ImageData is straight sRGB. Store premultiplied linear channels
      // before filtering, including any intrinsic colors in emoji.
      for (let i = 0; i < data.length; i += 4) {
        const alpha = data[i + 3]!;
        if (!alpha) {
          continue;
        }
        data[i] = srgbToLinear(data[i]! / 255) * alpha;
        data[i + 1] = srgbToLinear(data[i + 1]! / 255) * alpha;
        data[i + 2] = srgbToLinear(data[i + 2]! / 255) * alpha;
      }
      return data;
    },
    dispose() {
      try {
        canvas.width = 0;
      } catch {
        // A detached canvas must not interrupt disposal of the engine.
      }
    },
  };
}
