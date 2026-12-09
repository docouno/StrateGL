import {
  check,
  isAttachedArrayBuffer,
  isPlainObject,
  isTypedArray,
  isTypedArrayWithLength,
  readAttachedArrayBuffer,
  typedArrayBuffer,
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

/**
 * Validates eight already-read object column views against a row count and attached ArrayBuffers.
 * Returns `false` if invalid, the shared `ArrayBuffer` if all eight share one backing buffer,
 * or `null` if valid across multiple attached backing buffers.
 */
export function validateObjectColumnViews(
  entityIndex: unknown,
  fragmentIndex: unknown,
  u: unknown,
  v: unknown,
  baseZ: unknown,
  heightEnvelope: unknown,
  spanU: unknown,
  spanV: unknown,
  rows: number,
): ArrayBuffer | null | false {
  if (!(
    isTypedArrayWithLength(entityIndex, 'Uint32Array', rows) &&
    isTypedArrayWithLength(fragmentIndex, 'Uint32Array', rows) &&
    isTypedArrayWithLength(u, 'Float32Array', rows) &&
    isTypedArrayWithLength(v, 'Float32Array', rows) &&
    isTypedArrayWithLength(baseZ, 'Float32Array', rows) &&
    isTypedArrayWithLength(heightEnvelope, 'Float32Array', rows) &&
    isTypedArrayWithLength(spanU, 'Uint32Array', rows) &&
    isTypedArrayWithLength(spanV, 'Uint32Array', rows)
  )) {
    return false;
  }
  const firstBuf = typedArrayBuffer(entityIndex);
  if (!isAttachedArrayBuffer(firstBuf)) {
    return false;
  }
  let shared = true;
  let buf = typedArrayBuffer(fragmentIndex);
  if (buf !== firstBuf) {
    if (!isAttachedArrayBuffer(buf)) {
      return false;
    }
    shared = false;
  }
  buf = typedArrayBuffer(u);
  if (buf !== firstBuf) {
    if (!isAttachedArrayBuffer(buf)) {
      return false;
    }
    shared = false;
  }
  buf = typedArrayBuffer(v);
  if (buf !== firstBuf) {
    if (!isAttachedArrayBuffer(buf)) {
      return false;
    }
    shared = false;
  }
  buf = typedArrayBuffer(baseZ);
  if (buf !== firstBuf) {
    if (!isAttachedArrayBuffer(buf)) {
      return false;
    }
    shared = false;
  }
  buf = typedArrayBuffer(heightEnvelope);
  if (buf !== firstBuf) {
    if (!isAttachedArrayBuffer(buf)) {
      return false;
    }
    shared = false;
  }
  buf = typedArrayBuffer(spanU);
  if (buf !== firstBuf) {
    if (!isAttachedArrayBuffer(buf)) {
      return false;
    }
    shared = false;
  }
  buf = typedArrayBuffer(spanV);
  if (buf !== firstBuf) {
    if (!isAttachedArrayBuffer(buf)) {
      return false;
    }
    shared = false;
  }
  return shared ? firstBuf : null;
}

export function readObjectColumns(
  columns: ObjectColumns,
  rows: number,
  out: MutableObjectColumns,
): boolean {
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
  if (
    validateObjectColumnViews(
      entityIndex,
      fragmentIndex,
      u,
      v,
      baseZ,
      heightEnvelope,
      spanU,
      spanV,
      rows,
    ) === false
  ) {
    return false;
  }
  out.entityIndex = entityIndex;
  out.fragmentIndex = fragmentIndex;
  out.u = u;
  out.v = v;
  out.baseZ = baseZ;
  out.heightEnvelope = heightEnvelope;
  out.spanU = spanU;
  out.spanV = spanV;
  return true;
}

export function hasObjectColumns(columns: ObjectColumns, rows: number): boolean {
  if (columns === null || typeof columns !== 'object') {
    return false;
  }
  return (
    validateObjectColumnViews(
      columns.entityIndex,
      columns.fragmentIndex,
      columns.u,
      columns.v,
      columns.baseZ,
      columns.heightEnvelope,
      columns.spanU,
      columns.spanV,
      rows,
    ) !== false
  );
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
  for (let i = 0; i < fields.length; i++) {
    const [key, tag] = fields[i]!;
    const column = table[key];
    check(isTypedArray(column, tag), 'Invalid or detached snapshot chunk');
    out.add(readAttachedArrayBuffer(typedArrayBuffer(column)));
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
