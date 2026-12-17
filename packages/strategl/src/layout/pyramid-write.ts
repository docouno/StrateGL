import { check } from '../guards.js';
import type { Point, Port } from './model.js';
import { fillOverviewIndex, overviewLeafCount, overviewViews } from './overview-index.js';
import type { PyramidLimits, PyramidObject, PyramidRef, PyramidVersion } from './pyramid.js';
import {
  align,
  checkBudget,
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
import { visitPyramidLabels } from './pyramid-labels.js';
import { F64_LO_WORD } from './round-bounds.js';
import type { Bounds } from './snapshot.js';
import type { SummaryCell } from './summary-grid.js';
import { uint32 } from './validation.js';

type Part = Omit<InternalPyramidPart, 'ref' | 'index'>;

// Count all variable rows and UTF-16 code units first. The first allocation
// sized like the packet is the final, independently transferable buffer.
class PyramidPlan {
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
    labels: 0,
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

class Writer {
  readonly data: DataView<ArrayBuffer>;
  readonly buffer: ArrayBuffer;
  readonly ref: PyramidRef;
  readonly cursor: Record<Table, number>;

  constructor(
    readonly plan: PyramidPlan,
    version: PyramidVersion,
    partId: number,
    limits: PyramidLimits,
    root: boolean,
    leaves: number,
  ) {
    const { rows, copies, stringBytes } = plan;
    const { offsets, byteLength, recordCount } = plan.measure(version, leaves);
    this.cursor = offsets;
    this.ref = Object.freeze({ version, partId, byteLength, recordCount });
    checkBudget(this.ref, limits, root);
    this.buffer = new ArrayBuffer(byteLength);
    this.data = new DataView(this.buffer);
    let at = HEADER;
    for (const table of tables) {
      this.u(at, offsets[table]);
      this.u(
        at + 4,
        table === 'strings' ? stringBytes : tableBytes(table, rows[table], version, leaves),
      );
      this.u(at + 8, rows[table] + (table === 'runs' ? copies : 0));
      at += DIRECTORY_ROW;
    }
  }

  u(at: number, n: number) {
    this.data.setUint32(at, uint32(n, 'pyramid field'), true);
  }
  f(at: number, n: number) {
    check(Number.isFinite(n), 'Nonfinite pyramid field');
    this.data.setFloat64(at, n, true);
  }
  text(at: number, value: string) {
    this.u(at, value.length);
    for (let i = 0; i < value.length; i++) {
      this.data.setUint16(at + 4 + 2 * i, value.charCodeAt(i), true);
    }
    return at + 4 + value.length * 2;
  }
  id(at: number, value: string | null | undefined) {
    this.u(at, value === null || value === undefined ? 0 : this.plan.strings.get(value)!);
  }

  header(worldPackId: string, objects: number, leaves: number) {
    const { partId, byteLength, recordCount, version } = this.ref;
    this.u(0, MAGIC);
    this.u(4, FORMAT);
    this.u(8, byteLength);
    this.u(12, recordCount);
    this.u(16, tables.length);
    this.u(20, partId);
    for (let i = 0; i < keys.length; i++) {
      this.id(24 + 4 * i, version[keys[i]!]);
    }
    this.id(44, worldPackId);
    this.u(48, objects);
    this.u(52, leaves);
    let at = this.cursor.strings;
    for (const value of this.plan.strings.keys()) {
      at = this.text(at, value);
    }
    // The index has its own literal identity, independent of dictionary offsets.
    at = this.cursor.indexRef;
    for (const key of keys) {
      at = this.text(at, version[key]);
    }
    this.u(at, partId);
    this.u(at + 4, byteLength);
    this.u(at + 8, recordCount);
  }

  point(at: number, p: Point, origin?: Point) {
    this.f(at, p.u - (origin?.u ?? 0));
    this.f(at + 8, p.v - (origin?.v ?? 0));
  }
  bounds(at: number, b: Bounds, origin: Point) {
    this.f(at, b.minU - origin.u);
    this.f(at + 8, b.minV - origin.v);
    this.f(at + 16, b.maxU - origin.u);
    this.f(at + 24, b.maxV - origin.v);
    this.f(at + 32, b.maxHeightZ);
  }

  ports(ports: readonly Port[]) {
    for (const port of ports) {
      const at = this.cursor.ports;
      this.cursor.ports += sections.ports;
      this.id(at, port.id);
      this.u(at + 4, sides.indexOf(port.side));
      this.point(at + 8, port);
      this.f(at + 24, port.z);
    }
  }

  object(row: PyramidObject) {
    const at = this.cursor.objects;
    this.cursor.objects += sections.objects;
    const names = Object.keys(row.attributes);
    this.id(at, row.id);
    this.id(at + 4, row.containerId);
    this.id(at + 8, row.fragmentId);
    this.id(at + 12, row.landmarkKind);
    this.u(at + 16, row.rank);
    this.u(at + 20, row.ports.length);
    this.u(at + 24, names.length);
    this.point(at + 32, row.origin);
    this.point(at + 48, row, row.origin);
    this.f(at + 64, row.spanU);
    this.f(at + 72, row.spanV);
    this.f(at + 80, row.heightEnvelope);
    this.f(at + 88, row.height);
    this.ports(row.ports);
    for (const name of names) {
      const offset = this.cursor.attributes;
      this.cursor.attributes += sections.attributes;
      const value = row.attributes[name]!;
      this.id(offset, name);
      this.u(offset + 4, typeof value === 'boolean' ? 0 : typeof value === 'number' ? 1 : 2);
      this.f(offset + 8, typeof value === 'string' ? this.plan.strings.get(value)! : Number(value));
    }
  }

  cell(cell: SummaryCell, origin: Point) {
    const at = this.cursor.cells;
    this.cursor.cells += sections.cells;
    this.u(at, cell.count);
    this.u(at + 4, cell.blockCount);
    this.u(at + 8, cell.peakOffset + 1);
    this.u(at + 12, cell.runs.length / 6);
    this.u(at + 16, Number(cell.far));
    this.point(at + 24, cell);
    this.f(at + 40, cell.spanU);
    this.f(at + 48, cell.spanV);
    this.bounds(at + 56, cell.bounds, origin);
    this.f(at + 96, cell.occupiedArea);
    this.f(at + 104, cell.density);
    this.f(at + 112, cell.heightSum);
    this.f(at + 120, cell.meanHeight);
    this.f(at + 128, cell.maxHeight);
    this.f(at + 136, cell.blockHeight);
    for (const value of cell.runs) {
      this.f(this.cursor.runs, value);
      this.cursor.runs += 8;
    }
  }

  summary(s: InternalPyramidSummary) {
    const at = this.cursor.summaries;
    this.cursor.summaries += sections.summaries;
    const { fragment, portalLink, parentOrigin, leaf, peak } = s;
    this.u(at, kinds.indexOf(s.kind));
    this.u(at + 4, s.level);
    this.u(at + 8, s.tileU);
    this.u(at + 12, s.tileV);
    this.u(at + 16, s.count);
    this.u(at + 20, s.cells.length);
    this.u(at + 24, Number(peak !== null));
    this.u(at + 28, Number(portalLink !== null));
    this.u(at + 32, Number(leaf !== null));
    this.id(at + 36, s.parentId);
    this.f(at + 40, s.extent);
    this.f(at + 48, s.occupiedArea);
    this.f(at + 56, s.density);
    this.f(at + 64, s.heightSum);
    this.f(at + 72, s.meanHeight);
    this.bounds(at + 80, s.bounds, fragment);
    const f = this.cursor.fragments;
    this.cursor.fragments += sections.fragments;
    this.id(f, fragment.fragmentId);
    this.id(f + 4, fragment.logicalContainerId);
    this.id(f + 8, fragment.spatialHostId);
    this.u(f + 12, fragment.ports ? fragment.ports.length + 1 : 0);
    this.point(f + 16, fragment, parentOrigin ?? undefined);
    this.f(f + 32, fragment.spanU);
    this.f(f + 40, fragment.spanV);
    this.f(f + 48, fragment.bounds.maxHeightZ);
    if (fragment.ports) {
      this.ports(fragment.ports);
    }
    if (portalLink) {
      const p = this.cursor.portals;
      this.cursor.portals += sections.portals;
      this.id(p, portalLink.childId);
      this.id(p + 4, portalLink.parentId);
      this.u(p + 8, portalLink.points.length);
      this.point(p + 16, parentOrigin!);
      for (const point of portalLink.points) {
        this.point(this.cursor.points, point);
        this.cursor.points += sections.points;
      }
    }
    if (leaf) {
      const l = this.cursor.leaves;
      this.cursor.leaves += sections.leaves;
      this.id(l, leaf.id);
      this.u(l + 4, Number(leaf.grid !== null));
      this.point(l + 8, leaf, fragment);
      this.f(l + 24, leaf.spanU);
      this.f(l + 32, leaf.spanV);
      if (leaf.grid) {
        const g = this.cursor.grids;
        this.cursor.grids += sections.grids;
        this.u(g, leaf.grid.columns);
        this.u(g + 4, leaf.grid.rows);
        this.u(g + 8, leaf.grid.occupied);
        this.point(g + 16, leaf.grid, leaf);
      }
    }
    if (peak) {
      this.object(peak);
    }
    for (const cell of s.cells) {
      this.cell(cell, fragment);
    }
  }

  entry(
    ref: PyramidRef,
    entry: Pick<
      InternalPyramidEntry,
      'summary' | 'parentPartId' | 'firstTerminal' | 'endTerminal' | 'childCount'
    >,
  ) {
    const at = this.cursor.entries;
    this.cursor.entries += sections.entries;
    this.u(at, ref.partId);
    this.u(at + 4, ref.byteLength);
    this.u(at + 8, ref.recordCount);
    this.u(at + 12, entry.parentPartId ?? 0);
    this.u(at + 16, Number(entry.parentPartId !== null));
    this.u(at + 20, entry.firstTerminal);
    this.u(at + 24, entry.endTerminal);
    this.u(at + 28, entry.childCount);
    this.summary(entry.summary);
  }
}

export function encodePyramidPart(
  part: Part,
  version: PyramidVersion,
  partId: number,
  limits: PyramidLimits,
): { ref: PyramidRef; buffer: ArrayBuffer } {
  check(F64_LO_WORD === 0, 'Pyramid indexes require little-endian arrays');
  const plan = new PyramidPlan(version, part.worldPackId, part.summary);
  const regions = [part.summary];
  for (const { summary } of part.children) {
    regions.push(summary);
    plan.summary(summary);
  }
  for (const object of part.objects) {
    plan.object(object);
  }
  plan.rows.labels = part.labels.length;
  for (const label of part.labels) {
    plan.add(label.text);
  }
  const leaves = overviewLeafCount(regions, part.objects);
  const writer = new Writer(plan, version, partId, limits, part.parentPartId === null, leaves);
  writer.header(part.worldPackId, part.objects.length, leaves);
  writer.entry(writer.ref, part);
  for (const child of part.children) {
    writer.entry(child.ref, child);
  }
  for (const object of part.objects) {
    writer.object(object);
  }
  visitPyramidLabels(part, (label, address) => {
    const at = writer.cursor.labels;
    writer.cursor.labels += sections.labels;
    writer.u(at, address);
    writer.id(at + 4, label.text);
    writer.f(at + 8, label.priority);
  });
  const index = overviewViews(writer.buffer, writer.cursor.index, leaves);
  fillOverviewIndex(index, regions, part.objects);
  return { ref: writer.ref, buffer: writer.buffer };
}
