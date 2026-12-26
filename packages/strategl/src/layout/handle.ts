import {
  assertBuffersAttached,
  check,
  forEachDense,
  isAttachedArrayBuffer,
  isBufferAttached,
  isPlainObject,
  isTypedArray,
  isTypedArrayWithLength,
  snapshotField,
  typedArrayBuffer,
} from '../guards.js';
import { checkAttribute, readAttribute } from './attributes.js';
import { collectTableBuffers } from './columns.js';
import type { Scalar } from './model.js';
import {
  hasLayoutTables,
  SNAPSHOT_VERSION,
  type Chunk,
  type PackedNode,
  type SceneSnapshot,
} from './snapshot.js';
import { decodeSpatialIndex, type SpatialIndex } from './spatial-index.js';
import {
  hasValidOrigin,
  readAttributeRevision,
  validateSceneSnapshot,
  type CapturedSnapshot,
  type ObjectRowIndex,
} from './validate-snapshot.js';

export function getTransferList(value: SceneSnapshot | SpatialIndex): ArrayBuffer[] {
  check(isPlainObject(value), 'Expected a SceneSnapshot or SpatialIndex');
  if ('buffer' in value) {
    const tree = decodeSpatialIndex(value as unknown as SpatialIndex);
    return [tree.chunkTreeBoxes.buffer as ArrayBuffer];
  }
  const { chunks } = value;
  check(
    value.schemaVersion === SNAPSHOT_VERSION && Array.isArray(chunks) && hasLayoutTables(value),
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

interface SnapshotEditor {
  patchAttribute(
    id: string,
    key: string,
    value: Scalar,
    isCurrent?: () => boolean,
  ): { patch: AttributePatch; attributes: PackedNode['attributes'] } | null;
}

interface EditSource {
  readonly targets: ObjectRowIndex;
  readonly sourceChunks: readonly Chunk[];
}

function editChunk({ targets, sourceChunks }: EditSource, index: number) {
  return {
    owner: sourceChunks[index]!,
    origin: targets.chunkOriginBuffers[index]!,
    nodes: targets.chunkNodeBuffers[index]!,
    landmarks: targets.chunkLandmarkBuffers[index]!,
  };
}

export function openSnapshot(snapshot: SceneSnapshot): SnapshotHandle {
  const source = validateSceneSnapshot(snapshot, { targetsOnly: 'editing' });
  const { targets, records } = source;
  // Empty chunks have no editable rows. Keep only the occupied chunks and
  // their checked buffers without reading the host tables again.
  const chunks = new Map<number, ReturnType<typeof editChunk>>();
  for (let i = 0; i < source.sourceChunks.length; i++) {
    if (targets.chunkNodeCounts[i] || targets.chunkLandmarkCounts[i]) {
      chunks.set(i, editChunk(source, i));
    }
  }
  const editor = attributeEditor(
    targets,
    (index) => chunks.get(index)!,
    (kind, index) => records[kind][index]!,
  );
  return {
    patchAttribute(id, key, value) {
      return editor.patchAttribute(id, key, value)?.patch ?? null;
    },
  };
}

/** Installed scenes already own the checked geometry and its target index. */
export function createSnapshotEditor(
  source: EditSource & { readonly captured: CapturedSnapshot },
): SnapshotEditor {
  return attributeEditor(
    source.targets,
    (index) => editChunk(source, index),
    (kind, index) => source.captured[kind][index]!.source,
  );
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

function attributeEditor(
  { slots, containerCount, nodeCount, entityChunks, entityRows }: ObjectRowIndex,
  chunkAt: (index: number) => ReturnType<typeof editChunk>,
  recordAt: (kind: RowAddress['kind'], index: number) => PackedNode,
): SnapshotEditor {
  let owned: WeakSet<object> | undefined;
  return {
    patchAttribute(id, key, value, isCurrent) {
      const slot = slots.get(id);
      if (slot === undefined || slot < containerCount) {
        throw new Error(`Unknown patch target: ${id}`);
      }
      checkAttribute(key, value);
      const rank = slot - containerCount;
      const index = entityChunks[rank]!;
      const guard = chunkAt(index);
      const chunk = guard.owner;
      const kind = rank < nodeCount ? 'nodes' : 'landmarks';
      const expected = kind === 'nodes' ? rank : rank - nodeCount;
      const record = recordAt(kind, expected);
      const row = entityRows[rank]!;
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
      const entityIds = chunk[kind].entityIndex;
      check(isTypedArray(entityIds, 'Uint32Array'), 'Invalid snapshot entityIndex');
      const liveEntityIdsBuf = typedArrayBuffer(entityIds);
      const entityIndex = entityIds[row];
      if (entityIndex === undefined) {
        throw new Error('Cannot patch a transferred snapshot');
      }
      check(entityIndex === expected, 'Snapshot patch address changed');
      const attrs = record.attributes;
      if (readAttribute(attrs, key) === value) {
        return null;
      }
      const geometryRevision = snapshotField(chunk, 'geometryRevision');
      check(revision?.writable === true, 'Snapshot attributeRevision must be writable');
      check(current < Number.MAX_SAFE_INTEGER, 'Snapshot attributeRevision exhausted');
      const attributeRevision = current + 1;
      const verify = () => {
        if (
          !isBufferAttached(guard.origin) ||
          !isBufferAttached(originBuf) ||
          !isBufferAttached(guard[kind]) ||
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
      return {
        patch: {
          chunk: index,
          kind,
          row,
          key,
          geometryRevision,
          attributeRevision,
        },
        attributes: published,
      };
    },
  };
}
