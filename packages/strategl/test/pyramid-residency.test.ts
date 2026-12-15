import { expect, it, vi } from 'vitest';
import { buildLayoutPyramid, openPyramidPart } from '../src/layout.js';
import { PyramidResidency } from '../src/runtime/pyramid-residency.js';

const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const version = { source: 's', view: 'v', data: '1', layout: 'l', access: 'a' };

function prepare() {
  const graph = {
    containers: [
      { id: 'R', parentId: null },
      ...['A', 'B', 'C', 'D', 'F'].map((id) => ({ id, parentId: 'R' })),
      ...['X', 'Y'].map((id) => ({ id, parentId: 'A' })),
      ...['Z', 'T'].map((id) => ({ id, parentId: 'D' })),
    ],
    nodes: ['X', 'Y', 'B', 'C', 'F', 'Z', 'T'].flatMap((containerId) =>
      Array.from({ length: containerId === 'T' ? 128 : 1 }, (_, i) => ({
        id: containerId + i,
        containerId,
      })),
    ),
    landmarks: [],
    edges: [],
  };
  const packets = new Map<number, ArrayBuffer>();
  const ref = buildLayoutPyramid(graph, { limits, version }, ({ partId }, buffer) => {
    packets.set(partId, buffer);
  });
  const root = openPyramidPart(packets.get(0)!, { kind: 'root', ref }, limits);
  const store = new PyramidResidency(root);
  const ids = new Map<string, number>();
  const queue = [root];
  for (const part of queue) {
    // Deliberately load siblings in reverse partId order.
    for (const entry of part.children.toReversed()) {
      const { partId } = entry.ref;
      ids.set(entry.summary.id, partId);
      if (entry.summary.id !== 'T') {
        const child = openPyramidPart(packets.get(partId)!, { kind: 'child', entry }, limits);
        store.insert(child);
        queue.push(child);
      }
    }
  }
  return { root, store, id: (name: string) => ids.get(name)! };
}

it.each([
  { refreshParent: false, order: 'ZXYAB' },
  { refreshParent: true, order: 'ZXYBA' },
])('scans residents once and evicts leaves in LRU order $order', ({ refreshParent, order }) => {
  const { root, store, id } = prepare();
  const target = store.entries.get(id('T'))!;
  const parent = store.parts.get(id('D'))!;
  const charge = store.protect(root, [], ['C0']);
  store.retain(charge, id('F'));
  const cache = {
    maxBytes: charge.total.bytes + parent.ref.byteLength + target.ref.byteLength,
    maxRecords: charge.total.records + parent.ref.recordCount + target.ref.recordCount,
  };

  // After X and Y leave, A wins the tie with B unless A was used more recently.
  store.touch([id('X'), id('Y'), id('B')]);
  if (refreshParent) {
    store.touch([id('A')]);
  }
  const scans = vi.spyOn(store.parts, Symbol.iterator);
  const evicted: string[] = [];
  const result = store.makeRoom(target, cache, 0, 0, charge, (part) => {
    evicted.push(part.summary.id);
  });
  expect(result).toBe('ready');
  expect(evicted.join('')).toBe(order);
  expect(scans).toHaveBeenCalledTimes(1);
  expect(store.residentBytes + target.ref.byteLength).toBe(cache.maxBytes);
  expect(store.residentRecords + target.ref.recordCount).toBe(cache.maxRecords);
});
