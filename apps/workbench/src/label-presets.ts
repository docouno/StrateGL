import type { MapLabel } from 'strategl';
import type { Node, PlacedScene, Placement, SpatialFragment } from 'strategl/layout';
import type { Settings } from './settings.js';

type Destination = Omit<MapLabel, 'text'> & Record<Settings['names'], string>;

function dictionaries(destinations: readonly Destination[]) {
  function labels(names: Settings['names']): MapLabel[] {
    return destinations.map((target) => {
      const { id, kind, priority } = target;
      return { id, kind, priority, text: target[names] };
    });
  }
  return { base: labels('base'), multilingual: labels('multilingual') };
}

export const regionNames = dictionaries([
  { kind: 'container', id: 'P', base: 'Harbor', multilingual: 'Київ 7', priority: 10 },
  { kind: 'container', id: 'L', base: 'Bay', multilingual: '北京', priority: 9 },
  { kind: 'container', id: 'R', base: 'Hill', multilingual: 'لا', priority: 8 },
  { kind: 'node', id: 'l0', base: 'Mill', multilingual: 'Ёж', priority: 7 },
  { kind: 'node', id: 'r0', base: 'Fort', multilingual: '👩‍🚀', priority: 6 },
  { kind: 'node', id: 'l1', base: 'Yard', multilingual: '東京駅', priority: 5 },
  { kind: 'node', id: 'r1', base: 'Gate', multilingual: 'Gate 12 محطة', priority: 4 },
  { kind: 'node', id: 'l60', base: 'Pier', multilingual: '서울', priority: 3 },
  { kind: 'node', id: 'r60', base: 'Park', multilingual: 'Ґанок', priority: 2 },
]);

const berths = [
  'Ўскраіна',
  'とうきょう',
  '👩‍🚀',
  '12 • محطة A',
  'A\u0301',
  '北京',
  '  محطة A 12  ',
  '👩🏽‍🚀',
  'سلام',
  '東京',
  'لا',
  'Київ',
];

function region(id: string, u: number, v: number, spanU: number, spanV: number): SpatialFragment {
  return {
    fragmentId: id,
    logicalContainerId: id,
    spatialHostId: 'bay-area',
    role: 'primary',
    u,
    v,
    spanU,
    spanV,
  };
}

/** The central street crosses a chunk boundary at the midpoint of its name. */
export function streetMap(dense: boolean) {
  const fragments = [
    region('bay-area', 0, -2, 32, 20),
    region('quay', 1, -1, 7, 18),
    region('heights', 10, -1, 13, 7.5),
    region('marina', 10, 9.5, 13, 7.5),
    region('park', 25, -1, 6, 18),
  ];
  const labels: Destination[] = [
    {
      kind: 'corridor',
      id: 'bay',
      base: 'Bay Springs',
      multilingual: 'Gate 12 محطة',
      priority: 100,
    },
    { kind: 'corridor', id: 'pier', base: 'Pier Way', multilingual: '東京駅', priority: 99 },
    { kind: 'landmark', id: 'hall', base: 'Town Hall', multilingual: 'Gate 👩‍🚀 2', priority: 95 },
    { kind: 'container', id: 'quay', base: 'West Quay', multilingual: 'Київ 7', priority: 90 },
    { kind: 'node', id: 'gardens', base: 'Gardens', multilingual: '서울', priority: 85 },
  ];
  const nodes: Node[] = [];
  const placements: Placement[] = [
    { entityId: 'hall', fragmentId: 'heights', u: 19, v: 3, baseZ: 0, heightEnvelope: 2 },
  ];
  function node(
    id: string,
    containerId: string,
    u: number,
    v: number,
    metric: number,
    heightEnvelope = 1,
  ) {
    nodes.push({ id, containerId, attributes: { metric } });
    placements.push({ entityId: id, fragmentId: containerId, u, v, baseZ: 0, heightEnvelope });
  }

  // At the initial isometric pose this tower covers the end of Bay Springs.
  // Lowering its metric clears the letters while keeping the envelope fixed.
  node('tower', 'marina', 19.4, 10, 1, 3);
  node('landing', 'marina', 21, 11.5, 0.25);
  node('gardens', 'park', 28.5, 3, 0.75, 2);
  node('juniper', 'heights', 12, 3, 0.5);
  node('birch', 'heights', 13.25, 3, 0.5);

  if (dense) {
    labels.push(
      { kind: 'node', id: 'juniper', base: 'Juniper', multilingual: 'محطة A 12', priority: 80 },
      { kind: 'node', id: 'birch', base: 'Birch', multilingual: 'Ґанок', priority: 79 },
    );
  }
  // Space the minor destinations out independently of the conflicting pair.
  // Interleave neighborhood priorities to keep important names spread across the map.
  let index = 0;
  function row(area: string, v: number, columns: number[]) {
    for (const u of columns) {
      const i = index++;
      if (dense || i % 4 === 0) {
        const id = 'plot-' + i;
        node(id, area, u, v, (i % 6) / 5);
        if (dense) {
          labels.push({
            kind: 'node',
            id,
            base: 'Berth ' + (i + 1),
            multilingual: berths[i % berths.length]!,
            priority: (i * 17) % 53,
          });
        }
      }
    }
  }
  for (const v of [0, 2.5, 5, 10, 12.5, 15]) {
    row('quay', v, [1.5, 5.5]);
    row('park', v, v === 2.5 ? [25.5] : [25.5, 29]);
    if (v <= 5) {
      row('heights', v, v === 2.5 ? [16] : v === 5 ? [11, 16] : [11, 16, 20]);
    } else {
      row('marina', v, v === 15 ? [11, 15, 20] : [11, 15]);
    }
  }
  const placed: PlacedScene = {
    origin: { u: 0, v: 0 },
    containers: fragments.map(({ logicalContainerId: id }, i) => ({
      id,
      parentId: i ? 'bay-area' : null,
    })),
    fragments,
    nodes,
    landmarks: [{ id: 'hall', containerId: 'heights', kind: 'civic building', footprint: [3, 2] }],
    placements,
    corridors: [
      {
        id: 'bay',
        points: [
          { u: 5, v: 8 },
          { u: 27, v: 8 },
        ],
      },
      {
        id: 'pier',
        points: [
          { u: 9, v: 1 },
          { u: 9, v: 15 },
        ],
      },
    ],
    edges: [
      {
        id: 'link',
        source: { entityId: 'hall' },
        target: { entityId: 'landing' },
        directed: false,
      },
    ],
    routes: [
      {
        edgeId: 'link',
        points: [
          { u: 22, v: 4 },
          { u: 24, v: 4 },
          { u: 24, v: 12 },
          { u: 22, v: 12 },
        ],
      },
    ],
  };
  return { placed, labels: dictionaries(labels) };
}
