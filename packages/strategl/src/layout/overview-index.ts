import {
  arrayBufferByteLength,
  check,
  isAttachedArrayBuffer,
  isPlainObject,
  isTypedArrayWithLength,
  typedArrayBuffer,
  typedArrayByteOffset,
} from '../guards.js';
import {
  createTreeRefit,
  INDEX_BATCH,
  packTreeSteps,
  RADIX_SORT_THRESHOLD,
  SPATIAL_NODE_SIZE,
  treeLevelCount,
  treeNodeCount,
  validatePackedTree,
} from './packed-tree.js';
import type { PyramidObject } from './pyramid.js';
import { sameBounds, type Bounds } from './snapshot.js';
import { drain } from './steps.js';
import type { SummaryShape } from './summary.js';

/** One buffer per packed tree. Bounds refits preserve the permutation. */
export interface OverviewIndex {
  readonly dimensions: 3;
  readonly boxes: Float64Array<ArrayBuffer>;
  readonly indices: Uint32Array<ArrayBuffer>;
  readonly levels: Uint32Array<ArrayBuffer>;
  /** [region + 1, row]. Row 0 is the peak and ground, then cells, then exact objects. */
  readonly refs: Uint32Array<ArrayBuffer>;
}

type Region = Pick<SummaryShape, 'bounds' | 'cells'>;

export function overviewLeafCount(
  regions: readonly Region[],
  objects: readonly PyramidObject[],
): number {
  let total = objects.length + regions.length;
  for (const { cells } of regions) {
    for (const cell of cells) {
      if (cell.far || cell.count > 0) {
        total++;
      }
    }
  }
  return total;
}

function* visitLeaves(
  regions: readonly Region[],
  objects: readonly PyramidObject[],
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
      if (cell.far || cell.count > 0) {
        visit?.(leaf, i + 1, j + 1, cell.bounds);
        leaf++;
      }
    }
  }
  if (!visit) {
    return leaf + objects.length;
  }
  for (let i = 0; i < objects.length; i++) {
    if (!(++scanned % INDEX_BATCH)) {
      yield;
    }
    const { u, v, spanU, spanV, heightEnvelope } = objects[i]!;
    visit(leaf++, 1, regions[0]!.cells.length + 1 + i, {
      minU: u,
      minV: v,
      minZ: 0,
      maxU: u + spanU,
      maxV: v + spanV,
      maxHeightZ: heightEnvelope,
    });
  }
  return leaf;
}

export function overviewByteLength(count: number): number {
  return treeNodeCount(count) * 52 + treeLevelCount(count) * 4 + count * 8;
}

export function overviewViews(buffer: ArrayBuffer, offset: number, count: number): OverviewIndex {
  const nodes = treeNodeCount(count);
  const levels = treeLevelCount(count);
  check(nodes <= 0xffffffff, 'Too many overview entries');
  const boxes = new Float64Array(buffer, offset, nodes * 6);
  const indices = new Uint32Array(buffer, offset + boxes.byteLength, nodes);
  const levelEnds = new Uint32Array(buffer, indices.byteOffset + indices.byteLength, levels);
  const refs = new Uint32Array(buffer, levelEnds.byteOffset + levelEnds.byteLength, count * 2);
  return { dimensions: 3, boxes, indices, levels: levelEnds, refs };
}

const noScratch = /* @__PURE__ */ new Uint32Array(0);

function* fillOverviewIndexSteps(
  index: OverviewIndex,
  regions: readonly Region[],
  objects: readonly PyramidObject[],
): Generator<void> {
  const { refs } = index;
  const count = refs.length / 2;
  const leaves = count <= SPATIAL_NODE_SIZE ? index.boxes : new Float64Array(count * 6);
  yield* visitLeaves(regions, objects, (i, region, row, bounds) => {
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
    count <= SPATIAL_NODE_SIZE ? noScratch : new Uint32Array(count),
    radix ? new Uint32Array(count) : noScratch,
    radix ? new Uint32Array(256) : noScratch,
  );
}

export function fillOverviewIndex(
  index: OverviewIndex,
  regions: readonly Region[],
  objects: readonly PyramidObject[],
): void {
  drain(fillOverviewIndexSteps(index, regions, objects));
}

/** In a mounted scene each primary's peak entry also encloses its ground. */
export function* buildOverviewIndexSteps(
  regions: readonly Region[],
  objects: readonly PyramidObject[] = [],
): Generator<void, OverviewIndex> {
  const count = yield* visitLeaves(regions, objects);
  const index = overviewViews(new ArrayBuffer(overviewByteLength(count)), 0, count);
  yield* fillOverviewIndexSteps(index, regions, objects);
  return index;
}

export function buildOverviewIndex(
  regions: readonly Region[],
  objects: readonly PyramidObject[] = [],
): OverviewIndex {
  return drain(buildOverviewIndexSteps(regions, objects));
}

// Heights, population and the clipped runs can change without altering a
// single index entry. Rows still point into the region's current cells.
function sameSection(previous: Region, next: Region): boolean {
  return (
    sameBounds(previous.bounds, next.bounds) &&
    previous.cells.length === next.cells.length &&
    next.cells.every((cell, i) => {
      const old = previous.cells[i]!;
      return (
        cell === old ||
        ((cell.far || cell.count > 0) === (old.far || old.count > 0) &&
          sameBounds(cell.bounds, old.bounds))
      );
    })
  );
}

/** A cell may disappear, leaving its region and all later leaf addresses intact.
 * The top tree never changes its permutation, so its part ranges remain valid. */
export function buildPlacementOverview(
  regions: readonly Region[],
  owners: Int32Array,
): {
  readonly index: OverviewIndex;
  readonly sections: readonly OverviewIndex[];
  prepareMove(changes: ReadonlyMap<number, Region>): () => void;
} {
  const top = buildOverviewIndex(regions.map(({ bounds }) => ({ bounds, cells: [] })));
  const refit = createTreeRefit(top);
  const sections: OverviewIndex[] = [];
  for (const [i, region] of regions.entries()) {
    const owner = owners[i]!;
    sections.push(owner === i ? buildOverviewIndex([region]) : sections[owner]!);
  }
  return {
    index: top,
    sections,
    prepareMove(changes: ReadonlyMap<number, Region>) {
      const staged = new Map<number, OverviewIndex>();
      for (const [i, region] of changes) {
        if (owners[i] === i && !sameSection(regions[i]!, region)) {
          staged.set(i, buildOverviewIndex([region]));
        }
      }
      return () => {
        for (const [i, { bounds }] of changes) {
          const section = staged.get(owners[i]!);
          if (section) {
            sections[i] = section;
            refit(i, bounds);
          }
        }
      };
    },
  };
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

/** Validate the received permutation and its correspondence to these records without repacking. */
export function* validateOverviewIndexSteps(
  index: OverviewIndex,
  regions: readonly Region[],
  objects: readonly PyramidObject[] = [],
  section?: { readonly offset: number; readonly byteLength: number },
): Generator<void> {
  check(isPlainObject(index), 'Invalid overview index sections');
  const { dimensions, boxes, indices, levels, refs } = index;
  const count = yield* visitLeaves(regions, objects);
  const nodes = treeNodeCount(count);
  const levelCount = treeLevelCount(count);
  check(
    // Both picking and frustum traversal use this property to select the chunk tree.
    !('chunkCount' in index) &&
      dimensions === 3 &&
      isTypedArrayWithLength(boxes, 'Float64Array', nodes * 6) &&
      isTypedArrayWithLength(indices, 'Uint32Array', nodes) &&
      isTypedArrayWithLength(levels, 'Uint32Array', levelCount) &&
      isTypedArrayWithLength(refs, 'Uint32Array', count * 2),
    'Invalid overview index sections',
  );
  const boxesBuffer = typedArrayBuffer(boxes);
  const bufferByteLength = arrayBufferByteLength(boxesBuffer, 'Invalid overview index sections');
  const boxesOffset = typedArrayByteOffset(boxes);
  const indicesOffset = typedArrayByteOffset(indices);
  const levelsOffset = typedArrayByteOffset(levels);
  const refsOffset = typedArrayByteOffset(refs);
  const boxesBytes = nodes * 6 * 8;
  const indicesBytes = nodes * 4;
  const levelsBytes = levelCount * 4;
  const refsBytes = count * 2 * 4;
  check(
    isAttachedArrayBuffer(boxesBuffer) &&
      boxesBuffer === typedArrayBuffer(indices) &&
      boxesBuffer === typedArrayBuffer(levels) &&
      boxesBuffer === typedArrayBuffer(refs) &&
      boxesOffset === (section?.offset ?? 0) &&
      indicesOffset === boxesOffset + boxesBytes &&
      levelsOffset === indicesOffset + indicesBytes &&
      refsOffset === levelsOffset + levelsBytes &&
      refsOffset + refsBytes === (section ? section.offset + section.byteLength : bufferByteLength),
    'Invalid overview index sections',
  );
  yield* validatePackedTree(
    { dimensions: 3, boxes, indices, levels },
    count,
    0,
    nodes,
    0,
    levelCount,
  );
  const position = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    if (i && !(i % INDEX_BATCH)) {
      yield;
    }
    position[indices[i]!] = i;
  }
  yield* visitLeaves(regions, objects, (i, region, row, bounds) => {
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

export function validateOverviewIndex(
  index: OverviewIndex,
  regions: readonly Region[],
  objects: readonly PyramidObject[] = [],
  section?: { readonly offset: number; readonly byteLength: number },
): void {
  drain(validateOverviewIndexSteps(index, regions, objects, section));
}
