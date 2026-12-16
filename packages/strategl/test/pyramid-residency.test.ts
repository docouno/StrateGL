import { expect, it, vi } from 'vitest';
import {
  buildLayoutPyramid,
  openPyramidPart,
  type LayoutGraph,
  type PyramidEntry,
} from '../src/layout.js';
import { PyramidResidency } from '../src/runtime/pyramid-residency.js';

const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const version = { source: 's', view: 'v', data: '1', layout: 'l', access: 'a' };

function openRoot(graph: LayoutGraph) {
  const packets = new Map<number, ArrayBuffer>();
  const ref = buildLayoutPyramid(graph, { limits, version }, ({ partId }, buffer) => {
    packets.set(partId, buffer);
  });
  const root = openPyramidPart(packets.get(0)!, { kind: 'root', ref }, limits);
  const open = (entry: PyramidEntry) =>
    openPyramidPart(packets.get(entry.ref.partId)!, { kind: 'child', entry }, limits);
  return { root, store: new PyramidResidency(root), open };
}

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
  const { root, store, open } = openRoot(graph);
  const ids = new Map<string, number>();
  const queue = [root];
  for (const part of queue) {
    // Deliberately load siblings in reverse partId order.
    for (const entry of part.children.toReversed()) {
      const { partId } = entry.ref;
      ids.set(entry.summary.id, partId);
      if (entry.summary.id !== 'T') {
        const child = open(entry);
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
  store.select(new Set(['C0']));
  const charge = store.protect(root, []);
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

it('prices shared ancestors once per admission pass across different parents', () => {
  const depth = 64;
  const containers = Array.from({ length: depth }, (_, i) => ({
    id: 'c' + i,
    parentId: i ? 'c' + (i - 1) : null,
  }));
  const { root, store, open } = openRoot({
    containers,
    nodes: containers.map(({ id }) => ({ id: 'n' + id, containerId: id })),
    landmarks: [],
    edges: [],
  });
  const leaves: PyramidEntry[] = [];
  for (const part of store.parts.values()) {
    for (const entry of part.children) {
      if (entry.childCount) {
        store.insert(open(entry));
      } else {
        leaves.push(entry);
      }
    }
  }
  expect(leaves).toHaveLength(depth);
  const tight = { maxBytes: store.residentBytes, maxRecords: store.residentRecords };
  const deepest = leaves.at(-1)!.parentPartId!;
  const reads = vi.spyOn(store.parts, 'get');
  const charge = store.protect(root, []);
  for (const held of [false, true]) {
    reads.mockClear();
    if (held) {
      store.retain(charge, deepest);
    }
    for (const entry of leaves) {
      expect(store.admission(entry, limits, charge)).toBe('ready');
      // Shallower paths can release the tail once its temporary pin ends.
      const expected = entry.parentPartId === deepest ? 'budget' : held ? 'wait' : 'ready';
      expect(store.admission(entry, tight, charge)).toBe(expected);
    }
    expect(reads.mock.calls.length).toBeLessThanOrEqual(4 * depth);
  }
});

it.each(['maxBytes', 'maxRecords'] as const)(
  'distinguishes a shared temporary ancestor from a competing pin under %s',
  (axis) => {
    const { root, store, id } = prepare();
    const target = store.entries.get(id('T'))!;
    const sibling = store.parts.get(id('Z'))!;
    const charge = store.protect(root, []);
    expect(store.admission(target, limits, charge)).toBe('ready');
    store.retain(charge, sibling.ref.partId);
    const cache = {
      maxBytes: charge.total.bytes + target.ref.byteLength,
      maxRecords: charge.total.records + target.ref.recordCount,
    };
    // Both paths need D. Only Z can be released to make room for T.
    expect(store.admission(target, cache, charge)).toBe('ready');
    cache[axis] -= axis === 'maxBytes' ? sibling.ref.byteLength : sibling.ref.recordCount;
    expect(store.admission(target, cache, charge)).toBe('wait');
    cache[axis]--;
    expect(store.admission(target, cache, charge)).toBe('budget');
  },
);
