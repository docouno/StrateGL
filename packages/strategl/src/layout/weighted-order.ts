import { finite } from '../finite.js';

export interface Vertex {
  readonly neighbors: { to: number; weight: number }[];
}

/** Indices refer to a single leaf, including its multi-cell objects. */
export function weightedOrder<T extends Vertex>(items: T[]): T[] {
  const count = items.length;
  if (!items.some((item) => item.neighbors.length)) {
    return items;
  }
  if (count <= 8) {
    // Even terminal leaves must reject an unrepresentable volume.
    let volume = 0;
    for (const item of items) {
      for (const arc of item.neighbors) {
        volume += arc.weight;
      }
    }
    finite(volume, 'leaf weight sum');
    return items;
  }
  const order = items.map((_, i) => i);
  const position = order.slice();
  const queue = new Uint32Array(count);
  const seen = new Uint8Array(count);
  const degree = new Float64Array(count);

  function breadthFirst(lo: number, hi: number): number {
    let end = lo;
    let seed = lo;
    let volume = 0;
    for (let p = lo; p < hi; p++) {
      if (p === end) {
        while (seen[order[seed]!]) {
          seed++;
        }
        const start = order[seed]!;
        seen[start] = 1;
        queue[end++] = start;
      }
      const i = queue[p]!;
      let sum = 0;
      for (const { to, weight } of items[i]!.neighbors) {
        const q = position[to]!;
        if (q < lo || q >= hi) {
          continue;
        }
        sum += weight;
        if (!seen[to]) {
          seen[to] = 1;
          queue[end++] = to;
        }
      }
      degree[i] = sum;
      volume += sum;
    }
    for (let p = lo; p < hi; p++) {
      const i = queue[p]!;
      order[p] = i;
      position[i] = p;
      seen[i] = 0;
    }
    return finite(volume, 'leaf weight sum');
  }

  // Each side has at least a third of the vertices, so stack depth is logarithmic
  // in the size of this leaf and independent of the container tree.
  function split(lo: number, hi: number): void {
    if (hi - lo <= 8) {
      return;
    }
    const volume = breadthFirst(lo, hi);
    const minSide = Math.ceil((hi - lo) / 3);
    let middle = Math.floor((lo + hi) / 2);
    let best = Infinity;
    let crossing = 0;
    let cut = 0;
    let left = 0;
    for (let p = lo; p < hi - minSide; p++) {
      const i = order[p]!;
      left += degree[i]!;
      // Each edge enters the cut at its first endpoint and leaves at its second.
      for (const { to, weight } of items[i]!.neighbors) {
        const q = position[to]!;
        if (q >= lo && q < hi) {
          const delta = q < p ? -1 : 1;
          crossing += delta;
          cut += delta * weight;
        }
      }
      finite(cut, 'cut weight');
      // Adding and subtracting decimal weights can leave a residue even
      // between disconnected components. An empty cut is exactly zero.
      if (crossing === 0) {
        cut = 0;
      }
      const smaller = Math.min(left, volume - left);
      if (p + 1 >= lo + minSide && smaller > 0) {
        const score = Math.max(0, cut) / smaller;
        if (score < best) {
          best = score;
          middle = p + 1;
        }
      }
    }
    split(lo, middle);
    split(middle, hi);
  }
  split(0, count);
  return order.map((i) => items[i]!);
}
