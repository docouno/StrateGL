import type { Page } from '@playwright/test';
import { expect } from './app-fixture.js';

export type Segment = [number, number, number, number];
export function down(u: number, from: number, to: number): Segment[] {
  return [
    [u, from, u, to],
    [u, to, u - 4 / 48, to - 8 / 48],
    [u, to, u + 4 / 48, to - 8 / 48],
  ];
}

export async function expectTraces(
  page: Page,
  origin: { x: number; y: number },
  crop: { x: number; y: number },
  off: Buffer,
  active: Buffer[],
  paths: Segment[][],
) {
  expect(active.length).toBe(paths.length);
  const issues = await page.evaluate(
    async ({ images, x, y, paths }) => {
      const decoded = await Promise.all(
        images.map(async (image) => {
          const bytes = Uint8Array.from(atob(image), (c) => c.charCodeAt(0));
          const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
          const { width, height } = bitmap;
          const ctx = new OffscreenCanvas(width, height).getContext('2d')!;
          ctx.drawImage(bitmap, 0, 0);
          bitmap.close();
          return ctx.getImageData(0, 0, width, height);
        }),
      );
      const failures: string[] = [];
      // Compare the entire crop, including labels, unused branches and
      // blank shortcuts. Only a selected shaft or wing may change.
      const dpr = devicePixelRatio;
      const light = new URLSearchParams(location.search).get('night') === '0';
      const accent = light ? [18, 107, 120] : [81, 204, 195];
      const original = decoded[0]!;
      for (const [i, path] of paths.entries()) {
        const current = decoded[i + 1]!;
        const { width, height } = original;
        const allowed = new Uint8Array(width * height);
        const changed = (p: number) =>
          [0, 1, 2].some((c) => current.data[4 * p + c] !== original.data[4 * p + c]);
        for (const [a, b, c, d] of path) {
          const length = Math.hypot(c - a, d - b) * 48 * dpr;
          for (let j = 0; j <= length; j++) {
            const px = Math.floor((x + 48 * (a + ((c - a) * j) / length)) * dpr);
            const py = Math.floor((y + 48 * (b + ((d - b) * j) / length)) * dpr);
            const pixel = px + width * py;
            if (
              j >= 2 * dpr &&
              j <= length - 2 * dpr &&
              (!changed(pixel) ||
                accent.some((value, k) => current.data[4 * pixel + k] !== value)) &&
              failures.length < 5
            ) {
              failures.push('Missing accent at ' + px + ',' + py);
            }
            const r = 3 * dpr;
            for (let row = py - r; row <= py + r; row++) {
              allowed.fill(1, row * width + px - r, row * width + px + r + 1);
            }
          }
        }
        for (let p = 0; p < allowed.length; p++) {
          if (!allowed[p] && changed(p)) {
            failures.push('Unexpected change at ' + (p % width) + ',' + Math.floor(p / width));
            break;
          }
        }
      }
      return failures;
    },
    {
      images: [off, ...active].map((buffer) => buffer.toString('base64')),
      x: origin.x - crop.x,
      y: origin.y - crop.y,
      paths,
    },
  );
  expect(issues).toEqual([]);
}
