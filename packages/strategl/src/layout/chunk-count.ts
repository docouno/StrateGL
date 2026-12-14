import { stableSort } from './summary-sort.js';

/** Half-open ranges of occupied cell indices, before geometry is expanded into rows. */
type VisitRanges = (
  add: (minU: number, endU: number, minV: number, endV: number) => void,
) => Generator<void> | void;

export function* checkChunkCount(visit: VisitRanges): Generator<void> {
  const maxChunks = 0xffff_ffff; // Maximum length of snapshot.chunks.
  let upperBound = 0;
  const first = visit((u, endU, v, endV) => {
    upperBound += (endU - u) * (endV - v);
  });
  if (first) {
    yield* first;
  }
  if (upperBound <= maxChunks) {
    return;
  }

  // Only an ambiguous, multi-billion-cell input needs the exact union. Sweep
  // rectangle boundaries so the check itself never enumerates individual cells.
  const ranges: { u: number; endU: number; v: number; endV: number }[] = [];
  const boundaries: number[] = [];
  const second = visit((u, endU, v, endV) => {
    ranges.push({ u, endU, v, endV });
    boundaries.push(u, endU);
  });
  if (second) {
    yield* second;
  }
  const cuts = yield* stableSort(boundaries, (a, b) => a - b);
  const ordered = yield* stableSort(ranges, (a, b) => a.v - b.v);
  let count = 0;
  let work = 0;
  for (let i = 1; i < cuts.length; i++) {
    if (++work % 4096 === 0) {
      yield;
    }
    const start = cuts[i - 1]!;
    if (start === cuts[i]) {
      continue;
    }
    let coveredEnd = -Infinity;
    let height = 0;
    for (const r of ordered) {
      if (++work % 4096 === 0) {
        yield;
      }
      if (r.u > start || r.endU <= start || r.endV <= coveredEnd) {
        continue;
      }
      height += r.endV - Math.max(r.v, coveredEnd);
      coveredEnd = r.endV;
    }
    count += (cuts[i]! - start) * height;
    if (count > maxChunks) {
      throw new Error('Unrepresentable scene chunk count');
    }
  }
}
