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
export {
  reconcilePlacement,
  type PlacementClaim,
  type PlacementConflict,
  type PlacementPruned,
  type PlacementReconciliation,
  type PlacementUndoFailure,
  type ReconcilePlacementOptions,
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
export { layoutGraph } from './layout/layout-graph.js';
export { diagramReadingZoom, layoutDiagram } from './layout/diagram.js';
export { createEdgeRouter, type EdgeRouter, type EdgeRouteResult } from './layout/edge-router.js';
export { buildFlatScene, type FlatSceneOptions } from './layout/flat-scene.js';
export { packScene, type PackOptions } from './layout/pack.js';
export { buildSpatialIndex, type SpatialIndex } from './layout/spatial-index.js';
export { readAttribute } from './layout/attributes.js';
export {
  getTransferList,
  openSnapshot,
  type RowAddress,
  type AttributePatch,
  type SnapshotHandle,
} from './layout/handle.js';
export type * from './layout/pyramid.js';
export type {
  Assembly,
  AssemblyBox,
  AssemblyPoint,
  AssemblySize,
  AssemblyStage,
  AssemblyVariant,
  AssemblyVariantRef,
  WorldFieldConfig,
  WorldMaterials,
  WorldMaterialTile,
  WorldPack,
  WorldPalette,
  WorldTheme,
} from './world/types.js';
export type { ResourceId, SrgbColor } from './render/backend.js';
export type { ViewMode } from './viewport/geometry.js';
export { buildLayoutPyramid } from './layout/build-pyramid.js';
export { openPyramidPart } from './layout/pyramid-codec.js';
export {
  pyramidEdgeHeaderCost,
  pyramidEdgeRowCost,
  pyramidEdgeReplyCost,
} from './layout/pyramid-edges.js';
