import type { Box } from './graph.js';
import { SPATIAL_NODE_SIZE as FANOUT } from './packed-tree.js';
import type { PackedFragment } from './snapshot.js';
import { drain } from './steps.js';
import type { CellEdit, GridMember, SummaryCell, SummaryItem } from './summary-grid.js';

export type ItemPeakComparator = (candidate: SummaryItem, current: SummaryItem) => boolean;

export function defaultBetterItem(candidate: SummaryItem, current: SummaryItem): boolean {
  return (
    candidate.height > current.height ||
    (candidate.height === current.height && candidate.id < current.id)
  );
}

/** A vote follows the center; geometry and fallback height follow every intersection. */
class Totals {
  count = 0;
  heightSum = 0;
  intersections = 0;
  intersectionSum = 0;
  minU: number = Infinity;
  minV: number = Infinity;
  maxU: number = -Infinity;
  maxV: number = -Infinity;

  copyFrom(other: Totals): void {
    this.count = other.count;
    this.heightSum = other.heightSum;
    this.intersections = other.intersections;
    this.intersectionSum = other.intersectionSum;
    this.minU = other.minU;
    this.minV = other.minV;
    this.maxU = other.maxU;
    this.maxV = other.maxV;
  }

  add(item: SummaryItem, center: boolean): void {
    if (center) {
      this.count++;
      this.heightSum += item.height;
    }
    this.intersections++;
    this.intersectionSum += item.height;
    this.minU = Math.min(this.minU, item.u);
    this.minV = Math.min(this.minV, item.v);
    this.maxU = Math.max(this.maxU, item.u + item.spanU);
    this.maxV = Math.max(this.maxV, item.v + item.spanV);
  }

  merge(other: Totals): void {
    this.count += other.count;
    this.heightSum += other.heightSum;
    this.intersections += other.intersections;
    this.intersectionSum += other.intersectionSum;
    this.minU = Math.min(this.minU, other.minU);
    this.minV = Math.min(this.minV, other.minV);
    this.maxU = Math.max(this.maxU, other.maxU);
    this.maxV = Math.max(this.maxV, other.maxV);
  }
}

/** If the regional peak touches this cell, it wins here too. Keep the
 * reduction with that member omitted so even sub-ULP neighbors survive. */
class Aggregate {
  readonly all: Totals = new Totals();
  readonly rest: Totals = new Totals();
  winner: SummaryItem | null = null;
  maxHeight = 0;

  private promote(item: SummaryItem, better: ItemPeakComparator): boolean {
    const { winner } = this;
    if (!winner) {
      this.winner = item;
      return true;
    }
    if (better(item, winner)) {
      this.winner = item;
      this.rest.copyFrom(this.all);
      return true;
    }
    return false;
  }

  add(item: SummaryItem, cell: Box, better: ItemPeakComparator): void {
    const x = item.u - cell.u + item.spanU / 2;
    const y = item.v - cell.v + item.spanV / 2;
    const center = x >= 0 && x < cell.spanU && y >= 0 && y < cell.spanV;
    if (center) {
      this.maxHeight = Math.max(this.maxHeight, item.height);
    }
    if (!this.promote(item, better)) {
      this.rest.add(item, center);
    }
    this.all.add(item, center);
  }

  merge(child: Aggregate, better: ItemPeakComparator): void {
    this.rest.merge(this.promote(child.winner!, better) ? child.rest : child.all);
    this.all.merge(child.all);
    this.maxHeight = Math.max(this.maxHeight, child.maxHeight);
  }
}

export function cutFarRuns(
  fragment: PackedFragment,
  cell: Box,
  area: {
    readonly minU: number;
    readonly minV: number;
    readonly maxU: number;
    readonly maxV: number;
  },
  peak: Box | null,
): Float64Array<ArrayBuffer> {
  const x = Math.max(cell.u, area.minU);
  const y = Math.max(cell.v, area.minV);
  const right = Math.min(cell.u + cell.spanU, area.maxU);
  const bottom = Math.min(cell.v + cell.spanV, area.maxV);
  const runs: number[] = [];
  function rectangle(u: number, v: number, endU: number, endV: number) {
    if (u < endU && v < endV) {
      runs.push(u - fragment.u, v - fragment.v, endU - u, endV - v, 0, 1);
    }
  }
  if (
    peak &&
    peak.u < right &&
    peak.u + peak.spanU > x &&
    peak.v < bottom &&
    peak.v + peak.spanV > y
  ) {
    const top = Math.max(y, peak.v);
    const end = Math.min(bottom, peak.v + peak.spanV);
    rectangle(x, y, right, top);
    rectangle(x, end, right, bottom);
    rectangle(x, top, peak.u, end);
    rectangle(peak.u + peak.spanU, top, right, end);
  } else {
    rectangle(x, y, right, bottom);
  }
  return new Float64Array(runs);
}

export interface FarBucket extends Box {
  occupiedArea: number;
  maxHeightZ: number;
  members: GridMember[];
  levels: Aggregate[][];
}

function measured(
  fragment: PackedFragment,
  bucket: FarBucket,
  aggregate: Aggregate,
  peak: SummaryItem,
): SummaryCell {
  const { u, v, spanU, spanV, maxHeightZ, occupiedArea } = bucket;
  const { count, heightSum } = aggregate.all;
  const winner = aggregate.winner!;
  const promoted = winner === peak || (peak.id !== '' && winner.id === peak.id);
  const residual = promoted ? aggregate.rest : aggregate.all;
  const votes = residual.count || residual.intersections;
  const sum = residual.count ? residual.heightSum : residual.intersectionSum;
  return {
    far: true,
    u: u - fragment.u,
    v: v - fragment.v,
    spanU,
    spanV,
    bounds: { minU: u, minV: v, maxU: u + spanU, maxV: v + spanV, minZ: 0, maxHeightZ },
    occupiedArea,
    density: occupiedArea / (spanU * spanV),
    count,
    heightSum,
    meanHeight: count ? heightSum / count : 0,
    maxHeight: aggregate.maxHeight,
    runs: cutFarRuns(fragment, bucket, residual, promoted ? peak : null),
    blockCount: residual.intersections,
    blockHeight: votes ? sum / votes : 0,
    peakOffset: -1,
  };
}

function reduce(
  children: Aggregate[],
  start: number,
  better: ItemPeakComparator,
  index?: number,
  next?: Aggregate,
): Aggregate {
  const result = new Aggregate();
  for (let i = start; i < Math.min(start + FANOUT, children.length); i++) {
    result.merge(i === index ? next! : children[i]!, better);
  }
  return result;
}

// Release completed groups on the immutable host while retaining the same
// summation order as the editable tree. One partial group per level suffices.
function flush(levels: Aggregate[][], better: ItemPeakComparator): void {
  for (let i = 0; levels[i]!.length === FANOUT; i++) {
    const current = levels[i]!;
    const parent = (levels[i + 1] ??= []);
    parent.push(reduce(current, 0, better));
    current.length = 0;
  }
}

function accumulateBucket(
  slots: (FarBucket | undefined)[],
  columns: number,
  originU: number,
  originV: number,
  grid: Box & { step: number },
  item: SummaryItem,
  member: GridMember | null,
  better: ItemPeakComparator,
): void {
  const { step } = grid;
  const endU = item.u + item.spanU;
  const endV = item.v + item.spanV;
  for (let y = Math.floor((item.v - originV) / step); y * step < endV - originV; y++) {
    const rowOffset = y * columns;
    for (let x = Math.floor((item.u - originU) / step); x * step < endU - originU; x++) {
      const key = rowOffset + x;
      let bucket = slots[key];
      if (!bucket) {
        bucket = {
          u: originU + x * step,
          v: originV + y * step,
          spanU: Math.min(step, grid.spanU - x * step),
          spanV: Math.min(step, grid.spanV - y * step),
          occupiedArea: 0,
          maxHeightZ: 0,
          members: [],
          levels: [[]],
        };
        slots[key] = bucket;
      }
      const w = Math.min(endU, bucket.u + bucket.spanU) - Math.max(item.u, bucket.u);
      const h = Math.min(endV, bucket.v + bucket.spanV) - Math.max(item.v, bucket.v);
      bucket.occupiedArea += w * h;
      if (item.heightEnvelope > bucket.maxHeightZ) {
        bucket.maxHeightZ = item.heightEnvelope;
      }
      const level = bucket.levels[0]!;
      let current = level[level.length - 1];
      if (!current || current.all.intersections === FANOUT) {
        current = new Aggregate();
        level.push(current);
      }
      current.add(item, bucket, better);
      if (member) {
        bucket.members.push(member);
      } else if (current.all.intersections === FANOUT) {
        flush(bucket.levels, better);
      }
    }
  }
}

function finalizeBuckets(
  fragment: PackedFragment,
  slots: (FarBucket | undefined)[],
  peak: SummaryItem,
  editable: boolean,
  better: ItemPeakComparator,
): { cells: SummaryCell[]; buckets: FarBucket[] } {
  const buckets: FarBucket[] = [];
  for (let i = 0; i < slots.length; i++) {
    const bucket = slots[i];
    if (bucket) {
      buckets.push(bucket);
    }
  }
  const cells = buckets.map((bucket) => {
    const { levels } = bucket;
    for (let i = 0; ; i++) {
      const level = levels[i]!;
      if (i === levels.length - 1 && level.length === 1) {
        const cell = measured(fragment, bucket, level[0]!, peak);
        // Keep only member references in a one-block cell. Recomputing its
        // small reduction costs no more than one step in a larger tree.
        if (editable && levels.length === 1) {
          bucket.levels = [];
        }
        return cell;
      }
      const parents = (levels[i + 1] ??= []);
      for (let start = 0; start < level.length; start += FANOUT) {
        parents.push(reduce(level, start, better));
      }
    }
  });
  return { cells, buckets };
}

/** Stream static items into at most 16x16 dense slots with zero member wrappers. */
export function buildFarGridStatic(
  fragment: PackedFragment,
  grid: Box & { step: number },
  items: readonly SummaryItem[],
  start: number,
  end: number,
  peak: SummaryItem,
): SummaryCell[] {
  const originU = fragment.u + grid.u;
  const originV = fragment.v + grid.v;
  const columns = Math.ceil(grid.spanU / grid.step);
  const rows = Math.ceil(grid.spanV / grid.step);
  const slots = new Array<FarBucket | undefined>(columns * rows);
  for (let i = start; i < end; i++) {
    accumulateBucket(slots, columns, originU, originV, grid, items[i]!, null, defaultBetterItem);
  }
  return finalizeBuckets(fragment, slots, peak, false, defaultBetterItem).cells;
}

/** Cooperative variant used by both editable local scenes and immutable progressive builds. */
export function* buildFarGridSteps(
  fragment: PackedFragment,
  grid: Box & { step: number },
  members: readonly GridMember[],
  start: number,
  end: number,
  peak: SummaryItem,
  editable: boolean,
  better: ItemPeakComparator = defaultBetterItem,
): Generator<void, { cells: SummaryCell[]; buckets: FarBucket[] }> {
  const originU = fragment.u + grid.u;
  const originV = fragment.v + grid.v;
  const columns = Math.ceil(grid.spanU / grid.step);
  const rows = Math.ceil(grid.spanV / grid.step);
  const slots = new Array<FarBucket | undefined>(columns * rows);
  for (let i = start; i < end; i++) {
    if (i > start && (i - start) % 4096 === 0) {
      yield;
    }
    const member = members[i]!;
    accumulateBucket(
      slots,
      columns,
      originU,
      originV,
      grid,
      member.peak,
      editable ? member : null,
      better,
    );
  }
  return finalizeBuckets(fragment, slots, peak, editable, better);
}

/** Editable local model retains source members and reductions for incremental path copies. */
export function buildFarGrid(
  fragment: PackedFragment,
  grid: Box & { step: number },
  members: readonly GridMember[],
  start: number,
  end: number,
  peak: SummaryItem,
): { cells: SummaryCell[]; buckets: FarBucket[] } {
  return drain(buildFarGridSteps(fragment, grid, members, start, end, peak, true));
}

export function editFarGrid(
  fragment: PackedFragment,
  buckets: readonly FarBucket[],
  member: GridMember,
  replacement: SummaryItem,
  previous: SummaryItem,
  peak: SummaryItem,
): CellEdit {
  const edits: { level: Aggregate[]; index: number; value: Aggregate }[] = [];
  const cells: number[] = [];
  const nextCells: SummaryCell[] = [];
  let visited = 0;
  function intersects(bucket: FarBucket, item: SummaryItem) {
    return (
      item.u < bucket.u + bucket.spanU &&
      item.u + item.spanU > bucket.u &&
      item.v < bucket.v + bucket.spanV &&
      item.v + item.spanV > bucket.v
    );
  }
  // At most 16 x 16 occupied cells, independent of the number of entities.
  for (const [index, bucket] of buckets.entries()) {
    const { members, levels } = bucket;
    const changed = intersects(bucket, replacement);
    if (
      !changed &&
      (previous.id === peak.id || (!intersects(bucket, previous) && !intersects(bucket, peak)))
    ) {
      continue;
    }
    let value: Aggregate;
    if (!levels.length) {
      value = new Aggregate();
      for (const row of members) {
        value.add(row === member ? replacement : row.peak, bucket, defaultBetterItem);
        visited++;
      }
    } else if (changed) {
      let lo = 0;
      let hi = members.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (members[mid]!.order < member.order) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      let at = Math.floor(lo / FANOUT);
      const start = at * FANOUT;
      value = new Aggregate();
      for (let i = start; i < Math.min(start + FANOUT, members.length); i++) {
        value.add(i === lo ? replacement : members[i]!.peak, bucket, defaultBetterItem);
        visited++;
      }
      edits.push({ level: levels[0]!, index: at, value });
      for (let i = 1; i < levels.length; i++) {
        const siblings = levels[i - 1]!;
        const parent = Math.floor(at / FANOUT);
        value = reduce(siblings, parent * FANOUT, defaultBetterItem, at, value);
        visited += Math.min(FANOUT, siblings.length - parent * FANOUT);
        at = parent;
        edits.push({ level: levels[i]!, index: at, value });
      }
    } else {
      value = levels.at(-1)![0]!;
    }
    cells.push(index);
    nextCells.push(measured(fragment, bucket, value, peak));
  }
  return {
    cells,
    nextCells,
    visited,
    commit() {
      for (const { level, index, value } of edits) {
        level[index] = value;
      }
    },
  };
}
