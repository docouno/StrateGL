import { expect, it, vi } from 'vitest';
import type { LayoutGraph } from '../src/layout.js';
import { readGraph } from '../src/layout/graph.js';
import { drain } from '../src/layout/steps.js';
import { produceGraph, validateDelivery, type GraphDelivery } from '../src/progressive/delivery.js';
import { fromWire, toWire } from '../src/progressive/wire.js';
import { createWorkerTransport, installLayoutWorker } from '../src/worker.js';
import { decodeInput, encodeInput } from '../src/worker/input.js';
import { inputTransfers, type Job, type Response } from '../src/worker/protocol.js';
import { Prisms } from '../src/world/prisms.js';
import type { WorldPack } from '../src/world/types.js';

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

it('sends only silhouette inputs and publishes full independent records through the worker', async () => {
  const { port1, port2 } = new MessageChannel();
  const worker = Object.assign(port1, { terminate: () => port1.close() });
  const transport = createWorkerTransport(() => worker as unknown as Worker);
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
    expect(sent!.input.channels).toEqual({
      stage: new Float64Array([1, NaN, NaN, NaN, 1]),
      height: new Float64Array([0.25, NaN, NaN, 0.5, 1]),
    });
    const decoded = decodeInput(sent!.input, sent!.worldPack);
    expect(decoded.nodes.map((row) => row.attributes)).toEqual([
      { ['__proto__']: 1, scale: 0.25 },
      undefined,
      undefined,
    ]);
    expect(decoded.landmarks.map((row) => row.attributes)).toEqual([
      { rise: 0.5 },
      { ['__proto__']: 1, scale: 1 },
    ]);
    expect(received).toBeDefined();
    expect(received).not.toHaveProperty('delivery.peak');
    expect(results).toEqual(
      Array.from(produceGraph(drain(readGraph(graph)), {}, pack)).filter(Boolean),
    );
    const [overview, complete] = results;
    if (overview?.phase !== 'overview' || complete?.phase !== 'complete') {
      throw new Error('Expected both deliveries');
    }
    expect(overview.peak).toMatchObject({ id: 'winner', kind: '__proto__', attributes });
    expect(overview.peak!.attributes).not.toBe(attributes);
    const detail = complete.snapshot.landmarks[1]!.attributes;
    expect(detail).toEqual(attributes);
    expect(detail).not.toBe(overview.peak!.attributes);
    expect(detail).not.toBe(attributes);
  } finally {
    transport.dispose();
    port2.close();
    vi.unstubAllGlobals();
  }
});

it('shares names across kinds and ports while preserving the selected silhouette per row', () => {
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
  const input = drain(readGraph({ ...graph, landmarks, containers }));
  const columns = drain(encodeInput(input, pack));
  expect(columns.names).toEqual([name, '__proto__']);
  expect(columns.kinds).toEqual(new Uint32Array([0, 1, 0]));
  expect(columns.ports?.ids).toEqual(new Uint32Array([0, 0, 0, 0]));
  const copy = structuredClone(columns, { transfer: inputTransfers(columns) });
  expect(columns.kinds!.byteLength).toBe(0);
  expect(columns.ports!.ids.byteLength).toBe(0);
  const decoded = decodeInput(copy, pack);
  expect(decoded.containers).toEqual(input.containers);
  expect(decoded.landmarks.map((row) => row.kind)).toEqual([name, '__proto__', name]);
  expect(decoded.landmarks.map((row) => row.ports)).toEqual([ports, ports, ports]);
  expect(decoded.landmarks.map((row) => row.attributes)).toEqual([
    { rise: 0.5 },
    { ['__proto__']: 1, scale: 1 },
    { rise: 0.5 },
  ]);
});

it('allocates columns only for numeric data and sends a shared channel key once', () => {
  const variant = structuredClone(pack);
  Object.assign(variant.assemblies[0]!.variants[0]!.channels![0]!, { attribute: 'scale' });
  const input = {
    ...graph,
    landmarks: [],
    nodes: [graph.nodes[1]!, graph.nodes[2]!],
  };
  const empty = drain(encodeInput(drain(readGraph(input)), variant));
  expect(empty.channels).toEqual({});
  expect(empty.names).toEqual([]);
  expect(empty.kinds).toBeUndefined();
  expect(empty.ports).toBeUndefined();
  const nodes = [
    { ...graph.nodes[0]!, attributes: { scale: -0 } },
    { ...graph.nodes[1]!, attributes: { scale: 1 - Number.EPSILON } },
    graph.nodes[2]!,
  ];
  const columns = drain(encodeInput(drain(readGraph({ ...input, nodes })), variant));
  expect(columns.channels).toEqual({ stage: new Float64Array([-0, 1 - Number.EPSILON, NaN]) });
  expect(decodeInput(columns, variant).nodes.map((row) => row.attributes)).toEqual([
    { scale: -0 },
    { scale: 1 - Number.EPSILON },
    undefined,
  ]);
});

it('rejects invalid variants and channel declarations before projecting any fields', () => {
  const input = drain(readGraph(graph));
  const unknown = { ...pack, node: { ...pack.node, variant: 'missing' } };
  expect(() => drain(encodeInput(input, unknown))).toThrow(/Unknown variant/);
  const duplicate = structuredClone(pack);
  Object.assign(duplicate.assemblies[0]!.variants[0]!.channels![1]!, { channel: 'stage' });
  expect(() => drain(encodeInput(input, duplicate))).toThrow(/duplicate channel/);
});

it('rejects an extra record, out-of-range rank or mismatched summary before publication', () => {
  const first = Array.from(produceGraph(drain(readGraph(graph)), {}, pack)).find(Boolean)!;
  const wire = toWire(first);
  if (wire.phase !== 'overview') {
    throw new Error('Expected overview');
  }
  expect(() => drain(fromWire(Object.assign({ peak: null }, wire), graph))).toThrow(/record/);
  Object.assign(wire.root.peak!, { rank: 5 });
  expect(() => drain(fromWire(wire, graph))).toThrow(/rank/);
  Object.assign(wire.root.peak!, { rank: 0 });
  const wrong = drain(fromWire(wire, graph));
  expect(() => drain(validateDelivery(wrong, graph, {}, pack))).toThrow(/root/);
});
