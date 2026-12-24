import type { LayoutGraph } from 'strategl/layout';

function units(containerId: string, count: number) {
  return Array.from({ length: count }, (_, i) => ({ id: containerId + '-' + i, containerId }));
}

/** West mixes a direct block and a child. East wraps its only leaf. */
export const placementGraph: LayoutGraph = {
  containers: [
    { id: 'root', parentId: null },
    { id: 'west', parentId: 'root' },
    { id: 'east', parentId: 'root' },
    { id: 'inner', parentId: 'west' },
    { id: 'wing', parentId: 'east' },
  ],
  nodes: [
    {
      id: 'tower',
      containerId: 'inner',
      heightEnvelope: 4,
      attributes: { metric: 1 },
      ports: [{ id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 }],
    },
    ...units('inner', 5),
    {
      id: 'gate',
      containerId: 'west',
      attributes: { metric: 0.5 },
      ports: [{ id: 'east', side: 'uMax', u: 1, v: 0.5, z: 0 }],
    },
    ...units('west', 4),
    {
      id: 'bar',
      containerId: 'wing',
      footprint: [3, 1],
      attributes: { metric: 0.75 },
      ports: [{ id: 'west', side: 'uMin', u: 0, v: 0.5, z: 0 }],
    },
    ...units('wing', 30),
  ],
  landmarks: [
    {
      id: 'marker',
      kind: 'fixture',
      containerId: 'west',
      footprint: [3, 2],
      ports: [{ id: 'south', side: 'vMax', u: 1.5, v: 2, z: 0 }],
    },
  ],
  edges: [
    {
      id: 'Cross',
      source: { entityId: 'gate', portId: 'east' },
      target: { entityId: 'bar', portId: 'west' },
      directed: true,
      weight: 2,
    },
    {
      id: 'Inner',
      source: { entityId: 'marker', portId: 'south' },
      target: { entityId: 'tower', portId: 'entry' },
      directed: true,
    },
  ],
};
