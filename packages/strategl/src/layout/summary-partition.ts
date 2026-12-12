import type { Box } from './graph.js';
import type { Bounds } from './snapshot.js';

export const SUMMARY_TILE_SIZE = 16;
export const MAX_PRIMARY_CHILDREN = 8;
export const MAX_ROWS: number = SUMMARY_TILE_SIZE ** 2;

export function overlaps(a: Bounds, b: Bounds): boolean {
  return a.minU < b.maxU && b.minU < a.maxU && a.minV < b.maxV && b.minV < a.maxV;
}

function conflict(parts: { bounds: Bounds }[]): boolean {
  for (let i = 0; i < parts.length; i++) {
    for (let j = 0; j < i; j++) {
      if (overlaps(parts[i]!.bounds, parts[j]!.bounds)) {
        return true;
      }
    }
  }
  return false;
}

/** Find the most balanced unobstructed cut, preferring the first shelf on ties. */
function freeLane<T>(items: T[], box: (item: T) => Box): [T[], T[]] | null {
  let balance = Infinity;
  let axis: 'u' | 'v' = 'v';
  let cut = 0;
  for (const key of ['v', 'u'] as const) {
    const span = key === 'v' ? 'spanV' : 'spanU';
    const sorted = items.map(box).sort((a, b) => a[key] - b[key]);
    let end = -Infinity;
    for (let i = 0; i < sorted.length; i++) {
      const current = sorted[i]!;
      const delta = Math.abs(items.length - 2 * i);
      if (i && current[key] >= end && delta < balance) {
        balance = delta;
        axis = key;
        cut = current[key];
      }
      end = Math.max(end, current[key] + current[span]);
    }
  }
  if (balance === Infinity) {
    return null;
  }
  const halves: [T[], T[]] = [[], []];
  for (const item of items) {
    halves[box(item)[axis] < cut ? 0 : 1].push(item);
  }
  return halves;
}

interface Tile {
  level: number;
  tileU: number;
  tileV: number;
}

/** Occupied squares by lower corner. A protruding rectangle always travels whole. */
export function partition<T, Part extends Tile & { bounds: Bounds }>(
  origin: Box,
  entries: T[],
  capacity: number,
  box: (item: T) => Box,
  leaf: (items: T[]) => Part,
  join: (parts: Part[]) => Part,
  keepExact: (part: Part) => void,
): Part {
  if (entries.length <= capacity) {
    return leaf(entries);
  }

  // A shelf layout is always separable. Manually positioned snapshots may have
  // no clean cut, in which case every conflicting branch keeps exact supports.
  function separate(items: T[]): Part | null {
    const stack: (T[] | null)[] = [items];
    const parts: Part[] = [];
    while (stack.length) {
      const current = stack.pop()!;
      if (!current) {
        const second = parts.pop()!;
        const first = parts.pop()!;
        parts.push(join([first, second]));
      } else if (current.length <= capacity) {
        parts.push(leaf(current));
      } else {
        const halves = freeLane(current, box);
        if (!halves) {
          return null;
        }
        stack.push(null, halves[1], halves[0]);
      }
    }
    return parts[0]!;
  }

  function square(items: T[], level: number, tileU: number, tileV: number): Part {
    if (items.length === 1 && capacity === MAX_PRIMARY_CHILDREN) {
      return leaf(items);
    }
    let parts: Part[] = [];
    let crosses = false;
    if (level) {
      const side = SUMMARY_TILE_SIZE * 2 ** (level - 1);
      const u = origin.u + (2 * tileU + 1) * side;
      const v = origin.v + (2 * tileV + 1) * side;
      const quadrants: T[][] = [[], [], [], []];
      for (const item of items) {
        const value = box(item);
        quadrants[(value.v >= v ? 2 : 0) + (value.u >= u ? 1 : 0)]!.push(item);
      }
      for (let i = 0; i < 4; i++) {
        const quadrant = quadrants[i]!;
        if (quadrant.length) {
          parts.push(square(quadrant, level - 1, 2 * tileU + (i % 2), 2 * tileV + (i >> 1)));
        }
      }
      if (parts.length === 1) {
        return parts[0]!;
      }
    } else {
      // A 16x16 square holds at most 256 distinct integer lower corners.
      for (let i = 0; i < items.length; i += capacity) {
        parts.push(leaf(items.slice(i, i + capacity)));
      }
      while (parts.length > capacity) {
        const next: Part[] = [];
        for (let i = 0; i < parts.length; i += capacity) {
          const group = parts.slice(i, i + capacity);
          crosses ||= conflict(group);
          next.push(group.length === 1 ? group[0]! : join(group));
        }
        parts = next;
      }
    }

    let result: Part;
    if (crosses || conflict(parts)) {
      const split = separate(items);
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
  return square(entries, level, 0, 0);
}
