import { expect, it, vi } from 'vitest';
import { DynamicText } from '../src/labels/dynamic-text.js';
import { fontPixels, type Glyph } from '../src/labels/font.js';

function fixture() {
  let last = '';
  const reads: number[] = [];
  const ctx = {
    fail: '',
    clipped: '',
    empty: '',
    substitute: false,
    direction: '',
    measureText(text: string) {
      const width = text.length * 20;
      return {
        width,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: width,
        actualBoundingBoxAscent: 22,
        actualBoundingBoxDescent: 5,
      };
    },
    clearRect() {
      last = '';
    },
    fillText(text: string) {
      last = text;
    },
    getImageData(_x: number, _y: number, width: number, height: number) {
      if (last === this.fail) {
        throw new Error('Bad raster');
      }
      const data = new Uint8ClampedArray(width * height * 4);
      reads.push(data.byteLength);
      const pixel =
        last === this.clipped ? 0 : width * 12 + (this.substitute && last.length > 1 ? 14 : 12);
      if (last !== this.empty) {
        data.set([255, 128, 64, 128], pixel * 4);
      }
      return { data };
    },
  };
  const bdi = { textContent: '', matches: () => true };
  const canvas = { width: 0, height: 0, getContext: () => ctx };
  const ownerDocument = { createElement: (tag: string) => (tag === 'canvas' ? canvas : bdi) };
  const text = new DynamicText({ ownerDocument } as unknown as HTMLElement, vi.fn());
  const out: Glyph[] = [];
  function reserve(name: string) {
    const line = text.measure(name, 16)!;
    return text.reserve(line, out);
  }
  return { text, ctx, canvas, bdi, reads, reserve, out };
}

it('keeps whole shaped strings, reuses both ink variants and drops unowned runs', () => {
  const { text, ctx, bdi, reads, reserve } = fixture();
  const name = '  محطة 12 👩‍🚀  ';
  for (const light of [0, 1, 0]) {
    text.begin([light, light, light, 1]);
    expect(reserve(name)).toBe(true);
    expect(bdi.textContent).toBe('');
    expect(ctx.direction).toBe('rtl');
    expect(text.runs!.tiles).toHaveLength(1);
    expect(text.runs!.tiles[0]!.key).toBe(name);
    text.release();
  }
  const i = (12 * 1024 + 12) * 4;
  expect([...text.runs!.pixels.slice(i, i + 4)]).toEqual([128, 28, 7, 128]);
  expect(reads).toHaveLength(2);
  text.retain([]);
  expect(text.runs!.get(name, 0)).toBeUndefined();
  expect(text.runs!.get(name, 2)).toBeUndefined();
  text.dispose();
});

it('rejects a complete CJK candidate on the last bad mask, preserving earlier pins', () => {
  const { text, ctx, reserve, out } = fixture();
  const line = text.measure('北京北', 16)!;
  expect(line.kind).toBe(3);
  expect(reserve('中')).toBe(true);
  ctx.fail = '京';
  expect(text.reserve(line, out)).toBe(false);
  expect(text.sdf!.get('北', 0)).toBeUndefined();
  expect(text.sdf!.tiles.map((t) => t.key)).toEqual(['中']);
  ctx.fail = '';
  expect(text.reserve(line, out)).toBe(true);
  expect(out[0]!.u0).toBe(out[2]!.u0);
  expect(text.sdf!.tiles).toHaveLength(3);
  ctx.substitute = true;
  expect(text.measure('北京', 16)!.kind).toBe(4);
  for (const name of ['東京 2', 'は\u3099', 'Á', '🪐', '👩🏽‍🚀', '🇨🇦', '한']) {
    expect(text.measure(name, 16)!.kind).toBe(4);
  }
  ctx.clipped = '🪐';
  ctx.empty = '\u200d';
  expect(reserve(ctx.clipped)).toBe(false);
  expect(reserve(ctx.empty)).toBe(false);
  expect(text.runs).toBeUndefined();
  expect(text.measure('站'.repeat(60), 16)).toBeUndefined();
  text.dispose();
});

it('bounds unique CPU pixel stores across cold delivery, warm reuse and disposal', () => {
  const { text, canvas, reserve, reads } = fixture();
  const owned = () => {
    const buffers = new Set<ArrayBufferLike>();
    for (const obj of [text, text.sdf, text.runs, text['distance']]) {
      if (!obj) {
        continue;
      }
      for (const field of Object.values(obj) as unknown[]) {
        if (ArrayBuffer.isView(field)) {
          buffers.add(field.buffer);
        }
      }
    }
    return [...buffers].reduce(
      (bytes, buffer) => bytes + buffer.byteLength,
      canvas.width * canvas.height * 4,
    );
  };
  expect(owned()).toBe(0);
  for (let i = 0; i < 8; i++) {
    expect(reserve(String.fromCharCode(0x4e00 + i))).toBe(true);
    expect(reserve('é00' + i)).toBe(true);
  }
  const decode = vi.spyOn(globalThis, 'atob');
  const shared = fontPixels().byteLength;
  const temporary = (decode.mock.results[0]!.value as string).length;
  decode.mockRestore();
  const resident = owned() + shared;
  expect(resident).toBe(7039240);
  expect(resident + Math.max(temporary, ...reads)).toBe(7377928);
  expect(resident + 2 * canvas.width * canvas.height * 4).toBeLessThan(8 * 1024 * 1024);
  text.release();
  expect(reserve('一')).toBe(true);
  expect(reserve('é000')).toBe(true);
  expect(reads).toHaveLength(16);
  expect(owned() + shared).toBe(resident);
  text.dispose();
  expect(owned()).toBe(0);
});
