import { check } from '../guards.js';
import type { Bounds } from './snapshot.js';
import { drain } from './steps.js';

export const SPATIAL_NODE_SIZE = 16;
export const RADIX_SORT_THRESHOLD = 64;
// Bound each pass by rows, including the children folded into internal nodes.
export const INDEX_BATCH = 2048;

export interface PackedTree {
  readonly boxes: Float32Array | Float64Array;
  readonly indices: Uint32Array;
  readonly levels: Uint32Array;
  readonly dimensions: 2 | 3;
}

export function treeNodeCount(leaves: number): number {
  let nodes = leaves;
  while (leaves > SPATIAL_NODE_SIZE) {
    leaves = Math.ceil(leaves / SPATIAL_NODE_SIZE);
    nodes += leaves;
  }
  return nodes;
}

export function treeLevelCount(leaves: number): number {
  let levels = leaves > 0 ? 1 : 0;
  while (leaves > SPATIAL_NODE_SIZE) {
    leaves = Math.ceil(leaves / SPATIAL_NODE_SIZE);
    levels++;
  }
  return levels;
}

export function hilbertKey(x: number, y: number): number {
  let key = 0;
  for (let bit = 0x8000; bit !== 0; bit >>>= 1) {
    const rx = (x & bit) === 0 ? 0 : 1;
    const ry = (y & bit) === 0 ? 0 : 1;
    key = 4 * key + ((3 * rx) ^ ry);
    if (ry === 0) {
      if (rx === 1) {
        x = 0xffff - x;
        y = 0xffff - y;
      }
      const swapped = x;
      x = y;
      y = swapped;
    }
  }
  return key;
}

export function quantize(center: number, min: number, halfSpan: number): number {
  if (halfSpan === 0) {
    return 0;
  }
  return Math.min(
    0xffff,
    Math.max(0, Math.floor(0xffff * ((center * 0.5 - min * 0.5) / halfSpan))),
  );
}

/** Stable in-place sort by unsigned 32-bit key for small trees, preserving index order on ties. */
function insertionSortIndices(leafIndices: Uint32Array, keys: Uint32Array): void {
  const n = leafIndices.length;
  for (let i = 1; i < n; i++) {
    const idx = leafIndices[i]!;
    const key = keys[idx]!;
    let j = i - 1;
    while (j >= 0 && keys[leafIndices[j]!]! > key) {
      leafIndices[j + 1] = leafIndices[j]!;
      j--;
    }
    leafIndices[j + 1] = idx;
  }
}

/** Stable 8-bit LSD radix sort by unsigned 32-bit key, preserving original index order on ties. */
export function radixSortIndices(...args: Parameters<typeof radixSortSteps>): void {
  drain(radixSortSteps(...args));
}

function* radixSortSteps(
  leafIndices: Uint32Array,
  keys: Uint32Array,
  scratch: Uint32Array,
  counts: Uint32Array,
): Generator<void, void> {
  const n = leafIndices.length;
  let src = leafIndices;
  let dst = scratch;
  for (let shift = 0; shift < 32; shift += 8) {
    counts.fill(0);
    for (let start = 0; start < n; start += INDEX_BATCH) {
      if (start) {
        yield;
      }
      const stop = Math.min(start + INDEX_BATCH, n);
      for (let i = start; i < stop; i++) {
        counts[(keys[src[i]!]! >>> shift) & 0xff]!++;
      }
    }
    let uniform = false;
    let sum = 0;
    for (let b = 0; b < 256; b++) {
      const count = counts[b]!;
      if (count === n) {
        uniform = true;
        break;
      }
      counts[b] = sum;
      sum += count;
    }
    if (uniform) {
      continue;
    }
    for (let start = 0; start < n; start += INDEX_BATCH) {
      if (start) {
        yield;
      }
      const stop = Math.min(start + INDEX_BATCH, n);
      for (let i = start; i < stop; i++) {
        const idx = src[i]!;
        const bucket = (keys[idx]! >>> shift) & 0xff;
        dst[counts[bucket]!++] = idx;
      }
    }
    const next = src;
    src = dst;
    dst = next;
  }
  if (src !== leafIndices) {
    leafIndices.set(src.subarray(0, n));
  }
}

function packSmallTree(
  { boxes, indices, levels, dimensions }: PackedTree,
  nodeOffset: number,
  levelOffset: number,
  leafCount: number,
  leaves: Float32Array | Float64Array,
): void {
  if (!leafCount) {
    return;
  }
  for (let i = 0; i < leafCount; i++) {
    indices[nodeOffset + i] = i;
  }
  const stride = 2 * dimensions;
  const total = leafCount * stride;
  boxes.set(total === leaves.length ? leaves : leaves.subarray(0, total), nodeOffset * stride);
  levels[levelOffset] = leafCount;
}

function coverChildren(
  boxes: PackedTree['boxes'],
  dimensions: number,
  parent: number,
  first: number,
  end: number,
): void {
  const stride = 2 * dimensions;
  const target = parent * stride;
  const source = first * stride;
  for (let axis = 0; axis < dimensions; axis++) {
    const hi = axis + dimensions;
    let min = boxes[source + axis]!;
    let max = boxes[source + hi]!;
    for (let child = first + 1; child < end; child++) {
      const offset = child * stride;
      min = Math.min(min, boxes[offset + axis]!);
      max = Math.max(max, boxes[offset + hi]!);
    }
    boxes[target + axis] = min;
    boxes[target + hi] = max;
  }
}

/** Refit one leaf of a fixed partition by its original, pre-sort index. */
export function createTreeRefit({
  boxes,
  levels,
  indices,
}: PackedTree & { readonly dimensions: 3; readonly boxes: Float64Array }): (
  index: number,
  bounds: Bounds,
) => void {
  const positions = new Uint32Array(levels[0] ?? 0);
  for (let i = 0; i < positions.length; i++) {
    positions[indices[i]!] = i;
  }
  return (index: number, bounds: Bounds): void => {
    let node = positions[index]!;
    const offset = node * 6;
    if (
      boxes[offset] === bounds.minU &&
      boxes[offset + 1] === bounds.minV &&
      boxes[offset + 2] === bounds.minZ &&
      boxes[offset + 3] === bounds.maxU &&
      boxes[offset + 4] === bounds.maxV &&
      boxes[offset + 5] === bounds.maxHeightZ
    ) {
      return;
    }
    boxes[offset] = bounds.minU;
    boxes[offset + 1] = bounds.minV;
    boxes[offset + 2] = bounds.minZ;
    boxes[offset + 3] = bounds.maxU;
    boxes[offset + 4] = bounds.maxV;
    boxes[offset + 5] = bounds.maxHeightZ;
    let start = 0;
    for (let level = 0; level + 1 < levels.length; level++) {
      const end = levels[level]!;
      node = end + Math.floor((node - start) / SPATIAL_NODE_SIZE);
      const first = indices[node]!;
      coverChildren(boxes, 3, node, first, Math.min(end, first + SPATIAL_NODE_SIZE));
      start = end;
    }
  };
}

export function packTree(
  tree: PackedTree,
  nodeOffset: number,
  levelOffset: number,
  leafCount: number,
  leaves: Float32Array | Float64Array,
  keys: Uint32Array,
  scratch: Uint32Array,
  radixCounts: Uint32Array,
): void {
  if (leafCount <= SPATIAL_NODE_SIZE) {
    packSmallTree(tree, nodeOffset, levelOffset, leafCount, leaves);
    return;
  }
  drain(
    packTreeSteps(tree, nodeOffset, levelOffset, leafCount, leaves, keys, scratch, radixCounts),
  );
}

/** Writes a bottom-up tree. Node and level pointers are relative to the tree's own slices. */
export function* packTreeSteps(
  tree: PackedTree,
  nodeOffset: number,
  levelOffset: number,
  leafCount: number,
  leaves: Float32Array | Float64Array,
  keys: Uint32Array,
  scratch: Uint32Array,
  radixCounts: Uint32Array,
): Generator<void, void> {
  if (leafCount <= SPATIAL_NODE_SIZE) {
    packSmallTree(tree, nodeOffset, levelOffset, leafCount, leaves);
    return;
  }
  const { boxes, indices, levels, dimensions } = tree;
  const stride = 2 * dimensions;
  const leafIndices = indices.subarray(nodeOffset, nodeOffset + leafCount);
  let minU = Infinity;
  let minV = Infinity;
  let maxU = -Infinity;
  let maxV = -Infinity;
  for (let start = 0; start < leafCount; start += INDEX_BATCH) {
    if (start) {
      yield;
    }
    const stop = Math.min(start + INDEX_BATCH, leafCount);
    for (let leaf = start; leaf < stop; leaf++) {
      leafIndices[leaf] = leaf;
      const i = leaf * stride;
      const u = leaves[i]! * 0.5 + leaves[i + dimensions]! * 0.5;
      const v = leaves[i + 1]! * 0.5 + leaves[i + dimensions + 1]! * 0.5;
      minU = Math.min(minU, u);
      maxU = Math.max(maxU, u);
      minV = Math.min(minV, v);
      maxV = Math.max(maxV, v);
    }
  }
  const halfU = maxU * 0.5 - minU * 0.5;
  const halfV = maxV * 0.5 - minV * 0.5;
  for (let start = 0; start < leafCount; start += INDEX_BATCH) {
    if (start) {
      yield;
    }
    const stop = Math.min(start + INDEX_BATCH, leafCount);
    for (let i = start; i < stop; i++) {
      const offset = i * stride;
      const u = leaves[offset]! * 0.5 + leaves[offset + dimensions]! * 0.5;
      const v = leaves[offset + 1]! * 0.5 + leaves[offset + dimensions + 1]! * 0.5;
      keys[i] = hilbertKey(quantize(u, minU, halfU), quantize(v, minV, halfV));
    }
  }
  if (leafCount >= RADIX_SORT_THRESHOLD) {
    yield* radixSortSteps(leafIndices, keys, scratch, radixCounts);
  } else {
    insertionSortIndices(leafIndices, keys);
  }

  for (let start = 0; start < leafCount; start += INDEX_BATCH) {
    if (start) {
      yield;
    }
    const stop = Math.min(start + INDEX_BATCH, leafCount);
    for (let i = start; i < stop; i++) {
      const source = leafIndices[i]! * stride;
      const target = (nodeOffset + i) * stride;
      for (let field = 0; field < stride; field++) {
        boxes[target + field] = leaves[source + field]!;
      }
    }
  }

  let first = 0;
  let end = leafCount;
  let level = levelOffset;
  levels[level++] = end;
  while (end - first > SPATIAL_NODE_SIZE) {
    let parent = end;
    for (let child = first; child < end; child += SPATIAL_NODE_SIZE, parent++) {
      if (child !== first && !((child - first) % INDEX_BATCH)) {
        yield;
      }
      indices[nodeOffset + parent] = child;
      const childEnd = Math.min(end, child + SPATIAL_NODE_SIZE);
      coverChildren(
        boxes,
        dimensions,
        nodeOffset + parent,
        nodeOffset + child,
        nodeOffset + childEnd,
      );
    }
    first = end;
    end = parent;
    levels[level++] = end;
  }
}

export function* validatePackedTree(
  { boxes, indices, levels, dimensions }: PackedTree,
  leafCount: number,
  nodeOffset: number,
  nodeCount: number,
  levelOffset: number,
  levelCount: number,
): Generator<void, void> {
  check(
    treeNodeCount(leafCount) === nodeCount && treeLevelCount(leafCount) === levelCount,
    'Invalid spatial tree size',
  );
  if (leafCount === 0) {
    return;
  }

  const seen = new Uint8Array(leafCount);
  const stride = 2 * dimensions;
  for (let i = nodeOffset; i < nodeOffset + nodeCount; i++) {
    if (i !== nodeOffset && !((i - nodeOffset) % INDEX_BATCH)) {
      yield;
    }
    const offset = i * stride;
    for (let axis = 0; axis < dimensions; axis++) {
      const lo = boxes[offset + axis]!;
      const hi = boxes[offset + axis + dimensions]!;
      check(
        Number.isFinite(lo) && Number.isFinite(hi) && lo <= hi && (axis !== 2 || lo >= 0),
        'Invalid spatial tree bounds',
      );
    }
    if (i - nodeOffset < leafCount) {
      const index = indices[i]!;
      check(index < leafCount && !seen[index], 'Invalid spatial tree leaf index');
      seen[index] = 1;
    }
  }

  let first = 0;
  let end = leafCount;
  for (let level = 0; level < levelCount; level++) {
    check(levels[levelOffset + level] === end, 'Invalid spatial tree level offset');
    if (level + 1 === levelCount) {
      break;
    }
    let parent = end;
    for (let child = first; child < end; child += SPATIAL_NODE_SIZE, parent++) {
      if (child !== first && !((child - first) % INDEX_BATCH)) {
        yield;
      }
      check(indices[nodeOffset + parent] === child, 'Invalid spatial tree child index');
      const target = (nodeOffset + parent) * stride;
      const childEnd = Math.min(end, child + SPATIAL_NODE_SIZE);
      for (let sibling = child; sibling < childEnd; sibling++) {
        const offset = (nodeOffset + sibling) * stride;
        for (let axis = 0; axis < dimensions; axis++) {
          const hi = axis + dimensions;
          check(
            boxes[target + axis]! <= boxes[offset + axis]! &&
              boxes[target + hi]! >= boxes[offset + hi]!,
            'Spatial tree parent excludes a child',
          );
        }
      }
    }
    first = end;
    end = parent;
  }
}
