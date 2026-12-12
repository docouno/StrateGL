import { check } from '../guards.js';
import type { Box } from './graph.js';
import type { Bounds, PackedFragment } from './snapshot.js';
import type { SummaryPeak } from './summary.js';

const WIDTH = 8;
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
  const u = Math.floor((member.u - fragment.u + member.spanU / 2) / WIDTH) * WIDTH;
  const v = Math.floor((member.v - fragment.v + member.spanV / 2) / WIDTH) * WIDTH;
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
function areDisjoint(boxes: readonly Box[]): boolean {
  if (boxes.length < 2) {
    return true;
  }
  const cuts = new Set<number>();
  const edges = [];
  for (const { u, v, spanU, spanV } of boxes) {
    const end = v + spanV;
    cuts.add(v);
    cuts.add(end);
    edges.push({ u, v, end, delta: 1 }, { u: u + spanU, v, end, delta: -1 });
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

export function checkDisjoint(boxes: readonly Box[]): void {
  check(areDisjoint(boxes), 'Overlapping summary geometry');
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

export function measureCell(
  geometry: Support,
  group: readonly GridMember[],
  peak: SummaryPeak | null,
  replacement?: SummaryPeak,
): SummaryCell {
  let heightSum = 0;
  let blockSum = 0;
  let peakOffset = -1;
  for (let i = 0; i < group.length; i++) {
    const current = group[i]!.peak;
    const item = replacement?.id === current.id ? replacement : current;
    heightSum += item.height;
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
    count,
    heightSum,
    blockCount,
    peakOffset,
    meanHeight: count ? heightSum / count : 0,
    blockHeight: blockCount ? blockSum / blockCount : 0,
  };
}

export function buildGrid(
  fragment: PackedFragment,
  members: readonly GridMember[],
  peak: SummaryPeak | null,
  shared: Map<GridMember, SharedCell>,
): { groups: GridMember[][]; cells: SummaryCell[] } {
  const drafts = new Map<number, CellDraft>();
  const columns = Math.ceil(fragment.spanU / WIDTH);
  function cell(x: number, y: number): CellDraft {
    const key = y * columns + x;
    let entry = drafts.get(key);
    if (!entry) {
      const u = x * WIDTH;
      const v = y * WIDTH;
      entry = {
        u,
        v,
        spanU: Math.min(WIDTH, fragment.spanU - u),
        spanV: Math.min(WIDTH, fragment.spanV - v),
        occupiedArea: 0,
        group: [],
      };
      drafts.set(key, entry);
    }
    return entry;
  }
  for (const member of members) {
    const { u, v, spanU, spanV } = member.peak;
    const du = u - fragment.u;
    const dv = v - fragment.v;
    const endU = du + spanU;
    const endV = dv + spanV;
    for (let y = Math.floor(dv / WIDTH); y * WIDTH < endV; y++) {
      for (let x = Math.floor(du / WIDTH); x * WIDTH < endU; x++) {
        const part = cell(x, y);
        const w = Math.min(endU, part.u + part.spanU) - Math.max(du, part.u);
        const h = Math.min(endV, part.v + part.spanV) - Math.max(dv, part.v);
        part.occupiedArea += w * h;
      }
    }
    // Subtract the origin before adding a half-span to retain sub-unit precision.
    cell(Math.floor((du + spanU / 2) / WIDTH), Math.floor((dv + spanV / 2) / WIDTH)).group.push(
      member,
    );
  }
  const groups: GridMember[][] = [];
  const cells: SummaryCell[] = [];
  for (const draft of [...drafts.values()].sort((a, b) => a.v - b.v || a.u - b.u)) {
    const group = draft.group;
    group.sort((a, b) => a.peak.v - b.peak.v || a.peak.u - b.peak.u);
    const first = group[0];
    const match = first && shared.get(first);
    if (
      match &&
      match.fragment === fragment &&
      match.cell.occupiedArea === draft.occupiedArea &&
      match.group.length === group.length &&
      match.group.every((member, i) => member === group[i])
    ) {
      groups.push(match.group);
      const offset = group.findIndex((member) => member.peak === peak);
      cells.push(
        offset === match.cell.peakOffset ? match.cell : measureCell(match.cell, group, peak),
      );
    } else {
      const cell = measureCell(support(fragment, draft), group, peak);
      if (first) {
        shared.set(first, { fragment, group, cell });
      }
      groups.push(group);
      cells.push(cell);
    }
  }
  return { groups, cells };
}
