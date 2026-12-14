import {
  compileWorldPack,
  createFrameLoop,
  createInteractionController,
  createViewportCamera,
  type mount,
  pick,
  queryFrustumChunks,
  type AssemblyDetail,
  type AssemblyLocalBox,
  type AssemblyRole,
  type AssemblyScale,
  type BackgroundClickEvent,
  type Bounds,
  type CameraView,
  type FocusAnnouncementEvent,
  type FocusChangeEvent,
  type FocusTargetInfo,
  type FrameClock,
  type GraphInstallation,
  type GraphSnapshot,
  type GraphSource,
  type GraphVersion,
  type HighlightTarget,
  type LayoutGraph,
  type LayoutLeaf,
  type LayoutOptions,
  type GraphLayout,
  type HoverChangeEvent,
  type InteractionTarget,
  type PickFace,
  type PickResult,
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
// @ts-expect-error Worker delivery payloads stay on the worker subpath.
import type { CompleteDelivery as LeakedCompleteDelivery } from 'strategl';
import {
  buildSpatialIndex,
  getTransferList,
  layoutGraph,
  packScene,
  type SceneSnapshot,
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
declare const input: LayoutGraph;
declare const options: LayoutOptions;
const layout: GraphLayout = layoutGraph(input, options);
const leaves: readonly LayoutLeaf[] = layout.leaves;
void [leakedGraph, leaves, packScene(layout.scene)];

// All three entry points are importable with only the ECMAScript library.
declare const version: GraphVersion;
const graph: GraphSource = { input, version, layout: options };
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
const world = compileWorldPack(declaration);
declare const snapshot: SceneSnapshot;
const schema: 3 = snapshot.schemaVersion;
const widths: Float64Array = snapshot.chunks[0]!.nodes.spanU;
void [schema, widths];
// @ts-expect-error Chunk.attributeRevision is owned by SnapshotHandle and readonly to consumers.
snapshot.chunks[0]!.attributeRevision = 1;
const index: SpatialIndex = buildSpatialIndex(snapshot);
const cameraView: CameraView = frame.camera;
queryFrustumChunks(index, cameraView, { out: [] });
getTransferList(snapshot);
getTransferList(index);

declare const runtime: ReturnType<typeof mount>;
const frameId: number = runtime.getStats().frameId;
void frameId;
const result: PickResult = pick({ snapshot, index, camera: cameraView, world, xCss: 0, yCss: 0 });
const revision: number = result.geometryRevision;
// @ts-expect-error PickResult.worldPoint is readonly to match its frozen runtime object.
result.worldPoint.u = 0;
const face: PickFace | undefined =
  result.kind === 'node' || result.kind === 'landmark' ? result.face : undefined;
const controller = createInteractionController({
  snapshot,
  onHoverChange: (event: HoverChangeEvent) => {
    const token: GraphInstallation | undefined = event.installation;
    void [event.previousId, event.previous, event.next, event.hit, event.source, token];
  },
  onSelectionChange: (event: SelectionChangeEvent) => {
    const token: GraphInstallation | undefined = event.installation;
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
const subscribeUnbound: (listener: () => void) => () => void = controller.subscribe;
const getHighlightsUnbound: () => readonly HighlightTarget[] = controller.getHighlights;
const highlights: readonly HighlightTarget[] = getHighlightsUnbound();
const unsubscribe = subscribeUnbound(() => {});
unsubscribe();
const target: InteractionTarget | null = controller.getTarget('node');
if (target) {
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
