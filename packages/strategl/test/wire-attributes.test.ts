import { expect, it, vi } from 'vitest';
import type { LayoutGraph } from '../src/layout.js';
import { readGraph } from '../src/layout/graph.js';
import { drain } from '../src/layout/steps.js';
import type { GraphDelivery } from '../src/progressive/produce.js';
import { verifyWorkerDelivery } from '../src/progressive/validate-delivery.js';
import { fromWire, toWire } from '../src/progressive/wire.js';
import { createWorkerTransport, installLayoutWorker } from '../src/worker.js';
import { extractGraphColumns } from '../src/worker/input.js';
import { inputTransfers, type Job, type Response } from '../src/worker/protocol.js';
import { extractHeightSpec } from '../src/world/heights.js';
import { Prisms } from '../src/world/prisms.js';
import type { WorldPack } from '../src/world/types.js';
import { heightsMetaFor, produceGraph } from './produce-graph.js';

const assembly = Prisms.assemblies[0]!;
const pack: WorldPack = {
  ...Prisms,
  assemblies: [
    {
      ...assembly,
      variants: [
        {
          ...assembly.variants[0]!,
          channels: [
            { channel: 'stage', attribute: '__proto__' },
            { channel: 'height', attribute: 'scale' },
            { channel: 'color', attribute: 'tint' },
            { channel: 'indicator', attribute: 'lit' },
          ],
        },
        { ...assembly.variants[1]!, channels: [{ channel: 'height', attribute: 'rise' }] },
      ],
    },
  ],
  landmarks: { ['__proto__']: Prisms.node },
};
const attributes = {
  ['__proto__']: 1,
  scale: 1,
  rise: 0.5,
  tint: '#334455',
  lit: true,
  ...Object.fromEntries(Array.from({ length: 128 }, (_, i) => ['field' + i, i])),
};
const graph: LayoutGraph = {
  containers: [{ id: 'root', parentId: null }],
  nodes: [
    { id: 'small', containerId: 'root', attributes: { ...attributes, scale: 0.25 } },
    { id: 'empty', containerId: 'root', attributes: {} },
    { id: 'unmapped', containerId: 'root', attributes: { scale: false, rise: 1 } },
  ],
  landmarks: [
    { id: 'default', containerId: 'root', kind: 'constructor', attributes },
    { id: 'winner', containerId: 'root', kind: '__proto__', attributes },
  ],
  edges: [],
};

it('sends precomputed numeric heights with zero WorldPack or attribute payloads through the worker', async () => {
  const { port1, port2 } = new MessageChannel();
  const worker = Object.assign(port1, { terminate: () => port1.close() });
  const transport = createWorkerTransport(() => worker);
  const results: GraphDelivery[] = [];
  let sent: Job | undefined;
  let received: Response | undefined;
  port2.onmessage = (event: MessageEvent<Job>) => {
    sent = event.data;
  };
  port1.onmessage = (event: MessageEvent<Response>) => {
    if ('delivery' in event.data && event.data.delivery.phase === 'overview') {
      received = event.data;
    }
  };
  vi.stubGlobal('addEventListener', port2.addEventListener.bind(port2));
  vi.stubGlobal('postMessage', port2.postMessage.bind(port2));
  try {
    installLayoutWorker();
    await new Promise<void>((resolve, reject) => {
      transport.run({
        input: graph,
        worldPack: pack,
        version: { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' },
        onStart(execution) {
          expect(execution).toBe('worker');
        },
        onOverview: (result) => results.push(result),
        onComplete(result) {
          results.push(result);
          resolve();
        },
        onError: (reason) => reject(new Error(reason)),
      });
    });
    expect(sent).toBeDefined();
    expect('worldPack' in sent!).toBe(false);
    expect(sent!.input.heights.length).toBe(5);
    expect(sent!.input.peakRank).toBe(4);
    expect(sent!.input.heights[4]).toBeGreaterThan(sent!.input.heights[0]!);
    expect(received).toBeDefined();
    expect(received).not.toHaveProperty('delivery.peak');
    const expected: GraphDelivery[] = [];
    for (const entry of produceGraph(readGraph(graph), {}, pack)) {
      if (entry === undefined) {
        continue;
      }
      expected.push(
        entry.phase === 'overview'
          ? {
              phase: entry.phase,
              root: entry.root,
              overviewIndex: entry.overviewIndex,
              peak: entry.peak,
            }
          : entry,
      );
    }
    expect(results).toEqual(expected);
    const [overview, complete] = results;
    if (overview?.phase !== 'overview' || complete?.phase !== 'complete') {
      throw new Error('Expected both deliveries');
    }
    expect(overview.peak).toMatchObject({ id: 'winner', kind: '__proto__', attributes });
    expect(overview.peak!.attributes).not.toBe(attributes);
    const detail = complete.snapshot.landmarks[1]!.attributes;
    expect(detail).toEqual(attributes);
    expect(detail).not.toBe(overview.peak!.attributes);
  } finally {
    transport.dispose();
    port2.close();
    vi.unstubAllGlobals();
  }
});

it('transfers container and raised object ports as compact numeric columns without strings', () => {
  const name = '\u0416'.repeat(8192);
  const height = 1 + 2 ** -25;
  const ports = [{ id: name, side: 'uMin', u: 0, v: 0.5, z: height }] as const;
  const landmarks = [name, '__proto__', name].map((kind, i) => ({
    id: 'm' + i,
    containerId: 'root',
    kind,
    attributes,
    heightEnvelope: height,
    ports,
  }));
  const containers = [{ ...graph.containers[0]!, ports }];
  const extracted = drain(
    extractGraphColumns({ ...graph, landmarks, containers }, extractHeightSpec(pack)),
  );
  expect(extracted.columns.containerPorts?.owners).toEqual(new Uint32Array([0]));
  expect(extracted.columns.containerPorts?.coordinates).toEqual(new Float64Array([0, 0.5, height]));
  expect(extracted.columns.raisedPorts?.ranks).toEqual(new Uint32Array([3, 4, 5]));
  expect(extracted.columns.raisedPorts?.maxZ).toEqual(new Float64Array([height, height, height]));
  const transfers = inputTransfers(extracted.columns);
  const copy = structuredClone(extracted.columns, { transfer: transfers });
  expect(extracted.columns.containerPorts!.owners.byteLength).toBe(0);
  expect(extracted.columns.raisedPorts!.ranks.byteLength).toBe(0);
  expect(copy.containerPorts?.coordinates[2]).toBe(height);
  expect(copy.raisedPorts?.maxZ[0]).toBe(height);
});

it('omits optional port columns when no container or raised object ports exist', () => {
  const input: LayoutGraph = {
    ...graph,
    landmarks: [],
    nodes: [graph.nodes[1]!, graph.nodes[2]!],
  };
  const extracted = drain(extractGraphColumns(input, extractHeightSpec(pack)));
  expect(extracted.columns.containerPorts).toBeUndefined();
  expect(extracted.columns.raisedPorts).toBeUndefined();
});

it('rejects invalid variants and channel declarations when extracting height rules', () => {
  const unknown = { ...pack, node: { ...pack.node, variant: 'missing' } };
  expect(() => extractHeightSpec(unknown)).toThrow(/Unknown variant/);
  const duplicate = structuredClone(pack);
  Object.assign(duplicate.assemblies[0]!.variants[0]!.channels![1]!, { channel: 'stage' });
  expect(() => extractHeightSpec(duplicate)).toThrow(/duplicate channel/);
});

it('rejects an extra record, out-of-range rank or mismatched summary before publication', () => {
  const first = Array.from(produceGraph(readGraph(graph), {}, pack)).find(Boolean)!;
  const wire = toWire(first);
  if (wire.phase !== 'overview') {
    throw new Error('Expected overview');
  }
  expect(() => drain(fromWire(Object.assign({ peak: null }, wire), graph))).toThrow(/record/);
  Object.assign(wire.root.peak!, { rank: 5 });
  expect(() => drain(fromWire(wire, graph))).toThrow(/peak reference/);
  Object.assign(wire.root.peak!, { rank: 0 });
  const wrong = drain(fromWire(wire, graph));
  const meta = heightsMetaFor(graph, pack);
  expect(() => drain(verifyWorkerDelivery(wrong, graph, {}, meta))).toThrow(/root/);
});
