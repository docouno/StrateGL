import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import {
  buildLayoutPyramid,
  openPyramidPart,
  type LayoutGraph,
  type PyramidEntry,
  type PyramidExpectation,
  type PyramidLabel,
  type PyramidOptions,
  type PyramidPart,
} from '../src/layout.js';
import {
  align,
  DIRECTORY_ROW,
  HEADER,
  REF_RECORDS,
  refBytes,
  tables,
  type Table,
} from '../src/layout/pyramid-format.js';
import { broad, summaryGraph } from './summary-fixture.js';

const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
const empty: LayoutGraph = {
  containers: [{ id: 'R', parentId: null }],
  nodes: [],
  landmarks: [],
  edges: [],
};
const flat: LayoutGraph = {
  ...empty,
  nodes: [{ id: 'x', containerId: 'R', ports: [{ id: 'p', side: 'vMin', u: 0.5, v: 0, z: 0 }] }],
  landmarks: [{ id: 'm', containerId: 'R', kind: 'marker' }],
};
type LabelFor = NonNullable<PyramidOptions['labelFor']>;
const name: LabelFor = (id, kind) => ({ text: kind + ' ' + id, priority: -0.5 });

function publish(graph: LayoutGraph, labelFor?: LabelFor) {
  const buffers = new Map<number, ArrayBuffer>();
  const locations = new Map<string, number>();
  const root = buildLayoutPyramid(
    graph,
    {
      version: labelFor ? version : { ...version, data: 'u' },
      limits,
      ...(labelFor && { labelFor }),
      onLocation: (id, terminal) => locations.set(id, terminal),
    },
    (ref, buffer) => {
      buffers.set(ref.partId, structuredClone(buffer, { transfer: [buffer] }));
      expect(buffer.byteLength).toBe(0);
    },
  );
  const expected = { kind: 'root', ref: root } as const;
  const buffer = buffers.get(0)!;
  const opened = openPyramidPart(buffer.slice(0), expected, limits);
  const parts: PyramidPart[] = [opened];
  for (const part of parts) {
    for (const entry of part.children) {
      const copy = JSON.parse(JSON.stringify(entry)) as PyramidEntry;
      parts.push(
        openPyramidPart(
          buffers.get(entry.ref.partId)!.slice(0),
          { kind: 'child', entry: copy },
          limits,
        ),
      );
    }
  }
  return { root, expected, opened, buffer, buffers, locations, parts };
}

function directory(table: Table) {
  return HEADER + DIRECTORY_ROW * tables.indexOf(table);
}

it('delivers every real owner once, independently of technical groups and promoted copies', () => {
  for (const graph of [
    empty,
    flat,
    summaryGraph(),
    broad(23),
    {
      ...flat,
      containers: [...flat.containers, { id: 'child', parentId: 'R' }],
    },
  ]) {
    const callback = vi.fn(name);
    const map = publish(graph, callback);
    const repeated = publish(graph, name);
    const plain = publish(graph);
    const expected = [
      ...graph.containers.map(({ id }) => [id, 'container']),
      ...graph.nodes.map(({ id }) => [id, 'node']),
      ...graph.landmarks.map(({ id }) => [id, 'landmark']),
    ];
    expect([...callback.mock.calls].sort()).toEqual(expected.sort());
    expect(map.locations).toEqual(plain.locations);
    expect(map.parts).toHaveLength(plain.parts.length);
    for (const [i, part] of map.parts.entries()) {
      const control = plain.parts[i]!;
      const { partId } = part.ref;
      expect(new Uint8Array(map.buffers.get(partId)!)).toEqual(
        new Uint8Array(repeated.buffers.get(partId)!),
      );
      expect(part.objects).toEqual(control.objects);
      expect(part.summary).toEqual(control.summary);
      expect(part.children.map((c) => c.ref.partId)).toEqual(
        control.children.map((c) => c.ref.partId),
      );
      expect(control.labels).toEqual([]);
      expect(Object.isFrozen(control.labels)).toBe(true);
      expect(Object.isFrozen(part.labels)).toBe(true);
      const owners: Pick<PyramidLabel, 'id' | 'kind'>[] = [];
      if (partId === 0) {
        owners.push({ id: 'R', kind: 'container' });
      }
      for (const child of part.children) {
        expect(child).not.toHaveProperty('labels');
        if (child.summary.kind === 'primary') {
          owners.push({ id: child.summary.id, kind: 'container' });
        }
      }
      for (const row of part.objects) {
        owners.push({ id: row.id, kind: row.landmarkKind ? 'landmark' : 'node' });
      }
      expect(part.labels).toEqual(
        owners.map((owner) => ({ ...owner, ...name(owner.id, owner.kind) })),
      );
      expect(part.labels.every(Object.isFrozen)).toBe(true);
    }
  }
});

it('copies only text and priority, reads getters once and keeps missing names absent', () => {
  const text = ' \ud800🌐 باب A14 \u0001 ';
  const value = { text, priority: -0 };
  const getter = vi.fn(() => value.text);
  const priority = vi.fn(() => value.priority);
  const callback = vi.fn(() => (id: string) => {
    if (id === 'R') {
      return undefined;
    }
    if (id === 'm') {
      return runInNewContext('({ text: "M", priority: 2 })') as typeof value;
    }
    return Object.defineProperties(Object.create(null) as typeof value, {
      text: { get: getter },
      priority: { get: priority },
      id: {
        get: () => {
          throw new Error('Unexpected owner read');
        },
      },
      kind: { value: 'corridor' },
    });
  });
  let bytes!: ArrayBuffer;
  const ref = buildLayoutPyramid(
    flat,
    {
      limits,
      version,
      get labelFor() {
        return callback();
      },
    },
    (_, buffer) => {
      bytes = buffer;
    },
  );
  value.text = 'replaced';
  expect(openPyramidPart(bytes, { kind: 'root', ref }, limits).labels).toEqual([
    { kind: 'node', id: 'x', text, priority: -0 },
    { kind: 'landmark', id: 'm', text: 'M', priority: 2 },
  ]);
  for (const read of [callback, getter, priority]) {
    expect(read).toHaveBeenCalledOnce();
  }
});

it('rejects invalid providers and stops emission on invalid or failed rows', () => {
  const emit = vi.fn<Parameters<typeof buildLayoutPyramid>[2]>();
  const build = (labelFor: unknown) =>
    buildLayoutPyramid(flat, { limits, version, labelFor: labelFor as LabelFor }, emit);
  for (const bad of [false, null, {}, 1]) {
    expect(() => build(bad)).toThrow(/label callback/);
  }
  for (const bad of [
    null,
    Promise.resolve('x'),
    [],
    new Map(),
    1,
    {},
    { text: 'x' },
    { priority: 1 },
    ...['', ' \t ', 1, null].map((text) => ({ text, priority: 1 })),
    ...[Infinity, -Infinity, NaN, '1'].map((priority) => ({ text: 'x', priority })),
  ]) {
    expect(() => build(() => bad)).toThrow(/label/);
  }
  expect(emit).not.toHaveBeenCalled();
  expect(() =>
    buildLayoutPyramid(
      summaryGraph(),
      {
        limits,
        version,
        labelFor(id, kind) {
          if (id === 'R') {
            throw new Error('Incomplete publication');
          }
          return name(id, kind);
        },
      },
      emit,
    ),
  ).toThrow(/Incomplete publication/);
  expect(emit).toHaveBeenCalled();
  expect(emit.mock.calls.some(([ref]) => ref.partId === 0)).toBe(false);
});

it('charges one local string, each label row and the root descriptor before allocation', () => {
  const text = '📍';
  const labelFor: LabelFor = (id) => ({ text: id === 'm' ? 'R' : text, priority: 1 });
  const map = publish(flat, labelFor);
  const plain = publish(flat);
  const view = new DataView(plain.buffer);
  const dictionaryBytes = view.getUint32(directory('strings') + 4, true);
  expect(map.root.byteLength - plain.root.byteLength).toBe(
    3 * 16 + align(dictionaryBytes + 4 + 2 * text.length) - align(dictionaryBytes),
  );
  expect(map.root.recordCount - plain.root.recordCount).toBe(4);
  const rootLimits = {
    maxBytes: map.root.byteLength + refBytes(version),
    maxRecords: map.root.recordCount + REF_RECORDS,
  };
  const graph = summaryGraph();
  const nested = publish(graph, name);
  const entry = nested.opened.children.find((c) => c.summary.id === 'B')!;
  const childLimits = { maxBytes: entry.ref.byteLength, maxRecords: entry.ref.recordCount };
  for (const { input, provider, exact, expected, buffer } of [
    {
      input: flat,
      provider: labelFor,
      exact: rootLimits,
      expected: map.expected,
      buffer: map.buffer,
    },
    {
      input: graph,
      provider: name,
      exact: childLimits,
      expected: { kind: 'child', entry } as const,
      buffer: nested.buffers.get(entry.ref.partId)!,
    },
  ]) {
    const build = (budget: typeof limits) =>
      buildLayoutPyramid(input, { version, labelFor: provider, limits: budget }, vi.fn());
    expect(() => build(exact)).not.toThrow();
    expect(openPyramidPart(buffer.slice(0), expected, exact).labels.length).toBeGreaterThan(0);
    for (const axis of ['maxBytes', 'maxRecords'] as const) {
      const short = { ...exact, [axis]: exact[axis] - 1 };
      expect(() => build(short)).toThrow(new RegExp(axis));
      expect(() => openPyramidPart(buffer, expected, short)).toThrow(new RegExp(axis));
      expect(buffer.byteLength).toBeGreaterThan(0);
    }
  }
});

it('requires format 2 and a complete directory even for an empty or unlabeled map', () => {
  expect(tables).toHaveLength(16);
  for (const map of [publish(empty), publish(flat), publish(summaryGraph(), name)]) {
    const header = new DataView(map.buffer);
    expect(header.getUint32(4, true)).toBe(2);
    expect(header.getUint32(16, true)).toBe(16);
    expect(header.getUint32(HEADER, true)).toBe(248);
    expect(header.getUint32(directory('labels') + 4, true)).toBe(16 * map.opened.labels.length);
    for (const [format, count] of [
      [1, 15],
      [1, 16],
      [2, 15],
    ] as const) {
      const packet = map.buffer.slice(0);
      const view = new DataView(packet);
      view.setUint32(4, format, true);
      view.setUint32(16, count, true);
      expect(() => openPyramidPart(packet, map.expected, limits)).toThrow(/pyramid header/);
    }
  }
});

function corrupt(
  buffer: ArrayBuffer,
  expected: PyramidExpectation,
  error: RegExp,
  edit: (view: DataView, at: number) => void,
) {
  const bytes = buffer.slice(0);
  const view = new DataView(bytes);
  edit(view, view.getUint32(directory('labels'), true));
  expect(() => openPyramidPart(bytes, expected, limits)).toThrow(error);
}

it('rejects bad label addresses, strings and priorities before exposing any row', () => {
  const { buffer, expected } = publish(flat, name);
  const damage = (error: RegExp, edit: Parameters<typeof corrupt>[3]) =>
    corrupt(buffer, expected, error, edit);
  damage(/label address/, (v, at) => v.setUint32(at + 16, 0, true));
  damage(/label address/, (v, at) => {
    v.setUint32(at + 16, 2, true);
    v.setUint32(at + 32, 1, true);
  });
  damage(/label address/, (v, at) => v.setUint32(at + 32, 3, true));
  for (const ref of [0, 0xffffffff]) {
    damage(/string reference/, (v, at) => v.setUint32(at + 4, ref, true));
  }
  damage(/Unused pyramid strings/, (v, at) =>
    v.setUint32(at + 4, v.getUint32(at + 20, true), true),
  );
  damage(/label text/, (v, at) => {
    let pos = v.getUint32(directory('strings'), true);
    const index = v.getUint32(at + 4, true);
    for (let i = 1; i < index; i++) {
      pos += 4 + 2 * v.getUint32(pos, true);
    }
    for (let i = 0; i < v.getUint32(pos, true); i++) {
      v.setUint16(pos + 4 + i * 2, 32, true);
    }
  });
  for (const value of [Infinity, NaN]) {
    damage(/Nonfinite/, (v, at) => v.setFloat64(at + 24, value, true));
  }
  damage(/section size/, (v) => v.setUint32(directory('labels') + 8, 4, true));
  damage(/record counts/, (v) => v.setUint32(48, 1, true));
  const map = publish(summaryGraph(), name);
  corrupt(map.buffer, map.expected, /record counts/, (v) => v.setUint32(48, 1, true));
  const entry = map.opened.children[0]!;
  corrupt(map.buffers.get(entry.ref.partId)!, { kind: 'child', entry }, /label address/, (v, at) =>
    v.setUint32(at, 0, true),
  );
  const mixed = publish(broad(23), name);
  const technical = mixed.opened.children.findIndex((c) => c.summary.kind !== 'primary');
  expect(technical).toBeGreaterThanOrEqual(0);
  corrupt(mixed.buffer, mixed.expected, /label address/, (v, at) =>
    v.setUint32(at, 1 + technical, true),
  );
});
