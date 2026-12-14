import {
  check,
  isAttachedArrayBuffer,
  isPlainObject,
  isTypedArray,
  typedArrayBuffer,
  typedArrayByteOffset,
  typedArrayLength,
} from '../guards.js';
import { drain } from '../layout/steps.js';
import { RUN_STRIDE, type SummaryCell } from '../layout/summary.js';
import { fitsVolumeCoordinate, fitsVolumeExtent, fitsWorldOrigin } from '../render/limits.js';
import { upper } from '../viewport/geometry.js';

export interface CellTable {
  readonly values: Float64Array<ArrayBuffer>;
  readonly runs: Float64Array<ArrayBuffer>;
}

const STRIDE = 18;

/** Single source of truth for SummaryCell scalar invariants across wire decode and live validation. */
export function validateCellScalars(
  far: boolean,
  u: number,
  v: number,
  spanU: number,
  spanV: number,
  occupiedArea: number,
  count: number,
  heightSum: number,
  maxHeight: number,
  blockCount: number,
  blockHeight: number,
  peakOffset: number,
  maxHeightZ: number,
  message: string,
): void {
  const area = spanU * spanV;
  const maxZBound = upper(upper(maxHeightZ));
  check(
    Number.isFinite(u) &&
      u >= 0 &&
      Number.isFinite(v) &&
      v >= 0 &&
      Number.isFinite(spanU) &&
      spanU > 0 &&
      Number.isFinite(spanV) &&
      spanV > 0 &&
      Number.isFinite(u + spanU) &&
      Number.isFinite(v + spanV) &&
      Number.isFinite(area) &&
      area > 0 &&
      Number.isFinite(occupiedArea) &&
      occupiedArea >= 0 &&
      occupiedArea <= area &&
      Number.isSafeInteger(count) &&
      count >= 0 &&
      count <= 0xffff_ffff &&
      Number.isFinite(heightSum) &&
      heightSum >= 0 &&
      (count === 0 || (fitsVolumeExtent(heightSum / count) && heightSum / count <= maxZBound)) &&
      Number.isFinite(maxHeight) &&
      maxHeight >= 0 &&
      fitsVolumeExtent(maxHeight) &&
      maxHeight <= maxZBound &&
      Number.isSafeInteger(blockCount) &&
      blockCount >= 0 &&
      blockCount <= 0xffff_ffff &&
      Number.isFinite(blockHeight) &&
      blockHeight >= 0 &&
      fitsVolumeExtent(blockHeight) &&
      blockHeight <= maxZBound &&
      (count > 0 || (heightSum === 0 && maxHeight === 0)) &&
      (blockCount > 0 || blockHeight === 0) &&
      Number.isSafeInteger(peakOffset) &&
      (far
        ? peakOffset === -1
        : (peakOffset === -1 || (peakOffset >= 0 && peakOffset < count)) &&
          blockCount === (peakOffset < 0 ? count : count - 1)),
    message,
  );
}

export interface RunBounds {
  readonly minU: number;
  readonly minV: number;
  readonly maxU: number;
  readonly maxV: number;
}

/** Single source of truth for SummaryCell run validation, with optional slot/run visitor callbacks. */
export function* validateCellRunsSteps(
  far: boolean,
  u: number,
  v: number,
  spanU: number,
  spanV: number,
  count: number,
  blockCount: number,
  runs: Float64Array,
  start: number,
  end: number,
  rangeMessage: string,
  valueMessage: string,
  mismatchMessage: string = valueMessage,
  onFarRun?: (ru: number, rv: number, rsu: number, rsv: number) => void,
  onNearSlot?: (slotU: number, rv: number, rsu: number, rsv: number, ordinal: number) => void,
): Generator<void, RunBounds> {
  check(
    Number.isSafeInteger(end) &&
      end >= start &&
      end <= typedArrayLength(runs) &&
      end % RUN_STRIDE === 0 &&
      (far
        ? end - start <= 4 * RUN_STRIDE && (blockCount === 0 ? end === start : end > start)
        : count === 0
          ? end === start
          : end > start && end - start <= count * RUN_STRIDE),
    rangeMessage,
  );
  let expanded = 0;
  let work = 0;
  let minU = Infinity;
  let minV = Infinity;
  let maxU = -Infinity;
  let maxV = -Infinity;
  for (let r = start; r < end; r += RUN_STRIDE) {
    if (work >= 4096) {
      work = 0;
      yield;
    }
    const ru = runs[r]!;
    const rv = runs[r + 1]!;
    const rsu = runs[r + 2]!;
    const rsv = runs[r + 3]!;
    const step = runs[r + 4]!;
    const copies = runs[r + 5]!;
    const runEndU = ru + (copies - 1) * step + rsu;
    const runEndV = rv + rsv;
    check(
      Number.isFinite(ru) &&
        ru >= 0 &&
        Number.isFinite(rv) &&
        rv >= 0 &&
        Number.isFinite(rsu) &&
        rsu > 0 &&
        fitsVolumeExtent(rsu) &&
        Math.fround(rsu) > 0 &&
        Number.isFinite(rsv) &&
        rsv > 0 &&
        fitsVolumeExtent(rsv) &&
        Math.fround(rsv) > 0 &&
        Number.isFinite(step) &&
        step >= 0 &&
        Number.isSafeInteger(copies) &&
        copies >= 1 &&
        Number.isFinite(runEndU) &&
        Number.isFinite(runEndV) &&
        (far
          ? step === 0 &&
            copies === 1 &&
            ru >= u &&
            rv >= v &&
            runEndU <= u + spanU &&
            runEndV <= v + spanV
          : fitsVolumeCoordinate(runEndU - ru) &&
            fitsVolumeCoordinate(runEndV - rv) &&
            copies <= count - expanded),
      valueMessage,
    );
    if (ru < minU) {
      minU = ru;
    }
    if (rv < minV) {
      minV = rv;
    }
    if (runEndU > maxU) {
      maxU = runEndU;
    }
    if (runEndV > maxV) {
      maxV = runEndV;
    }
    if (far) {
      onFarRun?.(ru, rv, rsu, rsv);
      work++;
    } else if (onNearSlot) {
      for (let c = 0; c < copies; c++) {
        if (work >= 4096) {
          work = 0;
          yield;
        }
        onNearSlot(ru + c * step, rv, rsu, rsv, expanded + c);
        work++;
      }
    } else {
      work++;
    }
    expanded += copies;
  }
  if (!far) {
    check(expanded === count, mismatchMessage);
  }
  return { minU, minV, maxU, maxV };
}

/** Cloning thousands of tiny buffers dominates the first delivery. Transfer
 * one row table and one contiguous run table. The last column holds the
 * exclusive run end or -(first row + 1) for a shared run view. */
export function* encodeCellsSteps(cells: readonly SummaryCell[]): Generator<void, CellTable> {
  const values = new Float64Array(cells.length * STRIDE);
  const owners = new Map<Float64Array, number>();
  let length = 0;
  let i = 0;
  for (let row = 0; row < cells.length; row++) {
    if (row && !(row & 1023)) {
      yield;
    }
    const cell = cells[row]!;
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
    values[i++] = cell.maxHeight;
    values[i++] = cell.far ? 1 : 0;
    values[i++] = cell.blockCount;
    values[i++] = cell.blockHeight;
    values[i++] = cell.peakOffset;
    values[i++] = owner === undefined ? length : -(owner + 1);
  }
  const runs = new Float64Array(length);
  let start = 0;
  let copied = 0;
  for (const view of owners.keys()) {
    if (copied >= 8192) {
      copied = 0;
      yield;
    }
    runs.set(view, start);
    start += view.length;
    copied += view.length;
  }
  return { values, runs };
}

export function encodeCells(cells: readonly SummaryCell[]): CellTable {
  return drain(encodeCellsSteps(cells));
}

export function* decodeCells(table: CellTable, maxCells?: number): Generator<void, SummaryCell[]> {
  check(isPlainObject(table), 'Invalid summary sections');
  const { values: rawValues, runs: rawRuns } = table;
  check(
    isTypedArray(rawValues, 'Float64Array') && isTypedArray(rawRuns, 'Float64Array'),
    'Invalid summary sections',
  );
  const valuesBuf = typedArrayBuffer(rawValues);
  const runsBuf = typedArrayBuffer(rawRuns);
  const valuesLen = typedArrayLength(rawValues);
  const runsLen = typedArrayLength(rawRuns);
  check(
    isAttachedArrayBuffer(valuesBuf) &&
      isAttachedArrayBuffer(runsBuf) &&
      valuesLen % STRIDE === 0 &&
      runsLen % RUN_STRIDE === 0 &&
      (maxCells === undefined || valuesLen / STRIDE <= maxCells),
    'Invalid summary sections',
  );
  const values = new Float64Array(valuesBuf, typedArrayByteOffset(rawValues), valuesLen);
  const runsByteOffset = typedArrayByteOffset(rawRuns);
  const runs = new Float64Array(runsBuf, runsByteOffset, runsLen);
  const cells: SummaryCell[] = [];
  let start = 0;
  for (let i = 0; i < valuesLen; i += STRIDE) {
    if (cells.length && !(cells.length % 1024)) {
      yield;
    }
    const u = values[i]!;
    const v = values[i + 1]!;
    const spanU = values[i + 2]!;
    const spanV = values[i + 3]!;
    const minU = values[i + 4]!;
    const minV = values[i + 5]!;
    const maxU = values[i + 6]!;
    const maxV = values[i + 7]!;
    const maxHeightZ = values[i + 8]!;
    const occupiedArea = values[i + 9]!;
    const count = values[i + 10]!;
    const heightSum = values[i + 11]!;
    const maxHeight = values[i + 12]!;
    const farFlag = values[i + 13]!;
    const blockCount = values[i + 14]!;
    const blockHeight = values[i + 15]!;
    const peakOffset = values[i + 16]!;
    const end = values[i + 17]!;
    const far = farFlag === 1;
    check(
      (farFlag === 0 || farFlag === 1) &&
        fitsWorldOrigin(minU) &&
        fitsWorldOrigin(minV) &&
        fitsWorldOrigin(maxU) &&
        fitsWorldOrigin(maxV) &&
        Number.isFinite(maxHeightZ) &&
        minU <= maxU &&
        minV <= maxV &&
        fitsVolumeCoordinate(maxU - minU) &&
        fitsVolumeCoordinate(maxV - minV) &&
        maxHeightZ >= 0 &&
        fitsVolumeExtent(maxHeightZ),
      'Invalid summary cell values',
    );
    validateCellScalars(
      far,
      u,
      v,
      spanU,
      spanV,
      occupiedArea,
      count,
      heightSum,
      maxHeight,
      blockCount,
      blockHeight,
      peakOffset,
      maxHeightZ,
      'Invalid summary cell values',
    );
    let view: Float64Array<ArrayBuffer>;
    if (end < 0) {
      const owner = -end - 1;
      const offset = owner * STRIDE;
      check(
        Number.isSafeInteger(end) && owner < cells.length && values[offset + 17]! >= 0,
        'Invalid summary run reference',
      );
      // Only block count/height and peak offset can differ between variants.
      // Identical local runs at different world origins must stay separate.
      for (let k = 0; k < 14; k++) {
        check(values[i + k] === values[offset + k], 'Mismatched summary run support');
      }
      view = cells[owner]!.runs;
      check(!far || (blockCount === 0) === (view.length === 0), 'Mismatched summary run support');
    } else {
      yield* validateCellRunsSteps(
        far,
        u,
        v,
        spanU,
        spanV,
        count,
        blockCount,
        runs,
        start,
        end,
        'Invalid summary run range',
        'Invalid summary run values',
        'Mismatched summary run count',
      );
      view = new Float64Array(runsBuf, runsByteOffset + start * 8, end - start);
      start = end;
    }
    cells.push({
      far,
      u,
      v,
      spanU,
      spanV,
      bounds: {
        minU,
        minV,
        minZ: 0,
        maxU,
        maxV,
        maxHeightZ,
      },
      occupiedArea,
      density: occupiedArea / (spanU * spanV),
      count,
      heightSum,
      meanHeight: count ? heightSum / count : 0,
      maxHeight,
      blockHeight,
      blockCount,
      peakOffset,
      runs: view,
    });
  }
  check(start === runsLen, 'Unexpected summary runs');
  return cells;
}
