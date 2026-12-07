export function check(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new RangeError(message);
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === '[object Object]';
}

export function checkObject(value: unknown, context: string): Record<string, unknown> {
  check(isPlainObject(value), `Expected an object for ${context}`);
  return value;
}

export function own<T extends object, K extends keyof T>(obj: T, key: K): T[K] | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

export function forEachDense<T>(
  array: readonly T[],
  context: string,
  visit: (item: T, index: number) => void,
): void {
  check(Array.isArray(array), `Expected an array for ${context}`);
  const items: readonly T[] = array;
  for (let i = 0; i < items.length; i++) {
    check(Object.hasOwn(items, i), `Sparse entry at index ${i} in ${context}`);
    visit(items[i]!, i);
  }
}

export function addId(ids: Set<string>, id: unknown, context: string): string {
  check(
    typeof id === 'string' && id.length > 0 && !ids.has(id),
    `Invalid or duplicate ID "${String(id)}" in ${context}`,
  );
  ids.add(id);
  return id;
}

export function normZero(value: number): number {
  return value === 0 ? 0 : value;
}

export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      deepFreeze(value[i]);
    }
  } else {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return Object.freeze(value);
}
