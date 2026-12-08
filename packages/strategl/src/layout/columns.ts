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

const objectFields = Object.keys(objectSchema) as (keyof ObjectColumns)[];

export function hasObjectColumnLengths(columns: ObjectColumns, rows: number): boolean {
  for (const field of objectFields) {
    if (columns?.[field]?.length !== rows) {
      return false;
    }
  }
  return true;
}

export function hasObjectColumnTypes(columns: ObjectColumns): boolean {
  for (const field of objectFields) {
    const column: unknown = columns?.[field];
    if (objectSchema[field] === 'uint') {
      if (!(column instanceof Uint32Array || isTypedArray(column, '[object Uint32Array]'))) {
        return false;
      }
    } else if (!(column instanceof Float32Array || isTypedArray(column, '[object Float32Array]'))) {
      return false;
    }
  }
  return true;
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
