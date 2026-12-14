import { check, isPlainObject } from '../guards.js';
import type { Port } from './model.js';
import { overviewByteLength, type OverviewIndex } from './overview-index.js';
import { treeLevelCount, treeNodeCount } from './packed-tree.js';
import type {
  PyramidEntry,
  PyramidLimits,
  PyramidObject,
  PyramidPart,
  PyramidRef,
  PyramidSummary,
  PyramidVersion,
} from './pyramid.js';
import type { SummaryCell } from './summary-grid.js';
import { checkId, uint32 } from './validation.js';

export const MAGIC = 0x50594c53;
export const FORMAT = 1;
export const HEADER = 56;
export const DIRECTORY_ROW = 12;

export interface InternalPyramidSummary extends Omit<PyramidSummary, 'cells'> {
  readonly cells: readonly SummaryCell[];
}

export interface InternalPyramidEntry extends Omit<
  PyramidEntry,
  'summary' | 'worldPackId' | 'rootCount'
> {
  readonly summary: InternalPyramidSummary;
}

export interface InternalPyramidPart extends Omit<
  PyramidPart,
  'summary' | 'children' | 'index' | 'rootCount'
> {
  readonly summary: InternalPyramidSummary;
  readonly children: readonly InternalPyramidEntry[];
  readonly index: OverviewIndex & Pick<PyramidRef, 'version' | 'partId'>;
}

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
  check(isPlainObject(value), 'Invalid pyramid version');
  const { source, view, data, access, layout } = value;
  const version = { source, view, data, access, layout };
  for (const key of keys) {
    checkId(version[key], 'pyramid version.' + key);
  }
  return Object.freeze(version);
}

export function snapshotPyramidLimits(limits: PyramidLimits): PyramidLimits {
  check(isPlainObject(limits), 'Invalid pyramid limits');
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

/** Reject an impossible reference size even before fetching its packet. */
export function checkPyramidRef(ref: PyramidRef): void {
  const words = new Set(keys.map((key) => ref.version[key]));
  let dictionary = 0;
  for (const word of words) {
    dictionary += 4 + 2 * word.length;
  }
  // Each part has a header, directory, dictionary, entry, summary, fragment,
  // index identity and at least one index leaf.
  const bytes =
    align(DATA_START) +
    align(Math.max(dictionary, 6)) +
    sections.entries +
    sections.summaries +
    sections.fragments +
    align(refBytes(ref.version)) +
    overviewByteLength(1);
  const records = 1 + tables.length + Math.max(words.size, 1) + 3 + REF_RECORDS + indexRecords(1);
  // The final index ends in Uint32 references and has no trailing padding.
  check(
    ref.byteLength % 4 === 0 &&
      ref.byteLength >= bytes &&
      ref.recordCount >= records &&
      ref.byteLength >= ref.recordCount * 4,
    'Invalid pyramid reference size',
  );
}

export function snapshotPyramidRef(
  value: PyramidRef,
  limits: PyramidLimits,
  root: boolean,
): PyramidRef {
  check(isPlainObject(value), 'Invalid pyramid reference');
  const { partId, byteLength, recordCount } = value;
  const version = snapshotPyramidVersion(value.version);
  uint32(partId, 'partId');
  uint32(byteLength, 'byteLength');
  uint32(recordCount, 'recordCount');
  const ref = { version, partId, byteLength, recordCount };
  checkBudget(ref, limits, root);
  checkPyramidRef(ref);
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

function isNumericSequence(value: unknown): value is Float64Array | readonly number[] {
  return value instanceof Float64Array || Array.isArray(value);
}

/** Compare normalized records, including code units, attributes and run arrays
 * (matching internal Float64Array views with public frozen number arrays). */
export function samePyramidValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (a instanceof Float64Array || b instanceof Float64Array) {
    if (!isNumericSequence(a) || !isNumericSequence(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (!Object.is(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (!samePyramidValue(a[i], b[i])) {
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

// Count all variable rows and UTF-16 code units first. The first allocation
// sized like the packet is the final, independently transferable buffer.
export class PyramidPlan {
  readonly strings: Map<string, number> = new Map();
  stringBytes: number = 0;
  copies: number = 0;
  readonly rows: Record<Table, number> = {
    strings: 0,
    entries: 0,
    summaries: 0,
    fragments: 0,
    portals: 0,
    points: 0,
    leaves: 0,
    grids: 0,
    objects: 0,
    attributes: 0,
    ports: 0,
    cells: 0,
    runs: 0,
    indexRef: REF_RECORDS,
    index: 0,
  };

  constructor(version: PyramidVersion, worldPackId: string, summary: InternalPyramidSummary) {
    for (const key of keys) {
      this.add(version[key]);
    }
    this.add(worldPackId);
    this.summary(summary);
  }

  add(value: string): void {
    if (!this.strings.has(value)) {
      this.strings.set(value, ++this.rows.strings);
      this.stringBytes += 4 + value.length * 2;
    }
  }

  private ports(ports: readonly Port[]) {
    this.rows.ports += ports.length;
    for (const port of ports) {
      this.add(port.id);
    }
  }

  object(row: PyramidObject): void {
    this.rows.objects++;
    this.add(row.id);
    this.add(row.containerId);
    this.add(row.fragmentId);
    if (row.landmarkKind !== undefined) {
      this.add(row.landmarkKind);
    }
    this.ports(row.ports);
    for (const name of Object.keys(row.attributes)) {
      this.rows.attributes++;
      this.add(name);
      const value = row.attributes[name];
      if (typeof value === 'string') {
        this.add(value);
      }
    }
  }

  summary({ fragment, parentId, portalLink, leaf, peak, cells }: InternalPyramidSummary): void {
    this.rows.entries++;
    this.rows.summaries++;
    this.rows.fragments++;
    if (parentId !== null) {
      this.add(parentId);
    }
    this.add(fragment.fragmentId);
    this.add(fragment.logicalContainerId);
    this.add(fragment.spatialHostId);
    if (fragment.ports) {
      this.ports(fragment.ports);
    }
    if (portalLink) {
      this.rows.portals++;
      this.rows.points += portalLink.points.length;
      this.add(portalLink.childId);
      this.add(portalLink.parentId);
    }
    if (leaf) {
      this.rows.leaves++;
      if (leaf.grid) {
        this.rows.grids++;
      }
      this.add(leaf.id);
    }
    if (peak) {
      this.object(peak);
    }
    this.grid(cells);
  }

  grid(cells: InternalPyramidSummary['cells']): void {
    this.rows.cells += cells.length;
    for (const { runs } of cells) {
      this.rows.runs += runs.length / 6;
      for (let i = 5; i < runs.length; i += 6) {
        this.copies += runs[i]!;
      }
    }
  }

  measure(
    version: PyramidVersion,
    leaves: number,
  ): { offsets: Record<Table, number>; byteLength: number; recordCount: number } {
    const { rows, copies, stringBytes } = this;
    rows.index = indexRecords(leaves);
    const offsets = { ...rows };
    let byteLength = DATA_START;
    let recordCount = 1 + tables.length + copies;
    for (const table of tables) {
      offsets[table] = align(byteLength);
      recordCount += rows[table];
      byteLength =
        offsets[table] +
        (table === 'strings' ? stringBytes : tableBytes(table, rows[table], version, leaves));
    }
    return { offsets, byteLength, recordCount };
  }
}
