import { srgbToLinear } from '../color.js';
import type { SrgbColor } from './backend.js';

/** CSS origin, two CSS edge vectors, UV bounds (top down), element kind. */
export const LABEL_STRIDE = 11;

export const LABEL_ATLAS_SIZE = 1024;
export const LABEL_CELL = 64;
export const SDF_RANGE = 8;

// Choose once before conversion to GPU precision. The run raster, distance
// fields and plaque must agree even at the luminance threshold.
export function lightLabelInk(color: SrgbColor): boolean {
  const luminance =
    0.2126 * srgbToLinear(color[0]) +
    0.7152 * srgbToLinear(color[1]) +
    0.0722 * srgbToLinear(color[2]);
  return color[3] * luminance < 0.18;
}

/** One glyph or shaped run, occupying consecutive cells within one row. */
export interface LabelTile {
  readonly slot: number;
  readonly cells: number;
  readonly version: number;
}

/** A CPU mirror with only the regions pinned for this submission. */
export interface LabelPage {
  readonly pixels: Uint8Array<ArrayBuffer>;
  readonly tiles: readonly LabelTile[];
}

/** Counts are in quads. Storage is owned and reused by placement. */
export interface LabelBatches {
  readonly font: {
    readonly width: number;
    readonly height: number;
    readonly range: number;
    pixels(): Uint8Array<ArrayBuffer>;
  };
  readonly lightInk: boolean;
  readonly msdf: boolean;
  readonly sdf: LabelPage | undefined;
  readonly runs: LabelPage | undefined;
  readonly ground: Float32Array;
  readonly groundCount: number;
  readonly screen: Float32Array;
  readonly screenCount: number;
}
