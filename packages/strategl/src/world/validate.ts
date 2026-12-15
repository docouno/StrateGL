import { check, forEachDense, isPlainObject, own } from '../guards.js';
import type { AssemblyBox } from './types.js';

export { check, forEachDense, isPlainObject, own } from '../guards.js';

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

export function normalizedBox(raw: unknown, context: string): AssemblyBox {
  const box = checkObject(raw, context);
  const min = own(box, 'min');
  const max = own(box, 'max');
  const material = own(box, 'material');
  check(
    Array.isArray(min) &&
      min.length === 3 &&
      Array.isArray(max) &&
      max.length === 3 &&
      typeof material === 'string',
    `Invalid normalized box in ${context}`,
  );
  const low: [number, number, number] = [0, 0, 0];
  const high: [number, number, number] = [0, 0, 0];
  const maxValues: readonly unknown[] = max;
  forEachDense(min, `${context}.min`, (value, i) => {
    const upper = maxValues[i];
    check(
      Object.hasOwn(maxValues, i) &&
        typeof value === 'number' &&
        typeof upper === 'number' &&
        Number.isFinite(value) &&
        Number.isFinite(upper) &&
        value >= 0 &&
        value < upper &&
        upper <= 1,
      `Invalid normalized box in ${context}`,
    );
    const lo = normZero(Math.fround(value));
    const hi = normZero(Math.fround(upper));
    check(lo < hi, `Box collapses in Float32 in ${context}`);
    low[i] = lo;
    high[i] = hi;
  });
  return { min: low, max: high, material };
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
