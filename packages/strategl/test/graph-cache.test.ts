import { expect, it } from 'vitest';
import { Prisms } from '../src/index.js';
import { encodeEdges } from '../src/layout/edges.js';
import { drain } from '../src/layout/steps.js';
import { fingerprint, saveSnapshot, verifySnapshot } from '../src/progressive/cache.js';
import { produceGraph } from '../src/progressive/delivery.js';
import type { GraphSource } from '../src/progressive/source.js';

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

function result() {
  const edges = drain(encodeEdges(input));
  for (const delivery of produceGraph({ ...input, edges }, {}, Prisms)) {
    if (delivery?.phase === 'complete') {
      return delivery;
    }
  }
  throw new Error('Missing complete graph');
}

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

it('stops hashing a revoked input between pages', async () => {
  const owner = new AbortController();
  const value = fingerprint(source, Prisms, owner.signal);
  owner.abort();
  await expect(value).rejects.toThrow();
});
