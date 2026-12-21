// @vitest-environment node
import { expect, it } from 'vitest';
import { buildLayoutPyramid, openPyramidPart } from 'strategl/layout';
import {
  blockSamples,
  checkCapture,
  clientRecords,
  coversPixelCenter,
} from '../benchmark/pyramid-proof.js';
import { summaryGraph } from '../webgl/summary-graph.js';

const block = [110, 119, 155];
const gray = [144, 144, 144];
const white = [255, 255, 255];
const outline = [225, 233, 240];
const field = [21, 30, 42];

it('distinguishes a subpixel gap from a thin rectangle covering a pixel center', () => {
  const height = 704 / 831;
  expect(coversPixelCenter(8 + 3.5 * height, height)).toBe(false);
  expect(coversPixelCenter(10.5, height)).toBe(true);
  expect(coversPixelCenter(11, 1)).toBe(true);
  expect(coversPixelCenter(2 * (8 + 3.5 * height), 2 * height)).toBe(true);
});

it('matches only colors on the filtered Prisms signal at native pixel density', () => {
  const plan = [151, 195, 191];
  const iso = [187, 190, 193];
  expect(checkCapture('plan', plan, [[block]], 1)).toHaveLength(1);
  expect(checkCapture('isometric', iso, [[block]], 1)).toHaveLength(1);
  expect(() => checkCapture('plan', plan, [[block]], 2)).toThrow(/peak/);
  for (const other of [field, block, outline, white, iso, [151, 185, 191]]) {
    expect(() => checkCapture('plan', other, [[block]], 1)).toThrow(/peak/);
  }
  expect(() => checkCapture('isometric', outline, [[block]], 1)).toThrow(/peak/);
});

it('requires a Prisms peak at the exact click pixel in each mode', () => {
  const regions = [[block]];
  expect(checkCapture('plan', gray, regions)).toEqual([{ sampled: 1, matched: 1 }]);
  expect(checkCapture('plan', [81, 204, 195], regions)).toHaveLength(1);
  expect(checkCapture('isometric', [214, 221, 228], regions)).toHaveLength(1);
  for (const mode of ['plan', 'isometric'] as const) {
    for (const pixel of [white, outline, field, block]) {
      expect(() => checkCapture(mode, pixel, regions)).toThrow(/peak/);
    }
    expect(() => checkCapture(mode, white, [[white]])).toThrow(/peak/);
  }
});

it('rejects a surviving peak over empty ground or a missing district', () => {
  const covered = Array.from({ length: 100 }, () => block);
  expect(() => checkCapture('plan', gray, [[field]])).toThrow(/blocks/);
  expect(() => checkCapture('plan', gray, [[gray]])).toThrow(/blocks/);
  expect(() => checkCapture('plan', gray, [covered, [outline]])).toThrow(/region 1/);
  expect(() => checkCapture('isometric', gray, [[]])).toThrow(/blocks/);
  expect(checkCapture('isometric', gray, [[...covered, gray]])).toEqual([
    { sampled: 101, matched: 100 },
  ]);
});

it('projects every non-peak support and counts compact rows on the actual root', () => {
  const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
  const version = { source: 'a', view: 'v', data: '1', access: 'a', layout: 'l' };
  let packet!: ArrayBuffer;
  const ref = buildLayoutPyramid(summaryGraph(), { limits, version }, (_, buffer) => {
    packet = buffer;
  });
  const part = openPyramidPart(packet, { kind: 'root', ref }, limits);
  const { minU, maxU, minV, maxV } = part.summary.bounds;
  const corners = [minU, maxU].flatMap((x) =>
    [minV, maxV].flatMap((y) => [
      { x, y },
      { x, y },
    ]),
  );
  const points = blockSamples(part, corners, true);
  expect(points.map((region) => region.length).sort((a, b) => a - b)).toEqual([11, 23]);
  expect(points.flat()).toContainEqual({ x: 6.5, y: 19.5 });
  expect(points.flat()).not.toContainEqual({ x: 4.5, y: 19.5 });
  expect(blockSamples(part, corners, false)[0]).toHaveLength(35);
  expect(clientRecords(part, 19)).toMatchObject({
    regions: 3,
    primaries: 3,
    objectAnchors: 2,
    addresses: 2,
    renderAnchors: 19,
    groundRectangles: 3,
    perimeterSegments: 12,
    inputSlots: 5,
    inputParentSlots: 10,
  });
});
