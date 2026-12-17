import { check } from '../guards.js';
import { checkAttribute } from './attributes.js';
import { checkLabelText } from './label-value.js';
import type { Attributes, LayoutLeaf, Point, PortalLink, Port, Scalar } from './model.js';
import { overviewViews, validateOverviewIndex } from './overview-index.js';
import type { PyramidLabel, PyramidObject, PyramidRef } from './pyramid.js';
import {
  align,
  checkPyramidRef,
  DATA_START,
  DIRECTORY_ROW,
  FORMAT,
  HEADER,
  indexRecords,
  keys,
  kinds,
  MAGIC,
  REF_RECORDS,
  sections,
  sides,
  tableBytes,
  tables,
  type InternalPyramidEntry,
  type InternalPyramidPart,
  type InternalPyramidSummary,
  type Table,
} from './pyramid-format.js';
import { NO_LABELS, visitLabelOwners } from './pyramid-labels.js';
import { F64_LO_WORD } from './round-bounds.js';
import type { Bounds, PackedFragment } from './snapshot.js';
import type { SummaryCell } from './summary-grid.js';
import { checkId } from './validation.js';

interface Range {
  offset: number;
  byteLength: number;
  count: number;
  cursor: number;
}

const freeze = Object.freeze;

/** Variable-length strings are measured in JS code units, including lone surrogates. */
function readString(data: DataView, at: number, end: number): string {
  check(at + 4 <= end, 'Missing pyramid string length');
  const units = data.getUint32(at, true);
  check(at + 4 + units * 2 <= end, 'Pyramid string exceeds section');
  let result = '';
  for (let i = 0; i < units; i += 4096) {
    const chunk = new Uint16Array(data.buffer, at + 4 + i * 2, Math.min(4096, units - i));
    result += String.fromCharCode(...chunk);
  }
  return result;
}

class Reader {
  readonly ranges = {} as Record<Table, Range>;
  readonly strings: string[] = [];
  readonly used = new Set<number>();
  readonly data: DataView<ArrayBuffer>;

  constructor(
    buffer: ArrayBuffer,
    readonly ref: PyramidRef,
  ) {
    this.data = new DataView(buffer);
    check(F64_LO_WORD === 0, 'Pyramid indexes require little-endian arrays');
    check(
      ref.byteLength >= DATA_START &&
        this.u(0) === MAGIC &&
        this.u(4) === FORMAT &&
        this.u(8) === ref.byteLength &&
        this.u(12) === ref.recordCount &&
        this.u(16) === tables.length &&
        this.u(20) === ref.partId,
      'Invalid pyramid header or part address',
    );
    this.directory();
    this.dictionary();
    for (let i = 0; i < keys.length; i++) {
      check(this.id(24 + 4 * i) === ref.version[keys[i]!], 'Pyramid version mismatch');
    }
    this.indexIdentity();
  }

  u(at: number) {
    return this.data.getUint32(at, true);
  }
  f(at: number) {
    const value = this.data.getFloat64(at, true);
    check(Number.isFinite(value), 'Nonfinite pyramid field');
    return value;
  }
  flag(at: number) {
    const n = this.u(at);
    check(n <= 1, 'Invalid pyramid flag');
    return n === 1;
  }
  reserved(at: number) {
    check(this.u(at) === 0, 'Nonzero pyramid padding');
  }

  directory() {
    const leaves = this.u(52);
    let at = HEADER;
    let end = DATA_START;
    let records = 1 + tables.length;
    for (const table of tables) {
      const offset = this.u(at);
      const byteLength = this.u(at + 4);
      const count = this.u(at + 8);
      at += DIRECTORY_ROW;
      check(
        offset === align(end) && offset + byteLength <= this.ref.byteLength,
        'Invalid pyramid section range',
      );
      while (end < offset) {
        check(this.data.getUint8(end++) === 0, 'Nonzero pyramid padding');
      }
      end = offset + byteLength;
      records += count;
      if (table === 'strings') {
        check(count * 4 <= byteLength, 'Invalid pyramid string count');
      } else if (table === 'runs') {
        check(
          byteLength % sections.runs === 0 && count >= byteLength / sections.runs,
          'Invalid pyramid run count',
        );
      } else {
        check(
          tableBytes(table, count, this.ref.version, leaves) === byteLength,
          'Invalid pyramid section size',
        );
      }
      this.ranges[table] = { offset, byteLength, count, cursor: offset };
    }
    const { entries, summaries, fragments, objects, cells, runs, labels, indexRef, index } =
      this.ranges;
    const exact = this.u(48);
    check(
      end === this.ref.byteLength &&
        records === this.ref.recordCount &&
        entries.count > 0 &&
        entries.count <= 10 &&
        summaries.count === entries.count &&
        fragments.count === entries.count &&
        exact <= 256 &&
        (entries.count === 1 || exact === 0) &&
        labels.count <= entries.count + exact &&
        objects.count <= exact + entries.count &&
        cells.count <= 256 * entries.count &&
        indexRef.count === REF_RECORDS &&
        index.count === indexRecords(leaves),
      'Invalid pyramid record counts or trailing bytes',
    );
    let total = runs.byteLength / sections.runs;
    for (let i = runs.offset; i < runs.offset + runs.byteLength; i += sections.runs) {
      const copies = this.f(i + 40);
      check(Number.isInteger(copies) && copies >= 1 && copies <= 256, 'Invalid pyramid run length');
      total += copies;
    }
    check(total === runs.count, 'Inconsistent expanded pyramid run count');
  }

  dictionary() {
    const { offset, byteLength, count } = this.ranges.strings;
    const end = offset + byteLength;
    const unique = new Set<string>();
    let at = offset;
    for (let i = 0; i < count; i++) {
      const value = readString(this.data, at, end);
      unique.add(value);
      this.strings.push(value);
      at += 4 + 2 * value.length;
    }
    check(at === end && unique.size === count, 'Invalid pyramid dictionary');
  }

  indexIdentity() {
    const { offset, byteLength } = this.ranges.indexRef;
    const end = offset + byteLength;
    let at = offset;
    for (const key of keys) {
      const value = readString(this.data, at, end - 12);
      check(value === this.ref.version[key], 'Pyramid index version mismatch');
      at += 4 + value.length * 2;
    }
    check(
      at + 12 === end &&
        this.u(at) === this.ref.partId &&
        this.u(at + 4) === this.ref.byteLength &&
        this.u(at + 8) === this.ref.recordCount,
      'Pyramid index address mismatch',
    );
  }

  string(index: number) {
    check(
      Number.isInteger(index) && index >= 1 && index <= this.strings.length,
      'Invalid pyramid string reference',
    );
    this.used.add(index);
    return this.strings[index - 1]!;
  }
  id(at: number) {
    const value = this.string(this.u(at));
    checkId(value, 'pyramid identifier');
    return value;
  }

  // Variable children use consecutive rows. No local reference can alias a
  // previous record, jump into the next table or hide unaccounted tail rows.
  take(table: Table, count = 1) {
    const range = this.ranges[table];
    const start = range.cursor;
    range.cursor += count * sections[table];
    check(range.cursor <= range.offset + range.byteLength, 'Pyramid row exceeds section');
    return start;
  }

  position(at: number, anchor = 0) {
    const local = this.f(at);
    const world = anchor + local;
    check(
      Number.isSafeInteger(local) && Number.isSafeInteger(world) && world - anchor === local,
      'Invalid relative pyramid coordinate',
    );
    return world;
  }
  point(at: number): Point {
    return freeze({ u: this.f(at), v: this.f(at + 8) });
  }
  bounds(at: number, origin: Point): Bounds {
    return freeze({
      minU: this.position(at, origin.u),
      minV: this.position(at + 8, origin.v),
      minZ: 0,
      maxU: this.position(at + 16, origin.u),
      maxV: this.position(at + 24, origin.v),
      maxHeightZ: this.f(at + 32),
    });
  }

  ports(count: number): readonly Port[] {
    let at = this.take('ports', count);
    const ports: Port[] = [];
    for (let i = 0; i < count; i++, at += sections.ports) {
      const side = sides[this.u(at + 4)];
      check(side !== undefined, 'Invalid pyramid port side');
      ports.push(
        freeze({
          id: this.id(at),
          side,
          u: this.f(at + 8),
          v: this.f(at + 16),
          z: this.f(at + 24),
        }),
      );
    }
    return freeze(ports);
  }

  attributes(count: number): Attributes {
    let at = this.take('attributes', count);
    const fields: [string, Scalar][] = [];
    for (let i = 0; i < count; i++, at += sections.attributes) {
      const key = this.id(at);
      const tag = this.u(at + 4);
      const raw = this.f(at + 8);
      check(
        tag <= 2 && (tag !== 0 || Object.is(raw, 0) || raw === 1),
        'Invalid pyramid attribute encoding',
      );
      const value = tag === 0 ? raw === 1 : tag === 1 ? raw : this.string(raw);
      checkAttribute(key, value);
      fields.push([key, value]);
    }
    const attributes = Object.fromEntries(fields);
    check(Object.keys(attributes).length === count, 'Duplicate pyramid attribute');
    return freeze(attributes);
  }

  object(): PyramidObject {
    const at = this.take('objects');
    this.reserved(at + 28);
    const origin = this.point(at + 32);
    return freeze({
      id: this.id(at),
      containerId: this.id(at + 4),
      fragmentId: this.id(at + 8),
      ...(this.u(at + 12) ? { landmarkKind: this.id(at + 12) } : {}),
      rank: this.u(at + 16),
      ports: this.ports(this.u(at + 20)),
      attributes: this.attributes(this.u(at + 24)),
      origin,
      u: this.position(at + 48, origin.u),
      v: this.position(at + 56, origin.v),
      spanU: this.f(at + 64),
      spanV: this.f(at + 72),
      heightEnvelope: this.f(at + 80),
      height: this.f(at + 88),
    });
  }

  cell(origin: Point): SummaryCell {
    const at = this.take('cells');
    this.reserved(at + 20);
    const length = this.u(at + 12);
    const runs = new Float64Array(this.data.buffer, this.take('runs', length), length * 6);
    for (const n of runs) {
      check(Number.isFinite(n), 'Nonfinite pyramid run');
    }
    return freeze({
      count: this.u(at),
      blockCount: this.u(at + 4),
      peakOffset: this.u(at + 8) - 1,
      runs,
      far: this.flag(at + 16),
      u: this.f(at + 24),
      v: this.f(at + 32),
      spanU: this.f(at + 40),
      spanV: this.f(at + 48),
      bounds: this.bounds(at + 56, origin),
      occupiedArea: this.f(at + 96),
      density: this.f(at + 104),
      heightSum: this.f(at + 112),
      meanHeight: this.f(at + 120),
      maxHeight: this.f(at + 128),
      blockHeight: this.f(at + 136),
    });
  }

  fragment(origin: Point | null): PackedFragment {
    const at = this.take('fragments');
    const portCount = this.u(at + 12);
    const u = this.position(at + 16, origin?.u);
    const v = this.position(at + 24, origin?.v);
    const spanU = this.f(at + 32);
    const spanV = this.f(at + 40);
    return freeze({
      fragmentId: this.id(at),
      logicalContainerId: this.id(at + 4),
      spatialHostId: this.id(at + 8),
      role: 'primary',
      u,
      v,
      spanU,
      spanV,
      ...(portCount ? { ports: this.ports(portCount - 1) } : {}),
      bounds: freeze({
        minU: u,
        minV: v,
        minZ: 0,
        maxU: u + spanU,
        maxV: v + spanV,
        maxHeightZ: this.f(at + 48),
      }),
    });
  }

  leaf(fragment: PackedFragment): LayoutLeaf {
    const at = this.take('leaves');
    const u = this.position(at + 8, fragment.u);
    const v = this.position(at + 16, fragment.v);
    let grid: LayoutLeaf['grid'] = null;
    if (this.flag(at + 4)) {
      const g = this.take('grids');
      this.reserved(g + 12);
      grid = freeze({
        columns: this.u(g),
        rows: this.u(g + 4),
        occupied: this.u(g + 8),
        u: this.position(g + 16, u),
        v: this.position(g + 24, v),
      });
    }
    return freeze({
      id: this.id(at),
      logicalContainerId: fragment.logicalContainerId,
      u,
      v,
      spanU: this.f(at + 24),
      spanV: this.f(at + 32),
      grid,
    });
  }

  summary(): InternalPyramidSummary {
    const at = this.take('summaries');
    const kind = kinds[this.u(at)];
    const count = this.u(at + 20);
    check(kind !== undefined && count <= 256, 'Invalid pyramid summary');
    let parentOrigin: Point | null = null;
    let portalLink: PortalLink | null = null;
    if (this.flag(at + 28)) {
      const p = this.take('portals');
      this.reserved(p + 12);
      parentOrigin = this.point(p + 16);
      const length = this.u(p + 8);
      check(length >= 1, 'Invalid pyramid portal');
      const points: Point[] = [];
      for (let i = 0; i < length; i++) {
        points.push(this.point(this.take('points')));
      }
      portalLink = freeze({
        childId: this.id(p),
        parentId: this.id(p + 4),
        points: freeze(points),
      });
    }
    const fragment = this.fragment(parentOrigin);
    const cells: SummaryCell[] = [];
    for (let i = 0; i < count; i++) {
      cells.push(this.cell(fragment));
    }
    return freeze({
      id: fragment.logicalContainerId,
      kind,
      fragment,
      parentOrigin,
      portalLink,
      cells: freeze(cells),
      level: this.u(at + 4),
      tileU: this.u(at + 8),
      tileV: this.u(at + 12),
      count: this.u(at + 16),
      peak: this.flag(at + 24) ? this.object() : null,
      leaf: this.flag(at + 32) ? this.leaf(fragment) : null,
      parentId: this.u(at + 36) ? this.id(at + 36) : null,
      extent: this.f(at + 40),
      occupiedArea: this.f(at + 48),
      density: this.f(at + 56),
      heightSum: this.f(at + 64),
      meanHeight: this.f(at + 72),
      bounds: this.bounds(at + 80, fragment),
    });
  }

  labels(part: Omit<InternalPyramidPart, 'index' | 'labels'>): readonly PyramidLabel[] {
    const range = this.ranges.labels;
    if (!range.count) {
      return NO_LABELS;
    }
    const labels: PyramidLabel[] = [];
    const checked = new Set<number>();
    // Both streams are strictly increasing. A duplicate, inversion, technical
    // entry or out-of-range address leaves at least one unmatched record.
    visitLabelOwners(part, (id, kind, address) => {
      if (labels.length === range.count || this.u(range.cursor) !== address) {
        return;
      }
      check(address !== 0 || part.ref.partId === 0, 'Invalid pyramid label address');
      const at = this.take('labels');
      const index = this.u(at + 4);
      const text = this.string(index);
      if (!checked.has(index)) {
        checkLabelText(text);
        checked.add(index);
      }
      labels.push(freeze({ id, kind, text, priority: this.f(at + 8) }));
    });
    check(labels.length === range.count, 'Invalid pyramid label address or order');
    return freeze(labels);
  }

  entry(self: boolean): InternalPyramidEntry {
    const at = this.take('entries');
    const ref = freeze({
      version: this.ref.version,
      partId: this.u(at),
      byteLength: this.u(at + 4),
      recordCount: this.u(at + 8),
    });
    if (!self) {
      // Child byte/record limits are enforced when opening that child.
      checkPyramidRef(ref);
    }
    const parentPartId = this.flag(at + 16) ? this.u(at + 12) : null;
    if (parentPartId === null) {
      this.reserved(at + 12);
    }
    return freeze({
      ref,
      parentPartId,
      firstTerminal: this.u(at + 20),
      endTerminal: this.u(at + 24),
      childCount: this.u(at + 28),
      summary: this.summary(),
    });
  }
}

export function decodePyramidPart(buffer: ArrayBuffer, ref: PyramidRef): InternalPyramidPart {
  const reader = new Reader(buffer, ref);
  const worldPackId = reader.id(44);
  const entry = reader.entry(true);
  check(
    entry.ref.partId === ref.partId &&
      entry.ref.byteLength === ref.byteLength &&
      entry.ref.recordCount === ref.recordCount,
    'Pyramid record address mismatch',
  );
  const children: InternalPyramidEntry[] = [];
  const regions = [entry.summary];
  for (let i = 1; i < reader.ranges.entries.count; i++) {
    const child = reader.entry(false);
    children.push(child);
    regions.push(child.summary);
  }
  const objects: PyramidObject[] = [];
  for (let i = 0; i < reader.u(48); i++) {
    objects.push(reader.object());
  }
  const part = { ...entry, worldPackId, children: freeze(children), objects: freeze(objects) };
  const labels = reader.labels(part);
  for (const table of tables) {
    if (sections[table] === 0) {
      continue;
    }
    const { offset, byteLength, cursor } = reader.ranges[table];
    check(cursor === offset + byteLength, 'Unused pyramid rows');
  }
  check(reader.used.size === reader.strings.length, 'Unused pyramid strings');
  const range = reader.ranges.index;
  const index = {
    ...overviewViews(buffer, range.offset, reader.u(52)),
    version: ref.version,
    partId: ref.partId,
  };
  validateOverviewIndex(index, regions, objects, range);
  return freeze({
    ...part,
    labels,
    index: freeze(index),
  });
}
