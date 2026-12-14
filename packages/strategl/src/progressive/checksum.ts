import type { Box } from '../layout/graph.js';

/** Detect accidental changes between the planned slots and the decoded runs.
 * Mix both words of each safe integer, since a local offset can exceed 32 bits.
 * Only the set of members is fixed within a cell, so sort a cell-sized scratch
 * buffer independently of the physical order of its occupied slots. */
export function coverageChecksum(
  members: Uint32Array,
  root: Box,
  extent: number,
  peak: Box | null,
) {
  let hash = 0x811c9dc5;
  function add(value: number): void {
    hash = Math.imul(hash ^ value, 0x01000193);
    hash = Math.imul(hash ^ Math.floor(value / 2 ** 32), 0x01000193);
  }
  add(root.spanU);
  add(root.spanV);
  add(extent);
  if (peak) {
    add(peak.u - root.u);
    add(peak.v - root.v);
    add(peak.spanU);
    add(peak.spanV);
  }
  let ranks = new Uint32Array(256);
  return {
    slot(u: number, v: number, spanU: number, spanV: number): void {
      add(u);
      add(v);
      add(spanU);
      add(spanV);
    },
    cell(start: number, count: number, peakOffset: number): void {
      add(count);
      add(peakOffset + 1);
      if (count > ranks.length) {
        let cap = ranks.length;
        while (cap < count) {
          cap *= 2;
        }
        ranks = new Uint32Array(cap);
      }
      if (count <= 24) {
        for (let i = 0; i < count; i++) {
          const v = members[start + i]!;
          let j = i - 1;
          while (j >= 0 && ranks[j]! > v) {
            ranks[j + 1] = ranks[j]!;
            j--;
          }
          ranks[j + 1] = v;
        }
      } else {
        for (let i = 0; i < count; i++) {
          ranks[i] = members[start + i]!;
        }
        ranks.subarray(0, count).sort();
      }
      for (let i = 0; i < count; i++) {
        add(ranks[i]!);
      }
    },
    value: (): number => hash >>> 0,
  };
}
