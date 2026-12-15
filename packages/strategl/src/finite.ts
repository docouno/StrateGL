export function finite(value: number, field: string): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Non-finite ${field}`);
  }
  return value;
}
