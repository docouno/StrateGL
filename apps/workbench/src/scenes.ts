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
  type GraphLayout,
  type LayoutGraph,
  type Node,
  type PlacedScene,
  type SceneSnapshot,
} from 'strategl/layout';
import { drakonPlan } from './drakon/review.js';
import { flatPreset, flatSpecimens, lodPresets } from './lod-presets.js';
import { overlayRegionsScene } from './overlay-regions/host.js';
import { regionNames, streetMap } from './label-presets.js';
import { placementGraph } from './placement-graph.js';
import { mermaidPlan } from './mermaid-plan.js';
import { refundExample } from './mermaid-source.js';
import { routedPlan } from './routed-plan.js';
import { precomputedScene } from './precomputed.js';
import { defaultSettings, type PlacedPreset, type Settings } from './settings.js';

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
export function prepareSource(
  {
    scene,
    placement,
    lod,
    edition,
    access,
    cache,
  }: Pick<Settings, 'scene' | 'placement' | 'lod' | 'edition' | 'access' | 'cache'>,
  revision: number,
  onMapAbort: () => void,
  harbor: HarborVersion = 'harbor-65',
) {
  if (scene === 'mermaid-flowchart') {
    return mermaidPlan(refundExample, revision);
  }
  if (scene === 'routed-plan') {
    return routedPlan('A', revision);
  }
  if (scene === 'drakon') {
    return drakonPlan('Before', revision);
  }
  if (scene === 'precomputed') {
    return precomputedScene(onMapAbort);
  }
  if (scene === 'overlay-regions') {
    return overlayRegionsScene(edition, access, cache, onMapAbort);
  }
  if (scene !== 'progressive-mixed' && scene !== 'progressive-100k') {
    return {
      kind: 'placed' as const,
      ...preparePreset(scene, { placement, lod, geometryRevision: revision, harbor }),
    };
  }
  const large = scene === 'progressive-100k';
  const graph: GraphSource = {
    input: large ? flatPreset.graph() : mixedGraph(),
    version: {
      source: 'workbench',
      view: scene,
      data: '1',
      access: String(revision),
      layout: 'prisms-grid-2',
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

function sharedCorridors(): GraphLayout {
  const source = { entityId: 'tower', portId: 'west' };
  return layoutGraph(
    {
      containers: [
        { id: 'root', parentId: null },
        { id: 'upper', parentId: 'root' },
        { id: 'lower', parentId: 'root' },
      ],
      nodes: [
        { id: 'block', containerId: 'upper', footprint: [6, 4], heightEnvelope: 2 },
        { id: 'court', containerId: 'upper', footprint: [4, 4] },
        {
          id: 'tower',
          containerId: 'upper',
          footprint: [4, 3],
          heightEnvelope: 4,
          attributes: { metric: 1 },
          ports: [{ id: 'west', side: 'uMin', u: 0, v: 1.5, z: 0 }],
        },
        { id: 'annex', containerId: 'upper', footprint: [4, 3] },
        { id: 'gate', containerId: 'lower', footprint: [4, 2] },
        {
          id: 'hall',
          containerId: 'lower',
          footprint: [2, 2],
          ports: [{ id: 'west', side: 'uMin', u: 0, v: 1, z: 0 }],
        },
        {
          id: 'depot',
          containerId: 'lower',
          footprint: [2, 2],
          ports: [{ id: 'corner', side: 'uMax', u: 2, v: 0, z: 0 }],
        },
      ],
      landmarks: [],
      edges: [
        { id: 'A', directed: true, source, target: { entityId: 'hall', portId: 'west' } },
        { id: 'B', directed: true, source, target: { entityId: 'depot', portId: 'corner' } },
        { id: 'Blocked', directed: true, source: { entityId: 'root' }, target: source },
      ],
    },
    { minFreeSlots: 0, reserveRatio: 0 },
  );
}

export type HarborUpdate = 'harbor-free' | 'harbor-occupied';
export type HarborVersion = 'harbor-65' | HarborUpdate;

function placementGrid(version: HarborVersion): GraphLayout {
  // The open rows straddle the chunk boundary at v = 16. The two fixed
  // reference points flank a free destination on the penultimate row.
  const names = new Map([
    [0, 'A'],
    [1, 'B'],
    [45, 'Gate'],
    [47, 'Pier'],
  ]);
  const updated = version !== 'harbor-65';
  const nodes: LayoutGraph['nodes'][number][] = Array.from({ length: 65 }, (_, i) => ({
    id: names.get(i) ?? 'N' + i,
    containerId: 'Harbor',
    heightEnvelope: i === 0 ? 1.5 : 1,
    attributes: { metric: updated && i === 0 ? 0.25 : names.has(i) ? 1 : (i % 4) / 8 },
    ...(i === 0 && {
      ports: [{ id: 'out', side: 'vMax' as const, u: 0.5, v: 1, z: 0 }],
    }),
  }));
  const edges: LayoutGraph['edges'][number][] = [
    {
      id: 'Link',
      source: { entityId: 'A', portId: 'out' },
      target: { entityId: 'B' },
      directed: true,
    },
  ];
  if (updated) {
    // Change the data only. The weighted layout decides who occupies A's old slot.
    const free = version === 'harbor-free';
    nodes.splice(3, 1);
    nodes.splice(free ? 2 : 0, 0, { id: 'E', containerId: 'Harbor', attributes: { metric: 1 } });
    edges.push({
      id: 'Arrival',
      source: { entityId: 'E' },
      target: { entityId: 'N2' },
      directed: true,
      weight: free ? 0.5 : 2,
    });
  }
  return layoutGraph(
    { containers: [{ id: 'Harbor', parentId: null }], nodes, landmarks: [], edges },
    { minFreeSlots: 16 },
  );
}

interface PresetOptions {
  readonly placement?: Settings['placement'];
  readonly lod?: boolean;
  readonly harbor?: HarborVersion;
}

export function buildPreset(
  scene: PlacedPreset,
  { placement = defaultSettings.placement, lod = true, harbor = 'harbor-65' }: PresetOptions = {},
): {
  readonly input: PlacedScene | GraphLayout;
  readonly placed: PlacedScene;
  readonly options: SceneOptions;
  readonly labels?: typeof regionNames;
} {
  if (scene === 'labels-sparse' || scene === 'labels-dense') {
    const { placed, labels } = streetMap(scene === 'labels-dense');
    return { input: placed, placed, options: {}, labels };
  }
  if (scene === 'placement-modes' || scene === 'shared-corridors') {
    const layout =
      scene === 'placement-modes'
        ? layoutGraph(placementGraph, { placementMode: () => placement })
        : sharedCorridors();
    return {
      input: layout,
      placed: layout.scene,
      options: { routing: true, lod: { maxInstances: 512 } },
    };
  }
  if (scene === 'placement') {
    const layout = placementGrid(harbor);
    const labels = ['A', 'B', 'Gate', 'Pier'];
    if (harbor !== 'harbor-65') {
      labels.push('E', 'N2');
    }
    return {
      input: layout,
      placed: layout.scene,
      options: {
        routing: true,
        ...(lod && { lod: { maxInstances: 2_048 } }),
        labels: labels.map((id, i) => ({
          id,
          text: id,
          kind: 'node',
          priority: labels.length - i,
        })),
      },
    };
  }
  const preset = lodPresets[scene];
  if (preset) {
    const layout = layoutGraph(preset.graph());
    return {
      input: layout,
      placed: layout.scene,
      options: { lod: { maxInstances: preset.maxInstances } },
      ...(scene === 'labels-regions' && { labels: regionNames }),
    };
  }
  let placed: PlacedScene;
  if (scene === 'nested-graph') {
    const node = (id: string, containerId: string, width = 1): Node => ({
      id,
      containerId,
      footprint: [width, 1],
      attributes: { metric: 0 },
      ports: [{ id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 }],
    });
    const layout = layoutGraph({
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
    });
    return { input: layout, placed: layout.scene, options: {} };
  } else if (scene === 'multi-footprint') {
    placed = multiFootprint();
  } else {
    placed = buildFlatScene({
      nodeCount: scene === 'prisms-10k' ? 10000 : 100,
      seed: 0,
      origin: scene === 'far-coords' ? { u: 1_000_000, v: -1_000_000 } : { u: 0, v: 0 },
    });
  }
  return { input: placed, placed, options: {} };
}

export function preparePreset(
  scene: PlacedPreset,
  { geometryRevision = 0, ...options }: PresetOptions & { geometryRevision?: number } = {},
): {
  placed: PlacedScene;
  snapshot: SceneSnapshot;
  options: SceneOptions;
  labels?: typeof regionNames;
  specimenSource: SpecimenSource;
} {
  const { input, ...preset } = buildPreset(scene, options);
  const { placed } = preset;
  const specimenSource = lodPresets[scene] === flatPreset ? flatSpecimens(placed) : placed;
  const snapshot = packScene(input, { geometryRevision });
  return {
    ...preset,
    snapshot,
    specimenSource,
  };
}

export function fitScene(engine: Pick<Engine, 'fitBounds'>, snapshot: SceneSnapshot): void {
  engine.fitBounds(snapshot.fragments[0]!.bounds, { paddingCss: 24, durationMs: 0 });
}

let compiled: ReturnType<typeof compileWorldPack> | undefined;
function prisms() {
  return (compiled ??= compileWorldPack(Prisms));
}
export type SpecimenSource = Pick<LayoutGraph, 'nodes' | 'landmarks'> &
  Partial<Pick<PlacedScene, 'placements'>>;
const targetCache = new WeakMap<SpecimenSource, ReadonlyMap<string, string>>();

/** Resolve the first live entity for each catalog entry only when opening Assets. */
export function specimenTargets(scene: SpecimenSource): ReadonlyMap<string, string> {
  const cached = targetCache.get(scene);
  if (cached) {
    return cached;
  }
  const world = prisms();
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
