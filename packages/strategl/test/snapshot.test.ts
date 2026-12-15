import { deepStrictEqual } from 'node:assert';
import { expect, it } from 'vitest';
import {
  buildFlatScene,
  buildSpatialIndex,
  getTransferList,
  openSnapshot,
  packScene,
  readAttribute,
} from '../src/layout.js';
import { sampleScene, views } from './scene-fixture.js';

it('shares empty tables within a snapshot and keeps sibling transfers independent', () => {
  const base = sampleScene();
  const scene = { ...base, fragments: [{ ...base.fragments[0]!, spanU: 128 }] };
  const a = packScene(scene);
  const b = packScene(scene);
  const empty = a.chunks.filter((c) => !c.edges.spanIndex.length && !c.corridors.spanIndex.length);
  expect(empty.length).toBeGreaterThan(1);
  for (const c of empty) {
    expect(c.edges).toBe(empty[0]!.edges);
    expect(c.corridors).toBe(c.edges);
  }
  const outgoing = getTransferList(a);
  const sibling = getTransferList(b);
  expect(sibling.some((buffer) => outgoing.includes(buffer))).toBe(false);
  structuredClone(a, { transfer: outgoing });
  const received = structuredClone(b, { transfer: sibling });
  expect(openSnapshot(received).patchAttribute('a', 'metric', 3)?.attributeRevision).toBe(1);
});

it('reads only own scalar attributes and optional edge metadata after transfer', () => {
  const s = packScene(sampleScene());
  const received = structuredClone(s, { transfer: getTransferList(s) });
  const node = received.nodes[0]!;
  const original = node.attributes;
  expect(readAttribute(node.attributes, 'state')).toBeUndefined();
  expect(readAttribute(undefined, 'label')).toBeUndefined();
  expect(readAttribute(received.edges[0]!.metadata, 'label')).toBe('main');
  const handle = openSnapshot(received);
  for (const key of ['constructor', 'toString', '__proto__']) {
    expect(readAttribute(node.attributes, key)).toBeUndefined();
    handle.patchAttribute('a', key, false);
    expect(readAttribute(node.attributes, key)).toBe(false);
    expect(readAttribute(original, key)).toBeUndefined();
  }
});

it('produces identical bytes and metadata, transfers each backing once and reopens at 10k nodes', () => {
  const options = { nodeCount: 10_000, seed: 127, origin: { u: 1e6, v: -1e6 } };
  const scene = buildFlatScene(options);
  const original = packScene(scene);
  const repeat = packScene(buildFlatScene(options));
  deepStrictEqual(original, repeat);
  const list = getTransferList(original);
  const sourceViews = views(original);
  const expectedBuffers = [...new Set(sourceViews.map((v) => v.buffer))];
  expect(list.length).toBe(expectedBuffers.length);
  expect(new Set(list)).toEqual(new Set(expectedBuffers));
  expect(list.length).toBeLessThan(sourceViews.length);
  const nonempty = list.filter((b) => b.byteLength);
  const handle = openSnapshot(original);
  const receiver = structuredClone(original, { transfer: list });
  expect(nonempty.every((b) => b.byteLength === 0)).toBe(true);
  expect(() => handle.patchAttribute('node-9999', 'metric', 1)).toThrow(/transferred/);
  expect(() => openSnapshot(original)).toThrow(/transferred/);
  deepStrictEqual(receiver, repeat);
  const referenceViews = views(repeat);
  const referenceBuffers = new Map<ArrayBufferLike, ArrayBufferLike>();
  for (const [i, view] of views(receiver).entries()) {
    const ref = referenceViews[i]!;
    if (referenceBuffers.has(ref.buffer)) {
      if (referenceBuffers.get(ref.buffer) !== view.buffer) {
        throw new Error('Lost shared backing');
      }
    } else {
      referenceBuffers.set(ref.buffer, view.buffer);
    }
    if (view.byteLength !== ref.byteLength || view.byteOffset !== ref.byteOffset) {
      throw new Error('Changed column range');
    }
    deepStrictEqual(
      new Uint8Array(view.buffer, view.byteOffset, view.byteLength),
      new Uint8Array(ref.buffer, ref.byteOffset, ref.byteLength),
    );
  }
  expect(new Set(referenceBuffers.values()).size).toBe(referenceBuffers.size);
  expect(
    openSnapshot(receiver).patchAttribute('node-9999', 'metric', -1)?.row,
  ).toBeGreaterThanOrEqual(0);
  deepStrictEqual(scene, buildFlatScene(options));
});

it('retains distinct kinds, chosen corner sides and ordered weighted ends across transfer', () => {
  const s = sampleScene();
  const marker = s.landmarks[0]!;
  const ports = [
    { id: 'east', side: 'uMax', u: 3, v: 2, z: 0 },
    { id: 'north', side: 'vMax', u: 3, v: 2, z: 0 },
  ] as const;
  const pair = ports.map((p, i) => ({
    ...s.edges[0]!,
    id: p.id,
    target: { entityId: i ? 'b2' : 'b', portId: p.id },
  }));
  const snapshot = packScene({
    ...s,
    landmarks: [
      { ...marker, ports },
      { ...marker, ports, id: 'b2', kind: 'anchor' },
    ],
    placements: [
      ...s.placements,
      { ...s.placements[1]!, entityId: 'b2' },
      { ...s.placements[0]!, entityId: 'a2' },
    ],
    edges: [
      ...pair,
      { id: 'plain', source: { entityId: 'a' }, target: { entityId: 'a2' }, directed: false },
    ],
    nodes: [...s.nodes, { id: 'a2', containerId: 'root' }],
    routes: pair.map((e) => ({
      edgeId: e.id,
      points: [
        { u: 1, v: 0 },
        { u: 2, v: 0 },
        { u: 2, v: 17 },
      ],
    })),
  });
  const receiver = structuredClone(snapshot, { transfer: getTransferList(snapshot) });
  expect(receiver.landmarks.map((l) => l.kind)).toEqual(['marker', 'anchor']);
  expect(receiver.landmarks[1]!.ports).toEqual(ports);
  expect(receiver.edges).toEqual([
    ...pair,
    { id: 'plain', source: { entityId: 'a' }, target: { entityId: 'a2' }, directed: false },
  ]);
  const paths = receiver.edges.slice(0, 2).map((_, i) =>
    receiver.chunks
      .flatMap((c) =>
        Array.from(c.edges.spanIndex, (spanIndex, row) => ({
          index: c.edges.pathIndex[row],
          span: spanIndex - receiver.edgeSpans.offsets[i]!,
          cell: [c.cellU, c.cellV],
          t0: c.edges.t0[row],
          t1: c.edges.t1[row],
        }))
          .filter((p) => p.index === i)
          .map(({ span, cell, t0, t1 }) => ({ span, cell, t0, t1 })),
      )
      .sort((a, b) => a.span - b.span || a.t0! - b.t0!),
  );
  expect(Array.from(receiver.edgeSpans.offsets)).toEqual([0, 2, 4, 4]);
  expect(Array.from(receiver.edgeSpans.distance)).toEqual([0, 1, 0, 1]);
  expect(paths[0]).toHaveLength(3);
  expect(paths[0]).toEqual(paths[1]);
});

it('preserves authored far-world turns and exact shared cut parameters through transfer', () => {
  const u = 1_000_000 + 1 / 64;
  const v = -1_000_000 + 3 / 64;
  const source = packScene({
    origin: { u: 1_000_000, v: -1_000_000 },
    containers: [],
    fragments: [],
    nodes: [],
    landmarks: [],
    edges: [],
    placements: [],
    routes: [],
    corridors: [
      {
        id: 'turns',
        points: [
          { u, v },
          { u: u + 50, v },
          { u: u + 50, v: v + 3 },
          { u: u - 31, v: v + 3 },
        ],
      },
    ],
  });
  const snapshot = structuredClone(source, { transfer: getTransferList(source) });
  expect(Array.from(snapshot.corridorSpans.offsets)).toEqual([0, 3]);
  expect(Array.from(snapshot.corridorSpans.startU)).toEqual([u, u + 50, u + 50]);
  expect(Array.from(snapshot.corridorSpans.startV)).toEqual([v, v, v + 3]);
  expect(Array.from(snapshot.corridorSpans.endU)).toEqual([u + 50, u + 50, u - 31]);
  expect(Array.from(snapshot.corridorSpans.endV)).toEqual([v, v + 3, v + 3]);
  expect(Array.from(snapshot.corridorSpans.distance)).toEqual([0, 50, 53]);
  for (const span of [0, 1, 2]) {
    const intervals = snapshot.chunks
      .flatMap(({ corridors }) =>
        Array.from(corridors.spanIndex).flatMap((value, row) =>
          value === span ? [{ from: corridors.t0[row]!, to: corridors.t1[row]! }] : [],
        ),
      )
      .sort((a, b) => a.from - b.from);
    expect(intervals[0]!.from).toBe(0);
    expect(intervals.at(-1)!.to).toBe(1);
    for (let i = 1; i < intervals.length; i++) {
      expect(intervals[i]!.from).toBe(intervals[i - 1]!.to);
    }
  }
  expect(buildSpatialIndex(snapshot).chunkCount).toBe(snapshot.chunks.length);
});

it('rejects invalid authored spans, intervals, and span ownership before indexing', () => {
  const source = packScene(sampleScene());
  const brokenSpan = structuredClone(source);
  brokenSpan.edgeSpans.startV[1] = -1;
  expect(() => buildSpatialIndex(brokenSpan)).toThrow(/source span/);
  const badOffset = structuredClone(source);
  badOffset.edgeSpans.offsets[1] = 3;
  expect(() => buildSpatialIndex(badOffset)).toThrow(/path offsets/);
  const badInterval = structuredClone(source);
  badInterval.chunks.find((c) => c.edges.spanIndex.length)!.edges.t0[0] = NaN;
  expect(() => buildSpatialIndex(badInterval)).toThrow(/path section/);
  const badReference = structuredClone(source);
  badReference.chunks.find((c) => c.edges.spanIndex.length)!.edges.spanIndex[0] = 2;
  expect(() => buildSpatialIndex(badReference)).toThrow(/path section/);
});

it('changes one scalar and revision in place after transfer, preserving every spatial column', () => {
  const s = packScene(buildFlatScene(), { geometryRevision: 7 });
  const snapshot = structuredClone(s, { transfer: getTransferList(s) });
  const expected = structuredClone(snapshot);
  const originalViews = views(snapshot);
  const handle = openSnapshot(snapshot);
  const index = snapshot.chunks.findLastIndex((c) => c.nodes.u.length > 0);
  const owner = snapshot.chunks[index]!;
  const row = owner.nodes.u.length - 1;
  const idx = owner.nodes.entityIndex[row]!;
  const target = snapshot.nodes[idx]!.id;
  expect(index).toBeGreaterThan(0);
  const proto: unknown = Object.getPrototypeOf(snapshot.nodes[idx]!.attributes);
  const keys = ['metric', 'title', '__proto__', 'constructor', 'toString'];
  keys.forEach((key, i) => {
    const value = `fresh-${i}`;
    expect(handle.patchAttribute(target, key, value)).toEqual({
      chunk: index,
      kind: 'nodes',
      row,
      key,
      geometryRevision: 7,
      attributeRevision: i + 1,
    });
    expect(handle.patchAttribute(target, key, value)).toBeNull();
    Object.defineProperty(expected.nodes[idx]!.attributes, key, {
      value,
      configurable: true,
      enumerable: true,
      writable: true,
    });
    (expected.chunks[index]! as { attributeRevision: number }).attributeRevision++;
  });
  for (const [key, value] of [
    ['u', 1],
    ['kind', 'square'],
    ['metric', Infinity],
    ['metric', null],
    ['metric', {}],
  ] as const) {
    expect(() => handle.patchAttribute(target, key, value as number)).toThrow();
  }
  expect(() => handle.patchAttribute('missing', 'state', true)).toThrow();
  expect(() => handle.patchAttribute('root', 'state', true)).toThrow();
  expect(Object.getPrototypeOf(snapshot.nodes[idx]!.attributes)).toBe(proto);
  expect(views(snapshot).every((v, i) => v === originalViews[i])).toBe(true);
  deepStrictEqual(snapshot, expected);
});

it.each([NaN, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
  'rejects invalid chunk attribute revision %s on attach and before any edit',
  (value) => {
    const snapshot = packScene(sampleScene());
    const handle = openSnapshot(snapshot);
    const chunk = snapshot.chunks.find((part) => part.nodes.entityIndex.length)!;
    Object.defineProperty(chunk, 'attributeRevision', { value });
    expect(() => buildSpatialIndex(snapshot)).toThrow(/attributeRevision/);
    expect(() => openSnapshot(snapshot)).toThrow(/attributeRevision/);
    expect(() => handle.patchAttribute('a', 'metric', 3)).toThrow(/attributeRevision/);
    expect(chunk.attributeRevision).toBe(value);
    expect(readAttribute(snapshot.nodes[0]!.attributes, 'metric')).toBe(2);
  },
);

it('preserves the scalar when its owner chunk has a read-only revision', () => {
  const snapshot = packScene(sampleScene());
  const attrs = snapshot.nodes[0]!.attributes;
  const chunk = snapshot.chunks.find((part) => part.nodes.entityIndex.length)!;
  Object.freeze(chunk);
  const handle = openSnapshot(snapshot);
  expect(handle.patchAttribute('a', 'metric', 2)).toBeNull();
  expect(() => handle.patchAttribute('a', 'metric', 3)).toThrow(
    /attributeRevision must be writable/,
  );
  expect(readAttribute(snapshot.nodes[0]!.attributes, 'metric')).toBe(2);
  expect(snapshot.nodes[0]!.attributes).toBe(attrs);
  expect(chunk.attributeRevision).toBe(0);
});

it('accepts the last safe revision and preserves the scalar once exhausted', () => {
  const snapshot = packScene(sampleScene());
  const chunk = snapshot.chunks.find((part) => part.nodes.entityIndex.length)!;
  Object.defineProperty(chunk, 'attributeRevision', { value: Number.MAX_SAFE_INTEGER - 1 });
  const handle = openSnapshot(snapshot);
  expect(handle.patchAttribute('a', 'metric', 3)?.attributeRevision).toBe(Number.MAX_SAFE_INTEGER);
  expect(() => handle.patchAttribute('a', 'metric', 4)).toThrow(/attributeRevision exhausted/);
  expect(readAttribute(snapshot.nodes[0]!.attributes, 'metric')).toBe(3);
  expect(chunk.attributeRevision).toBe(Number.MAX_SAFE_INTEGER);
});

it('isolates input and sibling snapshots through attribute changes and structural repacking', () => {
  const s = sampleScene();
  const a = packScene(s);
  const b = packScene(s, { geometryRevision: 1 });
  const patchA = openSnapshot(a),
    patchB = openSnapshot(b);
  expect(patchA.patchAttribute('b', 'state', false)).toMatchObject({
    kind: 'landmarks',
    geometryRevision: 0,
    attributeRevision: 1,
  });
  expect(s.landmarks[0]!.attributes!.state).toBe('idle');
  expect(b.landmarks[0]!.attributes.state).toBe('idle');
  expect(b.chunks.every((c) => c.attributeRevision === 0)).toBe(true);
  expect(patchB.patchAttribute('b', 'new', 1)).toMatchObject({
    geometryRevision: 1,
    attributeRevision: 1,
  });
  expect(Object.hasOwn(a.landmarks[0]!.attributes, 'new')).toBe(false);
  expect(Object.hasOwn(s.landmarks[0]!.attributes!, 'new')).toBe(false);
  const changed = packScene(
    {
      ...s,
      landmarks: [{ ...s.landmarks[0]!, footprint: [5, 2], ports: [] }],
      edges: [],
      routes: [],
    },
    { geometryRevision: 2 },
  );
  expect(changed.fragments[0]!.bounds.maxU).toBe(4);
  expect(a.fragments[0]!.bounds.maxU).toBe(2);
  expect(changed.chunks.every((c) => c.geometryRevision === 2 && c.attributeRevision === 0)).toBe(
    true,
  );
  expect(() => packScene(s, { geometryRevision: -1 })).toThrow(/geometryRevision/);
});

it.each([100, 10_000])(
  'touches only addressed table entries after attach with %i nodes',
  (nodeCount) => {
    const snapshot = packScene(buildFlatScene({ nodeCount }));
    let armed = false;
    const reads: string[] = [];
    function observe<T extends object>(table: T, name: string): T {
      return new Proxy(table, {
        get(target, key): unknown {
          if (armed) {
            if (typeof key !== 'string' || !/^\d+$/.test(key)) {
              throw new Error(`Unexpected table scan: ${name}.${String(key)}`);
            }
            reads.push(name);
          }
          const result: unknown = Reflect.get(target, key, target);
          return typeof result === 'function' ? result.bind(target) : result;
        },
      });
    }
    const failScan = () => {
      throw new Error('Unexpected entityIndex scan');
    };
    const watched = {
      ...snapshot,
      nodes: observe(snapshot.nodes, 'nodes'),
      landmarks: observe(snapshot.landmarks, 'landmarks'),
      chunks: observe(
        snapshot.chunks.map((c) => {
          // Keep the native typed array brand. Watch the column lookup and
          // fail an ordinary length-based scan or iteration after attachment.
          const { entityIndex } = c.nodes;
          Object.defineProperty(entityIndex, 'length', { get: failScan });
          Object.defineProperty(entityIndex, Symbol.iterator, { value: failScan });
          return {
            ...c,
            nodes: {
              ...c.nodes,
              get entityIndex() {
                if (armed) {
                  reads.push('entityIndex');
                }
                return entityIndex;
              },
            },
          };
        }),
        'chunks',
      ),
    };
    const handle = openSnapshot(watched);
    armed = true;
    const change = handle.patchAttribute(`node-${nodeCount - 1}`, 'status', true);
    expect(change?.attributeRevision).toBe(1);
    expect(reads).toEqual(['chunks', 'entityIndex', 'nodes']);
    expect(snapshot.nodes[nodeCount - 1]!.attributes.status).toBe(true);
  },
);
