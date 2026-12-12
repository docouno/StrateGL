import { weights } from './fixture.mjs';

// Undirected weighted CSR for one leaf. No graph-sized arrays per cut.
// Sweep BFS prefixes of the induced subgraph, balancing by vertex count.
export function partition({ start, count }, target, enabled) {
  const order = new Uint32Array(count);
  const position = new Uint32Array(count);
  for (let i = 0; i < count; i++) order[i] = position[i] = i;
  if (!enabled) return order;

  const offset = new Uint32Array(count + 1);
  for (let i = 0; i < count; i++) {
    for (let k = 0; k < 3; k++) {
      const j = target[3 * (start + i) + k] - start;
      if (j < 0 || j >= count) continue;
      offset[i]++;
      offset[j]++;
    }
  }
  for (let i = 1; i <= count; i++) offset[i] += offset[i - 1];
  const neighbor = new Uint32Array(offset[count]);
  const weight = new Uint8Array(offset[count]);
  for (let i = 0; i < count; i++) {
    for (let k = 0; k < 3; k++) {
      const j = target[3 * (start + i) + k] - start;
      if (j < 0 || j >= count) continue;
      weight[--offset[i]] = weight[--offset[j]] = weights[k];
      neighbor[offset[i]] = j;
      neighbor[offset[j]] = i;
    }
  }
  const queue = new Uint32Array(count);
  const seen = new Uint32Array(count);
  const degree = new Uint32Array(count);
  let epoch = 0;
  function split(lo, hi) {
    if (hi - lo <= 8) return;
    epoch++;
    let volume = 0;
    let end = lo;
    let cursor = lo;
    for (let p = lo; p < hi; p++) {
      if (end === p) {
        while (seen[order[cursor]] === epoch) cursor++;
        seen[order[cursor]] = epoch;
        queue[end++] = order[cursor];
      }
      const i = queue[p];
      let d = 0;
      for (let h = offset[i]; h < offset[i + 1]; h++) {
        const j = neighbor[h];
        if (position[j] < lo || position[j] >= hi) continue;
        d += weight[h];
        if (seen[j] !== epoch) {
          queue[end++] = j;
          seen[j] = epoch;
        }
      }
      volume += d;
      degree[i] = d;
    }
    for (let p = lo; p < hi; p++) {
      order[p] = queue[p];
      position[queue[p]] = p;
    }
    let cut = 0, left = 0, best = Infinity, middle = (lo + hi) >> 1;
    const min = Math.ceil((hi - lo) / 3);
    for (let p = lo; p < hi - min; p++) {
      const i = order[p];
      left += degree[i];
      cut += degree[i];
      for (let h = offset[i]; h < offset[i + 1]; h++) {
        const q = position[neighbor[h]];
        if (q >= lo && q < p) cut -= 2 * weight[h];
      }
      const smaller = Math.min(left, volume - left);
      if (p + 1 - lo >= min && smaller && cut / smaller < best) {
        best = cut / smaller;
        middle = p + 1;
      }
    }
    split(lo, middle);
    split(middle, hi);
  }
  split(0, count);
  return order;
}
