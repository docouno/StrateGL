import { expect, it } from 'vitest';
import { createInteractionController } from '../src/index.js';
import { getTransferList, layoutGraph, packScene } from '../src/layout.js';
import { createWorkerTransport, type CompleteDelivery } from '../src/worker.js';

it('revalidates publicly returned snapshots before replacing controller targets', async () => {
  const input = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'a', containerId: 'root' }],
    edges: [],
    landmarks: [],
  };
  const scene = packScene(layoutGraph(input).scene);
  const controller = createInteractionController({ snapshot: scene });
  const result = await new Promise<CompleteDelivery>((resolve, reject) => {
    createWorkerTransport().run({
      input,
      version: { source: 'graph', data: 'a', access: 'all', view: 'all', layout: 'grid' },
      onStart() {},
      onOverview() {},
      onComplete: resolve,
      onError: reject,
    });
  });
  structuredClone(result.snapshot, { transfer: getTransferList(result.snapshot) });
  expect(() => controller.setScene(result.snapshot)).toThrow();
  expect(controller.snapshot).toBe(scene);
  expect(controller.getTarget('a')?.id).toBe('a');
});
