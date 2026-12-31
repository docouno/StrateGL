import type { Box } from './graph.js';
import { SPATIAL_NODE_SIZE as FANOUT } from './packed-tree.js';
import type { PackedFragment } from './snapshot.js';
import { Aggregate, defaultBetterItem, measured } from './summary-far.js';
import type { CellEdit, GridMember, SummaryCell, SummaryItem } from './summary-grid.js';
import { cellIndex } from './summary-sort.js';

// A far cell can cover a whole field. Fixed terminal numbers make a sparse
// reduction possible even as its population grows and shrinks. One leaf
// holds at most MAX_ROWS objects; no node stands for an unoccupied slot.
class Measure extends Aggregate {
  occupiedArea = 0;
  maxHeightZ = 0;
}

interface Field extends Box {
  readonly first: number;
  readonly columns: number;
  readonly stride: number;
  readonly step: number;
}

export interface FieldGrid {
  readonly field: Field;
  readonly members: Map<number, GridMember[]>;
  readonly levels: Map<number, Measure>[];
  readonly cells: SummaryCell[];
}

function cellAt(field: Field, id: number): Box {
  const x = (id % field.columns) * field.step;
  const y = Math.floor(id / field.columns) * field.step;
  return {
    u: field.u + x,
    v: field.v + y,
    spanU: Math.min(field.step, field.spanU - x),
    spanV: Math.min(field.step, field.spanV - y),
  };
}

function visit(field: Field, item: SummaryItem, apply: (id: number) => void): void {
  const { step, columns } = field;
  const u = item.u - field.u;
  const v = item.v - field.v;
  for (let y = Math.floor(v / step); y * step < v + item.spanV; y++) {
    for (let x = Math.floor(u / step); x * step < u + item.spanU; x++) {
      apply(y * columns + x);
    }
  }
}

function measure(
  cell: Box,
  members: GridMember[],
  edited?: GridMember,
  replacement?: SummaryItem,
): Measure {
  const value = new Measure();
  for (const row of members) {
    const item = row === edited ? replacement! : row.peak;
    const w = Math.min(item.u + item.spanU, cell.u + cell.spanU) - Math.max(item.u, cell.u);
    const h = Math.min(item.v + item.spanV, cell.v + cell.spanV) - Math.max(item.v, cell.v);
    value.occupiedArea += w * h;
    value.maxHeightZ = Math.max(value.maxHeightZ, item.heightEnvelope);
    value.add(item, cell, defaultBetterItem);
  }
  return value;
}

// At every level the low digit is the same cell ordinal. Keep the high
// digits in terminal order to get the same sum after a reload or undo.
function parent(key: number, stride: number): number {
  return Math.floor(key / (stride * FANOUT)) * stride + (key % stride);
}

function combine(
  key: number,
  stride: number,
  source: ReadonlyMap<number, Measure>,
  pending?: ReadonlyMap<number, Measure | null>,
): Measure | null {
  const id = key % stride;
  const start = (key - id) * FANOUT + id;
  let first: Measure | undefined;
  let joined: Measure | undefined;
  for (let i = 0; i < FANOUT; i++) {
    const index = start + i * stride;
    const item = pending?.has(index) ? pending.get(index) : source.get(index);
    if (!item) {
      continue;
    }
    if (!first) {
      first = item;
      continue;
    }
    if (!joined) {
      joined = new Measure();
      joined.occupiedArea = first.occupiedArea;
      joined.maxHeightZ = first.maxHeightZ;
      joined.merge(first, defaultBetterItem);
    }
    joined.merge(item, defaultBetterItem);
    joined.occupiedArea += item.occupiedArea;
    joined.maxHeightZ = Math.max(joined.maxHeightZ, item.maxHeightZ);
  }
  return joined ?? first ?? null;
}

function cellFor(
  fragment: PackedFragment,
  cell: Box,
  value: Measure,
  peak: SummaryItem,
): SummaryCell {
  const { maxHeightZ, occupiedArea } = value;
  return measured(fragment, { ...cell, maxHeightZ, occupiedArea }, value, peak);
}

function position(a: GridMember, b: GridMember): number {
  return a.peak.v - b.peak.v || a.peak.u - b.peak.u;
}

// Within a fixed address the rectangle is constant. Density and mean are
// derived from area, count and sum. An interior move can leave all published
// values unchanged while the reduction below still needs the new membership.
export function sameCell(a: SummaryCell, b: SummaryCell): boolean {
  return (
    a.occupiedArea === b.occupiedArea &&
    a.count === b.count &&
    a.heightSum === b.heightSum &&
    a.maxHeight === b.maxHeight &&
    a.bounds.maxHeightZ === b.bounds.maxHeightZ &&
    a.peakOffset === b.peakOffset &&
    a.blockCount === b.blockCount &&
    a.blockHeight === b.blockHeight &&
    a.runs.length === b.runs.length &&
    a.runs.every((value, i) => value === b.runs[i])
  );
}

export function buildFieldGrid(
  fragment: PackedFragment,
  grid: Box & { step: number },
  items: readonly GridMember[],
  start: number,
  end: number,
  peak: SummaryItem | null,
  first: number,
  limit: number,
): FieldGrid {
  const columns = Math.ceil(grid.spanU / grid.step);
  const stride = columns * Math.ceil(grid.spanV / grid.step);
  const field: Field = {
    ...grid,
    u: fragment.u + grid.u,
    v: fragment.v + grid.v,
    first,
    columns,
    stride,
  };
  const members = new Map<number, GridMember[]>();
  for (let i = start; i < end; i++) {
    const item = items[i]!;
    const offset = (item.order - first) * stride;
    visit(field, item.peak, (id) => {
      const key = offset + id;
      const group = members.get(key);
      if (group) {
        group.push(item);
      } else {
        members.set(key, [item]);
      }
    });
  }
  const leaves = new Map<number, Measure>();
  // The input already visits the rows of each terminal in (v, u) order.
  for (const [key, group] of members) {
    leaves.set(key, measure(cellAt(field, key % stride), group));
  }
  const levels = [leaves];
  for (let length = limit - first; length > 1; length = Math.ceil(length / FANOUT)) {
    const lower = levels.at(-1)!;
    const next = new Map<number, Measure>();
    for (const key of lower.keys()) {
      const at = parent(key, stride);
      if (!next.has(at)) {
        next.set(at, combine(at, stride, lower)!);
      }
    }
    levels.push(next);
  }
  const roots = levels.at(-1)!;
  const cells = [...roots.keys()]
    .sort((a, b) => a - b)
    .map((id) => cellFor(fragment, cellAt(field, id), roots.get(id)!, peak!));
  return { field, members, levels, cells };
}

/** A transfer can touch two different terminal groups in a single cell.
 * Fold their changes together without shifting the rest of the bucket. */
export function editFieldGrid(
  grid: FieldGrid,
  fragment: PackedFragment,
  removed: readonly GridMember[],
  added: readonly GridMember[],
  previous: SummaryItem | null,
  peak: SummaryItem | null,
  replacement?: SummaryItem,
): { grid: FieldGrid; visited: number; commit: () => void } {
  const { field, members, levels } = grid;
  const { stride } = field;
  const groups = new Map<number, GridMember[]>();
  const leaves = new Map<number, Measure | null>();
  let visited = 0;
  for (const member of removed) {
    visit(field, member.peak, (id) => {
      const key = (member.order - field.first) * stride + id;
      if (groups.has(key)) {
        return;
      }
      const current = members.get(key)!;
      if (replacement) {
        groups.set(key, current);
      } else {
        visited += current.length;
        groups.set(
          key,
          current.filter((entry) => !removed.includes(entry)),
        );
      }
    });
  }
  for (const member of added) {
    visit(field, member.peak, (id) => {
      const key = (member.order - field.first) * stride + id;
      const next = groups.get(key) ?? members.get(key)?.slice() ?? [];
      next.push(member);
      groups.set(key, next);
    });
  }
  for (const [key, group] of groups) {
    visited += group.length;
    const cell = cellAt(field, key % stride);
    if (!replacement) {
      group.sort(position);
    }
    leaves.set(
      key,
      group.length ? measure(cell, group, replacement && removed[0], replacement) : null,
    );
  }
  const changes = [leaves];
  for (let i = 1; i < levels.length; i++) {
    const lower = changes[i - 1]!;
    const next = new Map<number, Measure | null>();
    for (const key of lower.keys()) {
      const at = parent(key, stride);
      if (!next.has(at)) {
        next.set(at, combine(at, stride, levels[i - 1]!, lower));
        visited += FANOUT;
      }
    }
    changes.push(next);
  }

  const roots = levels.at(-1)!;
  const updated = changes.at(-1)!;
  if (peak?.id !== previous?.id) {
    const include = (id: number) => {
      if (!updated.has(id)) {
        updated.set(id, roots.get(id)!);
      }
    };
    if (previous) {
      visit(field, previous, include);
    }
    if (peak) {
      visit(field, peak, include);
    }
  }
  const cells = grid.cells.slice();
  for (const [id, value] of updated) {
    const box = cellAt(field, id);
    const u = box.u - fragment.u;
    const v = box.v - fragment.v;
    const at = cellIndex(cells, u, v);
    if (value) {
      const current = cells[at];
      const found = current?.u === u && current.v === v;
      const next = cellFor(fragment, box, value, peak!);
      if (!found || !sameCell(current, next)) {
        cells.splice(at, Number(found), next);
      }
    } else {
      cells.splice(at, 1);
    }
  }
  return {
    grid: { ...grid, cells },
    visited,
    commit() {
      if (!replacement) {
        for (const [key, group] of groups) {
          if (group.length) {
            members.set(key, group);
          } else {
            members.delete(key);
          }
        }
      }
      for (const [i, level] of changes.entries()) {
        for (const [key, value] of level) {
          if (value) {
            levels[i]!.set(key, value);
          } else {
            levels[i]!.delete(key);
          }
        }
      }
    },
  };
}

export function patchFieldGrid(
  grid: FieldGrid,
  fragment: PackedFragment,
  member: GridMember,
  replacement: SummaryItem,
  previous: SummaryItem,
  peak: SummaryItem,
): CellEdit {
  const {
    grid: next,
    visited,
    commit,
  } = editFieldGrid(grid, fragment, [member], [], previous, peak, replacement);
  const cells: number[] = [];
  const nextCells: SummaryCell[] = [];
  for (let i = 0; i < next.cells.length; i++) {
    if (grid.cells[i] !== next.cells[i]) {
      cells.push(i);
      nextCells.push(next.cells[i]!);
    }
  }
  return { cells, nextCells, visited, commit };
}
