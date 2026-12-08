import {
  check,
  isAttachedArrayBuffer,
  isPlainObject,
  isTypedArray,
  isTypedArrayWithLength,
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
export type GroundColumns = Columns<typeof groundSchema>;
export type SectionColumns = Columns<typeof sectionSchema>;
export type ObjectRow = Row<typeof objectSchema>;
export type GroundRow = Row<typeof groundSchema>;
export type SectionRow = Row<typeof sectionSchema>;

export function hasObjectColumns(columns: ObjectColumns, rows: number): boolean {
  if (columns === null || columns === undefined) {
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
  let buf = typedArrayBuffer(fragmentIndex);
  if (buf !== firstBuf && !isAttachedArrayBuffer(buf)) {
    return false;
  }
  buf = typedArrayBuffer(u);
  if (buf !== firstBuf && !isAttachedArrayBuffer(buf)) {
    return false;
  }
  buf = typedArrayBuffer(v);
  if (buf !== firstBuf && !isAttachedArrayBuffer(buf)) {
    return false;
  }
  buf = typedArrayBuffer(baseZ);
  if (buf !== firstBuf && !isAttachedArrayBuffer(buf)) {
    return false;
  }
  buf = typedArrayBuffer(heightEnvelope);
  if (buf !== firstBuf && !isAttachedArrayBuffer(buf)) {
    return false;
  }
  buf = typedArrayBuffer(spanU);
  if (buf !== firstBuf && !isAttachedArrayBuffer(buf)) {
    return false;
  }
  buf = typedArrayBuffer(spanV);
  return buf === firstBuf || isAttachedArrayBuffer(buf);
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
  readBuffer: (buffer: unknown) => ArrayBuffer,
  out: Set<ArrayBuffer>,
): void {
  check(isPlainObject(table), 'Invalid or detached snapshot chunk');
  const fields = tableFields[kind];
  for (let i = 0; i < fields.length; i++) {
    const [key, tag] = fields[i]!;
    const column = table[key];
    check(isTypedArray(column, tag), 'Invalid or detached snapshot chunk');
    out.add(readBuffer(typedArrayBuffer(column)));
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
