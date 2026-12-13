import { check, isPlainObject } from '../guards.js';
import type { Port } from './model.js';
import { overviewByteLength, overviewLeafCount } from './overview-index.js';
import { treeLevelCount, treeNodeCount } from './packed-tree.js';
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

  /** Lower bound for unseen physical children. A fragment named p:X
   * needs an X too. Both can already be dictionary words, and p:X
   * can itself be another child's logical ID. */
  physicalNames(s: PyramidSummary, count: number): void {
    if (!count) {
      return;
    }
    let fragments = 0;
    let pairs = 0;
    for (const word of this.strings.keys()) {
      if (word.length <= 2 || !word.startsWith('p:')) {
        continue;
      }
      const id = word.slice(2);
      if (id !== s.id && id !== s.parentId && id !== s.peak?.id) {
        fragments++;
        pairs += Number(this.strings.has(id));
      }
    }
    const newFragments = Math.max(0, count - fragments);
    // Each new word completes at most two pairs, one at either end.
    const missing = Math.max(newFragments, Math.ceil((count - pairs) / 2));
    this.rows.strings += missing;
    this.stringBytes += 6 * missing + 4 * newFragments;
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

// Count records that must be repeated in the referenced part. A terminal
// with zero or one object is completely determined by its summary.
export function checkChildSize(child: PyramidEntry, worldPackId: string): void {
  const { ref, summary, childCount } = child;
  const plan = new PyramidPlan(ref.version, worldPackId, summary);
  const { rows } = plan;
  const { count, peak } = summary;
  const near = summary.cells[0]?.far === false;
  let leaves = overviewLeafCount([summary], []);
  // The peak occurs again in an exact row or one immediate child.
  if (peak) {
    plan.object(peak);
  }
  if (!childCount) {
    rows.objects += count - Number(!!peak);
    leaves += count;
    // Exact IDs are distinct and cannot name either known container.
    // They can reuse version keys, fragment IDs and other dictionary words.
    const usable =
      rows.strings - 1 - Number(summary.parentId !== null) - Number(plan.strings.has(''));
    const missing = Math.max(0, count - usable);
    rows.strings += missing;
    plan.stringBytes += 6 * missing;
  } else {
    rows.entries += childCount;
    rows.summaries += childCount;
    rows.fragments += childCount;
    if (childCount === 1) {
      // The coincident primary repeats the grid and shares one portal point.
      rows.portals++;
      rows.points++;
      plan.grid(summary.cells);
      plan.physicalNames(summary, 1);
      leaves *= 2;
    } else {
      const direct = summary.kind === 'direct' || !!summary.leaf;
      const nonempty = direct ? childCount : Number(!!peak);
      rows.objects += nonempty - Number(!!peak);
      rows.cells += nonempty;
      leaves += childCount + nonempty;
      if (near) {
        // Every contained grid is near too. Each object has one support,
        // and each nonempty grid needs at least one run to encode them.
        rows.runs += nonempty;
        plan.copies += count;
      } else if (count > childCount) {
        // At least one child has a member besides its peak.
        rows.runs++;
        plan.copies++;
      }
      let technical = childCount;
      if (!direct) {
        // A peak owned by this mixed primary must reappear in its own
        // direct block. Every other technical group needs two terminals.
        const ownBlock = peak?.containerId === summary.id || childCount > MAX_PRIMARY_CHILDREN;
        if (ownBlock) {
          plan.directLeaf(summary.id);
          if (peak?.containerId === summary.id && peak.spanU === 1 && peak.spanV === 1) {
            rows.grids++;
          }
        }
        const terminals = child.endTerminal - child.firstTerminal;
        const physical = Math.max(Number(ownBlock), 2 * childCount - terminals);
        rows.portals += physical;
        rows.points += 4 * physical;
        // An optional direct block can take one portal without a new primary.
        const canHaveBlock = summary.kind === 'primary' && (ownBlock || count > 1);
        plan.physicalNames(summary, physical - Number(canHaveBlock && physical > 0));
        technical = Number(ownBlock);
      }
      rows.ports += technical * (summary.fragment.ports?.length ?? 0);
    }
  }
  const { recordCount, byteLength } = plan.measure(ref.version, leaves);
  const bytes = ref.byteLength - byteLength;
  const records = ref.recordCount - recordCount;
  // An extra dictionary entry costs at least four bytes before alignment.
  // Only a near grid can count repeated supports without more table bytes.
  const padding = align(plan.stringBytes) - plan.stringBytes;
  const repeats = childCount > 1 && !near ? count : 0;
  check(
    !childCount && count <= 1
      ? records === 0 && bytes === 0
      : records >= 0 &&
          bytes >= 0 &&
          (bytes === 0 || records > 0 || rows.strings > plan.strings.size) &&
          bytes % (childCount > 1 ? 4 : 8) === 0 &&
          records <= repeats + (bytes + padding) / 4,
    'Invalid pyramid child reference size',
  );
}
