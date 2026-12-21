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
  snapshotField,
  typedArrayBuffer,
  typedArrayLength,
} from '../guards.js';
import { checkAttribute, readAttribute } from './attributes.js';
import { collectTableBuffers } from './columns.js';
import type { Scalar } from './model.js';
import { readRow } from './validation.js';
import { SNAPSHOT_VERSION, type Chunk, type PackedNode, type SceneSnapshot } from './snapshot.js';
import { decodeSpatialIndex, type SpatialIndex } from './spatial-index.js';
import {
  hasValidOrigin,
  readAttributeRevision,
  readChunkRevision,
  type CapturedSnapshot,
  type ValidatedTargetData,
} from './validate-snapshot.js';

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

interface EditRow extends RowAddress {
  readonly owner: Chunk;
  readonly record: PackedNode;
  readonly entityIndex: number;
}

interface EditSource {
  readonly targets: ValidatedTargetData;
  readonly sourceChunks: readonly Chunk[];
  readonly captured: CapturedSnapshot;
}

function buildSnapshotAddresses(
  snapshot: SceneSnapshot,
  checkedBuffers: ArrayBuffer[],
): Map<string, EditRow> {
  const addresses = new Map<string, EditRow>();
  const { nodes, landmarks } = snapshot;
  forEachDense(snapshot.chunks, 'snapshot chunks', (raw, index) => {
    check(isPlainObject(raw), 'Invalid snapshot chunk');
    const chunk = raw as unknown as Chunk;
    snapshotField(chunk, 'geometryRevision');
    readChunkRevision(chunk);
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
      const entities = kind === 'nodes' ? nodes : landmarks;
      for (let row = 0; row < length; row++) {
        const entityIndex = ids[row];
        if (entityIndex === undefined) {
          throw new RangeError('Cannot open a transferred snapshot');
        }
        const record = readRow(entities, entityIndex, kind);
        const id = snapshotField(record, 'id');
        check(
          typeof id === 'string' && id.length > 0 && !addresses.has(id),
          'Invalid snapshot entity ID',
        );
        addresses.set(id, { chunk: index, kind, row, owner: chunk, record, entityIndex });
      }
    }
  });
  return addresses;
}

export function openSnapshot(snapshot: SceneSnapshot): SnapshotHandle {
  const editor = createSnapshotEditor(snapshot);
  return {
    patchAttribute(id, key, value) {
      return editor.patchAttribute(id, key, value)?.patch ?? null;
    },
  };
}

function addressLookup(
  snapshot: SceneSnapshot,
  chunkBuffers: ArrayBuffer[],
  source?: EditSource,
): (id: string) => EditRow | undefined {
  if (source) {
    const { slots, containerCount, nodeCount, entityChunks, entityRows } = source.targets;
    return (id) => {
      const slot = slots.get(id);
      if (slot === undefined || slot < containerCount) {
        return undefined;
      }
      const rank = slot - containerCount;
      const kind = rank < nodeCount ? 'nodes' : 'landmarks';
      const entityIndex = rank < nodeCount ? rank : rank - nodeCount;
      return {
        chunk: entityChunks[rank]!,
        kind,
        row: entityRows[rank]!,
        entityIndex,
        owner: source.sourceChunks[entityChunks[rank]!]!,
        record: source.captured[kind][entityIndex]!.source,
      };
    };
  }
  if (!isPlainObject(snapshot) || snapshot.schemaVersion !== SNAPSHOT_VERSION) {
    throw new Error('Unsupported snapshot schemaVersion');
  }
  snapshotField(snapshot, 'geometryRevision');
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
  return (id) => addresses.get(id);
}

export function defineAttribute(attrs: object, key: string, value: Scalar): void {
  // Define an own data property even for keys such as "__proto__" after structured clone.
  Object.defineProperty(attrs, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

export function createSnapshotEditor(snapshot: SceneSnapshot, source?: EditSource) {
  const chunkBuffers: ArrayBuffer[] = [];
  const resolveAddress = addressLookup(snapshot, chunkBuffers, source);
  const validated = source?.targets;
  let owned: WeakSet<object> | undefined;
  return {
    patchAttribute(
      id: string,
      key: string,
      value: Scalar,
      isCurrent?: () => boolean,
    ): { patch: AttributePatch; attributes: PackedNode['attributes'] } | null {
      const address = resolveAddress(id);
      if (!address) {
        throw new Error(`Unknown patch target: ${id}`);
      }
      checkAttribute(key, value);
      const { owner: chunk, record } = address;
      const revision = Object.getOwnPropertyDescriptor(chunk, 'attributeRevision');
      const current = readAttributeRevision(revision?.value);
      const origin = chunk.origin;
      if (!isTypedArrayWithLength(origin, 'Float64Array', 3)) {
        throw new Error('Cannot patch a transferred snapshot');
      }
      const originBuf = typedArrayBuffer(origin);
      if (!isAttachedArrayBuffer(originBuf)) {
        throw new Error('Cannot patch a transferred snapshot');
      }
      const entityIds = chunk[address.kind].entityIndex;
      check(isTypedArray(entityIds, 'Uint32Array'), 'Invalid snapshot entityIndex');
      const liveEntityIdsBuf = typedArrayBuffer(entityIds);
      const entityIndex = entityIds[address.row];
      if (entityIndex === undefined) {
        throw new Error('Cannot patch a transferred snapshot');
      }
      check(entityIndex === address.entityIndex, 'Snapshot patch address changed');
      const attrs = record.attributes;
      if (readAttribute(attrs, key) === value) {
        return null;
      }
      const geometryRevision = snapshotField(chunk, 'geometryRevision');
      check(revision?.writable === true, 'Snapshot attributeRevision must be writable');
      check(current < Number.MAX_SAFE_INTEGER, 'Snapshot attributeRevision exhausted');
      const openOriginBuf =
        validated?.chunkOriginBuffers[address.chunk] ?? chunkBuffers[address.chunk * 3]!;
      const entityIdsBuf =
        (address.kind === 'nodes'
          ? validated?.chunkNodeBuffers
          : validated?.chunkLandmarkBuffers)?.[address.chunk] ??
        chunkBuffers[address.chunk * 3 + (address.kind === 'nodes' ? 1 : 2)]!;
      const attributeRevision = current + 1;
      const verify = () => {
        if (
          !isBufferAttached(openOriginBuf) ||
          !isBufferAttached(originBuf) ||
          !isBufferAttached(entityIdsBuf) ||
          !isBufferAttached(liveEntityIdsBuf)
        ) {
          throw new Error('Cannot patch a transferred snapshot');
        }
        check(!isCurrent || isCurrent(), 'Scene changed during attribute patch');
        const latest = Object.getOwnPropertyDescriptor(chunk, 'attributeRevision');
        check(
          latest?.writable === true && latest.value === current,
          'Snapshot changed during attribute patch',
        );
      };
      let published = attrs;
      if (owned?.has(attrs)) {
        verify();
        defineAttribute(attrs, key, value);
      } else {
        // Progressive snapshots can share frozen empty records or borrow input attributes.
        const nextAttrs: Record<string, Scalar> =
          Object.getPrototypeOf(attrs) === null
            ? (Object.create(null) as Record<string, Scalar>)
            : {};
        for (const name of Object.keys(attrs)) {
          defineAttribute(nextAttrs, name, attrs[name]!);
        }
        defineAttribute(nextAttrs, key, value);
        // Never invoke an attribute setter between the final check and revision commit.
        const descriptor = Object.getOwnPropertyDescriptor(record, 'attributes');
        check(
          descriptor?.writable === true ||
            (descriptor?.configurable === true && !('value' in descriptor)),
          'Snapshot attributes must be writable',
        );
        verify();
        Object.defineProperty(record, 'attributes', { value: nextAttrs, writable: true });
        published = nextAttrs;
        owned ??= new WeakSet<object>();
        owned.add(nextAttrs);
      }
      Object.defineProperty(chunk, 'attributeRevision', { value: attributeRevision });
      if (source) {
        Object.defineProperty(source.captured.chunks[address.chunk]!, 'attributeRevision', {
          value: attributeRevision,
        });
      }
      return {
        patch: {
          chunk: address.chunk,
          kind: address.kind,
          row: address.row,
          key,
          geometryRevision,
          attributeRevision,
        },
        attributes: published,
      };
    },
  };
}
