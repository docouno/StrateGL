import { check, isPlainObject } from '../guards.js';
import { overviewByteLength } from './overview-index.js';
import { treeLevelCount, treeNodeCount } from './packed-tree.js';
import type { PyramidLimits, PyramidRef, PyramidVersion } from './pyramid.js';
import { checkId, uint32 } from './validation.js';

export const MAGIC = 0x50594c53;
export const FORMAT = 1;
export const HEADER = 56;
export const DIRECTORY_ROW = 12;

// A fixed directory keeps preflight independent of untrusted counts. Zero-width
// sections have a separately checked variable-size encoding.
export const sections = {
  strings: 0,
  entries: 32,
  summaries: 120,
  fragments: 56,
  portals: 32,
  points: 16,
  leaves: 40,
  grids: 32,
  objects: 96,
  attributes: 16,
  ports: 32,
  cells: 144,
  runs: 48,
  indexRef: 0,
  index: 0,
} as const;

export type Table = keyof typeof sections;
export const tables: readonly Table[] = /* @__PURE__ */ Object.keys(sections) as Table[];
export const DATA_START: number = HEADER + DIRECTORY_ROW * tables.length;
export const sides = ['uMin', 'uMax', 'vMin', 'vMax'] as const;
export const kinds = ['primary', 'direct', 'group'] as const;
export const keys = ['source', 'view', 'data', 'access', 'layout'] as const;
export const REF_RECORDS = 6;

export function align(value: number): number {
  return Math.ceil(value / 8) * 8;
}

export function samePyramidVersion(a: unknown, b: PyramidVersion): boolean {
  return isPlainObject(a) && keys.every((key) => Object.hasOwn(a, key) && a[key] === b[key]);
}

export function snapshotPyramidVersion(value: PyramidVersion): PyramidVersion {
  const { source, view, data, access, layout } = value;
  const version = { source, view, data, access, layout };
  for (const key of keys) {
    checkId(version[key], 'pyramid version.' + key);
  }
  return Object.freeze(version);
}

export function snapshotPyramidLimits(limits: PyramidLimits): PyramidLimits {
  const { maxBytes, maxRecords } = limits;
  check(
    uint32(maxBytes, 'maxBytes') > 0 && uint32(maxRecords, 'maxRecords') > 0,
    'Invalid pyramid limits',
  );
  return Object.freeze({ maxBytes, maxRecords });
}

export function refBytes(version: PyramidVersion): number {
  let total = 32;
  for (const key of keys) {
    total += 2 * version[key].length;
  }
  return total;
}

export function checkBudget(ref: PyramidRef, limits: PyramidLimits, root: boolean): void {
  const bytes = ref.byteLength + (root ? refBytes(ref.version) : 0);
  const records = ref.recordCount + (root ? REF_RECORDS : 0);
  if (bytes > limits.maxBytes || records > limits.maxRecords) {
    const limit = bytes > limits.maxBytes ? 'maxBytes' : 'maxRecords';
    throw new RangeError(
      `Pyramid ${root ? 'opening' : 'part'} exceeds ${limit}, requires ${bytes} bytes and ${records} records`,
    );
  }
}

export function snapshotPyramidRef(
  value: PyramidRef,
  limits: PyramidLimits,
  root: boolean,
): PyramidRef {
  const { partId, byteLength, recordCount } = value;
  const version = snapshotPyramidVersion(value.version);
  uint32(partId, 'partId');
  check(
    uint32(byteLength, 'byteLength') > 0 && uint32(recordCount, 'recordCount') > 0,
    'Invalid pyramid ref',
  );
  const ref = { version, partId, byteLength, recordCount };
  checkBudget(ref, limits, root);
  return Object.freeze(ref);
}

export function indexRecords(leaves: number): number {
  return treeLevelCount(leaves) + treeNodeCount(leaves) + leaves;
}

export function tableBytes(
  table: Table,
  rows: number,
  version: PyramidVersion,
  leaves: number,
): number {
  if (table === 'index') {
    return overviewByteLength(leaves);
  }
  if (table === 'indexRef') {
    return refBytes(version);
  }
  return sections[table] * rows;
}

/** Compare normalized records, including code units, attributes and typed run values.
 * Physical offsets of these records within two independent packets may differ. */
export function samePyramidValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (a instanceof Float64Array) {
    if (!(b instanceof Float64Array) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (!Object.is(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  const fields = Object.keys(a);
  return (
    fields.length === Object.keys(b).length &&
    fields.every(
      (key) =>
        Object.hasOwn(b, key) &&
        samePyramidValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
    )
  );
}
