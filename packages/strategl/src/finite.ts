export function finite(value: number, field: string): number {
  if (!Number.isFinite(value)) {
    throw new Error(`Non-finite ${field}`);
  }
  return value;
}
