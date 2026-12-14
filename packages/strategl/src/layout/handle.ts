import {
  assertBuffersAttached,
  check,
  forEachDense,
  isAttachedArrayBuffer,
  isBufferAttached,
  isPlainObject,
  isTypedArray,
  isTypedArrayWithLength,
  readAttachedArrayBuffer,
  typedArrayBuffer,
  typedArrayLength,
} from '../guards.js';
import { checkAttribute, readAttribute } from './attributes.js';
import { collectTableBuffers } from './columns.js';
import type { Scalar } from './model.js';
import { SNAPSHOT_VERSION, type Chunk, type SceneSnapshot } from './snapshot.js';
import { decodeSpatialIndex, type SpatialIndex } from './spatial-index.js';
import { hasValidOrigin, readAttributeRevision } from './validate-snapshot.js';

export function getTransferList(value: SceneSnapshot | SpatialIndex): ArrayBuffer[] {
  check(isPlainObject(value), 'Expected a SceneSnapshot or SpatialIndex');
  if ('buffer' in value) {
    const tree = decodeSpatialIndex(value as unknown as SpatialIndex);
    return [tree.chunkTreeBoxes.buffer as ArrayBuffer];
  }
  const chunks = value.chunks;
  check(
    value.schemaVersion === SNAPSHOT_VERSION && Array.isArray(chunks),
    'Expected a SceneSnapshot or SpatialIndex',
  );
  const buffers = new Set<ArrayBuffer>();
  collectTableBuffers(value.corridorSpans, 'pathSpan', buffers);
  collectTableBuffers(value.edgeSpans, 'pathSpan', buffers);
  forEachDense(chunks, 'snapshot chunks', (raw) => {
    check(isPlainObject(raw), 'Invalid snapshot chunk');
    const origin = raw.origin;
    check(hasValidOrigin(origin), 'Invalid or detached snapshot chunk');
    buffers.add(typedArrayBuffer(origin));
    collectTableBuffers(raw.nodes, 'object', buffers);
    collectTableBuffers(raw.landmarks, 'object', buffers);
    collectTableBuffers(raw.ground, 'ground', buffers);
    collectTableBuffers(raw.corridors, 'section', buffers);
    collectTableBuffers(raw.edges, 'section', buffers);
  });
  const result = [...buffers];
  assertBuffersAttached(result, 'Invalid or detached snapshot chunk');
  return result;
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

function buildSnapshotAddresses(
  snapshot: SceneSnapshot,
  checkedBuffers: ArrayBuffer[],
): Map<string, RowAddress> {
  const addresses = new Map<string, RowAddress>();
  forEachDense(snapshot.chunks, 'snapshot chunks', (raw, index) => {
    check(isPlainObject(raw), 'Invalid snapshot chunk');
    const chunk = raw as unknown as Chunk;
    readAttributeRevision(chunk.attributeRevision);
    const origin = chunk.origin;
    if (!isTypedArray(origin, 'Float64Array')) {
      throw new RangeError('Invalid snapshot origin');
    }
    if (typedArrayLength(origin) !== 3) {
      throw new RangeError('Cannot open a transferred snapshot');
    }
    checkedBuffers.push(readAttachedArrayBuffer(typedArrayBuffer(origin)));
    for (const kind of ['nodes', 'landmarks'] as const) {
      const ids = chunk[kind]?.entityIndex;
      if (!ids) {
        throw new Error('Cannot open a transferred snapshot');
      }
      if (!isTypedArray(ids as unknown, 'Uint32Array')) {
        throw new RangeError('Invalid snapshot entityIndex');
      }
      checkedBuffers.push(readAttachedArrayBuffer(typedArrayBuffer(ids)));
      const length = typedArrayLength(ids);
      const entities = snapshot[kind];
      for (let row = 0; row < length; row++) {
        const entityIndex = ids[row];
        if (entityIndex === undefined) {
          throw new RangeError('Cannot open a transferred snapshot');
        }
        addresses.set(entities[entityIndex]!.id, { chunk: index, kind, row });
      }
    }
  });
  return addresses;
}

export interface CheckedSnapshotHandle {
  patchAttribute(
    id: string,
    key: string,
    value: Scalar,
    isCurrent?: () => boolean,
  ): AttributePatch | null;
}

export function openCheckedSnapshot(snapshot: SceneSnapshot): CheckedSnapshotHandle {
  if (!isPlainObject(snapshot) || snapshot.schemaVersion !== SNAPSHOT_VERSION) {
    throw new Error('Unsupported snapshot schemaVersion');
  }
  const chunkBuffers: ArrayBuffer[] = [];
  const addresses = buildSnapshotAddresses(snapshot, chunkBuffers);
  const pathBuffers = new Set<ArrayBuffer>();
  collectTableBuffers(snapshot.corridorSpans, 'pathSpan', pathBuffers);
  collectTableBuffers(snapshot.edgeSpans, 'pathSpan', pathBuffers);
  assertBuffersAttached(chunkBuffers, 'Cannot open a transferred snapshot');
  for (const buffer of pathBuffers) {
    if (!isBufferAttached(buffer)) {
      throw new RangeError('Cannot open a transferred snapshot');
    }
  }
  return {
    patchAttribute(id, key, value, isCurrent) {
      const address = addresses.get(id);
      if (!address) {
        throw new Error(`Unknown patch target: ${id}`);
      }
      checkAttribute(key, value);
      const chunk = snapshot.chunks[address.chunk]!;
      const origin = chunk.origin;
      if (!isTypedArrayWithLength(origin, 'Float64Array', 3)) {
        throw new Error('Cannot patch a transferred snapshot');
      }
      const originBuf = typedArrayBuffer(origin);
      if (!isAttachedArrayBuffer(originBuf)) {
        throw new Error('Cannot patch a transferred snapshot');
      }
      const entityIds = chunk[address.kind].entityIndex;
      const liveEntityIdsBuf = isTypedArray(entityIds, 'Uint32Array')
        ? typedArrayBuffer(entityIds)
        : null;
      if (liveEntityIdsBuf !== null && !isAttachedArrayBuffer(liveEntityIdsBuf)) {
        throw new Error('Cannot patch a transferred snapshot');
      }
      const entityIndex = entityIds[address.row];
      if (entityIndex === undefined) {
        throw new Error('Cannot patch a transferred snapshot');
      }
      const attrs = snapshot[address.kind][entityIndex]!.attributes;
      if (readAttribute(attrs, key) === value) {
        return null;
      }
      const { geometryRevision } = chunk;
      const revision = Object.getOwnPropertyDescriptor(chunk, 'attributeRevision');
      check(revision?.writable === true, 'Snapshot attributeRevision must be writable');
      const current = readAttributeRevision(revision.value);
      check(current < Number.MAX_SAFE_INTEGER, 'Snapshot attributeRevision exhausted');
      const openOriginBuf = chunkBuffers[address.chunk * 3]!;
      const entityIdsBuf = chunkBuffers[address.chunk * 3 + (address.kind === 'nodes' ? 1 : 2)]!;
      if (
        !isBufferAttached(openOriginBuf) ||
        !isBufferAttached(originBuf) ||
        !isBufferAttached(entityIdsBuf) ||
        (liveEntityIdsBuf !== null && !isBufferAttached(liveEntityIdsBuf))
      ) {
        throw new Error('Cannot patch a transferred snapshot');
      }
      check(!isCurrent || isCurrent(), 'Scene changed during attribute patch');
      const attributeRevision = current + 1;
      // Define an own data property even for keys such as "__proto__" after structured clone.
      Object.defineProperty(attrs, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      Object.defineProperty(chunk, 'attributeRevision', { value: attributeRevision });
      return {
        ...address,
        key,
        geometryRevision,
        attributeRevision,
      };
    },
  };
}

/** Validate a snapshot and return a handle for in-place attribute updates. */
export function openSnapshot(snapshot: SceneSnapshot): SnapshotHandle {
  const checked = openCheckedSnapshot(snapshot);
  return {
    patchAttribute(id, key, value) {
      return checked.patchAttribute(id, key, value);
    },
  };
}
