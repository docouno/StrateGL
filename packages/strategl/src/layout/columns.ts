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

/** Each table owns one backing buffer, partitioned into disjoint column views. */
const objectSchema = {
  entityIndex: 'uint',
  fragmentIndex: 'uint',
  u: 'float',
  v: 'float',
  baseZ: 'float',
  heightEnvelope: 'float',
  spanU: 'uint',
  spanV: 'uint',
} as const;

const groundSchema = {
  fragmentIndex: 'uint',
  minU: 'float',
  minV: 'float',
  maxU: 'float',
  maxV: 'float',
} as const;

const sectionSchema = {
  pathIndex: 'uint',
  sequence: 'uint',
  startU: 'float',
  startV: 'float',
  endU: 'float',
  endV: 'float',
} as const;

type Schema = Record<string, 'uint' | 'float'>;
type Row<S extends Schema> = Record<keyof S, number>;
type Columns<S extends Schema> = {
  readonly [K in keyof S]: S[K] extends 'uint'
    ? Uint32Array<ArrayBuffer>
    : Float32Array<ArrayBuffer>;
};

export type ObjectColumns = Columns<typeof objectSchema>;
export type MutableObjectColumns = { -readonly [K in keyof ObjectColumns]: ObjectColumns[K] };
export type GroundColumns = Columns<typeof groundSchema>;
export type SectionColumns = Columns<typeof sectionSchema>;
export type ObjectRow = Row<typeof objectSchema>;
export type GroundRow = Row<typeof groundSchema>;
export type SectionRow = Row<typeof sectionSchema>;

const EMPTY_U32: Uint32Array<ArrayBuffer> = /* @__PURE__ */ new Uint32Array(0);
const EMPTY_F32: Float32Array<ArrayBuffer> = /* @__PURE__ */ new Float32Array(0);

export function createObjectColumns(): MutableObjectColumns {
  return {
    entityIndex: EMPTY_U32,
    fragmentIndex: EMPTY_U32,
    u: EMPTY_F32,
    v: EMPTY_F32,
    baseZ: EMPTY_F32,
    heightEnvelope: EMPTY_F32,
    spanU: EMPTY_U32,
    spanV: EMPTY_U32,
  };
}

export function clearObjectColumns(cols: MutableObjectColumns): void {
  cols.entityIndex = EMPTY_U32;
  cols.fragmentIndex = EMPTY_U32;
  cols.u = EMPTY_F32;
  cols.v = EMPTY_F32;
  cols.baseZ = EMPTY_F32;
  cols.heightEnvelope = EMPTY_F32;
  cols.spanU = EMPTY_U32;
  cols.spanV = EMPTY_U32;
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
  const entityIndex = columns.entityIndex;
  const fragmentIndex = columns.fragmentIndex;
  const u = columns.u;
  const v = columns.v;
  const baseZ = columns.baseZ;
  const heightEnvelope = columns.heightEnvelope;
  const spanU = columns.spanU;
  const spanV = columns.spanV;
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
      isTypedArrayWithLength(spanU, 'Uint32Array', rows) &&
      isTypedArrayWithLength(spanV, 'Uint32Array', rows)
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

type ColumnField = readonly [key: string, tag: 'Uint32Array' | 'Float32Array'];

function schemaFields(schema: Schema): readonly ColumnField[] {
  return Object.entries(schema).map(([key, type]) => [
    key,
    type === 'float' ? 'Float32Array' : 'Uint32Array',
  ]);
}

const tableFields: Readonly<Record<'object' | 'ground' | 'section', readonly ColumnField[]>> =
  /* @__PURE__ */ (() => ({
    object: schemaFields(objectSchema),
    ground: schemaFields(groundSchema),
    section: schemaFields(sectionSchema),
  }))();

export function collectTableBuffers(
  table: unknown,
  kind: 'object' | 'ground' | 'section',
  out: Set<ArrayBuffer>,
): void {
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

function encode<S extends Schema>(schema: S, rows: readonly Row<S>[]): Columns<S> {
  const fields = Object.entries(schema);
  const bytes = rows.length * Float32Array.BYTES_PER_ELEMENT;
  const buffer = new ArrayBuffer(fields.length * bytes);
  return Object.fromEntries(
    fields.map(([key, type], index) => {
      const View = type === 'float' ? Float32Array : Uint32Array;
      const column = new View(buffer, index * bytes, rows.length);
      for (let row = 0; row < rows.length; row++) {
        column[row] = rows[row]![key]!;
      }
      return [key, column];
    }),
  ) as Columns<S>;
}

export function objectColumns(rows: ObjectRow[]): ObjectColumns {
  return encode(objectSchema, rows);
}

export function groundColumns(rows: GroundRow[]): GroundColumns {
  return encode(groundSchema, rows);
}

export function sectionColumns(rows: SectionRow[]): SectionColumns {
  return encode(sectionSchema, rows);
}
