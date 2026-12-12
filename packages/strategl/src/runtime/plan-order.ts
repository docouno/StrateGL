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

export interface PlanOrder {
  readonly cuts: number[];
  unsorted: boolean;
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
): Map<number, PlanOrder> {
  const tree = decodeSpatialIndex(index);
  const orders = new Map<number, PlanOrder>();
  function order(i: number): PlanOrder {
    let entry = orders.get(i);
    if (!entry) {
      entry = { cuts: [], unsorted: false };
      orders.set(i, entry);
    }
    return entry;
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
  snapshot.chunks.forEach((chunk, ci) => {
    const ou = chunk.origin[0]!;
    const ov = chunk.origin[1]!;
    const width = boundary(snapshot.origin.u, chunk.cellU + 1) - ou;
    const depth = boundary(snapshot.origin.v, chunk.cellV + 1) - ov;
    for (const kind of KINDS) {
      const rows = chunk[kind];
      for (let i = 0; i < rows.entityIndex.length; i++) {
        if (i > 0 && rows.entityIndex[i]! < rows.entityIndex[i - 1]!) {
          order(ci).unsorted = true;
        }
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
        let split = false;
        for (const other of queryFrustumChunks(index, query, options)) {
          if (other === ci) {
            continue;
          }
          const target = snapshot.chunks[other]!;
          const localU = ou - target.origin[0]! + u;
          const localV = ov - target.origin[1]! + v;
          if (overlaps(tree, other, target, localU, localV, spanU, spanV)) {
            order(other).cuts.push(rank);
            split = true;
          }
        }
        if (split) {
          order(ci).cuts.push(rank);
        }
      }
    }
  });
  for (const { cuts } of orders.values()) {
    cuts.sort((a, b) => a - b);
  }
  return orders;
}
