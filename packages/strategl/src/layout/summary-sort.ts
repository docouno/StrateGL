import type { Point } from './model.js';

const RUN = 1024;

/** Lower bound in a sparse, row-major list. A vacant address can be inserted here. */
export function cellIndex(cells: readonly Point[], u: number, v: number): number {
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

/** The input doubles as scratch space. Yield inside each merge, including the final pass. */
export function* stableSort<T>(items: T[], compare: (a: T, b: T) => number): Generator<void, T[]> {
  const size = items.length;
  if (size <= RUN) {
    return items.sort(compare);
  }
  let source = new Array<T>(size);
  let target = items;
  for (let start = 0; start < size; start += RUN) {
    const run = items.slice(start, start + RUN).sort(compare);
    for (let i = 0; i < run.length; i++) {
      source[start + i] = run[i]!;
    }
    yield;
  }
  for (let width = RUN; width < size; width *= 2) {
    for (let start = 0; start < size; start += 2 * width) {
      const middle = Math.min(start + width, size);
      const end = Math.min(start + 2 * width, size);
      let left = start;
      let right = middle;
      for (let i = start; i < end; i++) {
        if (right === end || (left < middle && compare(source[left]!, source[right]!) <= 0)) {
          target[i] = source[left++]!;
        } else {
          target[i] = source[right++]!;
        }
        if ((i + 1) % 2048 === 0) {
          yield;
        }
      }
    }
    [source, target] = [target, source];
  }
  return source;
}
