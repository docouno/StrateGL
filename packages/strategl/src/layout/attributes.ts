import type { Attributes, Scalar } from './model.js';
import type { PackedAttributes } from './snapshot.js';

/** Read an own scalar field from node attributes or optional edge metadata. */
export function readAttribute(
  attributes: PackedAttributes | undefined,
  key: string,
): Scalar | undefined {
  return attributes !== undefined &&
    Object.prototype.toString.call(attributes) === '[object Object]' &&
    Object.hasOwn(attributes, key)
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
    throw new Error(`Invalid attribute key: ${key}`);
  }
  checkScalar(key, value);
}

function checkScalar(key: string, value: Scalar): void {
  if (typeof value !== 'string' && typeof value !== 'boolean' && !Number.isFinite(value)) {
    throw new Error(`Invalid scalar for ${key}`);
  }
}

export function copyAttributes(input: Attributes = {}, metadata = false): Record<string, Scalar> {
  if (Object.prototype.toString.call(input) !== '[object Object]') {
    throw new Error(`Invalid ${metadata ? 'metadata' : 'attributes'} record`);
  }
  const entries = Object.entries(input);
  for (const [key, value] of entries) {
    if (metadata) {
      checkScalar(key, value);
    } else {
      checkAttribute(key, value);
    }
  }
  return Object.fromEntries(entries);
}
