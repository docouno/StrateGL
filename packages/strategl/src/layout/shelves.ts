import type { Box, Group, PreparedGraph, Site } from './graph.js';
import type { LayoutOptions } from './model.js';
import { SLOT_PITCH } from './summary-partition.js';
import { stableSort } from './summary-sort.js';
import { ReadBudget } from './validation.js';

export { SLOT_PITCH };

type Size = Pick<Box, 'spanU' | 'spanV'>;

export function safeInteger(
  value: number,
  field: string,
  minimum: number = Number.MIN_SAFE_INTEGER,
): number {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`Invalid or unsafe ${field}`);
  }
  return value;
}

function* widthEstimate(boxes: Box[], gap: number, budget: ReadBudget) {
  let area = 0;
  let widest = 0;
  for (const { spanU, spanV } of boxes) {
    if (budget.spent()) {
      yield;
    }
    area += (spanU + gap) * (spanV + gap);
    widest = Math.max(widest, spanU);
  }
  return { widest, side: Math.sqrt(area) };
}

/** A trial reads only sizes. Write offsets once, after choosing a width. */
function* shelves(
  boxes: Box[],
  gap: number,
  limit: number,
  budget: ReadBudget,
  inset?: number,
): Generator<void, Size> {
  let spanU = 0;
  let spanV = 0;
  let u = 0;
  let v = 0;
  for (const box of boxes) {
    if (budget.spent()) {
      yield;
    }
    if (u + box.spanU > limit) {
      u = 0;
      v = spanV + gap;
    }
    if (inset !== undefined) {
      box.u = u + inset;
      box.v = v + inset;
    }
    spanU = Math.max(spanU, u + box.spanU);
    spanV = Math.max(spanV, v + box.spanV);
    u += box.spanU + gap;
  }
  return { spanU, spanV };
}

function* packChildren(
  boxes: Box[],
  gap: number,
  padding: number,
  budget: ReadBudget,
): Generator<void, Size> {
  const ordered = yield* stableSort(boxes, (a, b) => b.spanV - a.spanV || b.spanU - a.spanU);
  const { widest, side } = yield* widthEstimate(ordered, gap, budget);
  let best = Infinity;
  let limit = widest;
  for (const scale of [0.625, 0.75, 1, 1.25, 1.5]) {
    const width = Math.max(widest, Math.ceil(side * scale));
    const { spanU, spanV } = yield* shelves(ordered, gap, width, budget);
    const score = spanU * spanV + 0.08 * Math.max(spanU, spanV) ** 2;
    if (score < best) {
      best = score;
      limit = width;
    }
  }
  const { spanU, spanV } = yield* shelves(ordered, gap, limit, budget, padding);
  return {
    spanU: safeInteger(spanU + 2 * padding, 'container width'),
    spanV: safeInteger(spanV + 2 * padding, 'container depth'),
  };
}

function splitLeafSlice(
  members: number[],
  spanU: Uint32Array,
  spanV: Uint32Array,
  sites: Site[],
  units: number[],
  start: number,
  end: number,
): void {
  for (let i = start; i < end; i++) {
    const rank = members[i]!;
    const su = spanU[rank]!;
    const sv = spanV[rank]!;
    if (su === 1 && sv === 1) {
      units.push(rank);
    } else {
      sites.push({ rank, spanU: su, spanV: sv, u: 0, v: 0 });
    }
  }
}

function* packLeaf(
  members: number[],
  { spanU, spanV }: PreparedGraph,
  { minFreeSlots = 1, reserveRatio = 0.1 }: LayoutOptions,
  budget: ReadBudget,
): Generator<void, NonNullable<Group['leaf']>> {
  const sites: Site[] = [];
  const units: number[] = [];
  for (let start = 0; start < members.length;) {
    const end = Math.min(members.length, start + budget.remaining);
    splitLeafSlice(members, spanU, spanV, sites, units, start, end);
    if (budget.spent(end - start)) {
      yield;
    }
    start = end;
  }

  const occupied = units.length;
  const reserve = Math.max(minFreeSlots, Math.ceil(occupied * reserveRatio));
  const capacity = safeInteger(occupied + reserve, 'grid capacity');
  const columns = Math.ceil(Math.sqrt(capacity));
  const rows = columns === 0 ? 0 : Math.ceil(capacity / columns);
  safeInteger(rows * columns, 'grid slots');
  let band: Size = { spanU: 0, spanV: 0 };
  if (sites.length) {
    const { widest, side } = yield* widthEstimate(sites, 1, budget);
    // Fill the width already reserved by unit rows before adding another shelf.
    const limit = Math.max(widest, Math.ceil(side), SLOT_PITCH * columns - 1);
    band = yield* shelves(sites, 1, limit, budget, 1);
  }
  const top = band.spanV === 0 ? 1 : band.spanV + SLOT_PITCH;
  return {
    sites,
    units,
    u: 0,
    v: 0,
    spanU: safeInteger(2 + Math.max(1, band.spanU, SLOT_PITCH * columns - 1), 'leaf width'),
    spanV: safeInteger(rows ? top + SLOT_PITCH * rows : 2 + Math.max(1, band.spanV), 'leaf depth'),
    grid: capacity ? { u: 1, v: top, columns, rows, occupied } : null,
  };
}

export function* measure(
  group: Group,
  graph: PreparedGraph,
  options: LayoutOptions,
  budget: ReadBudget = new ReadBudget(),
): Generator<void> {
  // Sort a private list so the traversal and identity tables retain input order.
  const boxes = new Array<Box>(group.children.length);
  for (let i = 0; i < group.children.length; i++) {
    if (budget.spent()) {
      yield;
    }
    boxes[i] = group.children[i]!;
  }
  if (boxes.length === 0 || group.members.length > 0) {
    group.leaf = yield* packLeaf(group.members, graph, options, budget);
    boxes.push(group.leaf);
  }
  const size =
    boxes.length === 1
      ? boxes[0]!
      : yield* packChildren(
          boxes,
          group.mode && group.mode !== 'separated' ? 0 : (options.gap ?? (group.nested ? 2 : 4)),
          options.padding ?? (group.nested ? 1 : 2),
          budget,
        );
  group.spanU = size.spanU;
  group.spanV = size.spanV;
}
