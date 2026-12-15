/** CSS origin, two CSS edge vectors, UV bounds (top down), element kind. */
export const LABEL_STRIDE = 11;

/** Counts are in quads. Storage is owned and reused by placement. */
export interface LabelBatches {
  readonly ground: Float32Array;
  readonly groundCount: number;
  readonly screen: Float32Array;
  readonly screenCount: number;
}
