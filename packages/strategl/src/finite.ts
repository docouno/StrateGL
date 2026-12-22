export function finite(value: number, field: string): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Non-finite ${field}`);
  }
  return value;
}

/** Overflow-free Fast2Sum rounding error of a + b when sum is finite. */
export function fast2SumErr(a: number, b: number, sum: number): number {
  if (!Number.isFinite(sum)) {
    return 0;
  }
  return Math.abs(a) >= Math.abs(b) ? b - (sum - a) : a - (sum - b);
}
