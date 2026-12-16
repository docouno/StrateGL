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

// Stage parts and the ID index together. Publish only after the build succeeds.
const parts = new Map();
const locations = new Map();
const root = buildLayoutPyramid(
  graph,
  { limits, version, onLocation: (id, terminal) => locations.set(id, terminal) },
  (ref, bytes) => parts.set(ref.partId, { ref, bytes }),
);
const versionBytes = Object.values(root.version).reduce((n, key) => n + 4 + 2 * key.length, 0);
const source = {
  root,
  async loadPart(ref, signal) {
    signal.throwIfAborted();
    const stored = parts.get(ref.partId);
    assert.deepEqual(ref, stored.ref);
    assert.ok(ref.byteLength <= limits.maxBytes && ref.recordCount <= limits.maxRecords);
    return stored.bytes.slice(0);
  },
  async locate(id, signal) {
    signal.throwIfAborted();
    const idBytes = 4 + 2 * id.length;
    assert.ok(idBytes <= limits.maxBytes);
    const terminal = locations.get(id);
    if (terminal === undefined) {
      return null;
    }
    assert.ok(idBytes + versionBytes + 4 <= limits.maxBytes && limits.maxRecords >= 7);
    return { version: root.version, id, terminal };
  },
};

const { signal } = new AbortController();
const packet = await source.loadPart(root, signal);
const overview = openPyramidPart(packet, { kind: 'root', ref: root }, limits);
assert.equal(packet.byteLength, 0);
assert.equal(overview.summary.count, graph.nodes.length);
const world = compileWorldPack(Prisms);
assert.equal(await source.locate('missing', signal), null);
for (const id of ['n1', 'n13']) {
  const { terminal } = await source.locate(id, signal);
  const entry = overview.children.find(
    (child) => child.firstTerminal <= terminal && terminal < child.endTerminal,
  );
  assert.notEqual(entry.summary.peak.id, id);
  const part = openPyramidPart(
    await source.loadPart(entry.ref, signal),
    { kind: 'child', entry },
    limits,
  );
  const camera = createViewportCamera({ mode: 'plan', widthCss: 800, heightCss: 600 });
  camera.fitBounds(part.summary.bounds, { durationMs: 0 });
  const row = part.objects.find((object) => object.id === id);
  const { x, y } = camera.project(row.u + 0.5, row.v + 0.5, 0, { x: 0, y: 0 });
  const hit = pick({ part, world, camera, xCss: x, yCss: y });
  assert.equal(hit.id, row.id);
  console.log({ owner: part.summary.id, bytes: part.ref.byteLength, object: hit.id });
}
