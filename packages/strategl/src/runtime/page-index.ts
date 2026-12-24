import {
  packTree,
  RADIX_SORT_THRESHOLD,
  treeLevelCount,
  treeNodeCount,
} from '../layout/packed-tree.js';
import type { Bounds } from '../layout/snapshot.js';
import type { ViewportCamera } from '../viewport/camera.js';
import { queryFrustumLeaves } from '../viewport/frustum.js';

// A single ancestor can span thousands of ground or summary pages. Query
// the widest band once and refine this stable list for pricing and drawing.
export function indexPages(
  pages: readonly { readonly bounds: Bounds }[],
): ((camera: ViewportCamera, pass: number, margin: number) => readonly number[]) | undefined {
  const size = pages.length;
  if (size < RADIX_SORT_THRESHOLD) {
    return;
  }
  const nodes = treeNodeCount(size);
  const tree = {
    dimensions: 3 as const,
    boxes: new Float64Array(nodes * 6),
    levels: new Uint32Array(treeLevelCount(size)),
    indices: new Uint32Array(nodes),
  };
  const leaves = new Float64Array(size * 6);
  for (let i = 0; i < size; i++) {
    const b = pages[i]!.bounds;
    leaves.set([b.minU, b.minV, b.minZ, b.maxU, b.maxV, b.maxHeightZ], i * 6);
  }
  packTree(
    tree,
    0,
    0,
    size,
    leaves,
    new Uint32Array(size),
    new Uint32Array(size),
    new Uint32Array(256),
  );
  const options = { out: [] as number[], marginCss: 0 };
  let last = -1;
  return (camera: ViewportCamera, pass: number, margin: number) => {
    if (last !== pass) {
      options.marginCss = margin;
      queryFrustumLeaves(tree, camera, options);
      last = pass;
    }
    return options.out;
  };
}
