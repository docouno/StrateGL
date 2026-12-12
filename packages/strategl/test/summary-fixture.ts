import type { LayoutGraph } from '../src/layout.js';

export function summaryGraph(): LayoutGraph {
  return {
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'A1', parentId: 'A' },
      { id: 'A2', parentId: 'A' },
      { id: 'B', parentId: 'R' },
    ],
    nodes: Array.from({ length: 36 }, (_, i) => ({
      id: 'n' + i,
      containerId: i < 9 ? 'A1' : i < 12 ? 'A2' : 'B',
      heightEnvelope: i === 0 ? 4 : i === 9 || i === 12 ? 3 : 1,
      attributes: { metric: [0, 9, 12].includes(i) ? 1 : 0 },
    })),
    landmarks: [],
    edges: [],
  };
}
