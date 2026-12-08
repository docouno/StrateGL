import { check, isPlainObject } from '../guards.js';
import {
  decodeSpatialIndex,
  ensureChunkTreeValid,
  SPATIAL_NODE_SIZE,
  type SpatialIndex,
} from '../layout/spatial-index.js';
import { validateCameraView, type CameraView } from './camera.js';
import { intersectsFrustum, upper } from './geometry.js';

export interface FrustumQueryOptions {
  readonly marginCss?: number;
  readonly out?: number[];
}

const ascending = (a: number, b: number): number => a - b;
// Two counters per level, with at most eight levels for 32-bit node offsets.
const counters = new Uint32Array(16);
let traversing = false;

function validateOptions(options: unknown): void {
  if (options === undefined) {
    return;
  }
  check(isPlainObject(options), 'Invalid frustum query options');
  const { marginCss, out } = options;
  check(
    marginCss === undefined ||
      (typeof marginCss === 'number' && Number.isFinite(marginCss) && marginCss >= 0),
    'Invalid frustum margin',
  );
  check(out === undefined || Array.isArray(out), 'Expected a frustum output array');
}

export function queryFrustumChunks(
  index: SpatialIndex,
  camera: CameraView,
  options?: FrustumQueryOptions,
): number[] {
  const tree = decodeSpatialIndex(index);
  ensureChunkTreeValid(tree);
  const planZoom = validateCameraView(camera);
  validateOptions(options);
  const { marginCss: margin = 0, out } = options ?? {};
  const { mode, centerU, centerV, widthCss, heightCss } = camera;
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
  result.length = 0;
  if (tree.chunkCount === 0) {
    return result;
  }

  const { chunkTreeBoxes: boxes, chunkTreeIndices: indices, chunkTreeLevels: levels } = tree;
  const stack = traversing ? new Uint32Array(counters.length) : counters;
  const wasTraversing = traversing;
  traversing = true;
  try {
    let level = levels.length - 1;
    const top = level;
    stack[2 * level] = levels[level - 1] ?? 0;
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
        result.push(child);
      } else {
        level--;
        stack[2 * level] = child;
        stack[2 * level + 1] = Math.min(child + SPATIAL_NODE_SIZE, levels[level]!);
      }
    }
  } finally {
    traversing = wasTraversing;
  }
  return result.sort(ascending);
}
