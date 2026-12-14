import { ISO_HEIGHT } from '../viewport/geometry.js';
import type { AssemblyLocalBox, AssemblyPoint } from '../world/types.js';

type Point2 = readonly [u: number, v: number];
type Segment = readonly [a: Point2, b: Point2];
type Interval = readonly [start: number, end: number];

// Subtracting the same lift from u and v preserves both isometric axes.
function projectedBox({ min, max }: AssemblyLocalBox): readonly Point2[] {
  const [u0, v0, z0] = min;
  const [u1, v1, z1] = max;
  const near = ISO_HEIGHT * z0;
  const far = ISO_HEIGHT * z1;
  return [
    [u0 - far, v0 - far],
    [u1 - far, v0 - far],
    [u1 - near, v0 - near],
    [u1 - near, v1 - near],
    [u0 - near, v1 - near],
    [u0 - far, v1 - far],
  ];
}

function pointAt(a: Point2, b: Point2, t: number): Point2 {
  return t === 0 ? a : t === 1 ? b : [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

// Clip a source edge against one convex projection. Its exterior is on the
// right. At coincident edges, opposite winding covers that exterior; equal
// winding retains the first box's copy of the edge.
function coveredInterval(
  a: Point2,
  b: Point2,
  polygon: readonly Point2[],
  duplicate: boolean,
  tolerance: number,
): Interval | null {
  let start = 0;
  let end = 1;
  for (let i = 0; i < polygon.length; i++) {
    const p = polygon[i]!;
    const q = polygon[(i + 1) % polygon.length]!;
    const du = q[0] - p[0];
    const dv = q[1] - p[1];
    const length = Math.hypot(du, dv);
    if (length <= tolerance) {
      continue;
    }
    const crossA = (du / length) * (a[1] - p[1]) - (dv / length) * (a[0] - p[0]);
    const crossB = (du / length) * (b[1] - p[1]) - (dv / length) * (b[0] - p[0]);
    const sideA = Math.abs(crossA) <= tolerance ? 0 : crossA;
    const sideB = Math.abs(crossB) <= tolerance ? 0 : crossB;
    if (sideA === 0 && sideB === 0) {
      const sameWinding = du * (b[0] - a[0]) + dv * (b[1] - a[1]) > 0;
      if (sameWinding && !duplicate) {
        return null;
      }
    } else if (sideA < 0 && sideB < 0) {
      return null;
    } else if (sideA < 0) {
      start = Math.max(start, sideA / (sideA - sideB));
    } else if (sideB < 0) {
      end = Math.min(end, sideA / (sideA - sideB));
    }
    if (start >= end) {
      return null;
    }
  }
  return [start, end];
}

function boundaryEdges(polygons: readonly (readonly Point2[])[], tolerance: number): Segment[] {
  const edges: Segment[] = [];
  for (let owner = 0; owner < polygons.length; owner++) {
    const polygon = polygons[owner]!;
    for (let i = 0; i < polygon.length; i++) {
      const a = polygon[i]!;
      const b = polygon[(i + 1) % polygon.length]!;
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (length <= tolerance) {
        continue;
      }
      const covered: Interval[] = [];
      for (let j = 0; j < polygons.length; j++) {
        if (j === owner) {
          continue;
        }
        const interval = coveredInterval(a, b, polygons[j]!, j < owner, tolerance);
        if (interval) {
          covered.push(interval);
        }
      }
      covered.sort((left, right) => left[0] - right[0]);
      const minLength = tolerance / length;
      let from = 0;
      for (const [start, end] of covered) {
        if (start - from > minLength) {
          edges.push([pointAt(a, b, from), pointAt(a, b, start)]);
        }
        from = Math.max(from, end);
      }
      if (1 - from > minLength) {
        edges.push([pointAt(a, b, from), b]);
      }
    }
  }
  return edges;
}

function near(a: Point2, b: Point2, tolerance: number): boolean {
  return Math.abs(a[0] - b[0]) <= tolerance && Math.abs(a[1] - b[1]) <= tolerance;
}

export interface SilhouetteContour {
  readonly points: readonly AssemblyPoint[];
  readonly closed: boolean;
}

function distinctContour(points: AssemblyPoint[], closed: boolean): SilhouetteContour | null {
  // Large world coordinates may collapse a short projected edge.
  const distinct = points.filter(
    (p, i) => i === 0 || p[0] !== points[i - 1]![0] || p[1] !== points[i - 1]![1],
  );
  if (closed && distinct.length > 1) {
    const end = distinct[distinct.length - 1]!;
    if (end[0] === distinct[0]![0] && end[1] === distinct[0]![1]) {
      distinct.pop();
    }
  }
  return distinct.length > 1 ? { points: distinct, closed: closed && distinct.length > 2 } : null;
}

/** Trace the boundary of the union, with its holes and disconnected components. */
export function traceSilhouette(
  boxes: readonly AssemblyLocalBox[],
  u: number,
  v: number,
  baseZ: number,
): SilhouetteContour[] {
  const world = (point: Point2): AssemblyPoint => [u + point[0], v + point[1], baseZ];
  if (boxes.length === 1) {
    const box = boxes[0]!;
    const extent = Math.max(1, box.max[0], box.max[1], ISO_HEIGHT * box.max[2]);
    const tolerance = 16 * Number.EPSILON * extent;
    const poly = projectedBox(box);
    const points: AssemblyPoint[] = [];
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i]!;
      const b = poly[(i + 1) % poly.length]!;
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) > tolerance) {
        points.push(world(a));
      }
    }
    const contour = distinctContour(points, true);
    return contour ? [contour] : [];
  }
  const polygons = boxes.map(projectedBox);
  let extent = 1;
  for (const box of boxes) {
    extent = Math.max(extent, box.max[0], box.max[1], ISO_HEIGHT * box.max[2]);
  }
  const tolerance = 16 * Number.EPSILON * extent;
  const edges = boundaryEdges(polygons, tolerance);
  const used = new Uint8Array(edges.length);
  const contours: SilhouetteContour[] = [];
  for (let first = 0; first < edges.length; first++) {
    if (used[first]) {
      continue;
    }
    const start = edges[first]![0];
    const points = [world(start)];
    let next = first;
    let closed = false;
    while (next >= 0) {
      used[next] = 1;
      const [a, b] = edges[next]!;
      if (near(start, b, tolerance)) {
        closed = true;
        break;
      }
      points.push(world(b));
      const du = b[0] - a[0];
      const dv = b[1] - a[1];
      let bestAngle = -Infinity;
      next = -1;
      for (let i = first + 1; i < edges.length; i++) {
        const [p, q] = edges[i]!;
        if (!used[i] && near(b, p, tolerance)) {
          const pu = q[0] - p[0];
          const pv = q[1] - p[1];
          // At a point contact, keep the same interior on the left.
          const angle = Math.atan2(du * pv - dv * pu, du * pu + dv * pv);
          if (angle > bestAngle) {
            bestAngle = angle;
            next = i;
          }
        }
      }
    }
    const contour = distinctContour(points, closed);
    if (contour) {
      contours.push(contour);
    }
  }
  return contours;
}
