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
  expect(opened.index).toMatchObject({ version, partId: root.partId });
  const inspected = opened.index;
  inspected.boxes.fill(Infinity);
  structuredClone(inspected, { transfer: [inspected.boxes.buffer] });
  expect(opened.index.boxes).toEqual(internal.index.boxes);
  expect(Number.isFinite(opened.index.boxes[0])).toBe(true);
  const original = structuredClone(opened);
  for (const entry of [...opened.children].reverse()) {
    const packet = buffers.get(entry.ref.partId)!;
    for (const cell of entry.summary.cells) {
      cell.runs.fill(NaN);
    }
    expect(Object.isFrozen(entry)).toBe(true);
    expect(Object.isFrozen(entry.summary.peak!.attributes)).toBe(true);
    expect(Object.isFrozen(entry.summary.cells[0]!.bounds)).toBe(true);
    expect(() =>
      openPyramidPart(packet.slice(0), { kind: 'child', entry: { ...entry } }, limits),
    ).toThrow(/verified/);
    const child = openPyramidPart(packet.slice(0), { kind: 'child', entry }, limits);
    expect(child.summary).toEqual(entry.summary);
    expect(child.index.partId).toBe(entry.ref.partId);
    expect(child.parentPartId).toBe(root.partId);
    if (child.summary.id === 'B') {
      expect(child.objects).toHaveLength(24);
      const { refs } = child.index;
      const firstExact = child.summary.cells.length + 1;
      expect(refs.slice(-2)).toEqual(Uint32Array.of(1, firstExact + 23));
    }
  }
  expect(opened).toEqual(original);
  expect(buffer.byteLength).toBe(root.byteLength);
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
    const offset = new DataView(buffer).getUint32(56 + 13 * 12, true);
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
  const corrupt = (edit: (view: DataView, table: (index: number) => number) => void) => {
    const packet = buffer.slice(0);
    const view = new DataView(packet);
    edit(view, (i) => view.getUint32(56 + 12 * i, true));
    expect(() => openPyramidPart(packet, expected, limits)).toThrow();
  };
  for (const offset of [0, 4, 8, 12, 16, 20, 24, 44, 48, 52, 56, 60, 64, 68]) {
    corrupt((v) => v.setUint32(offset, 0xffffffff, true));
  }
  corrupt((v) => v.setUint8(236, 1));
  corrupt((v, t) => v.setUint32(68, t(0), true));
  corrupt((v, t) => v.setUint32(t(0), 0xffffffff, true));
  corrupt((v, t) => v.setUint32(t(2) + 20, 0xffffffff, true));
  corrupt((v, t) => v.setUint32(t(8) + 28, 1, true));
  corrupt((v, t) => v.setUint32(t(9) + 4, 3, true));
  corrupt((v, t) => v.setFloat64(t(9) + 8, Infinity, true));
  corrupt((v, t) => v.setFloat64(t(11) + 96, NaN, true));
  corrupt((v, t) => v.setFloat64(t(12) + 40, 0xffffffff, true));
  corrupt((v, t) => v.setFloat64(t(14) + 40, 0, true));
  corrupt((v, t) => {
    const count = v.getUint32(52, true);
    const nodes = count + Math.ceil(count / 16);
    const indices = t(14) + nodes * 48;
    v.setUint32(indices, v.getUint32(indices + 4, true), true);
  });
  corrupt((v, t) => {
    const count = v.getUint32(52, true);
    const nodes = count + Math.ceil(count / 16);
    v.setUint32(t(14) + nodes * 52, count - 1, true);
  });
  corrupt((v, t) => v.setUint32(t(14) - 12, 0xffffffff, true));
  corrupt((v) => v.setUint32(v.byteLength - 4, 0, true));
});
