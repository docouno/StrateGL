import { boundary } from '../layout/grid.js';
import { f64AddUp } from '../layout/round-bounds.js';
import type { Chunk, SceneSnapshot } from '../layout/snapshot.js';
import type { SpatialIndex } from '../layout/spatial-index.js';

function rowCount(chunk: Chunk) {
  return chunk.nodes.entityIndex.length + chunk.landmarks.entityIndex.length;
}

function rankAt(chunk: Chunk, row: number, nodes: number) {
  const count = chunk.nodes.entityIndex.length;
  return row < count
    ? chunk.nodes.entityIndex[row]!
    : nodes + chunk.landmarks.entityIndex[row - count]!;
}

interface OrderVisits {
  nodes: number;
  rows: number;
}

// A temporary sweep orders intersecting footprints. Each row has a batch
// (chunk in plan, or region membership inside a mixed chunk). Submit layers
// in order, then batches in order, then rows in their original order.
export function overlapOrder(
  count: number,
  batches: number,
  visits?: OrderVisits,
): {
  put(
    rank: number,
    group: number,
    origin: Chunk['origin'],
    u: number,
    v: number,
    width: number,
    depth: number,
  ): void;
  resolve(unordered?: ReadonlySet<number>): Uint32Array | undefined;
} {
  const batch = new Uint32Array(count);
  const local = new Float64Array(count * 4);
  const boxes = new Float64Array(count * 4);
  const origins = new Array<Chunk['origin']>(batches);
  function put(
    rank: number,
    group: number,
    origin: Chunk['origin'],
    u: number,
    v: number,
    width: number,
    depth: number,
  ) {
    origins[group] = origin;
    batch[rank] = group;
    const i = 4 * rank;
    local[i] = u;
    local[i + 1] = v;
    local[i + 2] = width;
    local[i + 3] = depth;
    boxes[i] = -f64AddUp(-origin[0]!, -u);
    boxes[i + 1] = -f64AddUp(-origin[1]!, -v);
    boxes[i + 2] = f64AddUp(origin[0]!, f64AddUp(u, width));
    boxes[i + 3] = f64AddUp(origin[1]!, f64AddUp(v, depth));
  }

  let buckets = 1;
  while (buckets * 8 < count) {
    buckets *= 2;
  }
  const heads = new Uint32Array(buckets);
  const links = new Uint32Array(count);
  const maxima = new Float64Array(2 * buckets);
  const bounds = new Float64Array(4 * maxima.length);
  const anchors = new Array<Chunk['origin'] | undefined>(maxima.length);
  const keys = new Float64Array(count);

  // Coincident centers can hide disjoint wide and tall stacks. Partition
  // on the four edges in turn, retaining only the bucket of each row.
  function partition(rows: Uint32Array, node: number, axis: number) {
    if (node >= buckets) {
      const first = origins[batch[rows[0]!]!]!;
      let common = true;
      for (const row of rows) {
        links[row] = node;
        common &&= origins[batch[row]!] === first;
      }
      if (common) {
        anchors[node] = first;
      }
      return;
    }
    rows.sort((a, b) => boxes[4 * a + axis]! - boxes[4 * b + axis]!);
    const mid = Math.floor(rows.length / 2);
    partition(rows.subarray(0, mid), 2 * node, (axis + 1) % 4);
    partition(rows.subarray(mid), 2 * node + 1, (axis + 1) % 4);
    if (anchors[2 * node] === anchors[2 * node + 1]) {
      anchors[node] = anchors[2 * node];
    }
  }

  function publish(row: number, key: number) {
    keys[row] = key;
    // Each row is published once. Its bucket address can now hold the
    // previous active row of that bucket.
    const leaf = links[row]!;
    links[row] = heads[leaf - buckets]!;
    heads[leaf - buckets] = row + 1;
    const from = row * 4;
    // Outward rounding in world space can make touching stacks appear to
    // overlap. Keep exact local starts up to the first mixed subtree.
    let u = local[from]!;
    let v = local[from + 1]!;
    let right = f64AddUp(u, local[from + 2]!);
    let back = f64AddUp(v, local[from + 3]!);
    for (let node = leaf; node; node >>>= 1) {
      if (!anchors[node]) {
        u = boxes[from]!;
        v = boxes[from + 1]!;
        right = boxes[from + 2]!;
        back = boxes[from + 3]!;
      }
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
      maxima[node] = Math.max(maxima[node]!, key);
    }
  }

  function successor(row: number) {
    const at = row * 4;
    const origin = origins[batch[row]!]!;
    let best = 0;
    function visit(node: number) {
      if (visits) {
        visits.nodes++;
      }
      if (maxima[node]! <= best) {
        return;
      }
      const i = node * 4;
      const anchor = anchors[node];
      if (anchor) {
        const u = origin[0]! - anchor[0]! + local[at]!;
        const v = origin[1]! - anchor[1]! + local[at + 1]!;
        if (
          bounds[i]! - u >= local[at + 2]! ||
          bounds[i + 1]! - v >= local[at + 3]! ||
          bounds[i + 2]! <= u ||
          bounds[i + 3]! <= v
        ) {
          return;
        }
      } else if (
        bounds[i]! >= boxes[at + 2]! ||
        bounds[i + 1]! >= boxes[at + 3]! ||
        bounds[i + 2]! <= boxes[at]! ||
        bounds[i + 3]! <= boxes[at + 1]!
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
      for (let child = heads[node - buckets]! - 1; child >= 0; child = links[child]! - 1) {
        if (visits) {
          visits.rows++;
        }
        const key = keys[child]!;
        if (key <= best) {
          continue;
        }
        // Use the child's local frame, as in the subtree test above.
        const j = 4 * child;
        const other = origins[batch[child]!]!;
        const du = local[j]! - (origin[0]! - other[0]! + local[at]!);
        const dv = local[j + 1]! - (origin[1]! - other[1]! + local[at + 1]!);
        if (
          du < local[at + 2]! &&
          dv < local[at + 3]! &&
          du > -local[j + 2]! &&
          dv > -local[j + 3]!
        ) {
          best = key;
          if (best === maxima[node]) {
            break;
          }
        }
      }
    }
    visit(1);
    return best;
  }

  function resolve(unordered?: ReadonlySet<number>) {
    const rows = new Uint32Array(count);
    for (let i = 0; i < count; i++) {
      rows[i] = i;
    }
    partition(rows, 1, 2);
    // Work back from the last submission. Larger keys draw earlier. A
    // batch can use the same layer as its earliest overlapping successor
    // if their natural order already satisfies the constraint.
    let conflict = false;
    for (let rank = count - 1; rank >= 0; rank--) {
      const next = successor(rank);
      const group = batch[rank]!;
      const priority = batches - group;
      let layer = 0;
      if (next) {
        layer = Math.floor((next - 1) / batches);
        const rival = next - layer * batches;
        if (priority < rival || (priority === rival && unordered?.has(group))) {
          layer++;
        }
        conflict ||= priority !== rival || !!unordered?.has(group);
      }
      publish(rank, layer * batches + priority);
      rows[rank] = count - layer;
    }
    return conflict ? rows : undefined;
  }
  return { put, resolve };
}

export function orderedPlanChunks(
  snapshot: SceneSnapshot,
  index: SpatialIndex,
  visits?: OrderVisits,
): Map<number, Uint32Array> {
  const nodes = snapshot.nodes.length;
  const orders = new Map<number, Uint32Array>();
  let contiguous = true;
  let next = 0;
  let natural = true;
  const unordered = new Set<number>();
  snapshot.chunks.forEach((chunk, ci) => {
    const count = rowCount(chunk);
    let previous = -1;
    for (let i = 0; i < count; i++) {
      const rank = rankAt(chunk, i, nodes);
      if (rank !== next++) {
        natural = false;
      }
      if (i && rank !== previous + 1) {
        contiguous = false;
        if (rank < previous) {
          unordered.add(ci);
        }
      }
      previous = rank;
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

  // With ordered columns, rows in separate grid cells can only compete
  // when at least one extends beyond its cell.
  let left = Infinity;
  let right = -Infinity;
  let front = Infinity;
  let back = -Infinity;
  for (const chunk of snapshot.chunks) {
    const ou = chunk.origin[0]!;
    const ov = chunk.origin[1]!;
    const width = boundary(snapshot.origin.u, chunk.cellU + 1) - ou;
    const depth = boundary(snapshot.origin.v, chunk.cellV + 1) - ov;
    for (const { entityIndex, u, v, spanU, spanV } of [chunk.nodes, chunk.landmarks]) {
      for (let i = 0; i < entityIndex.length; i++) {
        const x = u[i]!;
        const y = v[i]!;
        if (x >= 0 && y >= 0 && spanU[i]! <= width - x && spanV[i]! <= depth - y) {
          continue;
        }
        left = Math.min(left, -f64AddUp(-ou, -x));
        right = Math.max(right, f64AddUp(ou, f64AddUp(x, spanU[i]!)));
        front = Math.min(front, -f64AddUp(-ov, -y));
        back = Math.max(back, f64AddUp(ov, f64AddUp(y, spanV[i]!)));
      }
    }
  }
  if (left === Infinity && !unordered.size) {
    return orders;
  }

  // Include all rows of a participating chunk. Intra-chunk overlaps can
  // carry an ordering constraint beyond the overhang itself. One union
  // query avoids enumerating chunk pairs when many long strips coincide.
  const chunks: number[] = [];
  let count = 0;
  snapshot.chunks.forEach((chunk, ci) => {
    const { minU, maxU, minV, maxV } = chunk.bounds;
    if (
      rowCount(chunk) &&
      (unordered.has(ci) || (minU < right && minV < back && maxU > left && maxV > front))
    ) {
      chunks.push(ci);
      count += rowCount(chunk);
    }
  });
  if (chunks.length < 2 && !unordered.size) {
    return orders;
  }

  const subset = count < index.entityCount ? new Uint32Array(index.entityCount) : undefined;
  if (subset) {
    for (const ci of chunks) {
      const chunk = snapshot.chunks[ci]!;
      for (let i = 0; i < rowCount(chunk); i++) {
        subset[rankAt(chunk, i, nodes)] = 1;
      }
    }
    let position = 0;
    for (let i = 0; i < subset.length; i++) {
      if (subset[i]) {
        subset[i] = position++;
      }
    }
  }
  const sweep = overlapOrder(count, snapshot.chunks.length, visits);
  for (const ci of chunks) {
    const chunk = snapshot.chunks[ci]!;
    let ordinal = 0;
    for (const { entityIndex, u, v, spanU, spanV } of [chunk.nodes, chunk.landmarks]) {
      for (let i = 0; i < entityIndex.length; i++) {
        const rank = rankAt(chunk, ordinal++, nodes);
        sweep.put(subset?.[rank] ?? rank, ci, chunk.origin, u[i]!, v[i]!, spanU[i]!, spanV[i]!);
      }
    }
  }
  const layers = sweep.resolve(unordered);
  if (layers) {
    for (const ci of chunks) {
      const chunk = snapshot.chunks[ci]!;
      const order = new Uint32Array(rowCount(chunk));
      for (let i = 0; i < order.length; i++) {
        const rank = rankAt(chunk, i, nodes);
        order[i] = layers[subset?.[rank] ?? rank]!;
      }
      orders.set(ci, order);
    }
  }
  return orders;
}
