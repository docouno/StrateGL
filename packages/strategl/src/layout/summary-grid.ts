import { check } from '../guards.js';
import type { Box } from './graph.js';
import type { Bounds, PackedFragment } from './snapshot.js';
import { drain } from './steps.js';
import {
  buildFarGridStatic,
  buildFarGridSteps,
  defaultBetterItem,
  editFarGrid,
  type FarBucket,
  type ItemPeakComparator,
} from './summary-far.js';
import { buildFieldGrid, patchFieldGrid, sameCell, type FieldGrid } from './summary-field.js';
import { MAX_ROWS } from './summary-partition.js';
import { cellIndex, stableSort } from './summary-sort.js';
import type { SummaryPeak } from './summary.js';

export const NEAR_GRID_STEP = 8;
export const FAR_GRID_SIDE = 16;
export const RUN_STRIDE = 6;

export interface SummaryCell {
  readonly u: number;
  readonly v: number;
  readonly spanU: number;
  readonly spanV: number;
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
  /** Position in a fixed membership list, or the terminal number for placement. */
  order: number;
}

export interface CellEdit {
  readonly cells: number[];
  readonly nextCells: SummaryCell[];
  readonly visited: number;
  readonly commit?: () => void;
}

export interface NearSummaryGrid {
  readonly groups: GridMember[][];
  readonly cells: SummaryCell[];
}

export interface FarSummaryGrid {
  readonly buckets: FarBucket[];
  readonly cells: SummaryCell[];
}

export type SummaryGrid = NearSummaryGrid | FarSummaryGrid | FieldGrid;

/** Shared near/far step threshold used by grid summaries and progressive assignment scheduling. */
export function farStepFor(
  u: number,
  v: number,
  spanU: number,
  spanV: number,
  count: number,
  exact = false,
): { readonly far: boolean; readonly step: number } {
  const columns = Math.ceil((u + spanU) / NEAR_GRID_STEP) - Math.floor(u / NEAR_GRID_STEP);
  const rows = Math.ceil((v + spanV) / NEAR_GRID_STEP) - Math.floor(v / NEAR_GRID_STEP);
  if (exact || (count <= MAX_ROWS && columns <= FAR_GRID_SIDE && rows <= FAR_GRID_SIDE)) {
    return { far: false, step: NEAR_GRID_STEP };
  }
  return {
    far: true,
    step: Math.max(NEAR_GRID_STEP, Math.ceil(Math.max(spanU, spanV) / FAR_GRID_SIDE)),
  };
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
  const { far, step } = farStepFor(u, v, spanU, spanV, count, exact);
  if (!far) {
    return {
      far: false,
      u: 0,
      v: 0,
      spanU: fragment.spanU,
      spanV: fragment.spanV,
      step,
    };
  }
  return { far: true, u, v, spanU, spanV, step };
}

/** Repeated cells on a path share one coverage buffer until a grid or membership changes. */
export interface SharedCell {
  fragment: PackedFragment;
  group: GridMember[];
  cell: SummaryCell;
}

function sameItem(a: SummaryItem, b: SummaryItem | null): boolean {
  return b !== null && (a === b || (b.id !== '' && a.id === b.id));
}

function memberCell(
  cells: readonly SummaryCell[],
  fragment: PackedFragment,
  member: SummaryItem,
): number {
  // Match the sorted sparse grid. Use the same origin-relative midpoint as construction.
  const u =
    Math.floor((member.u - fragment.u + member.spanU / 2) / NEAR_GRID_STEP) * NEAR_GRID_STEP;
  const v =
    Math.floor((member.v - fragment.v + member.spanV / 2) / NEAR_GRID_STEP) * NEAR_GRID_STEP;
  return cellIndex(cells, u, v);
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
export function* checkDisjointSteps(
  rows: readonly Box[],
  children: readonly Box[],
): Generator<void> {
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

export function checkDisjoint(boxes: readonly Box[]): void {
  drain(checkDisjointSteps(boxes, []));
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

function measureCell(
  geometry: Support,
  group: readonly GridMember[],
  peak: SummaryItem | null,
  replacement?: SummaryItem,
): SummaryCell {
  const values = new Array<number>(group.length);
  let peakOffset = -1;
  for (let i = 0; i < group.length; i++) {
    const current = group[i]!.peak;
    const item = replacement && sameItem(current, replacement) ? replacement : current;
    values[i] = item.height;
    if (sameItem(item, peak)) {
      peakOffset = i;
    }
  }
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
  const maxHeight = count ? values[count - 1]! : 0;
  const heightSum = peakOffset < 0 ? blockSum : blockSum + values[blockCount]!;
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

/** Charge each intersection, even across consecutive small footprints.
 * On false, yield and retry the same rectangle. One cursor per grid avoids
 * allocating an iterator for every unit slot. */
function createCellWalk(
  visit: (x: number, y: number, u: number, v: number, endU: number, endV: number) => void,
) {
  const batch = 1024;
  let remaining = batch;
  let nextX: number | undefined;
  let nextY: number | undefined;
  return (u: number, v: number, spanU: number, spanV: number): boolean => {
    const endU = u + spanU;
    const endV = v + spanV;
    const left = Math.floor(u / NEAR_GRID_STEP);
    let x = nextX ?? left;
    let y = nextY ?? Math.floor(v / NEAR_GRID_STEP);
    for (; y * NEAR_GRID_STEP < endV; y++) {
      for (; x * NEAR_GRID_STEP < endU; x++) {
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
  const columns = Math.ceil(fragment.spanU / NEAR_GRID_STEP);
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
      Math.floor((u - fragment.u + spanU / 2) / NEAR_GRID_STEP),
      Math.floor((v - fragment.v + spanV / 2) / NEAR_GRID_STEP),
    );
  }
  return { cover, center, ordered: () => stableSort(cells, (a, b) => a.v - b.v || a.u - b.u) };
}

function buildNearGridStatic(
  fragment: PackedFragment,
  items: readonly SummaryItem[],
  start: number,
  end: number,
  peak: SummaryItem | null,
): SummaryCell[] {
  const drafts = new Map<number, CellDraft<SummaryItem>>();
  const columns = Math.ceil(fragment.spanU / NEAR_GRID_STEP);
  function cell(x: number, y: number): CellDraft<SummaryItem> {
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
    const values = new Array<number>(draft.group.length);
    let peakOffset = -1;
    let maxHeightZ = 0;
    for (let i = 0; i < draft.group.length; i++) {
      const item = draft.group[i]!;
      values[i] = item.height;
      if (sameItem(item, peak)) {
        peakOffset = i;
      }
      maxHeightZ = Math.max(maxHeightZ, item.heightEnvelope);
    }
    cells.push(cellStats(support(fragment, draft, draft.group, maxHeightZ), values, peakOffset));
  }
  return cells;
}

function* buildNearGridSteps(
  fragment: PackedFragment,
  members: readonly GridMember[],
  start: number,
  end: number,
  peak: SummaryItem | null,
  shared?: Map<GridMember, SharedCell>,
): Generator<void, NearSummaryGrid> {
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
  for (const draft of yield* grid.ordered()) {
    if (cells.length && !(cells.length % 256)) {
      yield;
    }
    const group = draft.group;
    group.sort((a, b) => a.peak.v - b.peak.v || a.peak.u - b.peak.u);
    const first = group[0];
    const match = first && shared?.get(first);
    let cell: SummaryCell;
    if (
      match &&
      match.fragment === fragment &&
      match.cell.occupiedArea === draft.occupiedArea &&
      match.group.length === group.length &&
      match.group.every((member, idx) => member === group[idx])
    ) {
      groups.push(match.group);
      const offset = group.findIndex((member) => sameItem(member.peak, peak));
      cell = offset === match.cell.peakOffset ? match.cell : measureCell(match.cell, group, peak);
    } else {
      const slots = group.map(({ peak: p }) => p);
      let maxHeightZ = 0;
      for (const slot of slots) {
        maxHeightZ = Math.max(maxHeightZ, slot.heightEnvelope);
      }
      cell = measureCell(support(fragment, draft, slots, maxHeightZ), group, peak);
      if (first) {
        shared?.set(first, { fragment, group, cell });
      }
      groups.push(group);
    }
    cells.push(cell);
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

export function* buildGridSteps(
  fragment: PackedFragment,
  bounds: Bounds,
  members: readonly GridMember[],
  start: number,
  end: number,
  peak: SummaryPeak | null,
  exact: boolean,
  options: {
    readonly shared?: Map<GridMember, SharedCell>;
    readonly editable?: boolean;
    readonly better?: ItemPeakComparator;
    readonly field?: { readonly first: number; readonly limit: number };
  },
): Generator<void, SummaryGrid> {
  const { field, shared, editable = true, better = defaultBetterItem } = options;
  const grid = gridFor(fragment, bounds, end - start, exact);
  if (grid.far && field) {
    return buildFieldGrid(fragment, grid, members, start, end, peak, field.first, field.limit);
  }
  return grid.far && peak
    ? yield* buildFarGridSteps(fragment, grid, members, start, end, peak, editable, better)
    : yield* buildNearGridSteps(fragment, members, start, end, peak, shared);
}

export function editGrid(
  grid: SummaryGrid,
  fragment: PackedFragment,
  member: GridMember,
  replacement: SummaryPeak,
  previous: SummaryPeak,
  peak: SummaryPeak,
): CellEdit {
  if ('field' in grid) {
    return patchFieldGrid(grid, fragment, member, replacement, previous, peak);
  }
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

/** A grounded unit contributes one center and one whole intersection. Large
 * neighbors can still cover this cell without their centers being in it. */
export function moveNearGrid(
  grid: NearSummaryGrid,
  fragment: PackedFragment,
  removed: readonly GridMember[],
  added: readonly GridMember[],
  previous: SummaryPeak | null,
  peak: SummaryPeak | null,
): NearSummaryGrid {
  const cells = grid.cells.slice();
  const groups = grid.groups.slice();
  // There are at most two edited slots. Measure a shared cell only after
  // both owners have left their old positions and entered their new ones.
  const edits: { u: number; v: number; delta: number; added: GridMember[] }[] = [];
  function include(member: GridMember, delta: number): void {
    const item = member.peak;
    const u = Math.floor((item.u - fragment.u) / NEAR_GRID_STEP) * NEAR_GRID_STEP;
    const v = Math.floor((item.v - fragment.v) / NEAR_GRID_STEP) * NEAR_GRID_STEP;
    let edit = edits.find((cell) => cell.u === u && cell.v === v);
    if (!edit) {
      edit = { u, v, delta: 0, added: [] };
      edits.push(edit);
    }
    edit.delta += delta;
    if (delta > 0) {
      edit.added.push(member);
    }
  }
  for (const member of removed) {
    include(member, -1);
  }
  for (const member of added) {
    include(member, 1);
  }
  for (const { u, v, delta, added: incoming } of edits) {
    const at = cellIndex(cells, u, v);
    const found = cells[at]?.u === u && cells[at].v === v;
    const occupiedArea = (found ? cells[at]!.occupiedArea : 0) + delta;
    if (!occupiedArea) {
      cells.splice(at, 1);
      groups.splice(at, 1);
      continue;
    }
    const group = found ? groups[at]!.filter((entry) => !removed.includes(entry)) : [];
    group.push(...incoming);
    group.sort((a, b) => a.peak.v - b.peak.v || a.peak.u - b.peak.u);
    const draft = {
      u,
      v,
      spanU: Math.min(NEAR_GRID_STEP, fragment.spanU - u),
      spanV: Math.min(NEAR_GRID_STEP, fragment.spanV - v),
      occupiedArea,
      group,
    };
    const slots = group.map((entry) => entry.peak);
    const maxHeightZ = slots.reduce((z, slot) => Math.max(z, slot.heightEnvelope), 0);
    const cell = measureCell(support(fragment, draft, slots, maxHeightZ), group, peak);
    if (!found || !sameCell(cells[at]!, cell)) {
      cells.splice(at, Number(found), cell);
    }
    groups.splice(at, Number(found), group);
  }
  // A stationary leader can gain or lose its promotion in a third cell.
  if (previous?.id !== peak?.id) {
    for (const leader of [previous, peak]) {
      if (
        !leader ||
        removed.some((row) => row.peak.id === leader.id) ||
        added.some((row) => row.peak.id === leader.id)
      ) {
        continue;
      }
      const index = memberCell(cells, fragment, leader);
      const cell = cells[index]!;
      if (!edits.some(({ u, v }) => cell.u === u && cell.v === v)) {
        cells[index] = measureCell(cell, groups[index]!, peak);
      }
    }
  }
  return { cells, groups };
}
