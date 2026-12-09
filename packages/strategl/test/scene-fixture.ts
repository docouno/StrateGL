import type { PlacedScene, SceneSnapshot } from '../src/layout.js';

export function sampleScene(): PlacedScene {
  return {
    origin: { u: 0, v: 0 },
    containers: [{ id: 'root', parentId: null }],
    fragments: [
      {
        fragmentId: 'ground',
        logicalContainerId: 'root',
        spatialHostId: 'root',
        role: 'primary',
        u: 0,
        v: 0,
        spanU: 2,
        spanV: 2,
        ports: [{ id: 'door', side: 'vMin', u: 1, v: 0, z: 0 }],
      },
    ],
    nodes: [{ id: 'a', containerId: 'root', attributes: { metric: 2 } }],
    landmarks: [
      {
        id: 'b',
        containerId: 'root',
        kind: 'marker',
        footprint: [3, 2],
        attributes: { state: 'idle' },
        ports: [{ id: 'far', side: 'uMax', u: 3, v: 1, z: 1 / 64 }],
      },
    ],
    placements: [
      { entityId: 'a', fragmentId: 'ground', u: 0, v: 0, baseZ: 0, heightEnvelope: 0 },
      { entityId: 'b', fragmentId: 'ground', u: -1, v: 15, baseZ: 2, heightEnvelope: 4 },
    ],
    edges: [
      {
        id: 'link',
        source: { entityId: 'root', portId: 'door' },
        target: { entityId: 'b', portId: 'far' },
        directed: true,
        weight: 0,
        metadata: { label: 'main' },
      },
    ],
    routes: [
      {
        edgeId: 'link',
        points: [
          { u: 1, v: 0 },
          { u: 2, v: 0 },
          { u: 2, v: 16 },
        ],
      },
    ],
    corridors: [],
  };
}

/** Enumerate the schema independently of the production transfer-list collector. */
export function views(snapshot: SceneSnapshot): Array<Float32Array | Uint32Array | Float64Array> {
  return [
    ...Object.values(snapshot.corridorSpans),
    ...Object.values(snapshot.edgeSpans),
    ...snapshot.chunks.flatMap((c) => [
      c.origin,
      ...Object.values(c.nodes),
      ...Object.values(c.landmarks),
      ...Object.values(c.ground),
      ...Object.values(c.corridors),
      ...Object.values(c.edges),
    ]),
  ];
}
