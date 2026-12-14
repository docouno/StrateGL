import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

function hiddenProbe(placements, nodes, root, winner) {
  if (placements.length < 2) {
    return null;
  }
  // Aim across the root from the peak, away from the outer edges of the fitted view.
  const targetU = root.u + root.spanU * (winner.u < root.u + root.spanU / 2 ? 0.75 : 0.25);
  const targetV = root.v + root.spanV * (winner.v < root.v + root.spanV / 2 ? 0.75 : 0.25);
  let nearest = Infinity;
  let probe = null;
  for (const [rank, placement] of placements.entries()) {
    if (rank === winner.rank) {
      continue;
    }
    const { id, footprint } = nodes[rank];
    const u = placement.u + footprint[0] / 2;
    const v = placement.v + footprint[1] / 2;
    const distance = (u - targetU) ** 2 + (v - targetV) ** 2;
    if (distance < nearest) {
      nearest = distance;
      probe = { id, u, v };
    }
  }
  return probe;
}

// Build the oracle in Node from final public placements. Do not feed any part
// of it into the browser's layout, promotion, summary or picking code.
export function reference({ scene }, world) {
  const { fragments, nodes, placements } = scene;
  const root = fragments[0];
  const owners = new Map(fragments.map((fragment, i) => [fragment.fragmentId, i]));
  const containers = new Map(fragments.map((fragment, i) => [fragment.logicalContainerId, i]));
  const ceilings = fragments.map(() => 0);
  const far = nodes.length > 256 || root.spanU > 128 || root.spanV > 128;
  const step = far ? Math.max(8, Math.ceil(Math.max(root.spanU, root.spanV) / 16)) : 8;
  const cells = new Map();
  const positions = [];
  let winner;
  let area = 0;
  function cell(x, y) {
    const u = Math.floor(x / step) * step;
    const v = Math.floor(y / step) * step;
    const key = u + ':' + v;
    if (!cells.has(key)) {
      cells.set(key, { u, v, occupied: 0, rows: [], intersections: [] });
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
    const row = { x, y, w, h, rank, height, heightEnvelope };
    if (far) {
      const startX = Math.floor(x / step);
      const endX = Math.floor((x + w - 1) / step);
      const startY = Math.floor(y / step);
      const endY = Math.floor((y + h - 1) / step);
      for (let cy = startY; cy <= endY; cy++) {
        for (let cx = startX; cx <= endX; cx++) {
          const entry = cell(cx * step, cy * step);
          const ow = Math.min(x + w, entry.u + step) - Math.max(x, entry.u);
          const oh = Math.min(y + h, entry.v + step) - Math.max(y, entry.v);
          entry.occupied += ow * oh;
          entry.intersections.push(row);
        }
      }
    } else {
      // The fixtures have exact integer footprints. Enumerate the unit squares
      // even for a site crossing the grid and count its centre only once.
      for (let i = x; i < x + w; i++) {
        for (let j = y; j < y + h; j++) {
          cell(i, j).occupied++;
        }
      }
    }
    cell(x + w / 2, y + h / 2).rows.push(row);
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
  const approx = (value) => (far && value ? Number(value.toPrecision(12)) : value);
  let sum = 0;
  let supports = far && winner ? 1 : 0;
  const membership = [];
  const grid = [...cells.values()]
    .sort((a, b) => a.v - b.v || a.u - b.u)
    .map(({ u, v, occupied, rows, intersections }) => {
      const w = Math.min(step, root.spanU - u);
      const h = Math.min(step, root.spanV - v);
      const heights = rows.map((row) => row.height).sort((a, b) => a - b);
      const total = heights.reduce((a, b) => a + b, 0);
      const maxHeight = heights.length ? heights.at(-1) : 0;
      sum += total;
      // Placements are in source order. Record the ranks before sorting by slot.
      membership.push([u, v, rows.map((row) => row.rank)]);
      if (far) {
        const residualCenters = rows.filter((row) => row.rank !== winner.rank);
        const residualIntersections = intersections.filter((row) => row.rank !== winner.rank);
        const votes = residualCenters.length ? residualCenters : residualIntersections;
        const blockHeight = votes.length
          ? votes
              .map((row) => row.height)
              .sort((a, b) => a - b)
              .reduce((a, b) => a + b, 0) / votes.length
          : 0;
        const cellBounds = [
          root.u + u,
          root.v + v,
          0,
          root.u + u + w,
          root.v + v + h,
          Math.max(0, ...intersections.map((row) => row.heightEnvelope)),
        ];
        const slots = [];
        if (residualIntersections.length) {
          const x0 = Math.max(u, Math.min(...residualIntersections.map((r) => r.x)));
          const y0 = Math.max(v, Math.min(...residualIntersections.map((r) => r.y)));
          const x1 = Math.min(u + w, Math.max(...residualIntersections.map((r) => r.x + r.w)));
          const y1 = Math.min(v + h, Math.max(...residualIntersections.map((r) => r.y + r.h)));
          const rect = (rx0, ry0, rx1, ry1) => {
            if (rx0 < rx1 && ry0 < ry1) {
              slots.push([rx0, ry0, rx1 - rx0, ry1 - ry0]);
            }
          };
          const wx = winner.u - root.u;
          const wy = winner.v - root.v;
          if (wx < x1 && wx + winner.spanU > x0 && wy < y1 && wy + winner.spanV > y0) {
            const top = Math.max(y0, wy);
            const end = Math.min(y1, wy + winner.spanV);
            rect(x0, y0, x1, top);
            rect(x0, end, x1, y1);
            rect(x0, top, wx, end);
            rect(wx + winner.spanU, top, x1, end);
          } else {
            rect(x0, y0, x1, y1);
          }
        }
        supports += slots.length;
        return [
          true,
          u,
          v,
          w,
          h,
          occupied,
          occupied / (w * h),
          rows.length,
          approx(total),
          approx(rows.length ? total / rows.length : 0),
          maxHeight,
          residualIntersections.length,
          approx(blockHeight),
          -1,
          cellBounds,
          slots,
        ];
      }
      const residual = rows
        .filter((row) => row.rank !== winner.rank)
        .map((row) => row.height)
        .sort((a, b) => a - b);
      const cellBounds = [
        root.u + Math.min(u, ...rows.map((row) => row.x)),
        root.v + Math.min(v, ...rows.map((row) => row.y)),
        0,
        root.u + Math.max(u + w, ...rows.map((row) => row.x + row.w)),
        root.v + Math.max(v + h, ...rows.map((row) => row.y + row.h)),
        Math.max(0, ...rows.map((row) => row.heightEnvelope)),
      ];
      rows.sort((a, b) => a.y - b.y || a.x - b.x);
      supports += rows.length;
      return [
        false,
        u,
        v,
        w,
        h,
        occupied,
        occupied / (w * h),
        rows.length,
        total,
        rows.length ? total / rows.length : 0,
        maxHeight,
        residual.length,
        residual.length ? residual.reduce((a, b) => a + b, 0) / residual.length : 0,
        rows.findIndex((row) => row.rank === winner.rank),
        cellBounds,
        rows.map((row) => [row.x, row.y, row.w, row.h]),
      ];
    });
  const sha = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
  return {
    hiddenProbe: hiddenProbe(placements, nodes, root, winner),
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
      sum: approx(sum),
      mean: approx(sum / nodes.length),
      winner,
      cells: grid.length,
      supports,
      grid: sha(grid),
      membership: sha(membership),
    },
  };
}
