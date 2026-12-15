import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createEdgeRouter, layoutGraph } from 'strategl/layout';
import { generate, weights } from '../../../docs/adr/packing/fixture.mjs';
import { layout } from '../../../docs/adr/packing/layout.mjs';
import { serialize } from '../../../docs/adr/packing/pyramid.mjs';
import { verify } from '../../../docs/adr/packing/routes.mjs';

function convert(g) {
  return {
    containers: g.tree.map(({ id, parent }) => ({
      id: 'c' + id,
      parentId: parent ? 'c' + parent.id : null,
    })),
    nodes: Array.from(g.owner, (owner, i) => ({
      id: 'n' + i,
      containerId: 'c' + owner,
      footprint: [g.width[i], g.height[i]],
      heightEnvelope: g.z[i],
    })),
    landmarks: [],
    edges: Array.from(g.target, (to, i) => ({
      id: 'e' + i,
      source: { entityId: 'n' + Math.floor(i / 3) },
      target: { entityId: 'n' + to },
      directed: true,
      weight: weights[i % 3],
    })),
  };
}

// Check the occupied sets before assigning a different ID to any unit slot.
// Only the second control may change positions, and only in a copy of the experiment.
function comparePlacement(g, scene, align) {
  const reference = align ? structuredClone(g) : g;
  let changedFragments = 0;
  let changedObjects = 0;
  assert.equal(scene.fragments.length, g.tree.length);
  assert.equal(scene.placements.length, g.n);
  for (const f of g.tree) {
    const box = scene.fragments[f.id];
    assert.equal(box.logicalContainerId, 'c' + f.id);
    assert.equal(box.spatialHostId, 'c' + (f.parent?.id ?? f.id));
    if (box.u !== f.u || box.v !== f.v || box.spanU !== f.w || box.spanV !== f.h) {
      changedFragments++;
      assert(!align, 'different primary bounds');
    }
    const slots = new Set();
    if (align) {
      for (let i = f.start; i < f.start + f.count; i++) {
        slots.add(g.x[i] + ',' + g.y[i]);
      }
    }
    for (let i = f.start; i < f.start + f.count; i++) {
      const p = scene.placements[i];
      assert.equal(p.entityId, 'n' + i);
      assert.equal(p.fragmentId, box.fragmentId);
      assert.equal(p.heightEnvelope, g.z[i]);
      assert.deepEqual(scene.nodes[i].footprint, [g.width[i], g.height[i]]);
      if (p.u !== f.u + g.x[i] || p.v !== f.v + g.y[i]) {
        changedObjects++;
      }
      if (align) {
        const x = p.u - f.u;
        const y = p.v - f.v;
        assert(slots.delete(x + ',' + y), 'different or repeated slot');
        reference.x[i] = x;
        reference.y[i] = y;
      }
    }
  }
  return { reference, changedFragments, changedObjects };
}

function measure(g, graph, placed, align) {
  const router = createEdgeRouter(placed);
  const hash = createHash('sha256');
  const local = { edges: 0, length: 0, segments: 0 };
  const cross = { ...local };
  const detours = {};
  for (const [i, edge] of graph.edges.entries()) {
    const result = router.route(edge.id);
    assert.equal(result.status, 'routed', edge.id);
    assert.deepEqual(result.edge, edge);
    assert.equal(result.route.edgeId, edge.id);
    const { points } = result.route;
    const source = Math.floor(i / 3);
    const target = g.target[i];
    for (const [node, point] of [
      [source, points[0]],
      [target, points.at(-1)],
    ]) {
      const p = placed.scene.placements[node];
      const f = g.tree[g.owner[node]];
      const u = align ? f.u + g.x[node] : p.u;
      const v = align ? f.v + g.y[node] : p.v;
      assert.deepEqual(point, { u: u + g.width[node] / 2, v });
    }
    const group = g.owner[source] === g.owner[target] ? 'local' : 'cross';
    const stats = group === 'local' ? local : cross;
    let length = 0;
    for (let j = 1; j < points.length; j++) {
      const du = Math.abs(points[j].u - points[j - 1].u);
      const dv = Math.abs(points[j].v - points[j - 1].v);
      assert((du === 0) !== (dv === 0));
      length += du + dv;
    }
    stats.edges++;
    stats.segments += points.length - 1;
    stats.length += length;
    const first = points[0];
    const last = points.at(-1);
    const direct = Math.abs(last.u - first.u) + Math.abs(last.v - first.v);
    const stretch = length / direct;
    if (stretch > (detours[group]?.stretch ?? 0)) {
      detours[group] = { id: edge.id, source, target, direct, length, stretch, points };
    }
    hash.update(JSON.stringify([edge.id, points.map(({ u, v }) => [u, v])]));
  }
  return { local, cross, detours, routes: hash.digest('hex') };
}

function compare(n, align) {
  const g = generate('balanced', n, 9);
  if (align) {
    g.width.fill(1);
    g.height.fill(1);
  }
  // Match the exact input digest in the ADR runner.
  const hash = createHash('sha256').update(
    JSON.stringify(g.tree.map((f) => [f.parent?.id, f.count, f.block])),
  );
  for (const column of [g.owner, g.target, g.width, g.height, g.z]) {
    hash.update(column);
  }
  const input = hash.digest('hex');
  const graph = convert(g);
  layout(g, 'shelf', true);
  const placed = layoutGraph(graph);
  const { reference, changedFragments, changedObjects } = comparePlacement(g, placed.scene, align);
  const packed = serialize(reference);
  const { local, cross } = verify(reference, packed, true);
  const measured = measure(reference, graph, placed, align);
  assert.deepEqual(measure(reference, graph, layoutGraph(graph), align), measured);
  assert.equal(measured.local.edges, local.edges);
  assert.equal(measured.cross.edges, cross.edges);
  console.log(
    JSON.stringify({
      n,
      align,
      input,
      changedFragments,
      changedObjects,
      reference: { local, cross, bytes: packed.buffer.byteLength },
      measured,
    }),
  );
}

compare(10_000, false);
compare(1_024, true);
