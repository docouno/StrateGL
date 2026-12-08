import { check, isPlainObject } from '../guards.js';
import { checkAttribute, readAttribute } from './attributes.js';
import type { Scalar } from './model.js';
import type { SceneSnapshot } from './snapshot.js';
import { decodeSpatialIndex, type SpatialIndex } from './spatial-index.js';

export function getTransferList(value: SceneSnapshot | SpatialIndex): ArrayBuffer[] {
  check(isPlainObject(value), 'Expected a SceneSnapshot or SpatialIndex');
  if (Object.hasOwn(value, 'buffer')) {
    const index = value as unknown as SpatialIndex;
    decodeSpatialIndex(index);
    return [index.buffer];
  }
  check(Array.isArray(value.chunks), 'Expected a SceneSnapshot or SpatialIndex');
  const snapshot = value as unknown as SceneSnapshot;
  const buffers = new Set<ArrayBuffer>();
  for (const chunk of snapshot.chunks) {
    buffers.add(chunk.origin.buffer);
    for (const table of [
      chunk.nodes,
      chunk.landmarks,
      chunk.ground,
      chunk.corridors,
      chunk.edges,
    ]) {
      for (const column of Object.values(table)) {
        buffers.add(column.buffer);
      }
    }
  }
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
  if (snapshot.schemaVersion !== 1) {
    throw new Error('Unsupported snapshot schemaVersion');
  }
  const addresses = new Map<string, RowAddress>();
  snapshot.chunks.forEach((chunk, index) => {
    if (!chunk.origin.byteLength) {
      throw new Error('Cannot open a transferred snapshot');
    }
    for (const kind of ['nodes', 'landmarks'] as const) {
      chunk[kind].entityIndex.forEach((entityIndex, row) => {
        addresses.set(snapshot[kind][entityIndex]!.id, { chunk: index, kind, row });
      });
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
