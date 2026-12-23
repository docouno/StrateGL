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

export function includesPoint(
  minU: number,
  minV: number,
  maxU: number,
  maxV: number,
  uLo: number,
  uHi: number,
  vLo: number,
  vHi: number,
): boolean {
  return lower(minU) <= uHi && uLo <= upper(maxU) && lower(minV) <= vHi && vLo <= upper(maxV);
}

/** Highest possible isometric hit, or -Infinity for a disjoint ray. */
export function sweptExit(
  minU: number,
  minV: number,
  minZ: number,
  maxU: number,
  maxV: number,
  maxZ: number,
  uLo: number,
  uHi: number,
  vLo: number,
  vHi: number,
): number {
  // Both axes have the same positive slope. Intersect their widened intervals
  // before division, then clip to the vertical range of the box.
  const exit = Math.min(
    upper(maxZ),
    upper(Math.min(upper(maxU) - uLo, upper(maxV) - vLo) / ISO_HEIGHT),
  );
  if (exit < lower(minZ)) {
    return -Infinity;
  }
  const enter = lower(Math.max(lower(minU) - uHi, lower(minV) - vHi) / ISO_HEIGHT);
  return enter <= exit ? exit : -Infinity;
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
// keeps every SAT intermediate below 0.51 * Number.MAX_VALUE. Wider scaled roundoff (16 * EPSILON)
// plus 4 * MIN_VALUE guarantees pointwise enclosure of the unscaled intervals across normal, mixed,
// and subnormal ranges so R-tree parent tests never cull an intersecting <= 1e307 child.
const SAFE_FRUSTUM_COORD = 1e307;
const SCALED_ROUNDOFF = 16 * Number.EPSILON;
const SUBNORMAL_SLACK = 4 * Number.MIN_VALUE;

function scaledLower(value: number): number {
  return value - Math.abs(value) * SCALED_ROUNDOFF - SUBNORMAL_SLACK;
}

function scaledUpper(value: number): number {
  return value + Math.abs(value) * SCALED_ROUNDOFF + SUBNORMAL_SLACK;
}

export function testIsoAxes(
  u0: number,
  u1: number,
  v0: number,
  v1: number,
  bottom: number,
  top: number,
  halfX: number,
  halfY: number,
  diagonal: number,
): boolean {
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

function intersectsScaledFrustum(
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
  const cu = centerU * 0.125;
  const cv = centerV * 0.125;
  const hx = scaledUpper(halfX * 0.125);
  const hy = scaledUpper(halfY * 0.125);
  const u0 = scaledLower(scaledLower(minU * 0.125) - scaledUpper(cu));
  const u1 = scaledUpper(scaledUpper(maxU * 0.125) - scaledLower(cu));
  const v0 = scaledLower(scaledLower(minV * 0.125) - scaledUpper(cv));
  const v1 = scaledUpper(scaledUpper(maxV * 0.125) - scaledLower(cv));
  if (mode === 'plan') {
    return u0 <= hx && u1 >= -hx && v0 <= hy && v1 >= -hy;
  }
  const diag = scaledUpper(diagonal * 0.125);
  const bottom = scaledLower(ISO_HEIGHT * (minZ * 0.125));
  const top = scaledUpper(ISO_HEIGHT * (maxZ * 0.125));
  return testIsoAxes(u0, u1, v0, v1, bottom, top, hx, hy, diag);
}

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
    return intersectsScaledFrustum(
      mode,
      centerU,
      centerV,
      halfX,
      halfY,
      diagonal,
      minU,
      minV,
      minZ,
      maxU,
      maxV,
      maxZ,
    );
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
  return testIsoAxes(
    u0,
    u1,
    v0,
    v1,
    lower(ISO_HEIGHT * minZ),
    upper(ISO_HEIGHT * maxZ),
    halfX,
    halfY,
    diagonal,
  );
}
