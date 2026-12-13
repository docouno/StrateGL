import { check, isPlainObject } from '../guards.js';
import type { Port } from './model.js';
import { overviewByteLength, overviewLeafCount } from './overview-index.js';
import { treeLevelCount, treeNodeCount } from './packed-tree.js';
import { FAR_GRID_SIDE, NEAR_GRID_STEP, gridFor } from './summary-grid.js';
import { MAX_PRIMARY_CHILDREN, MAX_ROWS } from './summary-partition.js';
import type {
  PyramidEntry,
  PyramidLimits,
  PyramidObject,
  PyramidPart,
  PyramidRef,
  PyramidSummary,
  PyramidVersion,
} from './pyramid.js';
import { checkId, uint32 } from './validation.js';

export const MAGIC = 0x50594c53;
export const FORMAT = 1;
export const HEADER = 56;
export const DIRECTORY_ROW = 12;

// One fixed row per reference describes the actual child directory.
// Entry, summary, fragment and child-size counts follow from fanout.
// Index nodes and levels follow from the leaf count.
export const countedTables = [
  'strings',
  'portals',
  'points',
  'leaves',
  'grids',
  'objects',
  'attributes',
  'ports',
  'cells',
  'runs',
] as const;
export type PartSize = Record<
  (typeof countedTables)[number] | 'stringBytes' | 'copies' | 'indexLeaves',
  number
>;
export const sizeFields: readonly (keyof PartSize)[] = [
  ...countedTables,
  'stringBytes',
  'copies',
  'indexLeaves',
];
export interface StoredEntry extends PyramidEntry {
  readonly size: PartSize;
}
export interface StoredPart extends PyramidPart {
  readonly size: PartSize;
  readonly children: readonly StoredEntry[];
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
  sizes: 52,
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
    sizes: 0,
    index: 0,
  };

  constructor(version: PyramidVersion, worldPackId: string, summary: PyramidSummary) {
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

  size(indexLeaves: number): PartSize {
    const size = {} as PartSize;
    for (const table of countedTables) {
      size[table] = this.rows[table];
    }
    size.stringBytes = this.stringBytes;
    size.copies = this.copies;
    size.indexLeaves = indexLeaves;
    return size;
  }

  measure(
    version: PyramidVersion,
    leaves: number,
  ): { offsets: Record<Table, number>; byteLength: number; recordCount: number } {
    const { rows, copies, stringBytes } = this;
    rows.sizes = rows.entries - 1;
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

// A terminal repeats its grid verbatim. Each object still needs a distinct
// ID, but unseen attributes and ports may introduce additional words.
function terminalFits(
  { size, summary }: StoredEntry,
  plan: PyramidPlan,
  ownLeaves: number,
): boolean {
  const { count, parentId, peak } = summary;
  const { rows, strings } = plan;
  rows.objects += count - Number(!!peak);
  const known = plan.size(ownLeaves + count);
  if (count <= 1) {
    return samePyramidValue(size, known);
  }
  const usable = strings.size - 1 - Number(parentId !== null) - Number(strings.has(''));
  if (size.strings - strings.size < count - usable) {
    return false;
  }
  for (const field of sizeFields) {
    if (
      field !== 'ports' &&
      field !== 'attributes' &&
      field !== 'strings' &&
      field !== 'stringBytes' &&
      size[field] !== known[field]
    ) {
      return false;
    }
  }
  return true;
}

function expansionFits(
  child: StoredEntry,
  plan: PyramidPlan,
  ownLeaves: number,
  internal: number | undefined,
): boolean {
  const { summary, childCount: n, size, firstTerminal, endTerminal } = child;
  const { fragment, bounds, count, peak, cells } = summary;
  const { rows } = plan;
  rows.entries += n;
  rows.summaries += n;
  rows.fragments += n;

  // A new physical boundary has a portal. A technical group repeats its
  // owner's ports and contains at least two terminals. A split leaf only
  // has direct children, each with a copy of the owner's fragment.
  const split = summary.kind === 'direct' || !!summary.leaf;
  const terminals = endTerminal - firstTerminal;
  const crossings = size.portals - rows.portals;
  const groups = n - crossings;
  const maxGroups =
    summary.kind === 'primary' && terminals <= MAX_PRIMARY_CHILDREN ? 0 : terminals - n;
  const ownPeak = peak?.containerId === summary.id;
  const direct = !split && (ownPeak || n > MAX_PRIMARY_CHILDREN);
  const leaves = size.leaves - rows.leaves;
  const grids = size.grids - rows.grids;
  const capacity = internal ?? 0xffffffff - child.ref.partId - terminals;
  const onlyDirect = split || leaves === n;
  if (
    groups < 0 ||
    (split ? crossings !== 0 : groups > maxGroups) ||
    size.points !== rows.points + crossings * (n === 1 ? 1 : 4) ||
    leaves > crossings ||
    grids > leaves ||
    (direct && !leaves) ||
    // Outside a split, each immediate terminal is a physical leaf.
    (!split && n - leaves > capacity) ||
    // Each further split adds one to three terminals on a direct branch.
    // A primary can also have one coincident child and add no terminals.
    terminals - n > capacity * (onlyDirect ? 3 : MAX_PRIMARY_CHILDREN) ||
    (onlyDirect && internal !== undefined && internal > terminals - n) ||
    (leaves === n && count <= MAX_ROWS && terminals > n)
  ) {
    return false;
  }
  rows.ports += (groups + Number(direct)) * (fragment.ports?.length ?? 0);
  if (direct) {
    plan.add('b:' + summary.id);
  }

  // The number of extra peaks gives the exact number of nonempty branches.
  const nonempty = size.objects - Number(!!peak);
  const minimum = split ? n : Number(!!peak) + Number(direct && !ownPeak);
  const added = size.cells - rows.cells;
  const indexed = size.indexLeaves - ownLeaves - n;
  // Each non-unit footprint spends at least one extra area unit. Only
  // those footprints can occupy a leaf without a grid or span several cells.
  const extraArea = summary.occupiedArea - count;
  if (
    nonempty < minimum ||
    nonempty > Math.min(n, count) ||
    count > (terminals - (n - nonempty)) * MAX_ROWS ||
    grids < leaves - (n - nonempty) - extraArea ||
    (!grids && (leaves === n || (direct && ownPeak)) && peak?.spanU === 1 && peak.spanV === 1) ||
    added > nonempty * FAR_GRID_SIDE ** 2 ||
    added - indexed > extraArea ||
    indexed < nonempty ||
    indexed > added
  ) {
    return false;
  }
  if (n === 1 || !peak) {
    plan.grid(cells);
    return (
      size.cells === rows.cells &&
      size.runs === rows.runs &&
      size.copies === plan.copies &&
      indexed === ownLeaves - 1
    );
  }

  // A contained grid cannot have a larger step. Far cells each need an
  // index leaf. Near cells own every center exactly once in their runs.
  const { step, far } = gridFor(fragment, bounds, count, false);
  const footprint = Math.ceil(peak.spanU / step) * Math.ceil(peak.spanV / step);
  const large = Math.max(peak.spanU, peak.spanV) > NEAR_GRID_STEP * FAR_GRID_SIDE;
  const runs = size.runs - rows.runs;
  const copies = size.copies - plan.copies;
  return (
    added >= footprint + nonempty - 1 &&
    added * step * step >= summary.occupiedArea &&
    (!large || indexed >= footprint + nonempty - 1) &&
    // Only peak contacts can leave an indexed cell without a run.
    // Each remaining center needs space in a near row or a clipped far cell.
    runs >= indexed - nonempty - extraArea &&
    runs * Math.ceil(step / 2) ** 2 >= count - nonempty &&
    copies >= runs &&
    copies <= runs * (NEAR_GRID_STEP / 2) &&
    copies <= count + 4 * added &&
    copies - runs <= nonempty * MAX_ROWS &&
    (far || (copies === count && runs >= indexed && runs * Math.ceil(step / 2) >= count))
  );
}

// A primary needs both X and p:X. IDs, version strings and attributes may
// already supply either word, including names that themselves start with p:.
function dictionaryFits({ size, summary, childCount }: StoredEntry, plan: PyramidPlan): boolean {
  const { rows, strings } = plan;
  const words = size.strings - strings.size;
  const bytes = size.stringBytes - plan.stringBytes;
  const attributes = size.attributes - rows.attributes;
  const ports = size.ports - rows.ports;
  const objects = size.objects - 2 * Number(!!summary.peak);
  const crossings = size.portals - rows.portals;
  // An unseen object can add its ID, landmark kind and (below another
  // boundary) its owner's two names. Each extra attribute adds at most two.
  if (
    (!objects && (attributes || (!crossings && ports))) ||
    words > 2 * crossings + (childCount ? 4 : 2) * objects + ports + 2 * attributes ||
    bytes % 2 !== 0 ||
    (!words && bytes)
  ) {
    return false;
  }

  // A mixed shelf can spend one crossing on a direct block instead.
  const mixed =
    summary.kind === 'primary' &&
    childCount > 1 &&
    size.leaves > rows.leaves &&
    (objects > 0 || summary.peak?.containerId === summary.id);
  const primaries = crossings - Number(mixed);
  if (!mixed && !objects && !attributes && !ports && words === 2 * primaries) {
    // With two fresh words per primary, every length is encoded twice.
    return bytes >= 16 * primaries && bytes % 4 === 0;
  }
  let fragments = primaries;
  if (primaries > 0) {
    let pairs = 0;
    let completesPair = false;
    let shortest = Infinity;
    let ties = 0;
    function candidate(length: number) {
      completesPair ||= bytes === 4 + 2 * length;
      if (length < shortest) {
        shortest = length;
        ties = 0;
      }
      ties += Number(length === shortest);
    }
    const available = (id: string) =>
      id && id !== summary.id && id !== summary.parentId && id !== summary.peak?.id;
    for (const word of strings.keys()) {
      if (available(word) && !strings.has('p:' + word)) {
        candidate(word.length + 2);
      }
      if (word.startsWith('p:') && available(word.slice(2))) {
        fragments--;
        if (strings.has(word.slice(2))) {
          pairs++;
        } else {
          candidate(word.length - 2);
        }
      }
    }
    // A new word can be both a fragment and the next logical name. If
    // a single word is missing, its length must complete a known pair.
    if (
      pairs + 2 * words < primaries ||
      (pairs < primaries && words === 1 && !completesPair) ||
      (pairs < primaries &&
        words === fragments &&
        bytes < (4 + 2 * shortest) * words + 2 * Math.max(0, words - ties))
    ) {
      return false;
    }
  }
  // Only an attribute value can be empty. Every new fragment needs its
  // two-code-unit prefix in addition to the nonempty logical name.
  fragments = Math.max(0, fragments);
  const empty = attributes > 0 && !strings.has('') && words > fragments;
  return words >= fragments && bytes >= 6 * words + 4 * fragments - 2 * Number(empty);
}

// Price the complete declared layout with the writer's accounting rules.
// Unseen contents remain with the host. Check the actual counts again when
// the packet arrives, including changes that preserve both totals.
export function checkChildSize(
  child: StoredEntry,
  worldPackId: string,
  internal: number | undefined,
): void {
  const { ref, summary, childCount, size } = child;
  const plan = new PyramidPlan(ref.version, worldPackId, summary);
  const ownLeaves = overviewLeafCount([summary], []);
  if (summary.peak) {
    plan.object(summary.peak);
  }
  const message = 'Invalid pyramid child reference size';
  check(
    childCount
      ? expansionFits(child, plan, ownLeaves, internal)
      : terminalFits(child, plan, ownLeaves),
    message,
  );

  check(dictionaryFits(child, plan), message);
  for (const table of countedTables) {
    check(size[table] >= plan.rows[table], message);
    plan.rows[table] = size[table];
  }
  plan.stringBytes = size.stringBytes;
  plan.copies = size.copies;
  const measured = plan.measure(ref.version, size.indexLeaves);
  check(
    measured.byteLength === ref.byteLength && measured.recordCount === ref.recordCount,
    message,
  );
}
