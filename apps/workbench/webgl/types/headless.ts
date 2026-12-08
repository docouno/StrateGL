import {
  compileWorldPack,
  createFrameLoop,
  createInteractionController,
  createViewportCamera,
  pick,
  queryFrustumChunks,
  type AssemblyDetail,
  type AssemblyLocalBox,
  type AssemblyRole,
  type AssemblyScale,
  type Bounds,
  type CameraView,
  type FocusAnnouncementEvent,
  type FocusTargetInfo,
  type FrameClock,
  type HighlightTarget,
  type InteractionTarget,
  type PickResult,
  type RenderBackend,
  type RenderFrame,
  type SpatialIndex,
  type VolumeBatch,
  type WorldFieldConfig,
  type WorldFieldView,
  type WorldPack,
  type WorldTheme,
  Prisms,
} from 'strategl';
import {
  buildSpatialIndex,
  getSpatialIndexTransferList,
  type SceneSnapshot,
} from 'strategl/layout';

declare const clock: FrameClock;
const loop = createFrameLoop(() => {}, clock);
const camera = createViewportCamera({ now: () => clock.now(), invalidate: loop.invalidate });
declare const bounds: Bounds;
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
const index: SpatialIndex = buildSpatialIndex(snapshot);
const cameraView: CameraView = frame.camera;
queryFrustumChunks(index, cameraView, { out: [] });
getSpatialIndexTransferList(index);
const result: PickResult = pick({ snapshot, index, camera: cameraView, world, xCss: 0, yCss: 0 });
const controller = createInteractionController({ snapshot });
controller.applyHoverHit(result);
const highlights: readonly HighlightTarget[] = controller.getHighlights();
const target: InteractionTarget | null = controller.getTarget('node');
declare const focusInfo: FocusTargetInfo;
const announcement: FocusAnnouncementEvent = { type: 'focus', target: focusInfo };
void [highlights, target, announcement];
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
      attributeRevision: 0,
      volumes: [batch],
    });
  }
}
