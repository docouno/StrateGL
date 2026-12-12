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

// A neighboring chunk may contain only ground at the query point. Resolve
// the exact competing rows through the existing spatial index.
function visitOverlaps(
  tree: DecodedSpatialIndex,
  ci: number,
  chunk: Chunk,
  box: { u: number; v: number; spanU: number; spanV: number; rank: number },
  nodes: number,
  sorted: boolean,
  match: (row: number) => void,
): void {
  const { u, v, spanU, spanV, rank } = box;
  const offset = tree.chunkEntityNodeOffsets[ci]!;
  const base = tree.chunkEntityLevelOffsets[ci]!;
  const top = tree.chunkEntityLevelOffsets[ci + 1]! - 1;
  const { entityTreeLevels: levels, entityTreeBoxes: boxes, entityTreeIndices: indices } = tree;
  function intersects(child: number): boolean {
    const n = chunk.nodes.entityIndex.length;
    const rows = child < n ? chunk.nodes : chunk.landmarks;
    const row = child < n ? child : child - n;
    const du = rows.u[row]! - u;
    const dv = rows.v[row]! - v;
    return du < spanU && dv < spanV && du > -rows.spanU[row]! && dv > -rows.spanV[row]!;
  }
  // In a dense stack the adjacent ranks alone can prove both constraints.
  // All earlier rows precede the predecessor, all later rows follow the
  // successor. Fall back to the spatial query when either row is unrelated.
  function adjacentRanks(): boolean {
    let low = 0;
    const count = rowCount(chunk);
    let high = count;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (rankAt(chunk, mid, nodes) < rank) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    if ((low > 0 && !intersects(low - 1)) || (low < count && !intersects(low))) {
      return false;
    }
    if (low) {
      match(low - 1);
    }
    if (low < count) {
      match(low);
    }
    return true;
  }
  function visit(level: number, start: number): void {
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
        if (level === top && sorted && adjacentRanks()) {
          return;
        }
        visit(level - 1, child);
      } else if (intersects(child)) {
        match(child);
      }
    }
  }
  if (top >= base) {
    visit(top, top === base ? 0 : levels[top - 1]!);
  }
}

/**
 * Each cross-chunk overlap has a protruding object. For every later row
 * record the greatest source rank it must follow. Cut a run only when its
 * first rank no longer satisfies that bound. The cuts cost at most one
 * marker per row, regardless of how many objects cover the same point.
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
  const lowerBounds = new Map<number, Uint32Array>();
  let inOrder = !unsorted.size;
  function follow(ci: number, row: number, previous: number) {
    if (unsorted.has(ci)) {
      return;
    }
    const chunk = snapshot.chunks[ci]!;
    if (previous < rankAt(chunk, 0, nodes)) {
      return;
    }
    let bounds = lowerBounds.get(ci);
    if (!bounds) {
      bounds = new Uint32Array(rowCount(chunk));
      lowerBounds.set(ci, bounds);
    }
    bounds[row] = Math.max(bounds[row]!, previous + 1);
  }
  const tree = decodeSpatialIndex(index);
  const box = { u: 0, v: 0, spanU: 0, spanV: 0, rank: 0 };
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
    for (const kind of KINDS) {
      const rows = chunk[kind];
      for (let i = 0; i < rows.entityIndex.length; i++, ordinal++) {
        const u = rows.u[i]!;
        const v = rows.v[i]!;
        const spanU = rows.spanU[i]!;
        const spanV = rows.spanV[i]!;
        if (u >= 0 && v >= 0 && u + spanU <= width && v + spanV <= depth) {
          continue;
        }
        const rank = rankAt(chunk, ordinal, nodes);
        box.rank = rank;
        box.spanU = spanU;
        box.spanV = spanV;
        query.centerU = ou + (u + spanU / 2);
        query.centerV = ov + (v + spanV / 2);
        query.widthCss = spanU;
        query.heightCss = spanV;
        for (const other of queryFrustumChunks(index, query, options)) {
          if (other === ci) {
            continue;
          }
          const target = snapshot.chunks[other]!;
          box.u = ou - target.origin[0]! + u;
          box.v = ov - target.origin[1]! + v;
          visitOverlaps(tree, other, target, box, nodes, !unsorted.has(other), (row) => {
            if (!orders.has(ci)) {
              orders.set(ci, whole);
            }
            if (!orders.has(other)) {
              orders.set(other, whole);
            }
            const rival = rankAt(target, row, nodes);
            const first = rank < rival;
            if (first ? ci > other : ci < other) {
              inOrder = false;
            }
            if (first) {
              follow(other, row, rank);
            } else {
              follow(ci, ordinal, rival);
            }
          });
        }
      }
    }
  });
  if (inOrder) {
    orders.clear();
    return orders;
  }
  for (const [ci, bounds] of lowerBounds) {
    const chunk = snapshot.chunks[ci]!;
    const cuts = new Uint8Array(bounds.length);
    let first = rankAt(chunk, 0, nodes);
    for (let row = 1; row < bounds.length; row++) {
      if (first < bounds[row]!) {
        cuts[row] = 1;
        first = rankAt(chunk, row, nodes);
      }
    }
    orders.set(ci, cuts);
  }
  return orders;
}
