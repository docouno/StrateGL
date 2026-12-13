import {
  afterRead,
  assertBuffersAttached,
  check,
  forEachDense,
  isAttachedArrayBuffer,
  isPlainObject,
  isTypedArray,
  isTypedArrayWithLength,
  readAttachedArrayBuffer,
  type ReadSignal,
  typedArrayBuffer,
  typedArrayLength,
} from '../guards.js';
import { checkAttribute, readAttribute } from './attributes.js';
import { collectTableBuffers } from './columns.js';
import type { Scalar } from './model.js';
import {
  SNAPSHOT_VERSION,
  type Chunk,
  type PackedAttributes,
  type SceneSnapshot,
} from './snapshot.js';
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
  signal?: ReadSignal,
): Map<string, RowAddress> {
  const addresses = new Map<string, RowAddress>();
  const checkedBuffers: ArrayBuffer[] = [];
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
        const entity = afterRead(entities[entityIndex]!, signal);
        addresses.set(afterRead(entity.id, signal), { chunk: index, kind, row });
      }
    }
  });
  assertBuffersAttached(checkedBuffers, 'Cannot open a transferred snapshot');
  return addresses;
}

// Separate snapshot wrappers and handles can share the same attribute records.
// Track the actual writes without changing the transferable data.
const edits = new WeakMap<PackedAttributes, number>();
export let editSequence = 0;

export function editedSince(attributes: PackedAttributes, before: number): boolean {
  return (edits.get(attributes) ?? 0) > before;
}

export function openSnapshot(snapshot: SceneSnapshot): SnapshotHandle {
  const editor = createSnapshotEditor(snapshot);
  return {
    patchAttribute(id, key, value) {
      return editor.patchAttribute(id, key, value);
    },
  };
}

export function createSnapshotEditor(
  snapshot: SceneSnapshot,
  tables: SceneSnapshot = snapshot,
  owner?: ReadSignal,
) {
  if (!isPlainObject(tables) || tables.schemaVersion !== SNAPSHOT_VERSION) {
    throw new Error('Unsupported snapshot schemaVersion');
  }
  const addresses = buildSnapshotAddresses(tables, owner);
  const pathBuffers = new Set<ArrayBuffer>();
  collectTableBuffers(tables.corridorSpans, 'pathSpan', pathBuffers);
  collectTableBuffers(tables.edgeSpans, 'pathSpan', pathBuffers);
  assertBuffersAttached([...pathBuffers], 'Cannot open a transferred snapshot');
  return {
    patchAttribute(
      id: string,
      key: string,
      value: Scalar,
      signal?: ReadSignal,
    ): AttributePatch | null {
      const address = addresses.get(id);
      if (!address) {
        throw new Error(`Unknown patch target: ${id}`);
      }
      checkAttribute(key, value);
      const chunks = afterRead(snapshot.chunks, signal);
      const chunk = afterRead(chunks[address.chunk]!, signal);
      const origin = afterRead(chunk.origin, signal);
      if (
        !isTypedArrayWithLength(origin, 'Float64Array', 3) ||
        !isAttachedArrayBuffer(typedArrayBuffer(origin))
      ) {
        throw new Error('Cannot patch a transferred snapshot');
      }
      const table = afterRead(chunk[address.kind], signal);
      const indices = afterRead(table.entityIndex, signal);
      const entityIndex = afterRead(indices[address.row], signal);
      if (entityIndex === undefined) {
        throw new Error('Cannot patch a transferred snapshot');
      }
      const records = afterRead(snapshot[address.kind], signal);
      const record = afterRead(records[entityIndex]!, signal);
      const attrs = afterRead(record.attributes, signal);
      if (afterRead(readAttribute(attrs, key), signal) === value) {
        return null;
      }
      const geometryRevision = afterRead(chunk.geometryRevision, signal);
      const revision = Object.getOwnPropertyDescriptor(chunk, 'attributeRevision');
      // Even the last descriptor lookup can hand this snapshot to a new owner.
      signal?.throwIfAborted();
      check(revision?.writable === true, 'Snapshot attributeRevision must be writable');
      const current = readAttributeRevision(revision.value);
      check(current < Number.MAX_SAFE_INTEGER, 'Snapshot attributeRevision exhausted');
      const attributeRevision = current + 1;
      // Define an own data property even for keys such as "__proto__" after structured clone.
      Object.defineProperty(attrs, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      signal?.throwIfAborted();
      Object.defineProperty(chunk, 'attributeRevision', { value: attributeRevision });
      signal?.throwIfAborted();
      edits.set(attrs, ++editSequence);
      return {
        ...address,
        key,
        geometryRevision,
        attributeRevision,
      };
    },
  };
}
