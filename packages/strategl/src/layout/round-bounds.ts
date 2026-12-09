export const MAX_FLOAT32: number = (2 - 2 ** -23) * 2 ** 127;

const float = /* @__PURE__ */ new Float32Array(1);
const floatBits = /* @__PURE__ */ (() => new Uint32Array(float.buffer))();
const double = /* @__PURE__ */ new Float64Array(1);
const doubleWords = /* @__PURE__ */ (() => new Uint32Array(double.buffer))();
const LITTLE_ENDIAN = /* @__PURE__ */ (() => {
  double[0] = 1;
  return doubleWords[1] === 0x3ff00000;
})();
export const F64_LO_WORD: 0 | 1 = LITTLE_ENDIAN ? 0 : 1;
export const F64_HI_WORD: 0 | 1 = LITTLE_ENDIAN ? 1 : 0;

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
  if (sum > 0) {
    const lo = (doubleWords[F64_LO_WORD]! + 1) >>> 0;
    doubleWords[F64_LO_WORD] = lo;
    if (lo === 0) {
      doubleWords[F64_HI_WORD] = (doubleWords[F64_HI_WORD]! + 1) >>> 0;
    }
  } else {
    const lo = doubleWords[F64_LO_WORD]!;
    doubleWords[F64_LO_WORD] = (lo - 1) >>> 0;
    if (lo === 0) {
      doubleWords[F64_HI_WORD] = (doubleWords[F64_HI_WORD]! - 1) >>> 0;
    }
  }
  const upper = double[0];
  if (!Number.isFinite(upper)) {
    throw new RangeError('Spatial bound exceeds Float64 range');
  }
  return upper === 0 ? 0 : upper;
}
