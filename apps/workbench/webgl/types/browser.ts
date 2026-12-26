import { mountAsync } from 'strategl/start';
import {
  attachAccessibility,
  attachViewportNavigation,
  createViewportCamera,
  createWebGL2Backend,
  mount,
  Prisms,
  type AccessibilityHandle,
  type EdgeHighlight,
  type FrameDetail,
  type GraphInstallation,
  type GraphOptions,
  type GraphSnapshot,
  type GraphSource,
  type GraphState,
  type InteractionController,
  type MapLabel,
  type PresentedContainer,
  type PresentedObject,
  type PresentedTarget,
  type PyramidNavigation,
  type PyramidRevealResult,
  type PyramidSceneOptions,
  type ViewportNavigationHandle,
} from 'strategl';
import type {
  LayoutGraph,
  PlanDiagram,
  PyramidEdgeReply,
  PyramidLocation,
  PyramidRef,
  PyramidSource,
  SceneSnapshot,
  WorldPack,
} from 'strategl/layout';

const camera = createViewportCamera();
const asyncMount: (
  element: HTMLElement,
  options: Parameters<typeof mount>[1],
  signal?: AbortSignal,
) => Promise<ReturnType<typeof mount>> = mountAsync;
void asyncMount;
const nav: ViewportNavigationHandle = attachViewportNavigation(
  document.createElement('div'),
  camera,
);
nav.refreshSize();
nav.dispose();
// @ts-expect-error The input surface must be an HTML element.
attachViewportNavigation({}, camera);

declare const controller: InteractionController;
const a11y: AccessibilityHandle = attachAccessibility(document.createElement('div'), {
  camera,
  controller,
});
a11y.dispose();
// @ts-expect-error The input surface must be an HTML element.
attachAccessibility({}, { camera, controller });

const backend = createWebGL2Backend(document.createElement('canvas'));
backend.dispose();
// @ts-expect-error The render surface must be an HTML canvas.
createWebGL2Backend(document.createElement('div'));

declare const scene: SceneSnapshot;
const placement = { baseKey: 'fixture', canMove: (id: string) => id !== 'locked' };
const engine = mount(document.createElement('div'), {
  scene,
  placement,
  labelsVisible: false,
  containerAccents: new Map([['root', '#123456']]),
  lod: { maxInstances: 48_000 },
  routing: true,
  onFrame: (frame: number) => void frame,
});
// @ts-expect-error The current editor belongs to the engine.
engine.placement = null;
// @ts-expect-error Placement requires an explicit authorization policy.
engine.setScene(scene, { placement: { baseKey: 'fixture' } });
// @ts-expect-error A host must check permissions synchronously.
engine.setScene(scene, { placement: { baseKey: 'fixture', canMove: () => Promise.resolve(true) } });
const labels: readonly MapLabel[] = [{ kind: 'node', id: 'n', text: 'Gate', priority: 1 }];
engine.setScene(scene, { lod: { maxInstances: 64_000 }, labels });
declare const drawing: PlanDiagram;
mount(document.createElement('div'), { scene: drawing, labelsVisible: false });
await mountAsync(document.createElement('div'), { scene: drawing, viewMode: 'plan' });
engine.setScene(drawing);
// @ts-expect-error The diagram strategy owns step positions.
mount(document.createElement('div'), { scene: drawing, placement });
// @ts-expect-error Diagram steps have no editable grid slots.
await mountAsync(document.createElement('div'), { scene: drawing, placement });
// @ts-expect-error Only a resident grid accepts placement.
engine.setScene(drawing, { placement });
// @ts-expect-error Diagram content is planar.
mount(document.createElement('div'), { scene: drawing, viewMode: 'isometric' });
// @ts-expect-error Required text belongs to the diagram.
mount(document.createElement('div'), { scene: drawing, labels });
// @ts-expect-error Adaptive map detail does not apply to a diagram.
mount(document.createElement('div'), { scene: drawing, lod: { maxInstances: 32000 } });
// @ts-expect-error Routes have already been supplied.
engine.setScene(drawing, { routing: true });
engine.setLabels(labels);
engine.setLabelsVisible(true);
// @ts-expect-error Visibility belongs to the engine, outside the installed scene.
engine.setScene(scene, { labelsVisible: false });
// @ts-expect-error A visibility change requires a boolean.
engine.setLabelsVisible(1);
engine.setScene(scene, { lod: { maxInstances: 64_000 }, labels, routing: true });
engine.setEdgeHighlight('edge');
engine.setEdgeHighlight(null);
const highlightedEdgeId: string | null = engine.highlightedEdgeId;
void highlightedEdgeId;
engine.setTargetHighlights(['n', 'c']);
// @ts-expect-error Target highlights require a dense array, not a Set.
engine.setTargetHighlights(new Set(['n']));
const highlightedTargetIds = engine.highlightedTargetIds;
// @ts-expect-error Target highlight IDs are frozen and read-only.
engine.highlightedTargetIds = [];
// @ts-expect-error Target highlight IDs array cannot be mutated.
highlightedTargetIds[0] = 'x';
const targetIdsCheck: readonly string[] = highlightedTargetIds;
void targetIdsCheck;
const presentedTarget = engine.getPresentedTarget(1, 'n');
const presentedTargetCheck: PresentedTarget | null = presentedTarget;
void presentedTargetCheck;
if (presentedTarget) {
  if (presentedTarget.kind === 'container') {
    const state: 'summary' | 'open' = presentedTarget.state;
    const parentId: string | null = presentedTarget.parentId;
    void [state, parentId];
    // @ts-expect-error PresentedContainer fields are immutable.
    presentedTarget.state = 'open';
  } else {
    const rep: 'exact' | 'peak' = presentedTarget.representation;
    const cid: string = presentedTarget.containerId;
    void [rep, cid];
    // @ts-expect-error PresentedObject fields are immutable.
    presentedTarget.representation = 'exact';
  }
  // @ts-expect-error Presented target anchor is immutable.
  presentedTarget.anchor.z = 0;
  // @ts-expect-error Presented target bounds are immutable.
  presentedTarget.bounds.minU = 0;
}
const presentedContainers = engine.getPresentedContainers(1);
const presentedContainersCheck: readonly PresentedContainer[] | null = presentedContainers;
void presentedContainersCheck;
if (presentedContainers) {
  // @ts-expect-error Presented container list is read-only.
  presentedContainers[0] = presentedContainers[0]!;
}
const presentedObjects = engine.queryPresentedObjects(1, {
  x: 0,
  y: 0,
  width: 100,
  height: 100,
});
const presentedObjectsCheck: readonly PresentedObject[] | null = presentedObjects;
void presentedObjectsCheck;
if (presentedObjects) {
  // @ts-expect-error Presented object list is read-only.
  presentedObjects[0] = presentedObjects[0]!;
}
const diagnostics: {
  readonly submittedInstances: number;
  readonly detailTransition: {
    readonly weightB: number;
    readonly active: 'a' | 'b';
    readonly submittedA: number;
    readonly submittedB: number;
  } | null;
  readonly requiredInstances: number | null;
  readonly deferredExpansions: number;
  readonly detail: FrameDetail;
  readonly edgeHighlight: EdgeHighlight | null;
} = engine.getStats();
const transition = engine.getStats().detailTransition;
if (transition) {
  // @ts-expect-error The published blend is immutable.
  transition.active = 'b';
}
const edge = engine.getStats().edgeHighlight;
if (edge) {
  // @ts-expect-error The published edge highlight status is immutable.
  edge.status = 'hidden';
}
void diagnostics;
// @ts-expect-error Routing expects a boolean opt-in; topology is carried by SceneSnapshot.
engine.setScene(scene, { routing: {} });
// @ts-expect-error A scene budget requires an instance limit.
engine.setScene(scene, { lod: {} });
// @ts-expect-error Thresholds are internal.
engine.setScene(scene, { lod: { maxInstances: 10, threshold: 1 } });
engine.patchAttribute('node', 'lit', true);
engine.setReducedMotion('system');
engine.setPreviews([
  {
    key: 'preview',
    specimenId: engine.specimens[0]!.id,
    rectCss: { x: 2, y: 3, width: 40, height: 50 },
    mode: 'plan',
  },
]);
engine.dispose();
// @ts-expect-error The runtime mount target must be an HTML element.
mount({}, { scene });

declare const input: LayoutGraph;
declare const initialSnapshot: GraphSnapshot;
// @ts-expect-error GraphSnapshot payload is opaque to callers.
void initialSnapshot.result;
const workerFactory = () => new Worker('./layout.js', { type: 'module' });
const graph: GraphSource = {
  input,
  version: initialSnapshot.version,
  initialSnapshot,
  signal: new AbortController().signal,
  workerFactory,
};
const host = document.createElement('div');
const options: GraphOptions = { lod: { maxInstances: 48_000 } };
const live = mount(host, {
  graph,
  labelsVisible: false,
  ...options,
  workerFactory,
  interaction: { selection: [] },
  onGraphState(state: GraphState) {
    const installation: GraphInstallation = state.installation;
    if (state.stage === 'revoked') {
      // @ts-expect-error A revocation does not disclose the previous graph.
      void state.version;
    } else if (state.stage === 'ready') {
      live.interaction.sync({ installation, selection: [] });
    }
  },
});
const nextToken: GraphInstallation = live.setGraph(graph, options);
const focusRevision: number = live.interaction.focusRevision;
// @ts-expect-error Only the engine can advance the focus revision.
live.interaction.focusRevision = focusRevision + 1;
void nextToken;
// @ts-expect-error Progressive graphs do not provide a complete routing layout.
live.setGraph(graph, { ...options, routing: true });
// @ts-expect-error The same restriction applies at mount.
mount(host, { ...options, graph, routing: true });
live.revokeGraph();
// @ts-expect-error A numeric attempt cannot identify a mounted installation.
live.interaction.sync({ installation: 1, selection: [] });
// @ts-expect-error A graph always needs an instance budget.
live.setGraph(graph);
// @ts-expect-error A graph always needs an instance budget, including at mount.
mount(host, { graph });
// @ts-expect-error Mount accepts exactly one source.
mount(host, { scene, graph, ...options });
// @ts-expect-error An empty source cannot produce a frame.
mount(host, {});

declare const root: PyramidRef;
const source: PyramidSource = {
  root,
  async loadPart(ref, signal) {
    const abort: AbortSignal = signal;
    const response = await fetch('/parts/' + ref.partId, { signal: abort });
    return response.arrayBuffer();
  },
  async loadEntityEdges(query, signal) {
    const abort: AbortSignal = signal;
    const response = await fetch('/edges', {
      method: 'POST',
      body: JSON.stringify(query),
      signal: abort,
    });
    return (await response.json()) as PyramidEdgeReply;
  },
  async locate(id, signal) {
    const abort: AbortSignal = signal;
    const response = await fetch('/location/' + encodeURIComponent(id), { signal: abort });
    return (await response.json()) as PyramidLocation | null;
  },
};
const map = {
  source,
  limits: { maxBytes: 2_097_152, maxRecords: 32_768 },
  cache: { maxBytes: 33_554_432, maxRecords: 1_048_576 },
};
const lod = { maxInstances: 32_000 };
const layoutWorldPack: WorldPack = Prisms;
const pyramidOptions: PyramidSceneOptions = { lod, worldPack: layoutWorldPack };
const named = { lod, labels };
const routed = { lod, routing: true };
const editing = { lod, placement };
await mountAsync(host, { scene, ...editing });
// @ts-expect-error Progressive delivery cannot expose or edit a partial grid.
live.setGraph(graph, editing);
// @ts-expect-error Graph mounting must also reject the editor through a variable.
mount(host, { graph, ...editing });
// @ts-expect-error Placement belongs to a resident snapshot.
mount(host, { scene: map, ...editing });
// @ts-expect-error Asynchronous startup uses the same source restrictions.
await mountAsync(host, { scene: map, ...editing });
// @ts-expect-error Precomputed maps cannot install the editor.
live.setScene(map, editing);
// @ts-expect-error Graph sources do not accept snapshot labels, even through a variable.
live.setGraph(graph, named);
// @ts-expect-error Only a placed snapshot accepts map labels.
mount(host, { scene: map, ...named });
// @ts-expect-error A precomputed map does not provide a complete routing layout.
mount(host, { scene: map, ...routed });
// @ts-expect-error The graph mount has no snapshot owners.
mount(host, { graph, ...named });
const explorer = mount(document.createElement('div'), {
  scene: map,
  labelsVisible: true,
  lod,
  onPyramidStateChange(status) {
    const state: 'loading' | 'ready' | 'error' = status.state;
    const error: Error | null = status.error;
    void [state, error];
    if (status.state === 'ready') {
      const active: number = status.detail.pending;
      const operation: 'locate' | 'part' | undefined = status.detail.lastError?.operation;
      void [active, operation];
    }
  },
});
const navigation: PyramidNavigation | null = explorer.pyramid;
// @ts-expect-error Graph installation does not set presentation preferences.
live.setGraph(graph, { lod, labelsVisible: true });
// @ts-expect-error Pyramid installation does not set presentation preferences.
explorer.setScene(map, { lod, labelsVisible: true });
if (navigation) {
  // @ts-expect-error Only the engine controls label visibility.
  void navigation.setLabelsVisible;
  const pending: Promise<PyramidRevealResult> = navigation.reveal('node', {
    signal: new AbortController().signal,
  });
  await pending;
  const page = await navigation.loadEntityEdges({ kind: 'adjacent', entityId: 'node' });
  if (page.status === 'page' && !page.complete) {
    navigation.setEdgeHighlight(page.edges[0]!);
    await navigation.reveal(page.edges[0]!.target);
    await navigation.loadEntityEdges({ kind: 'continue', continuation: page.continuation });
  }
  explorer.interaction.sync({ installation: navigation, selection: ['node'] });
}
// @ts-expect-error The current navigation handle is owned by the engine.
explorer.pyramid = null;
// @ts-expect-error Per-part limits do not define the cache capacity.
explorer.setScene({ source, limits: map.limits }, pyramidOptions);
const loadPart = source.loadPart.bind(source);
const locate = source.locate.bind(source);
const loadEntityEdges = source.loadEntityEdges.bind(source);
// @ts-expect-error An ID lookup is required even if callers can supply a location.
explorer.setScene({ ...map, source: { root, loadPart, loadEntityEdges } }, pyramidOptions);
// @ts-expect-error Even a map without edges must provide explicit empty replies.
explorer.setScene({ ...map, source: { root, loadPart, locate } }, pyramidOptions);
explorer.setScene(null);
explorer.setWorldPack(layoutWorldPack);
explorer.setScene(map, pyramidOptions);
// @ts-expect-error Precomputed maps do not accept names for local owners.
explorer.setScene(map, named);
// @ts-expect-error A replacement map cannot opt in to snapshot routing.
explorer.setScene(map, routed);
// @ts-expect-error Replacing with a pyramid map requires an explicit lod budget.
explorer.setScene(map);
const target = explorer.interaction.getTarget('peak');
if (target?.storage === 'pyramid' && target.kind !== 'container') {
  const row: number = target.address.row;
  const addressSource: 'object' | 'peak' = target.address.source;
  void [row, addressSource, target.fragmentId, target.version.access];
  // @ts-expect-error A pyramid address does not borrow a chunk from a snapshot.
  void target.address.chunk;
  // @ts-expect-error A pyramid address uses source ('object' | 'peak'), not table kind.
  void target.address.kind;
}
// @ts-expect-error Opening a map requires an explicit budget.
mount(document.createElement('div'), { scene: map });
// @ts-expect-error An external accent map requires a full snapshot.
mount(document.createElement('div'), { scene: map, lod, containerAccents: new Map() });
// @ts-expect-error A source installation cannot supply external container colors.
explorer.setScene(map, { lod, containerAccents: new Map() });
explorer.dispose();
