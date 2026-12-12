import { expect, it } from 'vitest';
import { layoutGraph, packScene, buildSpatialIndex, type LayoutGraph } from '../src/layout.js';

const port = { id: 'p', side: 'vMin', u: 1, v: 0, z: 1 } as const;
const root = { id: 'r', parentId: null };
const node = { id: 'p:r', containerId: 'r', ports: [port] };
const marker = { id: 'b:r', kind: 'marker', containerId: '__proto__', ports: [port] };
const edge = {
  id: 'p:r',
  directed: true,
  source: { entityId: 'p:r', portId: 'p' },
  target: { entityId: 'b:r', portId: 'p' },
};
const graph: LayoutGraph = {
  containers: [
    { id: 'deep:child', parentId: '__proto__' },
    { id: 'second', parentId: 'r' },
    { id: '__proto__', parentId: 'r' },
    { ...root, ports: [port] },
  ],
  nodes: [{ ...node, heightEnvelope: 3 }],
  landmarks: [marker],
  edges: [edge, { ...edge, id: 'reverse', source: edge.target, target: edge.source }],
};

it('separates input table order from preorder and keeps physical names out of the entity index', () => {
  const before = structuredClone(graph);
  for (const rows of [graph.containers, graph.nodes, graph.landmarks, graph.edges]) {
    Object.freeze(rows);
    rows.forEach(Object.freeze);
  }
  const { scene: result, leaves } = layoutGraph(Object.freeze(graph));
  expect(graph).toEqual(before);
  expect(result.fragments.map((g) => g.fragmentId)).toEqual([
    'p:r',
    'p:second',
    'p:__proto__',
    'p:deep:child',
  ]);
  expect(result.containers).toEqual([...graph.containers.slice(0, 3), root]);
  expect(result.nodes).toEqual([node]);
  expect(result.landmarks).toEqual([marker]);
  expect(result.edges).toEqual(graph.edges);
  expect(result.placements[0]).toMatchObject({
    entityId: node.id,
    heightEnvelope: 3,
    fragmentId: 'p:r',
  });
  expect(leaves.map((l) => l.id)).toEqual(['b:r', 'p:second', 'b:__proto__', 'p:deep:child']);
  const packed = packScene(result);
  expect(buildSpatialIndex(packed).entityCount).toBe(2);
  expect(packed.nodes[0]).toMatchObject(node);
  expect(packed.landmarks[0]).toMatchObject(marker);
  expect(packed.fragments[0]!.ports).toEqual([port]);
  expect(packed.edges).toEqual(graph.edges);
});

const invalid: [string, unknown][] = [
  ['root', { nodes: [], landmarks: [], edges: [], containers: [] }],
  [
    'root',
    { nodes: [], landmarks: [], edges: [], containers: [root, { id: 's', parentId: null }] },
  ],
  [
    'cycle',
    {
      containers: [root, { id: 'x', parentId: 'y' }, { id: 'y', parentId: 'x' }],
      landmarks: [],
      edges: [],
    },
  ],
  ['parent', { containers: [{ ...root, parentId: 'missing' }], landmarks: [], edges: [] }],
  ['container.id', { containers: [root, root] }],
  ['ID', { nodes: [{ ...node, id: '' }] }],
  ['entity ID', { nodes: [{ ...node, id: 'r' }] }],
  ['entity ID', { nodes: [node, node] }],
  ['entity ID', { landmarks: [{ ...marker, id: node.id }] }],
  ['container', { nodes: [{ ...node, containerId: 'none' }] }],
  ['landmark.kind', { landmarks: [{ ...marker, kind: '' }] }],
  ['edge.id', { edges: [edge, edge] }],
  ['directed', { edges: [{ ...edge, directed: 1 }] }],
  ['endpoint', { edges: [{ ...edge, source: null }] }],
  ['endpoint', { edges: [{ ...edge, source: { entityId: 'b:second' } }] }],
  ['endpoint', { edges: [{ ...edge, target: { entityId: 'second', portId: 'p' } }] }],
  ['endpoint', { edges: [{ ...edge, source: { entityId: node.id, portId: 'missing' } }] }],
  ['metadata', { edges: [{ ...edge, metadata: null }] }],
  ['scalar', { edges: [{ ...edge, metadata: { score: Infinity } }] }],
  ['attributes', { nodes: [{ ...node, attributes: [] }] }],
  ['attribute key', { nodes: [{ ...node, attributes: { u: 3 } }] }],
  ['port', { nodes: [{ ...node, ports: [port, port] }] }],
  ['port', { containers: [{ ...root, ports: [port, port] }] }],
  ['port', { nodes: [{ ...node, ports: [{ ...port, u: 2 }] }] }],
  ['port', { nodes: [{ ...node, ports: [{ ...port, side: 'vMax' }] }] }],
  ['heightEnvelope', { nodes: [{ ...node, heightEnvelope: 0 }] }],
  ...[null, -1, Infinity, NaN, 1e40, 1e-60].map((heightEnvelope): [string, unknown] => [
    'height',
    { nodes: [{ ...node, heightEnvelope }] },
  ]),
  ...[null, [], [1, 2, 3], [0, 2], [0.2, 2], [1, 2 ** 32]].map((footprint): [string, unknown] => [
    'footprint|span',
    { nodes: [{ ...node, footprint }] },
  ]),
  ...[null, -1, Infinity, NaN].map((weight): [string, unknown] => [
    'weight',
    { edges: [{ ...edge, weight }] },
  ]),
];
it.each(invalid)('rejects invalid %s in an unplaced graph', (field, patch) => {
  expect(() => layoutGraph(Object.assign({}, graph, patch))).toThrow(new RegExp(field, 'i'));
});

it.each(['containers', 'nodes', 'landmarks', 'edges'])('requires a dense %s table', (key) => {
  for (const rows of [null, new Array(1)]) {
    expect(() => layoutGraph({ ...graph, [key]: rows })).toThrow(key);
  }
});

it('reports the offending field without coercing malformed input from JavaScript', () => {
  const value = { toString: null };
  const invalidFields: [string, unknown][] = [
    ['container.id', { containers: [{ ...root, id: value }] }],
    ['parent', { containers: [{ ...root, parentId: value }], landmarks: [], edges: [] }],
    ['id', { nodes: [{ ...node, id: value }] }],
    ['spanU', { nodes: [{ ...node, footprint: [value, 1] }] }],
    ['port', { nodes: [{ ...node, ports: [{ ...port, z: value }] }] }],
    ['source', { edges: [{ ...edge, source: { entityId: value } }] }],
    ['target', { edges: [{ ...edge, target: { ...edge.target, portId: value } }] }],
  ];
  for (const [field, patch] of invalidFields) {
    expect(() => layoutGraph(Object.assign({}, graph, patch))).toThrow(new RegExp(field, 'i'));
  }
});
