import type { LayoutGraph } from 'strategl/layout';

/** Reconstruct the expected graph independently of the bundled Workbench. */
export function summaryGraph(): LayoutGraph {
  const nodes: LayoutGraph['nodes'][number][] = [];
  for (const [containerId, count, peak] of [
    ['A1', 9, 4],
    ['A2', 3, 3],
    ['B', 24, 3],
  ] as const) {
    for (let i = 0; i < count; i++) {
      nodes.push({
        id: 'n' + nodes.length,
        containerId,
        footprint: [1, 1],
        heightEnvelope: i === 0 ? peak : 1,
        attributes: { metric: i === 0 ? 1 : 0 },
      });
    }
  }
  return {
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'A1', parentId: 'A' },
      { id: 'A2', parentId: 'A' },
      { id: 'B', parentId: 'R' },
    ],
    nodes,
    landmarks: [],
    edges: [],
  };
}

// Same grid inputs as the regions preset. Build them here so the probe can
// also add a third participant without a private runtime inspection hook.
export function neighbors(owners: string[]): LayoutGraph {
  return {
    containers: [{ id: 'P', parentId: null }, ...owners.map((id) => ({ id, parentId: 'P' }))],
    nodes: owners.flatMap((containerId) =>
      Array.from({ length: 64 }, (_, i) => ({
        id: containerId.toLowerCase() + i,
        containerId,
        footprint: [i < 59 ? 1 : 3, 1] as const,
        heightEnvelope: i === 0 ? 4 : 1,
        attributes: { metric: Number(i === 0) },
      })),
    ),
    landmarks: [],
    edges: [],
  };
}
