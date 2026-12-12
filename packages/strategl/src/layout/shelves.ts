import type { Box, Group, PreparedGraph, Site } from './graph.js';
import type { LayoutOptions } from './model.js';

export const SLOT_PITCH = 2;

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

function* packLeaf(
  members: number[],
  { spanU, spanV }: PreparedGraph,
  { minFreeSlots = 1, reserveRatio = 0.1 }: LayoutOptions,
): Generator<void, NonNullable<Group['leaf']>> {
  const sites: Site[] = [];
  const units: number[] = [];
  for (let i = 0; i < members.length; i++) {
    if (i && i % 4096 === 0) {
      yield;
    }
    const rank = members[i]!;
    if (spanU[rank] === 1 && spanV[rank] === 1) {
      units.push(rank);
    } else {
      sites.push({ rank, spanU: spanU[rank]!, spanV: spanV[rank]!, u: 0, v: 0 });
    }
  }

  const occupied = units.length;
  const reserve = Math.max(minFreeSlots, Math.ceil(occupied * reserveRatio));
  const capacity = safeInteger(occupied + reserve, 'grid capacity');
  const columns = Math.ceil(Math.sqrt(capacity));
  const rows = columns === 0 ? 0 : Math.ceil(capacity / columns);
  safeInteger(rows * columns, 'grid slots');
  const { widest, side } = widthEstimate(sites, 1);
  // Fill the width already reserved by unit rows before adding another shelf.
  const band = shelves(sites, 1, Math.max(widest, Math.ceil(side), SLOT_PITCH * columns - 1), 1);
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
): Generator<void> {
  // Sort a private list so the traversal and identity tables retain input order.
  const boxes: Box[] = group.children.slice();
  if (boxes.length === 0 || group.members.length > 0) {
    group.leaf = yield* packLeaf(group.members, graph, options);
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
