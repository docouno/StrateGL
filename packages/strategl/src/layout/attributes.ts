import type { Attributes, Scalar } from './model.js';
import type { PackedAttributes } from './snapshot.js';
import type { ReadBudget } from './validation.js';

/** Read an own scalar field from node attributes or optional edge metadata. */
export function readAttribute(
  attributes: PackedAttributes | undefined,
  key: string,
): Scalar | undefined {
  return attributes !== undefined &&
    Object.prototype.toString.call(attributes) === '[object Object]' &&
    Object.prototype.propertyIsEnumerable.call(attributes, key)
    ? attributes[key]
    : undefined;
}

const structuralKeys = new Set([
  'id',
  'entityId',
  'containerId',
  'fragmentId',
  'logicalContainerId',
  'spatialHostId',
  'parent',
  'parentId',
  'role',
  'kind',
  'footprint',
  'spanU',
  'spanV',
  'u',
  'v',
  'z',
  'baseZ',
  'heightEnvelope',
  'ports',
  'portId',
  'source',
  'target',
]);

export function checkAttribute(key: string, value: Scalar): void {
  if (typeof key !== 'string' || key.length === 0 || structuralKeys.has(key)) {
    throw new RangeError(`Invalid attribute key: ${key}`);
  }
  checkScalar(key, value);
}

export function checkScalar(key: string, value: Scalar): void {
  if (typeof value !== 'string' && typeof value !== 'boolean' && !Number.isFinite(value)) {
    throw new RangeError(`Invalid scalar for ${key}`);
  }
}

export function* validateAttributeSteps(
  input: Attributes | PackedAttributes,
  metadata: boolean,
  budget?: ReadBudget,
): Generator<void> {
  if (Object.prototype.toString.call(input) !== '[object Object]') {
    throw new RangeError(`Invalid ${metadata ? 'metadata' : 'attributes'} record`);
  }
  for (const key of Object.keys(input)) {
    if (budget?.spent()) {
      yield;
    }
    const value = input[key]!;
    if (metadata) {
      checkScalar(key, value);
    } else {
      checkAttribute(key, value);
    }
  }
}

export function* copyAttributeSteps(
  input: Attributes | PackedAttributes,
  metadata: boolean,
  budget?: ReadBudget,
): Generator<void, Record<string, Scalar>> {
  if (Object.prototype.toString.call(input) !== '[object Object]') {
    throw new RangeError(`Invalid ${metadata ? 'metadata' : 'attributes'} record`);
  }
  const copy: Record<string, Scalar> = {};
  for (const key of Object.keys(input)) {
    if (budget?.spent()) {
      yield;
    }
    const value = input[key]!;
    if (metadata) {
      checkScalar(key, value);
    } else {
      checkAttribute(key, value);
    }
    // Keep prototype names (including __proto__) as ordinary writable data.
    if (key in copy) {
      Object.defineProperty(copy, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } else {
      copy[key] = value;
    }
  }
  return copy;
}
