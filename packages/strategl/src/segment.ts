/** Reconstruct a cut in chunk coordinates from the nearer endpoint. */
export function pointAt(start: number, end: number, t: number): number {
  if (t === 0) {
    return start;
  }
  if (t === 1) {
    return end;
  }
  return t <= 0.5 ? start + t * (end - start) : end + (1 - t) * (start - end);
}
