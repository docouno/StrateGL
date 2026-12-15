import type { Container, LayoutGraph, PlacedScene } from 'strategl/layout';
import type { PlacedPreset } from './settings.js';

type GraphNode = LayoutGraph['nodes'][number];

function node(id: string, containerId: string, height = 1, width = 1): GraphNode {
  return {
    id,
    containerId,
    footprint: [width, 1],
    heightEnvelope: height,
    attributes: { metric: height > 1 ? 1 : 0 },
  };
}

function summaries(): LayoutGraph {
  return {
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'A1', parentId: 'A' },
      { id: 'A2', parentId: 'A' },
      { id: 'B', parentId: 'R' },
    ],
    nodes: Array.from({ length: 36 }, (_, i) =>
      node('n' + i, i < 9 ? 'A1' : i < 12 ? 'A2' : 'B', i === 0 ? 4 : i === 9 || i === 12 ? 3 : 1),
    ),
    landmarks: [],
    edges: [],
  };
}

function neighbors(): LayoutGraph {
  // Five wide nodes span two shelves, so the two leaves sit side by side.
  return {
    containers: [
      { id: 'P', parentId: null },
      { id: 'L', parentId: 'P' },
      { id: 'R', parentId: 'P' },
    ],
    nodes: ['L', 'R'].flatMap((owner) =>
      Array.from({ length: 64 }, (_, i) =>
        node(owner.toLowerCase() + i, owner, i === 0 ? 4 : 1, i >= 59 ? 3 : 1),
      ),
    ),
    landmarks: [],
    edges: [],
  };
}

function uneven(): LayoutGraph {
  return {
    containers: [
      { id: 'P', parentId: null },
      { id: 'H', parentId: 'P' },
      { id: 'S', parentId: 'P' },
    ],
    nodes: [...Array.from({ length: 9000 }, (_, i) => node('h' + i, 'H')), node('s0', 'S')],
    landmarks: [],
    edges: [],
  };
}

function deep(): LayoutGraph {
  const containers: Container[] = [];
  const nodes: GraphNode[] = [];
  let parentId = 'c0';
  containers.push({ id: parentId, parentId: null });
  for (let level = 2; level <= 64; level++) {
    const id = 'c' + (level - 1);
    containers.push({ id, parentId });
    if (level % 8 === 0) {
      const sibling = 's' + level;
      containers.push({ id: sibling, parentId });
      for (let i = 0; i < 4; i++) {
        nodes.push(node(sibling + '-' + i, sibling));
      }
    }
    parentId = id;
  }
  for (let i = 0; i < 9; i++) {
    nodes.push(node('n' + i, parentId));
  }
  return { containers, nodes, landmarks: [], edges: [] };
}

function flat(): LayoutGraph {
  return {
    containers: [{ id: 'R', parentId: null }],
    nodes: Array.from({ length: 100_000 }, (_, i) => node('n' + i, 'R', i === 0 ? 4 : 1)),
    landmarks: [],
    edges: [],
  };
}

// Only n0 differs from its siblings. The layout keeps placement rows in input order.
export function flatSpecimens(scene: LayoutGraph | PlacedScene) {
  return {
    nodes: scene.nodes.slice(0, 2),
    landmarks: scene.landmarks,
    ...('placements' in scene && { placements: scene.placements.slice(0, 2) }),
  };
}

interface LodPreset {
  graph: () => LayoutGraph;
  maxInstances: number;
}

export const flatPreset: LodPreset = { graph: flat, maxInstances: 32_000 };

// The two tight budgets expose competition between siblings and within a single large leaf.
export const lodPresets: Partial<Record<PlacedPreset, LodPreset>> = {
  'spatial-summaries': { graph: summaries, maxInstances: 48_000 },
  'lod-regions': { graph: neighbors, maxInstances: 154 },
  'labels-regions': { graph: neighbors, maxInstances: 2048 },
  'lod-uneven': { graph: uneven, maxInstances: 48_000 },
  'lod-deep': { graph: deep, maxInstances: 48_000 },
  'lod-flat-100k': flatPreset,
};
