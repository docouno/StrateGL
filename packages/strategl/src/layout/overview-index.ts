import { check, isAttachedArrayBuffer, isTypedArrayWithLength } from '../guards.js';
import {
  INDEX_BATCH,
  packTreeSteps,
  RADIX_SORT_THRESHOLD,
  SPATIAL_NODE_SIZE,
  treeLevelCount,
  treeNodeCount,
  validatePackedTree,
  type PackedTree,
} from './packed-tree.js';
import type { Bounds, PackedFragment } from './snapshot.js';
import { drain } from './steps.js';
import type { SummaryShape } from './summary.js';

/** One immutable buffer per overview. Peaks and block heights can change in place. */
export interface OverviewIndex extends PackedTree {
  readonly geometryRevision: number;
  readonly dimensions: 3;
  readonly boxes: Float64Array<ArrayBuffer>;
  readonly indices: Uint32Array<ArrayBuffer>;
  readonly levels: Uint32Array<ArrayBuffer>;
  /** Pairs [region + 1, cell + 1]. Zero region denotes [0, ground index], zero cell a peak. */
  readonly refs: Uint32Array<ArrayBuffer>;
}

/** Count or visit in reference order. Empty cells also consume the traversal budget. */
function* visitLeaves(
  regions: readonly SummaryShape[],
  ground: readonly PackedFragment[],
  visit?: (leaf: number, region: number, row: number, bounds: Bounds) => void,
): Generator<void, number> {
  let leaf = 0;
  let scanned = 0;
  for (let i = 0; i < regions.length; i++) {
    if (!(++scanned % INDEX_BATCH)) {
      yield;
    }
    const { bounds, cells } = regions[i]!;
    visit?.(leaf, i + 1, 0, bounds);
    leaf++;
    for (let j = 0; j < cells.length; j++) {
      if (!(++scanned % INDEX_BATCH)) {
        yield;
      }
      const cell = cells[j]!;
      if (cell.count > 0) {
        visit?.(leaf, i + 1, j + 1, cell.bounds);
        leaf++;
      }
    }
  }
  if (!visit) {
    return leaf + ground.length;
  }
  for (let i = 0; i < ground.length; i++) {
    if (!(++scanned % INDEX_BATCH)) {
      yield;
    }
    visit(leaf++, 0, i, ground[i]!.bounds);
  }
  return leaf;
}

export function buildOverviewIndex(
  regions: readonly SummaryShape[],
  geometryRevision: number,
  ground: readonly PackedFragment[] = [],
): OverviewIndex {
  return drain(buildOverviewIndexSteps(regions, geometryRevision, ground));
}

/** In a mounted scene each primary's peak entry also encloses its ground. */
export function* buildOverviewIndexSteps(
  regions: readonly SummaryShape[],
  geometryRevision: number,
  ground: readonly PackedFragment[] = [],
): Generator<void, OverviewIndex> {
  const count = yield* visitLeaves(regions, ground);
  const nodes = treeNodeCount(count);
  const levels = treeLevelCount(count);
  check(nodes <= 0xffffffff, 'Too many overview entries');
  const buffer = new ArrayBuffer(nodes * 48 + (nodes + levels + count * 2) * 4);
  const boxes = new Float64Array(buffer, 0, nodes * 6);
  const indices = new Uint32Array(buffer, boxes.byteLength, nodes);
  const levelEnds = new Uint32Array(buffer, indices.byteOffset + indices.byteLength, levels);
  const refs = new Uint32Array(buffer, levelEnds.byteOffset + levelEnds.byteLength);
  const index: OverviewIndex = {
    geometryRevision,
    dimensions: 3,
    boxes,
    indices,
    levels: levelEnds,
    refs,
  };
  const leaves = new Float64Array(count * 6);
  yield* visitLeaves(regions, ground, (i, region, row, bounds) => {
    refs[i * 2] = region;
    refs[i * 2 + 1] = row;
    leaves[i * 6] = bounds.minU;
    leaves[i * 6 + 1] = bounds.minV;
    leaves[i * 6 + 2] = bounds.minZ;
    leaves[i * 6 + 3] = bounds.maxU;
    leaves[i * 6 + 4] = bounds.maxV;
    leaves[i * 6 + 5] = bounds.maxHeightZ;
  });
  const radix = count >= RADIX_SORT_THRESHOLD;
  yield* packTreeSteps(
    index,
    0,
    0,
    count,
    leaves,
    new Uint32Array(count),
    new Uint32Array(radix ? count : 0),
    new Uint32Array(radix ? 256 : 0),
  );
  return index;
}

/** Inclusive part range per internal node of a resident overview. Spatial
 * neighbors can be distant in preorder, so a range is only a rejection test. */
export function buildPartRanges({ indices, levels, refs }: OverviewIndex): Uint32Array {
  const leaves = levels[0] ?? 0;
  const ranges = new Uint32Array(2 * (indices.length - leaves));
  for (let level = 1; level < levels.length; level++) {
    const end = levels[level - 1]!;
    for (let node = end; node < levels[level]!; node++) {
      const start = indices[node]!;
      const stop = Math.min(end, start + SPATIAL_NODE_SIZE);
      let first = Infinity;
      let last = -1;
      for (let child = start; child < stop; child++) {
        if (child < leaves) {
          const part = refs[2 * indices[child]!]! - 1;
          first = Math.min(first, part);
          last = Math.max(last, part);
        } else {
          const offset = 2 * (child - leaves);
          first = Math.min(first, ranges[offset]!);
          last = Math.max(last, ranges[offset + 1]!);
        }
      }
      ranges[2 * (node - leaves)] = first;
      ranges[2 * (node - leaves) + 1] = last;
    }
  }
  return ranges;
}

export function validateOverviewIndex(
  index: OverviewIndex,
  regions: readonly SummaryShape[],
  geometryRevision: number,
  ground: readonly PackedFragment[] = [],
): void {
  drain(validateOverviewIndexSteps(index, regions, geometryRevision, ground));
}

/** Validate the received permutation and its correspondence to these records without repacking. */
export function* validateOverviewIndexSteps(
  index: OverviewIndex,
  regions: readonly SummaryShape[],
  geometryRevision: number,
  ground: readonly PackedFragment[] = [],
): Generator<void, void> {
  const { boxes, indices, levels, refs } = index;
  const count = yield* visitLeaves(regions, ground);
  const nodes = treeNodeCount(count);
  const levelCount = treeLevelCount(count);
  check(
    // Both picking and frustum traversal use this property to select the chunk tree.
    !('chunkCount' in index) &&
      index.geometryRevision === geometryRevision &&
      index.dimensions === 3 &&
      isTypedArrayWithLength(boxes, 'Float64Array', nodes * 6) &&
      isTypedArrayWithLength(indices, 'Uint32Array', nodes) &&
      isTypedArrayWithLength(levels, 'Uint32Array', levelCount) &&
      isTypedArrayWithLength(refs, 'Uint32Array', count * 2) &&
      isAttachedArrayBuffer(boxes.buffer) &&
      boxes.buffer === indices.buffer &&
      boxes.buffer === levels.buffer &&
      boxes.buffer === refs.buffer &&
      boxes.byteOffset === 0 &&
      indices.byteOffset === boxes.byteLength &&
      levels.byteOffset === indices.byteOffset + indices.byteLength &&
      refs.byteOffset === levels.byteOffset + levels.byteLength &&
      refs.byteOffset + refs.byteLength === boxes.buffer.byteLength,
    'Invalid overview index sections',
  );
  yield* validatePackedTree(index, count, 0, nodes, 0, levelCount);
  const position = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    if (i && !(i % INDEX_BATCH)) {
      yield;
    }
    position[indices[i]!] = i;
  }
  yield* visitLeaves(regions, ground, (i, region, row, bounds) => {
    const offset = position[i]! * 6;
    check(
      refs[i * 2] === region &&
        refs[i * 2 + 1] === row &&
        boxes[offset] === bounds.minU &&
        boxes[offset + 1] === bounds.minV &&
        boxes[offset + 2] === bounds.minZ &&
        boxes[offset + 3] === bounds.maxU &&
        boxes[offset + 4] === bounds.maxV &&
        boxes[offset + 5] === bounds.maxHeightZ,
      'Overview index does not match the supplied geometry',
    );
  });
}
