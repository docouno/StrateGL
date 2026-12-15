import { expect } from '@playwright/test';

// Match the actual VAO layout in runtime-fixture. Bound every submitted
// quad, including skewed ground glyphs and negative pointer directions.
export const stride = 11;

export function labelBounds(rows: readonly number[]) {
  const x = [];
  const y = [];
  for (let i = 0; i < rows.length; i += stride) {
    for (const a of [0, 1]) {
      for (const b of [0, 1]) {
        x.push(rows[i]! + a * rows[i + 2]! + b * rows[i + 4]!);
        y.push(rows[i + 1]! + a * rows[i + 3]! + b * rows[i + 5]!);
      }
    }
  }
  return { x0: Math.min(...x), x1: Math.max(...x), y0: Math.min(...y), y1: Math.max(...y) };
}

export function expectSeparated(groups: readonly number[][], gap = 0) {
  const boxes = groups.map((rows) => {
    const { x0, x1, y0, y1 } = labelBounds(rows);
    return { x0: x0 - gap, x1: x1 + gap, y0: y0 - gap, y1: y1 + gap };
  });
  const conflicts = [];
  for (const [i, a] of boxes.entries()) {
    for (const b of boxes.slice(i + 1)) {
      if (a.x1 >= b.x0 && b.x1 >= a.x0 && a.y1 >= b.y0 && b.y1 >= a.y0) {
        conflicts.push([a, b]);
      }
    }
  }
  expect(conflicts).toEqual([]);
}
