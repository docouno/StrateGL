import type { Box, Group, Item } from './graph.js';
import { SLOT_PITCH } from './summary-partition.js';
import { weightedOrder } from './weighted-order.js';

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

function widthEstimate(boxes: Box[], gap: number) {
  let area = 0;
  let widest = 0;
  for (const { spanU, spanV } of boxes) {
    area += (spanU + gap) * (spanV + gap);
    widest = Math.max(widest, spanU);
  }
  return { widest, side: Math.sqrt(area) };
}

/** A trial reads only sizes. Write offsets once, after choosing a width. */
function shelves(boxes: Box[], gap: number, limit: number, inset?: number): Size {
  let spanU = 0;
  let spanV = 0;
  let u = 0;
  let v = 0;
  for (const box of boxes) {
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

function packChildren(boxes: Box[], gap: number, padding: number): Size {
  boxes.sort((a, b) => b.spanV - a.spanV || b.spanU - a.spanU);
  const { widest, side } = widthEstimate(boxes, gap);
  let best = Infinity;
  let limit = widest;
  for (const scale of [0.625, 0.75, 1, 1.25, 1.5]) {
    const width = Math.max(widest, Math.ceil(side * scale));
    const { spanU, spanV } = shelves(boxes, gap, width);
    const score = spanU * spanV + 0.08 * Math.max(spanU, spanV) ** 2;
    if (score < best) {
      best = score;
      limit = width;
    }
  }
  const { spanU, spanV } = shelves(boxes, gap, limit, padding);
  return {
    spanU: safeInteger(spanU + 2 * padding, 'container width'),
    spanV: safeInteger(spanV + 2 * padding, 'container depth'),
  };
}

export interface ShelfOptions {
  readonly gap: number | undefined;
  readonly padding: number | undefined;
  readonly minFreeSlots: number;
  readonly reserveRatio: number;
}

function packLeaf(
  items: Item[],
  { minFreeSlots, reserveRatio }: ShelfOptions,
): NonNullable<Group['leaf']> {
  const sites: Item[] = [];
  const units: Item[] = [];
  for (const item of weightedOrder(items)) {
    (item.spanU === 1 && item.spanV === 1 ? units : sites).push(item);
  }
  const { widest, side } = widthEstimate(sites, 1);
  const band = shelves(sites, 1, Math.max(widest, Math.ceil(side)), 1);

  const occupied = units.length;
  const reserve = Math.max(minFreeSlots, Math.ceil(occupied * reserveRatio));
  const capacity = safeInteger(occupied + reserve, 'grid capacity');
  const columns = Math.ceil(Math.sqrt(capacity));
  const rows = columns === 0 ? 0 : Math.ceil(capacity / columns);
  safeInteger(rows * columns, 'grid slots');
  const top = band.spanV === 0 ? 1 : band.spanV + SLOT_PITCH;
  for (let i = 0; i < occupied; i++) {
    const row = Math.floor(i / columns);
    const column = i % columns;
    const item = units[i]!;
    item.u = 1 + SLOT_PITCH * (row % 2 === 0 ? column : columns - 1 - column);
    item.v = top + SLOT_PITCH * row;
  }

  return {
    u: 0,
    v: 0,
    spanU: safeInteger(2 + Math.max(1, band.spanU, SLOT_PITCH * columns - 1), 'leaf width'),
    spanV: safeInteger(rows ? top + SLOT_PITCH * rows : 2 + Math.max(1, band.spanV), 'leaf depth'),
    grid: capacity ? { u: 1, v: top, columns, rows, occupied } : null,
  };
}

export function measure(group: Group, options: ShelfOptions): void {
  // Sort a private list so the traversal and identity tables retain input order.
  const boxes: Box[] = group.children.slice();
  if (boxes.length === 0 || group.items.length > 0) {
    group.leaf = packLeaf(group.items, options);
    boxes.push(group.leaf);
  }
  const size =
    boxes.length === 1
      ? boxes[0]!
      : packChildren(
          boxes,
          options.gap ?? (group.nested ? 2 : 4),
          options.padding ?? (group.nested ? 1 : 2),
        );
  group.spanU = size.spanU;
  group.spanV = size.spanV;
}
