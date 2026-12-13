import { check } from '../guards.js';
import type { Box } from './graph.js';
import type { LayoutLeaf } from './model.js';
import type { PyramidEntry, PyramidSummary } from './pyramid.js';
import { SLOT_PITCH } from './shelves.js';
import { RUN_STRIDE, gridFor, type SummaryCell } from './summary-grid.js';

export function intersection(a: Box, b: Box): number {
  const width = Math.min(a.u + a.spanU, b.u + b.spanU) - Math.max(a.u, b.u);
  const height = Math.min(a.v + a.spanV, b.v + b.spanV) - Math.max(a.v, b.v);
  return width > 0 && height > 0 ? width * height : 0;
}

export function hasCenter(cell: Box, box: Box): boolean {
  const u = box.u - cell.u + box.spanU / 2;
  const v = box.v - cell.v + box.spanV / 2;
  return u >= 0 && u < cell.spanU && v >= 0 && v < cell.spanV;
}

// Count the complete rows and the last serpentine row without visiting
// any hidden objects. Integer cell edges never split a unit footprint.
export function slots(grid: NonNullable<LayoutLeaf['grid']>, box: Box): number {
  const { columns, occupied } = grid;
  const x = box.u - grid.u;
  const y = box.v - grid.v;
  const left = Math.max(0, Math.ceil(x / SLOT_PITCH));
  const right = Math.min(columns, Math.ceil((x + box.spanU) / SLOT_PITCH));
  if (left >= right) {
    return 0;
  }
  const top = Math.max(0, Math.ceil(y / SLOT_PITCH));
  const bottom = Math.ceil((y + box.spanV) / SLOT_PITCH);
  const full = Math.floor(occupied / columns);
  const rows = Math.max(0, Math.min(full, bottom) - top);
  let count = rows * (right - left);
  if (top <= full && full < bottom) {
    const tail = occupied % columns;
    count += Math.max(
      0,
      full % 2 ? right - Math.max(left, columns - tail) : Math.min(right, tail) - left,
    );
  }
  return count;
}

function runBox(fragment: Box, runs: SummaryCell['runs'], i: number): Box {
  return {
    u: fragment.u + runs[i]!,
    v: fragment.v + runs[i + 1]!,
    spanU: runs[i + 2]!,
    spanV: runs[i + 3]!,
  };
}

export function containsPeakCenter(cell: SummaryCell, peak: Box): boolean {
  if (!cell.far) {
    return cell.peakOffset !== -1;
  }
  const { minU, minV } = cell.bounds;
  return hasCenter({ u: minU, v: minV, spanU: cell.spanU, spanV: cell.spanV }, peak);
}

function clipped(a: Box, b: Box): Box | undefined {
  const u = Math.max(a.u, b.u);
  const v = Math.max(a.v, b.v);
  const spanU = Math.min(a.u + a.spanU, b.u + b.spanU) - u;
  const spanV = Math.min(a.v + a.spanV, b.v + b.spanV) - v;
  return spanU > 0 && spanV > 0 ? { u, v, spanU, spanV } : undefined;
}

function include(hull: Box | undefined, box: Box): Box {
  if (!hull) {
    return { ...box };
  }
  const right = Math.max(hull.u + hull.spanU, box.u + box.spanU);
  const bottom = Math.max(hull.v + hull.spanV, box.v + box.spanV);
  hull.u = Math.min(hull.u, box.u);
  hull.v = Math.min(hull.v, box.v);
  hull.spanU = right - hull.u;
  hull.spanV = bottom - hull.v;
  return hull;
}

function covers(hull: Box | undefined, box: Box): boolean {
  return (
    !!hull &&
    hull.u <= box.u &&
    hull.v <= box.v &&
    hull.u + hull.spanU >= box.u + box.spanU &&
    hull.v + hull.spanV >= box.v + box.spanV
  );
}

function blockHull(fragment: Box, cell: SummaryCell): Box | undefined {
  let hull: Box | undefined;
  for (let i = 0; i < cell.runs.length; i += RUN_STRIDE) {
    hull = include(hull, runBox(fragment, cell.runs, i));
  }
  return hull;
}

interface Coverage {
  cell: SummaryCell;
  hull: Box | undefined;
  known?: Box;
  possible?: Box;
  area: number;
  centers: number;
  contacts: number;
  child?: PyramidSummary;
  shared: number;
}

/** Project the child footprints onto the parent's bounded far grid.
 * Work follows the supplied rectangles and the cells they actually touch. */
export function validateFarExpansion(
  s: PyramidSummary,
  members: readonly Box[],
  children: readonly PyramidEntry[],
): void {
  const { fragment, bounds, cells } = s;
  const peak = s.peak!;
  const { step, spanU } = gridFor(fragment, bounds, s.count, false);
  const { minU, minV } = bounds;
  const columns = Math.ceil(spanU / step);
  const parents = new Map<number, Coverage>();
  for (const cell of cells) {
    const b = cell.bounds;
    const key = ((b.minV - minV) / step) * columns + (b.minU - minU) / step;
    parents.set(key, {
      cell,
      hull: blockHull(fragment, cell),
      area: 0,
      centers: 0,
      contacts: 0,
      shared: 0,
    });
  }
  const mismatch = 'Pyramid blocks contradict child footprints';

  function project(row: Box, nested?: { child: PyramidSummary; block: SummaryCell }) {
    const u = row.u - minU;
    const v = row.v - minV;
    const block = nested?.block;
    const child = nested?.child;
    const promoted = !block && row.u === peak.u && row.v === peak.v;
    const cx = Math.floor((u + row.spanU / 2) / step);
    const cy = Math.floor((v + row.spanV / 2) / step);
    const grouped = block && child && block.blockCount > 1;
    const area = grouped
      ? block.occupiedArea -
        intersection(
          { u: block.bounds.minU, v: block.bounds.minV, spanU: block.spanU, spanV: block.spanV },
          child.peak!,
        )
      : 0;
    let available = 0;
    let possible: Box | undefined;
    let covered = 0;
    const grid = child?.leaf?.grid;
    for (let y = Math.floor(v / step); y * step < v + row.spanV; y++) {
      for (let x = Math.floor(u / step); x * step < u + row.spanU; x++) {
        const part = parents.get(y * columns + x);
        const left = Math.max(u, x * step);
        const top = Math.max(v, y * step);
        const spanU = Math.min(u + row.spanU, (x + 1) * step) - left;
        const spanV = Math.min(v + row.spanV, (y + 1) * step) - top;
        const whole = spanU === row.spanU && spanV === row.spanV;
        if (grouped && !whole) {
          // A straddling hull can bridge gaps. Its contacts still need
          // enough space in the parent and must reach all four edges.
          if (part?.hull) {
            for (let j = 0; j < block.runs.length; j += RUN_STRIDE) {
              const box = runBox(child.fragment, block.runs, j);
              const clip = clipped(box, part.hull);
              if (clip) {
                available += clip.spanU * clip.spanV;
                possible = include(possible, clip);
                part.possible = include(part.possible, clip);
                if (grid) {
                  covered += slots(grid, clip);
                }
              }
            }
          }
          continue;
        }
        check(part !== undefined, 'Missing pyramid cell for a child footprint');
        part.area += grouped ? area : spanU * spanV;
        if (block && child) {
          // Centers and areas add across nested cells. The contacts may
          // repeat, so take their maximum within each child.
          if (whole) {
            part.centers += block.count - Number(containsPeakCenter(block, child.peak!));
          }
          if (child !== part.child) {
            part.child = child;
            part.shared = 0;
          }
          part.contacts += Math.max(0, block.blockCount - part.shared);
          part.shared = Math.max(part.shared, block.blockCount);
        } else {
          part.centers += Number(x === cx && y === cy);
          part.contacts += Number(!promoted);
        }
        if (!promoted) {
          const clip = { u: minU + left, v: minV + top, spanU, spanV };
          check(covers(part.hull, clip), mismatch);
          part.known = include(part.known, clip);
        }
        if (whole) {
          return;
        }
      }
    }
    if (grouped) {
      let required = 0;
      if (grid) {
        for (let i = 0; i < block.runs.length; i += RUN_STRIDE) {
          required += slots(grid, runBox(child.fragment, block.runs, i));
        }
      }
      check(covers(possible, row) && available >= area && covered === required, mismatch);
    }
  }

  for (const member of members) {
    project(member);
  }
  // The peak is already among the members. The runs enclose all
  // remaining contacts, even those with no center in the cell.
  for (const { summary } of children) {
    if (summary.cells[0]?.far) {
      for (const block of summary.cells) {
        const hull = blockHull(summary.fragment, block);
        if (hull) {
          project(hull, { child: summary, block });
        }
      }
    }
  }
  for (const part of parents.values()) {
    const { cell, hull, known, possible } = part;
    const complete = part.area === cell.occupiedArea;
    const exact = complete && !part.child;
    check(
      part.area <= cell.occupiedArea &&
        part.centers <= cell.count &&
        (!exact || part.centers === cell.count) &&
        (exact ? part.contacts === cell.blockCount : part.contacts <= cell.blockCount),
      'Pyramid cell totals contradict child footprints',
    );
    // Every edge must be supported. A complete cell cannot include
    // contributions from any of the straddling groups.
    if (hull) {
      check(covers(complete || !possible ? known : include(known, possible), hull), mismatch);
    }
  }
}
