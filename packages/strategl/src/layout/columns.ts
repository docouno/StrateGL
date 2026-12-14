import {
  check,
  isAttachedArrayBuffer,
  isPlainObject,
  isTypedArray,
  isTypedArrayWithLength,
  readAttachedArrayBuffer,
  typedArrayBuffer,
  typedArrayLength,
} from '../guards.js';
import { drain } from './steps.js';
import type { ReadBudget } from './validation.js';

/** Each table owns one backing buffer, partitioned into disjoint column views. */
const objectSchema = {
  // Place double-width columns first so pooled subarrays stay 8-byte aligned for any row count.
  spanU: 'double',
  spanV: 'double',
  entityIndex: 'uint',
  fragmentIndex: 'uint',
  u: 'float',
  v: 'float',
  baseZ: 'float',
  heightEnvelope: 'float',
} as const;

const groundSchema = {
  fragmentIndex: 'uint',
  minU: 'float',
  minV: 'float',
  maxU: 'float',
  maxV: 'float',
} as const;

const sectionSchema = {
  // Place double-width columns first so every view remains aligned.
  t0: 'double',
  t1: 'double',
  pathIndex: 'uint',
  spanIndex: 'uint',
} as const;

const spanSchema = {
  startU: 'double',
  startV: 'double',
  endU: 'double',
  endV: 'double',
  distance: 'double',
} as const;

type Schema = Record<string, 'uint' | 'float' | 'double'>;
type Row<S extends Schema> = Record<keyof S, number>;
type Columns<S extends Schema> = {
  readonly [K in keyof S]: S[K] extends 'uint'
    ? Uint32Array<ArrayBuffer>
    : S[K] extends 'float'
      ? Float32Array<ArrayBuffer>
      : Float64Array<ArrayBuffer>;
};

export type ObjectColumns = Columns<typeof objectSchema>;
export type MutableObjectColumns = { -readonly [K in keyof ObjectColumns]: ObjectColumns[K] };
export type GroundColumns = Columns<typeof groundSchema>;
export type SectionColumns = Columns<typeof sectionSchema>;
export type PathSpanColumns = Columns<typeof spanSchema> & {
  /** Half-open source span ranges indexed by path, with a final total. */
  readonly offsets: Uint32Array<ArrayBuffer>;
};
export type ObjectRow = Row<typeof objectSchema>;
export type GroundRow = Row<typeof groundSchema>;
export type SectionRow = Row<typeof sectionSchema>;
export type PathSpanRow = Row<typeof spanSchema>;

const EMPTY_U32: Uint32Array<ArrayBuffer> = /* @__PURE__ */ new Uint32Array(0);
const EMPTY_F32: Float32Array<ArrayBuffer> = /* @__PURE__ */ new Float32Array(0);
const EMPTY_F64: Float64Array<ArrayBuffer> = /* @__PURE__ */ new Float64Array(0);

export function createObjectColumns(): MutableObjectColumns {
  return {
    entityIndex: EMPTY_U32,
    fragmentIndex: EMPTY_U32,
    u: EMPTY_F32,
    v: EMPTY_F32,
    baseZ: EMPTY_F32,
    heightEnvelope: EMPTY_F32,
    spanU: EMPTY_F64,
    spanV: EMPTY_F64,
  };
}

export function clearObjectColumns(cols: MutableObjectColumns): void {
  cols.entityIndex = EMPTY_U32;
  cols.fragmentIndex = EMPTY_U32;
  cols.u = EMPTY_F32;
  cols.v = EMPTY_F32;
  cols.baseZ = EMPTY_F32;
  cols.heightEnvelope = EMPTY_F32;
  cols.spanU = EMPTY_F64;
  cols.spanV = EMPTY_F64;
}

/**
 * Reads and validates all eight object column views once against a row count (inferred from
 * `entityIndex` when `expectedRows` is `null`) and attached non-resizable `ArrayBuffer`s.
 * Returns `false` if invalid, the shared `ArrayBuffer` if all eight share one backing buffer,
 * or `null` if valid across multiple attached backing buffers.
 */
export function readObjectColumns(
  columns: ObjectColumns,
  expectedRows: number | null,
  out?: MutableObjectColumns,
): ArrayBuffer | null | false {
  if (columns === null || typeof columns !== 'object') {
    return false;
  }
  const { entityIndex, fragmentIndex, u, v, baseZ, heightEnvelope, spanU, spanV } = columns;
  if (!isTypedArray(entityIndex, 'Uint32Array')) {
    return false;
  }
  const rows = typedArrayLength(entityIndex);
  if (
    (expectedRows !== null && rows !== expectedRows) ||
    !(
      isTypedArrayWithLength(fragmentIndex, 'Uint32Array', rows) &&
      isTypedArrayWithLength(u, 'Float32Array', rows) &&
      isTypedArrayWithLength(v, 'Float32Array', rows) &&
      isTypedArrayWithLength(baseZ, 'Float32Array', rows) &&
      isTypedArrayWithLength(heightEnvelope, 'Float32Array', rows) &&
      isTypedArrayWithLength(spanU, 'Float64Array', rows) &&
      isTypedArrayWithLength(spanV, 'Float64Array', rows)
    )
  ) {
    return false;
  }
  const firstBuf = typedArrayBuffer(entityIndex);
  if (!isAttachedArrayBuffer(firstBuf)) {
    return false;
  }
  const b1 = typedArrayBuffer(fragmentIndex);
  const b2 = typedArrayBuffer(u);
  const b3 = typedArrayBuffer(v);
  const b4 = typedArrayBuffer(baseZ);
  const b5 = typedArrayBuffer(heightEnvelope);
  const b6 = typedArrayBuffer(spanU);
  const b7 = typedArrayBuffer(spanV);
  const shared =
    b1 === firstBuf &&
    b2 === firstBuf &&
    b3 === firstBuf &&
    b4 === firstBuf &&
    b5 === firstBuf &&
    b6 === firstBuf &&
    b7 === firstBuf;
  if (
    !shared &&
    !(
      (b1 === firstBuf || isAttachedArrayBuffer(b1)) &&
      (b2 === firstBuf || isAttachedArrayBuffer(b2)) &&
      (b3 === firstBuf || isAttachedArrayBuffer(b3)) &&
      (b4 === firstBuf || isAttachedArrayBuffer(b4)) &&
      (b5 === firstBuf || isAttachedArrayBuffer(b5)) &&
      (b6 === firstBuf || isAttachedArrayBuffer(b6)) &&
      (b7 === firstBuf || isAttachedArrayBuffer(b7))
    )
  ) {
    return false;
  }
  if (out !== undefined) {
    out.entityIndex = entityIndex;
    out.fragmentIndex = fragmentIndex;
    out.u = u;
    out.v = v;
    out.baseZ = baseZ;
    out.heightEnvelope = heightEnvelope;
    out.spanU = spanU;
    out.spanV = spanV;
  }
  return shared ? firstBuf : null;
}

const columnTypes = {
  uint: Uint32Array,
  float: Float32Array,
  double: Float64Array,
} as const;

const columnTags = {
  uint: 'Uint32Array',
  float: 'Float32Array',
  double: 'Float64Array',
} as const;

type ColumnField = readonly [key: string, tag: (typeof columnTags)[keyof typeof columnTags]];
type TableKind = 'object' | 'ground' | 'section' | 'pathSpan';

function schemaFields(schema: Schema): readonly ColumnField[] {
  return Object.entries(schema).map(([key, type]) => [key, columnTags[type]]);
}

const tableFields: Readonly<Record<TableKind, readonly ColumnField[]>> = /* @__PURE__ */ (() => ({
  object: schemaFields(objectSchema),
  ground: schemaFields(groundSchema),
  section: schemaFields(sectionSchema),
  pathSpan: [['offsets', 'Uint32Array'], ...schemaFields(spanSchema)],
}))();

export function collectTableBuffers(table: unknown, kind: TableKind, out: Set<ArrayBuffer>): void {
  check(isPlainObject(table), 'Invalid or detached snapshot chunk');
  const fields = tableFields[kind];
  let firstBuf: ArrayBuffer | undefined;
  for (let i = 0; i < fields.length; i++) {
    const [key, tag] = fields[i]!;
    const column = table[key];
    check(isTypedArray(column, tag), 'Invalid or detached snapshot chunk');
    const buf = typedArrayBuffer(column);
    if (buf !== firstBuf) {
      out.add(readAttachedArrayBuffer(buf));
      firstBuf ??= buf;
    }
  }
}

export function readGeometryColumns<T extends GroundColumns | SectionColumns | PathSpanColumns>(
  table: T,
  kind: 'ground' | 'section' | 'pathSpan',
  out: ArrayBuffer[],
): T {
  check(isPlainObject(table), 'Invalid snapshot geometry table');
  const views: Record<string, unknown> = {};
  let length: number | undefined;
  let previousBuffer: ArrayBuffer | undefined;
  for (const [key, tag] of tableFields[kind]) {
    const column = table[key as keyof T];
    check(isTypedArray(column, tag), 'Invalid snapshot geometry column');
    const size = typedArrayLength(column);
    if (key !== 'offsets') {
      length ??= size;
      check(size === length, 'Inconsistent snapshot geometry column length');
    }
    const buffer = typedArrayBuffer(column);
    if (buffer !== previousBuffer) {
      out.push(readAttachedArrayBuffer(buffer));
      previousBuffer = buffer;
    }
    views[key] = column;
  }
  return views as T;
}

type ColumnPool<S extends Schema> = {
  readonly full: Columns<S>;
  slice(start: number, end: number): Columns<S>;
};

export function createColumnPool<S extends Schema>(
  schema: S,
  totalRows: number,
): {
  readonly columns: Columns<S>;
  slice(start: number, end: number): Columns<S>;
} {
  const fields = Object.entries(schema).map(([key, type]) => ({ key, View: columnTypes[type] }));
  const rowBytes = fields.reduce((sum, { View }) => sum + View.BYTES_PER_ELEMENT, 0);
  const buffer = new ArrayBuffer(totalRows * rowBytes);
  const full: Record<string, Uint32Array | Float32Array | Float64Array> = {};
  let offset = 0;
  for (const { key, View } of fields) {
    const column = new View(buffer, offset, totalRows);
    offset += column.byteLength;
    full[key] = column;
  }
  const fullColumns = full as unknown as Columns<S>;
  return {
    columns: fullColumns,
    slice(start: number, end: number): Columns<S> {
      const view: Record<string, ArrayBufferView> = {};
      for (const { key } of fields) {
        view[key] = full[key]!.subarray(start, end);
      }
      return view as Columns<S>;
    },
  };
}

export function objectColumnPool(totalRows: number): ColumnPool<typeof objectSchema> {
  const pool = createColumnPool(objectSchema, totalRows);
  return { full: pool.columns, slice: (start, end) => pool.slice(start, end) };
}

export function groundColumnPool(totalRows: number): ColumnPool<typeof groundSchema> {
  const pool = createColumnPool(groundSchema, totalRows);
  return { full: pool.columns, slice: (start, end) => pool.slice(start, end) };
}

export function sectionColumnPool(totalRows: number): ColumnPool<typeof sectionSchema> {
  const pool = createColumnPool(sectionSchema, totalRows);
  return { full: pool.columns, slice: (start, end) => pool.slice(start, end) };
}

type Encoder<S extends Schema> = (
  rows: readonly Row<S>[],
  budget?: ReadBudget,
) => Generator<void, Columns<S>>;

function encoder<S extends Schema>(schema: S): Encoder<S> {
  const fields = Object.entries(schema).map(([key, type]) => ({ key, View: columnTypes[type] }));
  const rowBytes = fields.reduce((sum, { View }) => sum + View.BYTES_PER_ELEMENT, 0);
  return function* (rows: readonly Row<S>[], budget?: ReadBudget): Generator<void, Columns<S>> {
    const buffer = new ArrayBuffer(rows.length * rowBytes);
    const columns: Record<string, ArrayBufferView> = {};
    let offset = 0;
    for (const { key, View } of fields) {
      const column = new View(buffer, offset, rows.length);
      offset += column.byteLength;
      for (let row = 0; row < rows.length; row++) {
        if (budget?.spent()) {
          yield;
        }
        column[row] = rows[row]![key]!;
      }
      columns[key] = column;
    }
    return columns as Columns<S>;
  };
}

export const objectColumns: Encoder<typeof objectSchema> = /* @__PURE__ */ encoder(objectSchema);
export const groundColumns: Encoder<typeof groundSchema> = /* @__PURE__ */ encoder(groundSchema);
export const sectionColumns: Encoder<typeof sectionSchema> = /* @__PURE__ */ encoder(sectionSchema);
const encodeSpans = /* @__PURE__ */ encoder(spanSchema);

export function pathSpanColumns(
  offsets: Uint32Array<ArrayBuffer>,
  rows: PathSpanRow[],
): PathSpanColumns {
  return { offsets, ...drain(encodeSpans(rows)) };
}
