import metadata from '../package.json' with { type: 'json' };

export const version: string = metadata.version;

export type * from './layout/model.js';
export type {
  DiagramConnection,
  DiagramEnd,
  DiagramLayout,
  DiagramSegment,
  DiagramStep,
  LayoutStrategy,
  PlanDiagram,
} from './layout/diagram-model.js';
export {
  PlacementError,
  type LayoutPatch,
  type LayoutTransaction,
  type NodePosition,
  type NodePlace,
  type NodeSlot,
  type PlacementErrorCode,
  type PlacementState,
  type PlacementStep,
  type PlacementSteps,
  type PriorPlace,
} from './layout/placement-state.js';
export type {
  PlacementClaim,
  PlacementConflict,
  PlacementPruned,
  PlacementReconciliation,
  PlacementUndoFailure,
  ReconcilePlacementOptions,
} from './layout/reconcile-placement.js';
export type {
  Bounds,
  Chunk,
  PackedAttributes,
  PackedEdge,
  PackedFragment,
  PackedLandmark,
  PackedNode,
  SceneSnapshot,
} from './layout/snapshot.js';
export type {
  ObjectColumns,
  GroundColumns,
  PathSpanColumns,
  SectionColumns,
} from './layout/columns.js';
export type { EdgeRouter, EdgeRouteResult } from './layout/edge-router.js';
export type { FlatSceneOptions } from './layout/flat-scene.js';
export type { PackOptions } from './layout/pack.js';
export type { SpatialIndex } from './layout/spatial-index.js';
export type { RowAddress, AttributePatch, SnapshotHandle } from './layout/handle.js';
export type { ScreenPoint, WorldPoint, ViewMode } from './viewport/geometry.js';
export {
  createViewportCamera,
  type CameraPose,
  type CameraView,
  type FitOptions,
  type ViewportCamera,
  type ViewportCameraOptions,
} from './viewport/camera.js';
export { queryFrustumChunks, type FrustumQueryOptions } from './viewport/frustum.js';
export { createFrameLoop, type FrameLoop, type FrameClock } from './viewport/frame-loop.js';
export { attachViewportNavigation, type ViewportNavigationHandle } from './viewport/navigation.js';
export { pick, type PickFace, type PickQuery, type PickResult } from './interaction/pick.js';
export { createInteractionController } from './interaction/controller.js';
export type {
  BackgroundClickEvent,
  ControlledInteractionState,
  FocusChangeEvent,
  HighlightRole,
  HighlightTarget,
  HoverChangeEvent,
  InteractionController,
  InteractionControllerOptions,
  InteractionSource,
  InteractionTarget,
  SelectionChangeEvent,
  SelectionMode,
} from './interaction/controller.js';
export {
  attachAccessibility,
  type AccessibilityHandle,
  type AccessibilityOptions,
  type FocusAnnouncementEvent,
  type FocusTargetInfo,
} from './interaction/accessibility.js';
export type * from './render/backend.js';
export {
  createWebGL2Backend,
  createExperimentalLodBackend,
  type ExperimentalLodBackend,
  type WebGL2Backend,
  type WebGL2BackendOptions,
} from './render/webgl2.js';
export { WebGL2Error, type WebGL2DiagnosticCode } from './render/webgl-resources.js';
export type * from './world/types.js';
export { compileWorldPack } from './world/compile.js';
export { Prisms } from './world/prisms.js';
export {
  mount,
  type EdgeHighlight,
  type Engine,
  type EngineInteraction,
  type EngineOptions,
  type GraphOptions,
  type EngineStats,
  type PresentedCamera,
  type PresentedContainer,
  type PresentedObject,
  type PresentedTarget,
  type PyramidDetail,
  type PyramidNavigation,
  type PyramidRevealResult,
  type FrameDetail,
  type PyramidScene,
  type PyramidSceneOptions,
  type PyramidState,
  type ReducedMotion,
  type SceneOptions,
} from './runtime/engine.js';
export type { MapLabel } from './labels/owners.js';
export type {
  PlacementBeginResult,
  PlacementChange,
  PlacementEditor,
  PlacementOptions,
  PlacementPreview,
  PlacementReason,
  PlacementResult,
} from './runtime/placement.js';
export type { CssRect, DebugFlags, SpecimenPreview } from './runtime/previews.js';
export type { LodTransition } from './render/lod-pass.js';
export type {
  AbortSignalLike,
  GraphInstallation,
  GraphSnapshot,
  GraphSource,
  GraphState,
  GraphVersion,
  WorkerLike,
  WorkerMessageEvent,
} from './progressive/source.js';
export type * from './layout/pyramid.js';
export type {
  PyramidEdgeContinuation,
  PyramidEdgeRequest,
  PyramidEdgeResult,
} from './runtime/pyramid-source.js';
