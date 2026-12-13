import { afterRead, type ReadSignal } from '../guards.js';
import type { Footprint, Port } from '../layout/model.js';
import type { PolylineBatch } from '../render/backend.js';
import { SEGMENT_STRIDE } from '../render/descriptors.js';
import { ISO_HEIGHT, type ViewMode } from '../viewport/geometry.js';
import type { AssemblyPoint, WorldFieldStyle } from '../world/types.js';

export interface DebugFlags {
  readonly footprint?: boolean;
  readonly ports?: boolean;
  readonly origin?: boolean;
}

interface SegmentBuffer {
  readonly data: Float64Array;
  length: number;
}

type SegmentOutput = number[] | SegmentBuffer;

export interface ObjectDecorSegments {
  readonly outline: SegmentOutput | undefined;
  readonly contact: SegmentOutput;
}

export interface ObjectDecorPlacement {
  readonly u: number;
  readonly v: number;
  readonly z: number;
  readonly footprint: Footprint;
  readonly ports: readonly Port[];
  readonly origin?: AssemblyPoint;
}

function samePoint(a: AssemblyPoint, b: AssemblyPoint): boolean {
  return (
    Math.fround(a[0] - b[0]) === 0 &&
    Math.fround(a[1] - b[1]) === 0 &&
    Math.fround(a[2] - b[2]) === 0
  );
}

/** Append spans with their neighboring directions and, for dashed strokes, the path prefix. */
export function addPolyline(
  out: SegmentOutput,
  points: readonly AssemblyPoint[],
  closed = false,
  dashView?: ViewMode,
): void {
  if (points.length < 2) {
    return;
  }
  // An authored feature can collapse to one coordinate near the limits of Float64.
  const vertices = [points[0]!];
  for (let i = 1; i < points.length; i++) {
    if (!samePoint(points[i]!, vertices[vertices.length - 1]!)) {
      vertices.push(points[i]!);
    }
  }
  if (closed && samePoint(vertices[0]!, vertices[vertices.length - 1]!)) {
    vertices.pop();
  }
  if (vertices.length < 2) {
    return;
  }
  const count = closed ? vertices.length : vertices.length - 1;
  const rows = Array.isArray(out) ? out : out.data;
  let offset = out.length;
  let prefix = 0;
  for (let i = 0; i < count; i++) {
    const start = vertices[i]!;
    const end = vertices[(i + 1) % vertices.length]!;
    const before = closed || i > 0 ? vertices[(i + vertices.length - 1) % vertices.length]! : start;
    const after = closed || i + 1 < count ? vertices[(i + 2) % vertices.length]! : end;
    rows[offset++] = start[0];
    rows[offset++] = start[1];
    rows[offset++] = start[2];
    rows[offset++] = end[0];
    rows[offset++] = end[1];
    rows[offset++] = end[2];
    rows[offset++] = start[0] - before[0];
    rows[offset++] = start[1] - before[1];
    rows[offset++] = start[2] - before[2];
    rows[offset++] = after[0] - end[0];
    rows[offset++] = after[1] - end[1];
    rows[offset++] = after[2] - end[2];
    rows[offset++] = prefix;
    rows[offset++] = 0;
    rows[offset++] = 1;
    if (dashView !== undefined) {
      const du = end[0] - start[0];
      const dv = end[1] - start[1];
      const dz = end[2] - start[2];
      // The backend converts this distance to CSS pixels with the pitch of
      // one ground-axis step. Retained prefixes therefore work at any zoom.
      prefix +=
        dashView === 'isometric'
          ? Math.hypot(du - dv, 0.5 * (du + dv) - ISO_HEIGHT * dz) / Math.sqrt(1.25)
          : Math.hypot(du, dv);
    }
  }
  if (!Array.isArray(out)) {
    out.length = offset;
  }
}

export function footprintPath(
  u: number,
  v: number,
  z: number,
  spanU: number,
  spanV: number,
): AssemblyPoint[] {
  return [
    [u, v, z],
    [u + spanU, v, z],
    [u + spanU, v + spanV, z],
    [u, v + spanV, z],
  ];
}

function addCross(out: SegmentOutput, u: number, v: number, z: number, extent: number): void {
  addPolyline(out, [
    [u - extent, v, z],
    [u + extent, v, z],
  ]);
  addPolyline(out, [
    [u, v - extent, z],
    [u, v + extent, z],
  ]);
}

const RING_POINTS = /* @__PURE__ */ Array.from({ length: 16 }, (_, index) => {
  const angle = (index * Math.PI) / 8;
  return [Math.cos(angle), Math.sin(angle)] as const;
});
const FOOTPRINT_TICK_REACH = 0.18;
const ORIGIN_CROSS_REACH = 0.21;
const PORT_CROSS_SCALE = 0.45;

/** Grid ticks and the origin cross always span distinct chunk-local points.
 * A pack can choose a port radius too small for one or both arms to survive. */
export function gridDebugRows(
  object: ObjectDecorPlacement,
  radiusWorld: number,
  debug: DebugFlags,
  signal?: ReadSignal,
): number {
  let rows = (debug.footprint ? 4 : 0) + (debug.origin ? 2 : 0);
  if (!debug.ports) {
    return rows;
  }
  const { u, v, footprint, ports } = object;
  const reach = radiusWorld * PORT_CROSS_SCALE;
  if (reach > Number.EPSILON * Math.max(u + footprint[0], v + footprint[1])) {
    return rows + 2 * ports.length;
  }
  // Match addPolyline's samePoint test for a single axis.
  const count = afterRead(ports.length, signal);
  for (let i = 0; i < count; i++) {
    const port = afterRead(ports[i]!, signal);
    const x = u + afterRead(port.u, signal);
    const y = v + afterRead(port.v, signal);
    rows += Number(Math.fround(x + reach - (x - reach)) !== 0);
    rows += Number(Math.fround(y + reach - (y - reach)) !== 0);
  }
  return rows;
}

export function objectDecorRadius(radiusWorld: number): number {
  return Math.max(radiusWorld, FOOTPRINT_TICK_REACH, ORIGIN_CROSS_REACH);
}

/** Append ordinary and diagnostic strokes without imposing their render pass. */
export function appendObjectDecor(
  out: ObjectDecorSegments,
  object: ObjectDecorPlacement,
  mode: ViewMode,
  radiusWorld: number,
  base: boolean,
  debug?: DebugFlags,
  signal?: ReadSignal,
): void {
  const {
    u,
    v,
    footprint: [spanU, spanV],
    ports,
    origin,
  } = object;
  const z = mode === 'plan' ? 0 : object.z;
  if (base && out.outline) {
    addPolyline(out.outline, footprintPath(u, v, z, spanU, spanV), true);
  }
  if (debug?.footprint && out.outline) {
    const gap = 0.035;
    const reach = FOOTPRINT_TICK_REACH;
    const midU = u + spanU / 2;
    const midV = v + spanV / 2;
    addPolyline(out.outline, [
      [u - gap, midV, z],
      [u - reach, midV, z],
    ]);
    addPolyline(out.outline, [
      [u + spanU + gap, midV, z],
      [u + spanU + reach, midV, z],
    ]);
    addPolyline(out.outline, [
      [midU, v - gap, z],
      [midU, v - reach, z],
    ]);
    addPolyline(out.outline, [
      [midU, v + spanV + gap, z],
      [midU, v + spanV + reach, z],
    ]);
  }
  if (base || debug?.ports) {
    const count = afterRead(ports.length, signal);
    for (let i = 0; i < count; i++) {
      const port = afterRead(ports[i]!, signal);
      const pu = u + afterRead(port.u, signal);
      const pv = v + afterRead(port.v, signal);
      const pz = mode === 'plan' ? 0 : z + afterRead(port.z, signal);
      if (base) {
        addPolyline(
          out.contact,
          RING_POINTS.map(([a, b]) => [pu + a * radiusWorld, pv + b * radiusWorld, pz]),
          true,
        );
      }
      if (debug?.ports) {
        addCross(out.contact, pu, pv, pz, radiusWorld * PORT_CROSS_SCALE);
      }
    }
  }
  if (debug?.origin) {
    const [ou, ov, oz] = origin ?? [0, 0, 0];
    addCross(out.contact, u + ou, v + ov, mode === 'plan' ? 0 : z + oz, ORIGIN_CROSS_REACH);
  }
}

/** Reserve the maximum number of whole segments. Collapsed vertices use fewer rows. */
export function allocateObjectDecor(objects: number, ports: number): ObjectDecorSegments {
  return {
    outline: objects
      ? { data: new Float64Array(objects * 4 * SEGMENT_STRIDE), length: 0 }
      : undefined,
    contact: { data: new Float64Array(ports * RING_POINTS.length * SEGMENT_STRIDE), length: 0 },
  };
}

function segmentArray(out: SegmentOutput): Float64Array {
  return Array.isArray(out) ? Float64Array.from(out) : out.data.subarray(0, out.length);
}

export function objectDecorBatches(
  out: ObjectDecorSegments,
  field: WorldFieldStyle,
): PolylineBatch[] {
  const lines: PolylineBatch[] = [];
  if (out.outline?.length) {
    lines.push({
      color: 'outline',
      widthUnit: 'css',
      width: field.outline.widthCss,
      segments: segmentArray(out.outline),
    });
  }
  if (out.contact.length > 0) {
    lines.push({
      color: 'contact',
      widthUnit: 'css',
      width: field.contact.widthCss,
      segments: segmentArray(out.contact),
    });
  }
  return lines;
}
