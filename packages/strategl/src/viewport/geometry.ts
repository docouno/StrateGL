import { check } from '../guards.js';
import type { Bounds } from '../layout/snapshot.js';
import { readValidBounds, type MutableBounds } from '../layout/validate-snapshot.js';
import { finite } from '../finite.js';

export type ViewMode = 'isometric' | 'plan';

export interface ScreenPoint {
  x: number;
  y: number;
}

export interface WorldPoint {
  u: number;
  v: number;
  z: number;
}

// In units of the equivalent plan-cell side (half the isometric tile width).
export const ISO_HEIGHT: number = Math.sqrt(3 / 2);

export function nonnegative(value: number, field: string): number {
  if (finite(value, field) < 0) {
    throw new RangeError(`Negative ${field}`);
  }
  return value;
}

const BOUNDS_ERROR = 'Expected finite ordered world bounds with nonnegative height';

const boundsScratch: MutableBounds = {
  minU: 0,
  minV: 0,
  minZ: 0,
  maxU: 0,
  maxV: 0,
  maxHeightZ: 0,
};

export function readBounds(b: Bounds, out: MutableBounds): void {
  readValidBounds(b, out, BOUNDS_ERROR);
}

// Widen each interval once to retain closed contacts through rounding in the
// focus subtraction and projection. All SAT axes then use ordinary comparisons.
const ROUNDOFF = 8 * Number.EPSILON;

export function lower(value: number): number {
  return Number.isFinite(value) ? value - Math.abs(value) * ROUNDOFF : value;
}

export function upper(value: number): number {
  return Number.isFinite(value) ? value + Math.abs(value) * ROUNDOFF : value;
}

export function intersects(
  mode: ViewMode,
  pose: { centerU: number; centerV: number; planZoom: number },
  width: number,
  height: number,
  b: Bounds,
  margin: number,
): boolean {
  readBounds(b, boundsScratch);
  const { minU, minV, minZ, maxU, maxV, maxHeightZ } = boundsScratch;
  nonnegative(margin, 'marginCss');
  if (width === 0 || height === 0) {
    return false;
  }
  const halfX = upper((width / 2 + margin) / pose.planZoom);
  const halfY = upper((height / 2 + margin) / pose.planZoom);
  const diagonal = mode === 'isometric' ? halfY + halfX / 2 : 0;
  check(
    Number.isFinite(halfX) && Number.isFinite(halfY) && Number.isFinite(diagonal),
    'Frustum dimensions exceed Float64 range',
  );
  return intersectsFrustum(
    mode,
    pose.centerU,
    pose.centerV,
    halfX,
    halfY,
    diagonal,
    minU,
    minV,
    minZ,
    maxU,
    maxV,
    maxHeightZ,
  );
}

// Above 1e307, differences or ISO_HEIGHT * z can overflow Float64; scaling by 1/8 (exact power of 2)
// keeps every SAT intermediate below 0.51 * Number.MAX_VALUE without normal mantissa rounding.
const SAFE_FRUSTUM_COORD = 1e307;
// Scaling subnormals (< 2^-1019) by 0.125 loses up to 0.5 * MIN_VALUE per coordinate; adding 4 * MIN_VALUE
// to half-extents is a bit-exact no-op on normal values while preserving R-tree monotonicity on subnormals.
const SUBNORMAL_SLACK = 4 * Number.MIN_VALUE;

export function intersectsFrustum(
  mode: ViewMode,
  centerU: number,
  centerV: number,
  halfX: number,
  halfY: number,
  diagonal: number,
  minU: number,
  minV: number,
  minZ: number,
  maxU: number,
  maxV: number,
  maxZ: number,
): boolean {
  if (
    Math.max(
      Math.abs(minU),
      Math.abs(maxU),
      Math.abs(minV),
      Math.abs(maxV),
      Math.abs(centerU),
      Math.abs(centerV),
      maxZ,
    ) > SAFE_FRUSTUM_COORD
  ) {
    centerU *= 0.125;
    centerV *= 0.125;
    halfX = halfX * 0.125 + SUBNORMAL_SLACK;
    halfY = halfY * 0.125 + SUBNORMAL_SLACK;
    diagonal = diagonal * 0.125 + SUBNORMAL_SLACK;
    minU *= 0.125;
    minV *= 0.125;
    minZ *= 0.125;
    maxU *= 0.125;
    maxV *= 0.125;
    maxZ *= 0.125;
  }
  // Widen in world space before subtracting the camera center so Float64 rounding
  // of chunk bounds at large safe-integer origins (2^50..2^53) does not cause false culls.
  const u0 = lower(lower(minU) - upper(centerU));
  const u1 = upper(upper(maxU) - lower(centerU));
  const v0 = lower(lower(minV) - upper(centerV));
  const v1 = upper(upper(maxV) - lower(centerV));
  if (mode === 'plan') {
    return u0 <= halfX && u1 >= -halfX && v0 <= halfY && v1 >= -halfY;
  }
  const bottom = lower(ISO_HEIGHT * minZ);
  const top = upper(ISO_HEIGHT * maxZ);
  // Separating axes of the projected box and viewport: x, y, y+x/2, y-x/2.
  // On the last two axes the world coordinates reduce to u-h*z and v-h*z.
  return (
    u0 - v1 <= halfX &&
    u1 - v0 >= -halfX &&
    u0 / 2 + v0 / 2 - top <= halfY &&
    u1 / 2 + v1 / 2 - bottom >= -halfY &&
    u0 - top <= diagonal &&
    u1 - bottom >= -diagonal &&
    v0 - top <= diagonal &&
    v1 - bottom >= -diagonal
  );
}
