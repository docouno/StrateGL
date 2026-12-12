import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { glyphTable, kernPairs } from '../src/labels/font-data.js';
import {
  FONT_HEIGHT,
  FONT_RANGE,
  FONT_WIDTH,
  fontPixels,
  measureLabel,
  writeGlyphs,
  type Glyph,
} from '../src/labels/font.js';

it('decodes the linear MSDF once and only when requested', () => {
  const decode = vi.spyOn(globalThis, 'atob');
  measureLabel('Bay Springs');
  expect(decode).not.toHaveBeenCalled();
  const pixels = fontPixels();
  expect(fontPixels()).toBe(pixels);
  expect(decode).toHaveBeenCalledTimes(1);
  expect([FONT_WIDTH, FONT_HEIGHT, FONT_RANGE]).toEqual([232, 232, 6]);
  expect(pixels.byteLength).toBe(FONT_WIDTH * FONT_HEIGHT * 4);
  expect(createHash('sha256').update(pixels).digest('hex')).toBe(
    '191a17fb034f053a4d692b034c8652c544ee1caf38462606aade598992866b45',
  );
});

it('bounds every printable ASCII glyph and keeps texel padding between all UV rectangles', () => {
  const table = glyphTable();
  expect(table.length).toBe(95 * 9);
  expect(table.every(Number.isFinite)).toBe(true);
  for (let i = 0; i < table.length; i += 9) {
    expect(table[i]).toBeGreaterThan(0);
  }
  const pairs = kernPairs();
  expect(pairs.length).toBe(322 * 2);
  for (let i = 0; i < pairs.length; i += 2) {
    expect(pairs[i]).toBeGreaterThan(pairs[i - 2] ?? -1);
    expect(pairs[i]).toBeLessThan(95 * 95);
    expect(pairs[i + 1]).not.toBe(0);
  }
  const text = Array.from({ length: 95 }, (_, i) => String.fromCharCode(i + 32)).join('');
  const m = measureLabel(text)!;
  const glyphs: Glyph[] = [];
  writeGlyphs(m, glyphs);
  expect(glyphs).toHaveLength(94);
  expect(m.left).toBeCloseTo(-m.right);
  expect(m.top).toBe(-m.bottom);
  let minGap = Infinity;
  for (const [i, g] of glyphs.entries()) {
    expect(g.left).toBeGreaterThanOrEqual(m.left);
    expect(g.right).toBeLessThanOrEqual(m.right);
    expect(g.top).toBeGreaterThanOrEqual(m.top);
    expect(g.bottom).toBeLessThanOrEqual(m.bottom);
    expect(g.u0).toBeGreaterThan(0);
    expect(g.u1).toBeLessThan(1);
    expect(g.v0).toBeGreaterThan(0);
    expect(g.v1).toBeLessThan(1);
    expect(g.u1).toBeGreaterThan(g.u0);
    expect(g.v1).toBeGreaterThan(g.v0);
    expect((g.right - g.left) * 24).toBeCloseTo((g.u1 - g.u0) * FONT_WIDTH, 4);
    expect((g.bottom - g.top) * 24).toBeCloseTo((g.v1 - g.v0) * FONT_HEIGHT, 4);
    for (let j = 0; j < i; j++) {
      const other = glyphs[j]!;
      const gap = Math.max(
        (g.u0 - other.u1) * FONT_WIDTH,
        (other.u0 - g.u1) * FONT_WIDTH,
        (g.v0 - other.v1) * FONT_HEIGHT,
        (other.v0 - g.v1) * FONT_HEIGHT,
      );
      minGap = Math.min(minGap, gap);
    }
  }
  expect(minGap).toBeCloseTo(3, 4);
});

it('uses GPOS kerning, preserves outer spaces and includes the field overhang', () => {
  const av = measureLabel('AV')!;
  expect(av.right - av.left).toBeCloseTo(0.13933333 + 0.639 - 0.04 + 0.7375, 6);
  const padded = measureLabel(' AV ')!;
  expect(padded.count).toBe(2);
  expect(padded.right - padded.left).toBeCloseTo(0.26 + 0.639 - 0.04 + 0.6 + 0.26, 6);
  const spaced = measureLabel('A V')!;
  expect(spaced.count).toBe(2);
  expect(spaced.right - av.right).toBeCloseTo((0.26 + 0.04) / 2, 6);
  const descender = measureLabel('g')!;
  expect(descender.bottom).toBe(av.bottom);
  const glyphs: Glyph[] = [];
  writeGlyphs(av, glyphs);
  const a = glyphs[0]!;
  const bottom = a.bottom;
  writeGlyphs(descender, glyphs);
  expect(glyphs[0]).toBe(a);
  expect(a.bottom).toBeGreaterThan(bottom);
  expect(glyphs).toHaveLength(2);
});

it('omits unsupported strings as a whole and preserves long lines', () => {
  for (const text of ['', '  ', 'a\tb', 'a\n', 'x\x7f', 'naïve', 'e\u0301', 'A🌍B']) {
    expect(measureLabel(text)).toBeUndefined();
  }
  expect(measureLabel('abc '.repeat(1000))!.count).toBe(3000);
});
