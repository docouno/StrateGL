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
  type EdgeHighlight,
  type EdgeRouteResult,
  type EdgeRouter,
  type FocusAnnouncementEvent,
  type FocusChangeEvent,
  type FocusTargetInfo,
  type FrameClock,
  type FrameDetail,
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
// @ts-expect-error Edge routing runtime functions must not leak into the root entry point.
import type { createEdgeRouter as LeakedEdgeRouterFunction } from 'strategl';
// @ts-expect-error Internal snapshot schema version constant must not leak into public types.
import type { SNAPSHOT_VERSION as LeakedRootSnapshotVersion } from 'strategl';
// @ts-expect-error Internal snapshot schema version constant must not leak into layout types.
import type { SNAPSHOT_VERSION as LeakedLayoutSnapshotVersion } from 'strategl/layout';
import {
  buildSpatialIndex,
  createEdgeRouter,
  getTransferList,
  layoutGraph,
  packScene,
  type EdgeRouteResult as LayoutEdgeRouteResult,
  type EdgeRouter as LayoutEdgeRouter,
  type SceneSnapshot,
} from 'strategl/layout';

declare const leakedGraph: LeakedGraphFunction;
declare const leakedRouter: LeakedEdgeRouterFunction;
declare const leakedRootVersion: LeakedRootSnapshotVersion;
declare const leakedLayoutVersion: LeakedLayoutSnapshotVersion;
declare const input: LayoutGraph;
declare const options: LayoutOptions;
const layout: GraphLayout = layoutGraph(input, options);
const leaves: readonly LayoutLeaf[] = layout.leaves;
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
  layoutRouteResult,
  packScene(layout),
  packScene(layout.scene),
];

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
const schema: 4 = snapshot.schemaVersion;
const snapshotLeaves: readonly LayoutLeaf[] = snapshot.leaves;
const widths: Float64Array = snapshot.chunks[0]!.nodes.spanU;
void [schema, snapshotLeaves, widths];
// @ts-expect-error Chunk.attributeRevision is owned by SnapshotHandle and readonly to consumers.
snapshot.chunks[0]!.attributeRevision = 1;
const index: SpatialIndex = buildSpatialIndex(snapshot);
const cameraView: CameraView = frame.camera;
queryFrustumChunks(index, cameraView, { out: [] });
getTransferList(snapshot);
getTransferList(index);

declare const runtime: ReturnType<typeof mount>;
const frameId: number = runtime.getStats().frameId;
const edgeHighlight: EdgeHighlight | null = runtime.getStats().edgeHighlight;
const frameDetail: FrameDetail = runtime.getStats().detail;
const highlightedEdgeId: string | null = runtime.highlightedEdgeId;
void [frameId, edgeHighlight, frameDetail, highlightedEdgeId];
const result: PickResult = pick({ snapshot, index, camera: cameraView, world, xCss: 0, yCss: 0 });
const revision: number = result.geometryRevision;
// @ts-expect-error PickResult.worldPoint is readonly to match its frozen runtime object.
result.worldPoint.u = 0;
const face: PickFace | undefined =
  result.kind === 'node' || result.kind === 'landmark' ? result.face : undefined;
const controller = createInteractionController({
  snapshot,
  onHoverChange: (event: HoverChangeEvent) => {
    void [event.previousId, event.previous, event.next, event.hit, event.source];
  },
  onSelectionChange: (event: SelectionChangeEvent) => {
    void [event.previous, event.next, event.target, event.hit, event.mode, event.source];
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
