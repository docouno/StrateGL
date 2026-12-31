import type { CameraView, Engine, PresentedContainer, ScreenPoint, ViewportCamera } from 'strategl';

export interface Frame {
  readonly id: number;
  readonly camera: ViewportCamera;
  readonly engine: Pick<
    Engine,
    'pickPresented' | 'getPresentedTarget' | 'getPresentedContainers' | 'queryPresentedObjects'
  >;
}

export interface Area {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

const scratch: ScreenPoint = { x: 0, y: 0 };

function inside({ widthCss, heightCss }: ViewportCamera, { x, y }: ScreenPoint): boolean {
  return x >= 0 && y >= 0 && x < widthCss && y < heightCss;
}

export function within({ left, top, right, bottom }: Area, { x, y }: ScreenPoint): boolean {
  return x >= left && y >= top && x < right && y < bottom;
}

// Rounding the world center costs more screen precision at higher zoom.
// Cap the allowance at a fraction of a CSS pixel even for distant origins.
export function projectionError(camera: CameraView, steps: number): number {
  const { widthCss, heightCss, centerU, centerV, zoom } = camera;
  const scale = widthCss + heightCss + zoom * (Math.abs(centerU) + Math.abs(centerV));
  return Math.min(1 / 64, steps * Number.EPSILON * scale);
}

export function ground(camera: ViewportCamera, { x, y }: ScreenPoint) {
  const { u, v } = camera.unproject(x, y, 0, { u: 0, v: 0, z: 0 });
  return { kind: 'map' as const, u, v };
}

/**
 * Resolve the exact screen anchor of a presented node or landmark on `frame.id`.
 * Strictly rejects containers, summary peaks, off-screen/clipped anchors, and occluded targets.
 */
export function exactObjectAnchor(
  frame: Frame,
  id: string,
  visible?: Area,
  box?: Area,
): ScreenPoint | null {
  const target = frame.engine.getPresentedTarget(frame.id, id);
  if (!target || target.kind === 'container' || target.representation !== 'exact') {
    return null;
  }
  frame.camera.project(target.anchor.u, target.anchor.v, target.anchor.z, scratch);
  const { x, y } = scratch;
  if (
    !inside(frame.camera, scratch) ||
    (visible && !within(visible, scratch)) ||
    (box && (x < box.left || x > box.right || y < box.top || y > box.bottom))
  ) {
    return null;
  }
  const hit = frame.engine.pickPresented(frame.id, x, y);
  return hit?.kind === target.kind && hit.id === id ? { x, y } : null;
}

/**
 * Resolve the screen position for a collapsed container badge on `frame.id`.
 */
export function containerBadgeAnchor(
  frame: Frame,
  container: PresentedContainer,
  visible: Area,
): ScreenPoint | null {
  frame.camera.project(container.anchor.u, container.anchor.v, container.anchor.z, scratch);
  if (!inside(frame.camera, scratch) || !within(visible, scratch)) {
    return null;
  }
  return { x: scratch.x, y: scratch.y };
}

/**
 * Return sorted IDs of exact presented objects whose verified anchors fall inside the box.
 */
export function objectsInBox(
  frame: Frame,
  from: ScreenPoint,
  to: ScreenPoint,
  visible: Area,
): string[] {
  const { camera } = frame;
  const minLeft = Math.max(0, visible.left);
  const minTop = Math.max(0, visible.top);
  const maxRight = Math.min(camera.widthCss, visible.right);
  const maxBottom = Math.min(camera.heightCss, visible.bottom);
  const left = Math.max(minLeft, Math.min(from.x, to.x));
  const top = Math.max(minTop, Math.min(from.y, to.y));
  const right = Math.min(maxRight, Math.max(from.x, to.x));
  const bottom = Math.min(maxBottom, Math.max(from.y, to.y));
  if (!(left < right && top < bottom)) {
    return [];
  }
  // A single pan can accumulate hundreds of small steps. Allow for their
  // roundoff only on the closed edges of the user's box.
  const error = projectionError(camera, 256);
  const box: Area = {
    left: left - error,
    top: top - error,
    right: right + error,
    bottom: bottom + error,
  };
  const candidates = frame.engine.queryPresentedObjects(frame.id, {
    x: box.left,
    y: box.top,
    width: box.right - box.left,
    height: box.bottom - box.top,
  });
  if (!candidates) {
    return [];
  }
  const matches: string[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    if (candidate.representation !== 'exact') {
      continue;
    }
    camera.project(candidate.anchor.u, candidate.anchor.v, candidate.anchor.z, scratch);
    const { x, y } = scratch;
    if (
      !inside(camera, scratch) ||
      !within(visible, scratch) ||
      x < box.left ||
      x > box.right ||
      y < box.top ||
      y > box.bottom
    ) {
      continue;
    }
    const hit = frame.engine.pickPresented(frame.id, x, y);
    if (hit?.kind === candidate.kind && hit.id === candidate.id) {
      matches.push(candidate.id);
    }
  }
  return matches;
}
