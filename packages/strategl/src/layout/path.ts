import { finite } from '../finite.js';
import { axisRange, cellAt, type AxisRange } from './grid.js';
import type { Point } from './model.js';
import { forEachRow, uint32 } from './validation.js';

export interface PathSegment {
  readonly horizontal: boolean;
  readonly fixed: number;
  readonly fixedCell: number;
  readonly range: AxisRange;
  readonly reverse: boolean;
  readonly firstSequence: number;
}

/** One descriptor per input segment, even when it crosses billions of cells. */
export function preparePath(points: readonly Point[], origin: Point, id: string): PathSegment[] {
  const segments: PathSegment[] = [];
  let sequence = 0;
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
    const lastSequence = uint32(sequence + (range.last - range.first), 'path sequence');
    segments.push({
      horizontal,
      fixed,
      fixedCell: cellAt(fixed, origin[fixedAxis]),
      range,
      reverse: start > end,
      firstSequence: sequence,
    });
    sequence = lastSequence + 1;
  });
  if (!segments.length) {
    throw new Error(`Path needs two points: ${id}`);
  }
  return segments;
}
