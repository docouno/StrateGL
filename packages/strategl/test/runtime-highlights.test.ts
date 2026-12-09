import { expect, test } from 'vitest';
import {
  createInteractionController,
  subscribeHighlightChanges,
} from '../src/interaction/controller.js';
import { openSnapshot, packScene } from '../src/layout.js';
import type { RenderOverlay } from '../src/render/backend.js';
import { createHighlights } from '../src/runtime/highlights.js';
import { compileWorldPack, Prisms } from '../src/index.js';
import { sampleScene } from './scene-fixture.js';

function editHighlightedEntity(count: number) {
  const scene = sampleScene();
  const snapshot = packScene({
    ...scene,
    nodes: Array.from({ length: count }, (_, i) => ({ id: 'node-' + i, containerId: 'root' })),
    landmarks: [],
    routes: [],
    edges: [],
    placements: Array.from({ length: count }, (_, i) => ({
      entityId: 'node-' + i,
      fragmentId: 'ground',
      u: 0,
      v: 0,
      baseZ: 0,
      heightEnvelope: 1,
    })),
  });
  const controller = createInteractionController({
    snapshot,
    defaultSelection: snapshot.nodes.map(({ id }) => id),
  });
  const writes: [string, RenderOverlay][] = [];
  const highlights = createHighlights(
    {
      setChunk() {},
      setOverlay(id, overlay) {
        writes.push([id, overlay!]);
      },
    },
    snapshot,
    compileWorldPack(Prisms),
    'scene/',
    {},
  );
  highlights.sync(controller.getHighlights());
  const indices = [
    ...new Set(snapshot.chunks.flatMap((chunk, index) => (chunk.nodes.u.length ? [index] : []))),
  ];
  expect(indices).toHaveLength(1);
  const handle = openSnapshot(snapshot);
  const id = 'node-16';
  writes.length = 0;
  handle.patchAttribute(id, 'lit', true);
  highlights.patch(id);
  expect(writes).toEqual([]);
  handle.patchAttribute(id, 'metric', 1);
  highlights.patch(id);
  expect(writes.every(([, overlay]) => overlay.dynamic === true)).toBe(true);
  expect(writes).toHaveLength(2);
  const changedIterations = writes.map(([page, { polylines }]) => [
    page,
    polylines[0]!.segments.length,
  ]);

  const unsubscribe = subscribeHighlightChanges(controller, (changes) => {
    if (!changes) {
      throw new Error('Expected addressed highlight changes');
    }
    highlights.apply(changes);
  });
  writes.length = 0;
  controller.setFocus(id);
  expect(writes).toHaveLength(6);
  expect(writes.filter(([, overlay]) => overlay.polylines[0]!.dash !== undefined)).toHaveLength(3);
  unsubscribe();
  return changedIterations;
}

test('publishes the same addressed contour pages for one stage edit in a small or large selection', () => {
  const small = editHighlightedEntity(64);
  const large = editHighlightedEntity(5000);
  expect(large).toEqual(small);
});
