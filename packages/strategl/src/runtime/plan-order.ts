import { boundary } from '../layout/grid.js';
import type { Chunk, SceneSnapshot } from '../layout/snapshot.js';
import {
  decodeSpatialIndex,
  SPATIAL_NODE_SIZE,
  type DecodedSpatialIndex,
  type SpatialIndex,
} from '../layout/spatial-index.js';
import { queryFrustumChunks } from '../viewport/frustum.js';

function rowCount(chunk: Chunk) {
  return chunk.nodes.entityIndex.length + chunk.landmarks.entityIndex.length;
}

function rankAt(chunk: Chunk, row: number, nodes: number) {
  const count = chunk.nodes.entityIndex.length;
  return row < count
    ? chunk.nodes.entityIndex[row]!
    : nodes + chunk.landmarks.entityIndex[row - count]!;
}

// Rows within a chunk retain their source order. Only the nearest actual
// overlap on each side of a protruding rank can constrain its submission.
// Annotate internal buckets of the existing spatial tree lazily per neighbor.
function rankQuery(
  tree: DecodedSpatialIndex,
  ci: number,
  chunk: Chunk,
  nodes: number,
  sorted: boolean,
) {
  const offset = tree.chunkEntityNodeOffsets[ci]!;
  const base = tree.chunkEntityLevelOffsets[ci]!;
  const top = tree.chunkEntityLevelOffsets[ci + 1]! - 1;
  const { entityTreeLevels: levels, entityTreeBoxes: boxes, entityTreeIndices: indices } = tree;
  const count = rowCount(chunk);
  const ranges = new Uint32Array(2 * (levels[top]! - count));
  let first = 0;
  for (let level = base; level < top; level++) {
    const end = levels[level]!;
    for (let node = end; node < levels[level + 1]!; node++) {
      const start = indices[offset + node]!;
      const stop = Math.min(end, start + SPATIAL_NODE_SIZE);
      let min = Infinity;
      let max = -1;
      for (let child = start; child < stop; child++) {
        if (level === base) {
          const rank = rankAt(chunk, indices[offset + child]!, nodes);
          min = Math.min(min, rank);
          max = Math.max(max, rank);
        } else {
          const r = 2 * (child - count);
          min = Math.min(min, ranges[r]!);
          max = Math.max(max, ranges[r + 1]!);
        }
      }
      const r = 2 * (node - count);
      ranges[r] = min;
      ranges[r + 1] = max;
    }
    first = end;
  }

  return function query(
    u: number,
    v: number,
    spanU: number,
    spanV: number,
    rank: number,
    match: (row: number) => void,
  ) {
    let before = -1;
    let after = Infinity;
    let prior = -1;
    let next = -1;
    function intersects(child: number) {
      const n = chunk.nodes.entityIndex.length;
      const rows = child < n ? chunk.nodes : chunk.landmarks;
      const row = child < n ? child : child - n;
      const du = rows.u[row]! - u;
      const dv = rows.v[row]! - v;
      return du < spanU && dv < spanV && du > -rows.spanU[row]! && dv > -rows.spanV[row]!;
    }
    // Seed both bounds before descending into an interleaved dense stack.
    // A non-overlapping neighbor leaves that side open for spatial search.
    function seedBounds(): boolean {
      let low = 0;
      let high = count;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (rankAt(chunk, mid, nodes) < rank) {
          low = mid + 1;
        } else {
          high = mid;
        }
      }
      if (low > 0 && intersects(low - 1)) {
        prior = low - 1;
        before = rankAt(chunk, prior, nodes);
      }
      if (low < count && intersects(low)) {
        next = low;
        after = rankAt(chunk, next, nodes);
      }
      return (low === 0 || prior >= 0) && (low === count || next >= 0);
    }
    let seed = sorted && count > SPATIAL_NODE_SIZE;
    function visit(level: number, start: number, reverse: boolean): boolean {
      const end = Math.min(start + SPATIAL_NODE_SIZE, levels[level]!);
      for (let k = start; k < end; k++) {
        const node = reverse ? end - 1 - (k - start) : k;
        const i = (offset + node) * 6;
        if (
          boxes[i]! - u >= spanU ||
          boxes[i + 1]! - v >= spanV ||
          boxes[i + 3]! <= u ||
          boxes[i + 4]! <= v
        ) {
          continue;
        }
        const child = indices[offset + node]!;
        if (level > base) {
          const r = 2 * (node - count);
          const max = ranges[r + 1]!;
          if (max > before && ranges[r]! < after) {
            // Equal-position leaves are stable. Visit a preceding stack from its end.
            if (visit(level - 1, child, max < rank)) {
              return true;
            }
          }
          continue;
        }
        if (seed) {
          seed = false;
          if (seedBounds()) {
            return true;
          }
        }
        const rival = rankAt(chunk, child, nodes);
        if (rival <= before || rival >= after) {
          continue;
        }
        // The outward-rounded index boxes are only a broad phase.
        if (!intersects(child)) {
          continue;
        }
        if (rival < rank) {
          before = rival;
          prior = child;
        } else {
          after = rival;
          next = child;
        }
      }
      return false;
    }
    visit(top, first, top > base && ranges[2 * (first - count) + 1]! < rank);
    if (prior >= 0) {
      match(prior);
    }
    if (next >= 0) {
      match(next);
    }
  };
}

interface Constraints {
  lower: Uint32Array;
  precedes: Uint8Array;
}

// For every intersecting pair a < b, key(a) <= rank(a) < key(b).
// A whole run can share a key while the intersection of its allowed
// intervals is nonempty. Keys stay monotone within each sorted chunk.
function runKeys(chunk: Chunk, nodes: number, { lower, precedes }: Constraints): Uint32Array {
  let first = 0;
  let min = rankAt(chunk, 0, nodes);
  let max = Infinity;
  for (let row = 0; row < lower.length; row++) {
    const rank = rankAt(chunk, row, nodes);
    if (lower[row]! > max) {
      lower.fill(min, first, row);
      first = row;
      min = rank;
      max = Infinity;
    }
    min = Math.max(min, lower[row]!);
    if (precedes[row]) {
      max = Math.min(max, rank);
    }
  }
  return lower.fill(min, first);
}

export function orderedPlanChunks(
  snapshot: SceneSnapshot,
  index: SpatialIndex,
): Map<number, Uint32Array> {
  const nodes = snapshot.nodes.length;
  const orders = new Map<number, Uint32Array>();
  const whole = new Uint32Array(0);
  let contiguous = true;
  let next = 0;
  let natural = true;
  snapshot.chunks.forEach((chunk, ci) => {
    const count = rowCount(chunk);
    let previous = -1;
    let sorted = true;
    for (let i = 0; i < count; i++) {
      const rank = rankAt(chunk, i, nodes);
      if (rank !== next++) {
        natural = false;
      }
      if (i && rank !== previous + 1) {
        contiguous = false;
        sorted &&= rank > previous;
      }
      previous = rank;
    }
    if (!sorted) {
      // An imported chunk can store rows out of rank order.
      const keys = new Uint32Array(count);
      let start = 0;
      for (let i = 0; i < count; i++) {
        const rank = rankAt(chunk, i, nodes);
        if (i === 0 || rank !== rankAt(chunk, i - 1, nodes) + 1) {
          start = rank;
        }
        keys[i] = start;
      }
      orders.set(ci, keys);
    }
  });
  if (contiguous) {
    if (!natural) {
      snapshot.chunks.forEach((chunk, ci) => {
        if (rowCount(chunk)) {
          orders.set(ci, whole);
        }
      });
    }
    return orders;
  }
  const limits = new Map<number, Constraints>();
  function constraints(ci: number): Constraints {
    let rows = limits.get(ci);
    if (!rows) {
      const count = rowCount(snapshot.chunks[ci]!);
      rows = { lower: new Uint32Array(count), precedes: new Uint8Array(count) };
      limits.set(ci, rows);
    }
    return rows;
  }
  const tree = decodeSpatialIndex(index);
  const queries = new Map<number, ReturnType<typeof rankQuery>>();
  const options = { out: [] as number[] };
  const query = {
    mode: 'plan' as const,
    zoom: 1,
    centerU: 0,
    centerV: 0,
    widthCss: 0,
    heightCss: 0,
  };
  snapshot.chunks.forEach((chunk, ci) => {
    const ou = chunk.origin[0]!;
    const ov = chunk.origin[1]!;
    const width = boundary(snapshot.origin.u, chunk.cellU + 1) - ou;
    const depth = boundary(snapshot.origin.v, chunk.cellV + 1) - ov;
    let ordinal = 0;
    for (const rows of [chunk.nodes, chunk.landmarks]) {
      for (let i = 0; i < rows.entityIndex.length; i++, ordinal++) {
        const u = rows.u[i]!;
        const v = rows.v[i]!;
        const spanU = rows.spanU[i]!;
        const spanV = rows.spanV[i]!;
        if (u >= 0 && v >= 0 && u + spanU <= width && v + spanV <= depth) {
          continue;
        }
        const rank = rankAt(chunk, ordinal, nodes);
        query.centerU = ou + (u + spanU / 2);
        query.centerV = ov + (v + spanV / 2);
        query.widthCss = spanU;
        query.heightCss = spanV;
        for (const other of queryFrustumChunks(index, query, options)) {
          const target = snapshot.chunks[other]!;
          if (other === ci || !rowCount(target)) {
            continue;
          }
          let search = queries.get(other);
          if (!search) {
            search = rankQuery(tree, other, target, nodes, !orders.has(other));
            queries.set(other, search);
          }
          search(
            ou - target.origin[0]! + u,
            ov - target.origin[1]! + v,
            spanU,
            spanV,
            rank,
            (row) => {
              const rival = rankAt(target, row, nodes);
              const left = constraints(ci);
              const right = constraints(other);
              if (rank < rival) {
                left.precedes[ordinal] = 1;
                right.lower[row] = Math.max(right.lower[row]!, rank + 1);
              } else {
                right.precedes[row] = 1;
                left.lower[ordinal] = Math.max(left.lower[ordinal]!, rival + 1);
              }
            },
          );
        }
      }
    }
  });
  for (const [ci, bounds] of limits) {
    if (!orders.has(ci)) {
      orders.set(ci, runKeys(snapshot.chunks[ci]!, nodes, bounds));
    }
  }
  return orders;
}
