import type { Bounds } from '../layout/snapshot.js';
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

export function fitsVolumeHeight(height: number, high: number = Math.fround(height)): boolean {
  return (
    Number.isFinite(Math.fround(ISO_HEIGHT * height)) &&
    Number.isFinite(Math.fround(Math.fround(ISO_HEIGHT) * high))
  );
}

export function nonnegative(value: number, field: string): number {
  if (finite(value, field) < 0) {
    throw new RangeError(`Negative ${field}`);
  }
  return value;
}

export function checkBounds(b: Bounds): void {
  if (!(
    Number.isFinite(b.minU) &&
    Number.isFinite(b.maxU) &&
    b.minU <= b.maxU &&
    Number.isFinite(b.minV) &&
    Number.isFinite(b.maxV) &&
    b.minV <= b.maxV &&
    Number.isFinite(b.minZ) &&
    Number.isFinite(b.maxHeightZ) &&
    b.minZ >= 0 &&
    b.minZ <= b.maxHeightZ
  )) {
    throw new RangeError('Expected finite ordered world bounds with nonnegative height');
  }
}

// Widen each interval once to retain closed contacts through rounding in the
// focus subtraction and projection. All SAT axes then use ordinary comparisons.
const ROUNDOFF = 8 * Number.EPSILON;

function lower(value: number): number {
  return value - Math.abs(value) * ROUNDOFF;
}

function upper(value: number): number {
  return value + Math.abs(value) * ROUNDOFF;
}

export function intersects(
  mode: ViewMode,
  pose: { centerU: number; centerV: number; planZoom: number },
  width: number,
  height: number,
  b: Bounds,
  margin: number,
): boolean {
  checkBounds(b);
  nonnegative(margin, 'marginCss');
  if (width === 0 || height === 0) {
    return false;
  }
  const halfX = upper((width / 2 + margin) / pose.planZoom);
  const halfY = upper((height / 2 + margin) / pose.planZoom);
  const u0 = lower(b.minU - pose.centerU),
    u1 = upper(b.maxU - pose.centerU);
  const v0 = lower(b.minV - pose.centerV),
    v1 = upper(b.maxV - pose.centerV);
  if (mode === 'plan') {
    return u0 <= halfX && u1 >= -halfX && v0 <= halfY && v1 >= -halfY;
  }
  const bottom = lower(ISO_HEIGHT * b.minZ),
    top = upper(ISO_HEIGHT * b.maxHeightZ);
  // Separating axes of the projected box and viewport: x, y, y+x/2, y-x/2.
  // On the last two axes the world coordinates reduce to u-h*z and v-h*z.
  const diagonal = halfY + halfX / 2;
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
