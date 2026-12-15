import {
  compileWorldPack,
  Prisms,
  type AssemblySpecimen,
  type Engine,
  type GraphSource,
  type SceneOptions,
} from 'strategl';
import {
  buildFlatScene,
  layoutGraph,
  packScene,
  type LayoutGraph,
  type Node,
  type PlacedScene,
  type SceneSnapshot,
} from 'strategl/layout';
import { flatPreset, flatSpecimens, lodPresets } from './lod-presets.js';
import { regionNames, streetMap } from './label-presets.js';
import { precomputedScene } from './precomputed.js';
import type { PlacedPreset, ScenePreset } from './settings.js';

function mixedGraph(): LayoutGraph {
  const ports = [{ id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 }] as const;
  return {
    containers: [
      { id: 'root', parentId: null },
      { id: 'branch', parentId: 'root' },
      { id: 'inner', parentId: 'branch' },
      { id: 'neighbor', parentId: 'root' },
    ],
    nodes: [
      {
        id: 'tower',
        containerId: 'inner',
        heightEnvelope: 4,
        attributes: { metric: 1 },
        ports,
      },
      {
        id: 'low',
        containerId: 'branch',
        heightEnvelope: 4,
        attributes: { metric: 0 },
        footprint: [3, 1],
        ports,
      },
      ...Array.from({ length: 12 }, (_, i) => ({ id: 'near-' + i, containerId: 'neighbor' })),
    ],
    landmarks: [{ id: 'marker', containerId: 'root', kind: 'fixture', footprint: [3, 2] }],
    edges: [
      {
        id: 'cross',
        source: { entityId: 'tower', portId: 'entry' },
        target: { entityId: 'low', portId: 'entry' },
        directed: true,
        weight: 2,
      },
    ],
  };
}

/** Leave placement, packing and the first camera fit to the engine for live graphs. */
export function prepareSource(scene: ScenePreset, access: number) {
  if (scene === 'precomputed') {
    return {
      kind: 'precomputed' as const,
      source: precomputedScene(),
      rootId: 'R',
      peakId: 'n0',
      specimenSource: null,
      options: { lod: { maxInstances: 32_000 } },
    };
  }
  if (scene !== 'progressive-mixed' && scene !== 'progressive-100k') {
    return { kind: 'placed' as const, ...preparePreset(scene) };
  }
  const large = scene === 'progressive-100k';
  const graph: GraphSource = {
    input: large ? flatPreset.graph() : mixedGraph(),
    version: {
      source: 'workbench',
      view: scene,
      data: '1',
      access: String(access),
      layout: 'prisms-grid-1',
    },
    ...(large && {
      workerFactory: () =>
        new Worker(new URL('./layout.worker.ts', import.meta.url), { type: 'module' }),
    }),
  };
  return {
    kind: 'graph' as const,
    graph,
    // Both presets put the root and the peak with the tallest envelope first.
    // These two targets are available as soon as the overview is presented.
    rootId: graph.input.containers[0]!.id,
    peakId: graph.input.nodes[0]!.id,
    specimenSource: large ? flatSpecimens(graph.input) : graph.input,
    options: { lod: { maxInstances: large ? flatPreset.maxInstances : 48_000 } },
  };
}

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

function geometry(scene: PlacedPreset): PlacedScene {
  const preset = lodPresets[scene];
  if (preset) {
    return layoutGraph(preset.graph()).scene;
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

function presetData(scene: PlacedPreset) {
  if (scene === 'labels-sparse' || scene === 'labels-dense') {
    return streetMap(scene === 'labels-dense');
  }
  return { placed: geometry(scene), labels: scene === 'labels-regions' ? regionNames : undefined };
}

export function buildPreset(scene: PlacedPreset): PlacedScene {
  return presetData(scene).placed;
}

export function preparePreset(scene: PlacedPreset) {
  const { placed, labels } = presetData(scene);
  const preset = lodPresets[scene];
  const options: SceneOptions = {
    ...(preset && { lod: { maxInstances: preset.maxInstances } }),
    ...(labels && { labels }),
  };
  const specimenSource = preset === flatPreset ? flatSpecimens(placed) : placed;
  return { placed, snapshot: packScene(placed), options, specimenSource };
}

export function fitScene(engine: Pick<Engine, 'fitBounds'>, snapshot: SceneSnapshot): void {
  engine.fitBounds(snapshot.fragments[0]!.bounds, { paddingCss: 24, durationMs: 0 });
}

let compiled: ReturnType<typeof compileWorldPack> | undefined;
export type SpecimenSource = Pick<LayoutGraph, 'nodes' | 'landmarks'> &
  Partial<Pick<PlacedScene, 'placements'>>;
const targetCache = new WeakMap<SpecimenSource, ReadonlyMap<string, string>>();

/** Resolve the first live entity for each catalog entry only when opening Assets. */
export function specimenTargets(scene: SpecimenSource): ReadonlyMap<string, string> {
  const cached = targetCache.get(scene);
  if (cached) {
    return cached;
  }
  const world = (compiled ??= compileWorldPack(Prisms));
  const result = new Map<string, string>();
  const heights = scene.placements
    ? new Map(scene.placements.map((p) => [p.entityId, p.heightEnvelope]))
    : null;

  function match(
    entity: LayoutGraph['nodes'][number],
    kind: string | undefined,
    candidates: Set<AssemblySpecimen>,
  ) {
    const footprint = entity.footprint ?? [1, 1];
    const heightEnvelope = heights?.get(entity.id) ?? entity.heightEnvelope ?? 1;
    const size = { footprint, heightEnvelope };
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
