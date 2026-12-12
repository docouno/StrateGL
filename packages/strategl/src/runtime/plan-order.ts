import { boundary } from '../layout/grid.js';
import type { Chunk, SceneSnapshot } from '../layout/snapshot.js';
import {
  decodeSpatialIndex,
  SPATIAL_NODE_SIZE,
  type DecodedSpatialIndex,
  type SpatialIndex,
} from '../layout/spatial-index.js';
import { queryFrustumChunks } from '../viewport/frustum.js';

const KINDS = ['nodes', 'landmarks'] as const;

function rowCount(chunk: Chunk) {
  return chunk.nodes.entityIndex.length + chunk.landmarks.entityIndex.length;
}

function rankAt(chunk: Chunk, row: number, nodes: number) {
  const count = chunk.nodes.entityIndex.length;
  return row < count
    ? chunk.nodes.entityIndex[row]!
    : nodes + chunk.landmarks.entityIndex[row - count]!;
}

// Ground can fill a neighboring chunk even when all of its objects are far
// from the protruding footprint. Search the local entity tree and stop at
// the first actual overlap. Its outward-rounded boxes are only a broad phase.
function overlaps(
  tree: DecodedSpatialIndex,
  ci: number,
  chunk: Chunk,
  u: number,
  v: number,
  spanU: number,
  spanV: number,
): boolean {
  const offset = tree.chunkEntityNodeOffsets[ci]!;
  const base = tree.chunkEntityLevelOffsets[ci]!;
  const top = tree.chunkEntityLevelOffsets[ci + 1]! - 1;
  const { entityTreeLevels: levels, entityTreeBoxes: boxes, entityTreeIndices: indices } = tree;
  function visit(level: number, start: number): boolean {
    const end = Math.min(start + SPATIAL_NODE_SIZE, levels[level]!);
    for (let node = start; node < end; node++) {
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
        if (visit(level - 1, child)) {
          return true;
        }
      } else {
        const n = chunk.nodes.entityIndex.length;
        const rows = child < n ? chunk.nodes : chunk.landmarks;
        const row = child < n ? child : child - n;
        if (rows.u[row]! - u > -rows.spanU[row]! && rows.v[row]! - v > -rows.spanV[row]!) {
          return true;
        }
      }
    }
    return false;
  }
  return top >= base && visit(top, top === base ? 0 : levels[top - 1]!);
}

/**
 * Each cross-chunk overlap has a protruding object. Cut both chunks' plan
 * runs at that object's source rank. Sorting runs by first rank then puts
 * every competitor on the correct side, regardless of unrelated rows.
 */
export function orderedPlanChunks(
  snapshot: SceneSnapshot,
  index: SpatialIndex,
): Map<number, Uint8Array> {
  const nodes = snapshot.nodes.length;
  const orders = new Map<number, Uint8Array>();
  const unsorted = new Set<number>();
  const whole = new Uint8Array(0);
  let contiguous = true;
  let next = 0;
  let natural = true;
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
          unsorted.add(ci);
        }
      }
      previous = rank;
    }
  });
  // When ranks form whole chunks, their order alone handles every overlap.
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
  // Imported snapshots can store rows out of source order. Only consecutive
  // ranks can be grouped in those chunks, regardless of spatial overlap.
  for (const ci of unsorted) {
    const chunk = snapshot.chunks[ci]!;
    const cuts = new Uint8Array(rowCount(chunk));
    for (let i = 1; i < cuts.length; i++) {
      cuts[i] = Number(rankAt(chunk, i, nodes) !== rankAt(chunk, i - 1, nodes) + 1);
    }
    orders.set(ci, cuts);
  }
  // Keep one marker per possible row boundary, even when many protrusions
  // or neighboring chunks require the same cut.
  function split(ci: number, rank: number) {
    if (unsorted.has(ci)) {
      return;
    }
    const chunk = snapshot.chunks[ci]!;
    const count = rowCount(chunk);
    if (!orders.has(ci)) {
      orders.set(ci, whole);
    }
    if (rank <= rankAt(chunk, 0, nodes) || rank > rankAt(chunk, count - 1, nodes)) {
      return;
    }
    let low = 1;
    let high = count - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (rankAt(chunk, mid, nodes) < rank) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    let cuts = orders.get(ci)!;
    if (cuts === whole) {
      cuts = new Uint8Array(count);
      orders.set(ci, cuts);
    }
    cuts[low] = 1;
  }
  const tree = decodeSpatialIndex(index);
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
    for (const kind of KINDS) {
      const rows = chunk[kind];
      for (let i = 0; i < rows.entityIndex.length; i++) {
        const u = rows.u[i]!;
        const v = rows.v[i]!;
        const spanU = rows.spanU[i]!;
        const spanV = rows.spanV[i]!;
        if (u >= 0 && v >= 0 && u + spanU <= width && v + spanV <= depth) {
          continue;
        }
        const rank = rows.entityIndex[i]! + (kind === 'nodes' ? 0 : snapshot.nodes.length);
        query.centerU = ou + (u + spanU / 2);
        query.centerV = ov + (v + spanV / 2);
        query.widthCss = spanU;
        query.heightCss = spanV;
        for (const other of queryFrustumChunks(index, query, options)) {
          if (other === ci) {
            continue;
          }
          const target = snapshot.chunks[other]!;
          const localU = ou - target.origin[0]! + u;
          const localV = ov - target.origin[1]! + v;
          if (overlaps(tree, other, target, localU, localV, spanU, spanV)) {
            split(other, rank);
            // No break before a protrusion that precedes the entire neighbor.
            // Those following it can all share the same break after its last row.
            if (unsorted.has(other)) {
              split(ci, rank);
            } else {
              const first = rankAt(target, 0, nodes);
              const last = rankAt(target, rowCount(target) - 1, nodes);
              split(ci, rank < first ? 0 : Math.min(rank, last + 1));
            }
          }
        }
      }
    }
  });
  return orders;
}
