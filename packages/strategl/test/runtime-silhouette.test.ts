import { expect, test } from 'vitest';
import { traceSilhouette, type SilhouetteContour } from '../src/runtime/silhouette.js';
import type { AssemblyLocalBox } from '../src/world/types.js';

function box(u: number, v: number, spanU: number, spanV: number): AssemblyLocalBox {
  return { min: [u, v, 0], max: [u + spanU, v + spanV, 0.125] };
}

function area(contour: SilhouetteContour): number {
  const points = contour.points;
  let doubleArea = 0;
  for (let i = 0; i < points.length; i++) {
    const [u, v] = points[i]!;
    const [nextU, nextV] = points[(i + 1) % points.length]!;
    doubleArea += u * nextV - nextU * v;
  }
  return doubleArea / 2;
}

test('removes covered edges, including shared edges and duplicate boxes', () => {
  const left = box(0, 0, 1, 1);
  const right = box(1, 0, 1, 1);
  const [whole] = traceSilhouette([box(0, 0, 2, 1)], 0, 0, 0);
  const joined = traceSilhouette([left, right, left], 0, 0, 0);
  expect(joined).toHaveLength(1);
  expect(joined[0]!.closed).toBe(true);
  expect(area(joined[0]!)).toBeCloseTo(area(whole!));
  expect(
    joined[0]!.points.every(([u, v], i, points) => {
      const next = points[(i + 1) % points.length]!;
      return u !== 1 || next[0] !== 1 || v === next[1];
    }),
  ).toBe(true);
});

test('keeps projected holes and disconnected components as distinct loops', () => {
  const frame = [box(0, 0, 4, 1), box(3, 1, 1, 2), box(0, 3, 4, 1), box(0, 1, 1, 2)];
  const loops = traceSilhouette([...frame, box(6, 6, 2, 1)], 0, 0, 0);
  expect(loops).toHaveLength(3);
  expect(loops.every((loop) => loop.closed)).toBe(true);
  expect(loops.filter((loop) => area(loop) < 0)).toHaveLength(1);
});

test('retains the contour at a far raised anchor', () => {
  const boxes = [box(0, 0, 2, 1), box(1, 1, 1, 1)];
  const [local] = traceSilhouette(boxes, 0, 0, 0);
  const [far] = traceSilhouette(boxes, 1_000_000, -1_000_000, 32);
  expect(far?.closed).toBe(true);
  expect(far?.points).toHaveLength(local!.points.length);
  for (const [i, [u, v, z]] of far!.points.entries()) {
    expect(u - 1_000_000).toBeCloseTo(local!.points[i]![0], 9);
    expect(v + 1_000_000).toBeCloseTo(local!.points[i]![1], 9);
    expect(z).toBe(32);
  }
});
