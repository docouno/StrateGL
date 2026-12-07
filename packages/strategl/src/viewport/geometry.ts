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

export function intersects(
  mode: ViewMode,
  centerU: number,
  centerV: number,
  planZoom: number,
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
  const halfX = (width / 2 + margin) / planZoom;
  const halfY = (height / 2 + margin) / planZoom;
  const u0 = b.minU - centerU,
    u1 = b.maxU - centerU;
  const v0 = b.minV - centerV,
    v1 = b.maxV - centerV;
  if (mode === 'plan') {
    return u0 <= halfX && u1 >= -halfX && v0 <= halfY && v1 >= -halfY;
  }
  const bottom = ISO_HEIGHT * b.minZ,
    top = ISO_HEIGHT * b.maxHeightZ;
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
