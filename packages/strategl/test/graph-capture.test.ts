import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { layoutGraph } from '../src/layout.js';
import { createWorkerTransport } from '../src/worker.js';
import { PROTOCOL } from '../src/worker/protocol.js';

const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
const containers = [{ id: 'root', parentId: null }];

it('services an independent cancellation task before posting a large graph to a worker', async () => {
  const controller = new AbortController();
  const stopped = once(controller.signal, 'abort');
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => controller.abort();
  const nodes = Array.from({ length: 16_384 }, (_, i) => ({
    id: 'n' + i,
    containerId: 'root',
  }));
  const worker = Object.assign(new EventTarget(), { postMessage: vi.fn(), terminate: vi.fn() });
  const transport = createWorkerTransport(() => worker as unknown as Worker);
  const notify = vi.fn();
  // Charge one full time slice per checkpoint so cancellation interrupts between extraction batches.
  let time = 0;
  let scheduled = false;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => {
    if (!scheduled && time > 0) {
      scheduled = true;
      port2.postMessage(null);
    }
    return (time += 10);
  });
  try {
    transport.run({
      input: { containers, nodes, landmarks: [], edges: [] },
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

it('captures only enumerable own scalar values, including prototype property names', () => {
  const attributes = { ['__proto__']: 'label', metric: 3 };
  Object.defineProperty(attributes, 'ignored', { value: 5, enumerable: false });
  const metadata = { id: 2, score: 4 };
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
  expect(Object.hasOwn(scene.nodes[0]!.attributes!, 'ignored')).toBe(false);
});
