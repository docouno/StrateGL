import type {
  Engine,
  EngineStats,
  GraphState,
  MapLabel,
  PlacedScene,
  PyramidRevealResult,
  RenderBackendState,
  ScreenPoint,
  SelectionChangeEvent,
  SpecimenPreview,
} from 'strategl';
import type { PyramidLocation } from 'strategl/layout';
import type { Plan } from './plan-view.js';
import type { preparePreset } from './scenes.js';
import type { ScenePreset, Settings } from './settings.js';

export type WorkbenchObservation =
  | { type: 'selection'; event: SelectionChangeEvent }
  | { type: 'reveal'; id: string; result: PyramidRevealResult }
  | { type: 'part'; signal: AbortSignal }
  | { type: 'mount'; engine: Engine }
  | {
      type: 'graph';
      stage: GraphState['stage'];
      execution: Exclude<GraphState, { stage: 'revoked' }>['execution'] | null;
    }
  | {
      type: 'scene';
      preset: ScenePreset;
      nested?: PlacedScene;
      placement?: Settings['placement'];
      geometryRevision?: number;
      revision?: Plan['revision'];
      diagram?: Plan['diagram'];
      /** Complete host input, including names hidden by the Labels control. */
      labels?: readonly MapLabel[];
      /** Per-view limit. A blended frame submits both views. */
      maxInstances: number | null;
      nodes: number;
      edges: number;
      origin: { u: number; v: number };
    }
  | { type: 'state'; state: RenderBackendState }
  | { type: 'previews'; views: readonly SpecimenPreview[] }
  | {
      type: 'frame';
      submittedAtMs: number;
      stats: EngineStats;
      origin: ScreenPoint;
      unit: ScreenPoint;
      selection: readonly string[];
      hoveredId: string | null;
      focusedId: string | null;
    };

// Installed by the browser harness before mounting. Keep observation off the normal frame path.
declare global {
  interface Window {
    __navigationLocation?: (id: string) => PyramidLocation | undefined;
    __observeWorkbench?: (event: WorkbenchObservation) => void;
  }
}

// A harness failure must remain visible without rejecting a scene the
// engine has already installed or interrupting its remaining notifications.
export function observe(event: WorkbenchObservation) {
  try {
    window.__observeWorkbench?.(event);
  } catch (error) {
    reportError(error);
  }
}

export function observeFrame(engine: Engine, submittedAtMs: number) {
  if (!window.__observeWorkbench) {
    return;
  }
  observe({
    type: 'frame',
    submittedAtMs,
    stats: engine.getStats(),
    origin: engine.project(0, 0, 0, { x: 0, y: 0 }),
    unit: engine.project(1, 0, 0, { x: 0, y: 0 }),
    selection: [...engine.interaction.selection],
    hoveredId: engine.interaction.hoveredId,
    focusedId: engine.interaction.focusedId,
  });
}

export function observeScene(
  { scene: preset, names, placement }: Settings,
  { placed: scene, snapshot, options, labels }: ReturnType<typeof preparePreset>,
) {
  const first = scene.placements[0]!;
  observe({
    type: 'scene',
    preset,
    ...(preset === 'placement-modes' && { placement, geometryRevision: snapshot.geometryRevision }),
    ...(labels || preset === 'nested-graph' || (options.lod && preset !== 'lod-flat-100k')
      ? { nested: scene }
      : {}),
    ...(labels && { labels: labels[names] }),
    maxInstances: options.lod?.maxInstances ?? null,
    nodes: scene.nodes.length,
    edges: scene.edges.length,
    origin: { u: first.u, v: first.v },
  });
}

export function observePlan({ preset, diagram, revision }: Plan) {
  observe({
    type: 'scene',
    preset,
    diagram,
    revision,
    nodes: diagram.steps.length,
    edges: diagram.connections.length,
    maxInstances: null,
    origin: { u: diagram.steps[0]!.u, v: diagram.steps[0]!.v },
  });
}

export function observePreviews(views: readonly SpecimenPreview[]) {
  observe({ type: 'previews', views });
}
