import { finite } from '../finite.js';
import { pathSpanColumns, type PathSpanColumns, type PathSpanRow } from './columns.js';
import { axisRange, cellAt, type AxisRange } from './grid.js';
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

/** One descriptor per input segment, even when it crosses billions of cells. */
export function preparePath(points: readonly Point[], origin: Point, id: string): PathSegment[] {
  const segments: PathSegment[] = [];
  let sections = 0;
  let distance = 0;
  forEachRow(points, `points of ${id}`, (point, i) => {
    finite(point.u, 'path point.u');
    finite(point.v, 'path point.v');
    if (i === 0) {
      return;
    }
    const previous = points[i - 1]!;
    const horizontal = previous.v === point.v;
    if (horizontal === (previous.u === point.u)) {
      throw new Error(`Expected nonzero orthogonal segment: ${id}`);
    }
    const axis = horizontal ? 'u' : 'v';
    const fixedAxis = horizontal ? 'v' : 'u';
    const start = previous[axis];
    const end = point[axis];
    const range = axisRange(origin[axis], Math.min(start, end), Math.max(start, end));
    const fixed = point[fixedAxis];
    const lastSection = uint32(sections + (range.last - range.first), 'path section count');
    segments.push({
      horizontal,
      fixed,
      fixedCell: cellAt(fixed, origin[fixedAxis]),
      range,
      reverse: start > end,
      startU: previous.u,
      startV: previous.v,
      endU: point.u,
      endV: point.v,
      distance,
    });
    sections = lastSection + 1;
    distance = finite(distance + Math.abs(end - start), 'path length');
  });
  if (!segments.length) {
    throw new Error(`Path needs two points: ${id}`);
  }
  return segments;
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
