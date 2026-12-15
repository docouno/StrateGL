import { LABEL_CELL as N, SDF_RANGE } from '../render/label-batch.js';

// Squared Euclidean distance transform. In each column and then each row,
// only the lower envelope of parabolas (distance² + seed) can win.
export class DistanceField {
  private readonly inside = new Float32Array(N * N);
  private readonly outside = new Float32Array(N * N);
  private readonly seeds = new Float64Array(N);
  private readonly sites = new Int32Array(N);
  private readonly cuts = new Float64Array(N + 1);

  write(mask: Uint8ClampedArray, out: Uint8Array, offset: number): void {
    const { inside, outside } = this;
    for (let i = 0; i < inside.length; i++) {
      const alpha = mask[i * 4 + 3]! / 255;
      const d = 0.5 - alpha;
      inside[i] = alpha === 1 ? 1e6 : d < 0 ? d * d : 0;
      outside[i] = alpha === 0 ? 1e6 : d > 0 ? d * d : 0;
    }
    for (let i = 0; i < N; i++) {
      this.transform(inside, i, N);
      this.transform(outside, i, N);
    }
    for (let i = 0; i < N; i++) {
      this.transform(inside, i * N, 1);
      this.transform(outside, i * N, 1);
    }
    for (let i = 0; i < inside.length; i++) {
      const d = Math.sqrt(inside[i]!) - Math.sqrt(outside[i]!);
      out[offset + i] = Math.round(255 * Math.max(0, Math.min(1, 0.5 + d / SDF_RANGE)));
    }
  }

  private transform(grid: Float32Array, start: number, step: number): void {
    const { seeds, sites, cuts } = this;
    let last = 0;
    sites[0] = 0;
    cuts[0] = -Infinity;
    cuts[1] = Infinity;
    seeds[0] = grid[start]!;
    for (let i = 1; i < N; i++) {
      const value = grid[start + i * step]!;
      seeds[i] = value;
      let cut: number;
      for (;;) {
        const j = sites[last]!;
        cut = (value - seeds[j]! + i * i - j * j) / (2 * (i - j));
        if (cut > cuts[last]!) {
          break;
        }
        last--;
      }
      sites[++last] = i;
      cuts[last] = cut;
      cuts[last + 1] = Infinity;
    }
    let k = 0;
    for (let i = 0; i < N; i++) {
      while (cuts[k + 1]! < i) {
        k++;
      }
      const site = sites[k]!;
      grid[start + i * step] = (i - site) ** 2 + seeds[site]!;
    }
  }
}
