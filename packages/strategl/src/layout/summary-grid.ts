import { check } from '../guards.js';
import type { Box } from './graph.js';
import type { Bounds, PackedFragment } from './snapshot.js';
import { buildFarGrid, buildFarGridStatic, editFarGrid } from './summary-far.js';
import { MAX_ROWS } from './summary-partition.js';
import type { SummaryPeak } from './summary.js';

export const NEAR_GRID_STEP = 8;
export const FAR_GRID_SIDE = 16;
export const RUN_STRIDE = 6;

export interface SummaryCell extends Readonly<Box> {
  /** Far cells already exclude the exact peak from their clipped supports. */
  readonly far: boolean;
  /** Conservative world bounds for all supports including after peak changes. */
  readonly bounds: Bounds;
  readonly occupiedArea: number;
  readonly density: number;
  readonly count: number;
  readonly heightSum: number;
  readonly meanHeight: number;
  /** Actual maximum height among centers in this cell, zero if none. */
  readonly maxHeight: number;
  /** [u, v, spanU, spanV, stepU, copies], relative to the primary origin. */
  readonly runs: Float64Array<ArrayBuffer>;
  /** Non-peak members of the block. Near cells own centers, far cells own clipped intersections. */
  readonly blockCount: number;
  readonly blockHeight: number;
  /** Near run ordinal omitted in isometric view. -1 if no omission is needed. */
  readonly peakOffset: number;
}

export type SummaryItem = Pick<SummaryPeak, 'id' | 'height' | 'heightEnvelope' | keyof Box>;

export interface GridMember {
  peak: SummaryItem;
  /** Stable member order shared by all ancestor grids. */
  order: number;
}

export interface CellEdit {
  readonly cells: number[];
  readonly nextCells: SummaryCell[];
  readonly visited: number;
  readonly commit?: () => void;
}

export function gridFor(
  fragment: PackedFragment,
  bounds: Bounds,
  count: number,
  exact: boolean,
): Box & { step: number; far: boolean } {
  const u = bounds.minU - fragment.u;
  const v = bounds.minV - fragment.v;
  const spanU = bounds.maxU - bounds.minU;
  const spanV = bounds.maxV - bounds.minV;
  const columns = Math.ceil((u + spanU) / NEAR_GRID_STEP) - Math.floor(u / NEAR_GRID_STEP);
  const rows = Math.ceil((v + spanV) / NEAR_GRID_STEP) - Math.floor(v / NEAR_GRID_STEP);
  if (exact || (count <= MAX_ROWS && columns <= FAR_GRID_SIDE && rows <= FAR_GRID_SIDE)) {
    return {
      far: false,
      u: 0,
      v: 0,
      spanU: fragment.spanU,
      spanV: fragment.spanV,
      step: NEAR_GRID_STEP,
    };
  }
  return {
    far: true,
    u,
    v,
    spanU,
    spanV,
    step: Math.max(NEAR_GRID_STEP, Math.ceil(Math.max(spanU, spanV) / FAR_GRID_SIDE)),
  };
}

/** Repeated cells on a path share one coverage buffer until a grid or membership changes. */
export interface SharedCell {
  fragment: PackedFragment;
  group: GridMember[];
  cell: SummaryCell;
}

function memberCell(
  cells: readonly SummaryCell[],
  fragment: PackedFragment,
  member: SummaryPeak,
): number {
  // Match the sorted sparse grid. Use the same origin-relative midpoint as construction.
  const u =
    Math.floor((member.u - fragment.u + member.spanU / 2) / NEAR_GRID_STEP) * NEAR_GRID_STEP;
  const v =
    Math.floor((member.v - fragment.v + member.spanV / 2) / NEAR_GRID_STEP) * NEAR_GRID_STEP;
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
function areDisjoint(boxes: readonly Box[], gap: number): boolean {
  if (boxes.length < 2) {
    return true;
  }
  const cuts = new Set<number>();
  const edges = [];
  for (const { u, v, spanU, spanV } of boxes) {
    const end = v + spanV + gap;
    cuts.add(v);
    cuts.add(end);
    edges.push({ u, v, end, delta: 1 }, { u: u + spanU + gap, v, end, delta: -1 });
  }
  const rank = new Map([...cuts].sort((a, b) => a - b).map((v, i) => [v, i]));
  const starts = new Int32Array(rank.size + 1);
  const ends = new Int32Array(rank.size + 1);
  edges.sort((a, b) => a.u - b.u || a.delta - b.delta);
  for (const { v, end, delta } of edges) {
    const lo = rank.get(v)!;
    const hi = rank.get(end)!;
    if (delta > 0) {
      // Active intervals starting before hi, less those already ending at or before lo.
      if (prefix(starts, hi) !== prefix(ends, lo + 1)) {
        return false;
      }
    }
    add(starts, lo, delta);
    add(ends, hi, delta);
  }
  return true;
}

export function checkDisjoint(boxes: readonly Box[], gap = 0): void {
  check(
    areDisjoint(boxes, gap),
    gap ? 'Missing pyramid object passage' : 'Overlapping summary geometry',
  );
}

interface CellDraft extends Box {
  occupiedArea: number;
  group: GridMember[];
}

function coverage(fragment: PackedFragment, group: GridMember[]): Float64Array<ArrayBuffer> {
  const runs: number[] = [];
  for (let i = 0; i < group.length;) {
    const { u, v, spanU, spanV } = group[i]!.peak;
    let count = 1;
    let step = 0;
    while (i + count < group.length) {
      const next = group[i + count]!.peak;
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

function support(fragment: PackedFragment, draft: CellDraft): Support {
  const { u, v, spanU, spanV, group, occupiedArea } = draft;
  let minU = fragment.u + u;
  let minV = fragment.v + v;
  let maxU = minU + spanU;
  let maxV = minV + spanV;
  // A block cannot grow above its own members. A tall neighbor or a port
  // on the owning primary must not widen every block page in isometric view.
  let maxHeightZ = 0;
  for (const { peak } of group) {
    minU = Math.min(minU, peak.u);
    minV = Math.min(minV, peak.v);
    maxU = Math.max(maxU, peak.u + peak.spanU);
    maxV = Math.max(maxV, peak.v + peak.spanV);
    maxHeightZ = Math.max(maxHeightZ, peak.heightEnvelope);
  }
  return {
    u,
    v,
    spanU,
    spanV,
    occupiedArea,
    density: occupiedArea / (spanU * spanV),
    bounds: { minU, minV, minZ: 0, maxU, maxV, maxHeightZ },
    runs: coverage(fragment, group),
  };
}

function measureCell(
  geometry: Support,
  group: readonly GridMember[],
  peak: SummaryItem | null,
  replacement?: SummaryItem,
): SummaryCell {
  let heightSum = 0;
  let maxHeight = 0;
  let blockSum = 0;
  let peakOffset = -1;
  for (let i = 0; i < group.length; i++) {
    const current = group[i]!.peak;
    const item = replacement?.id === current.id ? replacement : current;
    heightSum += item.height;
    maxHeight = Math.max(maxHeight, item.height);
    if (item.id === peak?.id) {
      peakOffset = i;
    } else {
      // Subtraction from heightSum would erase small neighbors of a tall peak.
      blockSum += item.height;
    }
  }
  const count = group.length;
  const blockCount = peakOffset < 0 ? count : count - 1;
  return {
    ...geometry,
    far: false,
    maxHeight,
    count,
    heightSum,
    blockCount,
    peakOffset,
    meanHeight: count ? heightSum / count : 0,
    blockHeight: blockCount ? blockSum / blockCount : 0,
  };
}

interface StaticCellDraft extends Box {
  occupiedArea: number;
  group: SummaryItem[];
}

function coverageItems(
  fragment: PackedFragment,
  group: readonly SummaryItem[],
): Float64Array<ArrayBuffer> {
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

function supportItems(fragment: PackedFragment, draft: StaticCellDraft): Support {
  const { u, v, spanU, spanV, group, occupiedArea } = draft;
  let minU = fragment.u + u;
  let minV = fragment.v + v;
  let maxU = minU + spanU;
  let maxV = minV + spanV;
  let maxHeightZ = 0;
  for (const item of group) {
    minU = Math.min(minU, item.u);
    minV = Math.min(minV, item.v);
    maxU = Math.max(maxU, item.u + item.spanU);
    maxV = Math.max(maxV, item.v + item.spanV);
    maxHeightZ = Math.max(maxHeightZ, item.heightEnvelope);
  }
  return {
    u,
    v,
    spanU,
    spanV,
    occupiedArea,
    density: occupiedArea / (spanU * spanV),
    bounds: { minU, minV, minZ: 0, maxU, maxV, maxHeightZ },
    runs: coverageItems(fragment, group),
  };
}

function measureCellItems(
  geometry: Support,
  group: readonly SummaryItem[],
  peak: SummaryItem | null,
): SummaryCell {
  let heightSum = 0;
  let maxHeight = 0;
  let blockSum = 0;
  let peakOffset = -1;
  for (let i = 0; i < group.length; i++) {
    const item = group[i]!;
    heightSum += item.height;
    maxHeight = Math.max(maxHeight, item.height);
    if (item.id === peak?.id) {
      peakOffset = i;
    } else {
      blockSum += item.height;
    }
  }
  const count = group.length;
  const blockCount = peakOffset < 0 ? count : count - 1;
  return {
    ...geometry,
    far: false,
    maxHeight,
    count,
    heightSum,
    blockCount,
    peakOffset,
    meanHeight: count ? heightSum / count : 0,
    blockHeight: blockCount ? blockSum / blockCount : 0,
  };
}

function buildNearGridStatic(
  fragment: PackedFragment,
  items: readonly SummaryItem[],
  start: number,
  end: number,
  peak: SummaryItem | null,
): SummaryCell[] {
  const drafts = new Map<number, StaticCellDraft>();
  const columns = Math.ceil(fragment.spanU / NEAR_GRID_STEP);
  function cell(x: number, y: number): StaticCellDraft {
    const key = y * columns + x;
    let entry = drafts.get(key);
    if (!entry) {
      const u = x * NEAR_GRID_STEP;
      const v = y * NEAR_GRID_STEP;
      entry = {
        u,
        v,
        spanU: Math.min(NEAR_GRID_STEP, fragment.spanU - u),
        spanV: Math.min(NEAR_GRID_STEP, fragment.spanV - v),
        occupiedArea: 0,
        group: [],
      };
      drafts.set(key, entry);
    }
    return entry;
  }
  for (let i = start; i < end; i++) {
    const item = items[i]!;
    const { u, v, spanU, spanV } = item;
    const du = u - fragment.u;
    const dv = v - fragment.v;
    const endU = du + spanU;
    const endV = dv + spanV;
    for (let y = Math.floor(dv / NEAR_GRID_STEP); y * NEAR_GRID_STEP < endV; y++) {
      for (let x = Math.floor(du / NEAR_GRID_STEP); x * NEAR_GRID_STEP < endU; x++) {
        const part = cell(x, y);
        const w = Math.min(endU, part.u + part.spanU) - Math.max(du, part.u);
        const h = Math.min(endV, part.v + part.spanV) - Math.max(dv, part.v);
        part.occupiedArea += w * h;
      }
    }
    cell(
      Math.floor((du + spanU / 2) / NEAR_GRID_STEP),
      Math.floor((dv + spanV / 2) / NEAR_GRID_STEP),
    ).group.push(item);
  }
  const cells: SummaryCell[] = [];
  for (const draft of [...drafts.values()].sort((a, b) => a.v - b.v || a.u - b.u)) {
    draft.group.sort((a, b) => a.v - b.v || a.u - b.u);
    cells.push(measureCellItems(supportItems(fragment, draft), draft.group, peak));
  }
  return cells;
}

function buildNearGrid(
  fragment: PackedFragment,
  members: readonly GridMember[],
  start: number,
  end: number,
  peak: SummaryItem | null,
  shared?: Map<GridMember, SharedCell>,
): { groups: GridMember[][]; cells: SummaryCell[] } {
  const drafts = new Map<number, CellDraft>();
  const columns = Math.ceil(fragment.spanU / NEAR_GRID_STEP);
  function cell(x: number, y: number): CellDraft {
    const key = y * columns + x;
    let entry = drafts.get(key);
    if (!entry) {
      const u = x * NEAR_GRID_STEP;
      const v = y * NEAR_GRID_STEP;
      entry = {
        u,
        v,
        spanU: Math.min(NEAR_GRID_STEP, fragment.spanU - u),
        spanV: Math.min(NEAR_GRID_STEP, fragment.spanV - v),
        occupiedArea: 0,
        group: [],
      };
      drafts.set(key, entry);
    }
    return entry;
  }
  for (let i = start; i < end; i++) {
    const member = members[i]!;
    const { u, v, spanU, spanV } = member.peak;
    const du = u - fragment.u;
    const dv = v - fragment.v;
    const endU = du + spanU;
    const endV = dv + spanV;
    for (let y = Math.floor(dv / NEAR_GRID_STEP); y * NEAR_GRID_STEP < endV; y++) {
      for (let x = Math.floor(du / NEAR_GRID_STEP); x * NEAR_GRID_STEP < endU; x++) {
        const part = cell(x, y);
        const w = Math.min(endU, part.u + part.spanU) - Math.max(du, part.u);
        const h = Math.min(endV, part.v + part.spanV) - Math.max(dv, part.v);
        part.occupiedArea += w * h;
      }
    }
    // Subtract the origin before adding a half-span to retain sub-unit precision.
    cell(
      Math.floor((du + spanU / 2) / NEAR_GRID_STEP),
      Math.floor((dv + spanV / 2) / NEAR_GRID_STEP),
    ).group.push(member);
  }
  const groups: GridMember[][] = [];
  const cells: SummaryCell[] = [];
  for (const draft of [...drafts.values()].sort((a, b) => a.v - b.v || a.u - b.u)) {
    const group = draft.group;
    group.sort((a, b) => a.peak.v - b.peak.v || a.peak.u - b.peak.u);
    const first = group[0];
    const match = first && shared?.get(first);
    if (
      match &&
      match.fragment === fragment &&
      match.cell.occupiedArea === draft.occupiedArea &&
      match.group.length === group.length &&
      match.group.every((member, i) => member === group[i])
    ) {
      groups.push(match.group);
      const offset = group.findIndex((member) => member.peak.id === peak?.id);
      cells.push(
        offset === match.cell.peakOffset ? match.cell : measureCell(match.cell, group, peak),
      );
    } else {
      const cell = measureCell(support(fragment, draft), group, peak);
      if (first) {
        shared?.set(first, { fragment, group, cell });
      }
      groups.push(group);
      cells.push(cell);
    }
  }
  return { groups, cells };
}

export function buildStaticGrid(
  fragment: PackedFragment,
  bounds: Bounds,
  items: readonly SummaryItem[],
  start: number,
  end: number,
  peak: SummaryItem | null,
  exact: boolean,
): SummaryCell[] {
  if (!peak) {
    return [];
  }
  const grid = gridFor(fragment, bounds, end - start, exact);
  return grid.far
    ? buildFarGridStatic(fragment, grid, items, start, end, peak)
    : buildNearGridStatic(fragment, items, start, end, peak);
}

export function buildGrid(
  fragment: PackedFragment,
  bounds: Bounds,
  members: readonly GridMember[],
  start: number,
  end: number,
  peak: SummaryPeak | null,
  exact: boolean,
  shared: Map<GridMember, SharedCell>,
): ReturnType<typeof buildNearGrid> | ReturnType<typeof buildFarGrid> {
  const grid = gridFor(fragment, bounds, end - start, exact);
  return grid.far && peak
    ? buildFarGrid(fragment, grid, members, start, end, peak)
    : buildNearGrid(fragment, members, start, end, peak, shared);
}

export function editGrid(
  grid: ReturnType<typeof buildGrid>,
  fragment: PackedFragment,
  member: GridMember,
  replacement: SummaryPeak,
  previous: SummaryPeak,
  peak: SummaryPeak,
): CellEdit {
  if ('buckets' in grid) {
    return editFarGrid(fragment, grid.buckets, member, replacement, previous, peak);
  }
  const cells = [memberCell(grid.cells, fragment, replacement)];
  if (peak.id !== previous.id) {
    const other = peak.id === replacement.id ? previous : peak;
    const cell = memberCell(grid.cells, fragment, other);
    if (cell !== cells[0]) {
      cells.push(cell);
    }
  }
  let visited = 0;
  const nextCells = cells.map((index) => {
    const group = grid.groups[index]!;
    visited += group.length;
    return measureCell(grid.cells[index]!, group, peak, replacement);
  });
  return { cells, nextCells, visited };
}
