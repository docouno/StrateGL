export const MAX_FLOAT32: number = (2 - 2 ** -23) * 2 ** 127;

const float = new Float32Array(1);
const floatBits = new Uint32Array(float.buffer);
const double = new Float64Array(1);
const doubleBits = new BigUint64Array(double.buffer);

export function froundUp(value: number): number {
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) {
    throw new RangeError('Spatial bound exceeds Float32 range');
  }
  if (rounded >= value) {
    return rounded === 0 ? 0 : rounded;
  }

  float[0] = rounded;
  floatBits[0] = rounded === 0 ? 1 : floatBits[0]! + (rounded > 0 ? 1 : -1);
  const upper = float[0];
  if (!Number.isFinite(upper)) {
    throw new RangeError('Spatial bound exceeds Float32 range');
  }
  return upper === 0 ? 0 : upper;
}

export function f64AddUp(a: number, b: number): number {
  const sum = a + b;
  if (!Number.isFinite(sum)) {
    throw new RangeError('Spatial bound exceeds Float64 range');
  }
  // Fast2Sum recovers the rounding error when the larger magnitude comes first.
  const error = Math.abs(a) >= Math.abs(b) ? b - (sum - a) : a - (sum - b);
  if (error <= 0) {
    return sum === 0 ? 0 : sum;
  }
  double[0] = sum;
  doubleBits[0] = sum === 0 ? 1n : doubleBits[0]! + (sum > 0 ? 1n : -1n);
  const upper = double[0];
  if (!Number.isFinite(upper)) {
    throw new RangeError('Spatial bound exceeds Float64 range');
  }
  return upper;
}
