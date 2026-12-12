import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { layoutGraph } from '../../../packages/strategl/dist/layout.mjs';
import { weights } from './fixture.mjs';
import { layout } from './layout.mjs';
import { serialize } from './pyramid.mjs';
import { verify } from './routes.mjs';

// Reuse the study's topology and boundary loads. Replace every coordinate,
// dimension, free slot and portal with one derived from the public result.
function usePlacement(g, { scene, leaves }, weighted) {
  const regions = new Map(scene.fragments.map(f => [f.logicalContainerId, f]));
  const direct = new Map(leaves.map(f => [f.logicalContainerId, f]));
  assert.equal(regions.size, g.tree.filter(f => !f.block).length);
  assert.equal(direct.size, g.tree.filter(f => f.count).length);
  assert.equal(scene.placements.length, g.n);
  assert.equal(scene.nodes.length, g.n);
  assert.equal(scene.edges.length, g.target.length);
  for (let e = 0; e < g.target.length; e++) {
    const edge = scene.edges[e];
    assert.equal(edge.id, 'e' + e);
    assert.equal(edge.directed, true);
    assert.equal(edge.source.entityId, 'n' + Math.floor(e / 3));
    assert.equal(edge.target.entityId, 'n' + g.target[e]);
    assert.equal(edge.weight, weighted ? weights[e % 3] : 0);
  }
  for (const f of g.tree) {
    const id = 'c' + (f.block ? f.parent : f).id;
    const rect = f.block ? direct.get(id) : regions.get(id);
    if (!f.block) assert.equal(rect.spatialHostId, f.parent ? 'c' + f.parent.id : id);
    f.u = rect.u;
    f.v = rect.v;
    f.w = rect.spanU;
    f.h = rect.spanV;
    f.x = f.u - (f.parent?.u ?? 0);
    f.y = f.v - (f.parent?.v ?? 0);
    if (!f.count) continue;

    const grid = direct.get(id).grid;
    const row = Math.floor(grid.occupied / grid.columns);
    const col = grid.occupied % grid.columns;
    assert.ok(row < grid.rows);
    f.free = {
      x: grid.u - f.u + 2 * (row % 2 ? grid.columns - 1 - col : col),
      y: grid.v - f.v + 2 * row,
    };
    for (let i = f.start; i < f.start + f.count; i++) {
      const p = scene.placements[i];
      assert.equal(p.entityId, 'n' + i);
      assert.equal(scene.nodes[i].id, p.entityId);
      assert.equal(scene.nodes[i].containerId, id);
      assert.equal(p.fragmentId, regions.get(id).fragmentId);
      assert.equal(p.heightEnvelope, g.z[i]);
      assert.equal(scene.nodes[i].footprint[0], g.width[i]);
      assert.equal(scene.nodes[i].footprint[1], g.height[i]);
      g.x[i] = p.u - f.u;
      g.y[i] = p.v - f.v;
    }
  }

  for (const { children } of g.tree) {
    if (!children.length) continue;
    const lane = Math.min(...children.map(a => a.x)) - .5;
    for (const a of children) {
      // The top half-unit lane of a shelf connects to the parent's left lane.
      const u = a.x + .5;
      const v = a.y - .5;
      a.path = children.length === 1 ? [.5, 0] :
        [u, a.y, u, v, lane, v, lane, lane, .5, lane, .5, 0];
    }
  }
}

function distances({ edges, length, segments }) {
  return edges ? { edges, length, mean: length / edges, segments, invalid: 0 } : null;
}

function audit(g) {
  // verify throws on the first invalid leg. Never report a partial average.
  const { local, cross, area, root, unary, blocks } = verify(g, serialize(g), true);
  const rootArea = root[0] * root[1];
  return { root, rootArea, fill: area / rootArea, unary, blocks,
    local: distances(local), cross: distances(cross) };
}

export function compare(g, input) {
  // Match the exact hierarchy and column digest printed by the study runner.
  const fixture = createHash('sha256')
    .update(JSON.stringify(g.tree.map(f => [f.parent?.id, f.count, f.block])))
    .update(g.owner).update(g.target).update(g.width).update(g.height).update(g.z).digest('hex');
  const start = performance.now();
  const placed = layoutGraph(input);
  const layoutMs = performance.now() - start;
  const shelfStart = performance.now();
  layout(g, 'shelf');
  const shelfMs = performance.now() - shelfStart;
  const shelf = audit(g);
  usePlacement(g, placed, true);
  const graph = audit(g);
  const placements = createHash('sha256').update(JSON.stringify(placed.scene.placements)).digest('hex');

  // Preserve all arcs for the distance audit, but suppress their influence
  // on placement. This warm control contributes no timing sample.
  const edges = input.edges.map(edge => ({ ...edge, weight: 0 }));
  usePlacement(g, layoutGraph({ ...input, edges }), false);
  const zeroWeight = audit(g);
  return { fixture, placements, shelfMs, layoutMs, shelf, graph, zeroWeight };
}
