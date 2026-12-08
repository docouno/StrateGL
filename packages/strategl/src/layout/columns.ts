import { isTypedArray } from '../guards.js';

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

export function hasObjectColumnLengths(columns: ObjectColumns, rows: number): boolean {
  return (
    columns !== null &&
    columns !== undefined &&
    columns.entityIndex?.length === rows &&
    columns.fragmentIndex?.length === rows &&
    columns.u?.length === rows &&
    columns.v?.length === rows &&
    columns.baseZ?.length === rows &&
    columns.heightEnvelope?.length === rows &&
    columns.spanU?.length === rows &&
    columns.spanV?.length === rows
  );
}

export function hasObjectColumnTypes(columns: ObjectColumns): boolean {
  return (
    columns !== null &&
    columns !== undefined &&
    isTypedArray(columns.entityIndex, 'Uint32Array') &&
    isTypedArray(columns.fragmentIndex, 'Uint32Array') &&
    isTypedArray(columns.u, 'Float32Array') &&
    isTypedArray(columns.v, 'Float32Array') &&
    isTypedArray(columns.baseZ, 'Float32Array') &&
    isTypedArray(columns.heightEnvelope, 'Float32Array') &&
    isTypedArray(columns.spanU, 'Uint32Array') &&
    isTypedArray(columns.spanV, 'Uint32Array')
  );
}

export function hasGroundColumnTypes(columns: GroundColumns): boolean {
  return (
    columns !== null &&
    columns !== undefined &&
    isTypedArray(columns.fragmentIndex, 'Uint32Array') &&
    isTypedArray(columns.minU, 'Float32Array') &&
    isTypedArray(columns.minV, 'Float32Array') &&
    isTypedArray(columns.maxU, 'Float32Array') &&
    isTypedArray(columns.maxV, 'Float32Array')
  );
}

export function hasSectionColumnTypes(columns: SectionColumns): boolean {
  return (
    columns !== null &&
    columns !== undefined &&
    isTypedArray(columns.pathIndex, 'Uint32Array') &&
    isTypedArray(columns.sequence, 'Uint32Array') &&
    isTypedArray(columns.startU, 'Float32Array') &&
    isTypedArray(columns.startV, 'Float32Array') &&
    isTypedArray(columns.endU, 'Float32Array') &&
    isTypedArray(columns.endV, 'Float32Array')
  );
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
