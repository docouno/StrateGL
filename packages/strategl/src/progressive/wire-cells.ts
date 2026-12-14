import { check, isAttachedArrayBuffer, isTypedArray, typedArrayBuffer } from '../guards.js';
import { RUN_STRIDE, type SummaryCell } from '../layout/summary.js';

export interface CellTable {
  readonly values: Float64Array<ArrayBuffer>;
  readonly runs: Float64Array<ArrayBuffer>;
}

const STRIDE = 15;

/** Cloning thousands of tiny buffers dominates the first delivery. Transfer
 * one row table and one contiguous run table. The last column holds the
 * exclusive run end or -(first row + 1) for a shared run view. */
export function encodeCells(cells: readonly SummaryCell[]): CellTable {
  const values = new Float64Array(cells.length * STRIDE);
  const owners = new Map<Float64Array, number>();
  let length = 0;
  let i = 0;
  for (const [row, cell] of cells.entries()) {
    const { bounds } = cell;
    const owner = owners.get(cell.runs);
    if (owner === undefined) {
      owners.set(cell.runs, row);
      length += cell.runs.length;
    }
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
    values[i++] = owner === undefined ? length : -(owner + 1);
  }
  const runs = new Float64Array(length);
  let start = 0;
  for (const view of owners.keys()) {
    runs.set(view, start);
    start += view.length;
  }
  return { values, runs };
}

export function* decodeCells({ values, runs }: CellTable): Generator<void, SummaryCell[]> {
  check(
    isTypedArray(values, 'Float64Array') &&
      isAttachedArrayBuffer(typedArrayBuffer(values)) &&
      isTypedArray(runs, 'Float64Array') &&
      isAttachedArrayBuffer(typedArrayBuffer(runs)) &&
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
    let view: Float64Array<ArrayBuffer>;
    if (end < 0) {
      const owner = -end - 1;
      const offset = owner * STRIDE;
      check(
        Number.isSafeInteger(end) && owner < cells.length && values[offset + 14]! >= 0,
        'Invalid summary run reference',
      );
      // Only block height and peak offset can differ between variants.
      // Identical local runs at different world origins must stay separate.
      for (let k = 0; k < 12; k++) {
        check(values[i + k] === values[offset + k], 'Mismatched summary run support');
      }
      view = cells[owner]!.runs;
    } else {
      check(
        Number.isSafeInteger(end) &&
          end <= runs.length &&
          end % RUN_STRIDE === 0 &&
          (count === 0 ? end === start : end > start && end - start <= count * RUN_STRIDE),
        'Invalid summary run range',
      );
      view = runs.subarray(start, end);
      start = end;
    }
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
      runs: view,
    });
  }
  check(start === runs.length, 'Unexpected summary runs');
  return cells;
}
