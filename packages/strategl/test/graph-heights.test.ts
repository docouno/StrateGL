import { expect, it, vi } from 'vitest';
import { Opening } from '../src/progressive/open.js';
import type { GraphSnapshot } from '../src/progressive/source.js';
import { createWorkerTransport } from '../src/worker.js';
import * as atlas from '../src/world/atlas.js';
import { captureWorldPack } from '../src/world/capture.js';
import { compileWorldPack, getFastSilhouetteResolver } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';

const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
const input = {
  containers: [{ id: 'root', parentId: null }],
  nodes: [
    { id: 'a', containerId: 'root', heightEnvelope: 2 },
    { id: 'b', containerId: 'root', attributes: { metric: 1 } },
  ],
  landmarks: [],
  edges: [],
};

it('compiles materials once per standalone capture and uses the captured stage mapping', async () => {
  const pack = structuredClone(Prisms);
  const channel = pack.assemblies[0]!.variants[0]!.channels![0]!;
  const builds = vi.spyOn(atlas, 'compileMaterials');
  try {
    for (const [attribute, expected] of [
      ['unused', 'b'],
      ['metric', 'a'],
    ]) {
      const peaks: (string | undefined)[] = [];
      const transport = createWorkerTransport();
      await new Promise<void>((resolve, reject) => {
        transport.run({
          input,
          version,
          worldPack: pack,
          onStart() {
            Object.assign(channel, { attribute });
          },
          onOverview: (result) => peaks.push(result.peak?.id),
          onComplete(result) {
            peaks.push(result.model.regions[0]!.peak?.id);
            resolve();
          },
          onError: (reason) => reject(new Error(reason)),
        });
      });
      transport.dispose();
      expect(peaks).toEqual([expected, expected]);
    }
    expect(builds).toHaveBeenCalledTimes(2);
  } finally {
    builds.mockRestore();
  }
});

it('remeasures each delivery and a restored snapshot with the mounted resolver', async () => {
  const pack = captureWorldPack(Prisms);
  const measure = vi.fn(getFastSilhouetteResolver(compileWorldPack(pack)));
  const published: string[] = [];
  function open(initialSnapshot?: GraphSnapshot) {
    return new Promise<GraphSnapshot>((save, reject) => {
      const opening = new Opening(
        { input, version, onSnapshot: save, ...(initialSnapshot && { initialSnapshot }) },
        {
          pack,
          silhouette: measure,
          assertCurrent: vi.fn(),
          prepare: vi.fn(),
          state: (state) => {
            if (state.stage === 'failed') {
              reject(new Error(state.reason));
            }
          },
          receive: (delivery) => {
            published.push(delivery.phase);
            opening.published(delivery.phase === 'complete' ? delivery : undefined)();
          },
          discard: vi.fn(),
          mutate: (update) => update(),
        },
      );
      opening.start();
    });
  }
  const saved = await open();
  // Production, overview validation and final validation each visit both nodes.
  expect(measure).toHaveBeenCalledTimes(input.nodes.length * 3);
  measure.mockClear();
  await open(saved);
  expect(published).toEqual(['overview', 'complete', 'complete']);
  expect(measure).toHaveBeenCalledTimes(input.nodes.length);
});
