import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { layoutGraph } from '../src/layout.js';
import { createWorkerTransport } from '../src/worker.js';

const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
const containers = [{ id: 'root', parentId: null }];

it.each([
  'nodes.0',
  'node.id',
  'node.ports',
  'node.footprint',
  'node.attributes',
  'ports.0',
  'port.id',
  'footprint.0',
  'attributes.metric',
  'edges.0',
  'edge.id',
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
  });
  const edge = watch('edge', {
    id: 'e',
    directed: true,
    source: watch('source', { entityId: 'a', portId: 'p' }),
    target: watch('target', { entityId: 'root' }),
    metadata: watch('metadata', { score: 2, valid: true }),
  });
  const input = {
    containers,
    nodes: watch('nodes', [node]),
    edges: watch('edges', [edge]),
    landmarks: [],
  };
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
