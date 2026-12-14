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
import {
  buildLayoutPyramid,
  buildSpatialIndex,
  openPyramidPart,
  type PyramidIndexInfo,
  type PyramidSource,
  type PyramidVersion,
  getTransferList,
  layoutGraph,
  packScene,
  type SceneSnapshot,
  type WorldPack as LayoutWorldPack,
} from 'strategl/layout';

declare const leakedGraph: LeakedGraphFunction;
declare const input: LayoutGraph;
declare const options: LayoutOptions;
const layout: GraphLayout = layoutGraph(input, options);
const leaves: readonly LayoutLeaf[] = layout.leaves;
void [leakedGraph, leaves, packScene(layout.scene)];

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
const result = pick({ snapshot, index, camera: cameraView, world, xCss: 0, yCss: 0 });
const resultAsUnion: PickResult = result;
void resultAsUnion;
const revision: number = result.geometryRevision;
declare const version: PyramidVersion;
const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const parts = new Map<number, ArrayBuffer>();
const root = buildLayoutPyramid(input, { version, limits, layout: options }, (ref, part) => {
  parts.set(ref.partId, part);
});
const part = openPyramidPart(parts.get(root.partId)!, { kind: 'root', ref: root }, limits);
const indexInfo: PyramidIndexInfo = part.index;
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
};
void source;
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
