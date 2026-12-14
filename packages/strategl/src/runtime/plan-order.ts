import { check, typedArrayLength } from '../guards.js';
import type { ObjectColumns } from '../layout/columns.js';
import { boundary } from '../layout/grid.js';
import { f64AddUp } from '../layout/round-bounds.js';
import type { Chunk, SceneSnapshot } from '../layout/snapshot.js';
import type { SpatialIndex } from '../layout/spatial-index.js';

export interface CapturedPlanChunks {
  readonly chunkBounds: Float64Array;
  readonly chunkOrigins: readonly Float64Array<ArrayBuffer>[];
  readonly chunkNodes: readonly (ObjectColumns | null)[];
  readonly chunkLandmarks: readonly (ObjectColumns | null)[];
}

function rowCount(nodeCols: ObjectColumns | null, landmarkCols: ObjectColumns | null) {
  return (
    (nodeCols ? typedArrayLength(nodeCols.entityIndex) : 0) +
    (landmarkCols ? typedArrayLength(landmarkCols.entityIndex) : 0)
  );
}

function rankAt(
  nodeCols: ObjectColumns | null,
  landmarkCols: ObjectColumns | null,
  row: number,
  nodes: number,
) {
  const count = nodeCols ? typedArrayLength(nodeCols.entityIndex) : 0;
  if (row < count) {
    const id = nodeCols!.entityIndex[row];
    check(id !== undefined, 'Invalid or detached snapshot chunk');
    return id;
  }
  const id = landmarkCols?.entityIndex[row - count];
  check(id !== undefined, 'Invalid or detached snapshot chunk');
  return nodes + id;
}

interface OrderVisits {
  nodes: number;
  rows: number;
}

// A temporary sweep orders intersecting footprints in direct scenes.
// Submit layers in order, then chunks, then rows in their original order.
function overlapOrder(
  count: number,
  batches: number,
  visits?: OrderVisits,
): {
  put(
    rank: number,
    group: number,
    originU: number,
    originV: number,
    u: number,
    v: number,
    width: number,
    depth: number,
  ): void;
  resolve(unordered?: ReadonlySet<number>): Uint32Array | undefined;
} {
  const batch = new Uint32Array(count);
  const local = new Float64Array(count * 4);
  const boxes = new Uint32Array(count * 4);
  const origins = new Float64Array(batches * 2);
  function put(
    rank: number,
    group: number,
    originU: number,
    originV: number,
    u: number,
    v: number,
    width: number,
    depth: number,
  ) {
    const oi = group * 2;
    origins[oi] = originU;
    origins[oi + 1] = originV;
    batch[rank] = group;
    const i = 4 * rank;
    local[i] = u;
    local[i + 1] = v;
    local[i + 2] = width;
    local[i + 3] = depth;
  }

  // Only the order of the starts matters for interval intersection. Express
  // each span as a half-open range of start ranks. Both the tree and its
  // leaves then use the same comparisons, without rounding edges in world
  // space or losing precision on one axis when the other spans many chunks.
  function rankAxis(rows: Uint32Array, axis: 0 | 1) {
    function distance(a: number, b: number) {
      const delta = origins[batch[a]! * 2 + axis]! - origins[batch[b]! * 2 + axis]!;
      const x = local[4 * a + axis]!;
      const y = local[4 * b + axis]!;
      // Compare in the earlier chunk's frame in both directions.
      return delta < 0 ? x - (y - delta) : delta + x - y;
    }
    rows.sort(distance);
    let start = 0;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const at = 4 * row + axis;
      if (i && distance(row, rows[i - 1]!) !== 0) {
        start = i;
      }
      boxes[at] = start;
      const span = local[at + 2]!;
      let lo = i + 1;
      let hi = rows.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (distance(rows[mid]!, row) < span) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      boxes[at + 2] = lo;
    }
  }

  let buckets = 1;
  while (buckets * 8 < count) {
    buckets *= 2;
  }
  const heads = new Uint32Array(buckets);
  const links = new Uint32Array(count);
  const maxima = new Float64Array(2 * buckets);
  const bounds = new Uint32Array(4 * maxima.length);
  const keys = new Float64Array(count);

  // Coincident centers can hide disjoint wide and tall stacks. Partition
  // on the four edges in turn, retaining only the bucket of each row.
  function partition(rows: Uint32Array, node: number, axis: number) {
    if (node >= buckets) {
      for (const row of rows) {
        links[row] = node;
      }
      return;
    }
    rows.sort((a, b) => boxes[4 * a + axis]! - boxes[4 * b + axis]!);
    const mid = Math.floor(rows.length / 2);
    partition(rows.subarray(0, mid), 2 * node, (axis + 1) % 4);
    partition(rows.subarray(mid), 2 * node + 1, (axis + 1) % 4);
  }

  function publish(row: number, key: number) {
    keys[row] = key;
    // Each row is published once. Its bucket address can now hold the
    // previous active row of that bucket.
    const leaf = links[row]!;
    links[row] = heads[leaf - buckets]!;
    heads[leaf - buckets] = row + 1;
    const from = row * 4;
    for (let node = leaf; node; node >>>= 1) {
      const i = 4 * node;
      if (maxima[node]) {
        bounds[i] = Math.min(bounds[i]!, boxes[from]!);
        bounds[i + 1] = Math.min(bounds[i + 1]!, boxes[from + 1]!);
        bounds[i + 2] = Math.max(bounds[i + 2]!, boxes[from + 2]!);
        bounds[i + 3] = Math.max(bounds[i + 3]!, boxes[from + 3]!);
      } else {
        for (let d = 0; d < 4; d++) {
          bounds[i + d] = boxes[from + d]!;
        }
      }
      maxima[node] = Math.max(maxima[node]!, key);
    }
  }

  function successor(row: number) {
    const at = row * 4;
    function intersects(other: Uint32Array, i: number) {
      return (
        other[i]! < boxes[at + 2]! &&
        other[i + 1]! < boxes[at + 3]! &&
        other[i + 2]! > boxes[at]! &&
        other[i + 3]! > boxes[at + 1]!
      );
    }
    let best = 0;
    function visit(node: number) {
      if (visits) {
        visits.nodes++;
      }
      if (maxima[node]! <= best || !intersects(bounds, node * 4)) {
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
        if (key > best && intersects(boxes, 4 * child)) {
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
    rankAxis(rows, 0);
    rankAxis(rows, 1);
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
  captured?: CapturedPlanChunks,
): Map<number, Uint32Array> {
  const nodes = snapshot.nodes.length;
  const orders = new Map<number, Uint32Array>();
  let contiguous = true;
  let next = 0;
  let natural = true;
  const unordered = new Set<number>();
  const snapshotChunks = snapshot.chunks;
  const chunkOrigins = captured
    ? captured.chunkOrigins
    : snapshotChunks.map((chunk: Chunk) => chunk.origin);
  const chunkNodes = captured
    ? captured.chunkNodes
    : snapshotChunks.map((chunk: Chunk) => chunk.nodes);
  const chunkLandmarks = captured
    ? captured.chunkLandmarks
    : snapshotChunks.map((chunk: Chunk) => chunk.landmarks);
  for (let ci = 0; ci < snapshotChunks.length; ci++) {
    const nodeCols = chunkNodes[ci]!;
    const landmarkCols = chunkLandmarks[ci]!;
    const count = rowCount(nodeCols, landmarkCols);
    let previous = -1;
    for (let i = 0; i < count; i++) {
      const rank = rankAt(nodeCols, landmarkCols, i, nodes);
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
  }
  if (contiguous) {
    if (!natural) {
      const whole = new Uint32Array(0);
      for (let ci = 0; ci < snapshotChunks.length; ci++) {
        if (rowCount(chunkNodes[ci]!, chunkLandmarks[ci]!)) {
          orders.set(ci, whole);
        }
      }
    }
    return orders;
  }

  // With ordered columns, rows in separate grid cells can only compete
  // when at least one extends beyond its cell.
  let left = Infinity;
  let right = -Infinity;
  let front = Infinity;
  let back = -Infinity;
  for (let ci = 0; ci < snapshotChunks.length; ci++) {
    const chunk = snapshotChunks[ci]!;
    const origin = chunkOrigins[ci]!;
    const ou = origin[0];
    const ov = origin[1];
    check(ou !== undefined && ov !== undefined, 'Invalid or detached snapshot chunk');
    const width = boundary(snapshot.origin.u, chunk.cellU + 1) - ou;
    const depth = boundary(snapshot.origin.v, chunk.cellV + 1) - ov;
    for (const cols of [chunkNodes[ci]!, chunkLandmarks[ci]!]) {
      if (!cols) {
        continue;
      }
      const { entityIndex, u, v, spanU, spanV } = cols;
      for (let i = 0, len = typedArrayLength(entityIndex); i < len; i++) {
        const x = u[i];
        const y = v[i];
        const su = spanU[i];
        const sv = spanV[i];
        check(
          x !== undefined && y !== undefined && su !== undefined && sv !== undefined,
          'Invalid or detached snapshot chunk',
        );
        if (x >= 0 && y >= 0 && su <= width - x && sv <= depth - y) {
          continue;
        }
        left = Math.min(left, -f64AddUp(-ou, -x));
        right = Math.max(right, f64AddUp(ou, f64AddUp(x, su)));
        front = Math.min(front, -f64AddUp(-ov, -y));
        back = Math.max(back, f64AddUp(ov, f64AddUp(y, sv)));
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
  for (let ci = 0; ci < snapshotChunks.length; ci++) {
    const rows = rowCount(chunkNodes[ci]!, chunkLandmarks[ci]!);
    let minU: number;
    let minV: number;
    let maxU: number;
    let maxV: number;
    if (captured) {
      const bo = ci * 6;
      minU = captured.chunkBounds[bo]!;
      minV = captured.chunkBounds[bo + 1]!;
      maxU = captured.chunkBounds[bo + 3]!;
      maxV = captured.chunkBounds[bo + 4]!;
    } else {
      ({ minU, maxU, minV, maxV } = snapshotChunks[ci]!.bounds);
    }
    if (
      rows &&
      (unordered.has(ci) || (minU < right && minV < back && maxU > left && maxV > front))
    ) {
      chunks.push(ci);
      count += rows;
    }
  }
  if (chunks.length < 2 && !unordered.size) {
    return orders;
  }

  const subset = count < index.entityCount ? new Uint32Array(index.entityCount) : undefined;
  if (subset) {
    for (const ci of chunks) {
      const nodeCols = chunkNodes[ci]!;
      const landmarkCols = chunkLandmarks[ci]!;
      for (let i = 0, total = rowCount(nodeCols, landmarkCols); i < total; i++) {
        subset[rankAt(nodeCols, landmarkCols, i, nodes)] = 1;
      }
    }
    let position = 0;
    for (let i = 0; i < subset.length; i++) {
      if (subset[i]) {
        subset[i] = position++;
      }
    }
  }
  const sweep = overlapOrder(count, snapshotChunks.length, visits);
  let placed = 0;
  for (const ci of chunks) {
    const origin = chunkOrigins[ci]!;
    const originU = origin[0];
    const originV = origin[1];
    check(originU !== undefined && originV !== undefined, 'Invalid or detached snapshot chunk');
    for (let tableIndex = 0; tableIndex < 2; tableIndex++) {
      const cols = tableIndex === 0 ? chunkNodes[ci]! : chunkLandmarks[ci]!;
      if (!cols) {
        continue;
      }
      const { entityIndex, u, v, spanU, spanV } = cols;
      const rankOffset = tableIndex === 0 ? 0 : nodes;
      for (let i = 0, len = typedArrayLength(entityIndex); i < len; i++) {
        const entityId = entityIndex[i];
        const localU = u[i];
        const localV = v[i];
        const su = spanU[i];
        const sv = spanV[i];
        check(
          entityId !== undefined &&
            localU !== undefined &&
            localV !== undefined &&
            su !== undefined &&
            sv !== undefined,
          'Invalid or detached snapshot chunk',
        );
        const rank = rankOffset + entityId;
        const slot = subset ? subset[rank] : rank;
        check(slot !== undefined && slot < count, 'Invalid or detached snapshot chunk');
        sweep.put(slot, ci, originU, originV, localU, localV, su, sv);
        placed++;
      }
    }
  }
  check(placed === count, 'Invalid or detached snapshot chunk');
  const layers = sweep.resolve(unordered);
  if (layers) {
    for (const ci of chunks) {
      const nodeCols = chunkNodes[ci]!;
      const landmarkCols = chunkLandmarks[ci]!;
      const order = new Uint32Array(rowCount(nodeCols, landmarkCols));
      for (let i = 0; i < order.length; i++) {
        const rank = rankAt(nodeCols, landmarkCols, i, nodes);
        order[i] = layers[subset?.[rank] ?? rank]!;
      }
      orders.set(ci, order);
    }
  }
  return orders;
}
