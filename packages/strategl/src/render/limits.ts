/** Safe-integer limit for chunk world origins (`2^53 - 1`). */
export const MAX_WORLD_ORIGIN: number = Number.MAX_SAFE_INTEGER;

/** Upper bound for chunk-local volume anchors, heights, and instance scales (`2^32`). */
export const MAX_VOLUME_EXTENT: number = 2 ** 32;

/** Upper bound for scaled chunk-local volume coordinates (`2^33`). */
export const MAX_VOLUME_COORDINATE: number = 2 ** 33;

export function fitsWorldOrigin(value: number): boolean {
  return Number.isFinite(value) && Math.abs(value) <= MAX_WORLD_ORIGIN;
}

export function fitsVolumeExtent(value: number): boolean {
  return Number.isFinite(value) && Math.abs(value) <= MAX_VOLUME_EXTENT;
}

export function fitsVolumeCoordinate(value: number): boolean {
  return Number.isFinite(value) && Math.abs(value) <= MAX_VOLUME_COORDINATE;
}

interface TypedArrayTagMap {
  '[object Uint8Array]': Uint8Array;
  '[object Uint16Array]': Uint16Array;
  '[object Uint32Array]': Uint32Array;
  '[object Float32Array]': Float32Array;
  '[object Float64Array]': Float64Array;
}

export function isTypedArray<Tag extends keyof TypedArrayTagMap>(
  value: unknown,
  tag: Tag,
): value is TypedArrayTagMap[Tag] {
  return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === tag;
}
