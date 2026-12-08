export function check(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new RangeError(message);
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return (
    proto === Object.prototype ||
    proto === null ||
    Object.prototype.toString.call(value) === '[object Object]'
  );
}

export function own<T extends object, K extends keyof T>(input: T, key: K): T[K] | undefined;
export function own(input: object, key: string): unknown;
export function own(input: object, key: string): unknown {
  return Object.hasOwn(input, key) ? (input as Record<string, unknown>)[key] : undefined;
}

export function forEachDense(
  value: unknown,
  context: string,
  visit: (item: unknown, index: number) => void,
): void {
  check(Array.isArray(value), `Expected an array for ${context}`);
  const items: readonly unknown[] = value;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    check(
      item !== undefined || Object.hasOwn(items, i),
      `Sparse entry at index ${i} in ${context}`,
    );
    visit(item, i);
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
