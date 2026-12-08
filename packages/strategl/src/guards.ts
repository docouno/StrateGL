export function check(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new RangeError(message);
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === '[object Object]';
}

export function forEachDense(
  value: unknown,
  context: string,
  visit: (item: unknown, index: number) => void,
): void {
  check(Array.isArray(value), `Expected an array for ${context}`);
  const items: readonly unknown[] = value;
  for (let i = 0; i < items.length; i++) {
    check(Object.hasOwn(items, i), `Sparse entry at index ${i} in ${context}`);
    visit(items[i], i);
  }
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
