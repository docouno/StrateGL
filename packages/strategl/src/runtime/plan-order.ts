import { boundary } from '../layout/grid.js';
import { f64AddUp } from '../layout/round-bounds.js';
import type { Chunk, SceneSnapshot } from '../layout/snapshot.js';
import type { SpatialIndex } from '../layout/spatial-index.js';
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

// Center sorting can mix wide and tall footprints in every bucket even
// when none intersects a query. Partition on the four edges in turn.
// Only chunks participating in the source-order sweep need this scratch.
function partition(chunk: Chunk, buckets: number, parents: Uint32Array) {
  const count = parents.length;
  const rows = new Uint32Array(count);
  const edges = new Float64Array(count * 4);
  let row = 0;
  for (const { entityIndex, u, v, spanU, spanV } of [chunk.nodes, chunk.landmarks]) {
    for (let i = 0; i < entityIndex.length; i++) {
      rows[row] = row;
      edges[row] = u[i]! + spanU[i]!;
      edges[count + row] = v[i]! + spanV[i]!;
      edges[2 * count + row] = u[i]!;
      edges[3 * count + row] = v[i]!;
      row++;
    }
  }
  function split(node: number, first: number, end: number, axis: number) {
    if (node >= buckets) {
      for (let i = first; i < end; i++) {
        parents[rows[i]!] = node;
      }
      return;
    }
    const offset = axis * count;
    rows.subarray(first, end).sort((a, b) => edges[offset + a]! - edges[offset + b]!);
    const mid = Math.floor((first + end) / 2);
    split(2 * node, first, mid, (axis + 1) % 4);
    split(2 * node + 1, mid, end, (axis + 1) % 4);
  }
  split(1, 0, count, 0);
}

// A row can share its chunk's current submission key unless an earlier,
// overlapping row in another chunk must precede it. Track active bounds
// and the highest key under each node of a temporary binary tree.
function sweepChunk(ci: number, chunk: Chunk, imported?: Uint32Array) {
  const count = rowCount(chunk);
  const keys = new Uint32Array(count);
  let buckets = 1;
  while (buckets * 8 < count) {
    buckets *= 2;
  }
  const maxima = new Uint32Array(2 * buckets);
  const bounds = new Float64Array(4 * maxima.length);
  const heads = new Uint32Array(buckets);
  const links = new Uint32Array(count);
  if (buckets > 1) {
    partition(chunk, buckets, links);
  } else {
    links.fill(1);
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
    // Each row is published once. Its bucket address can now hold the
    // preceding row in that bucket, newest (highest key) first.
    const leaf = links[row]!;
    links[row] = heads[leaf - buckets]!;
    heads[leaf - buckets] = row + 1;
    for (let node = leaf; node; node >>>= 1) {
      const i = 4 * node;
      if (maxima[node]) {
        bounds[i] = Math.min(bounds[i]!, u);
        bounds[i + 1] = Math.min(bounds[i + 1]!, v);
        bounds[i + 2] = Math.max(bounds[i + 2]!, right);
        bounds[i + 3] = Math.max(bounds[i + 3]!, back);
      } else {
        bounds[i] = u;
        bounds[i + 1] = v;
        bounds[i + 2] = right;
        bounds[i + 3] = back;
      }
      maxima[node] = highest;
    }
  }

  function predecessor(u: number, v: number, spanU: number, spanV: number): number {
    let best = 0;
    function visit(node: number) {
      const i = node * 4;
      if (
        maxima[node]! <= best ||
        bounds[i]! - u >= spanU ||
        bounds[i + 1]! - v >= spanV ||
        bounds[i + 2]! <= u ||
        bounds[i + 3]! <= v
      ) {
        return;
      }
      if (node < buckets) {
        const left = 2 * node;
        const right = left + 1;
        const leftFirst = maxima[left]! >= maxima[right]!;
        visit(leftFirst ? left : right);
        visit(leftFirst ? right : left);
        return;
      }
      const n = chunk.nodes.entityIndex.length;
      for (let child = heads[node - buckets]! - 1; child >= 0; child = links[child]! - 1) {
        const key = keys[child]!;
        if (key <= best) {
          break;
        }
        const rows = child < n ? chunk.nodes : chunk.landmarks;
        const row = child < n ? child : child - n;
        const du = rows.u[row]! - u;
        const dv = rows.v[row]! - v;
        if (du < spanU && dv < spanV && du > -rows.spanU[row]! && dv > -rows.spanV[row]!) {
          best = key;
          break;
        }
      }
    }

    visit(1);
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

  const locations = new Uint32Array(index.entityCount * 2);
  const sweeps = new Map<number, ReturnType<typeof sweepChunk>>();
  for (const ci of candidates) {
    const chunk = snapshot.chunks[ci]!;
    sweeps.set(ci, sweepChunk(ci, chunk, orders.get(ci)));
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
