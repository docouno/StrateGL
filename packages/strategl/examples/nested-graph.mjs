import { buildSpatialIndex, createEdgeRouter, layoutGraph, packScene } from 'strategl/layout';

function node(id, containerId, width = 1) {
  return {
    id,
    containerId,
    footprint: [width, 1],
    attributes: { metric: 0 },
    ports: [{ id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 }],
  };
}

const graph = {
  containers: [
    { id: 'root', parentId: null },
    { id: 'wrap', parentId: 'root' },
    { id: 'other', parentId: 'root' },
    { id: 'inner', parentId: 'wrap' },
  ],
  nodes: [node('direct', 'root'), node('inside', 'inner', 3), node('peer', 'other')],
  landmarks: [{ id: 'marker', containerId: 'root', kind: 'fixture', footprint: [3, 2] }],
  edges: [
    {
      id: 'cross',
      directed: true,
      source: { entityId: 'direct', portId: 'entry' },
      target: { entityId: 'peer', portId: 'entry' },
      weight: 2.5,
      metadata: { label: 'sample' },
    },
  ],
};

for (const mode of ['separated', 'continuous', 'docked']) {
  const layout = layoutGraph(graph, { placementMode: () => mode });
  const { scene, leaves, branches } = layout;
  const result = createEdgeRouter(layout).route('cross');
  if (result.status === 'blocked') {
    throw new Error('Expected the direct block to reach its sibling');
  }
  const { points } = result.route;
  const length = points.slice(1).reduce((sum, point, i) => {
    const from = points[i];
    return sum + Math.abs(point.u - from.u) + Math.abs(point.v - from.v);
  }, 0);
  const direct = scene.nodes.find((item) => item.id === 'direct');
  const placement = scene.placements.find((item) => item.entityId === direct.id);
  const leaf = leaves.find((item) => item.logicalContainerId === direct.containerId);
  const { grid } = leaf;
  const snapshot = packScene(layout);
  const index = buildSpatialIndex(snapshot);
  console.dir(
    {
      mode,
      contacts: branches[0].contacts,
      owner: direct.containerId,
      placement,
      leaf: leaf.id,
      grid,
      freeSlots: grid ? grid.columns * grid.rows - grid.occupied : 0,
      edge: result.edge,
      route: points,
      length,
      turns: points.length - 2,
      fragments: index.fragmentCount,
      objects: index.entityCount,
    },
    { depth: null },
  );
}
