import { check, isAttachedArrayBuffer, isTypedArray } from '../guards.js';
import { RUN_STRIDE, type SummaryCell } from '../layout/summary.js';

export interface CellTable {
  readonly values: Float64Array<ArrayBuffer>;
  readonly runs: Float64Array<ArrayBuffer>;
}

const STRIDE = 15;

/** Cloning thousands of tiny buffers dominates the first delivery. Transfer
 * one row table and one contiguous run table, preserving Float64 endpoints. */
export function encodeCells(cells: readonly SummaryCell[]): CellTable {
  const values = new Float64Array(cells.length * STRIDE);
  let length = 0;
  for (const cell of cells) {
    length += cell.runs.length;
  }
  const runs = new Float64Array(length);
  let i = 0,
    end = 0;
  for (const cell of cells) {
    const { bounds } = cell;
    runs.set(cell.runs, end);
    end += cell.runs.length;
    values[i++] = cell.u;
    values[i++] = cell.v;
    values[i++] = cell.spanU;
    values[i++] = cell.spanV;
    values[i++] = bounds.minU;
    values[i++] = bounds.minV;
    values[i++] = bounds.maxU;
    values[i++] = bounds.maxV;
    values[i++] = bounds.maxHeightZ;
    values[i++] = cell.occupiedArea;
    values[i++] = cell.count;
    values[i++] = cell.heightSum;
    values[i++] = cell.blockHeight;
    values[i++] = cell.peakOffset;
    values[i++] = end;
  }
  return { values, runs };
}

export function* decodeCells({ values, runs }: CellTable): Generator<void, SummaryCell[]> {
  check(
    isTypedArray(values, 'Float64Array') &&
      isAttachedArrayBuffer(values.buffer) &&
      isTypedArray(runs, 'Float64Array') &&
      isAttachedArrayBuffer(runs.buffer) &&
      values.length % STRIDE === 0 &&
      runs.length % RUN_STRIDE === 0,
    'Invalid summary sections',
  );
  const cells: SummaryCell[] = [];
  let start = 0;
  for (let i = 0; i < values.length; i += STRIDE) {
    if (cells.length && !(cells.length % 1024)) {
      yield;
    }
    const spanU = values[i + 2]!,
      spanV = values[i + 3]!,
      occupiedArea = values[i + 9]!;
    const count = values[i + 10]!,
      heightSum = values[i + 11]!,
      peakOffset = values[i + 13]!;
    const end = values[i + 14]!;
    check(
      Number.isSafeInteger(end) && end >= start && end <= runs.length && end % RUN_STRIDE === 0,
      'Invalid summary run range',
    );
    cells.push({
      u: values[i]!,
      v: values[i + 1]!,
      spanU,
      spanV,
      bounds: {
        minU: values[i + 4]!,
        minV: values[i + 5]!,
        minZ: 0,
        maxU: values[i + 6]!,
        maxV: values[i + 7]!,
        maxHeightZ: values[i + 8]!,
      },
      occupiedArea,
      density: occupiedArea / (spanU * spanV),
      count,
      heightSum,
      meanHeight: count ? heightSum / count : 0,
      blockHeight: values[i + 12]!,
      blockCount: peakOffset < 0 ? count : count - 1,
      peakOffset,
      runs: runs.subarray(start, end),
    });
    start = end;
  }
  check(start === runs.length, 'Unexpected summary runs');
  return cells;
}
