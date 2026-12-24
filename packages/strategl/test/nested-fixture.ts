import type { LayoutGraph } from '../src/layout.js';

export const root = { id: 'root', parentId: null };
export const port = { id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 } as const;
export const nested: LayoutGraph = {
  containers: [
    root,
    { id: 'wrap', parentId: 'root' },
    { id: 'other', parentId: 'root' },
    { id: 'inner', parentId: 'wrap' },
  ],
  nodes: [
    { id: 'direct', containerId: 'root' },
    { id: 'inside', containerId: 'inner', footprint: [3, 1] as const },
    { id: 'peer', containerId: 'other' },
  ].map((node) => ({ ...node, ports: [port], attributes: { metric: 0 } })),
  landmarks: [{ id: 'marker', kind: 'fixture', containerId: 'root', footprint: [3, 2] }],
  edges: [
    {
      id: 'cross',
      source: { entityId: 'direct', portId: 'entry' },
      target: { entityId: 'peer', portId: 'entry' },
      directed: true,
      weight: 2.5,
      metadata: { label: 'sample' },
    },
  ],
};
