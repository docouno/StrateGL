import { expect, it, vi } from 'vitest';
import {
  buildLayoutPyramid,
  openPyramidPart,
  type LayoutGraph,
  type PyramidExpectation,
  type PyramidLimits,
  type PyramidVersion,
} from '../src/layout.js';
import { readPyramidPart } from '../src/layout/pyramid-codec.js';
import {
  DATA_START,
  DIRECTORY_ROW,
  HEADER,
  REF_RECORDS,
  refBytes,
  tables,
  type Table,
} from '../src/layout/pyramid-format.js';
import { summaryGraph } from './summary-fixture.js';

const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
const terminal: LayoutGraph = {
  containers: [{ id: 'R', parentId: null }],
  nodes: Array.from({ length: 32 }, (_, i) => ({
    id: 'n' + i,
    containerId: 'R',
    attributes: { metric: i / 32 },
  })),
  landmarks: [],
  edges: [],
};

function fixture(graph = summaryGraph(), revision: PyramidVersion = version) {
  const buffers = new Map<number, ArrayBuffer>();
  const root = buildLayoutPyramid(graph, { limits, version: revision }, (ref, buffer) => {
    expect(buffer.byteLength).toBe(ref.byteLength);
    buffers.set(ref.partId, structuredClone(buffer, { transfer: [buffer] }));
    expect(buffer.byteLength).toBe(0);
  });
  const expected = { kind: 'root', ref: root } as const;
  const buffer = buffers.get(root.partId)!;
  return { root, expected, buffer, buffers };
}

it('opens one verified child without consuming storage or mutating the opened parent', () => {
  const { root, expected, buffers, buffer } = fixture();
  const copy = buffer.slice(0);
  const bytes = new Uint8Array(copy);
  const opened = openPyramidPart(copy, expected, limits);
  expect(copy.byteLength).toBe(0);
  expect(bytes.byteLength).toBe(0);
  expect(() => openPyramidPart(copy, expected, limits)).toThrow(/buffer/);
  expect(() => readPyramidPart(structuredClone(opened))).toThrow(/open pyramid part/);
  const internal = readPyramidPart(opened);
  expect(internal.index.boxes.buffer.byteLength).toBe(root.byteLength);
  expect(internal.summary.cells[0]!.runs.buffer).toBe(internal.index.boxes.buffer);
  expect(opened.index).toEqual({
    version,
    partId: root.partId,
    byteLength:
      internal.index.boxes.byteLength +
      internal.index.indices.byteLength +
      internal.index.levels.byteLength +
      internal.index.refs.byteLength,
    leafCount: internal.index.refs.length / 2,
    nodeCount: internal.index.boxes.length / 6,
    levelCount: internal.index.levels.length,
  });
  expect(Object.isFrozen(opened.index)).toBe(true);
  expect(opened.index).toBe(opened.index);
  const firstRuns = opened.summary.cells[0]!.runs;
  expect(Object.isFrozen(firstRuns)).toBe(true);
  expect(opened.summary.cells[0]!.runs).toBe(firstRuns);
  expect(firstRuns).toEqual([...internal.summary.cells[0]!.runs]);
  const original = structuredClone(opened);
  for (const entry of [...opened.children].reverse()) {
    const packet = buffers.get(entry.ref.partId)!;
    expect(Object.isFrozen(entry)).toBe(true);
    expect(Object.isFrozen(entry.summary.peak!.attributes)).toBe(true);
    expect(Object.isFrozen(entry.summary.cells[0]!.bounds)).toBe(true);
    // Expectations are plain serializable values (e.g. transferred from a Worker).
    const clonedEntry = structuredClone(entry);
    const child = openPyramidPart(packet.slice(0), { kind: 'child', entry: clonedEntry }, limits);
    expect(child.summary).toEqual(entry.summary);
    expect(child.index.partId).toBe(entry.ref.partId);
    expect(child.parentPartId).toBe(root.partId);
    expect(() =>
      openPyramidPart(
        packet.slice(0),
        { kind: 'child', entry: { ...clonedEntry, worldPackId: 'wrong' } },
        limits,
      ),
    ).toThrow(/parent entry/);
    expect(() =>
      openPyramidPart(
        packet.slice(0),
        { kind: 'child', entry: { ...clonedEntry, rootCount: 1 } },
        limits,
      ),
    ).toThrow(/child expectation/);
    if (child.summary.id === 'B') {
      expect(() =>
        openPyramidPart(
          packet.slice(0),
          { kind: 'child', entry: { ...clonedEntry, rootCount: 24 } },
          limits,
        ),
      ).toThrow(/rank outside/);
      expect(child.objects).toHaveLength(24);
      const childInternal = readPyramidPart(child);
      const { refs } = childInternal.index;
      const firstExact = child.summary.cells.length + 1;
      expect(refs.slice(-2)).toEqual(Uint32Array.of(1, firstExact + 23));
    }
  }
  expect(opened).toEqual(original);
  expect(buffer.byteLength).toBe(root.byteLength);
});

it('opens only the root under its exact budget even when an unopened child is larger', () => {
  const { root, expected, buffer, buffers } = fixture();
  const opened = openPyramidPart(buffer.slice(0), expected, limits);
  const b = opened.children.find((entry) => entry.summary.id === 'B')!;
  expect(b.ref.byteLength).toBeGreaterThan(root.byteLength);
  const exactRoot = {
    maxBytes: root.byteLength + refBytes(version),
    maxRecords: root.recordCount + REF_RECORDS,
  };
  const part = openPyramidPart(buffer.slice(0), expected, exactRoot);
  expect(part.ref).toEqual(root);
  expect(part.children.find((entry) => entry.summary.id === 'B')!.ref).toEqual(b.ref);
  expect(() =>
    openPyramidPart(buffers.get(b.ref.partId)!.slice(0), { kind: 'child', entry: b }, exactRoot),
  ).toThrow(/maxBytes/);
});

it('includes the external reference exactly once when budgeting the entire opening', () => {
  const { expected, root, buffer } = fixture(terminal);
  const descriptor =
    12 + Object.values(version).reduce((sum, text) => sum + 4 + text.length * 2, 0);
  const exact = { maxBytes: buffer.byteLength + descriptor, maxRecords: root.recordCount + 6 };
  const emit = vi.fn();
  expect(buildLayoutPyramid(terminal, { version, limits: exact }, emit)).toEqual(root);
  expect(emit).toHaveBeenCalledOnce();
  expect(openPyramidPart(buffer.slice(0), expected, exact).ref).toEqual(root);
  for (const axis of ['maxBytes', 'maxRecords'] as const) {
    const narrow = { ...exact, [axis]: exact[axis] - 1 };
    const error = new RegExp(
      axis + '.*' + exact.maxBytes + ' bytes and ' + exact.maxRecords + ' records',
    );
    expect(() => buildLayoutPyramid(terminal, { version, limits: narrow }, emit)).toThrow(error);
    expect(() => openPyramidPart(buffer, expected, narrow)).toThrow(error);
    expect(buffer.byteLength).toBe(root.byteLength);
    expect(emit).toHaveBeenCalledOnce();
  }
});

it('checks per-part budgets and rejects non-positive, fractional and oversized limits', () => {
  const { buffer, expected, buffers } = fixture();
  const entry = openPyramidPart(buffer, expected, limits).children.find(
    (c) => c.summary.id === 'B',
  )!;
  const packet = buffers.get(entry.ref.partId)!;
  const exact = { maxBytes: packet.byteLength, maxRecords: entry.ref.recordCount };
  const child = { kind: 'child', entry } as const;
  expect(openPyramidPart(packet.slice(0), child, exact).ref).toEqual(entry.ref);
  for (const axis of ['maxBytes', 'maxRecords'] as const) {
    for (const value of [exact[axis] - 1, 0, -1, 1.5, 2 ** 32, NaN]) {
      const bad: PyramidLimits = { ...exact, [axis]: value };
      expect(() => openPyramidPart(packet, child, bad)).toThrow();
      expect(packet.byteLength).toBe(entry.ref.byteLength);
    }
  }
});

it('rejects impossible header-minimum sizes in both the root descriptor and advertised children', () => {
  const { root, expected, buffer } = fixture();
  const invalid = [{ byteLength: 1 }, { recordCount: 1 }, { byteLength: DATA_START - 1 }];
  for (const change of invalid) {
    const ref = { ...root, ...change };
    expect(() => openPyramidPart(buffer, { kind: 'root', ref }, limits)).toThrow(/reference size/);
    expect(buffer.byteLength).toBe(root.byteLength);
  }
  const original = new DataView(buffer);
  const child = original.getUint32(68, true) + 32;
  for (const [offset, value] of [
    [4, 0],
    [4, 1],
    [4, DATA_START - 1],
    [8, 0],
    [8, 1],
    [8, 15],
  ] as const) {
    const damaged = buffer.slice(0);
    new DataView(damaged).setUint32(child + offset, value, true);
    expect(() => openPyramidPart(damaged, expected, limits)).toThrow(/reference size/);
  }
});

it('checks terminal capacity even when parent and child intervals agree', () => {
  const { buffer, expected } = fixture({
    ...terminal,
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
    ],
    nodes: Array.from({ length: 1025 }, (_, i) => ({ id: 'n' + i, containerId: 'A' })),
  });
  const view = new DataView(buffer);
  const entry = view.getUint32(68, true);
  view.setUint32(entry + 24, 2, true);
  view.setUint32(entry + 32 + 24, 2, true);
  expect(() => openPyramidPart(buffer, expected, limits)).toThrow(/terminal interval/);
});

it('bounds exact and promoted ranks by the root count through every verified level', () => {
  function corrupt(bytes: ArrayBuffer, expected: PyramidExpectation, rank: number) {
    const damaged = bytes.slice(0);
    const view = new DataView(damaged);
    // Skip the part peak. Change a non-peak exact row or the first child peak.
    const objects = view.getUint32(56 + 8 * 12, true);
    const row = view.getUint32(48, true) ? 2 : 1;
    view.setUint32(objects + row * 96 + 16, rank, true);
    expect(() => openPyramidPart(damaged, expected, limits)).toThrow(/rank outside/);
  }
  const small = fixture({ ...terminal, nodes: terminal.nodes.slice(0, 3) });
  corrupt(small.buffer, small.expected, 0xffffffff);
  const { buffer, buffers, expected } = fixture();
  corrupt(buffer, expected, 36);
  const root = openPyramidPart(buffer, expected, limits);
  const a = root.children.find((child) => child.summary.id === 'A')!;
  const parent = openPyramidPart(buffers.get(a.ref.partId)!, { kind: 'child', entry: a }, limits);
  const entry = parent.children.find((child) => child.summary.id === 'A2')!;
  const child = { kind: 'child', entry } as const;
  const bytes = buffers.get(entry.ref.partId)!;
  corrupt(bytes, child, root.summary.count);
  const part = openPyramidPart(bytes, child, limits);
  expect(part.objects.every((row) => row.rank >= part.summary.count)).toBe(true);
});

it('preserves UTF-16 code units, signed zero, own attribute names, landmarks and ports', () => {
  const id = '🌘\ud800' + 'x'.repeat(4096) + '\udc00';
  const attributes = {
    ['__proto__']: '\udc00',
    ok: true,
    empty: '',
    signed: -0,
    ['\ud800']: false,
  };
  const ports = [{ id: 'uplink', side: 'vMax' as const, u: 0.5, v: 1, z: 0.25 }];
  const graph = {
    containers: [{ id: 'p:root', parentId: null }],
    nodes: [],
    edges: [],
    landmarks: [{ id, containerId: 'p:root', kind: 'x', ports, attributes }],
  };
  const { buffer, expected } = fixture(graph, { ...version, source: '\udc00☂' });
  expect(new Uint8Array(fixture(graph, { ...version, source: '\udc00☂' }).buffer)).toEqual(
    new Uint8Array(buffer),
  );
  const result = openPyramidPart(buffer, expected, limits);
  expect(result.objects[0]).toMatchObject({ id, landmarkKind: 'x', ports, attributes });
  expect(result.objects[0]!.attributes.signed).toBe(-0);
  expect(Object.hasOwn(result.objects[0]!.attributes, '__proto__')).toBe(true);
  expect(result.summary.peak).toEqual(result.objects[0]);
  const tiny = { ...limits, maxBytes: 4096 };
  expect(() => buildLayoutPyramid(graph, { version, limits: tiny }, vi.fn())).toThrow(/maxBytes/);
});

it('requires a fixed, attached, correctly sized ArrayBuffer before touching the directory', () => {
  const { buffer, expected } = fixture(terminal);
  const resizable = Reflect.construct(ArrayBuffer, [
    buffer.byteLength,
    { maxByteLength: buffer.byteLength },
  ]) as ArrayBuffer;
  new Uint8Array(resizable).set(new Uint8Array(buffer));
  const large = new ArrayBuffer(buffer.byteLength + 8);
  new Uint8Array(large).set(new Uint8Array(buffer));
  Object.defineProperty(large, 'byteLength', { value: buffer.byteLength });
  for (const bad of [
    resizable,
    large,
    buffer.slice(0, -1),
    new Uint8Array(buffer),
    new SharedArrayBuffer(buffer.byteLength),
  ]) {
    expect(() => openPyramidPart(bad as ArrayBuffer, expected, limits)).toThrow(/buffer/);
  }
  expect(() =>
    openPyramidPart(
      buffer,
      { ...expected, kind: 'alien' } as unknown as PyramidExpectation,
      limits,
    ),
  ).toThrow(/expectation/);
});

it('rejects all stale version dimensions and a swapped index from an equal-size publication', () => {
  const { buffer, root, expected } = fixture(terminal);
  for (const key of Object.keys(version)) {
    const stale = fixture(terminal, { ...version, [key]: '!' });
    expect(stale.root.byteLength).toBe(root.byteLength);
    expect(() => openPyramidPart(stale.buffer.slice(0), expected, limits)).toThrow(/version/);
    const offset = new DataView(buffer).getUint32(
      HEADER + tables.indexOf('indexRef') * DIRECTORY_ROW,
      true,
    );
    const mixed = buffer.slice(0);
    new Uint8Array(mixed, offset).set(new Uint8Array(stale.buffer, offset));
    expect(() => openPyramidPart(mixed, expected, limits)).toThrow(/index version/);
  }
});

it('checks parent identity, terminal range, advertised summary and destination even at fixed length', () => {
  const { buffer, expected, buffers } = fixture();
  const entry = openPyramidPart(buffer, expected, limits).children.find(
    (c) => c.summary.id === 'B',
  )!;
  const packet = buffers.get(entry.ref.partId)!;
  const child = { kind: 'child', entry } as const;
  expect(() => openPyramidPart(packet.slice(0), { kind: 'root', ref: entry.ref }, limits)).toThrow(
    /root/,
  );
  for (const field of ['parent', 'interval', 'peak']) {
    const damaged = packet.slice(0);
    const view = new DataView(damaged);
    const at = view.getUint32(56 + 12, true);
    if (field === 'parent') {
      view.setUint32(at + 12, 1, true);
    } else if (field === 'interval') {
      view.setUint32(at + 20, entry.firstTerminal + 1, true);
      view.setUint32(at + 24, entry.endTerminal + 1, true);
    } else {
      const attributes = view.getUint32(56 + 9 * 12, true);
      view.setFloat64(attributes + 8, 0, true);
    }
    expect(() => openPyramidPart(damaged, child, limits)).toThrow(/parent entry/);
  }
});

it('rejects malformed, overlapping or unused records and non-conservative or misaddressed index leaves', () => {
  const { buffer, expected } = fixture(terminal);
  const corrupt = (
    error: RegExp,
    edit: (view: DataView, table: (name: Table) => number) => void,
  ) => {
    const packet = buffer.slice(0);
    const view = new DataView(packet);
    edit(view, (name) => view.getUint32(HEADER + tables.indexOf(name) * DIRECTORY_ROW, true));
    expect(() => openPyramidPart(packet, expected, limits)).toThrow(error);
  };
  for (const offset of [0, 4, 8, 12, 16, 20]) {
    corrupt(/pyramid header/, (v) => v.setUint32(offset, 0xffffffff, true));
  }
  for (const offset of [24, 44]) {
    corrupt(/string reference/, (v) => v.setUint32(offset, 0xffffffff, true));
  }
  corrupt(/record counts/, (v) => v.setUint32(48, 0xffffffff, true));
  corrupt(/section size/, (v) => v.setUint32(52, 0xffffffff, true));
  for (const offset of [56, 60, 68]) {
    corrupt(/section range/, (v) => v.setUint32(offset, 0xffffffff, true));
  }
  corrupt(/string count/, (v) => v.setUint32(64, 0xffffffff, true));
  corrupt(/padding/, (v, t) => {
    const end =
      t('indexRef') + v.getUint32(HEADER + tables.indexOf('indexRef') * DIRECTORY_ROW + 4, true);
    expect(end).toBeLessThan(t('index'));
    v.setUint8(end, 1);
  });
  corrupt(/section range/, (v, t) => v.setUint32(68, t('strings'), true));
  corrupt(/string exceeds section/, (v, t) => v.setUint32(t('strings'), 0xffffffff, true));
  corrupt(/pyramid summary/, (v, t) => v.setUint32(t('summaries') + 20, 0xffffffff, true));
  corrupt(/padding/, (v, t) => v.setUint32(t('objects') + 28, 1, true));
  corrupt(/attribute encoding/, (v, t) => v.setUint32(t('attributes') + 4, 3, true));
  corrupt(/Nonfinite/, (v, t) => v.setFloat64(t('attributes') + 8, Infinity, true));
  corrupt(/Nonfinite/, (v, t) => v.setFloat64(t('cells') + 96, NaN, true));
  corrupt(/run length/, (v, t) => v.setFloat64(t('runs') + 40, 0xffffffff, true));
  corrupt(/Overview index/, (v, t) => v.setFloat64(t('index') + 40, 0, true));
  corrupt(/tree leaf index/, (v, t) => {
    const count = v.getUint32(52, true);
    const nodes = count + Math.ceil(count / 16);
    const indices = t('index') + nodes * 48;
    v.setUint32(indices, v.getUint32(indices + 4, true), true);
  });
  corrupt(/tree level offset/, (v, t) => {
    const count = v.getUint32(52, true);
    const nodes = count + Math.ceil(count / 16);
    v.setUint32(t('index') + nodes * 52, count - 1, true);
  });
  corrupt(/index address/, (v, t) => v.setUint32(t('index') - 12, 0xffffffff, true));
  corrupt(/Overview index/, (v) => v.setUint32(v.byteLength - 4, 0, true));
});

it('snapshots child expectations once, rejects missing ref and childCount > 9 before detach, and resists TOCTOU getters', () => {
  const { root, expected, buffer, buffers } = fixture();
  const opened = openPyramidPart(buffer.slice(0), expected, limits);
  const childEntry = opened.children.find((entry) => entry.summary.id === 'B')!;
  const childBytes = buffers.get(childEntry.ref.partId)!;

  // Missing or null entry.ref must fail with RangeError (not TypeError) without detaching buffer.
  for (const badEntry of [
    { worldPackId: 'prisms', parentPartId: 0 },
    { ...childEntry, ref: null },
    { ...childEntry, childCount: 10 },
  ]) {
    const copy = childBytes.slice(0);
    expect(() =>
      openPyramidPart(copy, { kind: 'child', entry: badEntry as never }, limits),
    ).toThrow(RangeError);
    expect(copy.byteLength).toBe(childBytes.byteLength);
  }

  // Mutating rootCount getter must be read once and never widen rank bounds to Infinity.
  let rootCountReads = 0;
  const getterEntry = {
    ...structuredClone(childEntry),
    get rootCount() {
      rootCountReads++;
      return rootCountReads === 1 ? childEntry.rootCount : Infinity;
    },
  };
  const openedChild = openPyramidPart(
    childBytes.slice(0),
    { kind: 'child', entry: getterEntry },
    limits,
  );
  expect(rootCountReads).toBe(1);
  expect(openedChild.rootCount).toBe(childEntry.rootCount);

  // Mutating ref / parentPartId getters must not smuggle a root packet through kind='child'.
  let refReads = 0;
  let parentReads = 0;
  const smuggleEntry = {
    ...structuredClone(opened),
    get ref() {
      refReads++;
      return refReads === 1 ? { ...root, partId: 1 } : root;
    },
    get parentPartId() {
      parentReads++;
      return parentReads === 1 ? 0 : null;
    },
  };
  const rootCopy = buffer.slice(0);
  expect(() =>
    openPyramidPart(
      rootCopy,
      { kind: 'child', entry: smuggleEntry },
      { maxBytes: root.byteLength, maxRecords: root.recordCount },
    ),
  ).toThrow(RangeError);
  expect(refReads).toBe(1);
  expect(parentReads).toBe(1);
});
