import {
  check,
  forEachDense,
  intrinsicGetter,
  isPlainObject,
  typedArrayBuffer,
} from '../guards.js';
import { checkAttribute, readAttribute } from './attributes.js';
import { collectTableBuffers } from './columns.js';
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
  const chunks = value.chunks;
  check(
    value.schemaVersion === 1 && Array.isArray(chunks),
    'Expected a SceneSnapshot or SpatialIndex',
  );
  const buffers = new Set<ArrayBuffer>();
  forEachDense(chunks, 'snapshot chunks', (raw) => {
    check(isPlainObject(raw), 'Invalid snapshot chunk');
    const origin = raw.origin;
    check(hasValidOrigin(origin), 'Invalid or detached snapshot chunk');
    buffers.add(readAttachedBuffer(typedArrayBuffer(origin)));
    collectTableBuffers(raw.nodes, 'object', readAttachedBuffer, buffers);
    collectTableBuffers(raw.landmarks, 'object', readAttachedBuffer, buffers);
    collectTableBuffers(raw.ground, 'ground', readAttachedBuffer, buffers);
    collectTableBuffers(raw.corridors, 'section', readAttachedBuffer, buffers);
    collectTableBuffers(raw.edges, 'section', readAttachedBuffer, buffers);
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
    const origin = chunk.origin;
    if (!origin?.byteLength) {
      throw new Error('Cannot open a transferred snapshot');
    }
    readAttachedBuffer(origin.buffer);
    for (const kind of ['nodes', 'landmarks'] as const) {
      const ids = chunk[kind]?.entityIndex;
      if (!ids) {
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
      const entityIndex = chunk[address.kind].entityIndex[address.row];
      if (entityIndex === undefined) {
        throw new Error('Cannot patch a transferred snapshot');
      }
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
