import { check, isPlainObject } from '../guards.js';
import type { Port } from './model.js';
import { overviewByteLength, overviewLeafCount } from './overview-index.js';
import { treeLevelCount, treeNodeCount } from './packed-tree.js';
import { gridFor } from './summary-grid.js';
import { MAX_PRIMARY_CHILDREN } from './summary-partition.js';
import type {
  PyramidEntry,
  PyramidLimits,
  PyramidObject,
  PyramidRef,
  PyramidSummary,
  PyramidVersion,
} from './pyramid.js';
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

/** Reject an impossible address even when the packet it names is still on the host. */
function checkPyramidRef(ref: PyramidRef, limits: PyramidLimits, root: boolean): void {
  checkBudget(ref, limits, root);
  const words = new Set(keys.map((key) => ref.version[key]));
  let dictionary = 0;
  for (const word of words) {
    dictionary += 4 + 2 * word.length;
  }
  // The logical ID and its "p:" fragment ID require two distinct strings.
  // Each part has an entry, summary, fragment and at least a leaf, object or child.
  const bytes =
    align(DATA_START) +
    align(Math.max(dictionary, 16)) +
    sections.entries +
    sections.summaries +
    sections.fragments +
    sections.leaves +
    align(refBytes(ref.version)) +
    overviewByteLength(1);
  const records = 1 + tables.length + Math.max(words.size, 2) + 4 + REF_RECORDS + indexRecords(1);
  // The final index ends in Uint32 references and has no trailing padding.
  check(
    ref.byteLength % 4 === 0 && ref.byteLength >= bytes && ref.recordCount >= records,
    'Invalid pyramid reference size',
  );
}

export function snapshotPyramidRef(
  value: PyramidRef,
  limits: PyramidLimits,
  root: boolean,
): PyramidRef {
  const { partId, byteLength, recordCount } = value;
  const version = snapshotPyramidVersion(value.version);
  uint32(partId, 'partId');
  uint32(byteLength, 'byteLength');
  uint32(recordCount, 'recordCount');
  const ref = { version, partId, byteLength, recordCount };
  checkPyramidRef(ref, limits, root);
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

  constructor(version: PyramidVersion, worldPackId: string, summary: PyramidSummary) {
    for (const key of keys) {
      this.add(version[key]);
    }
    this.add(worldPackId);
    this.summary(summary);
  }

  private add(value: string) {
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

  directLeaf(id: string): void {
    this.rows.leaves++;
    this.add('b:' + id);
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

  summary({ fragment, parentId, portalLink, leaf, peak, cells }: PyramidSummary): void {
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

  grid(cells: PyramidSummary['cells']): void {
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

// Child IDs are distinct, but can reuse dictionary words. A new string
// can complete two pairs if p:X is itself a logical ID.
function namesFit(
  s: PyramidSummary,
  plan: PyramidPlan,
  primaries: number,
  records: number,
  bytes: number,
  paidRecords: number,
): boolean {
  const { strings } = plan;
  if (!primaries || (records >= 2 * primaries && bytes - 4 * paidRecords >= 16 * primaries)) {
    return true;
  }
  const eligible = (id: string) =>
    id !== '' && id !== s.id && id !== s.parentId && id !== s.peak?.id;
  let fragments = 0;
  let pairs = 0;
  for (const word of strings.keys()) {
    if (word.startsWith('p:') && eligible(word.slice(2))) {
      fragments++;
      pairs += Number(strings.has(word.slice(2)));
    }
  }
  if (pairs >= primaries) {
    return true;
  }
  const newFragments = Math.max(0, primaries - fragments);
  const missing = Math.max(newFragments, Math.ceil((primaries - pairs) / 2));
  // Every additional record needs at least four bytes. Names also
  // need a code unit, and fragments need their two-unit prefix.
  const cost = 4 * Math.max(paidRecords, missing) + 2 * missing + 4 * newFragments;
  if (records < missing || bytes < cost) {
    return false;
  }
  if (records > 1) {
    return true;
  }
  // With only one word left, the other end of every missing pair is
  // already known. Its length determines the exact aligned cost.
  function completes(word: string) {
    if (
      strings.has(word) ||
      align(4 + 2 * word.length + plan.stringBytes) !== bytes + plan.stringBytes
    ) {
      return false;
    }
    const prefix = word.startsWith('p:') && eligible(word.slice(2)) && strings.has(word.slice(2));
    const base = eligible(word) && strings.has('p:' + word);
    return pairs + Number(prefix) + Number(base) >= primaries;
  }
  for (const word of strings.keys()) {
    if (
      (eligible(word) && completes('p:' + word)) ||
      (word.startsWith('p:') && completes(word.slice(2)))
    ) {
      return true;
    }
  }
  return false;
}

function fits(plan: PyramidPlan, child: PyramidEntry, leaves: number, primaries = 0): boolean {
  const { ref, summary, childCount } = child;
  const { recordCount, byteLength } = plan.measure(ref.version, leaves);
  const bytes = ref.byteLength - byteLength;
  const records = ref.recordCount - recordCount;
  if (!childCount && summary.count <= 1) {
    // All exact rows and names are already known.
    return records === 0 && bytes === 0;
  }
  // Only a near grid can count repeated supports without more table bytes.
  const repeats = childCount > 1 && summary.cells[0]?.far ? summary.count : 0;
  const paidRecords = Math.max(0, records - repeats);
  const room = bytes + align(plan.stringBytes) - plan.stringBytes;
  return (
    records >= 0 &&
    bytes >= 0 &&
    (bytes === 0 || records > 0 || plan.rows.strings > plan.strings.size) &&
    bytes % (childCount > 1 ? 4 : 8) === 0 &&
    4 * paidRecords <= room &&
    namesFit(summary, plan, primaries, records, room, paidRecords)
  );
}

// Each child has either its own crossing or a complete copy of its
// physical owner. Check both budgets for the same split (fanout <= 9).
function shelfFits(
  plan: PyramidPlan,
  child: PyramidEntry,
  leaves: number,
  direct: boolean,
): boolean {
  const { summary, childCount, firstTerminal, endTerminal } = child;
  const { rows } = plan;
  const { ports, portals, points } = rows;
  const terminals = endTerminal - firstTerminal;
  // A group contains at least two terminals. Small physical shelves
  // emit all of their primaries directly.
  const maxGroups =
    summary.kind === 'primary' && terminals <= MAX_PRIMARY_CHILDREN
      ? 0
      : Math.min(childCount - Number(direct), terminals - childCount);
  for (let groups = maxGroups; groups >= 0; groups--) {
    const crossings = childCount - groups;
    rows.ports = ports + (groups + Number(direct)) * (summary.fragment.ports?.length ?? 0);
    rows.portals = portals + crossings;
    rows.points = points + 4 * crossings;
    if (fits(plan, child, leaves, crossings - Number(direct))) {
      return true;
    }
  }
  rows.ports = ports;
  rows.portals = portals;
  rows.points = points;
  return false;
}

function childFits(child: PyramidEntry, worldPackId: string): boolean {
  const { ref, summary, childCount } = child;
  const plan = new PyramidPlan(ref.version, worldPackId, summary);
  const { rows } = plan;
  const { count, peak, fragment, bounds, cells } = summary;
  let leaves = overviewLeafCount([summary], []);
  // The peak occurs again in an exact row or one immediate child.
  if (peak) {
    plan.object(peak);
  }
  if (!childCount) {
    rows.objects += count - Number(!!peak);
    const usable =
      rows.strings - 1 - Number(summary.parentId !== null) - Number(plan.strings.has(''));
    const missing = Math.max(0, count - usable);
    rows.strings += missing;
    plan.stringBytes += 6 * missing;
    return fits(plan, child, leaves + count);
  }

  rows.entries += childCount;
  rows.summaries += childCount;
  rows.fragments += childCount;
  if (childCount === 1) {
    // A coincident primary repeats the grid and shares one portal point.
    rows.portals++;
    rows.points++;
    plan.grid(cells);
    return fits(plan, child, 2 * leaves, 1);
  }

  const split = summary.kind === 'direct' || !!summary.leaf;
  const nonempty = split ? childCount : Number(!!peak);
  rows.objects += nonempty - Number(!!peak);
  leaves += childCount;
  if (peak) {
    // A contained grid cannot have a larger step. Every occupied unit
    // needs coverage, and each center needs an indexed cell.
    const { step, far } = gridFor(fragment, bounds, count, false);
    const capacity = step * step;
    const footprint = Math.ceil(peak.spanU / step) * Math.ceil(peak.spanV / step);
    rows.cells += Math.max(footprint + nonempty - 1, Math.ceil(summary.occupiedArea / capacity));
    const indexed = Math.max(nonempty, Math.ceil(count / capacity));
    leaves += indexed;
    if (!far) {
      // One run is confined to a single row of an indexed cell. Adjacent
      // objects have at least one free unit between them.
      rows.runs += Math.max(indexed, Math.ceil(count / Math.ceil(step / 2)));
      plan.copies += count;
    } else if (count > childCount) {
      rows.runs++;
      plan.copies++;
    }
  }
  if (split) {
    rows.ports += childCount * (fragment.ports?.length ?? 0);
    return fits(plan, child, leaves);
  }
  const ownPeak = peak?.containerId === summary.id;
  if (!ownPeak && childCount <= MAX_PRIMARY_CHILDREN && shelfFits(plan, child, leaves, false)) {
    return true;
  }
  // A mixed shelf has one additional inset leaf. A peak in a different
  // primary requires a separate nonempty branch.
  if (summary.kind !== 'primary' || !peak || (!ownPeak && count < 2)) {
    return false;
  }
  plan.directLeaf(summary.id);
  if (!ownPeak) {
    rows.objects++;
  } else if (peak.spanU === 1 && peak.spanV === 1) {
    rows.grids++;
  }
  return shelfFits(plan, child, leaves, true);
}

export function checkChildSize(child: PyramidEntry, worldPackId: string): void {
  check(childFits(child, worldPackId), 'Invalid pyramid child reference size');
}
