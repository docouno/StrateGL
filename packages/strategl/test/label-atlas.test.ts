import { expect, it } from 'vitest';
import { Atlas } from '../src/labels/atlas.js';
import { DistanceField } from '../src/labels/distance.js';

function write(page: Atlas, key: string, cells = 1, value = 1) {
  const stamp = { width: 64 * cells - 2, height: 42, top: -36, left: -4, advance: 32 };
  return page.write(key, 0, stamp, 0, new Uint8Array(cells * 64 * 64 * 4).fill(value));
}

it('pins both passes, reuses A before reclaiming B and uploads B again after eviction', () => {
  const page = new Atlas(1, 2);
  const a = write(page, 'A')!;
  const b = write(page, 'B')!;
  page.touch(a);
  expect(page.tiles).toEqual([a, b]);
  expect(write(page, 'C')).toBeUndefined();
  page.release();
  const c = write(page, 'C')!;
  expect(page.get('B', 0)).toBeUndefined();
  expect(c.slot).toBe(b.slot);
  expect(write(page, 'B')!.slot).toBe(a.slot);
  expect(page.get('A', 0)).toBeUndefined();
  expect(page.get('B', 0)!.version).toBeGreaterThan(c.version);
});

it('reserves a whole run across holes without partially evicting an impossible request', () => {
  const page = new Atlas(4, 8);
  const a = write(page, 'A', 2)!;
  const b = write(page, 'B', 2)!;
  const c = write(page, 'C', 3)!;
  page.release();
  page.touch(b);
  expect(write(page, 'D', 5)).toBeUndefined();
  expect(page.get('A', 0)).toBe(a);
  expect(page.get('C', 0)).toBe(c);
  const d = write(page, 'D', 4)!;
  expect(d.slot).toBe(4);
  expect(page.get('A', 0)).toBeUndefined();
  expect(page.get('C', 0)).toBeUndefined();
  expect(page.get('B', 0)).toBe(b);
  expect(write(page, 'E', 2)!.slot).toBe(0);
  page.release();
  page.retain((text) => text === 'B');
  expect(write(page, 'F', 2, 0)!.slot).toBe(0);
  expect(page.pixels[0]).toBe(0);
  expect(page.pixels[128 * 4]).toBe(1);
  expect(page.get('D', 0)).toBeUndefined();
});

it('keeps content versions across a metrics change and rewrites the full replacement', () => {
  const page = new Atlas(4);
  const old = write(page, 'x', 15)!;
  const version = old.version;
  page.release();
  const data = new Uint8Array(64 * 64 * 4 * 15).fill(1);
  const shifted = { ...old.stamp, left: -7 };
  page.write('x', 0, shifted, 1, data);
  expect(old.stamp.left).toBe(-7);
  expect(old.version).toBe(version);
  page.release();
  data[data.length - 1] = 254;
  page.write('x', 0, shifted, 2, data);
  expect(old.version).toBeGreaterThan(version);
  expect(page.pixels[(64 * 1024 - 64) * 4 - 1]).toBe(254);
  expect(write(page, 'y', 2)!.slot).toBe(16);
});

it('encodes signed Euclidean distance with a half-texel coverage boundary', () => {
  const mask = new Uint8ClampedArray(64 * 64 * 4);
  const out = new Uint8Array(64 * 64);
  const center = 32 * 64 + 32;
  mask[center * 4 + 3] = 255;
  new DistanceField().write(mask, out, 0);
  expect(out[center]).toBe(159);
  expect(out[center + 1]).toBe(96);
  expect(out[center + 65]).toBe(Math.round(255 * (0.5 - Math.SQRT2 / 8)));
  expect(out[center + 4]).toBe(0);
});
