import {
  hilbertKey,
  quantize,
  RADIX_SORT_THRESHOLD,
  radixSortIndices,
  SPATIAL_NODE_SIZE,
} from '../layout/packed-tree.js';
import { ISO_HEIGHT, lower, upper } from '../viewport/geometry.js';

/**
 * Compact internal-only Hilbert R-Tree over focus-item centers.
 * Stores AABBs and pre-order index ranges only for internal buckets (level >= 1,
 * fan-out 16), keeping memory proportional to N/16 while preserving exact O(log N)
 * branch-and-bound queries for both global and container-subtree directional steps.
 */
export interface FocusSpatialTree {
  readonly leafOrder: Uint32Array;
  readonly nodeBoxes: Float64Array;
  readonly nodeOrderRanges: Uint32Array;
  readonly levelBounds: Uint32Array;
}

// Preorder extrema only bound a bucket's contents. Its half-open Hilbert
// interval identifies exactly which leaves belong to it.
type IncludeRange = (
  first: number,
  last: number,
  tree: FocusSpatialTree,
  leafStart: number,
  leafEnd: number,
) => boolean;

class SearchHeap {
  size = 0;
  nodes = new Uint32Array(256);
  levels = new Uint8Array(256);
  cones = new Uint8Array(256);
  scores = new Float64Array(256);

  clear(): void {
    this.size = 0;
  }

  push(node: number, level: number, cone: number, score: number): void {
    const pos = this.size++;
    if (pos === this.nodes.length) {
      this.grow();
    }
    this.nodes[pos] = node;
    this.levels[pos] = level;
    this.cones[pos] = cone;
    this.scores[pos] = score;
    this.siftUp(pos);
  }

  pop(): void {
    const last = --this.size;
    if (last > 0) {
      this.nodes[0] = this.nodes[last]!;
      this.levels[0] = this.levels[last]!;
      this.cones[0] = this.cones[last]!;
      this.scores[0] = this.scores[last]!;
      this.siftDown(0);
    }
  }

  private better(a: number, b: number): boolean {
    const ca = this.cones[a]!;
    const cb = this.cones[b]!;
    return ca !== cb ? ca > cb : this.scores[a]! < this.scores[b]!;
  }

  private swap(a: number, b: number): void {
    const n = this.nodes[a]!;
    this.nodes[a] = this.nodes[b]!;
    this.nodes[b] = n;
    const l = this.levels[a]!;
    this.levels[a] = this.levels[b]!;
    this.levels[b] = l;
    const c = this.cones[a]!;
    this.cones[a] = this.cones[b]!;
    this.cones[b] = c;
    const s = this.scores[a]!;
    this.scores[a] = this.scores[b]!;
    this.scores[b] = s;
  }

  private siftUp(pos: number): void {
    while (pos > 0) {
      const parent = (pos - 1) >> 1;
      if (!this.better(pos, parent)) {
        break;
      }
      this.swap(pos, parent);
      pos = parent;
    }
  }

  private siftDown(pos: number): void {
    const size = this.size;
    while (true) {
      const left = pos * 2 + 1;
      if (left >= size) {
        break;
      }
      const right = left + 1;
      const best = right < size && this.better(right, left) ? right : left;
      if (!this.better(best, pos)) {
        break;
      }
      this.swap(pos, best);
      pos = best;
    }
  }

  private grow(): void {
    const next = this.nodes.length * 2;
    const nodes = new Uint32Array(next);
    const levels = new Uint8Array(next);
    const cones = new Uint8Array(next);
    const scores = new Float64Array(next);
    nodes.set(this.nodes);
    levels.set(this.levels);
    cones.set(this.cones);
    scores.set(this.scores);
    this.nodes = nodes;
    this.levels = levels;
    this.cones = cones;
    this.scores = scores;
  }
}

const EMPTY_F64 = /* @__PURE__ */ new Float64Array(0);
const EMPTY_U32 = /* @__PURE__ */ new Uint32Array(0);
// Smallest positive normal Float64: below this, sx*sx + sy*sy loses mantissa precision and
// Math.sqrt(d2) can understate Math.hypot(sx, sy), so nearest() switches to Math.hypot.
const MIN_NORMAL_D2 = 2 ** -1022;

// Both queries are synchronous internal scans with no user callbacks, so scratch is non-reentrant.
const sharedHeap = /* @__PURE__ */ new SearchHeap();
const projectedBox = /* @__PURE__ */ new Float64Array(4);

/** Projects a node's 3D AABB into [sxLo, sxHi, syLo, syHi] in projectedBox; returns false on NaN. */
function projectNodeBox(
  nodeBoxes: Float64Array,
  node: number,
  u: number,
  v: number,
  z: number,
  iso: boolean,
): boolean {
  const bo = node * 6;
  const duLo = nodeBoxes[bo]! - u;
  const duHi = nodeBoxes[bo + 3]! - u;
  const dvLo = nodeBoxes[bo + 1]! - v;
  const dvHi = nodeBoxes[bo + 4]! - v;
  let sxLo: number;
  let sxHi: number;
  let syLo: number;
  let syHi: number;
  if (iso) {
    const dzLo = nodeBoxes[bo + 2]! - z;
    const dzHi = nodeBoxes[bo + 5]! - z;
    sxLo = lower(duLo - dvHi);
    sxHi = upper(duHi - dvLo);
    syLo = lower(duLo * 0.5 + dvLo * 0.5 - ISO_HEIGHT * dzHi);
    syHi = upper(duHi * 0.5 + dvHi * 0.5 - ISO_HEIGHT * dzLo);
  } else {
    sxLo = duLo;
    sxHi = duHi;
    syLo = dvLo;
    syHi = dvHi;
  }
  if (Number.isNaN(sxLo) || Number.isNaN(sxHi) || Number.isNaN(syLo) || Number.isNaN(syHi)) {
    return false;
  }
  projectedBox[0] = sxLo;
  projectedBox[1] = sxHi;
  projectedBox[2] = syLo;
  projectedBox[3] = syHi;
  return true;
}

/** Sorts leaf orders by Hilbert key in a separate frame so sort scratch is released before tree allocation. */
function sortLeafOrder(
  orders: Uint32Array,
  centers: Float64Array,
  regionAt?: (order: number) => number,
): Uint32Array {
  const n = orders.length;
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < n; i++) {
    const base = orders[i]! * 3;
    const u = centers[base]!;
    const v = centers[base + 1]!;
    minU = Math.min(minU, u);
    maxU = Math.max(maxU, u);
    minV = Math.min(minV, v);
    maxV = Math.max(maxV, v);
  }
  const halfU = maxU * 0.5 - minU * 0.5;
  const halfV = maxV * 0.5 - minV * 0.5;
  const keys = new Uint32Array(n);
  const leafOrder = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const base = orders[i]! * 3;
    keys[i] = hilbertKey(
      quantize(centers[base]!, minU, halfU),
      quantize(centers[base + 1]!, minV, halfV),
    );
    leafOrder[i] = i;
  }
  const scratch = new Uint32Array(n);
  const counts = new Uint32Array(256);
  radixSortIndices(leafOrder, keys, scratch, counts);
  if (regionAt) {
    // Keep every region contiguous even when adjacent strips quantize to
    // the same Hilbert keys. Stable sorting preserves locality within each.
    for (let i = 0; i < n; i++) {
      keys[i] = regionAt(orders[i]!) + 1;
    }
    radixSortIndices(leafOrder, keys, scratch, counts);
  }
  for (let i = 0; i < n; i++) {
    leafOrder[i] = orders[leafOrder[i]!]!;
  }
  return leafOrder;
}

export function buildFocusSpatialTree(
  orders: Uint32Array,
  centers: Float64Array,
  regionAt?: (order: number) => number,
): FocusSpatialTree {
  const n = orders.length;
  if (n < RADIX_SORT_THRESHOLD) {
    return {
      leafOrder: orders,
      nodeBoxes: EMPTY_F64,
      nodeOrderRanges: EMPTY_U32,
      levelBounds: EMPTY_U32,
    };
  }

  const leafOrder = sortLeafOrder(orders, centers, regionAt);

  let levelCount = 0;
  let totalNodes = 0;
  let current = n;
  while (current > 1) {
    current = Math.ceil(current / SPATIAL_NODE_SIZE);
    totalNodes += current;
    levelCount++;
  }
  const levelBounds = new Uint32Array(levelCount + 1);
  const nodeBoxes = new Float64Array(totalNodes * 6);
  const nodeOrderRanges = new Uint32Array(totalNodes * 2);

  const count0 = Math.ceil(n / SPATIAL_NODE_SIZE);
  levelBounds[0] = 0;
  levelBounds[1] = count0;
  for (let p = 0; p < count0; p++) {
    const first = p * SPATIAL_NODE_SIZE;
    const end = Math.min(n, first + SPATIAL_NODE_SIZE);
    const o0 = leafOrder[first]!;
    const c0 = o0 * 3;
    let bMinU = centers[c0]!;
    let bMaxU = bMinU;
    let bMinV = centers[c0 + 1]!;
    let bMaxV = bMinV;
    let bMinZ = centers[c0 + 2]!;
    let bMaxZ = bMinZ;
    let minOrd = o0;
    let maxOrd = o0;
    for (let i = first + 1; i < end; i++) {
      const ord = leafOrder[i]!;
      const c = ord * 3;
      const cu = centers[c]!;
      const cv = centers[c + 1]!;
      const cz = centers[c + 2]!;
      bMinU = Math.min(bMinU, cu);
      bMaxU = Math.max(bMaxU, cu);
      bMinV = Math.min(bMinV, cv);
      bMaxV = Math.max(bMaxV, cv);
      bMinZ = Math.min(bMinZ, cz);
      bMaxZ = Math.max(bMaxZ, cz);
      minOrd = Math.min(minOrd, ord);
      maxOrd = Math.max(maxOrd, ord);
    }
    const bo = p * 6;
    nodeBoxes[bo] = bMinU;
    nodeBoxes[bo + 1] = bMinV;
    nodeBoxes[bo + 2] = bMinZ;
    nodeBoxes[bo + 3] = bMaxU;
    nodeBoxes[bo + 4] = bMaxV;
    nodeBoxes[bo + 5] = bMaxZ;
    nodeOrderRanges[p * 2] = minOrd;
    nodeOrderRanges[p * 2 + 1] = maxOrd;
  }

  for (let lvl = 1; lvl < levelCount; lvl++) {
    const childStart = levelBounds[lvl - 1]!;
    const childEnd = levelBounds[lvl]!;
    const parentStart = childEnd;
    const parentCount = Math.ceil((childEnd - childStart) / SPATIAL_NODE_SIZE);
    levelBounds[lvl + 1] = parentStart + parentCount;
    for (let p = 0; p < parentCount; p++) {
      const first = childStart + p * SPATIAL_NODE_SIZE;
      const end = Math.min(childEnd, first + SPATIAL_NODE_SIZE);
      const fb = first * 6;
      let bMinU = nodeBoxes[fb]!;
      let bMinV = nodeBoxes[fb + 1]!;
      let bMinZ = nodeBoxes[fb + 2]!;
      let bMaxU = nodeBoxes[fb + 3]!;
      let bMaxV = nodeBoxes[fb + 4]!;
      let bMaxZ = nodeBoxes[fb + 5]!;
      let minOrd = nodeOrderRanges[first * 2]!;
      let maxOrd = nodeOrderRanges[first * 2 + 1]!;
      for (let child = first + 1; child < end; child++) {
        const cb = child * 6;
        bMinU = Math.min(bMinU, nodeBoxes[cb]!);
        bMinV = Math.min(bMinV, nodeBoxes[cb + 1]!);
        bMinZ = Math.min(bMinZ, nodeBoxes[cb + 2]!);
        bMaxU = Math.max(bMaxU, nodeBoxes[cb + 3]!);
        bMaxV = Math.max(bMaxV, nodeBoxes[cb + 4]!);
        bMaxZ = Math.max(bMaxZ, nodeBoxes[cb + 5]!);
        minOrd = Math.min(minOrd, nodeOrderRanges[child * 2]!);
        maxOrd = Math.max(maxOrd, nodeOrderRanges[child * 2 + 1]!);
      }
      const parent = parentStart + p;
      const pb = parent * 6;
      nodeBoxes[pb] = bMinU;
      nodeBoxes[pb + 1] = bMinV;
      nodeBoxes[pb + 2] = bMinZ;
      nodeBoxes[pb + 3] = bMaxU;
      nodeBoxes[pb + 4] = bMaxV;
      nodeBoxes[pb + 5] = bMaxZ;
      nodeOrderRanges[parent * 2] = minOrd;
      nodeOrderRanges[parent * 2 + 1] = maxOrd;
    }
  }

  return { leafOrder, nodeBoxes, nodeOrderRanges, levelBounds };
}

function includesNode(
  tree: FocusSpatialTree,
  node: number,
  lvl: number,
  start: number,
  end: number,
  include: IncludeRange | undefined,
): boolean {
  const first = Math.max(start, tree.nodeOrderRanges[node * 2]!);
  const last = Math.min(end - 1, tree.nodeOrderRanges[node * 2 + 1]!);
  if (first > last) {
    return false;
  }
  if (!include) {
    return true;
  }
  const width = SPATIAL_NODE_SIZE ** (lvl + 1);
  const leafStart = (node - tree.levelBounds[lvl]!) * width;
  return include(first, last, tree, leafStart, leafStart + width);
}

function enqueueDirectionNode(
  tree: FocusSpatialTree,
  node: number,
  lvl: number,
  u: number,
  v: number,
  z: number,
  iso: boolean,
  horizontal: boolean,
  sign: number,
  weight: number,
  start: number,
  end: number,
  best: number,
  bestCone: boolean,
  bestScore: number,
  include: IncludeRange | undefined,
): void {
  if (!includesNode(tree, node, lvl, start, end, include)) {
    return;
  }
  if (!projectNodeBox(tree.nodeBoxes, node, u, v, z, iso)) {
    sharedHeap.push(node, lvl, 1, 0);
    return;
  }
  const sxLo = projectedBox[0]!;
  const sxHi = projectedBox[1]!;
  const syLo = projectedBox[2]!;
  const syHi = projectedBox[3]!;
  const alongLo = horizontal ? (sign > 0 ? sxLo : -sxHi) : sign > 0 ? syLo : -syHi;
  const alongHi = horizontal ? (sign > 0 ? sxHi : -sxLo) : sign > 0 ? syHi : -syLo;
  if (!(alongHi > 1e-9)) {
    return;
  }
  const otherLo = horizontal ? syLo : sxLo;
  const otherHi = horizontal ? syHi : sxHi;
  const acrossMin = otherLo > 0 ? otherLo : otherHi < 0 ? -otherHi : 0;
  const canBeInCone = acrossMin <= alongHi;
  if (bestCone && !canBeInCone) {
    return;
  }
  const minAlong = alongLo > 1e-9 ? alongLo : 1e-9;
  const effectiveAlong = bestCone && acrossMin > minAlong ? acrossMin : minAlong;
  const minScore = lower(effectiveAlong + weight * acrossMin);
  if (best >= 0 && canBeInCone === bestCone && minScore > bestScore) {
    return;
  }
  sharedHeap.push(node, lvl, canBeInCone ? 1 : 0, minScore);
}

function enqueueNearestNode(
  tree: FocusSpatialTree,
  node: number,
  lvl: number,
  u: number,
  v: number,
  z: number,
  iso: boolean,
  start: number,
  end: number,
  best: number,
  bestRadius: number,
  include: IncludeRange | undefined,
): void {
  if (!includesNode(tree, node, lvl, start, end, include)) {
    return;
  }
  let minDist = 0;
  if (projectNodeBox(tree.nodeBoxes, node, u, v, z, iso)) {
    const sxLo = projectedBox[0]!;
    const sxHi = projectedBox[1]!;
    const syLo = projectedBox[2]!;
    const syHi = projectedBox[3]!;
    const dx = sxLo > 0 ? sxLo : sxHi < 0 ? -sxHi : 0;
    const dy = syLo > 0 ? syLo : syHi < 0 ? -syHi : 0;
    minDist = lower(Math.hypot(dx, dy));
  }
  if (best >= 0 && minDist > bestRadius) {
    return;
  }
  sharedHeap.push(node, lvl, 1, minDist);
}

export function queryDirection(
  tree: FocusSpatialTree,
  centers: Float64Array,
  u: number,
  v: number,
  z: number,
  iso: boolean,
  horizontal: boolean,
  sign: number,
  weight: number,
  start: number,
  end: number,
  include?: IncludeRange,
): number {
  const { leafOrder, levelBounds } = tree;
  const n = leafOrder.length;
  if (n === 0 || start >= end) {
    return -1;
  }

  let best = -1;
  let bestCone = false;
  let bestScore = Infinity;
  let bestAcross = Infinity;
  let bestAlong = Infinity;
  const flat = levelBounds.length === 0;

  try {
    if (!flat) {
      const top = levelBounds.length - 2;
      enqueueDirectionNode(
        tree,
        levelBounds[top]!,
        top,
        u,
        v,
        z,
        iso,
        horizontal,
        sign,
        weight,
        start,
        end,
        best,
        bestCone,
        bestScore,
        include,
      );
    }
    for (;;) {
      let first = 0;
      let limit = n;
      if (!flat) {
        limit = -1;
        while (sharedHeap.size > 0) {
          const entryCone = sharedHeap.cones[0] === 1;
          if (bestCone && !entryCone) {
            return best;
          }
          if (best >= 0 && entryCone === bestCone && sharedHeap.scores[0]! > bestScore) {
            return best;
          }
          const node = sharedHeap.nodes[0]!;
          const lvl = sharedHeap.levels[0]!;
          sharedHeap.pop();
          const localIdx = node - levelBounds[lvl]!;
          if (lvl === 0) {
            first = localIdx * SPATIAL_NODE_SIZE;
            limit = Math.min(n, first + SPATIAL_NODE_SIZE);
            break;
          }
          const childBase = levelBounds[lvl - 1]!;
          const childFirst = childBase + localIdx * SPATIAL_NODE_SIZE;
          const childLimit = Math.min(levelBounds[lvl]!, childFirst + SPATIAL_NODE_SIZE);
          for (let child = childFirst; child < childLimit; child++) {
            enqueueDirectionNode(
              tree,
              child,
              lvl - 1,
              u,
              v,
              z,
              iso,
              horizontal,
              sign,
              weight,
              start,
              end,
              best,
              bestCone,
              bestScore,
              include,
            );
          }
        }
        if (limit < 0) {
          return best;
        }
      }
      for (let cursor = first; cursor < limit; cursor++) {
        const i = leafOrder[cursor]!;
        if (i < start || i >= end || (include && !include(i, i, tree, cursor, cursor + 1))) {
          continue;
        }
        const base = i * 3;
        const du = centers[base]! - u;
        const dv = centers[base + 1]! - v;
        const sx = iso ? du - dv : du;
        const sy = iso ? du * 0.5 + dv * 0.5 - ISO_HEIGHT * (centers[base + 2]! - z) : dv;
        const along = (horizontal ? sx : sy) * sign;
        if (!(along > 1e-9)) {
          continue;
        }
        const across = Math.abs(horizontal ? sy : sx);
        if (!(across >= 0)) {
          continue;
        }
        const inCone = across <= along;
        const score = along + weight * across;
        if (
          best < 0 ||
          (inCone !== bestCone
            ? inCone
            : score < bestScore ||
              (score === bestScore &&
                (across < bestAcross ||
                  (across === bestAcross &&
                    (along < bestAlong || (along === bestAlong && i < best))))))
        ) {
          best = i;
          bestCone = inCone;
          bestScore = score;
          bestAcross = across;
          bestAlong = along;
        }
      }
      if (flat) {
        return best;
      }
    }
  } finally {
    sharedHeap.clear();
  }
}

export function queryNearest(
  tree: FocusSpatialTree,
  centers: Float64Array,
  u: number,
  v: number,
  z: number,
  iso: boolean,
  start: number,
  end: number,
  include?: IncludeRange,
): number {
  const { leafOrder, levelBounds } = tree;
  const n = leafOrder.length;
  if (n === 0 || start >= end) {
    return -1;
  }

  let best = -1;
  let bestDistance = Infinity;
  let bestRadius = Infinity;
  let useHypot = false;
  const flat = levelBounds.length === 0;

  try {
    if (!flat) {
      const top = levelBounds.length - 2;
      enqueueNearestNode(
        tree,
        levelBounds[top]!,
        top,
        u,
        v,
        z,
        iso,
        start,
        end,
        best,
        bestRadius,
        include,
      );
    }
    for (;;) {
      let first = 0;
      let limit = n;
      if (!flat) {
        limit = -1;
        while (sharedHeap.size > 0) {
          if (best >= 0 && sharedHeap.scores[0]! > bestRadius) {
            return best;
          }
          const node = sharedHeap.nodes[0]!;
          const lvl = sharedHeap.levels[0]!;
          sharedHeap.pop();
          const localIdx = node - levelBounds[lvl]!;
          if (lvl === 0) {
            first = localIdx * SPATIAL_NODE_SIZE;
            limit = Math.min(n, first + SPATIAL_NODE_SIZE);
            break;
          }
          const childBase = levelBounds[lvl - 1]!;
          const childFirst = childBase + localIdx * SPATIAL_NODE_SIZE;
          const childLimit = Math.min(levelBounds[lvl]!, childFirst + SPATIAL_NODE_SIZE);
          for (let child = childFirst; child < childLimit; child++) {
            enqueueNearestNode(
              tree,
              child,
              lvl - 1,
              u,
              v,
              z,
              iso,
              start,
              end,
              best,
              bestRadius,
              include,
            );
          }
        }
        if (limit < 0) {
          return best;
        }
      }
      for (let cursor = first; cursor < limit; cursor++) {
        const i = leafOrder[cursor]!;
        if (i < start || i >= end || (include && !include(i, i, tree, cursor, cursor + 1))) {
          continue;
        }
        const base = i * 3;
        const du = centers[base]! - u;
        const dv = centers[base + 1]! - v;
        const sx = iso ? du - dv : du;
        const sy = iso ? du * 0.5 + dv * 0.5 - ISO_HEIGHT * (centers[base + 2]! - z) : dv;
        if (!useHypot) {
          const d2 = sx * sx + sy * sy;
          if (Number.isFinite(d2) && (d2 >= MIN_NORMAL_D2 || (sx === 0 && sy === 0))) {
            if (best < 0 || d2 < bestDistance || (d2 === bestDistance && i < best)) {
              best = i;
              bestDistance = d2;
              bestRadius = upper(Math.sqrt(d2));
            }
            continue;
          }
          useHypot = true;
          if (best >= 0) {
            const bb = best * 3;
            const bdu = centers[bb]! - u;
            const bdv = centers[bb + 1]! - v;
            const bsx = iso ? bdu - bdv : bdu;
            const bsy = iso ? bdu * 0.5 + bdv * 0.5 - ISO_HEIGHT * (centers[bb + 2]! - z) : bdv;
            bestDistance = Math.hypot(bsx, bsy);
            bestRadius = upper(bestDistance);
          }
        }
        const distance = Math.hypot(sx, sy);
        if (best < 0 || distance < bestDistance || (distance === bestDistance && i < best)) {
          best = i;
          bestDistance = distance;
          bestRadius = upper(distance);
        }
      }
      if (flat) {
        return best;
      }
    }
  } finally {
    sharedHeap.clear();
  }
}
