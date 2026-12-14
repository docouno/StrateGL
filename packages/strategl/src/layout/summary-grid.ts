import { check } from '../guards.js';
import type { Box } from './graph.js';
import type { Bounds, PackedFragment } from './snapshot.js';
import type { SummaryPeak } from './summary.js';
import { stableSort } from './summary-sort.js';

export const CELL_WIDTH = 8;
export const RUN_STRIDE = 6;

export interface SummaryCell extends Readonly<Box> {
  /** World bounds include the whole support of every member of this group. */
  readonly bounds: Bounds;
  readonly occupiedArea: number;
  readonly density: number;
  readonly count: number;
  readonly heightSum: number;
  readonly meanHeight: number;
  /** [u, v, spanU, spanV, stepU, copies], relative to the region origin. */
  readonly runs: Float64Array<ArrayBuffer>;
  readonly blockCount: number;
  readonly blockHeight: number;
  /** Expanded ordinal omitted in isometric view. -1 if the peak is elsewhere. */
  readonly peakOffset: number;
}

/** Kept only in the resident model. */
export interface GridMember {
  peak: SummaryPeak;
}

/** Repeated cells on a path share one coverage buffer until a grid or membership changes. */
export interface SharedCell {
  fragment: PackedFragment;
  group: GridMember[];
  cell: SummaryCell;
}

export function memberCell(
  cells: readonly SummaryCell[],
  fragment: PackedFragment,
  member: SummaryPeak,
): number {
  // Match the sorted sparse grid. Use the same origin-relative midpoint as construction.
  const u = Math.floor((member.u - fragment.u + member.spanU / 2) / CELL_WIDTH) * CELL_WIDTH;
  const v = Math.floor((member.v - fragment.v + member.spanV / 2) / CELL_WIDTH) * CELL_WIDTH;
  let lo = 0;
  let hi = cells.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const cell = cells[mid]!;
    if (cell.v < v || (cell.v === v && cell.u < u)) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

export function checkGridBox(box: Box, parent?: Box): void {
  const { u, v, spanU, spanV } = box;
  check(
    Number.isSafeInteger(u) &&
      Number.isSafeInteger(v) &&
      Number.isSafeInteger(spanU) &&
      Number.isSafeInteger(spanV) &&
      Number.isSafeInteger(u + spanU) &&
      Number.isSafeInteger(v + spanV),
    'Expected integer summary geometry',
  );
  if (parent) {
    check(
      u >= parent.u &&
        v >= parent.v &&
        u + spanU <= parent.u + parent.spanU &&
        v + spanV <= parent.v + parent.spanV,
      'Summary content outside its primary fragment',
    );
  }
}

function add(tree: Int32Array, index: number, delta: number): void {
  for (let i = index + 1; i < tree.length; i += i & -i) {
    tree[i] = tree[i]! + delta;
  }
}

function prefix(tree: Int32Array, end: number): number {
  let total = 0;
  for (let i = end; i > 0; i -= i & -i) {
    total += tree[i]!;
  }
  return total;
}

/** Sweep half-open rectangles in O(n log n), independent of empty space and aspect ratio. */
export function* checkDisjoint(rows: readonly Box[], children: readonly Box[]): Generator<void> {
  if (rows.length + children.length < 2) {
    return;
  }
  const cuts: number[] = [];
  const rank = new Map<number, number>();
  function cut(v: number): void {
    if (!rank.has(v)) {
      rank.set(v, 0);
      cuts.push(v);
    }
  }
  const edges = new Array<{ u: number; v: number; end: number; delta: number }>(
    (rows.length + children.length) * 2,
  );
  let at = 0;
  for (const boxes of [rows, children]) {
    for (const { u, v, spanU, spanV } of boxes) {
      const end = v + spanV;
      cut(v);
      cut(end);
      edges[at++] = { u, v, end, delta: 1 };
      edges[at++] = { u: u + spanU, v, end, delta: -1 };
      if (at % 2048 === 0) {
        yield;
      }
    }
  }
  const ordered = yield* stableSort(cuts, (a, b) => a - b);
  for (let i = 0; i < ordered.length; i++) {
    if (i && i % 2048 === 0) {
      yield;
    }
    rank.set(ordered[i]!, i);
  }
  const starts = new Int32Array(rank.size + 1);
  const ends = new Int32Array(rank.size + 1);
  const events = yield* stableSort(edges, (a, b) => a.u - b.u || a.delta - b.delta);
  for (let i = 0; i < events.length; i++) {
    if (i && i % 2048 === 0) {
      yield;
    }
    const { v, end, delta } = events[i]!;
    const lo = rank.get(v)!;
    const hi = rank.get(end)!;
    if (delta > 0) {
      // Active intervals starting before hi, less those already ending at or before lo.
      check(prefix(starts, hi) === prefix(ends, lo + 1), 'Overlapping summary geometry');
    }
    add(starts, lo, delta);
    add(ends, hi, delta);
  }
}

interface CellDraft<T> extends Box {
  occupiedArea: number;
  group: T[];
}

function coverage(fragment: PackedFragment, group: readonly Box[]): Float64Array<ArrayBuffer> {
  const runs: number[] = [];
  for (let i = 0; i < group.length;) {
    const { u, v, spanU, spanV } = group[i]!;
    let count = 1;
    let step = 0;
    while (i + count < group.length) {
      const next = group[i + count]!;
      if (next.v !== v || next.spanU !== spanU || next.spanV !== spanV) {
        break;
      }
      if (count === 1) {
        step = next.u - u;
      } else if (next.u - u !== count * step) {
        break;
      }
      count++;
    }
    runs.push(u - fragment.u, v - fragment.v, spanU, spanV, step, count);
    i += count;
  }
  return new Float64Array(runs);
}

type Support = Pick<SummaryCell, keyof Box | 'bounds' | 'runs' | 'occupiedArea' | 'density'>;

export function support(
  fragment: PackedFragment,
  draft: CellDraft<unknown>,
  slots: readonly Box[],
  maxHeightZ: number,
): Support {
  const { u, v, spanU, spanV, occupiedArea } = draft;
  let minU = fragment.u + u;
  let minV = fragment.v + v;
  let maxU = minU + spanU;
  let maxV = minV + spanV;
  // A block cannot grow above its own members. A tall neighbor or a port
  // on the owning primary must not widen every block page in isometric view.
  for (const peak of slots) {
    minU = Math.min(minU, peak.u);
    minV = Math.min(minV, peak.v);
    maxU = Math.max(maxU, peak.u + peak.spanU);
    maxV = Math.max(maxV, peak.v + peak.spanV);
  }
  return {
    u,
    v,
    spanU,
    spanV,
    occupiedArea,
    density: occupiedArea / (spanU * spanV),
    bounds: { minU, minV, minZ: 0, maxU, maxV, maxHeightZ },
    runs: coverage(fragment, slots),
  };
}

export function measureCell(
  geometry: Support,
  group: readonly GridMember[],
  peak: SummaryPeak | null,
  replacement?: SummaryPeak,
): SummaryCell {
  const values = group.map(({ peak: current }) =>
    replacement !== undefined && replacement.rank === current.rank
      ? replacement.height
      : current.height,
  );
  const peakOffset =
    peak === null ? -1 : group.findIndex(({ peak: current }) => current.rank === peak.rank);
  return cellStats(geometry, values, peakOffset);
}

/** Physical slot order is unknown at the first reduction. Fold smaller
 * heights first and leave the maximum out of the residual when promoted. */
export function cellStats(geometry: Support, values: number[], peakOffset: number): SummaryCell {
  const count = values.length;
  if (count <= 24) {
    for (let i = 1; i < count; i++) {
      const value = values[i]!;
      let j = i - 1;
      while (j >= 0 && values[j]! > value) {
        values[j + 1] = values[j]!;
        j--;
      }
      values[j + 1] = value;
    }
  } else {
    values.sort((a, b) => a - b);
  }
  const blockCount = peakOffset < 0 ? count : count - 1;
  let blockSum = 0;
  for (let i = 0; i < blockCount; i++) {
    blockSum += values[i]!;
  }
  const heightSum = peakOffset < 0 ? blockSum : blockSum + values[blockCount]!;
  return {
    ...geometry,
    count,
    heightSum,
    blockCount,
    peakOffset,
    meanHeight: count ? heightSum / count : 0,
    blockHeight: blockCount ? blockSum / blockCount : 0,
  };
}

/** Charge each intersection, even across consecutive small footprints.
 * On false, yield and retry the same rectangle. One cursor per grid avoids
 * allocating an iterator for every unit slot. */
export function createCellWalk(
  visit: (x: number, y: number, u: number, v: number, endU: number, endV: number) => void,
  lane = 0,
) {
  const batch = 1024;
  let remaining = batch;
  let nextX: number | undefined;
  let nextY: number | undefined;
  return (u: number, v: number, spanU: number, spanV: number): boolean => {
    const endU = u + spanU;
    const endV = v + spanV;
    const left = Math.floor((u - lane) / CELL_WIDTH);
    let x = nextX ?? left;
    let y = nextY ?? Math.floor((v - lane) / CELL_WIDTH);
    for (; y * CELL_WIDTH < endV + lane; y++) {
      for (; x * CELL_WIDTH < endU + lane; x++) {
        if (!remaining) {
          nextX = x;
          nextY = y;
          remaining = batch;
          return false;
        }
        remaining--;
        visit(x, y, u, v, endU, endV);
      }
      x = left;
    }
    nextX = nextY = undefined;
    return true;
  };
}

export function createGrid<T>(fragment: PackedFragment): {
  cover(box: Box): boolean;
  center(box: Box): CellDraft<T>;
  ordered(): Generator<void, CellDraft<T>[]>;
} {
  const drafts = new Map<number, CellDraft<T>>();
  const cells: CellDraft<T>[] = [];
  const columns = Math.ceil(fragment.spanU / CELL_WIDTH);
  // Unit slots visit their center for both membership and coverage.
  let lastKey: number | undefined;
  let last: CellDraft<T>;
  function cell(x: number, y: number): CellDraft<T> {
    const key = y * columns + x;
    if (key === lastKey) {
      return last;
    }
    let entry = drafts.get(key);
    if (!entry) {
      const u = x * CELL_WIDTH;
      const v = y * CELL_WIDTH;
      entry = {
        u,
        v,
        spanU: Math.min(CELL_WIDTH, fragment.spanU - u),
        spanV: Math.min(CELL_WIDTH, fragment.spanV - v),
        occupiedArea: 0,
        group: [],
      };
      drafts.set(key, entry);
      cells.push(entry);
    }
    lastKey = key;
    last = entry;
    return entry;
  }
  const walk = createCellWalk((x, y, du, dv, endU, endV) => {
    const part = cell(x, y);
    const w = Math.min(endU, part.u + part.spanU) - Math.max(du, part.u);
    const h = Math.min(endV, part.v + part.spanV) - Math.max(dv, part.v);
    part.occupiedArea += w * h;
  });
  function cover({ u, v, spanU, spanV }: Box): boolean {
    return walk(u - fragment.u, v - fragment.v, spanU, spanV);
  }
  function center({ u, v, spanU, spanV }: Box): CellDraft<T> {
    // Subtract the origin before adding a half-span to retain sub-unit precision.
    return cell(
      Math.floor((u - fragment.u + spanU / 2) / CELL_WIDTH),
      Math.floor((v - fragment.v + spanV / 2) / CELL_WIDTH),
    );
  }
  return { cover, center, ordered: () => stableSort(cells, (a, b) => a.v - b.v || a.u - b.u) };
}

export interface SummaryGrid {
  groups: GridMember[][];
  cells: SummaryCell[];
  heightSum: number;
}

export function* buildGrid(
  fragment: PackedFragment,
  members: readonly GridMember[],
  start: number,
  end: number,
  peak: SummaryPeak | null,
  shared: Map<GridMember, SharedCell>,
): Generator<void, SummaryGrid> {
  const grid = createGrid<GridMember>(fragment);
  for (let i = start; i < end; i++) {
    const member = members[i]!;
    while (!grid.cover(member.peak)) {
      yield;
    }
    grid.center(member.peak).group.push(member);
  }
  const groups: GridMember[][] = [];
  const cells: SummaryCell[] = [];
  let heightSum = 0;
  for (const draft of yield* grid.ordered()) {
    if (cells.length && !(cells.length % 256)) {
      yield;
    }
    const group = draft.group;
    group.sort((a, b) => a.peak.v - b.peak.v || a.peak.u - b.peak.u);
    const first = group[0];
    const match = first && shared.get(first);
    let cell: SummaryCell;
    if (
      match &&
      match.fragment === fragment &&
      match.cell.occupiedArea === draft.occupiedArea &&
      match.group.length === group.length &&
      match.group.every((member, i) => member === group[i])
    ) {
      groups.push(match.group);
      const offset = group.findIndex((member) => member.peak === peak);
      cell = offset === match.cell.peakOffset ? match.cell : measureCell(match.cell, group, peak);
    } else {
      const slots = group.map(({ peak }) => peak);
      let maxHeightZ = 0;
      for (const slot of slots) {
        maxHeightZ = Math.max(maxHeightZ, slot.heightEnvelope);
      }
      cell = measureCell(support(fragment, draft, slots, maxHeightZ), group, peak);
      if (first) {
        shared.set(first, { fragment, group, cell });
      }
      groups.push(group);
    }
    cells.push(cell);
    heightSum += cell.heightSum;
  }
  return { groups, cells, heightSum };
}

/**
 * Exact bottom-up k-way merge of child grids sharing the same owning fragment.
 * Disjoint cells are reused in O(1) (only adjusting peakOffset -> -1 in O(1) when
 * a non-winning child's promoted peak is demoted); colliding cells across tile seams
 * are merged and re-measured identically to buildGrid.
 */
export function* mergeChildGrids(
  fragment: PackedFragment,
  childGrids: readonly SummaryGrid[],
  peak: SummaryPeak | null,
): Generator<void, SummaryGrid> {
  const k = childGrids.length;
  const cursors = new Uint32Array(k);
  const groups: GridMember[][] = [];
  const cells: SummaryCell[] = [];
  let heightSum = 0;
  let emitted = 0;
  const winners: number[] = [];

  for (;;) {
    let minV = Infinity;
    let minU = Infinity;
    winners.length = 0;
    for (let c = 0; c < k; c++) {
      const idx = cursors[c]!;
      const list = childGrids[c]!.cells;
      if (idx >= list.length) {
        continue;
      }
      const cell = list[idx]!;
      if (cell.v < minV || (cell.v === minV && cell.u < minU)) {
        minV = cell.v;
        minU = cell.u;
        winners.length = 0;
        winners.push(c);
      } else if (cell.v === minV && cell.u === minU) {
        winners.push(c);
      }
    }
    if (winners.length === 0) {
      break;
    }
    if (emitted && !(emitted & 511)) {
      yield;
    }
    emitted++;
    if (winners.length === 1) {
      const c = winners[0]!;
      const idx = cursors[c]!;
      cursors[c] = idx + 1;
      const srcCell = childGrids[c]!.cells[idx]!;
      const srcGroup = childGrids[c]!.groups[idx]!;
      let outCell = srcCell;
      if (srcCell.peakOffset >= 0) {
        const promotedMember = srcGroup[srcCell.peakOffset]?.peak;
        if (promotedMember !== peak) {
          // Demoting the child's peak to ordinary preserves heightSum and meanHeight bit-for-bit.
          outCell = {
            ...srcCell,
            peakOffset: -1,
            blockCount: srcCell.count,
            blockHeight: srcCell.meanHeight,
          };
        }
      }
      cells.push(outCell);
      groups.push(srcGroup);
      heightSum += outCell.heightSum;
    } else {
      // Two or more children contributed to the same 8×8 summary cell across a tile seam.
      const mergedGroup: GridMember[] = [];
      let occupiedArea = 0;
      let u = 0;
      let v = 0;
      let spanU = 0;
      let spanV = 0;
      for (let w = 0; w < winners.length; w++) {
        const c = winners[w]!;
        const idx = cursors[c]!;
        cursors[c] = idx + 1;
        const srcCell = childGrids[c]!.cells[idx]!;
        const srcGroup = childGrids[c]!.groups[idx]!;
        u = srcCell.u;
        v = srcCell.v;
        spanU = srcCell.spanU;
        spanV = srcCell.spanV;
        occupiedArea += srcCell.occupiedArea;
        for (let m = 0; m < srcGroup.length; m++) {
          mergedGroup.push(srcGroup[m]!);
        }
      }
      mergedGroup.sort((a, b) => a.peak.v - b.peak.v || a.peak.u - b.peak.u);
      const slots = mergedGroup.map(({ peak: p }) => p);
      let maxHeightZ = 0;
      for (const slot of slots) {
        if (slot.heightEnvelope > maxHeightZ) {
          maxHeightZ = slot.heightEnvelope;
        }
      }
      const cell = measureCell(
        support(
          fragment,
          { u, v, spanU, spanV, occupiedArea, group: mergedGroup },
          slots,
          maxHeightZ,
        ),
        mergedGroup,
        peak,
      );
      cells.push(cell);
      groups.push(mergedGroup);
      heightSum += cell.heightSum;
    }
  }
  return { groups, cells, heightSum };
}
