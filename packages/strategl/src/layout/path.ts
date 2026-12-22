import { isDistinctLineSpan, pointAt } from '../segment.js';
import { finite } from '../finite.js';
import { pathSpanColumns, type PathSpanColumns, type PathSpanRow } from './columns.js';
import { axisRange, boundary, cellAt, readSlice, type AxisRange } from './grid.js';
import type { Point } from './model.js';
import { forEachRow, uint32 } from './validation.js';

export interface PathSegment extends PathSpanRow {
  readonly horizontal: boolean;
  readonly fixed: number;
  readonly fixedCell: number;
  readonly range: AxisRange;
  readonly reverse: boolean;
}

export function pathParameter(start: number, end: number, position: number): number {
  return position === start ? 0 : position === end ? 1 : (position - start) / (end - start);
}

function cuts(
  start: number,
  end: number,
  from: number,
  to: number,
  first: number,
  last: number,
): boolean {
  const a = pathParameter(start, end, first);
  const b = pathParameter(start, end, last);
  if (!(a > 0 && b < 1 && (first === last || a < b))) {
    return false;
  }
  const left = pointAt(start - from, end - from, a);
  const right = pointAt(start - to, end - to, b);
  return start < end
    ? isDistinctLineSpan(start - from, left) && isDistinctLineSpan(right, end - to)
    : isDistinctLineSpan(left, start - from) && isDistinctLineSpan(end - to, right);
}

/** At most Uint32 cells. Full interior slices are 16 units apart, so
 * only the two partial ends can collapse. Check both path orientations. */
export function representablePath({ origin, min, max, first, last }: AxisRange): boolean {
  const lo = boundary(origin, first);
  if (first === last) {
    return isDistinctLineSpan(min - lo, max - lo);
  }
  const next = boundary(origin, first + 1);
  const hi = boundary(origin, last);
  return cuts(min, max, lo, hi, next, hi) && cuts(max, min, hi, lo, hi, next);
}

/** One descriptor per input segment, even when it crosses billions of cells. */
export function preparePath(points: readonly Point[], origin: Point, id: string): PathSegment[] {
  const segments: PathSegment[] = [];
  let sections = 0;
  let distance = 0;
  let startU = 0;
  let startV = 0;
  forEachRow(points, `points of ${id}`, (point, i) => {
    const endU = finite(point.u, 'path point.u');
    const endV = finite(point.v, 'path point.v');
    if (i === 0) {
      startU = endU;
      startV = endV;
      return;
    }
    const horizontal = startV === endV;
    if (horizontal === (startU === endU)) {
      throw new Error(`Expected nonzero orthogonal segment: ${id}`);
    }
    const axis = horizontal ? 'u' : 'v';
    const fixedAxis = horizontal ? 'v' : 'u';
    const start = horizontal ? startU : startV;
    const end = horizontal ? endU : endV;
    const range = axisRange(origin[axis], Math.min(start, end), Math.max(start, end));
    const fixed = horizontal ? endV : endU;
    const lastSection = uint32(sections + (range.last - range.first), 'path section count');
    segments.push({
      horizontal,
      fixed,
      fixedCell: cellAt(fixed, origin[fixedAxis]),
      range,
      reverse: start > end,
      startU,
      startV,
      endU,
      endV,
      distance,
    });
    startU = endU;
    startV = endV;
    sections = lastSection + 1;
    distance = finite(distance + Math.abs(end - start), 'path length');
  });
  if (!segments.length) {
    throw new Error(`Path needs two points: ${id}`);
  }
  return segments;
}

export function forEachSection(
  { horizontal, fixedCell, range, reverse }: PathSegment,
  visit: (cellU: number, cellV: number, start: number, end: number, t0: number, t1: number) => void,
): void {
  const sourceStart = reverse ? range.max : range.min;
  const sourceEnd = reverse ? range.min : range.max;
  const slice = { lo: 0, hi: 0 };
  const { first, last } = range;
  for (let cell = reverse ? last : first; cell >= first && cell <= last; cell += reverse ? -1 : 1) {
    readSlice(range, cell, slice);
    const { lo, hi } = slice;
    const start = reverse ? hi : lo;
    const end = reverse ? lo : hi;
    const t0 = pathParameter(sourceStart, sourceEnd, start);
    const t1 = pathParameter(sourceStart, sourceEnd, end);
    if (!(0 <= t0 && t0 < t1 && t1 <= 1)) {
      throw new RangeError('Collapsed path section parameter');
    }
    visit(horizontal ? cell : fixedCell, horizontal ? fixedCell : cell, start, end, t0, t1);
  }
}

/** Source spans follow metadata order, including empty ranges for unrouted edges. */
export function packPathSpans(
  paths: readonly (readonly PathSegment[] | undefined)[],
): PathSpanColumns {
  const offsets = new Uint32Array(paths.length + 1);
  const spans: PathSegment[] = [];
  for (let pathIndex = 0; pathIndex < paths.length; pathIndex++) {
    const segments = paths[pathIndex];
    if (segments) {
      for (const segment of segments) {
        spans.push(segment);
      }
    }
    offsets[pathIndex + 1] = uint32(spans.length, 'source span count');
  }
  return pathSpanColumns(offsets, spans);
}
