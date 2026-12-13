import type { Box } from './graph.js';
import { SPATIAL_NODE_SIZE as FANOUT } from './packed-tree.js';
import type { PackedFragment } from './snapshot.js';
import type { CellEdit, GridMember, SummaryCell, SummaryItem } from './summary-grid.js';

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

  private promote(item: SummaryItem): boolean {
    const { winner } = this;
    if (
      !winner ||
      item.height > winner.height ||
      (item.height === winner.height && item.id < winner.id)
    ) {
      this.winner = item;
      Object.assign(this.rest, this.all);
      return true;
    }
    return false;
  }

  add(item: SummaryItem, cell: Box): void {
    const x = item.u - cell.u + item.spanU / 2;
    const y = item.v - cell.v + item.spanV / 2;
    const center = x >= 0 && x < cell.spanU && y >= 0 && y < cell.spanV;
    if (center) {
      this.maxHeight = Math.max(this.maxHeight, item.height);
    }
    if (!this.promote(item)) {
      this.rest.add(item, center);
    }
    this.all.add(item, center);
  }

  merge(child: Aggregate): void {
    this.rest.merge(this.promote(child.winner!) ? child.rest : child.all);
    this.all.merge(child.all);
    this.maxHeight = Math.max(this.maxHeight, child.maxHeight);
  }
}

function cut(
  fragment: PackedFragment,
  cell: Box,
  area: Totals,
  peak: SummaryItem | null,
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

interface Bucket extends Box {
  occupiedArea: number;
  maxHeightZ: number;
  members: GridMember[];
  levels: Aggregate[][];
}

function measured(
  fragment: PackedFragment,
  bucket: Bucket,
  aggregate: Aggregate,
  peak: SummaryItem,
): SummaryCell {
  const { u, v, spanU, spanV, maxHeightZ, occupiedArea } = bucket;
  const { count, heightSum } = aggregate.all;
  const promoted = aggregate.winner!.id === peak.id;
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
    runs: cut(fragment, bucket, residual, promoted ? peak : null),
    blockCount: residual.intersections,
    blockHeight: votes ? sum / votes : 0,
    peakOffset: -1,
  };
}

function reduce(children: Aggregate[], start: number, index?: number, next?: Aggregate): Aggregate {
  const result = new Aggregate();
  for (let i = start; i < Math.min(start + FANOUT, children.length); i++) {
    result.merge(i === index ? next! : children[i]!);
  }
  return result;
}

// Release completed groups on the immutable host while retaining the same
// summation order as the editable tree. One partial group per level suffices.
function flush(levels: Aggregate[][]): void {
  for (let i = 0; levels[i]!.length === FANOUT; i++) {
    const current = levels[i]!;
    const parent = (levels[i + 1] ??= []);
    parent.push(reduce(current, 0));
    current.length = 0;
  }
}

/** Stream leaves during precomputation. Only the editable local model keeps
 * the source members and reductions needed for later path copies. */
export function buildFarGrid(
  fragment: PackedFragment,
  grid: Box & { step: number },
  members: Iterable<GridMember>,
  peak: SummaryItem,
  editable: boolean,
): { cells: SummaryCell[]; buckets: Bucket[] } {
  const { step } = grid;
  const originU = fragment.u + grid.u;
  const originV = fragment.v + grid.v;
  const columns = Math.ceil(grid.spanU / step);
  const drafts = new Map<number, Bucket>();
  for (const member of members) {
    const item = member.peak;
    const endU = item.u + item.spanU;
    const endV = item.v + item.spanV;
    for (let y = Math.floor((item.v - originV) / step); y * step < endV - originV; y++) {
      for (let x = Math.floor((item.u - originU) / step); x * step < endU - originU; x++) {
        const key = y * columns + x;
        let bucket = drafts.get(key);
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
          drafts.set(key, bucket);
        }
        const w = Math.min(endU, bucket.u + bucket.spanU) - Math.max(item.u, bucket.u);
        const h = Math.min(endV, bucket.v + bucket.spanV) - Math.max(item.v, bucket.v);
        bucket.occupiedArea += w * h;
        bucket.maxHeightZ = Math.max(bucket.maxHeightZ, item.heightEnvelope);
        const level = bucket.levels[0]!;
        if (!level.length || level.at(-1)!.all.intersections === FANOUT) {
          level.push(new Aggregate());
        }
        const current = level.at(-1)!;
        current.add(item, bucket);
        if (editable) {
          bucket.members.push(member);
        } else if (current.all.intersections === FANOUT) {
          flush(bucket.levels);
        }
      }
    }
  }
  const buckets = [...drafts.values()].sort((a, b) => a.v - b.v || a.u - b.u);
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
        parents.push(reduce(level, start));
      }
    }
  });
  return { cells, buckets };
}

export function editFarGrid(
  fragment: PackedFragment,
  buckets: readonly Bucket[],
  member: GridMember,
  replacement: SummaryItem,
  previous: SummaryItem,
  peak: SummaryItem,
): CellEdit {
  const edits: { level: Aggregate[]; index: number; value: Aggregate }[] = [];
  const cells: number[] = [];
  const nextCells: SummaryCell[] = [];
  let visited = 0;
  function intersects(bucket: Bucket, item: SummaryItem) {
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
        value.add(row === member ? replacement : row.peak, bucket);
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
        value.add(i === lo ? replacement : members[i]!.peak, bucket);
        visited++;
      }
      edits.push({ level: levels[0]!, index: at, value });
      for (let i = 1; i < levels.length; i++) {
        const siblings = levels[i - 1]!;
        const parent = Math.floor(at / FANOUT);
        value = reduce(siblings, parent * FANOUT, at, value);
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
