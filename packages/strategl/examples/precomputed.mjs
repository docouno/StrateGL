import assert from 'node:assert/strict';
import { compileWorldPack, createViewportCamera, pick, Prisms } from 'strategl';
import {
  buildLayoutPyramid,
  openPyramidPart,
  pyramidEdgeHeaderCost,
  pyramidEdgeRowCost,
  pyramidEdgeReplyCost,
} from 'strategl/layout';

const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const version = { source: 'demo', view: 'prisms', data: '2', access: 'public', layout: 'grid-2' };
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
  edges: [13, 14].map((n) => ({
    id: 'e' + n,
    source: { entityId: 'n1' },
    target: { entityId: 'n' + n },
    directed: true,
  })),
};

// Stage parts and the ID index together. Publish only after the build succeeds.
const parts = new Map();
const locations = new Map();
const root = buildLayoutPyramid(
  graph,
  {
    limits,
    version,
    labelFor(id, kind) {
      if (kind === 'container' && id === 'B') {
        return { text: 'North', priority: 1 };
      }
      if (id === 'n13') {
        return { text: 'Beacon', priority: 2 };
      }
      if (id === 'n14') {
        return { text: 'Gate 14', priority: 3 };
      }
    },
    onLocation: (id, terminal) => locations.set(id, terminal),
  },
  (ref, bytes) => parts.set(ref.partId, { ref, bytes }),
);
// Keep row sizes next to the index so even an oversized row need not be read.
const edges = new Map();
const adjacent = new Map();
for (const { id, source, target, directed } of graph.edges) {
  const end = (ref) => ({ ...ref, terminal: locations.get(ref.entityId) });
  const edge = { id, source: end(source), target: end(target), directed };
  const entry = { edge, cost: pyramidEdgeRowCost(edge) };
  edges.set(id, entry);
  for (const owner of new Set([source.entityId, target.entityId])) {
    if (!adjacent.has(owner)) {
      adjacent.set(owner, []);
    }
    adjacent.get(owner).push(entry);
  }
}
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
  async loadEntityEdges({ limits, ...key }, signal) {
    signal.throwIfAborted();
    assert.deepEqual(key.version, root.version);
    const fits = ({ bytes, records }) => bytes <= limits.maxBytes && records <= limits.maxRecords;
    const base = pyramidEdgeHeaderCost(key);
    assert.ok(fits(base));
    const budget = { ...key, status: 'budget' };
    if (key.kind === 'edge') {
      const row = edges.get(key.edgeId);
      if (!row) {
        return { ...key, status: 'missing' };
      }
      if (!fits({ bytes: base.bytes + row.cost.bytes, records: base.records + row.cost.records })) {
        return budget;
      }
      return { ...key, status: 'found', edge: row.edge };
    }
    const rows = adjacent.get(key.entityId) ?? [];
    let i = Number(key.cursor);
    assert.ok(
      key.cursor === null ||
        (Number.isSafeInteger(i) && i > 0 && i < rows.length && String(i) === key.cursor),
    );
    const page = [];
    let bytes = 0;
    let records = 0;
    while (i < rows.length) {
      const row = rows[i];
      const next = i + 1 === rows.length ? null : String(i + 1);
      const header = pyramidEdgeHeaderCost(key, next);
      if (
        !fits({
          bytes: header.bytes + bytes + row.cost.bytes,
          records: header.records + records + row.cost.records,
        })
      ) {
        if (!page.length) {
          return budget;
        }
        return { ...key, status: 'page', edges: page, complete: false, nextCursor: String(i) };
      }
      bytes += row.cost.bytes;
      records += row.cost.records;
      page.push(row.edge);
      i++;
    }
    return { ...key, status: 'page', edges: page, complete: true, nextCursor: null };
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
const found = await source.loadEntityEdges(
  { kind: 'edge', version, edgeId: 'e14', limits },
  signal,
);
assert.equal(found.edge.target.terminal, locations.get('n14'));
const key = { kind: 'adjacent', version, entityId: 'n1', cursor: null };
const first = await source.loadEntityEdges(
  { ...key, limits: { ...limits, maxRecords: 10 } },
  signal,
);
assert.equal(first.complete, false);
assert.equal(pyramidEdgeReplyCost(first).records, 10);
const last = await source.loadEntityEdges({ ...key, cursor: first.nextCursor, limits }, signal);
assert.equal(last.complete, true);
assert.deepEqual(last.edges, [found.edge]);
const packet = await source.loadPart(root, signal);
const overview = openPyramidPart(packet, { kind: 'root', ref: root }, limits);
assert.equal(packet.byteLength, 0);
assert.equal(overview.summary.count, graph.nodes.length);
assert.deepEqual(overview.labels, [{ kind: 'container', id: 'B', text: 'North', priority: 1 }]);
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
  assert.deepEqual(
    part.labels.map((label) => label.text),
    part.summary.id === 'B' ? ['Beacon', 'Gate 14'] : [],
  );
  camera.fitBounds(part.summary.bounds, { durationMs: 0 });
  const row = part.objects.find((object) => object.id === id);
  const { x, y } = camera.project(row.u + 0.5, row.v + 0.5, 0, { x: 0, y: 0 });
  const hit = pick({ part, world, camera, xCss: x, yCss: y });
  assert.equal(hit.id, row.id);
  console.log({ owner: part.summary.id, bytes: part.ref.byteLength, object: hit.id });
}
