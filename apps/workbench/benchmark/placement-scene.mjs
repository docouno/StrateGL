import { createEdgeRouter, layoutGraph, packScene } from 'strategl/layout';

// Editable summaries split the entire grid, including its reserve. Keep the
// field sized for the largest trial and its local partitions free of remote rows.
const fieldSide = 320;
const localSide = 40;
const local = [];
for (let v = 1; v < 16; v += 2) {
  for (let u = 1; u < 32; u += 2) {
    if ((v === 9 && [3, 9, 13, 17].includes(u)) || (v === 13 && u === 1)) {
      continue;
    }
    const id =
      { '15,9': 'a', '15,7': 'b', '17,7': 'c', '7,9': '0', '1,9': 'edge' }[[u, v]] ??
      'l' + local.length;
    local.push({ id, u, v });
  }
}

export function check(value, message) {
  if (!value) {
    throw new Error(message);
  }
}

export function fixture({ shape, count, pins, automatic, seed, operation }) {
  const branch = shape === 'branch';
  const containers = branch
    ? [
        { id: 'root', parentId: null },
        { id: 'field', parentId: 'root' },
        { id: 'remote', parentId: 'root' },
      ]
    : [{ id: 'field', parentId: null }];
  const nodes = local.map(({ id }) => ({
    id,
    containerId: 'field',
    heightEnvelope: 0.5,
    ...(id === 'a' && {
      attributes: { lit: true },
      ports: [{ id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 }],
    }),
  }));
  const edges = [
    {
      id: 'link',
      source: { entityId: 'a', portId: 'entry' },
      target: { entityId: 'b' },
      directed: true,
    },
  ];
  const containerId = branch ? 'remote' : 'field';
  for (let i = 0; i < count; i++) {
    nodes.push({
      id: 'r' + i,
      containerId,
      heightEnvelope: 0.5,
      attributes: { metric: (Math.imul(i + seed, 2654435761) >>> 0) / 2 ** 32 },
    });
  }
  // Keep the siblings chunk-aligned in either packing order. The gap also
  // keeps their shared root in far detail even in the smallest trial.
  const side = Math.ceil(Math.sqrt(count) / 8) * 8;
  const layout = layoutGraph(
    { nodes, containers, landmarks: [], edges },
    {
      minFreeSlots: branch ? 256 - local.length : fieldSide ** 2 - nodes.length,
      gap: 127,
      padding: 16,
      reserveRatio: branch && count > 256 ? (side ** 2 - count - 0.5) / count : 0,
    },
  );
  const { placements, fragments } = layout.scene;
  const field = fragments.find((f) => f.logicalContainerId === 'field');
  const grid = layout.leaves.find((l) => l.logicalContainerId === 'field').grid;
  const size = branch ? 16 : fieldSide;
  check(
    !(field.u % 16 || field.v % 16) && grid.columns === size && grid.rows === size,
    'Unexpected field geometry',
  );
  const world = (u, v) => ({ u: field.u + u, v: field.v + v });
  const point = (id) => placements[local.findIndex((a) => a.id === id)];
  for (const [rank, { u, v }] of local.entries()) {
    Object.assign(placements[rank], world(u, v));
  }
  if (!branch) {
    let rank = local.length;
    for (let y = 0; y < grid.rows && rank < placements.length; y++) {
      for (
        let x = y < localSide ? localSide : 0;
        x < grid.columns && rank < placements.length;
        x++
      ) {
        Object.assign(placements[rank++], world(1 + 2 * x, 1 + 2 * y));
      }
    }
    check(rank === placements.length, 'Insufficient space for unrelated rows');
  }
  const slot = (localU, localV = 9) => ({ explicitContainerId: 'field', localU, localV });
  const swapping = operation === 'swap';
  const neighbors = swapping ? { within: 'b', across: 'c' } : {};
  const destinations = swapping
    ? { within: slot(15, 7), across: slot(17, 7) }
    : { within: slot(13), across: slot(17) };
  const path = {};
  // Route independently against each final geometry outside the timer. The
  // unrelated edges added below cannot affect this layout or the named port.
  const a = point('a');
  const b = point('b');
  const base = slot(15);
  for (const [name, { localU, localV }] of Object.entries({ base, ...destinations })) {
    const neighbor = neighbors[name] && point(neighbors[name]);
    const target = world(localU, localV);
    if (neighbor) {
      check(neighbor.u === target.u && neighbor.v === target.v, 'Unexpected neighbor');
      Object.assign(neighbor, world(15, 9));
    }
    Object.assign(a, target);
    const { route } = createEdgeRouter(layout).route('link');
    const points = route.points;
    const length = points
      .slice(1)
      .reduce((sum, p, i) => sum + Math.hypot(p.u - points[i].u, p.v - points[i].v), 0);
    check(
      (swapping ? length > 0 : length === 5) &&
        points[0].u === a.u + 0.5 &&
        points[0].v === a.v &&
        points.at(-1).u === b.u + 0.5 &&
        points.at(-1).v === b.v,
      'Unexpected route',
    );
    path[name] = {
      length,
      segments: points.length - 1,
      points: points.map((p) => [p.u - field.u, p.v - field.v]),
    };
    Object.assign(a, world(15, 9));
    if (neighbor) {
      Object.assign(neighbor, target);
    }
  }
  for (let i = 0; i < count; i++) {
    layout.scene.edges.push({
      id: 'e' + i,
      source: { entityId: 'r' + i },
      target: { entityId: 'r' + ((i + 1) % count) },
      directed: true,
    });
  }
  const scene = packScene(layout);
  const owners = [0, 1].map((x) => {
    const chunk = scene.chunks.find(
      (c) => c.cellU === field.u / 16 + x && c.cellV === field.v / 16,
    );
    const rows = chunk.nodes.entityIndex;
    check(
      rows.length === (x ? 63 : 60) && rows.every((rank) => rank < local.length),
      'Changed local chunk content',
    );
    return { cellU: chunk.cellU, cellV: chunk.cellV, rows: rows.length };
  });
  const remote = fragments.find((f) => f.logicalContainerId === containerId);
  function record(nodeId, { u, v }) {
    return { nodeId, explicitContainerId: containerId, localU: u - remote.u, localV: v - remote.v };
  }
  const unrelated = placements.slice(local.length, local.length + pins + automatic);
  const nodePins = unrelated.slice(0, pins).map((p) => record(p.entityId, p));
  // Exchange disjoint remote pairs so every unpinned deviation is real.
  const automaticSlots = unrelated.slice(pins).map((p, i, rows) => record(p.entityId, rows[i ^ 1]));
  check(
    nodePins.length === pins && automaticSlots.length === automatic,
    'Missing unrelated positions',
  );
  const baseKey = [shape, count, seed].join('/');
  return {
    scene,
    point,
    world,
    destinations,
    neighbors,
    base,
    slot,
    baseKey,
    initial: {
      baseKey,
      revision: pins + automatic,
      patch: { nodePins },
      automaticSlots,
      undoOf: null,
    },
    metadata: {
      field,
      path,
      owners,
      local: local.map(({ id, u, v }) => [id, u, v]),
      nodes: nodes.length,
      edges: scene.edges.length,
      chunks: scene.chunks.length,
    },
  };
}
