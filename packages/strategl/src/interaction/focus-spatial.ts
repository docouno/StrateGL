import type { FocusChange } from './focus-order.js';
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
 * Internal nodes store AABBs and stable preorder ranges for branch-and-bound
 * searches across the map or inside one container subtree. Placement keeps a
 * variable-size bucket per occupied chunk and refits the two changed paths.
 */
export interface FocusSpatialTree {
  readonly leafOrder: Uint32Array;
  readonly nodeBoxes: Float64Array;
  readonly nodeOrderRanges: Uint32Array;
  readonly levelBounds: Uint32Array;
  readonly groups?: readonly (readonly number[] | undefined)[];
  position?(entry: number): number;
  move?(changes: readonly FocusChange[]): void;
}

interface EditableGroups {
  readonly origins: readonly Float64Array[];
  chunk(entry: number): number;
  position(this: void, entry: number): number;
}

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
function sortLeafOrder(orders: Uint32Array, centers: Float64Array): Uint32Array {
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
  for (let i = 0; i < n; i++) {
    leafOrder[i] = orders[leafOrder[i]!]!;
  }
  return leafOrder;
}

export function buildFocusSpatialTree(
  orders: Uint32Array,
  centers: Float64Array,
  editable?: EditableGroups,
): FocusSpatialTree {
  const n = orders.length;
  if (n < RADIX_SORT_THRESHOLD) {
    return {
      leafOrder: orders,
      nodeBoxes: EMPTY_F64,
      nodeOrderRanges: EMPTY_U32,
      levelBounds: EMPTY_U32,
      ...(editable && { position: editable.position }),
    };
  }

  // Physical chunks already bound the number of grid rows. Group their
  // origins once, including empty chunks. Moving entries between groups
  // keeps search boxes tight even after many long-distance moves.
  const groups = editable && chunkGroups(orders, centers.length / 3, editable);
  const leafOrder = groups ? orders : sortLeafOrder(orders, centers);
  const count0 = groups?.rows.length ?? Math.ceil(n / SPATIAL_NODE_SIZE);
  const levels = [0, count0];
  let totalNodes = count0;
  for (let count = count0; count > 1;) {
    count = Math.ceil(count / SPATIAL_NODE_SIZE);
    totalNodes += count;
    levels.push(totalNodes);
  }
  const levelBounds = Uint32Array.from(levels);
  const nodeBoxes = new Float64Array(totalNodes * 6);
  const nodeOrderRanges = new Uint32Array(totalNodes * 2);
  for (let level = 0; level < levels.length - 1; level++) {
    for (let node = levels[level]!; node < levels[level + 1]!; node++) {
      refit(node, level);
    }
  }

  function refit(node: number, level: number): void {
    const group = level === 0 && groups ? (groups.rows[node] ?? EMPTY_U32) : undefined;
    const entries = group ?? leafOrder;
    const offset = level === 0 ? 0 : levelBounds[level - 1]!;
    const first = group ? 0 : offset + (node - levelBounds[level]!) * SPATIAL_NODE_SIZE;
    const limit = level === 0 ? entries.length : levelBounds[level]!;
    const end = group ? limit : Math.min(limit, first + SPATIAL_NODE_SIZE);
    let minU = Infinity;
    let minV = Infinity;
    let minZ = Infinity;
    let maxU = -Infinity;
    let maxV = -Infinity;
    let maxZ = -Infinity;
    let minOrder = 0xffffffff;
    let maxOrder = 0;
    for (let i = first; i < end; i++) {
      if (level === 0) {
        const entry = entries[i]!;
        const c = entry * 3;
        const u = centers[c]!;
        const v = centers[c + 1]!;
        const z = centers[c + 2]!;
        minU = Math.min(minU, u);
        minV = Math.min(minV, v);
        minZ = Math.min(minZ, z);
        maxU = Math.max(maxU, u);
        maxV = Math.max(maxV, v);
        maxZ = Math.max(maxZ, z);
        minOrder = Math.min(minOrder, entry);
        maxOrder = Math.max(maxOrder, entry);
      } else {
        const b = i * 6;
        minU = Math.min(minU, nodeBoxes[b]!);
        minV = Math.min(minV, nodeBoxes[b + 1]!);
        minZ = Math.min(minZ, nodeBoxes[b + 2]!);
        maxU = Math.max(maxU, nodeBoxes[b + 3]!);
        maxV = Math.max(maxV, nodeBoxes[b + 4]!);
        maxZ = Math.max(maxZ, nodeBoxes[b + 5]!);
        minOrder = Math.min(minOrder, nodeOrderRanges[i * 2]!);
        maxOrder = Math.max(maxOrder, nodeOrderRanges[i * 2 + 1]!);
      }
    }
    const b = node * 6;
    nodeBoxes[b] = minU;
    nodeBoxes[b + 1] = minV;
    nodeBoxes[b + 2] = minZ;
    nodeBoxes[b + 3] = maxU;
    nodeBoxes[b + 4] = maxV;
    nodeBoxes[b + 5] = maxZ;
    nodeOrderRanges[node * 2] = minOrder;
    nodeOrderRanges[node * 2 + 1] = maxOrder;
  }

  const tree = { leafOrder, nodeBoxes, nodeOrderRanges, levelBounds };
  if (!groups || !editable) {
    return tree;
  }
  return {
    ...tree,
    groups: groups.rows,
    position: editable.position,
    move(changes) {
      // A traversal built after acceptance can already group the old centers
      // by the new chunks. Both participants still need a refit on presentation.
      const first = changes[0]!.entry;
      const second = changes[1];
      let from = groups.leaves[first]!;
      let to = second ? groups.leaves[second.entry]! : groups.byChunk[editable.chunk(first)]!;
      for (const { entry } of changes) {
        const source = groups.leaves[entry]!;
        const destination = groups.byChunk[editable.chunk(entry)]!;
        if (source !== destination) {
          const previous = groups.rows[source]!;
          previous[previous.indexOf(entry)] = previous[previous.length - 1]!;
          previous.pop();
          if (!previous.length) {
            groups.rows[source] = undefined;
          }
          (groups.rows[destination] ??= []).push(entry);
          groups.leaves[entry] = destination;
        }
      }
      for (let level = 0; level < levelBounds.length - 1; level++) {
        refit(from, level);
        if (to !== from) {
          refit(to, level);
        }
        const start = levelBounds[level]!;
        const next = levelBounds[level + 1]!;
        from = next + Math.floor((from - start) / SPATIAL_NODE_SIZE);
        to = next + Math.floor((to - start) / SPATIAL_NODE_SIZE);
      }
    },
  };
}

function chunkGroups(orders: Uint32Array, count: number, editable: EditableGroups) {
  const { origins } = editable;
  const keys = new Uint32Array(origins.length);
  const points = new Float64Array(origins.length * 3);
  for (let i = 0; i < origins.length; i++) {
    keys[i] = i;
    points[i * 3] = origins[i]![0]!;
    points[i * 3 + 1] = origins[i]![1]!;
  }
  const sorted = sortLeafOrder(keys, points);
  const byChunk = new Uint32Array(origins.length);
  for (let i = 0; i < sorted.length; i++) {
    byChunk[sorted[i]!] = i;
  }
  const rows = new Array<number[] | undefined>(origins.length);
  const leaves = new Uint32Array(count);
  for (const entry of orders) {
    const leaf = byChunk[editable.chunk(entry)]!;
    (rows[leaf] ??= []).push(entry);
    leaves[entry] = leaf;
  }
  return { byChunk, rows, leaves };
}

function earlier(tree: FocusSpatialTree, entry: number, best: number): boolean {
  return tree.position ? tree.position(entry) < tree.position(best) : entry < best;
}

function intersectsOrder(
  tree: FocusSpatialTree,
  node: number,
  start: number,
  end: number,
): boolean {
  return tree.nodeOrderRanges[node * 2]! < end && tree.nodeOrderRanges[node * 2 + 1]! >= start;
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
): void {
  if (!intersectsOrder(tree, node, start, end)) {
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
): void {
  if (!intersectsOrder(tree, node, start, end)) {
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
      );
    }
    for (;;) {
      let entries: ArrayLike<number> = leafOrder;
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
            if (tree.groups) {
              entries = tree.groups[localIdx]!;
              limit = entries.length;
            } else {
              first = localIdx * SPATIAL_NODE_SIZE;
              limit = Math.min(n, first + SPATIAL_NODE_SIZE);
            }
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
            );
          }
        }
        if (limit < 0) {
          return best;
        }
      }
      for (let cursor = first; cursor < limit; cursor++) {
        const i = entries[cursor]!;
        if (i < start || i >= end) {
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
                    (along < bestAlong || (along === bestAlong && earlier(tree, i, best)))))))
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
      enqueueNearestNode(tree, levelBounds[top]!, top, u, v, z, iso, start, end, best, bestRadius);
    }
    for (;;) {
      let entries: ArrayLike<number> = leafOrder;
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
            if (tree.groups) {
              entries = tree.groups[localIdx]!;
              limit = entries.length;
            } else {
              first = localIdx * SPATIAL_NODE_SIZE;
              limit = Math.min(n, first + SPATIAL_NODE_SIZE);
            }
            break;
          }
          const childBase = levelBounds[lvl - 1]!;
          const childFirst = childBase + localIdx * SPATIAL_NODE_SIZE;
          const childLimit = Math.min(levelBounds[lvl]!, childFirst + SPATIAL_NODE_SIZE);
          for (let child = childFirst; child < childLimit; child++) {
            enqueueNearestNode(tree, child, lvl - 1, u, v, z, iso, start, end, best, bestRadius);
          }
        }
        if (limit < 0) {
          return best;
        }
      }
      for (let cursor = first; cursor < limit; cursor++) {
        const i = entries[cursor]!;
        if (i < start || i >= end) {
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
            if (best < 0 || d2 < bestDistance || (d2 === bestDistance && earlier(tree, i, best))) {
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
        if (
          best < 0 ||
          distance < bestDistance ||
          (distance === bestDistance && earlier(tree, i, best))
        ) {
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
