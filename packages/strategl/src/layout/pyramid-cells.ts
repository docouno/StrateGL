import { check } from '../guards.js';
import type { Box } from './graph.js';
import type { PyramidSummary } from './pyramid.js';
import {
  RUN_STRIDE,
  checkDisjoint,
  checkGridBox,
  gridFor,
  type SummaryCell,
} from './summary-grid.js';

/** Positive terms summed by different trees can differ in their last bits. */
function sameSum(a: number, b: number, count: number): boolean {
  return Math.abs(a - b) <= Number.EPSILON * (2 * count + 2) * Math.max(a, b);
}

function intersection(a: Box, b: Box): number {
  const width = Math.min(a.u + a.spanU, b.u + b.spanU) - Math.max(a.u, b.u);
  const height = Math.min(a.v + a.spanV, b.v + b.spanV) - Math.max(a.v, b.v);
  return width > 0 && height > 0 ? width * height : 0;
}

function hasCenter(cell: Box, box: Box): boolean {
  const u = box.u - cell.u + box.spanU / 2;
  const v = box.v - cell.v + box.spanV / 2;
  return u >= 0 && u < cell.spanU && v >= 0 && v < cell.spanV;
}

function checkHeights(c: SummaryCell, s: PyramidSummary, promoted: boolean): void {
  const { count, heightSum, meanHeight, maxHeight, blockCount, blockHeight } = c;
  const peak = s.peak!;
  const rest = count - Number(promoted);
  check(
    maxHeight >= 0 &&
      maxHeight <= peak.height &&
      (!promoted || maxHeight === peak.height) &&
      maxHeight <= c.bounds.maxHeightZ &&
      heightSum >= maxHeight &&
      (heightSum <= maxHeight * count || sameSum(heightSum, maxHeight * count, count)) &&
      meanHeight === (count ? heightSum / count : 0) &&
      blockHeight >= 0 &&
      (blockHeight <= peak.height || sameSum(blockHeight, peak.height, blockCount)) &&
      (blockHeight <= c.bounds.maxHeightZ ||
        sameSum(blockHeight, c.bounds.maxHeightZ, blockCount)) &&
      (blockCount !== 0 || blockHeight === 0),
    'Invalid pyramid cell heights',
  );
  if (rest > 0 || !c.far) {
    check(
      blockCount === rest &&
        sameSum(blockHeight * rest + (promoted ? peak.height : 0), heightSum, count),
      'Invalid pyramid block mean',
    );
  } else {
    // When no other center is in the cell the visual mean uses intersections.
    check(rest === 0 && blockCount < s.count, 'Invalid pyramid block count');
  }
}

function checkSupports(
  c: SummaryCell,
  s: PyramidSummary,
  exact: Box[],
  cell: Box,
  promoted: boolean,
): void {
  const { bounds, runs, far, peakOffset } = c;
  const { peak, fragment } = s;
  check(
    runs.length % RUN_STRIDE === 0 &&
      (far
        ? runs.length <= 4 * RUN_STRIDE && peakOffset === -1
        : promoted
          ? peakOffset >= 0 && peakOffset < c.count
          : peakOffset === -1),
    'Invalid pyramid support count or peak offset',
  );
  let minU = cell.u;
  let minV = cell.v;
  let maxU = cell.u + cell.spanU;
  let maxV = cell.v + cell.spanV;
  let area = 0;
  let items = 0;
  const start = exact.length;
  for (let i = 0; i < runs.length; i += RUN_STRIDE) {
    const step = runs[i + 4]!;
    const copies = runs[i + 5]!;
    check(
      Number.isSafeInteger(step) &&
        Number.isSafeInteger(copies) &&
        copies > 0 &&
        (copies === 1 ? step === 0 : step > 0) &&
        (far ? copies === 1 : items + copies <= c.count),
      'Invalid pyramid support run',
    );
    for (let j = 0; j < copies; j++, items++) {
      const box = {
        u: fragment.u + (runs[i]! + j * step),
        v: fragment.v + runs[i + 1]!,
        spanU: runs[i + 2]!,
        spanV: runs[i + 3]!,
      };
      checkGridBox(box, far ? cell : fragment);
      check(
        Number.isSafeInteger(runs[i]) &&
          Number.isSafeInteger(runs[i + 1]) &&
          box.spanU > 0 &&
          box.spanV > 0 &&
          s.bounds.minU <= box.u &&
          s.bounds.minV <= box.v &&
          box.u + box.spanU <= s.bounds.maxU &&
          box.v + box.spanV <= s.bounds.maxV,
        'Invalid pyramid support rectangle',
      );
      if (far) {
        check(!intersection(box, peak!), 'Pyramid block overlaps its peak');
        for (let k = start; k < exact.length; k++) {
          check(!intersection(box, exact[k]!), 'Overlapping pyramid blocks');
        }
        area += box.spanU * box.spanV;
      } else {
        check(hasCenter(cell, box), 'Pyramid support belongs to a different cell');
        if (items === peakOffset) {
          check(
            box.u === peak!.u &&
              box.v === peak!.v &&
              box.spanU === peak!.spanU &&
              box.spanV === peak!.spanV,
            'Invalid pyramid peak footprint',
          );
        }
        minU = Math.min(minU, box.u);
        minV = Math.min(minV, box.v);
        maxU = Math.max(maxU, box.u + box.spanU);
        maxV = Math.max(maxV, box.v + box.spanV);
      }
      exact.push(box);
    }
  }
  check(
    bounds.minU === minU &&
      bounds.minV === minV &&
      bounds.maxU === maxU &&
      bounds.maxV === maxV &&
      bounds.minZ === 0 &&
      bounds.maxHeightZ <= s.bounds.maxHeightZ,
    'Invalid pyramid cell bounds',
  );
  if (far) {
    const peakArea = intersection(peak!, cell);
    check(
      (!peakArea || bounds.maxHeightZ >= peak!.heightEnvelope) &&
        c.occupiedArea >= peakArea &&
        c.occupiedArea <= area + peakArea &&
        items > 0 === c.blockCount > 0 &&
        items > 0 === c.occupiedArea > peakArea,
      'Invalid pyramid residual coverage',
    );
    exact.length = start;
  } else {
    check(
      items === c.count && (!promoted || bounds.maxHeightZ >= peak!.heightEnvelope),
      'Inconsistent exact support',
    );
  }
}

/** Audit only the cells transmitted at this level. Hidden members remain host-owned. */
export function validatePyramidCells(s: PyramidSummary): void {
  const { fragment, bounds, cells, peak } = s;
  check(cells.length <= 256 && cells.length > 0 === !!peak, 'Invalid pyramid grid size');
  if (!peak) {
    return;
  }
  const grid = gridFor(fragment, bounds, s.count, false);
  const exact: Box[] = [];
  let count = 0;
  let area = 0;
  let sum = 0;
  let peakArea = 0;
  let found = false;
  let previous: SummaryCell | undefined;
  for (const c of cells) {
    const du = c.u - grid.u;
    const dv = c.v - grid.v;
    check(
      c.far === grid.far &&
        du >= 0 &&
        dv >= 0 &&
        du % grid.step === 0 &&
        dv % grid.step === 0 &&
        c.spanU === Math.min(grid.step, grid.spanU - du) &&
        c.spanV === Math.min(grid.step, grid.spanV - dv) &&
        c.spanU > 0 &&
        c.spanV > 0 &&
        (!previous || previous.v < c.v || (previous.v === c.v && previous.u < c.u)) &&
        Number.isSafeInteger(c.occupiedArea) &&
        c.occupiedArea > 0 &&
        c.occupiedArea <= c.spanU * c.spanV &&
        c.count <= c.occupiedArea &&
        c.density === c.occupiedArea / (c.spanU * c.spanV) &&
        count + c.count <= s.count,
      'Invalid pyramid cell position or density',
    );
    const cell = { u: fragment.u + c.u, v: fragment.v + c.v, spanU: c.spanU, spanV: c.spanV };
    const promoted = hasCenter(cell, peak);
    peakArea += intersection(cell, peak);
    checkHeights(c, s, promoted);
    checkSupports(c, s, exact, cell, promoted);
    found ||= promoted;
    count += c.count;
    area += c.occupiedArea;
    sum += c.heightSum;
    previous = c;
  }
  check(
    found &&
      peakArea === peak.spanU * peak.spanV &&
      count === s.count &&
      area === s.occupiedArea &&
      sameSum(sum, s.heightSum, count),
    'Inconsistent pyramid cell totals',
  );
  if (!grid.far) {
    checkDisjoint(exact);
    check(
      exact.reduce((sum, item) => sum + item.spanU * item.spanV, 0) === area,
      'Incomplete pyramid support area',
    );
    for (const c of cells) {
      const box = { u: fragment.u + c.u, v: fragment.v + c.v, spanU: c.spanU, spanV: c.spanV };
      let covered = 0;
      for (const support of exact) {
        covered += intersection(box, support);
      }
      check(covered === c.occupiedArea, 'Inconsistent pyramid support area');
    }
  }
}
