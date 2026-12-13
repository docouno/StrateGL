import { assert, expect, it, vi } from 'vitest';
import { Prisms } from '../src/index.js';
import { encodeEdges } from '../src/layout/edges.js';
import { drain } from '../src/layout/steps.js';
import {
  captureSnapshot,
  fingerprint,
  saveSnapshot,
  verifySnapshot,
} from '../src/progressive/cache.js';
import { produceGraph } from '../src/progressive/delivery.js';
import { heightResolver } from '../src/progressive/heights.js';
import { Opening } from '../src/progressive/open.js';
import type { GraphSource } from '../src/progressive/source.js';
import { transferList } from '../src/worker/protocol.js';

const version = { source: 'host', view: 'active', data: '4', access: '7', layout: 'grid' };
const input = {
  containers: [{ id: 'root', parentId: null }],
  nodes: [
    {
      id: 'a',
      containerId: 'root',
      ports: [{ id: 'out', side: 'uMin' as const, u: 0, v: 0, z: 0 }],
      attributes: { metric: 0.2, lit: true },
    },
    { id: 'b', containerId: 'root' },
  ],
  edges: [
    {
      id: 'e',
      source: { entityId: 'a', portId: 'out' },
      target: { entityId: 'b' },
      directed: true,
      weight: 1,
      metadata: { score: 1 },
    },
  ],
  landmarks: [],
};
const source = { version, input };
const { signal } = new AbortController();

function result(graph: GraphSource['input'] = input) {
  const edges = drain(encodeEdges(graph));
  for (const delivery of produceGraph({ ...graph, edges }, {}, Prisms)) {
    if (delivery?.phase === 'complete') {
      return delivery;
    }
  }
  throw new Error('Missing complete graph');
}

it('can revoke a save before any delivery data is read, even after the frame microtasks', async () => {
  const owner = new AbortController();
  const artifact = result();
  const read = vi.fn(() => artifact.snapshot);
  const saving = saveSnapshot(
    version,
    'key',
    {
      ...artifact,
      get snapshot() {
        return read();
      },
    },
    owner.signal,
  );
  await Promise.resolve();
  owner.abort();
  await expect(saving).rejects.toBe(owner.signal.reason);
  expect(read).not.toHaveBeenCalled();
});

it('stops copying a large table between tasks when its owner is revoked', async () => {
  const artifact = result();
  const owner = new AbortController();
  const reason = new Error('Revoked during save');
  const row = artifact.snapshot.nodes[0]!;
  const nodes = Array.from({ length: 10_000 }, () => row);
  const last = vi.fn(() => row);
  Object.defineProperty(nodes, 0, {
    get() {
      queueMicrotask(() => owner.abort(reason));
      return row;
    },
  });
  Object.defineProperty(nodes, nodes.length - 1, { get: last });
  // Exhaust the task budget at each yield, independent of CPU speed.
  let time = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => (time += 50));
  const saving = saveSnapshot(
    version,
    'key',
    { ...artifact, snapshot: { ...artifact.snapshot, nodes } },
    owner.signal,
  );
  await expect(saving).rejects.toBe(reason);
  expect(last).not.toHaveBeenCalled();
});

it.each(['attributes', 'metadata'])(
  'can stop a save within a single wide %s record',
  async (kind) => {
    const owner = new AbortController();
    const artifact = result();
    const fields = Object.fromEntries(Array.from({ length: 4096 }, (_, i) => [`key${i}`, i]));
    const last = vi.fn(() => 4095);
    Object.defineProperties(fields, {
      key0: {
        get() {
          queueMicrotask(() => owner.abort());
          return 0;
        },
      },
      key4095: { get: last },
    });
    const table =
      kind === 'attributes'
        ? { nodes: [{ ...artifact.snapshot.nodes[0]!, attributes: fields }] }
        : { edges: [{ ...input.edges[0]!, metadata: fields }] };
    let time = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (time += 50));
    const delivery = { ...artifact, snapshot: { ...artifact.snapshot, ...table } };
    await expect(saveSnapshot(version, 'key', delivery, owner.signal)).rejects.toThrow();
    expect(owner.signal.aborted).toBe(true);
    expect(last).not.toHaveBeenCalled();
  },
);

it.each(['format', ...Object.keys(version)])(
  'rejects a mismatched %s before touching the payload or reading input rows',
  async (field) => {
    const saved = await saveSnapshot(version, 'key', result(), signal);
    if (field === 'format') {
      Object.assign(saved, { format: 'unknown' });
    } else {
      Object.assign(saved.version, { [field]: 'stale' });
    }
    const payload = vi.fn(() => {
      throw new Error('Already released');
    });
    for (const key of ['fingerprint', 'result', 'checksum']) {
      Object.defineProperty(saved, key, { get: payload });
    }
    if (field === 'format') {
      Object.defineProperty(saved, 'version', { get: payload });
    }
    const rows = vi.fn(() => input.nodes);
    const state = vi.fn();
    const opening = new Opening(
      {
        version,
        input: {
          ...input,
          get nodes() {
            return rows();
          },
        },
        initialSnapshot: saved,
      },
      {
        pack: Prisms,
        silhouette: heightResolver(Prisms),
        assertCurrent: vi.fn(),
        prepare: vi.fn(),
        state,
        receive: (delivery) => {
          if (delivery.phase === 'complete') {
            opening.published(delivery)();
          }
        },
        discard: vi.fn(),
        mutate: (update) => update(),
      },
    );
    try {
      opening.start();
      expect(payload).not.toHaveBeenCalled();
      expect(rows).not.toHaveBeenCalled();
      expect(state).toHaveBeenLastCalledWith(
        expect.objectContaining({
          stage: 'loading',
          execution: 'main',
          reason:
            field === 'format' ? 'Unknown graph snapshot format' : 'Stale graph snapshot version',
        }),
      );
      await vi.waitFor(() =>
        expect(state).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 'ready' })),
      );
      expect(rows).toHaveBeenCalledOnce();
      expect(state.mock.calls.at(-1)![0]).not.toHaveProperty('reason');
    } finally {
      opening.stop();
    }
  },
);

it.each(['abort', 'replace'])('stops reading a nested cache getter on %s', async (action) => {
  const initialSnapshot = await saveSnapshot(version, 'key', result(), signal);
  const host = new AbortController();
  const owner = new AbortController();
  const [first, second] = initialSnapshot.result.snapshot.nodes;
  const released = vi.fn(() => 'b');
  Object.defineProperty(second!, 'id', { get: released });
  if (action === 'abort') {
    Object.defineProperty(initialSnapshot.version, 'source', {
      get() {
        host.abort();
        return version.source;
      },
    });
  } else {
    Object.defineProperty(first!, 'id', {
      get() {
        owner.abort(new Error('Replaced'));
        return 'a';
      },
    });
  }
  const state = vi.fn();
  const open = () =>
    new Opening(
      { ...source, signal: host.signal, initialSnapshot },
      {
        pack: Prisms,
        silhouette: heightResolver(Prisms),
        assertCurrent: () => owner.signal.throwIfAborted(),
        prepare: vi.fn(),
        state,
        receive: vi.fn(),
        discard: vi.fn(),
        mutate: (update) => update(),
      },
    );
  if (action === 'abort') {
    open().start();
    expect(state).toHaveBeenCalledWith(expect.objectContaining({ stage: 'cancelled' }));
  } else {
    expect(open).toThrow('Replaced');
  }
  expect(released).not.toHaveBeenCalled();
});

it('stops classifying a cache record if a prototype read revokes access', async () => {
  const saved = await saveSnapshot(version, 'key', result(), signal);
  const owner = new AbortController();
  const reads: PropertyKey[] = [];
  const parent = new Proxy(
    {},
    {
      getPrototypeOf() {
        reads.push('parent');
        return null;
      },
    },
  );
  const payload = new Proxy(saved.result, {
    getPrototypeOf() {
      reads.push('prototype');
      owner.abort(new Error('Revoked'));
      return parent;
    },
    get(target, key): unknown {
      reads.push(key);
      return Reflect.get(target, key);
    },
  });
  expect(() => captureSnapshot({ ...saved, result: payload }, version, owner.signal)).toThrow(
    'Revoked',
  );
  expect(reads).toEqual(['prototype']);
});

it('preserves shared fragments and column views while giving the host independent buffers', async () => {
  const artifact = result();
  const saved = await saveSnapshot(version, 'key', artifact, signal);
  const { snapshot, overviewIndex, model } = saved.result;
  expect(saved.version).not.toBe(version);
  expect(saved.result).toEqual(artifact);
  expect(snapshot.nodes[0]!.attributes).not.toBe(artifact.snapshot.nodes[0]!.attributes);
  expect(model.regions[0]!.fragment).toBe(snapshot.fragments[0]);
  expect(overviewIndex.refs.buffer).toBe(overviewIndex.boxes.buffer);
  expect(overviewIndex.refs.byteOffset).toBe(artifact.overviewIndex.refs.byteOffset);
  const transfer = transferList(saved.result);
  expect(transfer).toHaveLength(transferList(artifact).length);
  const received = structuredClone(saved, { transfer });
  expect(received.result).toEqual(artifact);
});

it('checks shared cell lists across unary regions after a cache round trip', async () => {
  const graph = {
    ...input,
    containers: [
      { id: 'outer', parentId: null },
      { id: 'root', parentId: 'outer' },
    ],
  };
  const request = { version, input: graph };
  const key = await fingerprint(request, Prisms, signal);
  const saved = await saveSnapshot(version, key, result(graph), signal);
  const copy = captureSnapshot(structuredClone(saved), version, signal);
  assert(typeof copy !== 'string');
  const [outer, inner] = copy.result.model.regions;
  expect(outer!.cells).toBe(inner!.cells);
  await verifySnapshot(copy, request, Prisms, signal);
  Object.assign(inner!, { cells: [...inner!.cells] });
  await expect(verifySnapshot(copy, request, Prisms, signal)).rejects.toThrow(/checksum/);
});

it('captures ordinary prototype keys and the actual shared column views before return', async () => {
  const artifact = result();
  Object.defineProperty(artifact.snapshot.nodes[0]!.attributes, '__proto__', {
    value: 'literal',
    enumerable: true,
  });
  const key = await fingerprint(source, Prisms, signal);
  const saved = await saveSnapshot(version, key, artifact, signal);
  const { refs } = saved.result.overviewIndex;
  const { buffer } = refs;
  const shadow = vi.fn(() => {
    throw new Error('Shadowed view property');
  });
  for (const prop of ['constructor', 'buffer', 'byteOffset', 'length', Symbol.toStringTag]) {
    Object.defineProperty(refs, prop, { get: shadow });
  }
  const reads = new Set<string>();
  for (const record of [saved.version, saved]) {
    for (const key of Object.keys(record)) {
      const value: unknown = Reflect.get(record, key);
      Object.defineProperty(record, key, {
        get() {
          expect(reads.has(key)).toBe(false);
          reads.add(key);
          return value;
        },
      });
    }
  }
  const captured = captureSnapshot(saved, version, signal);
  assert(typeof captured !== 'string');
  structuredClone(buffer, { transfer: [buffer] });
  expect(shadow).not.toHaveBeenCalled();
  const { overviewIndex, snapshot } = captured.result;
  const fields = snapshot.nodes[0]!.attributes;
  expect(Object.hasOwn(fields, '__proto__')).toBe(true);
  expect(fields['__proto__']).toBe('literal');
  expect(overviewIndex.refs.buffer).toBe(overviewIndex.boxes.buffer);
  expect(overviewIndex.refs).toEqual(artifact.overviewIndex.refs);
  await verifySnapshot(captured, source, Prisms, signal);
});

it('copies a multi-page index through its final partial page and rejects detached buffers', async () => {
  const artifact = result();
  const bytes = new Uint8Array(512 * 1024 + 8);
  bytes[0] = 3;
  bytes[256 * 1024] = 5;
  bytes[bytes.length - 1] = 7;
  const delivery = { ...artifact, index: { ...artifact.index, buffer: bytes.buffer } };
  const saved = await saveSnapshot(version, 'key', delivery, signal);
  const copy = new Uint8Array(saved.result.index.buffer);
  structuredClone(bytes, { transfer: [bytes.buffer] });
  expect([copy[0], copy[256 * 1024], copy.at(-1)]).toEqual([3, 5, 7]);
  await expect(saveSnapshot(version, 'key', delivery, signal)).rejects.toThrow();
});

it('authenticates the exact ordered input, world declaration and typed data of a cloned snapshot', async () => {
  const artifact = result();
  const key = await fingerprint(source, Prisms, signal);
  const saved = await saveSnapshot(version, key, artifact, signal);
  const copy = structuredClone(saved);
  expect(copy.result.index.buffer).not.toBe(artifact.index.buffer);
  await verifySnapshot(copy, source, Prisms, signal);
  for (const field of Object.keys(version)) {
    await expect(
      verifySnapshot(
        copy,
        { input, version: { ...version, [field]: 'different' } },
        Prisms,
        signal,
      ),
    ).rejects.toThrow(/version/);
  }
  const [a, b] = input.nodes;
  const edge = input.edges[0]!;
  const edits: GraphSource[] = [
    { ...source, layout: { origin: { u: 1, v: 0 } } },
    { ...source, layout: { reserveRatio: 0.10000000000000002 } },
    { ...source, input: { ...input, nodes: [b!, a!] } },
    {
      ...source,
      input: { ...input, nodes: [{ ...a!, attributes: { metric: 0.3, lit: true } }, b!] },
    },
    { ...source, input: { ...input, nodes: [{ ...a!, ports: [{ ...a!.ports![0]!, z: 2 }] }, b!] } },
    ...[{ weight: 2 }, { directed: false }, { metadata: { score: '1' } }].map((change) => ({
      ...source,
      input: { ...input, edges: [{ ...edge, ...change }] },
    })),
  ];
  for (const edit of edits) {
    await expect(verifySnapshot(copy, edit, Prisms, signal)).rejects.toThrow(/input/);
  }
  const other = structuredClone(Prisms);
  other.materials.tiles[0]!.albedo[0] = other.materials.tiles[0]!.albedo[0]! ^ 1;
  await expect(verifySnapshot(copy, source, other, signal)).rejects.toThrow(/input/);
  for (const field of ['index', 'overview', 'cells', 'rows'] as const) {
    const changed = structuredClone(saved);
    const { index, overviewIndex, model, snapshot } = changed.result;
    const bytes = {
      index: new Uint8Array(index.buffer),
      overview: overviewIndex.indices,
      cells: model.regions[0]!.cells[0]!.runs,
      rows: snapshot.chunks[0]!.nodes.u,
    }[field];
    bytes[0] = bytes[0]! + 1;
    await expect(verifySnapshot(changed, source, Prisms, signal)).rejects.toThrow(/checksum/);
  }
  const split = structuredClone(saved);
  const { refs } = split.result.overviewIndex;
  Object.assign(split.result.overviewIndex, {
    refs: new Uint32Array(refs.buffer.slice(0), refs.byteOffset, refs.length),
  });
  const captured = captureSnapshot(split, version, signal);
  assert(typeof captured !== 'string');
  await expect(verifySnapshot(captured, source, Prisms, signal)).rejects.toThrow(/checksum/);
  await verifySnapshot(saved, source, Prisms, signal);
});

it('uses stable key order, distinct JS strings, exact numeric values and normalized defaults', async () => {
  const key = (source: GraphSource) => fingerprint(source, Prisms, signal);
  const metric = (metric: number | string) =>
    key({
      ...source,
      input: {
        ...input,
        nodes: [{ ...input.nodes[0]!, attributes: { lit: true, metric } }, input.nodes[1]!],
      },
    });
  expect(
    await key({
      ...source,
      layout: { origin: { u: 0, v: 0 }, reserveRatio: 0.1, minFreeSlots: 1 },
    }),
  ).toBe(await metric(0.2));
  expect(await metric(0)).not.toBe(await metric(-0));
  expect(await metric('\ud800')).not.toBe(await metric('\ud801'));
  expect(await metric('1')).not.toBe(await metric(1));
  const large = 'A'.repeat(262144);
  expect(await metric(large + 'b')).not.toBe(await metric(large + 'a'));
});

it('fingerprints shared input records and arrays by value', async () => {
  const first = input.nodes[0]!;
  const second = { ...first, id: 'b' };
  const key = (node: typeof second) =>
    fingerprint({ version, input: { ...input, nodes: [first, node] } }, Prisms, signal);
  expect(await key(second)).toBe(await key(structuredClone(second)));
});

it('stops hashing a revoked input between pages', async () => {
  const owner = new AbortController();
  const value = fingerprint(source, Prisms, owner.signal);
  owner.abort();
  await expect(value).rejects.toThrow();
});
