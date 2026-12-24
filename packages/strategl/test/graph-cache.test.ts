import { assert, expect, it, vi } from 'vitest';
import { Prisms } from '../src/index.js';
import { encodeEdges } from '../src/layout/edges.js';
import { drain } from '../src/layout/steps.js';
import {
  captureSnapshot,
  fingerprint,
  materializeSnapshot,
  saveSnapshot,
  verifySnapshot,
  type StoredGraphSnapshot,
} from '../src/progressive/cache.js';
import { Opening } from '../src/progressive/open.js';
import type { GraphSnapshot, GraphSource } from '../src/progressive/source.js';
import { fromWire, wireTransfers } from '../src/progressive/wire.js';
import { produceGraph } from './produce-graph.js';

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
  const edges = encodeEdges(graph);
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

it('rejects a local selector before touching the cached delivery or preparing the graph', () => {
  const read = vi.fn((): never => {
    throw new Error('Unexpected cache access');
  });
  const select = vi.fn(() => 'docked');
  const prepare = vi.fn();
  expect(
    () =>
      new Opening(
        {
          ...source,
          layout: Object.create({ placementMode: select }) as NonNullable<GraphSource['layout']>,
          get initialSnapshot() {
            return read();
          },
        },
        {
          pack: Prisms,
          prepare,
          state: vi.fn(),
          receive: vi.fn(),
          discard: vi.fn(),
          mutate: (update) => update(),
        },
      ),
  ).toThrow(/placementMode/);
  expect(read).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
});

it.each(['format', ...Object.keys(version)])(
  'rejects a mismatched %s before hashing the payload or reading input rows',
  async (field) => {
    const saved = (await saveSnapshot(version, 'key', result(), signal)) as StoredGraphSnapshot;
    if (field === 'format') {
      Object.assign(saved, { format: 'strategl.graph.1' });
    } else {
      Object.assign(saved.version, { [field]: 'stale' });
    }
    const payload = vi.fn(() => {
      throw new Error('Already released');
    });
    for (const key of ['fingerprint', 'payload', 'checksum']) {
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
      expect(rows).toHaveBeenCalled();
      expect(state.mock.calls.at(-1)![0]).not.toHaveProperty('reason');
    } finally {
      opening.stop();
    }
  },
);

it('rejects a cached overview index with chunkCount and recomputes the graph', async () => {
  const key = await fingerprint(source, Prisms, signal);
  const saved = (await saveSnapshot(version, key, result(), signal)) as StoredGraphSnapshot;
  Object.assign(saved.payload.overviewIndex, { chunkCount: saved.payload.index.chunkCount });
  expect(() => captureSnapshot(saved, version)).toThrow('Invalid overview index sections');

  const state = vi.fn();
  const opening = new Opening(
    { ...source, initialSnapshot: saved },
    {
      pack: Prisms,
      prepare: vi.fn(),
      state,
      receive(delivery) {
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
    expect(state).toHaveBeenLastCalledWith(
      expect.objectContaining({
        stage: 'loading',
        execution: 'main',
        reason: 'Unreadable graph snapshot',
      }),
    );
    await vi.waitFor(() =>
      expect(state).toHaveBeenLastCalledWith(
        expect.objectContaining({ stage: 'ready', execution: 'main' }),
      ),
    );
  } finally {
    opening.stop();
  }
});

it.each(['ports', 'unloaded'])('rejects cached %s before projecting metadata', async (field) => {
  const saved = (await saveSnapshot(version, 'key', result(), signal)) as StoredGraphSnapshot;
  if (field === 'ports') {
    Object.assign(saved.payload.snapshot.fragments.rows[0]!, { ports: [] });
  } else {
    Object.assign(saved.payload.model.regions[0]!, { unloaded: false });
  }
  const captured = captureSnapshot(saved, version);
  assert(typeof captured !== 'string');
  await expect(materializeSnapshot(captured, signal)).rejects.toThrow(
    field === 'ports' ? 'Invalid fragment row' : 'Invalid summary region',
  );
});

it('does not silently drop topology from a cached wire snapshot', async () => {
  const saved = (await saveSnapshot(version, 'key', result(), signal)) as StoredGraphSnapshot;
  Object.assign(saved.payload.snapshot, { branches: [{ mode: 'continuous' }] });
  const captured = captureSnapshot(saved, version);
  assert(typeof captured !== 'string');
  await expect(materializeSnapshot(captured, signal)).rejects.toThrow(/snapshot schema/);
});

it('stores compact independent wire buffers and restores an identical complete delivery', async () => {
  const artifact = result();
  const key = await fingerprint(source, Prisms, signal);
  const saved = (await saveSnapshot(version, key, artifact, signal)) as StoredGraphSnapshot;
  expect(saved.format).toBe('strategl.graph.2');
  expect(saved.version).not.toBe(version);
  expect(saved.payload.index.buffer).not.toBe(artifact.index.buffer);
  const transfer = wireTransfers(saved.payload);
  expect(transfer.length).toBeGreaterThan(0);
  const received = structuredClone(saved, { transfer });
  await verifySnapshot(received, source, Prisms, signal);
  const restored = drain(fromWire(received.payload, input));
  expect(restored).toEqual(artifact);
  if (restored.phase === 'complete') {
    expect(restored.model.regions[0]!.fragment).toBe(restored.snapshot.fragments[0]);
  }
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
  const saved = (await saveSnapshot(version, key, result(graph), signal)) as StoredGraphSnapshot;
  const captured = captureSnapshot(structuredClone(saved), version);
  assert(typeof captured !== 'string');
  const copy = await materializeSnapshot(captured, signal);
  await verifySnapshot(copy, request, Prisms, signal);
  const restored = drain(fromWire(copy.payload, graph));
  assert(restored.phase === 'complete');
  const [outer, inner] = restored.model.regions;
  expect(outer!.cells).toBe(inner!.cells);
  Object.assign(copy.payload.model.regions[1]!, { cells: [999] });
  await expect(verifySnapshot(copy, request, Prisms, signal)).rejects.toThrow(/checksum/);
});

it('copies a multi-page index through its final partial page and rejects detached buffers', async () => {
  const artifact = result();
  const bytes = new Uint8Array(512 * 1024 + 8);
  bytes[0] = 3;
  bytes[256 * 1024] = 5;
  bytes[bytes.length - 1] = 7;
  const delivery = { ...artifact, index: { ...artifact.index, buffer: bytes.buffer } };
  const saved = (await saveSnapshot(version, 'key', delivery, signal)) as StoredGraphSnapshot;
  const copy = new Uint8Array(saved.payload.index.buffer);
  structuredClone(bytes, { transfer: [bytes.buffer] });
  expect([copy[0], copy[256 * 1024], copy.at(-1)]).toEqual([3, 5, 7]);
  await expect(saveSnapshot(version, 'key', delivery, signal)).rejects.toThrow();
});

it('authenticates the exact ordered input, world declaration and typed data of a cloned snapshot', async () => {
  const artifact = result();
  const key = await fingerprint(source, Prisms, signal);
  const saved = (await saveSnapshot(version, key, artifact, signal)) as StoredGraphSnapshot;
  const copy = structuredClone(saved);
  expect(copy.payload.index.buffer).not.toBe(artifact.index.buffer);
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
    const { index, overviewIndex, model, snapshot } = changed.payload;
    const bytes = {
      index: new Uint8Array(index.buffer),
      overview: overviewIndex.indices,
      cells: model.cells.runs,
      rows: snapshot.chunks.nodes.u,
    }[field];
    bytes[0] = bytes[0]! + 1;
    await expect(verifySnapshot(changed, source, Prisms, signal)).rejects.toThrow(/checksum/);
  }
  await verifySnapshot(saved, source, Prisms, signal);
});

it('uses stable key order, distinct JS strings, exact numeric values and normalized defaults', async () => {
  const key = (req: GraphSource) => fingerprint(req, Prisms, signal);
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

it('hashes kind only for landmarks and reads it once', async () => {
  const node = {
    ...input.nodes[0]!,
    get kind() {
      throw new Error('Unexpected node kind read');
    },
  };
  const key = (kind: () => string) => {
    const mark = {
      id: 'm',
      containerId: 'root',
      get kind() {
        return kind();
      },
    };
    const graph = { ...input, nodes: [node, input.nodes[1]!], landmarks: [mark] };
    return fingerprint({ input: graph }, Prisms, signal);
  };
  const kind = vi.fn(() => 'marker');
  const original = await key(kind);
  expect(kind).toHaveBeenCalledOnce();
  expect(await key(() => 'changed')).not.toBe(original);
});

it('fingerprints shared input records and arrays by value', async () => {
  const first = input.nodes[0]!;
  const second = { ...first, id: 'b' };
  const key = (node: typeof second) =>
    fingerprint({ input: { ...input, nodes: [first, node] } }, Prisms, signal);
  expect(await key(second)).toBe(await key(structuredClone(second)));
});

it.each(['attributes', 'metadata'])(
  'rejects custom tags on %s during fingerprinting',
  async (field) => {
    const graph = structuredClone(input);
    const record = field === 'attributes' ? graph.nodes[0]!.attributes! : graph.edges[0]!.metadata;
    Object.defineProperty(record, Symbol.toStringTag, { value: 'Custom' });
    await expect(fingerprint({ input: graph }, Prisms, signal)).rejects.toThrow(
      'Invalid graph cache attributes',
    );
  },
);

it.each(['pack', 'first port', 'last port', 'port getter'])(
  'stops before reading nodes when cancelled while hashing the %s',
  async (phase) => {
    const owner = new AbortController();
    const reason = new Error('Opening stopped');
    const cancel = () => queueMicrotask(() => owner.abort(reason));
    const readNode = vi.fn(() => input.nodes[0]);
    const nodes = input.nodes.slice();
    Object.defineProperty(nodes, 0, { get: readNode });
    const port = input.nodes[0]!.ports![0]!;
    const ports = [port];
    const readPort = vi.fn(() => ({ ...port, id: 'second' }));
    Object.defineProperty(ports, 0, {
      get() {
        if (phase === 'port getter') {
          owner.abort(reason);
        } else {
          cancel();
        }
        return port;
      },
    });
    if (phase === 'first port' || phase === 'port getter') {
      Object.defineProperty(ports, 1, { get: readPort });
    }
    const containers = phase === 'pack' ? input.containers : [{ ...input.containers[0]!, ports }];
    const pending = fingerprint({ input: { ...input, containers, nodes } }, Prisms, owner.signal);
    if (phase === 'pack') {
      cancel();
    }
    await expect(pending).rejects.toBe(reason);
    expect(readPort).not.toHaveBeenCalled();
    expect(readNode).not.toHaveBeenCalled();
  },
);

it('stops hashing a revoked input between pages', async () => {
  const owner = new AbortController();
  const value = fingerprint(source, Prisms, owner.signal);
  owner.abort();
  await expect(value).rejects.toThrow();
});

it('saves and verifies a 10k-node snapshot with a bounded pooled buffer count', async () => {
  const largeInput: GraphSource['input'] = {
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: 10_000 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'root',
      attributes: { metric: (i % 6) / 5 },
    })),
    landmarks: [],
    edges: [],
  };
  const largeSource = { version, input: largeInput };
  const key = await fingerprint(largeSource, Prisms, signal);
  const saved = (await saveSnapshot(
    version,
    key,
    result(largeInput),
    signal,
  )) as StoredGraphSnapshot;
  expect(wireTransfers(saved.payload).length).toBeLessThanOrEqual(24);
  const captured = captureSnapshot(saved, version);
  assert(typeof captured !== 'string');
  const materialized = await materializeSnapshot(captured, signal);
  await verifySnapshot(materialized, largeSource, Prisms, signal);
  const restored = drain(fromWire(materialized.payload, largeInput));
  assert(restored.phase === 'complete');
  expect(restored.snapshot.nodes).toHaveLength(10_000);
});

it('reads untrusted cache snapshot and input getters once during capture and fingerprinting', async () => {
  const key = await fingerprint(source, Prisms, signal);
  const saved = (await saveSnapshot(version, key, result(input), signal)) as StoredGraphSnapshot;

  // captureSnapshot must read fingerprint, checksum, and payload once each.
  let fpReads = 0;
  let csReads = 0;
  let payloadReads = 0;
  const hostileCache = {
    format: saved.format,
    version: saved.version,
    get fingerprint() {
      fpReads++;
      return fpReads === 1 ? saved.fingerprint : (null as never);
    },
    get checksum() {
      csReads++;
      return csReads === 1 ? saved.checksum : (null as never);
    },
    get payload() {
      payloadReads++;
      return payloadReads === 1 ? saved.payload : (null as never);
    },
  };
  const captured = captureSnapshot(hostileCache as unknown as GraphSnapshot, version);
  assert(typeof captured !== 'string');
  expect(fpReads).toBe(1);
  expect(csReads).toBe(1);
  expect(payloadReads).toBe(1);
  expect(captured.fingerprint).toBe(saved.fingerprint);
  expect(captured.checksum).toBe(saved.checksum);
  expect(captured.rawSnapshot).toBe(saved.payload.snapshot);
  expect(captured.rawModel).toBe(saved.payload.model);

  // Hashing reads ports and attributes once each, including maps with long strings.
  let portsReads = 0;
  let attrReads = 0;
  const singleReadInput: GraphSource['input'] = {
    containers: [
      {
        id: 'root',
        parentId: null,
        get ports() {
          portsReads++;
          return [];
        },
      },
    ],
    nodes: [
      {
        id: 'a',
        containerId: 'root',
        attributes: {
          get a0() {
            attrReads++;
            return 'ok';
          },
          z1: 'x'.repeat(2048),
        },
      },
    ],
    landmarks: [],
    edges: [],
  };
  await fingerprint({ input: singleReadInput }, Prisms, signal);
  expect(portsReads).toBe(1);
  expect(attrReads).toBe(1);

  const sparseFootprint = new Array<number>(2) as unknown as readonly [number, number];
  await expect(
    fingerprint(
      {
        input: {
          containers: [{ id: 'root', parentId: null }],
          nodes: [{ id: 'a', containerId: 'root', footprint: sparseFootprint }],
          landmarks: [],
          edges: [],
        },
      },
      Prisms,
      signal,
    ),
  ).rejects.toThrow(/Invalid graph cache footprint/);

  // captureSnapshot reads payload fields and rawChunks.count once, uses intrinsic byteOffset, and caps region cells.
  const hostPayload = structuredClone(saved.payload);
  const realSnap = hostPayload.snapshot;
  const realModel = hostPayload.model;
  let snapReads = 0;
  let modelReads = 0;
  let countReads = 0;
  const rawChunks = { ...realSnap.chunks };
  Object.defineProperty(rawChunks, 'count', {
    enumerable: true,
    get() {
      countReads++;
      return realSnap.chunks.count;
    },
  });
  const trackedSnap = { ...realSnap, chunks: rawChunks };
  const trackedPayload = { ...hostPayload };
  Object.defineProperty(trackedPayload, 'snapshot', {
    enumerable: true,
    get() {
      snapReads++;
      return trackedSnap;
    },
  });
  Object.defineProperty(trackedPayload, 'model', {
    enumerable: true,
    get() {
      modelReads++;
      return realModel;
    },
  });
  const captured2 = captureSnapshot(
    { ...saved, payload: trackedPayload } as unknown as GraphSnapshot,
    version,
  );
  expect(typeof captured2).not.toBe('string');
  if (typeof captured2 !== 'string') {
    await materializeSnapshot(captured2, signal);
  }
  expect(snapReads).toBe(1);
  expect(modelReads).toBe(1);
  expect(countReads).toBe(1);

  const oversizedCellsPayload = structuredClone(saved.payload);
  oversizedCellsPayload.model.regions[0] = {
    ...oversizedCellsPayload.model.regions[0]!,
    cells: new Array<number>(300).fill(0),
  };
  const oversizedCaptured = captureSnapshot(
    { ...saved, payload: oversizedCellsPayload } as unknown as GraphSnapshot,
    version,
  );
  expect(typeof oversizedCaptured).not.toBe('string');
  if (typeof oversizedCaptured !== 'string') {
    await expect(materializeSnapshot(oversizedCaptured, signal)).rejects.toThrow(
      /Invalid summary cell ranks/,
    );
  }

  // Shadowed TypedArray byteOffset/byteLength/Symbol.toStringTag and buf.slice cannot bypass buffer isolation or hashing.
  const shadowedPayload = structuredClone(saved.payload);
  const realBuf = shadowedPayload.snapshot.fragments.owners.buffer;
  Object.defineProperty(realBuf, 'slice', {
    configurable: true,
    value: () => realBuf,
  });
  Object.defineProperty(shadowedPayload.snapshot.fragments.owners, 'byteOffset', {
    configurable: true,
    value: 999_999,
  });
  Object.defineProperty(shadowedPayload.snapshot.fragments.owners, 'byteLength', {
    configurable: true,
    value: 0,
  });
  Object.defineProperty(shadowedPayload.snapshot.fragments.owners, Symbol.toStringTag, {
    configurable: true,
    value: 'Float64Array',
  });
  const capturedShadow = captureSnapshot(
    { ...saved, payload: shadowedPayload } as unknown as GraphSnapshot,
    version,
  );
  expect(typeof capturedShadow).not.toBe('string');
  if (typeof capturedShadow !== 'string') {
    // Mutating the host's original buffer after captureSnapshot must not affect the isolated copy.
    shadowedPayload.snapshot.fragments.owners.fill(99);
    const mat = await materializeSnapshot(capturedShadow, signal);
    await expect(verifySnapshot(mat, source, Prisms, signal)).resolves.toBeUndefined();
  }

  // DataView in attributes is rejected as unsupported, and oversized rawRows/rawRegions/rawRegionRows/rawChildren are capped before allocation.
  const dataViewInput = {
    ...input,
    nodes: [
      {
        ...input.nodes[0]!,
        attributes: { dv: new DataView(new ArrayBuffer(8)) as unknown as number },
      },
      ...input.nodes.slice(1),
    ],
  };
  await expect(fingerprint({ ...source, input: dataViewInput }, Prisms, signal)).rejects.toThrow(
    /Unsupported graph cache input/,
  );

  const hugeMeta = structuredClone(saved.payload);
  Object.assign(hugeMeta.model, { regions: new Array(10_000_000) });
  const hugeMetaCap = captureSnapshot(
    { ...saved, payload: hugeMeta } as unknown as GraphSnapshot,
    version,
  );
  expect(typeof hugeMetaCap).not.toBe('string');
  if (typeof hugeMetaCap !== 'string') {
    await expect(materializeSnapshot(hugeMetaCap, signal)).rejects.toThrow(
      /Invalid summary regions/,
    );
  }
});
