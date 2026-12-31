import type { Bounds } from '../layout/snapshot.js';
import type { MutableBounds } from '../layout/validate-snapshot.js';
import { finite } from '../finite.js';
import {
  intersects,
  ISO_HEIGHT,
  nonnegative,
  readBounds,
  type ScreenPoint,
  type ViewMode,
  type WorldPoint,
} from './geometry.js';

export interface CameraPose {
  readonly centerU: number;
  readonly centerV: number;
  /** CSS pixels across one tile in the current view. */
  readonly zoom: number;
}

export interface ViewportCameraOptions extends Partial<CameraPose> {
  readonly mode?: ViewMode;
  readonly widthCss?: number;
  readonly heightCss?: number;
  readonly invalidate?: () => void;
  readonly now?: () => number;
}

export interface FitOptions {
  readonly paddingCss?: number;
  readonly durationMs?: number;
}

type PinchCameraOp = (
  xCss: number,
  yCss: number,
  factor: number,
  dxCss: number,
  dyCss: number,
  beforeInvalidate?: (zoom: number) => void,
) => void;

interface PinchCameraEntry {
  readonly op: PinchCameraOp;
  readonly zoomAt: unknown;
  readonly panBy: unknown;
}

const PINCH_OP = Symbol('pinch');

/** Atomically zoom around a point and pan with one camera invalidation. */
export function pinchCamera(
  camera: Pick<ViewportCamera, 'zoom' | 'panBy' | 'zoomAt'>,
  xCss: number,
  yCss: number,
  factor: number,
  dxCss: number,
  dyCss: number,
  beforeInvalidate?: (zoom: number) => void,
): boolean {
  const entry = (camera as { readonly [PINCH_OP]?: PinchCameraEntry })[PINCH_OP];
  if (
    !entry ||
    Reflect.get(camera, 'zoomAt') !== entry.zoomAt ||
    Reflect.get(camera, 'panBy') !== entry.panBy
  ) {
    return false;
  }
  entry.op(xCss, yCss, factor, dxCss, dyCss, beforeInvalidate);
  return true;
}

export interface ViewportCamera extends CameraPose {
  readonly mode: ViewMode;
  readonly widthCss: number;
  readonly heightCss: number;
  project(u: number, v: number, z: number, out: ScreenPoint): ScreenPoint;
  unproject(x: number, y: number, z: number, out: WorldPoint): WorldPoint;
  cellPitchCss(extent?: number): number;
  intersectsBounds(bounds: Bounds, marginCss?: number): boolean;
  setViewMode(mode: ViewMode): void;
  resize(widthCss: number, heightCss: number): void;
  /** Move the content by this screen-space delta in CSS pixels. */
  panBy(dxCss: number, dyCss: number): void;
  zoomAt(xCss: number, yCss: number, factor: number): void;
  flyTo(target: CameraPose, durationMs?: number): void;
  fitBounds(bounds: Bounds, options?: FitOptions): void;
  setReducedMotion(reduce: boolean): void;
  advance(nowMs: number): boolean;
}

export type CameraView = Pick<
  ViewportCamera,
  'mode' | 'centerU' | 'centerV' | 'zoom' | 'widthCss' | 'heightCss'
>;

/** Projected CSS length of an axial ground step for a raw CameraView. */
export function cellPitch(camera: CameraView, extent = 1): number {
  return extent * (camera.mode === 'plan' ? camera.zoom : (camera.zoom / 2) * Math.sqrt(1.25));
}

/** Use a local origin when a fractional hit would round into a neighboring
 * cell at a large absolute coordinate. */
export function unprojectView(
  view: CameraView,
  x: number,
  y: number,
  z: number,
  out: WorldPoint,
  originU = 0,
  originV = 0,
): WorldPoint {
  const plan = view.mode === 'plan';
  const scale = plan ? view.zoom : view.zoom * 0.5;
  const dx = (finite(x, 'x') - view.widthCss / 2) / scale;
  const dy = (finite(y, 'y') - view.heightCss / 2) / scale;
  nonnegative(z, 'z');
  const groundY = plan ? dy : dy + ISO_HEIGHT * z;
  const u = finite(view.centerU - originU + (plan ? dx : groundY + dx / 2), 'u');
  const v = finite(view.centerV - originV + (plan ? dy : groundY - dx / 2), 'v');
  out.u = u;
  out.v = v;
  out.z = plan ? 0 : z;
  return out;
}

export interface ReadCameraView {
  mode: ViewMode;
  centerU: number;
  centerV: number;
  planZoom: number;
  widthCss: number;
  heightCss: number;
}

/** Reads and validates a CameraView once into a reusable scratch record. */
export function readCameraView(camera: CameraView, out: ReadCameraView): void {
  if (camera === null || typeof camera !== 'object') {
    throw new RangeError('Invalid camera view');
  }
  const mode = camera.mode;
  const centerU = camera.centerU;
  const centerV = camera.centerV;
  const zoom = camera.zoom;
  const widthCss = camera.widthCss;
  const heightCss = camera.heightCss;
  if (
    (mode !== 'isometric' && mode !== 'plan') ||
    !Number.isFinite(centerU) ||
    !Number.isFinite(centerV) ||
    !Number.isFinite(zoom) ||
    !Number.isFinite(widthCss) ||
    !Number.isFinite(heightCss) ||
    widthCss < 0 ||
    heightCss < 0
  ) {
    throw new RangeError('Invalid camera view');
  }
  const planZoom = mode === 'plan' ? zoom : zoom * 0.5;
  if (!(planZoom > 0)) {
    throw new RangeError('Expected positive camera scale');
  }
  out.mode = mode;
  out.centerU = centerU;
  out.centerV = centerV;
  out.planZoom = planZoom;
  out.widthCss = widthCss;
  out.heightCss = heightCss;
}

export const MIN_PLAN: number = 1 / 256;
const MAX_PLAN = 4096;
const fitBoundsScratch: MutableBounds = {
  minU: 0,
  minV: 0,
  minZ: 0,
  maxU: 0,
  maxV: 0,
  maxHeightZ: 0,
};

function clampPlan(scale: number): number {
  return Math.min(MAX_PLAN, Math.max(MIN_PLAN, scale));
}

function checkMode(mode: ViewMode): ViewMode {
  if (mode !== 'isometric' && mode !== 'plan') {
    throw new RangeError('Invalid view mode');
  }
  return mode;
}

function positive(value: number, field: string): number {
  if (finite(value, field) <= 0) {
    throw new RangeError(`Expected positive ${field}`);
  }
  return value;
}

function toPlan(zoom: number, mode: ViewMode): number {
  return clampPlan(positive(zoom, 'zoom') * (mode === 'plan' ? 1 : 0.5));
}

function lerp(from: number, to: number, t: number): number {
  return Math.sign(from) === Math.sign(to) ? from + (to - from) * t : (1 - t) * from + t * to;
}

function fitLift(bounds: Bounds): number {
  return ISO_HEIGHT * lerp(bounds.minZ, bounds.maxHeightZ, 0.5);
}

function fitCenter(min: number, max: number, lift: number): number {
  const mid = lerp(min, max, 0.5);
  // Include any half-step lost to midpoint rounding before applying the height shift.
  const residual = (max - mid - (mid - min)) / 2;
  return mid + (residual - lift);
}

function fitAxisScale(size: number, radius: number): number {
  // Subtracting two overflowing isometric offsets can produce NaN.
  if (!Number.isFinite(radius)) {
    return MIN_PLAN;
  }
  return radius === 0 ? Infinity : size / 2 / radius;
}

/** A pending fit can be applied after switching to isometric view. */
export function validateIsometricFitBounds(bounds: Bounds): void {
  const lift = fitLift(bounds);
  finite(fitCenter(bounds.minU, bounds.maxU, lift), 'centerU');
  finite(fitCenter(bounds.minV, bounds.maxV, lift), 'centerV');
}

export interface ComputedFitPose {
  readonly centerU: number;
  readonly centerV: number;
  readonly planZoom: number | null;
  readonly pitchCss: number | null;
}

/** Pure pose computation matching ViewportCamera.fitBounds() and cellPitchCss(1). */
export function fitBoundsPose(
  mode: ViewMode,
  width: number,
  height: number,
  bounds: Bounds,
  paddingCss = 0,
): ComputedFitPose | undefined {
  readBounds(bounds, fitBoundsScratch);
  const { minU, minV, minZ, maxU, maxV, maxHeightZ } = fitBoundsScratch;
  nonnegative(paddingCss, 'paddingCss');
  const w = width - 2 * paddingCss;
  const h = height - 2 * paddingCss;
  if (w <= 0 || h <= 0) {
    return undefined;
  }
  const iso = mode === 'isometric';
  const lift = iso ? fitLift(fitBoundsScratch) : 0;
  const centerU = fitCenter(minU, maxU, lift);
  const centerV = fitCenter(minV, maxV, lift);
  if (minU === maxU && minV === maxV && (!iso || minZ === maxHeightZ)) {
    return { centerU, centerV, planZoom: null, pitchCss: null };
  }
  const u0 = minU - centerU;
  const u1 = maxU - centerU;
  const v0 = minV - centerV;
  const v1 = maxV - centerV;
  const radiusX = iso ? Math.max(v1 - u0, u1 - v0) : Math.max(-u0, u1);
  const radiusY = iso
    ? Math.max(ISO_HEIGHT * maxHeightZ - (u0 / 2 + v0 / 2), u1 / 2 + v1 / 2 - ISO_HEIGHT * minZ)
    : Math.max(-v0, v1);
  const planZoom = clampPlan(Math.min(fitAxisScale(w, radiusX), fitAxisScale(h, radiusY)));
  return {
    centerU,
    centerV,
    planZoom,
    pitchCss: planZoom * (iso ? Math.sqrt(1.25) : 1),
  };
}

interface Flight {
  start: number;
  duration: number;
  fromU: number;
  fromV: number;
  fromPlan: number;
  toU: number;
  toV: number;
  toPlan: number;
}

export function createViewportCamera(options: ViewportCameraOptions = {}): ViewportCamera {
  let mode = checkMode(options.mode ?? 'isometric');
  // Reuse numeric fields so a flight sample can update the pose in place.
  const pose = {
    centerU: finite(options.centerU ?? 0, 'centerU'),
    centerV: finite(options.centerV ?? 0, 'centerV'),
    planZoom: toPlan(options.zoom ?? (mode === 'plan' ? 32 : 64), mode),
  };
  let width = nonnegative(options.widthCss ?? 0, 'widthCss'),
    height = nonnegative(options.heightCss ?? 0, 'heightCss');
  const invalidate = options.invalidate ?? (() => {});
  const now = options.now ?? (() => performance.now());
  let reduced = false;
  let flight: Flight | null = null;

  function advance(time: number): boolean {
    finite(time, 'nowMs');
    if (!flight) {
      return false;
    }
    const t = Math.max(0, (time - flight.start) / flight.duration);
    if (t >= 1) {
      pose.centerU = flight.toU;
      pose.centerV = flight.toV;
      pose.planZoom = flight.toPlan;
      flight = null;
      return false;
    }
    const s = t * t * (3 - 2 * t);
    pose.centerU = lerp(flight.fromU, flight.toU, s);
    pose.centerV = lerp(flight.fromV, flight.toV, s);
    pose.planZoom = flight.fromPlan * (flight.toPlan / flight.fromPlan) ** s;
    return true;
  }

  function transitionTo(u: number, v: number, targetPlan: number | null, durationMs: number): void {
    finite(u, 'centerU');
    finite(v, 'centerV');
    nonnegative(durationMs, 'durationMs');
    const time = finite(now(), 'nowMs');
    const previousU = pose.centerU,
      previousV = pose.centerV,
      previousScale = pose.planZoom;
    advance(time);
    const scale = targetPlan ?? pose.planZoom;
    flight = null;
    if (u !== pose.centerU || v !== pose.centerV || scale !== pose.planZoom) {
      if (reduced || durationMs === 0) {
        pose.centerU = u;
        pose.centerV = v;
        pose.planZoom = scale;
      } else {
        flight = {
          start: time,
          duration: durationMs,
          fromU: pose.centerU,
          fromV: pose.centerV,
          fromPlan: pose.planZoom,
          toU: u,
          toV: v,
          toPlan: scale,
        };
      }
    }
    if (
      flight ||
      previousU !== pose.centerU ||
      previousV !== pose.centerV ||
      previousScale !== pose.planZoom
    ) {
      invalidate();
    }
  }

  // dx, dy are changes of focus in projected ground coordinates at unit plan scale.
  function moveFocus(
    dx: number,
    dy: number,
    scale: number,
    beforeInvalidate?: (zoom: number) => void,
  ): void {
    const u = finite(pose.centerU + (mode === 'plan' ? dx : dy + dx / 2), 'centerU');
    const v = finite(pose.centerV + (mode === 'plan' ? dy : dy - dx / 2), 'centerV');
    flight = null;
    const nextZoom = mode === 'plan' ? scale : 2 * scale;
    if (u === pose.centerU && v === pose.centerV && scale === pose.planZoom) {
      beforeInvalidate?.(nextZoom);
      return;
    }
    pose.centerU = u;
    pose.centerV = v;
    pose.planZoom = scale;
    beforeInvalidate?.(nextZoom);
    invalidate();
  }

  function panBy(dx: number, dy: number): void {
    moveFocus(
      -finite(dx, 'dxCss') / pose.planZoom,
      -finite(dy, 'dyCss') / pose.planZoom,
      pose.planZoom,
    );
  }

  function zoomAt(x: number, y: number, factor: number): void {
    finite(x, 'xCss');
    finite(y, 'yCss');
    const next = clampPlan(pose.planZoom * positive(factor, 'factor'));
    const delta = 1 / pose.planZoom - 1 / next;
    moveFocus((x - width / 2) * delta, (y - height / 2) * delta, next);
  }

  const camera: ViewportCamera = {
    get mode() {
      return mode;
    },
    get centerU() {
      return pose.centerU;
    },
    get centerV() {
      return pose.centerV;
    },
    get zoom() {
      return mode === 'plan' ? pose.planZoom : 2 * pose.planZoom;
    },
    get widthCss() {
      return width;
    },
    get heightCss() {
      return height;
    },
    project(u, v, z, out) {
      const a = finite(u, 'u') - pose.centerU,
        b = finite(v, 'v') - pose.centerV;
      nonnegative(z, 'z');
      const x = finite(width / 2 + pose.planZoom * (mode === 'plan' ? a : a - b), 'screen x');
      const y = finite(
        height / 2 + pose.planZoom * (mode === 'plan' ? b : a / 2 + b / 2 - ISO_HEIGHT * z),
        'screen y',
      );
      out.x = x;
      out.y = y;
      return out;
    },
    unproject(x, y, z, out) {
      return unprojectView(camera, x, y, z, out);
    },
    cellPitchCss(extent = 1) {
      return finite(
        nonnegative(extent, 'extent') * (pose.planZoom * (mode === 'plan' ? 1 : Math.sqrt(1.25))),
        'cell pitch',
      );
    },
    intersectsBounds(bounds, marginCss = 0) {
      return intersects(mode, pose, width, height, bounds, marginCss);
    },
    setViewMode(next) {
      if (checkMode(next) === mode) {
        return;
      }
      flight = null;
      mode = next;
      invalidate();
    },
    resize(w, h) {
      nonnegative(w, 'widthCss');
      nonnegative(h, 'heightCss');
      if (width === w && height === h) {
        return;
      }
      width = w;
      height = h;
      invalidate();
    },
    panBy,
    zoomAt,
    flyTo(target, durationMs = 240) {
      transitionTo(target.centerU, target.centerV, toPlan(target.zoom, mode), durationMs);
    },
    fitBounds(bounds, { paddingCss = 0, durationMs = 240 } = {}) {
      nonnegative(durationMs, 'durationMs');
      const computed = fitBoundsPose(mode, width, height, bounds, paddingCss);
      if (!computed) {
        return;
      }
      transitionTo(computed.centerU, computed.centerV, computed.planZoom, durationMs);
    },
    setReducedMotion(reduce) {
      reduced = reduce;
      if (reduce && flight) {
        pose.centerU = flight.toU;
        pose.centerV = flight.toV;
        pose.planZoom = flight.toPlan;
        flight = null;
        invalidate();
      }
    },
    advance,
  };
  Object.defineProperty(camera, PINCH_OP, {
    value: {
      zoomAt,
      panBy,
      op(
        x: number,
        y: number,
        factor: number,
        dxCss: number,
        dyCss: number,
        beforeInvalidate?: (zoom: number) => void,
      ): void {
        finite(x, 'xCss');
        finite(y, 'yCss');
        finite(dxCss, 'dxCss');
        finite(dyCss, 'dyCss');
        const next = clampPlan(pose.planZoom * positive(factor, 'factor'));
        const delta = 1 / pose.planZoom - 1 / next;
        moveFocus(
          (x - width / 2) * delta - dxCss / next,
          (y - height / 2) * delta - dyCss / next,
          next,
          beforeInvalidate,
        );
      },
    } satisfies PinchCameraEntry,
  });
  return camera;
}
