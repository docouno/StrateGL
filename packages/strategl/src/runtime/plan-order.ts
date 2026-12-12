import { boundary } from '../layout/grid.js';
import { f64AddUp } from '../layout/round-bounds.js';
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

// Sweep in source order. A row can share its chunk's current submission
// key unless an earlier, overlapping row in another chunk must precede it.
// Keep the highest key seen under each internal node of the existing tree.
// The annotations and the inverse leaf positions live only during preparation.
function sweepChunk(tree: DecodedSpatialIndex, ci: number, chunk: Chunk, imported?: Uint32Array) {
  const offset = tree.chunkEntityNodeOffsets[ci]!;
  const base = tree.chunkEntityLevelOffsets[ci]!;
  const top = tree.chunkEntityLevelOffsets[ci + 1]! - 1;
  const { entityTreeLevels: levels, entityTreeBoxes: boxes, entityTreeIndices: indices } = tree;
  const count = rowCount(chunk);
  const keys = new Uint32Array(count);
  const maxima = new Uint32Array(levels[top]! - count);
  // The resident Float32 tree also covers rounded GPU endpoints. Retain
  // tighter bounds for active rows so a subpixel gap can prune a whole stack.
  const active = new Float64Array(4 * maxima.length);
  const parents = new Uint32Array(top === base ? 0 : count);
  for (let i = 0; i < parents.length; i++) {
    parents[indices[offset + i]!] = Math.floor(i / SPATIAL_NODE_SIZE);
  }
  const required = new Set<number>();
  let highest = 0;
  let involved = false;

  function publish(
    row: number,
    rank: number,
    prior: number,
    u: number,
    v: number,
    spanU: number,
    spanV: number,
  ) {
    // Zero denotes an unseen row. Even a displaced key is at most rank + 1.
    highest = imported ? imported[row]! : Math.max(highest || rank + 1, prior + 1);
    keys[row] = highest;
    involved ||= prior > 0;
    const right = f64AddUp(u, spanU);
    const back = f64AddUp(v, spanV);
    let group = parents[row]!;
    for (let level = base + 1; level <= top; level++) {
      const index = levels[level - 1]! - count + group;
      const i = 4 * index;
      if (maxima[index]) {
        active[i] = Math.min(active[i]!, u);
        active[i + 1] = Math.min(active[i + 1]!, v);
        active[i + 2] = Math.max(active[i + 2]!, right);
        active[i + 3] = Math.max(active[i + 3]!, back);
      } else {
        active[i] = u;
        active[i + 1] = v;
        active[i + 2] = right;
        active[i + 3] = back;
      }
      maxima[index] = highest;
      group = Math.floor(group / SPATIAL_NODE_SIZE);
    }
  }

  function predecessor(u: number, v: number, spanU: number, spanV: number): number {
    if (!highest) {
      return 0;
    }
    let best = 0;
    function inspect(child: number) {
      const key = keys[child]!;
      if (key <= best) {
        return;
      }
      const n = chunk.nodes.entityIndex.length;
      const rows = child < n ? chunk.nodes : chunk.landmarks;
      const row = child < n ? child : child - n;
      const du = rows.u[row]! - u;
      const dv = rows.v[row]! - v;
      // The outward-rounded index boxes are only a broad phase.
      if (du < spanU && dv < spanV && du > -rows.spanU[row]! && dv > -rows.spanV[row]!) {
        best = key;
      }
    }

    function visit(level: number, start: number) {
      const end = Math.min(start + SPATIAL_NODE_SIZE, levels[level]!);
      // Best first within each 16-way bucket. A hit matching the upper
      // bound settles the entire bucket regardless of Hilbert orientation.
      let visited = 0;
      while (best < highest) {
        let candidate = -1;
        let upper = best;
        for (let node = start; node < end; node++) {
          if (visited & (1 << (node - start))) {
            continue;
          }
          const key = level === base ? keys[indices[offset + node]!]! : maxima[node - count]!;
          if (key <= upper) {
            continue;
          }
          const leaf = level === base;
          const bounds = leaf ? boxes : active;
          const i = leaf ? (offset + node) * 6 : 4 * (node - count);
          const endAt = i + (leaf ? 3 : 2);
          if (
            bounds[i]! - u >= spanU ||
            bounds[i + 1]! - v >= spanV ||
            bounds[endAt]! <= u ||
            bounds[endAt + 1]! <= v
          ) {
            continue;
          }
          candidate = node;
          upper = key;
          if (upper === highest) {
            break;
          }
        }
        if (candidate < 0) {
          return;
        }
        const child = indices[offset + candidate]!;
        if (level === base) {
          inspect(child);
        } else {
          visit(level - 1, child);
        }
        if (best === upper) {
          return;
        }
        visited |= 1 << (candidate - start);
      }
    }

    visit(top, top === base ? 0 : levels[top - 1]!);
    if (best) {
      required.add(best);
    }
    return best;
  }

  function finish(orders: Map<number, Uint32Array>) {
    if (imported || (!involved && !required.size)) {
      return;
    }
    // Unconstrained prefixes can move up to the next required key.
    // Every earlier rival was bounded by the maximum recorded for its query.
    for (let i = count - 2; i >= 0; i--) {
      if (!required.has(keys[i]!)) {
        keys[i] = keys[i + 1]!;
      }
    }
    orders.set(ci, keys);
  }
  return { publish, predecessor, finish };
}

export function orderedPlanChunks(
  snapshot: SceneSnapshot,
  index: SpatialIndex,
): Map<number, Uint32Array> {
  const nodes = snapshot.nodes.length;
  const orders = new Map<number, Uint32Array>();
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
      // Keep consecutive imported ranks together even in an unordered table.
      const keys = new Uint32Array(count);
      let start = 0;
      for (let i = 0; i < count; i++) {
        const rank = rankAt(chunk, i, nodes);
        if (!i || rank !== rankAt(chunk, i - 1, nodes) + 1) {
          start = rank + 1;
        }
        keys[i] = start;
      }
      orders.set(ci, keys);
    }
  });
  if (contiguous) {
    if (!natural) {
      const whole = new Uint32Array(0);
      snapshot.chunks.forEach((chunk, ci) => {
        if (rowCount(chunk)) {
          orders.set(ci, whole);
        }
      });
    }
    return orders;
  }

  const options = { out: [] as number[] };
  const query = {
    mode: 'plan' as const,
    zoom: 1,
    centerU: 0,
    centerV: 0,
    widthCss: 0,
    heightCss: 0,
  };
  function neighbors(chunk: Chunk, u: number, v: number, spanU: number, spanV: number) {
    query.centerU = chunk.origin[0]! + (u + spanU / 2);
    query.centerV = chunk.origin[1]! + (v + spanV / 2);
    query.widthCss = spanU;
    query.heightCss = spanV;
    return queryFrustumChunks(index, query, options);
  }

  // At least one of two competing footprints leaves its own cell. Restrict
  // the sweep to those chunks and the cells reached by their overhangs.
  const candidates = new Set<number>();
  snapshot.chunks.forEach((chunk, ci) => {
    const width = boundary(snapshot.origin.u, chunk.cellU + 1) - chunk.origin[0]!;
    const depth = boundary(snapshot.origin.v, chunk.cellV + 1) - chunk.origin[1]!;
    let left = Infinity;
    let right = -Infinity;
    let front = Infinity;
    let back = -Infinity;
    for (const { entityIndex, u, v, spanU, spanV } of [chunk.nodes, chunk.landmarks]) {
      for (let i = 0; i < entityIndex.length; i++) {
        const x = u[i]!;
        const y = v[i]!;
        const endX = x + spanU[i]!;
        const endY = y + spanV[i]!;
        if (x >= 0 && y >= 0 && endX <= width && endY <= depth) {
          continue;
        }
        left = Math.min(left, x);
        right = Math.max(right, endX);
        front = Math.min(front, y);
        back = Math.max(back, endY);
      }
    }
    if (left === Infinity) {
      return;
    }
    for (const other of neighbors(chunk, left, front, right - left, back - front)) {
      if (other !== ci && rowCount(snapshot.chunks[other]!)) {
        candidates.add(ci);
        candidates.add(other);
      }
    }
  });
  if (!candidates.size) {
    return orders;
  }

  const tree = decodeSpatialIndex(index);
  const locations = new Uint32Array(index.entityCount * 2);
  const sweeps = new Map<number, ReturnType<typeof sweepChunk>>();
  for (const ci of candidates) {
    const chunk = snapshot.chunks[ci]!;
    sweeps.set(ci, sweepChunk(tree, ci, chunk, orders.get(ci)));
    for (let row = 0; row < rowCount(chunk); row++) {
      const offset = 2 * rankAt(chunk, row, nodes);
      locations[offset] = ci + 1;
      locations[offset + 1] = row;
    }
  }
  for (let rank = 0; rank < index.entityCount; rank++) {
    const ci = locations[2 * rank]! - 1;
    if (ci < 0) {
      continue;
    }
    const chunk = snapshot.chunks[ci]!;
    const ordinal = locations[2 * rank + 1]!;
    const n = chunk.nodes.entityIndex.length;
    const columns = ordinal < n ? chunk.nodes : chunk.landmarks;
    const row = ordinal < n ? ordinal : ordinal - n;
    const u = columns.u[row]!;
    const v = columns.v[row]!;
    const spanU = columns.spanU[row]!;
    const spanV = columns.spanV[row]!;
    let prior = 0;
    for (const other of neighbors(chunk, u, v, spanU, spanV)) {
      const sweep = sweeps.get(other);
      if (!sweep || other === ci) {
        continue;
      }
      const target = snapshot.chunks[other]!;
      const key = sweep.predecessor(
        chunk.origin[0]! - target.origin[0]! + u,
        chunk.origin[1]! - target.origin[1]! + v,
        spanU,
        spanV,
      );
      prior = Math.max(prior, key);
    }
    sweeps.get(ci)!.publish(ordinal, rank, prior, u, v, spanU, spanV);
  }
  for (const sweep of sweeps.values()) {
    sweep.finish(orders);
  }
  return orders;
}
