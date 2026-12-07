import { expect, it } from 'vitest';
import { packScene, type PlacedScene } from '../src/layout.js';
import { sampleScene } from './scene-fixture.js';

it('aggregates unsorted, deeply nested primary fragments and direct leaves iteratively', () => {
  const count = 12_000;
  const sample = sampleScene();
  const containers = Array.from({ length: count }, (_, i) => ({
    id: `c${i}`,
    parentId: i ? `c${i - 1}` : null,
  })).reverse();
  const fragments = containers.map((c) => ({
    ...sample.fragments[0]!,
    fragmentId: `f-${c.id}`,
    logicalContainerId: c.id,
    spatialHostId: c.parentId ?? c.id,
  }));
  const leaf = containers[0]!.id;
  const snapshot = packScene({
    ...sample,
    edges: [],
    routes: [],
    containers,
    fragments,
    nodes: [{ ...sample.nodes[0]!, containerId: 'c0' }],
    landmarks: [{ ...sample.landmarks[0]!, containerId: leaf }],
    placements: [
      { ...sample.placements[0]!, fragmentId: 'f-c0' },
      { ...sample.placements[1]!, fragmentId: `f-${leaf}`, heightEnvelope: 18 },
    ],
  });
  const expected = { minU: -1, minV: 0, minZ: 0, maxU: 2, maxV: 17, maxHeightZ: 20 };
  expect(snapshot.fragments.at(-1)!.bounds).toEqual(expected);
  expect(snapshot.fragments[0]!.bounds).toEqual(expected);
  expect(snapshot.chunks.find((c) => c.cellU === 0)!.bounds.maxHeightZ).toBe(0);
});

const s = sampleScene();
const node = s.nodes[0]!;
const landmark = s.landmarks[0]!;
const fragment = s.fragments[0]!;
const edge = s.edges[0]!;
const p = s.placements[0]!;
const invalid: [string, Partial<PlacedScene>][] = [
  ['entity ID', { nodes: [{ ...node, id: landmark.id }] }],
  ['ID', { nodes: [{ ...node, id: '' }] }],
  [
    'cycle',
    {
      containers: [
        { id: 'root', parentId: 'other' },
        { id: 'other', parentId: 'root' },
      ],
    },
  ],
  ['parent', { containers: [{ id: 'root', parentId: 'other' }] }],
  ['host', { fragments: [{ ...fragment, spatialHostId: 'other' }] }],
  ['primary', { fragments: [fragment, { ...fragment, fragmentId: 'other' }] }],
  ['fragment', { fragments: [] }],
  ['placement', { placements: [p] }],
  ['placement', { placements: [{ ...p, fragmentId: 'other' }] }],
  ['footprint', { nodes: [{ ...node, footprint: [1, 0] }] }],
  ['spanU', { nodes: [{ ...node, footprint: [2 ** 32, 1] }] }],
  ['spanV', { nodes: [{ ...node, footprint: [1, 0.5] }] }],
  ['endpoint', { edges: [{ ...edge, source: { entityId: 'a', portId: 'door' } }] }],
  ['endpoint', { edges: [{ ...edge, target: { entityId: 'other' } }] }],
  ['weight', { edges: [{ ...edge, weight: Infinity }] }],
  ['port', { landmarks: [{ ...landmark, ports: [{ ...landmark.ports![0]!, side: 'uMin' }] }] }],
  ['port', { landmarks: [{ ...landmark, ports: [landmark.ports![0]!, landmark.ports![0]!] }] }],
  ['heightEnvelope', { landmarks: [{ ...landmark, ports: [{ ...landmark.ports![0]!, z: 5 }] }] }],
  ['scalar', { nodes: [{ ...node, attributes: { metric: NaN } }] }],
  ['attribute key', { nodes: [{ ...node, attributes: { footprint: 'wide' } }] }],
  [
    'orthogonal',
    {
      corridors: [
        {
          id: 'c',
          points: [
            { u: 1, v: 2 },
            { u: 0, v: 0 },
          ],
        },
      ],
    },
  ],
  ['extent', { placements: [{ ...p, baseZ: -1 }, s.placements[1]!] }],
  ['extent', { placements: [{ ...p, heightEnvelope: -1 }, s.placements[1]!] }],
  ['coordinate', { placements: [{ ...p, baseZ: 1e40 }, s.placements[1]!] }],
  ['footprint', { placements: [{ ...p, v: NaN }, s.placements[1]!] }],
  ['chunk', { origin: { u: 2 ** 60, v: 0 } }],
  [
    'chunk index',
    {
      placements: [{ ...p, u: 2 ** 60 }, s.placements[1]!],
      nodes: [{ ...node, footprint: [1024, 1] }],
    },
  ],
  [
    'interval',
    {
      corridors: [
        {
          id: 'line',
          points: [
            { u: 10, v: 0 },
            { u: 10 + Number.EPSILON * 8, v: 0 },
          ],
        },
      ],
    },
  ],
];

it.each(invalid)('rejects invalid %s before returning a snapshot', (field, change) => {
  expect(() => packScene({ ...s, ...change })).toThrow(new RegExp(field, 'i'));
});

it('copies only declared endpoint fields into the transferable DTO', () => {
  const source = { entityId: 'root', portId: 'door', callback() {} };
  const snapshot = packScene({ ...s, edges: [{ ...edge, source }] });
  expect(structuredClone(snapshot).edges[0]!.source).toEqual({ entityId: 'root', portId: 'door' });
});

it('checks only named ends of explicit routes in world plan coordinates', () => {
  const moved = { ...s, placements: [p, { ...s.placements[1]!, u: 31 }] };
  expect(() => packScene(moved)).toThrow('Route link misses port b/far');
  expect(() => packScene({ ...moved, routes: [] })).not.toThrow();
  const freeTarget = { ...edge, directed: false, target: { entityId: 'b' } };
  expect(() => packScene({ ...moved, edges: [freeTarget] })).not.toThrow();
  const movedGround = { ...fragment, u: 32 };
  expect(() => packScene({ ...s, fragments: [movedGround], edges: [freeTarget] })).toThrow(
    'Route link misses port root/door',
  );
});

it.each([
  'containers',
  'fragments',
  'nodes',
  'landmarks',
  'edges',
  'placements',
  'corridors',
  'routes',
] as const)('rejects a missing row in %s with its table address', (table) => {
  const input = Array.from<unknown>(s[table]);
  const missing = input.length;
  input.length++;
  expect(() => packScene({ ...s, [table]: input })).toThrow(`${table}[${missing}]`);
});

it.each([
  ['origin.u', { origin: { u: null, v: 0 } }],
  ['baseZ', { placements: [{ ...p, baseZ: true }, s.placements[1]] }],
  ['heightEnvelope', { placements: [{ ...p, heightEnvelope: null }, s.placements[1]] }],
  ['ground width', { fragments: [{ ...fragment, spanU: true }] }],
  [
    'path point.u',
    {
      corridors: [
        {
          id: 'path',
          points: [
            { u: 0, v: 0 },
            { u: '1', v: 0 },
          ],
        },
      ],
    },
  ],
  ['attributes', { nodes: [{ ...node, attributes: 'abc' }] }],
  ['attributes', { nodes: [{ ...node, attributes: 99 }] }],
  ['metadata', { edges: [{ ...edge, metadata: ['a'] }] }],
  ['footprint', { nodes: [{ ...node, footprint: null }] }],
] as const)('rejects malformed %s from a plain JS consumer', (field, invalidInput) => {
  expect(() => packScene({ ...s, ...invalidInput } as unknown as PlacedScene)).toThrow(field);
});
