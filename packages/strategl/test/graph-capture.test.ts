import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { layoutGraph } from '../src/layout.js';
import { captureGraph } from '../src/layout/graph.js';
import { drain } from '../src/layout/steps.js';
import { createWorkerTransport } from '../src/worker.js';
import { PROTOCOL } from '../src/worker/protocol.js';

const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
const containers = [{ id: 'root', parentId: null }];

it.each([
  'graph.containers',
  'container.id',
  'container.parentId',
  'graph.nodes',
  'nodes.0',
  'node.id',
  'node.containerId',
  'node.ports',
  'node.footprint',
  'node.attributes',
  'node.heightEnvelope',
  'ports.0',
  'port.id',
  'port.side',
  'port.u',
  'port.v',
  'port.z',
  'footprint.0',
  'footprint.1',
  'attributes.metric',
  'graph.landmarks',
  'landmark.kind',
  'graph.edges',
  'edges.0',
  'edge.id',
  'edge.directed',
  'edge.source',
  'edge.target',
  'edge.weight',
  'edge.metadata',
  'source.entityId',
  'source.portId',
  'target.entityId',
  'metadata.score',
])('stops capturing the input when the getter for %s aborts', async (stop) => {
  const controller = new AbortController();
  const late: string[] = [];
  function watch<T extends object>(name: string, row: T): T {
    for (const [key, value] of Object.entries(row)) {
      const field = name + '.' + key;
      Object.defineProperty(row, key, {
        get(): unknown {
          if (controller.signal.aborted) {
            late.push(field);
          }
          if (field === stop) {
            controller.abort();
          }
          return value;
        },
      });
    }
    return row;
  }

  const port = watch('port', { id: 'p', side: 'uMin' as const, u: 0, v: 0, z: 0 });
  const node = watch('node', {
    id: 'a',
    containerId: 'root',
    ports: watch('ports', [port]),
    footprint: watch('footprint', [1, 1] as const),
    attributes: watch('attributes', { metric: 1, title: 'A' }),
    heightEnvelope: 1,
  });
  const edge = watch('edge', {
    id: 'e',
    directed: true,
    source: watch('source', { entityId: 'a', portId: 'p' }),
    target: watch('target', { entityId: 'root' }),
    weight: 1,
    metadata: watch('metadata', { score: 2, valid: true }),
  });
  const input = watch('graph', {
    containers: [watch('container', { id: 'root', parentId: null })],
    nodes: watch('nodes', [node]),
    edges: watch('edges', [edge]),
    landmarks: [watch('landmark', { id: 'b', containerId: 'root', kind: 'marker' })],
  });
  const stopped = once(controller.signal, 'abort');
  const notify = vi.fn();
  const transport = createWorkerTransport();
  transport.run({
    input,
    version,
    signal: controller.signal,
    onStart: vi.fn(),
    onOverview: notify,
    onComplete: notify,
    onError: notify,
  });
  await stopped;
  transport.dispose();
  expect(late).toEqual([]);
  expect(notify).not.toHaveBeenCalled();
});

it.each(['footprint', 'attributes', 'ports', 'edges'] as const)(
  'stops between checking ownership and reading %s',
  (field) => {
    const controller = new AbortController();
    const stop = new Error('Stopped reading');
    const late: PropertyKey[] = [];
    function watch<T extends object>(row: T): T {
      return new Proxy(row, {
        getOwnPropertyDescriptor(target, key) {
          controller.abort(stop);
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        get(target, key) {
          if (controller.signal.aborted) {
            late.push(key);
          }
          return Reflect.get(target, key);
        },
      });
    }
    const node = {
      id: 'a',
      containerId: 'root',
      ...(field === 'attributes' ? { attributes: watch({ field: 1 }) } : {}),
      ...(field === 'footprint' ? { footprint: watch([1, 1] as const) } : {}),
      ...(field === 'ports'
        ? { ports: watch([{ id: 'p', side: 'uMin' as const, u: 0, v: 0, z: 0 }]) }
        : {}),
    };
    const edges = [
      { id: 'e', directed: true, source: { entityId: 'a' }, target: { entityId: 'root' } },
    ];
    const graph = {
      containers,
      nodes: [node],
      landmarks: [],
      edges: field === 'edges' ? watch(edges) : edges,
    };
    expect(() => drain(captureGraph(graph, controller.signal))).toThrow(stop);
    expect(late).toEqual([]);
  },
);

it.each(['attributes', 'metadata', 'ports'] as const)(
  'slices %s within a single large record and across many smaller records',
  (field) => {
    for (const width of [8192, 128]) {
      let reads = 0;
      const count = 8192 / width;
      const scalars: Record<string, number> = {};
      const ports = Array.from({ length: width }, (_, index) => {
        Object.defineProperty(scalars, 'field' + index, {
          enumerable: true,
          get() {
            reads++;
            return index;
          },
        });
        return {
          id: 'p' + index,
          side: 'uMin' as const,
          u: 0,
          v: 0,
          get z() {
            reads++;
            return 0;
          },
        };
      });
      const nodes = Array.from({ length: count }, (_, index) => ({
        id: 'n' + index,
        containerId: 'root',
        ...(field === 'attributes' ? { attributes: scalars } : {}),
        ...(field === 'ports' ? { ports } : {}),
      }));
      const edges = nodes.map(({ id }) => ({
        id: 'e' + id,
        source: { entityId: id },
        target: { entityId: 'root' },
        directed: false,
        ...(field === 'metadata' ? { metadata: scalars } : {}),
      }));
      const controller = new AbortController();
      const steps = captureGraph({ containers, nodes, landmarks: [], edges }, controller.signal);
      for (;;) {
        const before = reads;
        const result = steps.next();
        expect(reads - before).toBeLessThanOrEqual(2048);
        if (result.done) {
          expect(reads).toBe(count * width);
          const last = width - 1;
          if (field === 'ports') {
            expect(result.value.nodes.at(-1)?.ports?.[last]?.id).toBe('p' + last);
          } else {
            const values =
              field === 'attributes'
                ? result.value.nodes.at(-1)?.attributes
                : result.value.edges.at(-1)?.metadata;
            expect(values?.['field' + last]).toBe(last);
          }
          break;
        }
      }
    }
  },
);

it('services an independent cancellation task before sending a wide graph', async () => {
  const controller = new AbortController();
  const stopped = once(controller.signal, 'abort');
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => controller.abort();
  let reads = 0;
  const metadata = Object.fromEntries(Array.from({ length: 128 }, (_, i) => ['k' + i, i]));
  const edges = Array.from({ length: 256 }, (_, i) => ({
    id: 'e' + i,
    directed: true,
    source: { entityId: 'n' },
    target: { entityId: 'root' },
    get metadata() {
      if (++reads === 1) {
        port2.postMessage(null);
      }
      return metadata;
    },
  }));
  const worker = Object.assign(new EventTarget(), { postMessage: vi.fn(), terminate: vi.fn() });
  const transport = createWorkerTransport(() => worker as unknown as Worker);
  const notify = vi.fn();
  // Charge one full time slice per checkpoint, independent of CPU speed.
  let time = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => (time += 10));
  try {
    transport.run({
      input: { containers, nodes: [{ id: 'n', containerId: 'root' }], landmarks: [], edges },
      version,
      signal: controller.signal,
      onStart: vi.fn(),
      onError: notify,
      onOverview: notify,
      onComplete: notify,
    });
    worker.dispatchEvent(
      new MessageEvent('message', { data: { format: PROTOCOL, type: 'ready' } }),
    );
    await stopped;
    expect(reads).toBeLessThan(edges.length);
    expect(worker.postMessage).not.toHaveBeenCalled();
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
    transport.dispose();
    port1.close();
    port2.close();
  }
});

it('captures only enumerable own scalar values once, including prototype names', () => {
  const attributes = { ['__proto__']: 'label' };
  const metric = vi.fn(() => {
    Object.defineProperty(attributes, 'ignored', { enumerable: false });
    return 3;
  });
  const score = vi.fn(() => 4);
  const hidden = vi.fn(() => 5);
  Object.defineProperties(attributes, {
    metric: { get: metric, enumerable: true },
    ignored: { get: hidden, enumerable: true, configurable: true },
  });
  const metadata = Object.defineProperty({ id: 2 }, 'score', { get: score, enumerable: true });
  const { scene } = layoutGraph({
    containers,
    nodes: [{ id: 'a', containerId: 'root', attributes }],
    landmarks: [],
    edges: [
      {
        id: 'e',
        directed: true,
        source: { entityId: 'a' },
        target: { entityId: 'root' },
        metadata,
      },
    ],
  });
  expect(scene.nodes[0]!.attributes).toStrictEqual({ ['__proto__']: 'label', metric: 3 });
  expect(scene.edges[0]!.metadata).toStrictEqual({ id: 2, score: 4 });
  expect(metric).toHaveBeenCalledOnce();
  expect(score).toHaveBeenCalledOnce();
  expect(hidden).not.toHaveBeenCalled();
});
