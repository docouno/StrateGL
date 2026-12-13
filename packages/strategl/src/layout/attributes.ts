import { afterRead, type ReadSignal } from '../guards.js';
import type { Attributes, Scalar } from './model.js';
import type { PackedAttributes } from './snapshot.js';
import type { ReadBudget } from './validation.js';

/** Read an own scalar field from node attributes or optional edge metadata. */
export function readAttribute(
  attributes: PackedAttributes | undefined,
  key: string,
): Scalar | undefined {
  return readSnapshotAttribute(attributes, key);
}

export function readSnapshotAttribute(
  attributes: PackedAttributes | undefined,
  key: string,
  signal?: ReadSignal,
): Scalar | undefined {
  return attributes !== undefined &&
    afterRead(Object.prototype.toString.call(attributes), signal) === '[object Object]' &&
    afterRead(Object.hasOwn(attributes, key), signal)
    ? afterRead(attributes[key], signal)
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
    throw new Error(`Invalid attribute key: ${key}`);
  }
  checkScalar(key, value);
}

function checkScalar(key: string, value: Scalar): void {
  if (typeof value !== 'string' && typeof value !== 'boolean' && !Number.isFinite(value)) {
    throw new Error(`Invalid scalar for ${key}`);
  }
}

export function* copyAttributeSteps(
  input: Attributes,
  metadata: boolean,
  budget: ReadBudget,
): Generator<void, Record<string, Scalar>> {
  const { signal } = budget;
  signal?.throwIfAborted();
  const tag = Object.prototype.toString.call(input);
  signal?.throwIfAborted();
  if (tag !== '[object Object]') {
    throw new Error(`Invalid ${metadata ? 'metadata' : 'attributes'} record`);
  }
  const keys = Object.getOwnPropertyNames(input);
  signal?.throwIfAborted();
  // Match Object.entries: a previous getter can change a later key's
  // enumerability. Read one value at a time so cancellation stops the copy.
  const copy: Record<string, Scalar> = {};
  for (const key of keys) {
    if (budget.spent()) {
      yield;
      signal?.throwIfAborted();
    }
    const enumerable = Object.prototype.propertyIsEnumerable.call(input, key);
    signal?.throwIfAborted();
    if (!enumerable) {
      continue;
    }
    const value = input[key]!;
    signal?.throwIfAborted();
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
