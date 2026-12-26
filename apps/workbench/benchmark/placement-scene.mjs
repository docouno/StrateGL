import { createEdgeRouter, layoutGraph, packScene } from 'strategl/layout';

// Keep both edited chunks identical across trials. Only the remote records,
// their edges and the number of unrelated pins vary.
const local = [];
for (let v = 1; v < 16; v += 2) {
  for (let u = 1; u < 32; u += 2) {
    if ((v === 9 && [3, 9, 13, 17].includes(u)) || (v === 13 && u === 1)) {
      continue;
    }
    const id =
      { '15,9': 'a', '15,7': 'b', '7,9': '0', '1,9': 'edge' }[[u, v]] ?? 'l' + local.length;
    local.push({ id, u, v });
  }
}

export function check(value, message) {
  if (!value) {
    throw new Error(message);
  }
}

export function fixture({ shape, count, pins, seed }) {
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
    ...(id === 'a' && { ports: [{ id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 }] }),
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
  // An 8-slot multiple and a 15-unit gap put the second sibling on a
  // chunk boundary, regardless of which sibling the packer places first.
  const side = Math.ceil(Math.sqrt(count) / 8) * 8;
  const layout = layoutGraph(
    { nodes, containers, landmarks: [], edges },
    {
      minFreeSlots: 256 - local.length,
      gap: 15,
      padding: 16,
      reserveRatio: branch && count > 256 ? (side ** 2 - count - 0.5) / count : 0,
    },
  );
  const { placements, fragments } = layout.scene;
  const field = fragments.find((f) => f.logicalContainerId === 'field');
  const grid = layout.leaves.find((l) => l.logicalContainerId === 'field').grid;
  check(!(field.u % 16 || field.v % 16) && grid.columns >= 16 && grid.rows >= 8, 'Unaligned field');
  const world = (u, v) => ({ u: field.u + u, v: field.v + v });
  const point = (id) => placements[local.findIndex((a) => a.id === id)];
  for (const [rank, { u, v }] of local.entries()) {
    Object.assign(placements[rank], world(u, v));
  }
  if (!branch) {
    let rank = local.length;
    for (let y = 0; y < grid.rows && rank < placements.length; y++) {
      for (let x = y < 8 ? 16 : 0; x < grid.columns && rank < placements.length; x++) {
        Object.assign(placements[rank++], world(1 + 2 * x, 1 + 2 * y));
      }
    }
    check(rank === placements.length, 'Insufficient space for unrelated rows');
  }
  const slot = (localU, localV = 9) => ({ explicitContainerId: 'field', localU, localV });
  const destinations = { within: slot(13), across: slot(17) };
  const path = {};
  // Route the actual three geometries outside the timed interval. The
  // unrelated edge table comes afterwards and cannot influence placement.
  const a = point('a');
  for (const [name, { localU, localV }] of Object.entries({ ...destinations, base: slot(15) })) {
    Object.assign(a, world(localU, localV));
    const { route } = createEdgeRouter(layout).route('link');
    const points = route.points;
    const length = points
      .slice(1)
      .reduce((sum, p, i) => sum + Math.hypot(p.u - points[i].u, p.v - points[i].v), 0);
    check(
      length === 5 &&
        points[0].u === a.u + 0.5 &&
        points[0].v === a.v &&
        points.at(-1).u === point('b').u + 0.5 &&
        points.at(-1).v === point('b').v,
      'Unexpected route',
    );
    path[name] = { length, segments: points.length - 1 };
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
  const nodePins = placements
    .slice(local.length, local.length + pins)
    .map(({ entityId, u, v }) => ({
      nodeId: entityId,
      explicitContainerId: containerId,
      localU: u - remote.u,
      localV: v - remote.v,
    }));
  check(nodePins.length === pins, 'Missing initial pins');
  const baseKey = [shape, count, seed].join('/');
  return {
    scene,
    point,
    world,
    destinations,
    slot,
    baseKey,
    initial: { baseKey, revision: pins, patch: { nodePins }, automaticSlots: [], undoOf: null },
    metadata: {
      field,
      path,
      owners,
      nodes: nodes.length,
      edges: scene.edges.length,
      chunks: scene.chunks.length,
    },
  };
}
