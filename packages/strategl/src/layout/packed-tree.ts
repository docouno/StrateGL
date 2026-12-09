import { check } from '../guards.js';

export const SPATIAL_NODE_SIZE = 16;
export const RADIX_SORT_THRESHOLD = 64;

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
export function radixSortIndices(
  leafIndices: Uint32Array,
  keys: Uint32Array,
  scratch: Uint32Array,
  counts: Uint32Array,
): void {
  const n = leafIndices.length;
  let src = leafIndices;
  let dst = scratch;
  for (let shift = 0; shift < 32; shift += 8) {
    counts.fill(0);
    for (let i = 0; i < n; i++) {
      counts[(keys[src[i]!]! >>> shift) & 0xff]!++;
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
    for (let i = 0; i < n; i++) {
      const idx = src[i]!;
      const bucket = (keys[idx]! >>> shift) & 0xff;
      dst[counts[bucket]!++] = idx;
    }
    const next = src;
    src = dst;
    dst = next;
  }
  if (src !== leafIndices) {
    leafIndices.set(src.subarray(0, n));
  }
}

/** Writes a bottom-up tree. Node and level pointers are relative to the tree's own slices. */
export function packTree(
  { boxes, indices, levels, dimensions }: PackedTree,
  nodeOffset: number,
  levelOffset: number,
  leafCount: number,
  leaves: Float32Array | Float64Array,
  keys: Uint32Array,
  scratch: Uint32Array,
  radixCounts: Uint32Array,
): void {
  if (leafCount === 0) {
    return;
  }
  const stride = 2 * dimensions;
  if (leafCount <= SPATIAL_NODE_SIZE) {
    for (let i = 0; i < leafCount; i++) {
      indices[nodeOffset + i] = i;
    }
    const base = nodeOffset * stride;
    const total = leafCount * stride;
    for (let i = 0; i < total; i++) {
      boxes[base + i] = leaves[i]!;
    }
    levels[levelOffset] = leafCount;
    return;
  }
  const leafIndices = indices.subarray(nodeOffset, nodeOffset + leafCount);
  for (let i = 0; i < leafCount; i++) {
    leafIndices[i] = i;
  }

  let minU = Infinity;
  let minV = Infinity;
  let maxU = -Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < leafCount * stride; i += stride) {
    const u = leaves[i]! * 0.5 + leaves[i + dimensions]! * 0.5;
    const v = leaves[i + 1]! * 0.5 + leaves[i + dimensions + 1]! * 0.5;
    minU = Math.min(minU, u);
    maxU = Math.max(maxU, u);
    minV = Math.min(minV, v);
    maxV = Math.max(maxV, v);
  }
  const halfU = maxU * 0.5 - minU * 0.5;
  const halfV = maxV * 0.5 - minV * 0.5;
  for (let i = 0; i < leafCount; i++) {
    const offset = i * stride;
    const u = leaves[offset]! * 0.5 + leaves[offset + dimensions]! * 0.5;
    const v = leaves[offset + 1]! * 0.5 + leaves[offset + dimensions + 1]! * 0.5;
    keys[i] = hilbertKey(quantize(u, minU, halfU), quantize(v, minV, halfV));
  }
  if (leafCount >= RADIX_SORT_THRESHOLD) {
    radixSortIndices(leafIndices, keys, scratch, radixCounts);
  } else {
    insertionSortIndices(leafIndices, keys);
  }

  for (let i = 0; i < leafCount; i++) {
    const source = leafIndices[i]! * stride;
    const target = (nodeOffset + i) * stride;
    for (let field = 0; field < stride; field++) {
      boxes[target + field] = leaves[source + field]!;
    }
  }

  let first = 0;
  let end = leafCount;
  let level = levelOffset;
  levels[level++] = end;
  while (end - first > SPATIAL_NODE_SIZE) {
    let parent = end;
    for (let child = first; child < end; child += SPATIAL_NODE_SIZE, parent++) {
      indices[nodeOffset + parent] = child;
      const target = (nodeOffset + parent) * stride;
      const source = (nodeOffset + child) * stride;
      for (let field = 0; field < stride; field++) {
        boxes[target + field] = boxes[source + field]!;
      }
      const childEnd = Math.min(end, child + SPATIAL_NODE_SIZE);
      for (let sibling = child + 1; sibling < childEnd; sibling++) {
        const offset = (nodeOffset + sibling) * stride;
        for (let axis = 0; axis < dimensions; axis++) {
          boxes[target + axis] = Math.min(boxes[target + axis]!, boxes[offset + axis]!);
          const hi = axis + dimensions;
          boxes[target + hi] = Math.max(boxes[target + hi]!, boxes[offset + hi]!);
        }
      }
    }
    first = end;
    end = parent;
    levels[level++] = end;
  }
}

export function validatePackedTree(
  { boxes, indices, levels, dimensions }: PackedTree,
  leafCount: number,
  nodeOffset: number,
  nodeCount: number,
  levelOffset: number,
  levelCount: number,
): void {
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
