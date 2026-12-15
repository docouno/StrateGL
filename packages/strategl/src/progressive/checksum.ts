import type { Box } from '../layout/graph.js';

function fmix32(x: number): number {
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
}

/** Detect accidental changes between the planned slots and the decoded runs.
 * Mix both words of each safe integer, since a local offset can exceed 32 bits.
 * Combine ranks commutatively within each cell since slot order can change. */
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
  return {
    slot(u: number, v: number, spanU: number, spanV: number): void {
      add(u);
      add(v);
      add(spanU);
      add(spanV);
    },
    *cell(start: number, count: number, peakOffset: number): Generator<void, void> {
      add(count);
      add(peakOffset + 1);
      let sum1 = 0;
      let sum2 = 0;
      let xor1 = 0;
      for (let i = 0; i < count; i++) {
        if (i && !(i % 4096)) {
          yield;
        }
        const r = members[start + i]!;
        const m1 = fmix32(r);
        const m2 = fmix32((r ^ 0x9e3779b9) >>> 0);
        sum1 = (sum1 + m1) | 0;
        sum2 = (sum2 + m2) | 0;
        xor1 ^= m1;
      }
      add(sum1 >>> 0);
      add(sum2 >>> 0);
      add(xor1 >>> 0);
    },
    value: (): number => hash >>> 0,
  };
}
