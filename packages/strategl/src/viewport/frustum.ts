import { check, isPlainObject } from '../guards.js';
import { RADIX_SORT_THRESHOLD, type PackedTree } from '../layout/packed-tree.js';
import {
  assertIndexAttached,
  decodeSpatialIndex,
  ensureChunkTreeValid,
  SPATIAL_NODE_SIZE,
  type SpatialIndex,
  type DecodedSpatialIndex,
} from '../layout/spatial-index.js';
import { readCameraView, type CameraView, type ReadCameraView } from './camera.js';
import { intersectsFrustum, upper } from './geometry.js';

export interface FrustumQueryOptions {
  readonly marginCss?: number;
  readonly out?: number[];
}

// Two counters per level, with at most eight levels for 32-bit node offsets.
const counters = new Uint32Array(16);
const cameraScratch: ReadCameraView = {
  mode: 'isometric',
  centerU: 0,
  centerV: 0,
  planZoom: 1,
  widthCss: 0,
  heightCss: 0,
};
let traversing = false;
const sortBuffers: (Uint32Array | undefined)[] = [];

export function sortIndices(
  result: number[],
  total: number,
  n: number = result.length,
  reentrant = false,
): void {
  if (n <= 1) {
    return;
  }
  if (n === total) {
    for (let i = 0; i < n; i++) {
      result[i] = i;
    }
    return;
  }
  if (n < RADIX_SORT_THRESHOLD) {
    for (let i = 1; i < n; i++) {
      const value = result[i]!;
      let j = i - 1;
      while (j >= 0 && result[j]! > value) {
        result[j + 1] = result[j]!;
        j--;
      }
      result[j + 1] = value;
    }
    return;
  }
  const bucket = Math.ceil(Math.log2(n));
  const scratch = reentrant
    ? new Uint32Array(n)
    : (sortBuffers[bucket] ??= new Uint32Array(2 ** bucket));
  for (let i = 0; i < n; i++) {
    scratch[i] = result[i]!;
  }
  // Sorting the retained typed array avoids allocating a view or JS sort
  // storage on each query. A bucket keeps the sorted length below 2n.
  scratch.fill(0xffffffff, n);
  scratch.sort();
  for (let i = 0; i < n; i++) {
    result[i] = scratch[i]!;
  }
}

export function queryFrustumChunks(
  index: SpatialIndex,
  camera: CameraView,
  options?: FrustumQueryOptions,
): number[] {
  const tree = decodeSpatialIndex(index);
  ensureChunkTreeValid(tree);
  return queryFrustumLeaves(tree, camera, options);
}

/** Same closed-volume traversal for the resident chunk tree and resident page trees. */
export function queryFrustumLeaves(
  tree: DecodedSpatialIndex | (PackedTree & { readonly dimensions: 3 }),
  camera: CameraView,
  options?: FrustumQueryOptions,
): number[] {
  const detail = 'chunkCount' in tree;
  readCameraView(camera, cameraScratch);
  const { mode, centerU, centerV, planZoom, widthCss, heightCss } = cameraScratch;
  let margin = 0;
  let out: number[] | undefined;
  if (options !== undefined) {
    check(isPlainObject(options), 'Invalid frustum query options');
    const rawMargin = options.marginCss;
    const rawOut = options.out;
    check(
      rawMargin === undefined ||
        (typeof rawMargin === 'number' && Number.isFinite(rawMargin) && rawMargin >= 0),
      'Invalid frustum margin',
    );
    check(rawOut === undefined || Array.isArray(rawOut), 'Expected a frustum output array');
    if (rawMargin !== undefined) {
      margin = rawMargin;
    }
    out = rawOut;
  }
  if (detail) {
    assertIndexAttached(tree);
  }
  if (widthCss === 0 || heightCss === 0) {
    const result = out ?? [];
    result.length = 0;
    return result;
  }

  const halfX = upper((widthCss / 2 + margin) / planZoom);
  const halfY = upper((heightCss / 2 + margin) / planZoom);
  const diagonal = mode === 'isometric' ? halfY + halfX / 2 : 0;
  check(
    Number.isFinite(halfX) && Number.isFinite(halfY) && Number.isFinite(diagonal),
    'Frustum dimensions exceed Float64 range',
  );

  const result = out ?? [];
  const total = detail ? tree.chunkCount : (tree.levels[0] ?? 0);
  if (total === 0) {
    result.length = 0;
    return result;
  }
  const boxes = detail ? tree.chunkTreeBoxes : tree.boxes;
  const indices = detail ? tree.chunkTreeIndices : tree.indices;
  const levels = detail ? tree.chunkTreeLevels : tree.levels;
  const stack = traversing ? new Uint32Array(counters.length) : counters;
  const wasTraversing = traversing;
  traversing = true;
  try {
    let count = 0;
    let level = levels.length - 1;
    const top = level;
    stack[2 * level] = level > 0 ? levels[level - 1]! : 0;
    stack[2 * level + 1] = levels[level]!;
    while (level <= top) {
      const cursor = 2 * level;
      const node = stack[cursor]!;
      if (node === stack[cursor + 1]) {
        level++;
        continue;
      }
      stack[cursor] = node + 1;
      const offset = node * 6;
      if (
        !intersectsFrustum(
          mode,
          centerU,
          centerV,
          halfX,
          halfY,
          diagonal,
          boxes[offset]!,
          boxes[offset + 1]!,
          boxes[offset + 2]!,
          boxes[offset + 3]!,
          boxes[offset + 4]!,
          boxes[offset + 5]!,
        )
      ) {
        continue;
      }
      const child = indices[node]!;
      if (level === 0) {
        result[count++] = child;
        if (detail) {
          assertIndexAttached(tree);
        }
      } else {
        level--;
        stack[2 * level] = child;
        stack[2 * level + 1] = Math.min(child + SPATIAL_NODE_SIZE, levels[level]!);
      }
    }
    result.length = count;
    sortIndices(result, total, result.length, wasTraversing);
    if (detail) {
      assertIndexAttached(tree);
    }
  } finally {
    traversing = wasTraversing;
  }
  return result;
}
