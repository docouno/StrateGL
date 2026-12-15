import type { Box } from './graph.js';
import type { Bounds } from './snapshot.js';
import { stableSort } from './summary-sort.js';

export const SUMMARY_TILE_SIZE = 16;
export const MAX_PRIMARY_CHILDREN = 8;
export const MAX_ROWS: number = SUMMARY_TILE_SIZE ** 2;
export const SLOT_PITCH = 2;

export function overlaps(a: Bounds, b: Bounds): boolean {
  return a.minU < b.maxU && b.minU < a.maxU && a.minV < b.maxV && b.minV < a.maxV;
}

function conflict(parts: readonly { bounds: Bounds }[]): boolean {
  for (let i = 0; i < parts.length; i++) {
    for (let j = 0; j < i; j++) {
      if (overlaps(parts[i]!.bounds, parts[j]!.bounds)) {
        return true;
      }
    }
  }
  return false;
}

function boxConflict(boxes: readonly Bounds[]): boolean {
  for (let i = 0; i < boxes.length; i++) {
    for (let j = 0; j < i; j++) {
      if (overlaps(boxes[i]!, boxes[j]!)) {
        return true;
      }
    }
  }
  return false;
}

/** Find the most balanced unobstructed cut in O(n) from pre-sorted axis orders,
 * preferring the first shelf on ties. */
function* freeLane<T>(
  byV: T[],
  byU: T[],
  box: (item: T) => Box,
  spent: () => boolean,
): Generator<void, { firstV: T[]; firstU: T[]; secondV: T[]; secondU: T[] } | null> {
  let balance = Infinity;
  let axis: 'u' | 'v' = 'v';
  let cut = 0;
  const n = byV.length;

  let endV = -Infinity;
  for (let i = 0; i < n; i++) {
    const current = box(byV[i]!);
    const delta = Math.abs(n - 2 * i);
    if (i && current.v >= endV && delta < balance) {
      balance = delta;
      axis = 'v';
      cut = current.v;
    }
    const nextEnd = current.v + current.spanV;
    if (nextEnd > endV) {
      endV = nextEnd;
    }
    if (spent()) {
      yield;
    }
  }

  let endU = -Infinity;
  for (let i = 0; i < n; i++) {
    const current = box(byU[i]!);
    const delta = Math.abs(n - 2 * i);
    if (i && current.u >= endU && delta < balance) {
      balance = delta;
      axis = 'u';
      cut = current.u;
    }
    const nextEnd = current.u + current.spanU;
    if (nextEnd > endU) {
      endU = nextEnd;
    }
    if (spent()) {
      yield;
    }
  }

  if (balance === Infinity) {
    return null;
  }

  const firstV: T[] = [];
  const secondV: T[] = [];
  for (let i = 0; i < n; i++) {
    const item = byV[i]!;
    if (box(item)[axis] < cut) {
      firstV.push(item);
    } else {
      secondV.push(item);
    }
    if (spent()) {
      yield;
    }
  }
  const firstU: T[] = [];
  const secondU: T[] = [];
  for (let i = 0; i < n; i++) {
    const item = byU[i]!;
    if (box(item)[axis] < cut) {
      firstU.push(item);
    } else {
      secondU.push(item);
    }
    if (spent()) {
      yield;
    }
  }
  return { firstV, firstU, secondV, secondU };
}

function* isSortedByV<T>(
  items: readonly T[],
  box: (item: T) => Box,
  spent: () => boolean,
): Generator<void, boolean> {
  let prev = -Infinity;
  for (let i = 0; i < items.length; i++) {
    const v = box(items[i]!).v;
    if (v < prev) {
      return false;
    }
    prev = v;
    if (spent()) {
      yield;
    }
  }
  return true;
}

interface Tile {
  level: number;
  tileU: number;
  tileV: number;
}

/** Occupied squares by lower corner. A protruding rectangle always travels whole. */
export function* partitionSteps<T, Part extends Tile & { bounds: Bounds }>(
  origin: Box,
  entries: T[],
  capacity: number,
  box: (item: T) => Box,
  leaf: (items: T[]) => Part,
  join: (parts: Part[]) => Part,
  keepExact: (part: Part) => void,
): Generator<void, Part> {
  if (entries.length <= capacity) {
    return leaf(entries);
  }

  let work = 0;
  function spent(): boolean {
    if (++work < 4096) {
      return false;
    }
    work = 0;
    return true;
  }

  // A shelf layout is always separable. Pre-sorting by v and u once reduces
  // binary separation from O(n log^2 n) to O(n log n) while preserving (v, u, ID) order.
  function* separate(items: T[]): Generator<void, Part | null> {
    const byV = (yield* isSortedByV(items, box, spent))
      ? items
      : yield* stableSort(items.slice(), (a, b) => box(a).v - box(b).v);
    const byU = yield* stableSort(items.slice(), (a, b) => box(a).u - box(b).u);
    const stack: ({ byV: T[]; byU: T[] } | null)[] = [{ byV, byU }];
    const parts: Part[] = [];
    while (stack.length) {
      const current = stack.pop()!;
      if (!current) {
        const second = parts.pop()!;
        const first = parts.pop()!;
        parts.push(join([first, second]));
        work++;
      } else if (current.byV.length <= capacity) {
        parts.push(leaf(current.byV));
        work += current.byV.length;
      } else {
        const halves = yield* freeLane(current.byV, current.byU, box, spent);
        if (!halves) {
          return null;
        }
        stack.push(
          null,
          { byV: halves.secondV, byU: halves.secondU },
          { byV: halves.firstV, byU: halves.firstU },
        );
      }
      if (work >= 4096) {
        work = 0;
        yield;
      }
    }
    return parts[0]!;
  }

  function* square(items: T[], level: number, tileU: number, tileV: number): Generator<void, Part> {
    if (items.length === 1 && capacity === MAX_PRIMARY_CHILDREN) {
      return leaf(items);
    }
    let parts: Part[] = [];
    let crosses = false;
    let unseparable = false;
    if (level) {
      const side = SUMMARY_TILE_SIZE * 2 ** (level - 1);
      const u = origin.u + (2 * tileU + 1) * side;
      const v = origin.v + (2 * tileV + 1) * side;
      const quadrants: T[][] = [[], [], [], []];
      const qBounds: (
        | {
            minU: number;
            minV: number;
            minZ: number;
            maxU: number;
            maxV: number;
            maxHeightZ: number;
          }
        | undefined
      )[] = [undefined, undefined, undefined, undefined];
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        const value = box(item);
        const q = (value.v >= v ? 2 : 0) + (value.u >= u ? 1 : 0);
        quadrants[q]!.push(item);
        const endU = value.u + value.spanU;
        const endV = value.v + value.spanV;
        const b = qBounds[q];
        if (!b) {
          qBounds[q] = {
            minU: value.u,
            minV: value.v,
            minZ: 0,
            maxU: endU,
            maxV: endV,
            maxHeightZ: 0,
          };
        } else {
          if (value.u < b.minU) {
            b.minU = value.u;
          }
          if (value.v < b.minV) {
            b.minV = value.v;
          }
          if (endU > b.maxU) {
            b.maxU = endU;
          }
          if (endV > b.maxV) {
            b.maxV = endV;
          }
        }
        if (spent()) {
          yield;
        }
      }
      const occupiedBounds: Bounds[] = [];
      let single = -1;
      for (let i = 0; i < 4; i++) {
        if (qBounds[i]) {
          occupiedBounds.push(qBounds[i]!);
          single = i;
        }
      }
      if (occupiedBounds.length === 1) {
        return yield* square(
          quadrants[single]!,
          level - 1,
          2 * tileU + (single % 2),
          2 * tileV + (single >> 1),
        );
      }
      // Check quadrant AABB overlap BEFORE recursing to avoid O(N log^3 N) throwaway builds.
      if (boxConflict(occupiedBounds)) {
        const split = yield* separate(items);
        if (split) {
          split.level = level;
          split.tileU = tileU;
          split.tileV = tileV;
          return split;
        }
        unseparable = true;
      }
      for (let i = 0; i < 4; i++) {
        const quadrant = quadrants[i]!;
        if (quadrant.length) {
          parts.push(yield* square(quadrant, level - 1, 2 * tileU + (i % 2), 2 * tileV + (i >> 1)));
        }
      }
    } else {
      // A 16x16 square holds at most 256 distinct integer lower corners.
      for (let i = 0; i < items.length; i += capacity) {
        if (work >= 4096) {
          work = 0;
          yield;
        }
        const batch = items.slice(i, i + capacity);
        work += batch.length;
        parts.push(leaf(batch));
      }
      while (parts.length > capacity) {
        const next: Part[] = [];
        for (let i = 0; i < parts.length; i += capacity) {
          const group = parts.slice(i, i + capacity);
          crosses ||= conflict(group);
          next.push(group.length === 1 ? group[0]! : join(group));
          work += group.length;
          if (work >= 4096) {
            work = 0;
            yield;
          }
        }
        parts = next;
      }
    }

    let result: Part;
    if (unseparable || crosses || conflict(parts)) {
      const split = unseparable ? null : yield* separate(items);
      if (split) {
        result = split;
      } else {
        result = join(parts);
        keepExact(result);
      }
    } else {
      result = parts.length === 1 ? parts[0]! : join(parts);
    }
    result.level = level;
    result.tileU = tileU;
    result.tileV = tileV;
    return result;
  }

  const size = Math.max(origin.spanU, origin.spanV);
  const level = Math.max(0, Math.ceil(Math.log2(size / SUMMARY_TILE_SIZE)));
  return yield* square(entries, level, 0, 0);
}
