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

/** Reconstruct the double-single Float32 value encoded for GPU line endpoints. */
export function packedLineCoordinate(value: number): number {
  const high = Math.fround(value);
  return high + Math.fround(value - high);
}

/** Whether an ordered chunk-local interval stays nonzero after Float32 endpoint encoding. */
export function isDistinctLineSpan(a: number, b: number): boolean {
  return Math.fround(b - a) > 0 && packedLineCoordinate(b) > packedLineCoordinate(a);
}
