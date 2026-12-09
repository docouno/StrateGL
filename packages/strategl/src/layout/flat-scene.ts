import { axisRange, checkOrigin, groundAxisRange, positiveEnd } from './grid.js';
import type { Corridor, Edge, EdgeRoute, Node, PlacedScene, Placement, Point } from './model.js';
import { uint32 } from './validation.js';

export interface FlatSceneOptions {
  readonly nodeCount?: number;
  readonly seed?: number;
  readonly origin?: Point;
}

export function buildFlatScene({
  nodeCount = 100,
  seed = 0,
  origin = { u: 0, v: 0 },
}: FlatSceneOptions = {}): PlacedScene {
  if (!Number.isInteger(nodeCount) || nodeCount < 100 || nodeCount > 10_000) {
    throw new Error('nodeCount must be an integer between 100 and 10000');
  }
  let state = uint32(seed, 'seed');
  checkOrigin(origin);
  const columns = Math.ceil(Math.sqrt(nodeCount));
  const rows = Math.ceil(nodeCount / columns);
  const spanU = columns * 5 + 6;
  const spanV = rows * 4;
  groundAxisRange(origin.u, origin.u, positiveEnd(origin.u, spanU, 'ground width'));
  groundAxisRange(origin.v, origin.v, positiveEnd(origin.v, spanV, 'ground depth'));
  const nodes: Node[] = [];
  const placements: Placement[] = [];
  const edges: Edge[] = [];
  const routes: EdgeRoute[] = [];
  const corridors: Corridor[] = [];

  for (let i = 0; i < nodeCount; i++) {
    const column = i % columns;
    const row = Math.floor(i / columns);
    const u = origin.u + (column * 5 + 1 + 1 / 64);
    const v = origin.v + (row * 4 + 1 + 1 / 64);
    const width = i % 4 === 0 ? 3 : 1;
    positiveEnd(u, width, 'node width');
    positiveEnd(v, 1, 'node depth');
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const id = `node-${i}`;
    nodes.push({
      id,
      containerId: 'root',
      footprint: [width, 1],
      ports: [{ id: 'entry', u: 0.5, v: 0, z: 0, side: 'vMin' }],
      attributes: { metric: state / 0x1_0000_0000 },
    });
    placements.push({ entityId: id, fragmentId: 'primary', u, v, baseZ: 0, heightEnvelope: 3 });

    const lane = origin.v + (row * 4 + 1 / 64);
    const portU = u + 0.5;
    if (Math.fround(portU - u) !== 0.5) {
      throw new Error('Unrepresentable flat scene port offset');
    }
    axisRange(origin.v, lane, v);
    if (column === 0) {
      const rowCount = Math.min(columns, nodeCount - i);
      const end = origin.u + ((rowCount - 1) * 5 + 2 + 1 / 64);
      axisRange(origin.u, portU, end);
      corridors.push({
        id: `corridor-${row}`,
        points: [
          { u: portU, v: lane },
          { u: end, v: lane },
        ],
      });
    } else {
      const previous = placements[i - 1]!;
      const startU = previous.u + 0.5;
      axisRange(origin.u, startU, portU);
      const edgeId = `edge-${i}`;
      edges.push({
        id: edgeId,
        source: { entityId: previous.entityId, portId: 'entry' },
        target: { entityId: id, portId: 'entry' },
        directed: i % 2 === 0,
        weight: 1 + (i % 5),
      });
      routes.push({
        edgeId,
        points: [
          { u: startU, v },
          { u: startU, v: lane },
          { u: portU, v: lane },
          { u: portU, v },
        ],
      });
    }
  }

  const landmarkU = origin.u + (columns * 5 + 1);
  const landmarkV = origin.v + 1;
  positiveEnd(landmarkU, 3, 'landmark width');
  positiveEnd(landmarkV, 2, 'landmark depth');
  placements.push({
    entityId: 'landmark',
    fragmentId: 'primary',
    u: landmarkU,
    v: landmarkV,
    baseZ: 0,
    heightEnvelope: 4,
  });
  return {
    origin: { u: origin.u, v: origin.v },
    containers: [{ id: 'root', parentId: null }],
    fragments: [
      {
        fragmentId: 'primary',
        logicalContainerId: 'root',
        spatialHostId: 'root',
        role: 'primary',
        u: origin.u,
        v: origin.v,
        spanU,
        spanV,
      },
    ],
    nodes,
    placements,
    edges,
    routes,
    corridors,
    landmarks: [
      {
        id: 'landmark',
        containerId: 'root',
        kind: 'fixture',
        footprint: [3, 2],
        attributes: { state: 'idle' },
      },
    ],
  };
}
