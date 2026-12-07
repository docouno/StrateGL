/** Half-open ranges of occupied cell indices, before geometry is expanded into rows. */
type VisitRanges = (add: (minU: number, endU: number, minV: number, endV: number) => void) => void;

export function checkChunkCount(visit: VisitRanges): void {
  const maxChunks = 0xffff_ffff; // Maximum length of snapshot.chunks.
  let upperBound = 0;
  visit((u, endU, v, endV) => {
    upperBound += (endU - u) * (endV - v);
  });
  if (upperBound <= maxChunks) {
    return;
  }

  // Only an ambiguous, multi-billion-cell input needs the exact union. Sweep
  // rectangle boundaries so the check itself never enumerates individual cells.
  const ranges: { u: number; endU: number; v: number; endV: number }[] = [];
  const boundaries = new Set<number>();
  visit((u, endU, v, endV) => {
    ranges.push({ u, endU, v, endV });
    boundaries.add(u);
    boundaries.add(endU);
  });
  const cuts = [...boundaries].sort((a, b) => a - b);
  ranges.sort((a, b) => a.v - b.v);
  let count = 0;
  for (let i = 1; i < cuts.length; i++) {
    const start = cuts[i - 1]!;
    let coveredEnd = -Infinity;
    let height = 0;
    for (const r of ranges) {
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
