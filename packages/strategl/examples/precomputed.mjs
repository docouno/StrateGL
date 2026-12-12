import assert from 'node:assert/strict';
import { compileWorldPack, createViewportCamera, pick, Prisms } from 'strategl';
import { buildLayoutPyramid, openPyramidPart } from 'strategl/layout';

const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const version = { source: 'demo', view: 'prisms', data: '1', access: 'public', layout: 'grid' };
const graph = {
  containers: [
    { id: 'R', parentId: null },
    { id: 'A', parentId: 'R' },
    { id: 'B', parentId: 'R' },
  ],
  nodes: Array.from({ length: 36 }, (_, i) => ({
    id: 'n' + i,
    containerId: i < 12 ? 'A' : 'B',
    attributes: { metric: Number(i === 0 || i === 12) },
  })),
  landmarks: [],
  edges: [],
};

// A store for a single authorized version. Publish only after the build succeeds.
const store = new Map();
const root = buildLayoutPyramid(graph, { limits, version }, (ref, bytes) => {
  store.set(ref.partId, bytes);
});
const source = {
  root,
  async loadChildren(ref, signal) {
    signal.throwIfAborted();
    assert.deepEqual(ref.version, version);
    const original = store.get(ref.partId);
    assert.equal(original.byteLength, ref.byteLength);
    assert.ok(ref.byteLength <= limits.maxBytes && ref.recordCount <= limits.maxRecords);
    return original.slice(0);
  },
};

const { signal } = new AbortController();
const packet = await source.loadChildren(root, signal);
const overview = openPyramidPart(packet, { kind: 'root', ref: root }, limits);
assert.equal(packet.byteLength, 0);
assert.equal(overview.summary.count, graph.nodes.length);
const world = compileWorldPack(Prisms);
for (const entry of overview.children) {
  const part = openPyramidPart(
    await source.loadChildren(entry.ref, signal),
    { kind: 'child', entry },
    limits,
  );
  const camera = createViewportCamera({ mode: 'plan', widthCss: 800, heightCss: 600 });
  camera.fitBounds(part.summary.bounds, { durationMs: 0 });
  const row = part.objects.find(({ id }) => id !== entry.summary.peak.id);
  const { x, y } = camera.project(row.u + 0.5, row.v + 0.5, 0, { x: 0, y: 0 });
  const hit = pick({ part, world, camera, xCss: x, yCss: y });
  assert.equal(hit.id, row.id);
  console.log({ owner: part.summary.id, bytes: part.ref.byteLength, object: hit.id });
}
