import { finite } from '../finite.js';
import type { Point } from './model.js';
import { uint32 } from './validation.js';

export const CHUNK_SIZE = 16;

export function local(world: number, origin: number): number {
  return finite(Math.fround(world - origin), 'chunk-local coordinate');
}

export function positiveEnd(start: number, span: number, field: string): number {
  finite(start, field);
  finite(span, field);
  const end = finite(start + span, field);
  if (!(span > 0 && end > start)) {
    throw new RangeError(`Invalid or collapsed ${field}`);
  }
  return end;
}

export function boundary(origin: number, index: number): number {
  if (!Number.isSafeInteger(index)) {
    throw new RangeError('Unsafe chunk index');
  }
  return finite(origin + index * CHUNK_SIZE, 'chunk boundary');
}

function cellStart(origin: number, index: number): number {
  const start = boundary(origin, index);
  if (!(boundary(origin, index + 1) > start)) {
    throw new RangeError('Collapsed chunk grid');
  }
  return start;
}

export function checkOrigin(origin: Point): void {
  cellStart(finite(origin.u, 'origin.u'), 0);
  cellStart(finite(origin.v, 'origin.v'), 0);
}

/** Subtraction can round across a boundary. The original world coordinate decides ownership. */
export function cellAt(world: number, origin: number): number {
  let index = Math.floor((finite(world, 'world coordinate') - origin) / CHUNK_SIZE);
  for (;;) {
    const start = cellStart(origin, index);
    if (world < start) {
      index--;
    } else if (world >= boundary(origin, index + 1)) {
      index++;
    } else {
      return index === 0 ? 0 : index;
    }
  }
}

export interface AxisRange {
  readonly origin: number;
  readonly min: number;
  readonly max: number;
  readonly first: number;
  readonly last: number;
}

export function axisRange(origin: number, min: number, max: number): AxisRange {
  const first = cellAt(min, origin);
  const end = cellAt(max, origin);
  const last = max === boundary(origin, end) ? end - 1 : end;
  if (!(max > min && last >= first)) {
    throw new RangeError('Collapsed world interval');
  }
  uint32(last - first + 1, 'chunk count');
  // At magnitudes with a binary64 spacing of 16 or more, rounding to even
  // can merge adjacent boundaries. In such a bin at most two consecutive
  // steps advance between ties. Inspect the outermost cells, where spacing
  // is largest, before attempting to enumerate the interval.
  if (Math.max(Math.abs(min), Math.abs(max)) >= 2 ** 56) {
    for (let distance = 1; distance <= Math.min(2, last - first); distance++) {
      cellStart(origin, first + distance);
      cellStart(origin, last - distance);
    }
  }
  return { origin, min, max, first, last };
}

export function groundAxisRange(origin: number, min: number, max: number): AxisRange {
  const range = axisRange(origin, min, max);
  // Ground stores Float32 endpoints. Check partial end cells before enumerating the interior.
  const { first, last } = range;
  for (const index of [first, last]) {
    const start = cellStart(origin, index);
    const lo = Math.max(start, min);
    const hi = Math.min(boundary(origin, index + 1), max);
    if (!(local(hi, start) > local(lo, start))) {
      throw new RangeError('Collapsed chunk-local interval');
    }
  }
  return range;
}

/** Clip one cell into reusable scratch space so callers can pause between sections. */
export function readSlice(range: AxisRange, cell: number, out: { lo: number; hi: number }): void {
  const { origin, min, max } = range;
  out.lo = Math.max(cellStart(origin, cell), min);
  out.hi = Math.min(boundary(origin, cell + 1), max);
  if (!(out.hi > out.lo)) {
    throw new RangeError('Chunk split failed to advance');
  }
}
