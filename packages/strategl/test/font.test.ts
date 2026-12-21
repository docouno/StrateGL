import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { GLYPH_COUNT, glyphIndex, glyphTable, kernPairs } from '../src/labels/font-metrics.js';
import { FONT_HEIGHT, FONT_RANGE, FONT_WIDTH, fontPixels } from '../src/labels/font-pixels.js';
import { isBaseText, measureLabel, writeGlyphs, type Glyph } from '../src/labels/font.js';

it('decodes the linear MSDF once and only when requested', () => {
  const decode = vi.spyOn(globalThis, 'atob');
  measureLabel('Bay Київ');
  expect(decode).not.toHaveBeenCalled();
  const pixels = fontPixels();
  expect(fontPixels()).toBe(pixels);
  expect(decode).toHaveBeenCalledTimes(1);
  expect([FONT_WIDTH, FONT_HEIGHT, FONT_RANGE]).toEqual([336, 336, 6]);
  expect(pixels.byteLength).toBe(FONT_WIDTH * FONT_HEIGHT * 4);
  expect(createHash('sha256').update(pixels).digest('hex')).toBe(
    'b3dac84033ade763771d0494fee4869027136f503b6a8266db2a84607967f10f',
  );
});

const chars = (start: number, end: number) =>
  Array.from({ length: end - start + 1 }, (_, i) => String.fromCharCode(i + start)).join('');
const alphabet = chars(32, 126) + chars(0x400, 0x45f) + chars(0x490, 0x491);
it('keeps both glyph edges ordered for viewport clipping after kerning', () => {
  const glyphs: Glyph[] = [];
  let advance = Infinity;
  for (const a of alphabet.trim()) {
    for (const b of alphabet.trim()) {
      for (const pair of [a + b, a + ' ' + b]) {
        writeGlyphs(measureLabel(pair)!, glyphs);
        advance = Math.min(
          advance,
          glyphs[1]!.left - glyphs[0]!.left,
          glyphs[1]!.right - glyphs[0]!.right,
        );
      }
    }
  }
  expect(advance).toBeGreaterThan(0);
});

it('bounds all base glyphs and keeps texel padding between all UV rectangles', () => {
  expect(GLYPH_COUNT).toBe(193);
  expect(isBaseText(alphabet)).toBe(true);
  const table = glyphTable();
  expect(table.length).toBe(193 * 9);
  expect(table.every(Number.isFinite)).toBe(true);
  for (let i = 0; i < alphabet.length; i++) {
    expect(glyphIndex(alphabet.charCodeAt(i))).toBe(i);
    expect(table[i * 9]).toBeGreaterThan(0);
  }
  const m = measureLabel(alphabet)!;
  const glyphs: Glyph[] = [];
  writeGlyphs(m, glyphs);
  expect(glyphs).toHaveLength(192);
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

it('keeps high pair indices intact while expanding signed GPOS adjustments', () => {
  const pairs = kernPairs();
  expect(pairs).toBeInstanceOf(Int32Array);
  expect(pairs.length).toBe(1916 * 2);
  let high = 0;
  for (let i = 0; i < pairs.length; i += 2) {
    const index = pairs[i]!;
    const delta = pairs[i + 1]!;
    expect(index).toBeGreaterThan(pairs[i - 2] ?? -1);
    expect(index).toBeLessThan(193 * 193);
    expect(delta).not.toBe(0);
    expect(delta).toBeGreaterThanOrEqual(-32768);
    expect(delta).toBeLessThanOrEqual(32767);
    if (index > 32767) {
      high++;
    }
  }
  expect(high).toBe(342);
  // HarfBuzz left advances and pair deltas in thousandths of an em.
  const table = glyphTable();
  for (const [text, advance, index, delta] of [
    ['ыТ', 759, 32939, -30],
    ['ґё', 436, 37232, -10],
    ['Г.', 509, 22016, -50],
    ['АV', 638, 21477, 0],
  ] as const) {
    const second = index % 193;
    const line = measureLabel(' ' + text + ' ')!;
    const glyphs: Glyph[] = [];
    writeGlyphs(line, glyphs);
    const pen = 0.26 + (advance + delta) / 1000;
    expect(line.right - line.left).toBeCloseTo(pen + table[second * 9]! + 0.26, 6);
    expect(glyphs[1]!.left + line.center).toBeCloseTo(pen + table[second * 9 + 1]!, 6);
  }
});

it('expands only the affected line for Cyrillic overhangs without shifting the baseline', () => {
  for (const [text, height] of [
    ['Київ', 31],
    ['Ґанок', 37],
    ['Ёж', 39],
    ['Ўскраіна', 39],
    ['Ѐ', 41],
  ] as const) {
    const line = measureLabel('A' + text)!;
    const glyphs: Glyph[] = [];
    writeGlyphs(line, glyphs);
    expect(line.kind).toBe(0);
    expect(line.bottom * 48).toBeCloseTo(height, 5);
    expect(line.top).toBe(-line.bottom);
    expect(glyphs[0]!.top).toBeCloseTo(-29 / 48, 6);
    expect(glyphs[0]!.bottom).toBeCloseTo(19 / 48, 6);
  }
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

it('leaves other scripts and clusters for classification and preserves long base lines', () => {
  for (const text of ['a\tb', 'a\n', 'x\x7f', 'naïve', 'e\u0301', 'A🌍B', 'Ё\u0460', 'ґ\u0492']) {
    expect(isBaseText(text)).toBe(false);
    expect(measureLabel(text)).toBeUndefined();
  }
  expect(measureLabel('')).toBeUndefined();
  expect(measureLabel('  ')).toBeUndefined();
  expect(measureLabel('abc '.repeat(1000))!.count).toBe(3000);
});
