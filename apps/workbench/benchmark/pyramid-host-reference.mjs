import assert from 'node:assert/strict';
import { compileWorldPack, createViewportCamera, pick, Prisms } from 'strategl';

const world = compileWorldPack(Prisms);

function close(value, expected, count) {
  // Compare distinct summation orders, allowing for each addition and the final division.
  if (Math.abs(value - expected) <= Math.abs(expected) * (count + 2) * Number.EPSILON) {
    return;
  }
  throw new Error(`Expected ${expected}, got ${value} (${count} terms)`);
}

function verifyPassages(fragments, portals) {
  const rows = new Map();
  for (const fragment of fragments.slice(1)) {
    const id = fragment.spatialHostId;
    if (!rows.has(id)) {
      rows.set(id, []);
    }
    rows.get(id).push(fragment);
  }
  // Sorting siblings makes this check O(n log n) for the million-child case.
  // Empty lanes above each shelf and before its leftmost rectangle guarantee
  // clearance for all three segments, including the route down the left inset.
  for (const parent of fragments) {
    const children = rows.get(parent.logicalContainerId);
    if (!children) {
      continue;
    }
    children.sort((a, b) => a.v - b.v || a.u - b.u);
    let top = -1;
    let right;
    let bottom = 0;
    for (const child of children) {
      const u = child.u - parent.u;
      const v = child.v - parent.v;
      if (v !== top) {
        assert(v > bottom, 'Blocked horizontal lane');
        right = 0;
        top = v;
      }
      assert(u > right, 'Blocked vertical lane');
      right = u + child.spanU;
      bottom = Math.max(bottom, v + child.spanV);
      assert(right < parent.spanU && bottom < parent.spanV, 'Missing inset');
      const { parentId, points } = portals.get(child.fragmentId);
      assert.equal(parentId, parent.fragmentId);
      assert.equal(points.length, 4);
      assert(points[0].u === u + 0.5 && points[0].v === v);
      assert(points[1].u === u + 0.5 && points[1].v === v - 0.5);
      assert(points[2].u === 0.5 && points[2].v === v - 0.5);
      assert(points[3].u === 0.5 && points[3].v === 0);
    }
  }
}

function inside(a, b) {
  return (
    a.minU >= b.minU &&
    a.minV >= b.minV &&
    a.maxU <= b.maxU &&
    a.maxV <= b.maxV &&
    a.minZ >= b.minZ &&
    a.maxHeightZ <= b.maxHeightZ
  );
}

// The benchmark fixtures have nodes only and a small set of Prisms sizes and metrics.
function resolveHeights(nodes) {
  const cache = new Map();
  return Float64Array.from(nodes, ({ footprint = [1, 1], heightEnvelope = 1, attributes }) => {
    const key = [footprint, heightEnvelope, attributes?.metric].join('/');
    if (!cache.has(key)) {
      const { silhouette } = world.resolve({
        source: { type: 'node', footprint, heightEnvelope },
        attributes,
        detail: 'coarse',
        view: { mode: 'isometric' },
      });
      cache.set(key, silhouette.boxes[0].max[2]);
    }
    return cache.get(key);
  });
}

// Independently intersect original placements with the displayed cells. A center
// contributes one vote even when its footprint crosses a cell or part boundary.
function checkCells(summary, placements, nodes, heights, order, begin, end) {
  const { bounds, fragment, cells, peak } = summary;
  assert(cells.length > 0 && cells.length <= 256);
  const far = cells[0].far;
  const u = far ? bounds.minU : fragment.u;
  const v = far ? bounds.minV : fragment.v;
  const spanU = far ? bounds.maxU - u : fragment.spanU;
  const spanV = far ? bounds.maxV - v : fragment.spanV;
  const step = far ? Math.max(8, Math.ceil(Math.max(spanU, spanV) / 16)) : 8;
  const columns = Math.ceil(spanU / step);
  const grid = new Map();
  for (const cell of cells) {
    const x = cell.u + fragment.u - u;
    const y = cell.v + fragment.v - v;
    assert(cell.far === far && x % step === 0 && y % step === 0);
    assert(cell.spanU === Math.min(step, spanU - x) && cell.spanV === Math.min(step, spanV - y));
    grid.set((y / step) * columns + x / step, {
      cell,
      area: 0,
      count: 0,
      sum: 0,
      max: 0,
      centers: 0,
      centerSum: 0,
      contacts: 0,
      contactSum: 0,
    });
  }
  assert.equal(grid.size, cells.length);
  for (let i = begin; i < end; i++) {
    const rank = order[i];
    const p = placements[rank];
    const footprint = nodes[rank].footprint;
    const w = footprint?.[0] ?? 1;
    const h = footprint?.[1] ?? 1;
    const x = p.u - u;
    const y = p.v - v;
    const z = heights[rank];
    const center = grid.get(
      Math.floor((y + h / 2) / step) * columns + Math.floor((x + w / 2) / step),
    );
    center.count++;
    center.sum += z;
    center.max = Math.max(center.max, z);
    if (rank !== peak.rank) {
      center.centers++;
      center.centerSum += z;
    }
    for (let j = Math.floor(y / step); j * step < y + h; j++) {
      for (let k = Math.floor(x / step); k * step < x + w; k++) {
        const c = grid.get(j * columns + k);
        c.area +=
          (Math.min(x + w, (k + 1) * step) - Math.max(x, k * step)) *
          (Math.min(y + h, (j + 1) * step) - Math.max(y, j * step));
        if (rank !== peak.rank) {
          c.contacts++;
          c.contactSum += z;
        }
      }
    }
  }
  for (const {
    cell,
    count,
    sum,
    max,
    area,
    centers,
    centerSum,
    contacts,
    contactSum,
  } of grid.values()) {
    assert.equal(cell.count, count);
    assert.equal(cell.occupiedArea, area);
    assert.equal(cell.density, area / (cell.spanU * cell.spanV));
    assert.equal(cell.maxHeight, max);
    close(cell.heightSum, sum, count);
    close(cell.meanHeight, count ? sum / count : 0, count);
    const blocks = far && !centers ? contacts : centers;
    close(cell.blockHeight, blocks ? (centers ? centerSum : contactSum) / blocks : 0, blocks);
  }
}

function verifyPick(part, { id, u, v, z }) {
  for (const mode of ['plan', 'isometric']) {
    const camera = createViewportCamera({ mode, widthCss: 1280, heightCss: 720 });
    camera.fitBounds(part.summary.bounds, { durationMs: 0 });
    const { x, y } = camera.project(u, v, mode === 'plan' ? 0 : z, {});
    assert(x >= 0 && y >= 0 && x < 1280 && y < 720);
    const hit = pick({ part, camera, world, xCss: x, yCss: y });
    assert.equal(hit.id, id, `${mode} pick in part ${part.ref.partId}`);
    assert.equal(hit.partId, part.ref.partId);
  }
}

export function reference({ scene, leaves, portalLinks }) {
  const { fragments, placements } = scene;
  const byId = new Map();
  const leafById = new Map();
  const portals = new Map();
  for (const fragment of fragments) {
    byId.set(fragment.logicalContainerId, fragment);
  }
  for (const leaf of leaves) {
    leafById.set(leaf.logicalContainerId, leaf);
  }
  for (const link of portalLinks) {
    portals.set(link.childId, link);
  }
  assert.equal(portals.size, fragments.length - 1);
  verifyPassages(fragments, portals);

  return function audit(root, readChild, nodes, partCount, changed, onPart) {
    const heights = resolveHeights(nodes);
    const seen = new Uint8Array(nodes.length);
    const seenParts = new Uint8Array(partCount);
    const primary = new Set();
    const order = new Uint32Array(nodes.length);
    let emitted = 0;
    let terminals = 0;
    let count = 0;

    function point(rank) {
      const { id, footprint = [1, 1] } = nodes[rank];
      const { u, v } = placements[rank];
      return { id, u: u + footprint[0] / 2, v: v + footprint[1] / 2, z: heights[rank] };
    }

    function verifyObject(row) {
      const { rank } = row;
      const expected = nodes[rank];
      const p = placements[rank];
      const owner = byId.get(expected.containerId);
      assert(
        row.id === expected.id && row.id === p.entityId && row.containerId === expected.containerId,
      );
      assert(
        row.fragmentId === p.fragmentId && row.origin.u === owner.u && row.origin.v === owner.v,
      );
      assert(row.u === p.u && row.v === p.v && row.heightEnvelope === p.heightEnvelope);
      assert(
        row.spanU === (expected.footprint?.[0] ?? 1) &&
          row.spanV === (expected.footprint?.[1] ?? 1),
      );
      assert.equal(row.height, heights[rank]);
      assert.equal(row.attributes.metric, expected.attributes?.metric);
    }

    function visit(part, depth) {
      const { ref, summary, children, objects, firstTerminal, endTerminal } = part;
      const { bounds, kind, fragment, id } = summary;
      assert.equal(seenParts[ref.partId], 0);
      seenParts[ref.partId] = 1;
      onPart?.(part, depth);
      count++;
      assert.equal(firstTerminal, terminals);
      const local = byId.get(id);
      assert(
        fragment.u === local.u &&
          fragment.v === local.v &&
          fragment.fragmentId === local.fragmentId,
      );
      assert(fragment.spanU === local.spanU && fragment.spanV === local.spanV);
      if (kind === 'primary') {
        assert(!primary.has(id));
        primary.add(id);
        const parent = depth ? byId.get(local.spatialHostId) : null;
        assert.equal(summary.parentId, parent?.logicalContainerId ?? null);
        assert.equal(summary.parentOrigin?.u, parent?.u);
        assert.equal(summary.parentOrigin?.v, parent?.v);
        assert.deepEqual(summary.portalLink, portals.get(local.fragmentId) ?? null);
        assert.deepEqual(summary.leaf, leafById.get(id) ?? null);
      }

      const begin = emitted;
      if (children.length) {
        assert(objects.length === 0 && children.length <= 9);
        for (const child of children) {
          assert.equal(child.parentPartId, ref.partId);
          assert(inside(child.summary.bounds, bounds));
          visit(readChild(child), depth + 1);
        }
      } else {
        terminals++;
        assert(objects.length <= 256);
        for (const row of objects) {
          verifyObject(row);
          assert.equal(seen[row.rank], 0);
          seen[row.rank] = 1;
          order[emitted++] = row.rank;
        }
      }
      assert.equal(endTerminal, terminals);
      const n = emitted - begin;
      assert.equal(summary.count, n);
      let winner = order[begin];
      let area = 0;
      let sum = 0;
      let correction = 0;
      for (let i = begin; i < emitted; i++) {
        const rank = order[i];
        const node = nodes[rank];
        const p = placements[rank];
        const w = node.footprint?.[0] ?? 1;
        const h = node.footprint?.[1] ?? 1;
        assert(
          p.u >= bounds.minU &&
            p.v >= bounds.minV &&
            p.u + w <= bounds.maxU &&
            p.v + h <= bounds.maxV &&
            p.heightEnvelope <= bounds.maxHeightZ,
        );
        area += w * h;
        const z = heights[rank];
        const next = sum + (z - correction);
        correction = next - sum - (z - correction);
        sum = next;
        if (z > heights[winner] || (z === heights[winner] && node.id < nodes[winner].id)) {
          winner = rank;
        }
      }
      assert.equal(summary.occupiedArea, area);
      assert.equal(
        summary.density,
        area / ((bounds.maxU - bounds.minU) * (bounds.maxV - bounds.minV)),
      );
      close(summary.heightSum, sum, n);
      close(summary.meanHeight, sum / n, n);
      assert.equal(summary.peak.rank, winner);
      verifyObject(summary.peak);
      if (depth <= 1) {
        checkCells(summary, placements, nodes, heights, order, begin, emitted);
      }
    }

    const overview = ({ summary: { id, kind, bounds, extent, peak } }) => ({
      id,
      kind,
      bounds,
      extent,
      peak: point(peak.rank),
    });
    const small = nodes.length === 36 && byId.has('A1');
    const click = point(small ? (changed ? 9 : 0) : root.summary.peak.rank);
    const ground = small ? { id: 'A', u: 7.5, v: 19.5, z: 0 } : null;
    verifyPick(root, click);
    if (ground) {
      verifyPick(root, ground);
    }
    // Exercise a single direct address in isolation before traversing the archive.
    const entry = small
      ? root.children.find((child) => child.summary.id === 'B')
      : root.children[0];
    const probe = entry && readChild(entry);
    if (probe) {
      verifyPick(probe, point(probe.summary.peak.rank));
    }
    visit(root, 0);
    assert.equal(emitted, nodes.length);
    assert.equal(count, partCount);
    assert.equal(primary.size, fragments.length);
    return {
      click,
      ground,
      overview: { ...overview(root), children: root.children.map(overview) },
      independent: probe ? { ref: probe.ref, id: probe.summary.peak.id } : null,
      verified: {
        terminals,
        objects: emitted,
        primary: primary.size,
        portals: portals.size,
        parts: count,
      },
    };
  };
}
