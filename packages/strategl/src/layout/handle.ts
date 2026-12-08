import { check, forEachDense, intrinsicGetter, isPlainObject } from '../guards.js';
import { checkAttribute, readAttribute } from './attributes.js';
import { hasGroundColumnTypes, hasObjectColumnTypes, hasSectionColumnTypes } from './columns.js';
import type { Scalar } from './model.js';
import type { Chunk, SceneSnapshot } from './snapshot.js';
import { decodeSpatialIndex, type SpatialIndex } from './spatial-index.js';
import { hasValidOrigin } from './validate-snapshot.js';

const arrayBufferByteLength = /* @__PURE__ */ intrinsicGetter<ArrayBuffer, number>(
  ArrayBuffer.prototype,
  'byteLength',
)!;
const arrayBufferResizable = /* @__PURE__ */ intrinsicGetter<ArrayBuffer, boolean>(
  ArrayBuffer.prototype,
  'resizable',
);
const arrayBufferDetached = /* @__PURE__ */ intrinsicGetter<ArrayBuffer, boolean>(
  ArrayBuffer.prototype,
  'detached',
);

function readAttachedBuffer(buffer: unknown): ArrayBuffer {
  try {
    arrayBufferByteLength.call(buffer as ArrayBuffer);
  } catch {
    throw new RangeError('Invalid snapshot buffer');
  }
  const buf = buffer as ArrayBuffer;
  if (arrayBufferResizable?.call(buf) || arrayBufferDetached?.call(buf)) {
    throw new RangeError('Detached or resizable snapshot buffer');
  }
  return buf;
}

export function getTransferList(value: SceneSnapshot | SpatialIndex): ArrayBuffer[] {
  check(isPlainObject(value), 'Expected a SceneSnapshot or SpatialIndex');
  if (Object.hasOwn(value, 'buffer')) {
    const tree = decodeSpatialIndex(value as unknown as SpatialIndex);
    return [tree.chunkTreeBoxes.buffer as ArrayBuffer];
  }
  check(
    value.schemaVersion === 1 && Array.isArray(value.chunks),
    'Expected a SceneSnapshot or SpatialIndex',
  );
  const buffers = new Set<ArrayBuffer>();
  forEachDense(value.chunks, 'snapshot chunks', (raw) => {
    check(isPlainObject(raw), 'Invalid snapshot chunk');
    const chunk = raw as unknown as Chunk;
    check(
      hasValidOrigin(chunk.origin) &&
        hasObjectColumnTypes(chunk.nodes) &&
        hasObjectColumnTypes(chunk.landmarks) &&
        hasGroundColumnTypes(chunk.ground) &&
        hasSectionColumnTypes(chunk.corridors) &&
        hasSectionColumnTypes(chunk.edges),
      'Invalid or detached snapshot chunk',
    );
    buffers.add(readAttachedBuffer(chunk.origin.buffer));
    for (const table of [
      chunk.nodes,
      chunk.landmarks,
      chunk.ground,
      chunk.corridors,
      chunk.edges,
    ]) {
      for (const column of Object.values(table)) {
        buffers.add(readAttachedBuffer(column.buffer));
      }
    }
  });
  return [...buffers];
}

export interface RowAddress {
  readonly chunk: number;
  readonly kind: 'nodes' | 'landmarks';
  readonly row: number;
}

export interface AttributePatch extends RowAddress {
  readonly key: string;
  readonly geometryRevision: number;
  readonly attributeRevision: number;
}

export interface SnapshotHandle {
  patchAttribute(id: string, key: string, value: Scalar): AttributePatch | null;
}

export function openSnapshot(snapshot: SceneSnapshot): SnapshotHandle {
  if (!isPlainObject(snapshot) || snapshot.schemaVersion !== 1) {
    throw new Error('Unsupported snapshot schemaVersion');
  }
  const addresses = new Map<string, RowAddress>();
  forEachDense(snapshot.chunks, 'snapshot chunks', (raw, index) => {
    check(isPlainObject(raw), 'Invalid snapshot chunk');
    const chunk = raw as unknown as Chunk;
    if (!chunk.origin?.byteLength || arrayBufferDetached?.call(chunk.origin.buffer)) {
      throw new Error('Cannot open a transferred snapshot');
    }
    readAttachedBuffer(chunk.origin.buffer);
    for (const kind of ['nodes', 'landmarks'] as const) {
      const ids = chunk[kind]?.entityIndex;
      if (!ids || arrayBufferDetached?.call(ids.buffer)) {
        throw new Error('Cannot open a transferred snapshot');
      }
      readAttachedBuffer(ids.buffer);
      for (let row = 0; row < ids.length; row++) {
        addresses.set(snapshot[kind][ids[row]!]!.id, { chunk: index, kind, row });
      }
    }
  });
  return {
    patchAttribute(id, key, value) {
      const address = addresses.get(id);
      if (!address) {
        throw new Error(`Unknown patch target: ${id}`);
      }
      checkAttribute(key, value);
      const chunk = snapshot.chunks[address.chunk]!;
      if (!chunk.origin.byteLength) {
        throw new Error('Cannot patch a transferred snapshot');
      }
      const entityIndex = chunk[address.kind].entityIndex[address.row]!;
      const attrs = snapshot[address.kind][entityIndex]!.attributes;
      if (readAttribute(attrs, key) === value) {
        return null;
      }
      if (chunk.attributeRevision === Number.MAX_SAFE_INTEGER) {
        throw new Error('attributeRevision exhausted');
      }
      // Define an own data property even for keys such as "__proto__" after structured clone.
      Object.defineProperty(attrs, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      (chunk as { attributeRevision: number }).attributeRevision++;
      return {
        ...address,
        key,
        geometryRevision: chunk.geometryRevision,
        attributeRevision: chunk.attributeRevision,
      };
    },
  };
}
