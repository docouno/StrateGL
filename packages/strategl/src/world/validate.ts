import { check, isPlainObject } from '../guards.js';

export { check, forEachDense, isPlainObject } from '../guards.js';

export function formatValue(value: unknown): string {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    typeof value === 'symbol'
  ) {
    return String(value);
  }
  return Object.prototype.toString.call(value);
}

export function checkObject(value: unknown, context: string): Record<string, unknown> {
  check(isPlainObject(value), `Expected an object for ${context}`);
  return value;
}

export function own(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

export function addId(ids: Set<string>, id: unknown, context: string): string {
  check(
    typeof id === 'string' && id.length > 0 && !ids.has(id),
    `Invalid or duplicate ID "${formatValue(id)}" in ${context}`,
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
