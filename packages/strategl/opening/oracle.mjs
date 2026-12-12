import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Build the oracle in Node from final public placements. Do not feed any part
// of it into the browser's layout, promotion, summary or picking code.
export function reference({ scene }, world) {
  const { fragments, nodes, placements } = scene;
  const root = fragments[0];
  const owners = new Map(fragments.map((fragment, i) => [fragment.fragmentId, i]));
  const containers = new Map(fragments.map((fragment, i) => [fragment.logicalContainerId, i]));
  const ceilings = fragments.map(() => 0);
  const cells = new Map();
  const positions = [];
  let winner;
  let area = 0;
  function cell(x, y) {
    const u = Math.floor(x / 8) * 8;
    const v = Math.floor(y / 8) * 8;
    const key = u + ':' + v;
    if (!cells.has(key)) {
      cells.set(key, { u, v, occupied: 0, rows: [] });
    }
    return cells.get(key);
  }

  for (const [rank, placement] of placements.entries()) {
    const { id, containerId, footprint, attributes } = nodes[rank];
    const { u, v, fragmentId, heightEnvelope } = placement;
    const [w, h] = footprint;
    assert.equal(id, placement.entityId);
    const fragmentIndex = owners.get(fragmentId);
    const { silhouette } = world.resolve({
      source: { type: 'node', footprint, heightEnvelope },
      attributes,
      view: { mode: 'isometric' },
      detail: 'coarse',
    });
    const height = Math.max(...silhouette.boxes.map((box) => box.max[2]));
    positions.push([id, containerId, fragmentId, fragmentIndex, u, v, w, h, heightEnvelope]);
    ceilings[fragmentIndex] = Math.max(ceilings[fragmentIndex], heightEnvelope);
    if (!winner || height > winner.height || (height === winner.height && id < winner.id)) {
      winner = {
        rank,
        id,
        containerId,
        fragmentId,
        fragmentIndex,
        u,
        v,
        spanU: w,
        spanV: h,
        height,
        heightEnvelope,
      };
    }
    const x = u - root.u;
    const y = v - root.v;
    // The fixtures have exact integer footprints. Enumerate the unit squares
    // even for a site crossing the grid and count its centre only once.
    for (let i = x; i < x + w; i++) {
      for (let j = y; j < y + h; j++) {
        cell(i, j).occupied++;
      }
    }
    cell(x + w / 2, y + h / 2).rows.push({ x, y, w, h, rank, height, heightEnvelope });
    area += w * h;
  }

  // The fixtures have no ports. Propagate direct object envelopes to their
  // ancestors, including empty primaries and mixed direct/child ownership.
  for (let i = fragments.length - 1; i > 0; i--) {
    const parent = containers.get(fragments[i].spatialHostId);
    assert.ok(parent < i);
    ceilings[parent] = Math.max(ceilings[parent], ceilings[i]);
  }
  const bounds = fragments.map(({ u, v, spanU, spanV }, i) => [
    u,
    v,
    0,
    u + spanU,
    v + spanV,
    ceilings[i],
  ]);
  let sum = 0;
  const membership = [];
  const grid = [...cells.values()]
    .sort((a, b) => a.v - b.v || a.u - b.u)
    .map(({ u, v, occupied, rows }) => {
      const w = Math.min(8, root.spanU - u);
      const h = Math.min(8, root.spanV - v);
      const heights = rows.map((row) => row.height).sort((a, b) => a - b);
      const total = heights.reduce((a, b) => a + b, 0);
      sum += total;
      const residual = rows
        .filter((row) => row.rank !== winner.rank)
        .map((row) => row.height)
        .sort((a, b) => a - b);
      const bounds = [
        root.u + Math.min(u, ...rows.map((row) => row.x)),
        root.v + Math.min(v, ...rows.map((row) => row.y)),
        0,
        root.u + Math.max(u + w, ...rows.map((row) => row.x + row.w)),
        root.v + Math.max(v + h, ...rows.map((row) => row.y + row.h)),
        Math.max(0, ...rows.map((row) => row.heightEnvelope)),
      ];
      // Placements are in source order. Record the ranks before sorting by slot.
      membership.push([u, v, rows.map((row) => row.rank)]);
      rows.sort((a, b) => a.y - b.y || a.x - b.x);
      return [
        u,
        v,
        w,
        h,
        occupied,
        occupied / (w * h),
        rows.length,
        total,
        total / (rows.length || 1),
        residual.length,
        residual.reduce((a, b) => a + b, 0) / (residual.length || 1),
        rows.findIndex((row) => row.rank === winner.rank),
        bounds,
        rows.map((row) => [row.x, row.y, row.w, row.h]),
      ];
    });
  const sha = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
  return {
    positions: sha(positions),
    primaries: sha(
      fragments.map((f) => [
        f.fragmentId,
        f.logicalContainerId,
        f.spatialHostId,
        f.role,
        f.u,
        f.v,
        f.spanU,
        f.spanV,
      ]),
    ),
    primaryBounds: sha(bounds),
    root: {
      id: root.logicalContainerId,
      fragmentId: root.fragmentId,
      bounds: bounds[0],
      count: nodes.length,
      area,
      density: area / (root.spanU * root.spanV),
      sum,
      mean: sum / nodes.length,
      winner,
      cells: grid.length,
      grid: sha(grid),
      membership: sha(membership),
    },
  };
}
