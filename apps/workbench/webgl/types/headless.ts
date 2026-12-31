import { mountAsync } from 'strategl/start';
import {
  compileWorldPack,
  createFrameLoop,
  createInteractionController,
  createViewportCamera,
  pick,
  queryFrustumChunks,
  type AbortSignalLike,
  type AssemblyDetail,
  type AssemblyLocalBox,
  type AssemblyRole,
  type AssemblyScale,
  type BackgroundClickEvent,
  type Bounds,
  type CameraView,
  type EdgeHighlight,
  type EdgeRouteResult,
  type EdgeRouter,
  type ControlledInteractionState,
  type Engine,
  type FocusAnnouncementEvent,
  type FocusChangeEvent,
  type FocusTargetInfo,
  type FrameClock,
  type FrameDetail,
  type GraphInstallation,
  type GraphSnapshot,
  type GraphSource,
  type GraphState,
  type GraphVersion,
  type HighlightTarget,
  type LayoutGraph,
  type LayoutStrategy,
  type PlanDiagram,
  type DiagramStep,
  type LayoutLeaf,
  type LayoutOptions,
  type GraphLayout,
  type HoverChangeEvent,
  type InteractionTarget,
  type MapLabel,
  type PickFace,
  type PickResult,
  PlacementError,
  type PlacementBeginResult,
  type PlacementChange,
  type PlacementEditor,
  type PlacementErrorCode,
  type PlacementOptions,
  type PlacementPreview,
  type PlacementReason,
  type PlacementResult,
  type PresentedCamera,
  type PyramidEdgeEnd,
  type PyramidEdgeRequest,
  type PyramidEdgeResult,
  type PyramidLabel as RootPyramidLabel,
  type PyramidNavigation,
  type PyramidRevealResult,
  type RenderBackend,
  type RenderFrame,
  type SelectionChangeEvent,
  type SpatialIndex,
  type VolumeBatch,
  type WorldFieldConfig,
  type WorldFieldView,
  type WorldPack,
  type WorldTheme,
  Prisms,
} from 'strategl';
// @ts-expect-error Layout runtime functions must not leak into the root entry point even as types.
import type { buildSpatialIndex as LeakedBuildSpatialIndex } from 'strategl';
// @ts-expect-error Graph layout is available only through the headless subpath.
import type { layoutGraph as LeakedGraphFunction } from 'strategl';
// @ts-expect-error Edge routing runtime functions must not leak into the root entry point.
import type { createEdgeRouter as LeakedEdgeRouterFunction } from 'strategl';
// @ts-expect-error Internal snapshot schema version constant must not leak into public types.
import type { SNAPSHOT_VERSION as LeakedRootSnapshotVersion } from 'strategl';
// @ts-expect-error Internal snapshot schema version constant must not leak into layout types.
import type { SNAPSHOT_VERSION as LeakedLayoutSnapshotVersion } from 'strategl/layout';
// @ts-expect-error The shape table is internal. Use DiagramStep['shape'].
import type { diagramShapes as RootShapes } from 'strategl';
// @ts-expect-error The same applies to the headless entry point.
import type { diagramShapes as LayoutShapes } from 'strategl/layout';
// @ts-expect-error Worker delivery payloads stay on the worker subpath.
import type { CompleteDelivery as LeakedCompleteDelivery } from 'strategl';
import {
  buildLayoutPyramid,
  buildSpatialIndex,
  createEdgeRouter,
  openPyramidPart,
  type PyramidEdge,
  type PyramidEdgeCost,
  type PyramidEdgeHeader,
  type PyramidEdgeReply,
  type PyramidIndexInfo,
  type PyramidLabel,
  type PyramidOptions,
  pyramidEdgeHeaderCost,
  pyramidEdgeRowCost,
  pyramidEdgeReplyCost,
  type PyramidLocation,
  type PyramidSource,
  type PyramidVersion,
  getTransferList,
  diagramReadingZoom,
  type DiagramStep as LayoutStep,
  layoutDiagram,
  layoutGraph,
  packScene,
  type EdgeRouteResult as LayoutEdgeRouteResult,
  type EdgeRouter as LayoutEdgeRouter,
  PlacementError as LayoutPlacementError,
  type LayoutBranch,
  type LayoutContact,
  type LayoutPatch,
  type LayoutTransaction,
  type LocalLayoutOptions,
  type NodePosition,
  type NodePlace,
  type NodeSlot,
  type PlacementErrorCode as LayoutPlacementErrorCode,
  type PlacementMode,
  type PlacementState,
  type PlacementStep,
  type PlacementSteps,
  type PriorPlace,
  type SceneSnapshot,
  type WorldPack as LayoutWorldPack,
} from 'strategl/layout';
import {
  createWorkerTransport,
  installLayoutWorker,
  type CompleteDelivery as WorkerCompletion,
  type OverviewDelivery,
  type WorkerRun,
  type WorkerTransport,
} from 'strategl/worker';

declare const leakedGraph: LeakedGraphFunction;
declare const leakedRouter: LeakedEdgeRouterFunction;
declare const leakedRootVersion: LeakedRootSnapshotVersion;
declare const leakedLayoutVersion: LeakedLayoutSnapshotVersion;
declare const input: LayoutGraph;
declare const options: LayoutOptions;
void mountAsync;
declare const strategy: LayoutStrategy<{ title: string }>;
const diagram: PlanDiagram = layoutDiagram({ title: 'Entry' }, strategy, { geometryRevision: 7 });
const zoom: number = diagramReadingZoom;
const outlines: DiagramStep['shape'][] = [
  'rectangle',
  'diamond',
  'hexagon',
  'pentagon-up',
  'pentagon-down',
  'pentagon-up-marked',
  'pentagon-down-marked',
  'capsule',
];
declare const internalShapes: [typeof RootShapes, typeof LayoutShapes];
void internalShapes;
const layoutShapes: LayoutStep['shape'][] = outlines;
// @ts-expect-error The shape set is closed.
layoutShapes.push('circle');
void zoom;
// @ts-expect-error The strategy defines the input shape.
layoutDiagram({ title: 2 }, strategy);
// @ts-expect-error Output data is readonly.
diagram.steps[0]!.ports[0]!.v = 1;
const local: LocalLayoutOptions = {
  ...options,
  placementMode: (parent) => (parent.parentId === null ? 'docked' : 'continuous'),
};
const layout: GraphLayout = layoutGraph(input, local);
const leaves: readonly LayoutLeaf[] = layout.leaves;
const branches: readonly LayoutBranch[] = layout.branches;
const mode: PlacementMode = branches[0]!.mode;
const contact: LayoutContact = branches[0]!.contacts[0]!;
// @ts-expect-error Only synchronous placement modes can be selected.
layoutGraph(input, { placementMode: () => Promise.resolve('continuous') });
// @ts-expect-error Contacts cannot be edited in place.
contact.portal = null;
const router: EdgeRouter = createEdgeRouter(layout);
const layoutRouter: LayoutEdgeRouter = router;
const routeResult: EdgeRouteResult = layoutRouter.route('edge');
const layoutRouteResult: LayoutEdgeRouteResult = routeResult;
void [
  leakedGraph,
  leakedRouter,
  leakedRootVersion,
  leakedLayoutVersion,
  leaves,
  mode,
  layoutRouteResult,
  packScene(layout),
  packScene(layout.scene),
];

// All three entry points are importable with only the ECMAScript library.
declare const version: GraphVersion;
const graph: GraphSource = { input, version, layout: options };
// @ts-expect-error A local selector cannot be passed through a progressive graph.
const graphLayout: GraphSource['layout'] = local;
// @ts-expect-error Workers cannot run local placement selectors.
const workerLayout: WorkerRun['layout'] = local;
// @ts-expect-error Pyramid parts do not carry local placement topology.
const pyramidLayout: PyramidOptions['layout'] = local;
void [graphLayout, workerLayout, pyramidLayout];
declare const progress: GraphState;
if (progress.stage === 'failed') {
  const reason: string = progress.reason;
  void reason;
}
declare const cache: GraphSnapshot;
declare const leakedDelivery: LeakedCompleteDelivery;
declare const overview: Parameters<WorkerRun['onOverview']>[0];
declare const completed: Parameters<WorkerRun['onComplete']>[0];
const preview: OverviewDelivery = overview;
const completion: WorkerCompletion = completed;
const transport: WorkerTransport = createWorkerTransport();
void [graph, cache, leakedDelivery, installLayoutWorker, preview, completion];
transport.dispose();

declare const leakedLayoutFn: LeakedBuildSpatialIndex;
void leakedLayoutFn;

declare const clock: FrameClock;
const loop = createFrameLoop(() => {}, clock);
const camera = createViewportCamera({ now: () => clock.now(), invalidate: loop.invalidate });
declare const bounds: Bounds;
// @ts-expect-error Bounds fields are readonly to match snapshot immutability.
bounds.minU = 0;
camera.fitBounds(bounds);
loop.dispose();

declare const backend: RenderBackend;
declare const frame: RenderFrame;
backend.draw(frame);

const theme: WorldTheme = 'dark';
const detail: AssemblyDetail = 'full';
const field: WorldFieldConfig = Prisms.field;
const declaration: WorldPack = { ...Prisms, field };
const headlessPack: LayoutWorldPack = declaration;
void headlessPack;
const world = compileWorldPack(declaration);
declare const snapshot: SceneSnapshot;
const schema: 5 = snapshot.schemaVersion;
const snapshotLeaves: readonly LayoutLeaf[] = snapshot.leaves;
const snapshotBranches: readonly LayoutBranch[] = snapshot.branches;
const widths: Float64Array = snapshot.chunks[0]!.nodes.spanU;
void [schema, snapshotLeaves, snapshotBranches, widths];
// @ts-expect-error Chunk.attributeRevision is owned by SnapshotHandle and readonly to consumers.
snapshot.chunks[0]!.attributeRevision = 1;
const index: SpatialIndex = buildSpatialIndex(snapshot);
const cameraView: CameraView = frame.camera;
queryFrustumChunks(index, cameraView, { out: [] });
getTransferList(snapshot);
getTransferList(index);

declare const runtime: Engine;
const destination: NodeSlot = { explicitContainerId: 'root', localU: 1, localV: 19 };
const placement: PlacementOptions = {
  baseKey: 'fixed-grid',
  canMove: (id) => id !== 'locked',
  canSwap: (steps, action) =>
    steps[0].nodeId !== steps[1].nodeId && (action === 'undo' || steps[0].to.pinned),
  onInstall: (active: PlacementEditor) => void active.revision,
  onPreview: (value: PlacementPreview | null) => void value?.target,
  onChange: (value: PlacementChange, active: PlacementEditor) =>
    void [value.transaction.inverse, active.revision],
};
const placementErrorCode: PlacementErrorCode = 'invalid-initial';
const layoutPlacementErrorCode: LayoutPlacementErrorCode = placementErrorCode;
const placementErrorCheck: boolean = PlacementError === LayoutPlacementError;
void [layoutPlacementErrorCode, placementErrorCheck];
const installedEditor: PlacementEditor | null = runtime.setScene(snapshot, { placement });
const editor: PlacementEditor | null = installedEditor ?? runtime.placement;
if (editor) {
  const getUnbound: (id: string) => NodePlace | null = editor.get;
  const beginUnbound: (id: string) => PlacementBeginResult = editor.begin;
  const place: NodePlace | null = getUnbound('node');
  const started: PlacementBeginResult = beginUnbound('node');
  const cancelled: boolean = editor.cancel();
  const swap: PlacementResult = editor.swap('a', 'b', editor.revision);
  // @ts-expect-error Exchanges require the expected revision.
  editor.swap('a', 'b');
  void swap;
  const result: PlacementResult = editor.move('node', destination);
  if (result.ok) {
    const tx: LayoutTransaction = result.transaction;
    const steps: PlacementSteps = tx.inverse;
    const inverse: PlacementStep = steps[0];
    const initial: PlacementState = editor.save();
    const patch: LayoutPatch = initial.patch;
    const displaced: readonly NodePosition[] = initial.automaticSlots;
    const prior: PriorPlace | undefined = initial.undoOf?.[0];
    void [displaced, prior];
    const pins: readonly NodePosition[] = patch.nodePins;
    // @ts-expect-error Saved changes and transaction slots are immutable.
    inverse.to.slot.localV = 0;
    // @ts-expect-error The saved list is readonly.
    initial.patch.nodePins[0] = pins[0]!;
    runtime.setScene(snapshot, { placement: { ...placement, initial } });
    runtime.placement?.undo(tx);
  } else {
    const rejection: PlacementReason = result.reason;
    void rejection;
  }
  void [place, started, cancelled];
}
const shown: PresentedCamera | null = runtime.getPresentedCamera();
if (shown) {
  const projection = createViewportCamera(shown);
  const hit: PickResult | null = runtime.pickPresented(shown.frameId, 10, 20);
  void [projection, hit];
  // @ts-expect-error Presented cameras are immutable values.
  shown.frameId = 0;
  // @ts-expect-error Both coordinates and the frame ID are required.
  runtime.pickPresented(10, 20);
}
const frameId: number = runtime.getStats().frameId;
const edgeHighlight: EdgeHighlight | null = runtime.getStats().edgeHighlight;
const frameDetail: FrameDetail = runtime.getStats().detail;
const highlightedEdgeId: string | null = runtime.highlightedEdgeId;
void [frameId, edgeHighlight, frameDetail, highlightedEdgeId];
const result = pick({ snapshot, index, camera: cameraView, world, xCss: 0, yCss: 0 });
const resultAsUnion: PickResult = result;
void resultAsUnion;
const revision: number = result.geometryRevision;
declare const pyramidVersion: PyramidVersion;
const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const parts = new Map<number, ArrayBuffer>();
const locations = new Map<string, PyramidLocation>();
const root = buildLayoutPyramid(
  input,
  {
    version: pyramidVersion,
    limits,
    layout: options,
    labelFor(id, kind) {
      const owner: PyramidLabel['kind'] = kind;
      return owner === 'node' ? { text: id, priority: 1 } : undefined;
    },
    onLocation(id, terminal) {
      locations.set(id, { version: pyramidVersion, id, terminal });
    },
  },
  (ref, part) => {
    parts.set(ref.partId, part);
  },
);
const part = openPyramidPart(parts.get(root.partId)!, { kind: 'root', ref: root }, limits);
const indexInfo: PyramidIndexInfo = part.index;
const packetLabel: RootPyramidLabel = part.labels[0]!;
const mapLabel: MapLabel = packetLabel;
void mapLabel;
// @ts-expect-error Packet labels are immutable.
part.labels[0]!.text = 'Changed';
// @ts-expect-error A corridor is not a packet owner.
const corridor: PyramidLabel = { ...packetLabel, kind: 'corridor' };
void corridor;
void [indexInfo.byteLength, indexInfo.leafCount, indexInfo.nodeCount, indexInfo.levelCount];
// @ts-expect-error Cell runs are immutable readonly number arrays.
part.summary.cells[0]!.runs[0] = 0;
const child = part.children[0]!;
openPyramidPart(parts.get(child.ref.partId)!, { kind: 'child', entry: child }, limits);
// @ts-expect-error Child validation requires the full entry from its parent.
openPyramidPart(parts.get(child.ref.partId)!, { kind: 'child', ref: child.ref }, limits);
const pyramidHit = pick({ part, camera: cameraView, world, xCss: 0, yCss: 0 });
if (pyramidHit.kind === 'node') {
  const identity: PyramidVersion = pyramidHit.address.version;
  const addressSource: 'object' | 'peak' = pyramidHit.address.source;
  void [identity, addressSource, pyramidHit.address.row, pyramidHit.partId, pyramidHit.fragmentId];
  // @ts-expect-error A hidden ancestor has no local fragment ordinal.
  void pyramidHit.fragmentIndex;
}
const source: PyramidSource = {
  root,
  loadPart(ref, signal) {
    // DOM-free compilation has no ambient AbortSignal dependency.
    void signal;
    return Promise.resolve(parts.get(ref.partId)!.slice());
  },
  loadEntityEdges(query, signal) {
    void signal;
    const header: PyramidEdgeHeader = query;
    const cost: PyramidEdgeCost = pyramidEdgeHeaderCost(header);
    void cost;
    return Promise.reject(new Error('No edge reads expected'));
  },
  locate(id, signal) {
    void signal;
    return Promise.resolve(locations.get(id) ?? null);
  },
};
declare const signal: AbortSignalLike;
runtime.setScene(diagram);
runtime.setDiagramHighlight(['one', 'two'] as const);
runtime.setDiagramHighlight([]);
// @ts-expect-error A diagram highlight is a collection of connection IDs.
runtime.setDiagramHighlight('one');
runtime.setScene({ source, limits, cache: limits }, { lod: { maxInstances: 32_000 } });
const navigation: PyramidNavigation | null = runtime.pyramid;
if (navigation) {
  const location = locations.get('node')!;
  const pending: Promise<PyramidRevealResult> = navigation.reveal(location, { signal });
  // @ts-expect-error A location is a target, never an option.
  await navigation.reveal('node', { location, signal });
  const request: PyramidEdgeRequest = { kind: 'edge', edgeId: 'e' };
  const result: PyramidEdgeResult = await navigation.loadEntityEdges(request, { signal });
  if (result.status === 'found') {
    const end: PyramidEdgeEnd = result.edge.target;
    navigation.setEdgeHighlight(result.edge);
    await navigation.reveal(end, { signal });
    const row: PyramidEdgeCost = pyramidEdgeRowCost(result.edge);
    const total: PyramidEdgeCost = pyramidEdgeReplyCost({
      ...result,
      ...request,
      version: location.version,
    });
    void [row, total];
    // @ts-expect-error The engine takes a local snapshot edge ID.
    runtime.setEdgeHighlight(result.edge);
  }
  await pending;
  navigation.retry();
  runtime.interaction.sync({ installation: navigation, selection: ['node'] });
  // @ts-expect-error Addresses belong to an immutable publication.
  location.terminal = 2;
}
// @ts-expect-error PickResult.worldPoint is readonly to match its frozen runtime object.
result.worldPoint.u = 0;
const face: PickFace | undefined =
  result.kind === 'node' || result.kind === 'landmark' ? result.face : undefined;
const controller = createInteractionController({
  snapshot,
  onHoverChange: (event: HoverChangeEvent) => {
    const token: GraphInstallation | PyramidNavigation | undefined = event.installation;
    void [event.previousId, event.previous, event.next, event.hit, event.source, token];
  },
  onSelectionChange: (event: SelectionChangeEvent) => {
    const token: GraphInstallation | PyramidNavigation | undefined = event.installation;
    void [event.previous, event.next, event.target, event.hit, event.mode, event.source, token];
  },
  onBackgroundClick: (event: BackgroundClickEvent) => {
    void [event.worldPoint, event.previousSelection, event.clearRequested, event.source];
  },
  onFocusChange: (event: FocusChangeEvent) => {
    if (event.next) {
      camera.fitBounds(event.next.bounds);
    }
  },
});
controller.applyHoverHit(result);
declare const installation: GraphInstallation;
const proposal: ControlledInteractionState = { installation, selection: ['node'] };
runtime.interaction.sync(proposal);
// @ts-expect-error Standalone controllers cannot accept a graph installation.
controller.sync(proposal);
// @ts-expect-error Snapshot interaction controllers reject pyramid pick results.
controller.applyHoverHit(pyramidHit);
// @ts-expect-error Snapshot interaction controllers reject pyramid pick results.
controller.applyClickHit(pyramidHit);
const subscribeUnbound: (listener: () => void) => () => void = controller.subscribe;
const getHighlightsUnbound: () => readonly HighlightTarget[] = controller.getHighlights;
const highlights: readonly HighlightTarget[] = getHighlightsUnbound();
const unsubscribe = subscribeUnbound(() => {});
unsubscribe();
const target: InteractionTarget | null = controller.getTarget('node');
if (target) {
  const targetRevision: number = target.geometryRevision;
  void targetRevision;
  camera.fitBounds(target.bounds);
}
declare const focusInfo: FocusTargetInfo;
const announcement: FocusAnnouncementEvent = { type: 'focus', target: focusInfo };
void [revision, face, highlights, target, announcement];
const view: WorldFieldView = { mode: 'plan', theme, cellPitchCss: 24 };
const style = world.fieldStyle(view);
void style.contact.radiusWorld;

const [item] = world.specimens;
if (item) {
  const role: AssemblyRole | undefined = item.roles[0];
  void role;
  const instance = world.resolve({
    source: { type: 'specimen', id: item.id },
    view,
    detail,
  });
  const scale: AssemblyScale = instance.scale;
  const localBox: AssemblyLocalBox | undefined =
    instance.silhouette.type === 'boxes' ? instance.silhouette.boxes[0] : undefined;
  void localBox;
  const [part] = instance.parts;
  if (part) {
    const batch: VolumeBatch = {
      template: part.template,
      material: part.material,
      geometry: new Float64Array([0, 0, 0, ...scale]),
      attributes: new Float32Array([...part.tint, instance.emissive]),
    };
    backend.setChunk('specimen', {
      originU: 0,
      originV: 0,
      geometryRevision: 0,
      volumes: [batch],
    });
  }
}

export function cachedParts(value: GraphSnapshot) {
  // @ts-expect-error GraphSnapshot payload is opaque to callers.
  void value.result;
  return [value.format, value.version] as const;
}

// Exported return-type probes catch TS4058 when unexported interfaces leak through public types.
export function pickSnapshotProbe(query: Parameters<typeof pick>[0]) {
  return pick(query);
}
export function pickDirectProbe() {
  return pick({ snapshot, index, camera: cameraView, world, xCss: 0, yCss: 0 });
}
export function pickPyramidProbe() {
  return pick({ part, camera: cameraView, world, xCss: 0, yCss: 0 });
}
export function packetLabelsProbe() {
  return part.labels;
}
export function labelForProbe(options: PyramidOptions) {
  return options.labelFor;
}
export function targetProbe(id: string) {
  return controller.getTarget(id);
}
export function highlightsProbe() {
  return controller.getHighlights();
}
export function runtimeTargetProbe(id: string) {
  return runtime.interaction.getTarget(id);
}
export function runtimeInteractionProbe() {
  return runtime.interaction;
}
export function navigationProbe() {
  return runtime.pyramid;
}
export function edgeHeaderProbe(header: PyramidEdgeHeader) {
  return pyramidEdgeHeaderCost(header);
}
export function edgeRowProbe(row: PyramidEdge) {
  return pyramidEdgeRowCost(row);
}
export function edgeReplyProbe(reply: PyramidEdgeReply) {
  return pyramidEdgeReplyCost(reply);
}
export function failedGraphStateProbe(state: GraphState) {
  return state.stage === 'failed' ? state : null;
}

// @ts-expect-error Pricing functions are available only on the layout subpath.
import type { pyramidEdgeHeaderCost as RootHeader } from 'strategl';
// @ts-expect-error Pricing functions are available only on the layout subpath.
import type { pyramidEdgeRowCost as RootRow } from 'strategl';
// @ts-expect-error Pricing functions are available only on the layout subpath.
import type { pyramidEdgeReplyCost as RootReply } from 'strategl';
declare const leakedCosts: [RootHeader, RootRow, RootReply];
void leakedCosts;
