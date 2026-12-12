import {
  compileWorldPack,
  Prisms,
  type AssemblySpecimen,
  type Engine,
  type SceneOptions,
} from 'strategl';
import {
  buildFlatScene,
  layoutGraph,
  packScene,
  type Landmark,
  type Node,
  type PlacedScene,
  type SceneSnapshot,
} from 'strategl/layout';
import type { ScenePreset } from './settings';

function multiFootprint(): PlacedScene {
  const nodes: Node[] = [1, 3].map((width) => ({
    id: 'node-' + width,
    containerId: 'root',
    footprint: [width, 1],
    attributes: { metric: 0.75 },
    ports: [{ id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 }],
  }));
  return {
    origin: { u: 0, v: 0 },
    containers: [{ id: 'root', parentId: null }],
    fragments: [
      {
        fragmentId: 'primary',
        logicalContainerId: 'root',
        spatialHostId: 'root',
        role: 'primary',
        u: 0,
        v: 0,
        spanU: 13,
        spanV: 7,
      },
    ],
    nodes,
    landmarks: [{ id: 'landmark', containerId: 'root', kind: 'fixture', footprint: [3, 2] }],
    placements: [
      { entityId: 'node-1', u: 1.5, v: 3 },
      { entityId: 'node-3', u: 4, v: 3 },
      { entityId: 'landmark', u: 8.5, v: 2.5 },
    ].map((placement) => ({ ...placement, fragmentId: 'primary', baseZ: 0, heightEnvelope: 3 })),
    edges: [],
    corridors: [],
    routes: [],
  };
}

export function buildPreset(scene: ScenePreset): PlacedScene {
  if (scene === 'spatial-summaries') {
    return layoutGraph({
      containers: [
        { id: 'R', parentId: null },
        { id: 'A', parentId: 'R' },
        { id: 'A1', parentId: 'A' },
        { id: 'A2', parentId: 'A' },
        { id: 'B', parentId: 'R' },
      ],
      nodes: Array.from({ length: 36 }, (_, i) => {
        const tall = i === 0 || i === 9 || i === 12;
        return {
          id: 'n' + i,
          containerId: i < 9 ? 'A1' : i < 12 ? 'A2' : 'B',
          footprint: [1, 1] as const,
          heightEnvelope: i === 0 ? 4 : tall ? 3 : 1,
          attributes: { metric: tall ? 1 : 0 },
        };
      }),
      landmarks: [],
      edges: [],
    }).scene;
  }
  if (scene === 'nested-graph') {
    const node = (id: string, containerId: string, width = 1): Node => ({
      id,
      containerId,
      footprint: [width, 1],
      attributes: { metric: 0 },
      ports: [{ id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 }],
    });
    return layoutGraph({
      containers: [
        { id: 'root', parentId: null },
        { id: 'wrap', parentId: 'root' },
        { id: 'other', parentId: 'root' },
        { id: 'inner', parentId: 'wrap' },
      ],
      nodes: [node('direct', 'root'), node('inside', 'inner', 3), node('peer', 'other')],
      landmarks: [{ id: 'marker', containerId: 'root', kind: 'fixture', footprint: [3, 2] }],
      edges: [
        {
          id: 'cross',
          directed: true,
          weight: 2.5,
          metadata: { label: 'sample' },
          source: { entityId: 'direct', portId: 'entry' },
          target: { entityId: 'peer', portId: 'entry' },
        },
      ],
    }).scene;
  }
  if (scene === 'multi-footprint') {
    return multiFootprint();
  }
  return buildFlatScene({
    nodeCount: scene === 'prisms-10k' ? 10000 : 100,
    seed: 0,
    origin: scene === 'far-coords' ? { u: 1_000_000, v: -1_000_000 } : { u: 0, v: 0 },
  });
}

export function preparePreset(scene: ScenePreset) {
  const placed = buildPreset(scene);
  const options: SceneOptions = scene === 'spatial-summaries' ? { summaryRegions: ['A', 'B'] } : {};
  return { placed, snapshot: packScene(placed), options };
}

export function fitScene(engine: Pick<Engine, 'fitBounds'>, snapshot: SceneSnapshot): void {
  engine.fitBounds(snapshot.fragments[0]!.bounds, { paddingCss: 24, durationMs: 0 });
}

let compiled: ReturnType<typeof compileWorldPack> | undefined;
const targetCache = new WeakMap<PlacedScene, ReadonlyMap<string, string>>();

/** Resolve the first live entity for each catalog entry only when opening Assets. */
export function specimenTargets(scene: PlacedScene): ReadonlyMap<string, string> {
  const cached = targetCache.get(scene);
  if (cached) {
    return cached;
  }
  const world = (compiled ??= compileWorldPack(Prisms));
  const result = new Map<string, string>();
  const heights = new Map(scene.placements.map((p) => [p.entityId, p.heightEnvelope]));

  function match(
    entity: Node | Landmark,
    kind: string | undefined,
    candidates: Set<AssemblySpecimen>,
  ) {
    const footprint = entity.footprint ?? [1, 1];
    const size = { footprint, heightEnvelope: heights.get(entity.id)! };
    const recipe = world.resolve({
      source: kind === undefined ? { type: 'node', ...size } : { type: 'landmark', kind, ...size },
      detail: 'full',
      view: { mode: 'isometric' },
      ...(entity.attributes && { attributes: entity.attributes }),
    });
    for (const item of candidates) {
      if (
        item.assembly === recipe.assembly &&
        item.variant === recipe.variant &&
        item.stage === recipe.stage &&
        item.footprint[0] === footprint[0] &&
        item.footprint[1] === footprint[1] &&
        (kind === undefined ||
          item.landmarkKinds.includes(kind) ||
          (!Object.hasOwn(Prisms.landmarks ?? {}, kind) && item.roles.includes('landmarkFallback')))
      ) {
        result.set(item.id, entity.id);
        candidates.delete(item);
      }
    }
  }

  const nodes = new Set(world.specimens.filter((item) => item.roles.includes('node')));
  for (const node of scene.nodes) {
    if (!nodes.size) {
      break;
    }
    match(node, undefined, nodes);
  }
  const landmarks = new Set(
    world.specimens.filter(
      (item) =>
        !result.has(item.id) &&
        (item.roles.includes('landmark') || item.roles.includes('landmarkFallback')),
    ),
  );
  for (const landmark of scene.landmarks) {
    if (!landmarks.size) {
      break;
    }
    match(landmark, landmark.kind, landmarks);
  }
  targetCache.set(scene, result);
  return result;
}
