import { mounted, mountView, type MountRequest } from './mount-host.js';
import {
  moveRouteEnd,
  prepareMovedHighlight,
  prepareHighlight,
  preparePyramidHighlight,
  type EdgeHighlight,
  type RequestedEdge,
} from './routing.js';
import { check, hasPlainObject } from '../guards.js';
import {
  attachRuntimeAccessibility,
  type RuntimeAccessibilityHandle,
  type AccessibilityOptions,
} from '../interaction/accessibility.js';
import {
  awaitingScene,
  createInteractionControllerWithLifetime,
  getHighlightTargets,
  subscribeHighlightChanges,
  type ActiveController,
  type ControlledInteractionState,
  type GraphInstallation,
  type HighlightTarget,
  type InteractionControllerOptions,
  type InteractionSource,
  type InteractionTarget,
  type SelectionMode,
} from '../interaction/controller.js';
import { pickScene, type PickResult, type PressGeometry } from '../interaction/pick.js';
import {
  buildPyramidTargetIndex,
  buildTargetIndex,
  getControllerTargetIndex,
  sourceAddress,
} from '../interaction/target-index.js';
import {
  bindOwners,
  copyLabels,
  readLabelInput,
  type LabelSource,
  type MapLabel,
} from '../labels/owners.js';
import { DynamicText } from '../labels/dynamic-text.js';
import { createLabelPlacer, type LabelPlacer } from '../labels/placement.js';
import type { PlanDiagram } from '../layout/diagram-model.js';
import { checkDiagram } from '../layout/diagram.js';
import {
  isDiagram,
  packDiagram,
  prepareDiagramHighlight,
  type DiagramHighlight,
} from './diagram.js';
import { SUMMARY } from '../layout/detail.js';
import type { AttributePatch } from '../layout/handle.js';
import type { Scalar } from '../layout/model.js';
import type { PyramidVersion } from '../layout/pyramid.js';
import type { Bounds, SceneSnapshot } from '../layout/snapshot.js';
import type { ValidatedTargetData } from '../layout/validate-snapshot.js';
import type { GraphSource, GraphState, WorkerLike } from '../progressive/source.js';
import type { RenderBackendState, RenderFrame } from '../render/backend.js';
import {
  createOwnedWebGL2Backend,
  type OwnedWebGL2Backend,
  type WebGL2Backend,
} from '../render/webgl2.js';
import {
  createViewportCamera,
  fitBoundsPose,
  MIN_PLAN,
  pinchCamera,
  validateIsometricFitBounds,
  type CameraPose,
  type CameraView,
  type FitOptions,
} from '../viewport/camera.js';
import { createFrameLoop, type FrameClock } from '../viewport/frame-loop.js';
import { queryFrustumChunks } from '../viewport/frustum.js';
import {
  ISO_HEIGHT,
  nonnegative,
  readBounds,
  type ScreenPoint,
  type ViewMode,
} from '../viewport/geometry.js';
import { createSurfaceKeys, type Surface } from '../viewport/surface-events.js';
import { compileWorldPack, getWorldPackSnapshot } from '../world/compile.js';
import { unitBoxTemplate } from '../world/geometry.js';
import { Prisms } from '../world/prisms.js';
import type {
  AssemblyDetail,
  AssemblySpecimen,
  CompiledWorldPack,
  WorldPack,
  WorldTheme,
} from '../world/types.js';
import { worldPalette } from './appearance.js';
import { createGraphHost } from './graph-host.js';
import { strokeMarginCss } from './ground.js';
import { createHighlights } from './highlights.js';
import { attachRuntimeInput } from './input.js';
import type { PlacementOverlay } from './placement-overlay.js';
import {
  createPlacementRuntime,
  type PlacementEditor,
  type PlacementOptions,
} from './placement.js';
import { SCENE_BOX } from './instances.js';
import { createLodFrame } from './lod-pages.js';
import {
  copyDebugFlags,
  copySpecimenPreviews,
  createPreviews,
  type CssRect,
  type DebugFlags,
  type SpecimenPreview,
} from './previews.js';
import {
  collectPresentedContainers,
  queryPresentedObjectsInRect,
  readScreenRect,
  resolvePresentedTarget,
  type PresentedContainer,
  type PresentedObject,
  type PresentedTarget,
} from './presented-queries.js';
import type { FrameDetail, RegionView } from './region-view.js';
import {
  assertTargetId,
  chooseDetail,
  preparePyramidScene,
  prepareScene,
  assertSnapshotUnchanged,
  verifySnapshotBuffers,
  readSceneOptions,
  prepareExplicit,
  preparePages,
  type ExplicitSceneBinding,
  type PyramidBinding,
  type SceneBinding,
} from './scene.js';
import type { Selection } from './selector.js';
import { summaryTemplates } from './summary-pages.js';
import { observeRuntimeSurface } from './surface-size.js';
import {
  createInteractionSlot,
  prepareAccessibilitySettings,
  prepareInteractionSettings,
  sourceBudget,
} from './interaction-slot.js';

import { createPyramidCache, type PyramidCache } from './pyramid-cache.js';
import { createPyramidNavigation, type NavigationSession } from './pyramid-navigation.js';
import { usesPart } from './pyramid-route.js';
import {
  type PyramidNavigation,
  captureSource,
  isSource,
  requestRoot,
  sourceError,
  type PyramidScene,
  type PyramidState,
} from './pyramid-source.js';
import { assertPyramidAttached, type SceneData } from './pyramid-view.js';
import { intersects, pyramidMargin, visibleGround } from './visibility.js';

export type { EdgeHighlight, FrameDetail, PresentedContainer, PresentedObject, PresentedTarget };
export type {
  PyramidScene,
  PyramidState,
  PyramidDetail,
  PyramidNavigation,
  PyramidRevealResult,
} from './pyramid-source.js';
export type ReducedMotion = 'system' | boolean;

export interface SceneOptions {
  /** Allow the host to move and pin unit nodes in a fully resident grid. */
  readonly placement?: PlacementOptions;
  /** Complete set for this snapshot. Omit to show no map labels. */
  readonly labels?: readonly MapLabel[];
  /** Enable requests for individual edges of a packed grid layout. */
  readonly routing?: boolean;
  /** Adapt a grid scene recursively within a hard main-view instance limit. */
  readonly lod?: { readonly maxInstances: number };
  readonly containerAccents?: ReadonlyMap<string, string>;
}

export interface GraphOptions extends Omit<SceneOptions, 'routing' | 'labels' | 'placement'> {
  readonly placement?: never;
  readonly routing?: never;
  readonly labels?: never;
  readonly lod: { readonly maxInstances: number };
}

export interface PyramidSceneOptions {
  readonly placement?: never;
  readonly routing?: never;
  readonly labels?: never;
  readonly lod: { readonly maxInstances: number };
  readonly worldPack?: WorldPack;
  readonly containerAccents?: never;
}

type CameraMap = Pick<PyramidVersion, 'source' | 'view'>;

export type EngineOptions = (
  | {
      readonly scene: PlanDiagram;
      readonly placement?: never;
      readonly graph?: never;
      readonly viewMode?: 'plan';
      readonly labels?: never;
      readonly lod?: never;
      readonly routing?: never;
      readonly containerAccents?: never;
    }
  | (SceneOptions & { readonly scene: SceneSnapshot; readonly graph?: never })
  | (PyramidSceneOptions & { readonly scene: PyramidScene; readonly graph?: never })
  | (GraphOptions & { readonly graph: GraphSource; readonly scene?: never })
) & {
  /** Default worker factory for progressive graph runs when `GraphSource.workerFactory` is omitted. */
  readonly workerFactory?: () => WorkerLike;
  readonly onGraphState?: (state: GraphState) => void;
  readonly onPyramidStateChange?: (state: PyramidState) => void;
  readonly worldPack?: WorldPack;
  readonly viewMode?: ViewMode;
  readonly theme?: WorldTheme;
  readonly monochrome?: boolean;
  /** Show map names from the first frame. Defaults to true. Diagram text follows zoom. */
  readonly labelsVisible?: boolean;
  readonly reducedMotion?: ReducedMotion;
  readonly interaction?: Omit<InteractionControllerOptions, 'snapshot' | 'invalidate'>;
  readonly accessibility?: Omit<AccessibilityOptions, 'controller' | 'camera'>;
  readonly onFrame?: (frameId: number) => void;
  readonly onStateChange?: (state: RenderBackendState) => void;
};

export interface EngineInteraction {
  /** The active graph or pyramid installation. Snapshots and diagrams have no token. */
  readonly installation: GraphInstallation | PyramidNavigation | null;
  readonly selection: readonly string[];
  readonly hoveredId: string | null;
  readonly focusedId: string | null;
  /** Counts committed focusedId changes on this handle. Zero while detached. */
  readonly focusRevision: number;
  getTarget(this: void, id: string): InteractionTarget | null;
  select(this: void, id: string, mode?: SelectionMode, source?: InteractionSource): void;
  clearSelection(this: void, source?: InteractionSource): void;
  setHover(this: void, id: string | null, source?: InteractionSource): void;
  setFocus(this: void, id: string | null, source?: InteractionSource): void;
  sync(this: void, state: ControlledInteractionState): void;
  subscribe(this: void, listener: () => void): () => void;
}

export interface EngineStats {
  readonly pyramid: PyramidState | null;
  readonly backend: 'webgl2';
  readonly state: RenderBackendState;
  readonly error: Error | null;
  readonly gpuRenderer: string | null;
  readonly viewMode: ViewMode;
  readonly detail: FrameDetail;
  readonly edgeHighlight: EdgeHighlight | null;
  /** Present only when two complete main views were composited. */
  readonly detailTransition: {
    readonly weightB: number;
    readonly active: 'a' | 'b';
    readonly submittedA: number;
    readonly submittedB: number;
  } | null;
  /** Sum of both main views, including interactive overlays once. */
  readonly submittedInstances: number;
  readonly deferredExpansions: number;
  /** Minimum budget for visible coverage when it exceeds the limit. */
  readonly requiredInstances: number | null;
  readonly visibleInstances: number;
  readonly dpr: number;
  readonly frameId: number;
  readonly frameAtMs: number | null;
  readonly frameTimeMs: number | null;
  readonly cpuFramePrepMs: number | null;
  readonly chunkUploads: number;
  readonly previewChunkUploads: number;
  readonly attributeUploadBytes: number;
  readonly idle: boolean;
}

export interface PresentedCamera extends CameraView {
  readonly frameId: number;
}

export interface Engine {
  readonly placement: PlacementEditor | null;
  /** Available after the first successful frame and until replacement or revocation. */
  readonly pyramid: PyramidNavigation | null;
  readonly interaction: EngineInteraction;
  readonly highlightedEdgeId: string | null;
  setEdgeHighlight(edgeId: string | null): void;
  /** Frozen, deduplicated IDs currently requested for non-selecting Pass-3 target highlighting. */
  readonly highlightedTargetIds: readonly string[];
  /**
   * Highlight visible exact objects and visible primary containers in Pass 3
   * without modifying selection, hover, focus, ARIA, picking, or LRU residency.
   * Unknown or unloaded IDs are ignored while retained. Pass [] to clear.
   */
  setTargetHighlights(ids: readonly string[]): void;
  /** Highlight the supplied connections on the installed diagram. Pass [] to clear. */
  setDiagramHighlight(connectionIds: readonly string[]): void;
  readonly specimens: readonly AssemblySpecimen[];
  setGraph(source: GraphSource, options: GraphOptions): GraphInstallation;
  revokeGraph(): void;
  /** Validate and copy the sheet, enter plan view and clear the highlighted path. */
  setScene(scene: PlanDiagram): void;
  setScene(
    scene: SceneSnapshot,
    options: SceneOptions & { readonly placement: PlacementOptions },
  ): PlacementEditor | null;
  setScene(scene: SceneSnapshot, options?: SceneOptions): void;
  setScene(scene: PyramidScene, options: PyramidSceneOptions): void;
  setScene(scene: null): void;
  /** Replace the names on a placed snapshot without changing geometry or interaction. */
  setLabels(labels: readonly MapLabel[]): void;
  /** Change map name visibility, including during loading. Diagram text is independent. */
  setLabelsVisible(visible: boolean): void;
  patchAttribute(id: string, key: string, value: Scalar): AttributePatch | null;
  setWorldPack(pack: WorldPack): void;
  setViewMode(mode: ViewMode): void;
  setTheme(theme: WorldTheme, monochrome?: boolean): void;
  setReducedMotion(value: ReducedMotion): void;
  panBy(dxCss: number, dyCss: number): void;
  zoomAt(xCss: number, yCss: number, factor: number): void;
  flyTo(pose: CameraPose, durationMs?: number): void;
  fitBounds(bounds: Bounds, options?: FitOptions): void;
  flyToEntity(id: string, options?: FitOptions): boolean;
  project(u: number, v: number, z: number, out: ScreenPoint): ScreenPoint;
  /** Frozen copy of the last pickable view, independent of pending camera commands. */
  getPresentedCamera(): PresentedCamera | null;
  /** Read the active CPU hit at local CSS coordinates on this engine's presented frame. */
  pickPresented(frameId: number, xCss: number, yCss: number): PickResult | null;
  /** Frozen record for a target presented on the active side of frameId, or null. */
  getPresentedTarget(frameId: number, id: string): PresentedTarget | null;
  /** Frozen list of primary containers presented on the active side of frameId, or null. */
  getPresentedContainers(frameId: number): readonly PresentedContainer[] | null;
  /** Frozen list of presented objects whose projected anchor lies inside rectCss on frameId, or null. */
  queryPresentedObjects(frameId: number, rectCss: CssRect): readonly PresentedObject[] | null;
  setPreviews(views: readonly SpecimenPreview[]): void;
  setDebug(flags: DebugFlags): void;
  getStats(): EngineStats;
  dispose(): void;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type FrameStats = Omit<
  EngineStats,
  'pyramid' | 'backend' | 'state' | 'error' | 'gpuRenderer' | 'idle'
>;
type Fit = {
  readonly bounds: Bounds | null;
  readonly options: Required<FitOptions>;
  readonly automatic: boolean;
};
const borrowed = new WeakSet<SceneSnapshot>();
const EMPTY_IDS: readonly string[] = /* @__PURE__ */ Object.freeze([]);
type RequestedRoute = RequestedEdge | DiagramHighlight;

function mapEdge(route: RequestedRoute | undefined): RequestedEdge | undefined {
  return route && 'edgeId' in route ? route : undefined;
}

function fitTargetBounds(
  bounds: Bounds,
  mode: ViewMode,
  heightCss: number,
  paddingCss: number,
): Bounds {
  return mode === 'isometric' &&
    ISO_HEIGHT * bounds.maxHeightZ * MIN_PLAN > heightCss - 2 * paddingCss
    ? { ...bounds, minZ: 0, maxHeightZ: 0 }
    : bounds;
}

function checkTheme(theme: WorldTheme, monochrome: boolean): void {
  check(theme === 'dark' || theme === 'light', 'Invalid world theme');
  check(typeof monochrome === 'boolean', 'Invalid monochrome flag');
}

function checkMotion(value: ReducedMotion): void {
  check(value === 'system' || typeof value === 'boolean', 'Invalid reduced motion preference');
}

function registerPack(backend: WebGL2Backend, world: CompiledWorldPack): void {
  backend.setMaterialAtlas(world.atlas);
  for (const [id, template] of world.templates) {
    backend.setTemplate(id, template);
  }
  backend.setTemplate(SCENE_BOX, unitBoxTemplate());
  for (const [id, template] of summaryTemplates()) {
    backend.setTemplate(id, template);
  }
}

function sceneLabels(options: SceneOptions | undefined) {
  const labels = options?.labels;
  return labels === undefined ? [] : copyLabels(labels);
}

function sameStyle(
  scene: ExplicitSceneBinding,
  style: ReturnType<typeof readSceneOptions>,
): boolean {
  if (
    style.enabled !== scene.routingEnabled ||
    style.budget !== scene.lod?.budget ||
    style.accents.size !== scene.accents.size
  ) {
    return false;
  }
  for (const [id, color] of style.accents) {
    if (!scene.accents.has(id) || scene.accents.get(id) !== color) {
      return false;
    }
  }
  return true;
}

function bindLabels(
  scene: ExplicitSceneBinding,
  names: readonly MapLabel[],
  previous?: ExplicitSceneBinding,
) {
  const input = readLabelInput(names, scene.snapshot);
  // Reopening an editor can reuse the borrowed source with different working rows.
  return (
    input &&
    bindOwners(input, scene, previous?.snapshot === scene.snapshot ? previous.labels : undefined)
  );
}

function labelSource(scene: SceneBinding | null | undefined): LabelSource | undefined {
  return scene?.kind === 'explicit' || scene?.kind === 'pyramid' ? scene.labels : undefined;
}

function checkVisibility(visible: boolean): void {
  check(typeof visible === 'boolean', 'Expected a boolean for label visibility');
}

export function mount(container: Surface, options: EngineOptions): Engine {
  return installEngine(container, options);
}

export function installEngine(
  container: Surface,
  options: EngineOptions,
  startup?: MountRequest,
): Engine {
  let view: (Window & typeof globalThis) | null = mountView(container, startup);
  const asynchronous = startup !== undefined;
  check(hasPlainObject(options), 'Expected engine options');
  const { scene: initial, graph, workerFactory, onGraphState } = options;
  const hasScene = initial !== undefined && initial !== null;
  const hasGraph = graph !== undefined && graph !== null;
  check(hasScene !== hasGraph, 'Expected exactly one scene or graph');
  if (hasGraph) {
    check(options.labels === undefined, 'Progressive graphs do not accept the labels option');
  }
  const hasDiagram = isDiagram(initial);
  if (hasDiagram) {
    check(
      options.viewMode === undefined || options.viewMode === 'plan',
      'Diagrams require plan view',
    );
    check(
      options.placement === undefined &&
        options.routing === undefined &&
        options.containerAccents === undefined &&
        options.lod === undefined &&
        options.labels === undefined,
      'Diagrams do not accept map options',
    );
  }
  const drawing = hasDiagram ? checkDiagram(initial) : undefined;
  const source = hasDiagram ? packDiagram(drawing!) : initial;
  const isPyramid = source !== undefined && source !== null && isSource(source);
  const snapshot = source && !isPyramid ? source : null;
  check(
    snapshot !== null || options.placement === undefined,
    'Placement requires a packed grid snapshot',
  );
  check(
    snapshot !== null || options.routing === undefined,
    'Routing requires a packed layout snapshot',
  );
  check(
    workerFactory === undefined || typeof workerFactory === 'function',
    'Invalid worker factory',
  );
  check(onGraphState === undefined || typeof onGraphState === 'function', 'Invalid graph observer');
  let notifyPyramid = options.onPyramidStateChange;
  check(
    notifyPyramid === undefined || typeof notifyPyramid === 'function',
    'Invalid onPyramidStateChange callback',
  );
  check(!snapshot || !borrowed.has(snapshot), 'Scene is already mounted');
  const initialBudget = isPyramid ? sourceBudget(options) : undefined;
  const interactionSettings = prepareInteractionSettings(options.interaction, isPyramid);
  const initialInteraction = interactionSettings.initial;
  let resetInteraction: typeof initialInteraction | undefined = interactionSettings.reset;
  let accessibilityOptions: ReturnType<typeof prepareAccessibilitySettings> | undefined =
    prepareAccessibilitySettings(options.accessibility);

  let { labelsVisible = true } = options;
  checkVisibility(labelsVisible);
  let theme = options.theme ?? 'dark';
  let monochrome = options.monochrome ?? false;
  let reducedMotion = options.reducedMotion ?? 'system';
  let onFrame = options.onFrame;
  let onStateChange = options.onStateChange;
  checkTheme(theme, monochrome);
  checkMotion(reducedMotion);
  check(onFrame === undefined || typeof onFrame === 'function', 'Invalid onFrame callback');
  check(
    onStateChange === undefined || typeof onStateChange === 'function',
    'Invalid onStateChange callback',
  );

  const doc = container.ownerDocument;
  const surface = doc.createElement('div');
  surface.tabIndex = 0;
  surface.style.cssText =
    'position:relative;box-sizing:border-box;width:100%;height:100%;overflow:hidden;touch-action:none';
  const canvas = startup?.surface?.canvas ?? doc.createElement('canvas');
  canvas.style.cssText = 'display:block;width:100%;height:100%;touch-action:none';
  canvas.setAttribute('aria-hidden', 'true');
  const lifecycle = new view.AbortController();
  const clock: FrameClock = {
    now: () => view!.performance.now(),
    requestFrame(fn) {
      const owner = loop;
      const target = view!;
      const id = target.requestAnimationFrame(fn);
      if (disposed || owner !== loop) {
        target.cancelAnimationFrame(id);
      }
      return id;
    },
    cancelFrame: (id) => view!.cancelAnimationFrame(id),
    setTimer: (fn, delay) => view!.setTimeout(fn, delay),
    clearTimer: (id) => view!.clearTimeout(id),
  };

  let attachment:
    { container: Surface; surface: HTMLElement; canvas: HTMLCanvasElement } | undefined;
  let disposed = false;
  let published = false;
  let backend: OwnedWebGL2Backend | null = null;
  let input: ReturnType<typeof attachRuntimeInput> | undefined;
  let accessibility: RuntimeAccessibilityHandle | undefined;
  let surfaceSize: ReturnType<typeof observeRuntimeSurface> | undefined;
  let awaitingSurfaceSize = true;
  let deferredSurfaceFrame = false;
  let resizeAnchor: (ScreenPoint & { zoom: number }) | null = null;
  let unsubscribe: (() => void) | undefined;
  let previews: ReturnType<typeof createPreviews> | undefined;
  let highlights: ReturnType<typeof createHighlights> | undefined;
  let drawingHighlights: typeof highlights;
  let drawingFrame = false;
  let highlightedTargetIds: readonly string[] = EMPTY_IDS;
  let targetHighlightCommand = 0;
  let targetHighlightsDirty = false;
  function clearTargetHighlights(): void {
    targetHighlightCommand++;
    highlightedTargetIds = EMPTY_IDS;
    targetHighlightsDirty = false;
  }
  // Keep speculative overlay edits and any commands deferred during draw.
  // Null denotes a wholesale change, undefined an untouched overlay.
  let frameHighlights: readonly (HighlightTarget | string)[] | null | undefined;
  let generation = 0;
  // A nested rename (even set then clear) supersedes pending names. It
  // does not invalidate camera commands or replace the scene geometry.
  let labelRevision = 0;
  let textRevision = 0;
  let frameTextRevision = 0;
  let frameLabelsVisible = labelsVisible;
  let hadShownLabels = false;
  let placer: LabelPlacer | undefined;
  let dynamicText: DynamicText | undefined;

  function textChanged(): void {
    textRevision++;
    if (preparing) {
      dynamicText?.cancel();
      backend?.interruptDraw();
    }
    invalidate();
  }

  function fontChanged(): void {
    const active = preparing ? (staging ?? scene) : scene;
    if (
      !disposed &&
      ((preparing && frameLabelsVisible) || labelsVisible) &&
      labelSource(active)?.cache.hasDynamic
    ) {
      textChanged();
    }
  }

  let pressed: PressGeometry | undefined;
  let debug: DebugFlags = {};
  let dpr = view.devicePixelRatio || 1;
  let frameStatus: 'idle' | 'pending' | 'requested' = 'idle';
  let preparing = false;
  let continuous = false;
  type DeferredPostFrame = {
    readonly frameId: number;
    count: number;
    binding: SceneBinding | undefined;
    input: typeof input;
    presentation: typeof presentation;
    notify: EngineOptions['onFrame'];
  };
  let deferredPostFrame: DeferredPostFrame | undefined;
  let deferredContinueFrameId: number | null = null;
  let deferredPostFrameDepth = 0;

  function clearDeferredPostFrame(): void {
    if (deferredPostFrame) {
      deferredPostFrame.count = 0;
      deferredPostFrame.binding = undefined;
      deferredPostFrame.input = undefined;
      deferredPostFrame.presentation = undefined;
      deferredPostFrame.notify = undefined;
      deferredPostFrame = undefined;
    }
  }

  function beginDeferredPostFrame(
    frameId: number,
    committedPresentation: NonNullable<typeof presentation>,
  ): DeferredPostFrame {
    if (deferredPostFrame?.frameId !== frameId) {
      clearDeferredPostFrame();
      deferredPostFrame = {
        frameId,
        count: 0,
        binding: undefined,
        input: undefined,
        presentation: committedPresentation,
        notify: undefined,
      };
    }
    deferredPostFrame.count++;
    return deferredPostFrame;
  }

  function endDeferredPostFrame(pending: DeferredPostFrame): void {
    if (deferredPostFrame === pending && pending.count > 0) {
      if (--pending.count === 0) {
        clearDeferredPostFrame();
      }
    }
  }

  function preserveDeferredContinuity(
    frameId: number,
    activePresentation: NonNullable<typeof presentation>,
  ): void {
    if (
      !disposed &&
      backend?.state === 'ready' &&
      presentation === activePresentation &&
      sample.frameId === frameId &&
      (continuous || deferredContinueFrameId === frameId)
    ) {
      if (frameStatus !== 'idle' || deferredSurfaceFrame) {
        deferredContinueFrameId = null;
        continuous = true;
      } else if (!preparing) {
        continuous = false;
        deferredContinueFrameId =
          shown && (activePresentation.draining || deferredPostFrame?.frameId === frameId)
            ? frameId
            : null;
      }
    }
  }

  function runDeferredOnFrame(pending: DeferredPostFrame): void {
    const activeBinding = pending.binding;
    const activePresentation = pending.presentation;
    const activeNotify = pending.notify;
    pending.binding = undefined;
    pending.notify = undefined;
    let notified = false;
    try {
      if (
        !disposed &&
        deferredPostFrame === pending &&
        activeBinding !== undefined &&
        scene === activeBinding &&
        presentation === activePresentation &&
        presentedView() &&
        sample.frameId === pending.frameId
      ) {
        notified = true;
        deferredPostFrameDepth++;
        try {
          activeNotify?.(pending.frameId);
        } finally {
          deferredPostFrameDepth--;
        }
      }
    } finally {
      endDeferredPostFrame(pending);
      if (notified && activePresentation) {
        preserveDeferredContinuity(pending.frameId, activePresentation);
      }
    }
  }

  function runDeferredInputFlush(pending: DeferredPostFrame): void {
    const activeInput = pending.input;
    const activePresentation = pending.presentation;
    pending.input = undefined;
    let flushed = false;
    try {
      if (
        !disposed &&
        deferredPostFrame === pending &&
        activeInput !== undefined &&
        input === activeInput &&
        presentation === activePresentation &&
        presentedView() &&
        sample.frameId === pending.frameId
      ) {
        flushed = true;
        deferredPostFrameDepth++;
        try {
          activeInput.flush();
        } finally {
          deferredPostFrameDepth--;
        }
      }
    } finally {
      endDeferredPostFrame(pending);
      if (flushed && activePresentation) {
        preserveDeferredContinuity(pending.frameId, activePresentation);
      }
    }
  }

  // Create the release closure outside renderFrame so V8's function context
  // does not retain renderFrame's binding or input locals across setScene.
  function deferPostFrame(
    pending: DeferredPostFrame,
    run: (pending: DeferredPostFrame) => void,
    target: NonNullable<typeof presentation>,
  ): void {
    target.afterAccessibility(() => run(pending));
  }
  let reduce = false;
  let shapeRevision = 0;
  let shownShape = -1;
  let shown = false;
  let directDetail: AssemblyDetail = 'full';
  let mutationDepth = 0;
  let stateNotification: RenderBackendState | undefined;
  let loop = createFrameLoop(frame, clock);
  const mode = hasDiagram ? 'plan' : options.viewMode;
  // The pose belongs to the last displayed map, even while a replacement
  // is pending. Never keep that map's data or access version alive here.
  let cameraMap: CameraMap | undefined;
  let fittingOpening = false;
  let poseBeforeFit: CameraPose | undefined;
  const camera = createViewportCamera({
    ...(mode === undefined ? {} : { mode }),
    invalidate() {
      if (!fittingOpening) {
        invalidate();
        detachInput();
      }
    },
    now: () => clock.now(),
  });
  let lifetime = 0;
  let pyramid: PyramidState | null = null;
  let request: AbortController | undefined;
  // An abort listener can replace a map or dispose the engine while the
  // previous installation is still cancelling its other requests.
  const revoking = new Set<{ abort(): void }>();
  let cache: PyramidCache | undefined;
  let navigation: NavigationSession | undefined;
  let residentRevision = 0;
  let staging: PyramidBinding | undefined;
  let stagedOverlay: ReturnType<typeof createHighlights> | undefined;
  let controller: ActiveController | null = null;
  let interaction = createInteractionSlot(false);
  let presentation:
    ReturnType<typeof createInteractionControllerWithLifetime>['presentation'] | undefined;
  let clearListeners: (() => void) | undefined;
  let lodFrame: ReturnType<typeof createLodFrame> | undefined;
  let selection: Selection | undefined;
  let regions: RegionView | undefined;
  let candidate: RegionView | undefined;

  function bindController(
    data: SceneData | null,
    settings: EngineOptions['interaction'],
    validatedTargets?: ValidatedTargetData,
  ) {
    const token = lifetime;
    const binding = createInteractionControllerWithLifetime(
      {
        interaction: settings,
        snapshot: data,
        validatedTargets,
        invalidate,
        ...(navigation && {
          pyramid: {
            installation: navigation.installation,
            onIntent: navigation.cancel,
            onSelection(ids: ReadonlySet<string>) {
              if (token === lifetime) {
                cache?.select(ids);
              }
            },
          },
        }),
      },
      () => !disposed && token === lifetime,
      canPick,
      (id, settle, hidden) => input?.recordHover(id, settle, hidden),
      () => presentedView() !== null,
      () => {
        deferredContinueFrameId = null;
      },
    );
    // A snapshot can receive interaction during its first GPU upload,
    // after the initial highlight sync but before DOM input is attached.
    const owner = binding.controller;
    controller = owner;
    unsubscribe = subscribeHighlightChanges(owner, (changes) => {
      const current = highlights;
      if (controller !== owner || !current) {
        return;
      }
      if (current === drawingHighlights) {
        frameHighlights =
          changes && frameHighlights !== null
            ? (frameHighlights?.concat(changes) ?? changes)
            : null;
        return;
      }
      mutatePages(() => {
        if (changes) {
          current.apply(changes);
        } else {
          current.sync(getHighlightTargets(owner));
        }
      });
    });
    if (pyramid?.state !== 'loading') {
      interaction.set(controller);
    }
    presentation = binding.presentation;
    clearListeners = binding.clearListeners;
  }

  // Interaction options may run host getters. Resolve recipes only after
  // those reads, and keep only the empty control modes for future installs.
  if (hasGraph) {
    bindController(null, initialInteraction);
  }
  let world = compileWorldPack(options.worldPack ?? Prisms);
  let worldPack = getWorldPackSnapshot(world);
  const initialLabels = snapshot && !drawing ? sceneLabels(options) : [];
  let scene: SceneBinding | null = snapshot
    ? prepareScene(snapshot, world, 'scene:0', drawing ? {} : options, drawing)
    : null;
  if (snapshot && scene?.kind === 'explicit') {
    scene.labels = bindLabels(scene, initialLabels);
    bindController(scene.snapshot, initialInteraction, scene.targets);
  }
  let fit: Fit | null = scene ? autoFit(scene.bounds) : hasGraph ? autoFit(null) : null;
  if (scene?.overview) {
    presentation!.reset(true);
  }
  let motion: MediaQueryList | null = view.matchMedia('(prefers-reduced-motion: reduce)');
  let resolution: MediaQueryList | undefined;
  const chunks: number[] = [];
  const drawIds: string[] = [];
  const frustum = { out: chunks, marginCss: 0 };
  const drawingBuffer = { width: 0, height: 0 };
  const presented: Mutable<CameraView> = {
    mode: camera.mode,
    centerU: 0,
    centerV: 0,
    zoom: camera.zoom,
    widthCss: 0,
    heightCss: 0,
  };
  let presentedSnapshot: PresentedCamera | null = null;
  let presentedContainersCache: {
    readonly frameId: number;
    readonly binding: SceneBinding;
    readonly containers: readonly PresentedContainer[];
  } | null = null;
  function clearPresentedCache(): void {
    presentedSnapshot = null;
    presentedContainersCache = null;
  }
  const transitionStats = { weightB: 0, active: 'a' as 'a' | 'b', submittedA: 0, submittedB: 0 };
  let requested: RequestedRoute | undefined;
  let diagramCommand = 0;
  let residentRoute: RequestedRoute | undefined;
  let patchGeneration = 0;
  let committedFrame = false;
  function explicitScene(): ExplicitSceneBinding | undefined {
    return scene?.kind === 'explicit' ? scene : undefined;
  }
  // A clear and reopen replaces the input adapter. A deferred notification
  // from that adapter must still observe any more recent preview.
  const placementPreview = { revision: 0 };
  const placement = createPlacementRuntime({
    scene: explicitScene,
    // A draw can be interrupted between committing the moved row and updating
    // the keyboard order. Do not overwrite that pending move with another one.
    ready: () =>
      (!preparing || committedFrame) && !!input && !presentation?.publishing && canResolve(),
    active: () => !!input?.placement.active,
    begin: (id) => input!.placement.begin(id),
    cancel: () => input?.placement.cancel() ?? false,
    publish(binding, draft, accepted) {
      const { routing, targets, lod } = binding;
      const staged = binding.prepareMove(draft);
      const oldChunks: [string, number][] = [];
      for (const nodeId of draft.positions.keys()) {
        oldChunks.push([
          nodeId,
          targets.entityChunks[targets.slots.get(nodeId)! - targets.containerCount]!,
        ]);
      }
      const publishRoles = presentation!.prepareMove(staged.geometry);
      const activeEdge = mapEdge(requested);
      const edge =
        routing && activeEdge
          ? prepareMovedHighlight(
              routing,
              targets,
              activeEdge,
              draft.positions,
              lod?.budget ?? Infinity,
            )
          : activeEdge;
      mutatePages(() => {
        staged.commit(backend!);
        if (routing) {
          for (const [nodeId, point] of draft.positions) {
            moveRouteEnd(routing, nodeId, point);
          }
        }
        requested = edge;
        draft.commit();
        patchGeneration++;
        shapeRevision++;
        pressed = undefined;
        lodFrame?.reset(staged.regions);
        const changes = publishRoles();
        for (const [nodeId, oldChunk] of oldChunks) {
          highlights!.moveTarget(nodeId, oldChunk);
        }
        if (changes === null) {
          highlights!.sync(getHighlightTargets(controller!));
        } else if (changes.length) {
          highlights!.apply(changes);
        }
        // Mark the frame pending before onChange. The batch defers
        // scheduling until the host has had a chance to save the move.
        invalidate();
        input!.commitMove(accepted);
      });
    },
  });
  placement.install();
  const edgeStats: Mutable<EdgeHighlight> = { edgeId: '', status: 'hidden' };
  const sample: Mutable<FrameStats> = {
    edgeHighlight: null,
    detailTransition: null,
    viewMode: camera.mode,
    detail: !scene || scene.lod ? 'empty' : 'full',
    submittedInstances: 0,
    deferredExpansions: 0,
    requiredInstances: null,
    visibleInstances: 0,
    dpr,
    frameId: 0,
    frameAtMs: null,
    frameTimeMs: null,
    cpuFramePrepMs: null,
    chunkUploads: 0,
    previewChunkUploads: 0,
    attributeUploadBytes: 0,
  };
  const initialPaint = worldPalette(world, camera.mode, theme, monochrome);
  // A nested command can move the live camera and return it to the same
  // pose before validation. Keep one view for picking, uploads and drawing.
  const frameCamera = { ...presented };
  const submission: Mutable<RenderFrame> = {
    camera: frameCamera,
    widthPx: 0,
    heightPx: 0,
    chunks: drawIds,
    background: initialPaint.background,
    palette: initialPaint.palette,
  };

  const graphHost = createGraphHost({
    defaultWorkerFactory: workerFactory,
    onGraphState,
    isDisposed: () => disposed,
    getBackend: () => backend,
    requireBackend: installationBackend,
    getWorld: () => ({ pack: worldPack, world }),
    getRevision: () => generation,
    getViewMode: () => camera.mode,
    getPrewarmView(bounds) {
      const w = camera.widthCss;
      const h = camera.heightCss;
      if (w <= 0 || h <= 0) {
        return undefined;
      }
      if (fit?.automatic) {
        const { paddingCss } = fit.options;
        const target = fitTargetBounds(bounds, camera.mode, h, paddingCss);
        const computed = fitBoundsPose(camera.mode, w, h, target, paddingCss);
        if (!computed || computed.planZoom === null || computed.pitchCss === null) {
          return undefined;
        }
        return {
          camera: {
            mode: camera.mode,
            centerU: computed.centerU,
            centerV: computed.centerV,
            zoom: camera.mode === 'plan' ? computed.planZoom : 2 * computed.planZoom,
            widthCss: w,
            heightCss: h,
          },
          pitchCss: computed.pitchCss,
        };
      }
      return {
        camera: {
          mode: camera.mode,
          centerU: camera.centerU,
          centerV: camera.centerV,
          zoom: camera.zoom,
          widthCss: w,
          heightCss: h,
        },
        pitchCss: camera.cellPitchCss(1),
      };
    },
    getDebug: () => debug,
    getHighlightedTargetIds: () => highlightedTargetIds,
    hasCompleteScene: () => Boolean(scene?.kind === 'graph'),
    hasMountedScene: () => scene !== null || pyramid !== null,
    needsModeSwitch: () => pyramid !== null || scene?.storage === 'pyramid' || !controller,
    nextSceneId: () => ++generation,
    discardPresentation: () => presentation?.discard(),
    clearGraph: (previous, next, withAutoFit) =>
      clearGraph(previous, next, withAutoFit ? autoFit(null) : null),
    applyAutoFit: (bounds) => {
      if (fit?.automatic && !fit.bounds) {
        fit = autoFit(bounds);
        if (confirmSurfaceSize()) {
          applyFit();
        }
      }
    },
    invalidate,
    flushPresentation: () => presentation?.flush(),
    mutate,
  });

  function alive(): OwnedWebGL2Backend {
    check(!disposed && backend !== null, 'Engine is disposed');
    return backend;
  }

  function installationBackend(): OwnedWebGL2Backend {
    const renderer = alive();
    check(renderer.state !== 'failed', 'Render backend failed');
    return renderer;
  }

  function backendFailed(): boolean {
    return backend?.state === 'failed';
  }

  function active(): { backend: OwnedWebGL2Backend; token: number } {
    const renderer = alive();
    check(
      graphHost.active || (scene !== null && pyramid?.state !== 'loading'),
      'Engine has no active scene',
    );
    return { backend: renderer, token: lifetime };
  }

  function invalidate(): void {
    if (
      (graphHost.pending || scene) &&
      backend?.state === 'ready' &&
      !disposed &&
      camera.widthCss > 0 &&
      camera.heightCss > 0
    ) {
      if (deferredContinueFrameId !== null && deferredContinueFrameId === sample.frameId) {
        deferredContinueFrameId = null;
        continuous = true;
      }
      if (frameStatus === 'idle') {
        frameStatus = 'pending';
      }
      scheduleFrame();
    }
  }

  // Registering a frame can itself enter setScene. Publish the entire
  // binding first and coalesce any work requested during registration.
  function scheduleFrame(): void {
    if (frameStatus === 'pending' && !deferredSurfaceFrame && !mutationDepth) {
      frameStatus = 'requested';
      loop.invalidate();
    }
  }

  function discardPresentation(): void {
    shown = false;
    clearPresentedCache();
    clearDeferredPostFrame();
    lodFrame?.reset();
    pressed = undefined;
    shownShape = -1;
    previews?.resetCommitted();
    input?.reset();
  }

  // A host can start another gesture before a mutation returns. Retire
  // every contact immediately, deferring only the calls back into the host.
  let endInput: (() => void)[] = [];
  function detachInput(resetPress = false): void {
    input?.detach(resetPress, endInput);
  }

  function isBackendOnline(renderer = backend): renderer is NonNullable<typeof backend> {
    return (
      !!renderer &&
      renderer === backend &&
      renderer.state === 'ready' &&
      !renderer.contextLost &&
      renderer === backend &&
      renderer.state === 'ready'
    );
  }

  function flushInput(force = false): void {
    if ((!force && mutationDepth) || !endInput.length) {
      return;
    }
    // Capture release and preview callbacks can replace the scene, dispose
    // the engine or throw. Finish the whole batch even if one call fails.
    const pending = endInput;
    endInput = [];
    let failure: { error: unknown } | undefined;
    for (const finish of pending) {
      try {
        finish();
      } catch (error) {
        failure ??= { error };
      }
    }
    if (failure) {
      throw failure.error;
    }
  }

  // An onPreview cancellation can install a new scene or request another
  // fit. Finish the camera command before handing control back to the host.
  function finishNavigation(): void {
    navigation?.cancel();
    flushInput();
  }

  function stopFrames(): void {
    deferredSurfaceFrame = false;
    continuous = false;
    deferredContinueFrameId = null;
    if (frameStatus !== 'idle') {
      const previous = loop;
      frameStatus = 'idle';
      if (!disposed) {
        loop = createFrameLoop(frame, clock);
      }
      previous.dispose();
    }
  }

  function runBoth(first: () => void, second: () => void): void {
    let failed = false;
    let primary: unknown;
    try {
      first();
    } catch (error) {
      failed = true;
      primary = error;
    }
    try {
      second();
    } catch (error) {
      if (!failed) {
        failed = true;
        primary = error;
      }
    }
    if (failed) {
      throw primary;
    }
  }

  let pendingInstall:
    | {
        readonly editor: PlacementEditor;
        readonly deliver: () => void;
      }
    | undefined;
  let offlineAriaPending = false;
  let deferredPackFlush = false;
  let pendingFrameFlush = false;
  let installingEditor: PlacementEditor | undefined;

  function flushDeferredPack(): void {
    if (!deferredPackFlush) {
      return;
    }
    deferredPackFlush = false;
    if (!disposed && !backendFailed() && presentation && controller && !awaitingScene(controller)) {
      presentation.flush();
    }
  }

  function sameSceneOrPlacement(a: SceneBinding | null, b: SceneBinding | null): boolean {
    return (
      a === b ||
      (a?.kind === 'explicit' &&
        b?.kind === 'explicit' &&
        b.placement !== undefined &&
        a.placement === b.placement)
    );
  }

  function flushPendingInstall(): void {
    const pending = pendingInstall;
    if (!pending) {
      return;
    }
    pendingInstall = undefined;
    if (!disposed && !backendFailed() && placement.editor === pending.editor) {
      pending.deliver();
    }
  }

  function publishPendingScene(
    expected: SceneBinding | null = scene,
    publish?: () => void,
    online = true,
  ): void {
    const active = publish ?? presentation?.publishScene;
    if (active) {
      const hadInstall = pendingInstall !== undefined;
      runBoth(flushPendingInstall, () => {
        if (!disposed && !backendFailed() && sameSceneOrPlacement(scene, expected)) {
          const ready = online && (!hadInstall || isBackendOnline());
          if (!disposed && !backendFailed() && sameSceneOrPlacement(scene, expected)) {
            if (!ready) {
              clearDeferredPostFrame();
            }
            if (ready) {
              offlineAriaPending = false;
              if (controller && awaitingScene(controller)) {
                deferredPackFlush = false;
                active();
              }
            } else if (offlineAriaPending || deferredPackFlush || online) {
              offlineAriaPending = false;
              deferredPackFlush = false;
              presentation?.flush();
            }
          }
        }
      });
    } else {
      flushPendingInstall();
    }
  }

  function releaseFailedExplicitScene(): void {
    if (
      !disposed &&
      !graphHost.active &&
      pyramid === null &&
      request === undefined &&
      scene &&
      scene.storage !== 'pyramid'
    ) {
      releaseScene(undefined, undefined, null, true);
    }
  }

  function notifyState(state: RenderBackendState): void {
    if (state === 'failed') {
      detachInput(true);
      discardPresentation();
      if (attachment) {
        attachment.canvas.style.visibility = 'hidden';
      }
      if (!published || disposed) {
        runBoth(releaseFailedExplicitScene, stopFrames);
        return;
      }
      mutate(() => {
        stateNotification = 'failed';
        runBoth(() => {
          graphHost.onBackendFailed((failed) => releaseScene(failed, undefined, null, true));
          releaseFailedExplicitScene();
        }, stopFrames);
      });
      return;
    }
    if (state === 'ready') {
      graphHost.onBackendReady();
    } else {
      detachInput(true);
      discardPresentation();
      stopFrames();
      if (state === 'lost') {
        pauseNavigation();
      }
    }
    if (attachment && graphHost.active && state !== 'ready') {
      attachment.canvas.style.visibility = 'hidden';
    }
    if (!published || (disposed && state !== 'disposed')) {
      return;
    }
    if (state === 'disposed') {
      stateNotification = undefined;
      deliverState('disposed');
      return;
    }
    mutate(() => {
      stateNotification = state;
      if (state === 'ready') {
        // A replacement may have arrived before startup or during replay.
        // A subscriber can issue fresh GPU writes only after this handoff.
        publishPendingScene();
      }
    });
  }

  function pauseNavigation() {
    shown = false;
    clearPresentedCache();
    const current = cache;
    navigation?.cancel();
    current?.pause();
  }

  // isContextLost() can precede webglcontextlost by a task. Stop both
  // consumers before a supplier or command continuation can use that gap.
  function pyramidReady(token: number): boolean {
    if (token !== lifetime || backend?.state !== 'ready') {
      return false;
    }
    const ready = isBackendOnline() && camera.widthCss > 0 && camera.heightCss > 0;
    if (token !== lifetime) {
      return false;
    }
    if (!ready) {
      pauseNavigation();
    }
    return ready;
  }

  function deliverState(state: RenderBackendState): void {
    const observer = onStateChange;
    if (state === 'disposed') {
      onStateChange = undefined;
    }
    observer?.(state);
  }

  function finishRevocations(): void {
    for (const pending of revoking) {
      pending.abort();
    }
  }

  function flushStateNotification(): void {
    // An abort listener can call dispose while an earlier batch is
    // unwinding. Finish every detached request before notifying the host.
    runBoth(
      () =>
        runBoth(
          () => {
            if (stateNotification === 'failed') {
              finishRevocations();
            }
          },
          () => graphHost.flushFailure(),
        ),
      () =>
        runBoth(
          () => {
            if (stateNotification !== undefined) {
              flushBackendState();
            }
          },
          () => flushInput(),
        ),
    );
  }

  function flushBackendState(): void {
    // Leave the terminal event queued during teardown. A nested dispose
    // must deliver it before removing the surface and reporting disposal.
    runBoth(
      () => {
        if (stateNotification === 'failed' && !graphHost.active) {
          if (pyramid !== null || request !== undefined || scene?.storage === 'pyramid') {
            revoke(undefined, false, true);
          } else if (scene) {
            releaseScene(undefined, undefined, null, true);
          }
        }
      },
      () => {
        const state = stateNotification;
        if (state !== undefined) {
          stateNotification = undefined;
          if (state === 'failed' && !controller) {
            // A failure can interrupt the handoff to a new controller.
            interaction = createInteractionSlot(false);
          }
          runBoth(
            () => deliverState(state),
            () => {
              if (state === 'failed') {
                deferredPackFlush = false;
                presentation?.flush();
              } else if (state === 'lost' || state === 'pending') {
                flushDeferredPack();
              }
            },
          );
        }
      },
    );
  }

  function mutate<T>(fn: () => T): T {
    mutationDepth++;
    let failed = false;
    let primary: unknown;
    let result!: T;
    try {
      result = fn();
    } catch (error) {
      failed = true;
      primary = error;
    }
    mutationDepth--;
    if (mutationDepth === 0) {
      try {
        runBoth(flushStateNotification, scheduleFrame);
      } catch (error) {
        if (!failed) {
          failed = true;
          primary = error;
        }
      }
    }
    if (failed) {
      throw primary;
    }
    return result;
  }

  function mutatePages(update: () => void): void {
    mutate(() => backend!.commitSceneChunks(update, true));
  }

  function batchHighlights(update: () => void): void {
    if (backend) {
      backend.batchSceneChunks(update, true);
    } else {
      update();
    }
  }

  function autoFit(bounds: Bounds | null): Fit {
    return { bounds, options: { paddingCss: 8, durationMs: 0 }, automatic: true };
  }

  function applyFit(): void {
    if (fit?.bounds && Math.min(camera.widthCss, camera.heightCss) > fit.options.paddingCss * 2) {
      const { bounds, options, automatic } = fit;
      // Keep the first graph fit live until a draw commits. A resize or mode
      // switch during context loss may invalidate the pose we just computed.
      if (!automatic || !graphHost.active || scene) {
        fit = null;
      }
      const target = automatic
        ? fitTargetBounds(bounds, camera.mode, camera.heightCss, options.paddingCss)
        : bounds;
      camera.fitBounds(target, options);
    }
  }

  function confirmSurfaceSize(): boolean {
    if (surfaceSize?.sizeIsCurrent()) {
      return true;
    }
    awaitingSurfaceSize = true;
    return false;
  }

  function readFitOptions(options: FitOptions = {}): Required<FitOptions> {
    const paddingCss = nonnegative(options.paddingCss ?? 0, 'paddingCss');
    const durationMs = nonnegative(options.durationMs ?? 240, 'durationMs');
    return { paddingCss, durationMs };
  }

  function requestFit(
    token: number,
    bounds: Bounds,
    options: Required<FitOptions>,
    rev: number,
  ): boolean {
    const next = { minU: 0, minV: 0, minZ: 0, maxU: 0, maxV: 0, maxHeightZ: 0 };
    readBounds(bounds, next);
    alive();
    if (token !== lifetime || rev !== generation || (!scene && !graphHost.active)) {
      return false;
    }
    if (camera.mode === 'isometric') {
      validateIsometricFitBounds(next);
    }
    resizeAnchor = null;
    fit = { bounds: next, options, automatic: false };
    if (confirmSurfaceSize()) {
      applyFit();
    }
    finishNavigation();
    return true;
  }

  function resize(width: number, height: number): void {
    const wasAwaiting = awaitingSurfaceSize;
    if (resizeAnchor && width && height) {
      const scale = camera.zoom / resizeAnchor.zoom;
      const dx = ((scale * resizeAnchor.x) / width - 0.5) * (width - camera.widthCss);
      const dy = ((scale * resizeAnchor.y) / height - 0.5) * (height - camera.heightCss);
      if (dx || dy) {
        camera.panBy(dx, dy);
      }
    }
    resizeAnchor = null;
    camera.resize(width, height);
    function afterResize(): void {
      if (disposed) {
        return;
      }
      if (deferredSurfaceFrame) {
        deferredSurfaceFrame = false;
        frame(clock.now());
      } else if (wasAwaiting && frameStatus !== 'idle') {
        invalidate();
      } else if (wasAwaiting && presentedView()) {
        input?.flush(true);
      }
    }
    runBoth(
      () => {
        try {
          if (!width || !height) {
            discardPresentation();
            stopFrames();
            pauseNavigation();
            if (graphHost.active) {
              attachment!.canvas.style.visibility = 'hidden';
            }
          }
          applyFit();
        } finally {
          awaitingSurfaceSize = false;
        }
      },
      () =>
        runBoth(flushInput, () =>
          runBoth(() => {
            if (!width || !height) {
              flushDeferredPack();
            }
          }, afterResize),
        ),
    );
  }

  function applyMotion(): void {
    const next = reducedMotion === 'system' ? (motion?.matches ?? false) : reducedMotion;
    if (next !== reduce) {
      reduce = next;
      camera.setReducedMotion(reduce);
      if (reduce && lodFrame?.transitioning) {
        lodFrame.reset();
        invalidate();
      } else if (preparing) {
        invalidate();
      }
      flushInput();
    }
  }

  function watchResolution(): void {
    if (disposed || !view) {
      return;
    }
    resolution?.removeEventListener('change', watchResolution);
    dpr = view.devicePixelRatio || 1;
    resolution = view.matchMedia('(resolution: ' + dpr + 'dppx)');
    resolution.addEventListener('change', watchResolution);
    invalidate();
  }

  let previewsDirty = false;
  let previewRevision = 0;

  // The fit uses the first confirmed surface and the actual projection of
  // this frame. Only the ground and rendered heights matter. An invisible
  // port may extend the culling envelope far beyond the viewport.
  function prepareOpening(
    { bounds }: PyramidBinding,
    activeLod: ReturnType<typeof createLodFrame>,
    now: number,
  ): RegionView {
    const paddingCss = Math.min(8, camera.widthCss / 4, camera.heightCss / 4);
    const margin = pyramidMargin(camera, submission);
    if (cameraMap && intersects(camera, bounds, margin)) {
      const current = prepareCut(activeLod, now);
      // The selector charges only a cut that would present a visible surface.
      if (activeLod.selection.requiredInstances !== null || current.targets.slots.length) {
        return current;
      }
    }
    const target = fitTargetBounds(bounds, camera.mode, camera.heightCss, paddingCss);
    fit = null;
    const { centerU, centerV, zoom } = camera;
    poseBeforeFit = { centerU, centerV, zoom };
    fittingOpening = true;
    try {
      camera.fitBounds(target, { paddingCss, durationMs: 0 });
    } finally {
      fittingOpening = false;
    }
    check(visibleGround(camera, bounds, margin), 'Cannot fit pyramid ground');
    return prepareCut(activeLod, now);
  }

  function preparePaint(pitch: number) {
    const paint = worldPalette(world, camera.mode, theme, monochrome, pitch);
    submission.background = paint.background;
    submission.palette = paint.palette;
    return paint.style;
  }

  function prepareCut(
    activeLod: ReturnType<typeof createLodFrame>,
    now: number,
    isReplacement = false,
  ): RegionView {
    const style = preparePaint(camera.cellPitchCss(1));
    const margin = strokeMarginCss(style, camera);
    return activeLod.prepare(
      margin,
      now,
      reduce,
      isReplacement ? undefined : selection,
      isReplacement ? undefined : regions,
    );
  }

  let frameShape: number;
  let frameInteraction: number;
  let frameGesture: number;
  let frameCache: number | undefined;
  let frameDebug: DebugFlags;
  let framePreviews: number;
  let frameTheme: WorldTheme;
  let frameMonochrome: boolean;
  let frameReduced: boolean;
  let framePatched = false;

  function releaseRoute(renderer: OwnedWebGL2Backend): void {
    const previous = residentRoute;
    residentRoute = undefined;
    previous?.release(renderer);
  }

  function captureFrameView(): void {
    frameCamera.mode = camera.mode;
    frameCamera.centerU = camera.centerU;
    frameCamera.centerV = camera.centerV;
    frameCamera.zoom = camera.zoom;
    frameCamera.widthCss = camera.widthCss;
    frameCamera.heightCss = camera.heightCss;
    frameShape = shapeRevision;
    frameInteraction = presentation!.revision;
    frameGesture = placementPreview.revision;
    frameCache = cache?.revision;
    frameDebug = debug;
    framePreviews = previewRevision;
    frameTheme = theme;
    frameMonochrome = monochrome;
    frameReduced = reduce;
    frameTextRevision = textRevision;
    frameLabelsVisible = labelsVisible;
    framePatched = false;
  }

  function frameViewIntact(): boolean {
    return frameNonTextIntact() && frameTextIntact();
  }

  function frameTextIntact(): boolean {
    return textRevision === frameTextRevision;
  }

  function frameNonTextIntact(): boolean {
    return (
      camera.mode === frameCamera.mode &&
      camera.centerU === frameCamera.centerU &&
      camera.centerV === frameCamera.centerV &&
      camera.zoom === frameCamera.zoom &&
      camera.widthCss === frameCamera.widthCss &&
      camera.heightCss === frameCamera.heightCss &&
      shapeRevision === frameShape &&
      presentation?.revision === frameInteraction &&
      frameGesture === placementPreview.revision &&
      cache?.revision === frameCache &&
      debug === frameDebug &&
      previewRevision === framePreviews &&
      theme === frameTheme &&
      monochrome === frameMonochrome &&
      reduce === frameReduced &&
      !framePatched &&
      (!input || input.hoverPreparedIntact)
    );
  }

  function ownsLod(binding: SceneBinding) {
    return () =>
      !disposed &&
      (scene === binding || graphHost.pending?.binding === binding || staging === binding);
  }

  function frame(now: number): void {
    // A previously requested frame can run from a publication callback.
    // The outer mutation will schedule it once the pages are drawable.
    if (mutationDepth) {
      frameStatus = 'pending';
      return;
    }
    let failed = false;
    let primary: unknown;
    try {
      renderFrame(now);
    } catch (error) {
      failed = true;
      primary = error;
    }
    try {
      if (frameStatus === 'idle' && !deferredSurfaceFrame) {
        flushDeferredPack();
      }
    } catch (error) {
      if (!failed) {
        failed = true;
        primary = error;
      }
    }
    try {
      flushInput();
    } catch (error) {
      if (!failed) {
        throw error;
      }
    }
    if (failed) {
      throw primary;
    }
  }

  function renderFrame(now: number): void {
    frameStatus = 'idle';
    const replacement = graphHost.pending;
    let binding = replacement?.binding ?? scene;
    let overlay = replacement?.highlights ?? highlights;
    const owner = graphHost.opening;
    const renderer = backend;
    const stillCurrent = () =>
      !disposed &&
      (replacement
        ? graphHost.pending === replacement && graphHost.opening === owner
        : scene === binding || staging === binding);
    if (
      !binding ||
      !isBackendOnline(renderer) ||
      !stillCurrent() ||
      !camera.widthCss ||
      !camera.heightCss
    ) {
      if (!preparing || !isBackendOnline(renderer) || disposed) {
        continuous = false;
      }
      if (binding?.storage === 'pyramid' && binding === scene && shown) {
        pauseNavigation();
      }
      return;
    }
    const prepStart = clock.now();
    if (!confirmSurfaceSize()) {
      deferredSurfaceFrame = true;
      return;
    }
    let stagedHighlights: typeof highlights;
    const prevPreparing = preparing;
    const prevCommitted = committedFrame;
    const prevPendingFrameFlush = pendingFrameFlush;
    const startFrameId = sample.frameId;
    let frameCommitted = false;
    committedFrame = false;
    const token = lifetime;
    const currentScene = scene;
    let widthPx = 0;
    let heightPx = 0;
    let surfaceTouched = false;
    let preparedLod = replacement ? undefined : lodFrame;
    let nextMap: PyramidBinding | undefined;
    // A context query can itself release the scene. Check ownership last.
    const frameReady = () => isBackendOnline(renderer) && stillCurrent();
    const canSubmit = () => frameReady() && frameViewIntact() && presentation!.isPrepared();
    preparing = true;
    try {
      surfaceSize!.writeBackingSize(dpr, drawingBuffer);
      surfaceTouched = renderer.resizeDrawingBuffer(
        drawingBuffer.width,
        drawingBuffer.height,
        drawingBuffer,
      );
      ({ width: widthPx, height: heightPx } = drawingBuffer);
      if (!widthPx || !heightPx || !stillCurrent()) {
        return;
      }
      const opening = binding.storage === 'pyramid' && pyramid?.state === 'loading';
      let nextTargets: ReturnType<typeof buildPyramidTargetIndex> | undefined;
      if (binding.storage === 'pyramid') {
        navigation!.prepare(camera);
        if (!frameReady()) {
          return;
        }
        try {
          if (residentRevision !== cache!.revision) {
            const next = binding.stage(cache!.parts);
            if (!frameReady()) {
              return;
            }
            nextTargets = buildPyramidTargetIndex(next.snapshot);
            nextMap = staging = binding = next;
            preparedLod = undefined;
            overlay = stagedOverlay = createHighlights(
              renderer,
              next.snapshot,
              next.world,
              'highlight:' + ++generation,
              { debug, lod: true, index: nextTargets, previous: highlights?.retained },
            );
          }
          assertPyramidAttached(binding.snapshot);
        } catch (error) {
          if (stillCurrent()) {
            failSource(error);
          }
          return;
        }
      }
      let animated = camera.advance(now);
      captureFrameView();
      submission.widthPx = widthPx;
      submission.heightPx = heightPx;
      submission.views = previews!.collect(submission, theme, monochrome);
      let cells: readonly number[] = chunks;
      let visible: number;
      let detail: AssemblyDetail;
      if (binding.lod) {
        const targets = nextMap ? nextTargets : replacement?.targets;
        if (targets) {
          batchHighlights(() => {
            nextMap?.install(renderer);
            if (frameReady()) {
              overlay!.sync(presentation!.stage(targets));
              if (frameReady()) {
                overlay!.syncTargetHighlights(highlightedTargetIds);
              }
            }
          });
          if (!frameReady()) {
            return;
          }
        }
        preparedLod ??= createLodFrame(
          binding.lod,
          targets ?? getControllerTargetIndex(controller!)!,
          renderer,
          submission,
          camera,
          overlay!,
          presentation!,
          !!replacement && shown && presented.mode === camera.mode && regions?.detail === 'summary',
          ownsLod(binding),
          nextMap ? lodFrame?.history : undefined,
          cache?.awaitingCoverage,
        );
        if (!targets) {
          lodFrame = preparedLod;
        }
        if (opening && binding.storage === 'pyramid') {
          try {
            candidate = prepareOpening(binding, preparedLod, now);
            if (poseBeforeFit) {
              captureFrameView();
              animated = false;
            }
          } catch (error) {
            failSource(error);
            return;
          }
        } else {
          candidate = prepareCut(preparedLod, now, !!targets);
        }
        if (!frameReady() || !frameViewIntact()) {
          if (frameReady()) {
            invalidate();
          }
          return;
        }
        if (
          opening &&
          (!candidate.targets.slots.length ||
            candidate.targets.unsupported ||
            !preparedLod.selection.cost)
        ) {
          failSource(
            new Error('Cannot present a complete pyramid root'),
            preparedLod.selection.requiredInstances,
          );
          return;
        }
        visible = candidate.visibleInstances;
        detail = 'coarse';
      } else {
        check(binding.kind === 'explicit', 'Missing resident index');
        const pitch = camera.cellPitchCss(1);
        const paint = preparePaint(pitch);
        frustum.marginCss =
          binding.diagram?.marginCss(frameCamera.zoom) ?? strokeMarginCss(paint, frameCamera);
        queryFrustumChunks(binding.index, frameCamera, frustum);
        if (binding.diagram) {
          cells = binding.diagram.prepareCells(frameCamera, chunks);
        }
        visible = binding.countVisible(frameCamera, chunks, frustum.marginCss);
        if (!frameReady()) {
          return;
        }
        detail = binding.diagram ? 'full' : chooseDetail(directDetail, visible, pitch);
      }
      const compositionChanged = regions?.targets !== candidate?.targets;
      const changed =
        compositionChanged ||
        !shown ||
        shownShape !== shapeRevision ||
        (candidate ? candidate.detailChanged : directDetail !== detail) ||
        presented.mode !== frameCamera.mode ||
        presented.zoom !== frameCamera.zoom ||
        presented.centerU !== frameCamera.centerU ||
        presented.centerV !== frameCamera.centerV ||
        presented.widthCss !== frameCamera.widthCss ||
        presented.heightCss !== frameCamera.heightCss ||
        previewsDirty ||
        sample.dpr !== dpr;
      const controlledId =
        compositionChanged && controller!.hoverControlled ? controller!.hoveredId : null;
      const recheckHover =
        controlledId !== null &&
        (regions?.targets.visible(controlledId) ?? true) !==
          (candidate?.targets.visible(controlledId) ?? true);
      const hover =
        changed || input!.hoverPending
          ? input!.prepareHover(frameCamera, detail, recheckHover)
          : undefined;
      if (!frameReady() || !frameViewIntact()) {
        if (frameReady()) {
          invalidate();
        }
        return;
      }
      const updates = presentation!.prepare(
        candidate?.targets,
        hover,
        binding.storage === 'pyramid' ? preparedLod : undefined,
      );
      if (updates === false) {
        if (stillCurrent()) {
          invalidate();
        }
        return;
      }
      const sheet = binding.kind === 'explicit' && binding.diagram;
      if (updates || sheet) {
        if (updates) {
          stagedHighlights = overlay;
          frameHighlights = updates;
        }
        batchHighlights(() => {
          if (updates) {
            overlay!.apply(updates);
          }
          if (sheet) {
            overlay!.prepareSheet(cells);
          }
        });
        if (!frameReady() || !frameViewIntact()) {
          if (frameReady()) {
            invalidate();
          }
          return;
        }
      }
      // Reconcile requests once, outside drawing and context restoration.
      // Commands during upload invalidate this frame and win on the next one.
      const trace = binding.storage === 'pyramid' ? cache!.trace : undefined;
      const selected = trace?.edge;
      const prepared =
        binding.storage === 'pyramid' && selected
          ? preparePyramidHighlight(
              trace,
              binding.snapshot,
              candidate!,
              frameCamera,
              preparedLod!.mandatoryRemaining,
              mapEdge(residentRoute),
            )
          : requested;
      const route = typeof prepared === 'string' ? undefined : prepared;
      const edge = mapEdge(route);
      let edgeStatus: EdgeHighlight['status'] | undefined =
        typeof prepared === 'string' ? prepared : undefined;
      // An interrupted upload can leave the new path cached for a camera
      // that was never presented. Check for missing pages even on a retry
      // at the last presented camera.
      if (route !== residentRoute || (sheet && route)) {
        renderer.batchSceneChunks(() => {
          if (route !== residentRoute) {
            releaseRoute(renderer);
          }
          // A pack change replaces the local binding but preserves the
          // requested path. Text-only changes keep the same map detail cut.
          const isCurrent = () =>
            !backendFailed() &&
            (trace
              ? stillCurrent() && trace.edge === selected && frameNonTextIntact()
              : requested === route);
          if (route && isCurrent()) {
            residentRoute = route;
            route.install(renderer, isCurrent, cells, frameCamera.zoom);
            if (residentRoute === route && !isCurrent()) {
              residentRoute = undefined;
              route.release(renderer);
            }
          }
        }, true);
        if (!frameReady() || !frameViewIntact()) {
          if (frameReady()) {
            invalidate();
          }
          return;
        }
      }
      let hint: PlacementOverlay | undefined;
      if (binding.kind === 'explicit' && binding.placement) {
        const { portTop } = binding;
        // A scene replacement during upload must retire both markers together.
        renderer.commitSceneChunks(() => {
          hint = input!.placement.prepare(
            renderer,
            frameCamera,
            candidate,
            preparedLod?.mandatoryRemaining ?? Infinity,
            detail,
          );
          if (!candidate && canSubmit()) {
            overlay!.prepareDirect(chunks, frameCamera, frustum.marginCss, portTop);
          }
        }, true);
        if (!canSubmit()) {
          if (frameReady()) {
            invalidate();
          }
          return;
        }
      }
      let expected: number | undefined;
      if (candidate) {
        let rows: number | null = null;
        renderer.batchSceneChunks(() => {
          rows = preparedLod!.append(candidate!, drawIds, canSubmit, edge, hint);
        }, true);
        if (rows === null || !frameReady() || !frameViewIntact()) {
          if (frameReady()) {
            invalidate();
          }
          return;
        }
        edgeStatus ??= preparedLod!.edgeStatus;
        expected = rows;
      } else {
        check(binding.kind === 'explicit', 'Missing resident scene');
        let draws = binding.append(chunks, frameCamera, detail, drawIds);
        // Submit each Pass-3 layer across all visible chunks so targets never
        // draw above debug, hover, selection or focus from an earlier chunk.
        draws = highlights!.appendChunks(
          chunks,
          frameCamera.mode,
          detail,
          drawIds,
          draws,
          sheet ? cells : undefined,
        );
        drawIds.length = draws;
        if (route && 'appendVisible' in route) {
          route.appendVisible(cells, frameCamera.zoom, drawIds);
        } else if (edge) {
          edgeStatus = edge.admit(frameCamera, Infinity);
          if (edgeStatus === 'shown') {
            edge.append(drawIds);
          }
        }
        hint?.append(drawIds);
      }
      if (!presentation!.isPrepared() || !frameViewIntact()) {
        presentation!.discard();
        if (frameReady()) {
          invalidate();
        }
        return;
      }
      const blend = preparedLod?.blend;
      const labels = frameLabelsVisible ? labelSource(binding) : undefined;
      const dynamic = labels?.cache.hasDynamic
        ? (dynamicText ??= new DynamicText(attachment!.surface, fontChanged))
        : undefined;
      const text = labels
        ? (placer ??= createLabelPlacer()).prepare(
            labels,
            renderer,
            submission,
            previews!,
            chunks,
            detail,
            candidate,
            preparedLod?.remaining ?? Infinity,
            dynamic,
            canSubmit,
            hint,
          )
        : binding.kind === 'explicit'
          ? binding.diagram?.prepareText(submission, chunks)
          : undefined;
      // Font and canvas callbacks can invalidate this attempt, even if a
      // toggle restores the original value before measurement returns.
      if (!canSubmit() || dynamic?.cancelled) {
        if (frameReady()) {
          invalidate();
        }
        return;
      }
      if (text && expected !== undefined) {
        expected += text.screenCount;
      }
      const expectedB =
        (preparedLod?.expectedB ?? 0) + (blend?.active === 'b' ? (text?.screenCount ?? 0) : 0);
      const prepMs = clock.now() - prepStart;
      // Input may revoke the prepared frame between passes. Keep its GPU
      // pages alive until draw returns, then reconcile the surviving owner.
      let drawn: boolean;
      drawingFrame = true;
      drawingHighlights = stagedHighlights = highlights;
      try {
        drawn = renderer.draw(submission, blend, text, canSubmit);
      } finally {
        drawingFrame = false;
        if (renderer.didEnterResolve()) {
          surfaceTouched = true;
        }
        dynamicText?.release();
        drawingHighlights = undefined;
      }
      if (!drawn) {
        if (stillCurrent() && (!presentation!.isPrepared() || !frameViewIntact())) {
          presentation!.discard();
          invalidate();
        }
        return;
      }
      const submittedB = blend?.submittedB ?? 0;
      check(
        expected === undefined ||
          (expected === renderer.submittedInstances && expectedB === submittedB),
        'Unexpected main view submission',
      );
      stagedHighlights = undefined;
      const previous = scene;
      const oldHighlights = highlights;
      if (replacement) {
        if (
          fit?.automatic &&
          Math.min(camera.widthCss, camera.heightCss) > fit.options.paddingCss * 2
        ) {
          fit = null;
        }
        scene = binding;
        dynamicText?.retain(undefined);
        highlights = overlay;
        graphHost.consumePending();
      } else if (nextMap) {
        scene = nextMap;
        highlights = overlay;
        staging = undefined;
        // Publication can revoke the installation from inside an observer.
        // Keep both owners reachable by teardown until the old pages retire.
        stagedOverlay = oldHighlights;
        residentRevision = frameCache!;
      }
      lodFrame = preparedLod;
      lodFrame?.commit();
      if (text && labels) {
        placer!.commit();
      } else {
        placer?.clearShown();
      }
      hadShownLabels = !!text && (text.groundCount > 0 || text.screenCount > 0);
      selection = lodFrame?.selection;
      if (blend) {
        transitionStats.active = blend.active;
        transitionStats.weightB = blend.weightB;
        transitionStats.submittedB = submittedB;
        transitionStats.submittedA = renderer.submittedInstances - submittedB;
      }
      sample.detailTransition = blend ? transitionStats : null;
      sample.submittedInstances = renderer.submittedInstances;
      sample.requiredInstances = selection?.requiredInstances ?? null;
      sample.deferredExpansions = selection?.deferredExpansions ?? 0;
      sample.frameTimeMs =
        (continuous || deferredContinueFrameId === sample.frameId) && sample.frameAtMs !== null
          ? now - sample.frameAtMs
          : null;
      const frameId = ++sample.frameId;
      clearDeferredPostFrame();
      deferredContinueFrameId = null;
      sample.frameAtMs = now;
      sample.cpuFramePrepMs = prepMs;
      if (selected || edge) {
        edgeStats.edgeId = selected?.id ?? edge!.edgeId;
        edgeStats.status = edgeStatus!;
        sample.edgeHighlight = edgeStats;
      } else {
        sample.edgeHighlight = null;
      }
      sample.viewMode = frameCamera.mode;
      sample.visibleInstances = visible;
      sample.detail = candidate?.detail ?? detail;
      sample.dpr = dpr;
      sample.chunkUploads = renderer.chunkUploads;
      sample.previewChunkUploads = renderer.previewChunkUploads;
      sample.attributeUploadBytes = renderer.attributeUploadBytes;
      presented.mode = frameCamera.mode;
      presented.centerU = frameCamera.centerU;
      presented.centerV = frameCamera.centerV;
      presented.zoom = frameCamera.zoom;
      presented.widthCss = frameCamera.widthCss;
      presented.heightCss = frameCamera.heightCss;
      previews!.commit();
      previewsDirty = false;
      shownShape = shapeRevision;
      shown = true;
      presentedContainersCache = null;
      regions = candidate;
      pressed = undefined;
      directDetail = detail;
      const committedInput = input!;
      const committedPresentation = presentation!;
      // A release can reenter at the first context or surface check below.
      // Its admission must already reflect the markers in this frame.
      committedInput.placement.commit();
      committedPresentation.commit();
      frameCommitted = true;
      committedFrame = true;
      continuous = true;
      pendingFrameFlush = true;
      committedInput.commitHover();
      if (replacement) {
        graphHost.markPublished(owner!, replacement.result);
        if (oldHighlights || previous) {
          renderer.commitSceneChunks(() => {
            oldHighlights?.dispose();
            previous?.release(renderer);
          }, true);
        }
      }
      let liveFrame = true;
      if (binding.storage !== 'pyramid') {
        liveFrame = owner === graphHost.opening && scene === binding && presentedView() !== null;
        if (liveFrame) {
          committedInput.commit();
          liveFrame = owner === graphHost.opening && scene === binding && presentedView() !== null;
        }
      }
      if (liveFrame) {
        const { canvas } = attachment!;
        if (canvas.style.visibility) {
          canvas.style.visibility = '';
        }
      }
      if (opening && binding.storage === 'pyramid' && scene === binding) {
        poseBeforeFit = undefined;
        pyramid = readyPyramid();
        const { source, view } = binding.snapshot.part.ref.version;
        cameraMap = { source, view };
        interaction.set(controller!);
      }
      // The submitted focus, its command result and ARIA belong to one frame.
      // Even a press recheck or retiring old GPU pages can report context loss.
      let failure: { error: unknown } | undefined;
      if (navigation && !opening && scene === binding) {
        try {
          navigation.commit(lodFrame!);
        } catch (error) {
          failure = { error };
        }
      }
      // An online post-draw pack switch defers flush until the new pack draws;
      // an offline switch has no pending draw and must finish publishing now.
      const explicitBinding = binding.kind === 'explicit' ? binding : null;
      const isSamePack = () =>
        presentation === committedPresentation &&
        explicitBinding !== null &&
        scene?.kind === 'explicit' &&
        scene !== explicitBinding &&
        scene.snapshot === explicitBinding.snapshot &&
        controller !== null &&
        !awaitingScene(controller);
      const flushOfflinePack = isSamePack() && !isBackendOnline(renderer);
      const stillSamePack = isSamePack();
      if (
        presentation === committedPresentation &&
        (scene === binding || (flushOfflinePack && stillSamePack))
      ) {
        deferredPackFlush = false;
        pendingFrameFlush = false;
        try {
          committedPresentation.flush();
        } catch (error) {
          failure ??= { error };
        }
      } else if (stillSamePack) {
        deferredPackFlush = true;
      }
      pendingFrameFlush = false;
      if (nextMap) {
        renderer.commitSceneChunks(() => {
          nextMap!.commit(renderer);
          oldHighlights?.dispose();
        }, true);
        stagedOverlay = undefined;
      }
      if (
        scene === binding &&
        sample.frameId === frameId &&
        (animated || lodFrame?.transitioning) &&
        (binding.storage === 'pyramid' ? presentedView() !== null : liveFrame)
      ) {
        invalidate();
      }
      if (binding.storage === 'pyramid' && scene === binding && presentedView()) {
        committedInput.commit();
      }
      if (opening && scene === binding) {
        try {
          notifyPyramid?.(pyramid!);
        } catch (error) {
          failure ??= { error };
        }
      }
      if (owner) {
        try {
          graphHost.flushPublished(owner, () => scene === binding && presentedView() !== null);
        } catch (error) {
          failure ??= { error };
        }
      }
      const notify = onFrame;
      try {
        if (notify && scene === binding && presentedView() && sample.frameId === frameId) {
          if (presentation === committedPresentation && committedPresentation.publishing) {
            const pending = beginDeferredPostFrame(frameId, committedPresentation);
            pending.binding = binding;
            pending.notify = notify;
            deferPostFrame(pending, runDeferredOnFrame, committedPresentation);
          } else {
            notify(frameId);
          }
        }
      } catch (error) {
        failure ??= { error };
      }
      try {
        // A local pack change can keep a tap on the displayed footprint.
        // A different installation has a separate input queue.
        if (input === committedInput && presentedView() && sample.frameId === frameId) {
          if (presentation === committedPresentation && committedPresentation.publishing) {
            const pending = beginDeferredPostFrame(frameId, committedPresentation);
            pending.input = committedInput;
            deferPostFrame(pending, runDeferredInputFlush, committedPresentation);
          } else {
            committedInput.flush();
          }
        }
      } catch (error) {
        failure ??= { error };
      }
      // Publish input and accessibility before a supplier can observe a new view.
      if (cache && scene === binding && shown && pyramidReady(lifetime)) {
        cache.commit(lodFrame!);
      }
      if (failure) {
        throw failure.error;
      }
    } catch (error) {
      if (!replacement || !owner || !graphHost.failPending(owner, replacement, error)) {
        throw error;
      }
    } finally {
      dynamicText?.release();
      if (
        !frameCommitted &&
        (stillCurrent() || (replacement && replacement === graphHost.pending))
      ) {
        presentation?.discard();
      }
      if (!frameCommitted) {
        placer?.discard();
        input?.discardHover();
      }
      if (nextMap && staging === nextMap) {
        // A text-only interruption leaves immutable pages valid for the retry.
        const keepPages =
          !surfaceTouched && frameReady() && frameNonTextIntact() && !frameTextIntact();
        const abandoned = stagedOverlay;
        staging = stagedOverlay = undefined;
        renderer.commitSceneChunks(() => {
          abandoned?.dispose();
          if (!keepPages) {
            nextMap!.rollback(renderer);
          }
        }, true);
      }
      if (!frameCommitted && !disposed && token === lifetime && scene === currentScene) {
        dynamicText?.retain(labelSource(scene)?.cache.has);
      }
      if (
        !frameCommitted &&
        surfaceTouched &&
        !disposed &&
        attachment &&
        token === lifetime &&
        (scene !== null || graphHost.pending !== undefined)
      ) {
        // A resize clears the default framebuffer before draw. A cancelled
        // offscreen pass alone leaves the previous image and gesture intact.
        attachment.canvas.style.visibility = 'hidden';
        shown = false;
        clearPresentedCache();
        detachInput(true);
        input?.reset();
        if (isBackendOnline(renderer) && widthPx > 0 && heightPx > 0) {
          invalidate();
        }
      }
      // The fit belongs to the candidate until its first successful draw.
      if (poseBeforeFit && scene === binding) {
        camera.flyTo(poseBeforeFit, 0);
        poseBeforeFit = undefined;
      }
      candidate = undefined;
      preparing = prevPreparing;
      committedFrame = prevCommitted;
      pendingFrameFlush = prevPendingFrameFlush;
      if (!prevPreparing) {
        const wasContinuous = continuous && sample.frameId !== startFrameId;
        continuous = wasContinuous && (frameStatus !== 'idle' || deferredSurfaceFrame);
        if (
          wasContinuous &&
          !continuous &&
          !disposed &&
          shown &&
          backend?.state === 'ready' &&
          presentation?.draining
        ) {
          deferredContinueFrameId = sample.frameId;
        }
      }
      const affected = frameHighlights;
      frameHighlights = undefined;
      if (stagedHighlights && stagedHighlights === highlights && affected !== undefined) {
        const restore = affected === null ? null : presentation!.restoreHighlights(affected);
        if (!restore) {
          batchHighlights(() => highlights!.sync(getHighlightTargets(controller!)));
        } else if (restore.length) {
          batchHighlights(() => highlights!.apply(restore));
        }
      }
      if (targetHighlightsDirty && !disposed) {
        targetHighlightsDirty = false;
        batchHighlights(() => {
          highlights?.syncTargetHighlights(highlightedTargetIds);
          graphHost.pending?.highlights.syncTargetHighlights(highlightedTargetIds);
        });
      }
    }
  }

  function presentedView(): CameraView | null {
    if (!shown || backend?.state !== 'ready') {
      return null;
    }
    // The context query can synchronously hide or replace the displayed scene.
    const binding = scene;
    return isBackendOnline() && shown && scene === binding ? presented : null;
  }

  function canResolve(): boolean {
    return presentedView() !== null && shownShape === shapeRevision;
  }

  function preservePress(binding: SceneBinding): PressGeometry | undefined {
    if (!input?.trackingPress) {
      return;
    }
    return (pressed ??= { world: binding.world, attributes: new Map(), regions: new Map() });
  }

  function canPick(): boolean {
    return (
      canResolve() &&
      camera.widthCss === presented.widthCss &&
      camera.heightCss === presented.heightCss &&
      confirmSurfaceSize()
    );
  }

  function presentedStateIntact(binding: SceneBinding, frameId: number): boolean {
    return (
      shown &&
      shownShape === shapeRevision &&
      !awaitingSurfaceSize &&
      scene === binding &&
      frameId === sample.frameId &&
      backend?.state === 'ready' &&
      !regions?.targets.unsupported &&
      camera.widthCss === presented.widthCss &&
      camera.heightCss === presented.heightCss
    );
  }

  function presentedIntact(binding: SceneBinding, frameId: number): boolean {
    if (!presentedStateIntact(binding, frameId)) {
      return false;
    }
    // Re-check ownership and size after the external WebGL context query.
    return !backend!.contextLost && presentedStateIntact(binding, frameId);
  }

  function presentedScene(frameId: number): SceneBinding | null {
    const binding = scene;
    if (
      !binding ||
      !shown ||
      shownShape !== shapeRevision ||
      frameId !== sample.frameId ||
      backend?.state !== 'ready' ||
      regions?.targets.unsupported ||
      camera.widthCss !== presented.widthCss ||
      camera.heightCss !== presented.heightCss ||
      !confirmSurfaceSize()
    ) {
      return null;
    }
    return presentedIntact(binding, frameId) ? binding : null;
  }

  function panBy(x: number, y: number): void {
    active();
    camera.panBy(x, y);
    fit = null;
    finishNavigation();
  }

  function zoomAt(x: number, y: number, factor: number): void {
    active();
    camera.zoomAt(x, y, factor);
    resizeAnchor = null;
    fit = null;
    finishNavigation();
  }

  function zoomFromPointer(x: number, y: number, factor: number): void {
    active();
    const resizing = !confirmSurfaceSize();
    const previousZoom = camera.zoom;
    camera.zoomAt(x, y, factor);
    fit = null;
    if (resizing && !resizeAnchor && camera.zoom !== previousZoom) {
      resizeAnchor = { x, y, zoom: previousZoom };
    }
    finishNavigation();
  }

  function pinchFromPointer(
    x: number,
    y: number,
    factor: number,
    dx: number,
    dy: number,
    beforeInvalidate?: (zoom: number) => void,
  ): void {
    active();
    const resizing = !confirmSurfaceSize();
    const previousZoom = camera.zoom;
    pinchCamera(camera, x, y, factor, dx, dy, beforeInvalidate);
    fit = null;
    if (resizing && !resizeAnchor && camera.zoom !== previousZoom) {
      resizeAnchor = { x, y, zoom: previousZoom };
    }
    finishNavigation();
  }

  function clearSampleStats(): void {
    sample.detail = 'empty';
    sample.edgeHighlight = null;
    sample.detailTransition = null;
    sample.submittedInstances = 0;
    sample.visibleInstances = 0;
    sample.requiredInstances = null;
    sample.deferredExpansions = 0;
    sample.frameAtMs = null;
    sample.frameTimeMs = null;
    sample.cpuFramePrepMs = null;
    sample.attributeUploadBytes = 0;
    sample.chunkUploads = 0;
    sample.previewChunkUploads = 0;
  }

  function detachController() {
    unsubscribe?.();
    unsubscribe = undefined;
    clearListeners?.();
    clearListeners = undefined;
    const tree = accessibility;
    accessibility = undefined;
    interaction.revoke();
    controller = null;
    presentation = undefined;
    offlineAriaPending = false;
    deferredPackFlush = false;
    pendingFrameFlush = false;
    clearDeferredPostFrame();
    deferredContinueFrameId = null;
    const oldInput = input;
    input = undefined;
    const root = tree?.detach();
    return {
      remove() {
        try {
          oldInput?.dispose();
        } finally {
          root?.remove();
        }
      },
    };
  }

  function clearSceneBindings(nextFit: Fit | null): {
    readonly previous: SceneBinding | null;
    readonly edge: RequestedRoute | undefined;
    readonly disposeHighlights: () => void;
    readonly pending: { abort(): void } | undefined;
    readonly pose: CameraPose | undefined;
  } {
    const loading = request;
    const outgoing = navigation;
    outgoing?.revoke();
    cache?.trace.revoke();
    sample.edgeHighlight = null;
    edgeStats.edgeId = '';
    edgeStats.status = 'hidden';
    const releasePublished = presentation?.releasePublished;
    const pending = loading && {
      abort() {
        try {
          outgoing?.abort(releasePublished);
        } finally {
          loading.abort('Pyramid installation ended');
          revoking.delete(this);
        }
      },
    };
    if (pending) {
      revoking.add(pending);
    }
    request = undefined;
    cache = undefined;
    navigation = undefined;
    staging = undefined;
    residentRevision = 0;
    const previous = scene;
    detachInput(true);
    scene = null;
    pendingInstall = undefined;
    offlineAriaPending = false;
    deferredPackFlush = false;
    pendingFrameFlush = false;
    clearDeferredPostFrame();
    deferredContinueFrameId = null;
    placement.install();
    if (previous?.kind === 'explicit') {
      previous.labels?.cache.clear();
    }
    placer?.clearShown();
    hadShownLabels = false;
    dynamicText?.retain(undefined);
    const overlay = highlights;
    const staged = stagedOverlay;
    highlights = undefined;
    stagedOverlay = undefined;
    clearTargetHighlights();
    const pose = poseBeforeFit;
    poseBeforeFit = undefined;
    shown = false;
    clearPresentedCache();
    shownShape = -1;
    directDetail = 'full';
    lodFrame = undefined;
    regions = selection = candidate = undefined;
    pressed = undefined;
    fit = nextFit;
    resizeAnchor = null;
    chunks.length = drawIds.length = 0;
    delete submission.views;
    if (previous?.kind === 'explicit') {
      borrowed.delete(previous.source);
    }
    const edge = residentRoute;
    residentRoute = undefined;
    requested = undefined;
    // Both layers may still own GPU pages during a frame publication.
    // Release them in the same backend batch as the outgoing scene.
    function disposeHighlights(): void {
      staged?.dispose();
      overlay?.dispose();
    }
    return { previous, disposeHighlights, pending, pose, edge };
  }

  function releaseSceneResources(
    renderer: OwnedWebGL2Backend | null,
    outgoing: ReturnType<typeof clearSceneBindings>,
    detached: ReturnType<typeof detachController> | undefined,
    clearPreviews: boolean,
  ): void {
    const previousInput = input;
    // Cancelling a frame, releasing capture or removing a focused tree can
    // install another scene. Clear the outgoing pages first, then operate
    // only on the controller and input that owned them.
    function finish() {
      try {
        stopFrames();
      } finally {
        if (detached) {
          detached.remove();
        } else {
          previousInput?.reset(true);
        }
      }
    }
    if (!renderer) {
      finish();
      return;
    }
    renderer.commitSceneChunks(() => {
      try {
        graphHost.dropPending();
        input?.placement.release(renderer);
        outgoing.disposeHighlights();
        if (clearPreviews) {
          previews?.clear();
          previews?.resetCommitted();
        }
        outgoing.edge?.release(renderer);
        outgoing.previous?.release(renderer);
        // A progressive upload can be interrupted before handing its
        // binding to the host. Its pages also belong to the outgoing scene.
        renderer.clearSceneChunks();
      } finally {
        finish();
      }
    });
  }

  function clearGraph(
    previous: ReturnType<typeof graphHost.takeForExplicitScene>,
    next?: ReturnType<typeof graphHost.takeForExplicitScene>,
    nextFit: Fit | null = null,
    clearPreviews = !next,
  ): boolean {
    clearSampleStats();
    return releaseScene(previous, next, nextFit, clearPreviews);
  }

  function releaseScene(
    previous: ReturnType<typeof graphHost.takeForExplicitScene>,
    next?: ReturnType<typeof graphHost.takeForExplicitScene>,
    nextFit: Fit | null = null,
    clearPreviews = false,
  ): boolean {
    attachment!.canvas.style.visibility = 'hidden';
    const revision = ++generation;
    graphHost.clearTransient();
    const switchingMode =
      next !== undefined && (pyramid !== null || scene?.storage === 'pyramid' || !controller);
    const expectedLifetime = switchingMode ? ++lifetime : lifetime;
    const outgoing = clearSceneBindings(nextFit);
    const { pending: pendingPyramid, pose } = outgoing;
    previews?.resetCommitted();
    const detached = switchingMode ? detachController() : undefined;
    if (switchingMode) {
      pyramid = null;
      cameraMap = undefined;
    } else {
      presentation?.clear(next?.installation ?? null, published && !previous && !next);
    }
    if (pose) {
      camera.flyTo(pose, 0);
    } else {
      camera.panBy(0, 0);
    }
    const renderer = backend;
    mutate(() => {
      try {
        releaseSceneResources(renderer, outgoing, detached, clearPreviews || switchingMode);
      } finally {
        try {
          previous?.stop();
        } finally {
          pendingPyramid?.abort();
        }
      }
    });
    if (
      disposed ||
      generation !== revision ||
      lifetime !== expectedLifetime ||
      (switchingMode && (next.work.signal.aborted || renderer?.state === 'failed'))
    ) {
      return false;
    }
    // An abort listener can revoke the incoming graph while the surface is detached.
    if (switchingMode || (previous && !controller && !backendFailed())) {
      try {
        interaction = createInteractionSlot(false);
        bindController(null, resetInteraction);
        connectSurface(controller!);
        if (disposed || generation !== revision || next?.work.signal.aborted) {
          return false;
        }
        presentation!.clear(next?.installation ?? null, !next);
      } catch (error) {
        detachController().remove();
        if (!disposed) {
          interaction = createInteractionSlot(false);
        }
        throw error;
      }
    }
    return (
      generation === revision &&
      lifetime === expectedLifetime &&
      !disposed &&
      (!switchingMode || !backendFailed())
    );
  }

  function replaceLabels(
    current: ExplicitSceneBinding,
    names: readonly MapLabel[],
    rev: number,
  ): void {
    check(
      !disposed && labelRevision === rev && scene === current,
      'Scene changed during preparation',
    );
    if (!names.length && !current.labels) {
      // A nested clear supersedes pending names even when no redraw is needed.
      labelRevision++;
      return;
    }
    const next = bindLabels(current, names, current);
    verifySnapshotBuffers(current.targets);
    for (const { kind, id } of names) {
      if (kind !== 'corridor') {
        assertTargetId(current, current.targets.slots.get(id)!, id);
      }
    }
    check(
      !disposed && labelRevision === rev && scene === current,
      'Scene changed during preparation',
    );
    current.labels?.cache.clear();
    current.labels = next;
    labelRevision++;
    placer?.rebind(next);
    dynamicText?.retain(next?.cache.has);
    if (labelsVisible || hadShownLabels || (preparing && frameLabelsVisible)) {
      textChanged();
    }
  }

  function publishScene(
    previous: ExplicitSceneBinding | null,
    next: ExplicitSceneBinding,
    action: 'open' | 'replace' | 'worldPack',
    expectedPatch = patchGeneration,
  ): PlacementEditor | null {
    const changingPack = action === 'worldPack';
    const token = lifetime;
    const revision = generation;
    const labelRev = labelRevision;
    const renderer = installationBackend();
    const current = () => scene === next && renderer.state !== 'failed';
    const replacingSnapshot = previous?.source !== next.source;
    const replacingPlacement = !changingPack && !!(previous?.placement || next.placement);
    const initialDebug = debug;
    const needsControllerScene = replacingSnapshot || controller?.snapshot !== next.snapshot;
    const replacingRegions = !!previous?.lod !== !!next.lod;
    const resetInput =
      !changingPack && (replacingSnapshot || replacingRegions || replacingPlacement);
    const targets = needsControllerScene
      ? buildTargetIndex(next.snapshot, next.targets)
      : undefined;
    const nextHighlights = createHighlights(
      renderer,
      next.snapshot,
      next.world,
      'highlight:' + revision,
      {
        debug,
        index: targets ?? getControllerTargetIndex(controller!)!,
        lod: !!next.lod,
        editable: !!next.placement,
        stepContours: next.drawing?.contours,
        docked: next.docked,
      },
    );
    if (disposed || token !== lifetime || renderer.state === 'failed') {
      return null;
    }
    check(
      generation === revision &&
        labelRevision === labelRev &&
        !graphHost.active &&
        controller !== null &&
        scene === previous &&
        (replacingSnapshot || expectedPatch === patchGeneration) &&
        (changingPack || world === next.world),
      'Scene changed during preparation',
    );
    assertSnapshotUnchanged(next);
    check(!replacingSnapshot || !borrowed.has(next.source), 'Scene is already mounted');

    let installed: PlacementEditor | null = null;
    let bound = false;
    let delivered = false;
    function deliverInstalled(): void {
      if (
        delivered ||
        !bound ||
        !installed ||
        disposed ||
        backendFailed() ||
        placement.editor !== installed
      ) {
        return;
      }
      delivered = true;
      if (pendingInstall?.editor === installed) {
        pendingInstall = undefined;
      }
      const previousInstalling = installingEditor;
      installingEditor = installed;
      const onInstall = next.placementOptions?.onInstall;
      try {
        onInstall?.(installed);
      } finally {
        installingEditor = previousInstalling;
      }
    }

    // The scheduler and GL can both call the host. Synchronous reads need
    // the same rows as the editor, but a failed upload must never announce
    // the replacement to subscribers.
    function bindInteraction(): void {
      if (!changingPack) {
        try {
          presentation!.bindScene(targets, action === 'open' ? rejectInitial : undefined);
        } catch (error) {
          if (current() && controller?.snapshot !== next.snapshot) {
            try {
              revoke();
            } catch {
              // Keep the original error from binding the catalog.
            }
          }
          throw error;
        }
      }
      if (!current()) {
        return;
      }
      if (controller?.snapshot !== next.snapshot) {
        revoke();
        return;
      }
      bound = true;
      if (!changingPack) {
        const hadPendingFlush = deferredPackFlush || pendingFrameFlush;
        deferredPackFlush = false;
        if (targets || resetInput || hadPendingFlush) {
          offlineAriaPending = true;
        }
      }
      highlights = nextHighlights;
      if (debug !== initialDebug) {
        nextHighlights.setDebug(debug);
      }
      if (!targets) {
        nextHighlights.sync(getHighlightTargets(controller));
      }
      if (!changingPack && isBackendOnline(renderer) && current()) {
        // Contours belong to the same upload.
        presentation!.flushHighlights();
      }
      if (current() && highlights === nextHighlights) {
        nextHighlights.syncTargetHighlights(highlightedTargetIds);
      }
      if (fit?.bounds && confirmSurfaceSize() && current()) {
        applyFit();
      }
      if (current()) {
        invalidate();
      }
    }

    function rejectInitial(): void {
      // The controller drops this callback on the next installation. A
      // change of labels or WorldPack alone still belongs to this one.
      if (!disposed && token === lifetime) {
        revoke();
      }
    }

    mutate(() => {
      if (replacingSnapshot) {
        clearTargetHighlights();
        borrowed.add(next.source);
        if (previous) {
          borrowed.delete(previous.source);
        }
      }
      previous?.labels?.cache.clear();
      detachInput(resetInput);
      scene = next;
      presentedContainersCache = null;
      if (!changingPack) {
        installed = placement.install();
        pendingInstall = installed ? { editor: installed, deliver: deliverInstalled } : undefined;
      }
      try {
        if (next.drawing && replacingSnapshot) {
          camera.setViewMode('plan');
          resizeAnchor = null;
          sample.edgeHighlight = null;
        }
        if (replacingSnapshot || replacingPlacement) {
          if (hadShownLabels) {
            attachment!.canvas.style.visibility = 'hidden';
          }
          placer?.clearShown();
          hadShownLabels = false;
        } else {
          placer?.rebind(next.labels);
        }
        dynamicText?.retain(replacingSnapshot ? undefined : next.labels?.cache.has);
        world = next.world;
        lodFrame = undefined;
        if (deferredPostFrame && deferredPostFrame.binding !== next) {
          deferredPostFrame.binding = undefined;
          deferredPostFrame.notify = undefined;
        }
        if (changingPack) {
          worldPack = getWorldPackSnapshot(next.world);
          preservePress(previous!);
          if (presented.mode === 'isometric' || next.overview) {
            shapeRevision++;
          }
          previewsDirty = true;
        } else if (resetInput) {
          discardPresentation();
          regions = undefined;
          selection = undefined;
          directDetail = 'full';
          presentation!.reset(!!next.overview, !replacingSnapshot);
          if (replacingSnapshot) {
            fit = fit?.automatic ? autoFit(next.bounds) : null;
          }
        }
        const publish = presentation!.publishScene;
        renderer.commitSceneChunks(
          () => {
            if (replacingPlacement || changingPack) {
              input?.placement.release(renderer);
            }
            if (changingPack) {
              previews!.clear();
            }
            highlights?.dispose();
            highlights = undefined;
            if (!changingPack) {
              const edge = residentRoute;
              residentRoute = undefined;
              requested = undefined;
              edge?.release(renderer);
            }
            previous?.release(renderer);
            if (changingPack) {
              for (const id of previous!.world.templates.keys()) {
                renderer.setTemplate(id, null);
              }
              registerPack(renderer, next.world);
            }
            previous = null;
            next.install(renderer);
            if (current()) {
              bindInteraction();
            }
          },
          false,
          (online) => {
            if (
              !bound ||
              (changingPack &&
                installingEditor !== undefined &&
                placement.editor === installingEditor)
            ) {
              return;
            }
            publishPendingScene(next, publish, online);
          },
        );
        if (!changingPack) {
          deliverInstalled();
        }
      } finally {
        if (installed && pendingInstall?.editor === installed) {
          pendingInstall = undefined;
        }
      }
    });
    return delivered ? installed : null;
  }

  function readyPyramid(): PyramidState {
    return Object.freeze({ state: 'ready', error: null, detail: cache!.detail() });
  }

  function setPyramidState(state: PyramidState): void {
    pyramid = Object.freeze(state);
    if (asynchronous && !published) {
      const initialState = pyramid;
      setTimeout(() => {
        if (!disposed && pyramid === initialState) {
          notifyPyramid?.(initialState);
        }
      }, 0);
    } else {
      notifyPyramid?.(pyramid);
    }
  }

  function switchPack(nextWorld: CompiledWorldPack): void {
    const renderer = backend!;
    const previousWorld = world;
    generation++;
    world = nextWorld;
    worldPack = getWorldPackSnapshot(nextWorld);
    mutatePages(() => {
      previews?.clear();
      previews?.resetCommitted();
      for (const id of previousWorld.templates.keys()) {
        renderer.setTemplate(id, null);
      }
      registerPack(renderer, nextWorld);
    });
  }

  function revoke(next?: CameraMap, notifyGraphRevoked = false, preserveStats = false): number {
    const id = ++lifetime;
    generation++;
    if (!next || next.source !== cameraMap?.source || next.view !== cameraMap.view) {
      cameraMap = undefined;
    }
    const detachedGraph = graphHost.takeForExplicitScene();
    graphHost.clearTransient();
    const outgoing = clearSceneBindings(null);
    pyramid = null;
    // Cover a still-composited canvas before any observer, including abort.
    attachment!.canvas.style.visibility = 'hidden';
    const detached = detachController();
    camera.flyTo(outgoing.pose ?? camera, 0);
    if (!preserveStats) {
      clearSampleStats();
    }
    const renderer = backend!;
    mutate(() => {
      try {
        releaseSceneResources(renderer, outgoing, detached, true);
      } finally {
        try {
          try {
            outgoing.pending?.abort();
          } finally {
            detachedGraph?.stop();
          }
        } finally {
          if (!disposed && id === lifetime && stateNotification !== 'failed') {
            interaction = createInteractionSlot(false);
          }
        }
      }
      if (
        notifyGraphRevoked &&
        detachedGraph &&
        !disposed &&
        (id === lifetime || (!graphHost.active && scene === null && pyramid === null))
      ) {
        graphHost.emitRevoked(detachedGraph.installation);
      }
    });
    return id;
  }

  function failSource(error: unknown, required: number | null = null) {
    // A failed attempt can be retried on the same map. Explicit revocation
    // and changes of source or view still discard the camera association.
    const id = revoke(cameraMap);
    if (disposed || id !== lifetime || backendFailed()) {
      return;
    }
    // A rejection reason can reenter setScene even during conversion.
    const reason = sourceError(error);
    if (!disposed && id === lifetime && !backendFailed()) {
      sample.requiredInstances = required;
      setPyramidState({ state: 'error', error: reason });
    }
  }

  function installPyramid(binding: PyramidBinding): void {
    const token = lifetime;
    const revision = generation;
    mutate(() => {
      try {
        scene = binding;
        bindController(binding.snapshot, resetInteraction);
        presentation!.reset(true);
        if (token !== lifetime) {
          return;
        }
        connect(binding);
        invalidate();
      } catch (error) {
        if (!disposed && token === lifetime && revision === generation && scene === binding) {
          failSource(error);
          return;
        }
        throw error;
      }
    });
  }

  function openSource(
    next: PyramidScene,
    budget: number,
    nextWorld?: CompiledWorldPack,
    fromMount = false,
  ): void {
    const before = lifetime;
    const beforeRev = generation;
    const current = scene;
    const currentWorld = world;
    let captured;
    try {
      captured = captureSource(next);
    } catch (error) {
      if (
        !disposed &&
        before === lifetime &&
        beforeRev === generation &&
        scene === current &&
        world === currentWorld &&
        backend?.state !== 'failed'
      ) {
        failSource(error);
      }
      return;
    }
    if (
      disposed ||
      before !== lifetime ||
      beforeRev !== generation ||
      scene !== current ||
      world !== currentWorld ||
      backendFailed()
    ) {
      return;
    }
    const token = revoke(captured.ref.version);
    if (disposed || token !== lifetime || world !== currentWorld || backendFailed()) {
      return;
    }
    if (nextWorld) {
      switchPack(nextWorld);
      if (disposed || token !== lifetime || world !== nextWorld || backendFailed()) {
        return;
      }
    }
    interaction.revoke();
    interaction = createInteractionSlot(true);
    const operation = new view!.AbortController();
    request = operation;
    const handlers = {
      install(part: Parameters<typeof preparePyramidScene>[0]) {
        if (disposed || token !== lifetime) {
          return;
        }
        const binding = preparePyramidScene(part, world, 'scene:' + ++generation, {
          maxInstances: budget,
        });
        if (!disposed && token === lifetime) {
          const available = () => pyramidReady(token);
          cache = createPyramidCache(captured, part, {
            available,
            changed: invalidate,
            validate: (child) => binding.validate(child),
            error() {
              if (token === lifetime && pyramid?.state === 'ready') {
                setPyramidState(readyPyramid());
              }
            },
            evict(partIds) {
              if (token === lifetime && scene?.storage === 'pyramid') {
                const active = scene;
                const renderer = backend!;
                renderer.commitSceneChunks(() => {
                  for (const id of partIds) {
                    const edge = mapEdge(residentRoute);
                    if (edge?.anchors && usesPart(edge.anchors, id)) {
                      edge.anchors = undefined;
                    }
                    active.evict(id, renderer);
                  }
                  placer?.evict();
                  dynamicText?.retain(active.labels?.cache.has);
                }, true);
              }
            },
          });
          residentRevision = cache.revision;
          navigation = createPyramidNavigation(cache, {
            live: () =>
              token === lifetime && !disposed && pyramid?.state === 'ready' && !backendFailed(),
            selectEdge(edge) {
              if (edge === cache!.trace.edge) {
                return;
              }
              cache!.trace.select(edge);
              if (preparing) {
                framePatched = true;
              }
              invalidate();
            },
            publishing: () => preparing || !!presentation?.publishing,
            // A reentrant draw can hide the surface for a frame. Only
            // starting a command requires a published view in that gap.
            available: (phase) => (phase === 'continue' || shown) && available(),
            begin() {
              if (token === lifetime) {
                presentation!.beginReveal();
              }
            },
            afterAccessibility(release) {
              if (token === lifetime) {
                presentation!.afterAccessibility(release);
              } else {
                release();
              }
            },
            focus(id) {
              if (token === lifetime) {
                if (id !== null) {
                  resizeAnchor = null;
                  fit = null;
                }
                presentation!.setReveal(id);
              }
            },
            invalidate,
          });
          installPyramid(binding);
        }
      },
      fail(error: unknown) {
        if (!disposed && token === lifetime) {
          failSource(error);
        }
      },
    };
    if (fromMount) {
      setPyramidState({ state: 'loading', error: null });
      if (disposed || token !== lifetime) {
        return;
      }
      if (asynchronous) {
        // The supplier can call back into the engine. A replacement or
        // disposal before this task aborts the request before any read.
        setTimeout(() => requestRoot(captured, operation.signal, handlers), 0);
      } else {
        requestRoot(captured, operation.signal, handlers);
      }
    } else {
      try {
        setPyramidState({ state: 'loading', error: null });
      } finally {
        // A throwing observer must not strand the current operation. If it
        // installed a different map, requestRoot sees the aborted signal.
        requestRoot(captured, operation.signal, handlers);
      }
    }
  }

  function connectSurface(owner: ActiveController) {
    const { surface, canvas } = attachment!;
    const keys = createSurfaceKeys(() => presentedView() !== null);
    attachRuntimeAccessibility(
      surface,
      {
        ...(accessibilityOptions?.label !== undefined && { label: accessibilityOptions.label }),
        ...(accessibilityOptions?.describeTarget !== undefined && {
          describeTarget: accessibilityOptions.describeTarget,
          // A ready renderer still owes the pending scene its final context
          // check after releasing GL. Offline and startup states need not wait.
          deferDescription: () => {
            const renderer = backend;
            return (
              !renderer ||
              (installingEditor !== undefined && placement.editor === installingEditor) ||
              renderer.hasBindings() ||
              isBackendOnline(renderer)
            );
          },
        }),
        ...(accessibilityOptions?.formatAnnouncement !== undefined && {
          formatAnnouncement: accessibilityOptions.formatAnnouncement,
        }),
        controller: owner,
        camera: presented,
      },
      keys,
      accessibilityOptions?.receiver,
      attachInput,
      (id) => {
        if (scene?.kind !== 'explicit' || !scene.drawing) {
          return undefined;
        }
        // The installed sheet owns the text, even during setScene callbacks.
        const { slots, containerCount } = scene.targets;
        const slot = slots.get(id);
        const step =
          slot === undefined ? undefined : scene.drawing.diagram.steps[slot - containerCount];
        // Opposite tips can carry identical text. Expose both the direction
        // and the independent mark without assigning them a domain meaning.
        if (step?.shape.startsWith('pentagon-')) {
          const direction = step.shape.startsWith('pentagon-up') ? 'upward' : 'downward';
          const mark = step.shape.endsWith('-marked') ? ' with crossbar' : '';
          return step.text + ', ' + direction + ' pentagon' + mark;
        }
        return step?.text;
      },
      () => placement.editor?.cancel() ?? false,
    );

    function attachInput(handle: RuntimeAccessibilityHandle) {
      accessibility = handle;
      input = attachRuntimeInput(
        surface,
        {
          get widthCss() {
            return camera.widthCss;
          },
          get heightCss() {
            return camera.heightCss;
          },
          get zoom() {
            return camera.zoom;
          },
          panBy,
          zoomAt,
        },
        {
          canvas,
          controller: owner,
          size: surfaceSize!.readSize,
          scale: surfaceSize!.readInputScale,
          zoomAt: zoomFromPointer,
          pinchAt: pinchFromPointer,
          view: presentedView,
          displayedView: () => (shown && backend?.state === 'ready' ? presented : null),
          presentedView: () =>
            shown && shownShape === shapeRevision && backend?.state === 'ready' ? presented : null,
          frameId: () => sample.frameId,
          previews: previews!,
          canResolve,
          canPick,
          shapeRevision: () => shapeRevision,
          placement: {
            scene: explicitScene,
            regions: () => regions,
            directDetail: () => directDetail,
            previewsReady() {
              if (previewsDirty || (preparing && !committedFrame)) {
                return false;
              }
              if (presentation?.publishing) {
                if (!preparing) {
                  invalidate();
                }
                return false;
              }
              return true;
            },
            checkMove: placement.checkMove,
            preview: placementPreview,
            checkSwap: placement.checkSwap,
            swap: placement.swap,
            move: placement.move,
            invalidate,
          },
          resolve(source, xCss, yCss, needsHit, detail) {
            const next = source === 'candidate';
            const binding = next ? (staging ?? graphHost.pending?.binding ?? scene) : scene;
            if (!binding) {
              return null;
            }
            return pickScene(
              binding,
              next ? frameCamera : presented,
              xCss,
              yCss,
              next ? detail : directDetail,
              needsHit,
              next ? candidate : regions,
              source === 'pressed' ? pressed : undefined,
            );
          },
        },
        keys,
      );
    }
  }

  function connect(binding: ExplicitSceneBinding | PyramidBinding) {
    const renderer = backend!;
    const owner = controller!;
    const initialDebug = debug;
    const nextHighlights = createHighlights(
      renderer,
      binding.snapshot,
      world,
      'highlight:' + generation,
      {
        debug,
        index: getControllerTargetIndex(owner)!,
        stepContours: binding.kind === 'explicit' ? binding.drawing?.contours : undefined,
        lod: !!binding.lod,
        editable: binding.kind === 'explicit' && !!binding.placement,
        docked: binding.kind === 'explicit' ? binding.docked : undefined,
      },
    );
    if (binding.kind === 'explicit') {
      assertSnapshotUnchanged(binding);
    }
    if (scene === binding && controller === owner && !backendFailed()) {
      if (debug !== initialDebug) {
        nextHighlights.setDebug(debug);
      }
      highlights = nextHighlights;
      renderer.commitSceneChunks(() => {
        binding.install(renderer);
        if (highlights === nextHighlights && !backendFailed()) {
          nextHighlights.sync(getHighlightTargets(owner));
          if (highlights === nextHighlights && !backendFailed()) {
            nextHighlights.syncTargetHighlights(highlightedTargetIds);
          }
        }
      }, true);
    }
    // A replacement snapshot can reuse this controller during installation.
    // Its input and accessibility still need to be attached exactly once.
    if (controller === owner && !backendFailed()) {
      connectSurface(owner);
    }
  }

  function close(): void {
    if (disposed) {
      return;
    }
    disposed = true;
    // Removing the font listeners can synchronously call back into the engine.
    shown = false;
    clearPresentedCache();
    clearTargetHighlights();
    const attached = attachment;
    if (attached && (request || hadShownLabels)) {
      attached.canvas.style.visibility = 'hidden';
    }
    dynamicText?.dispose();
    dynamicText = undefined;
    lifetime++;
    generation++;
    notifyPyramid = undefined;
    cameraMap = undefined;
    resetInteraction = undefined;
    accessibilityOptions = undefined;
    const { opening, pendingHighlights } = graphHost.dispose();
    const { disposeHighlights, previous, edge } = clearSceneBindings(null);
    placer = undefined;
    pyramid = null;
    detachController().remove();
    const activeLoop = loop;
    frameStatus = 'idle';
    deferredSurfaceFrame = false;
    clearDeferredPostFrame();
    deferredContinueFrameId = null;
    lifecycle.abort('Engine disposed');
    surfaceSize = undefined;
    resolution?.removeEventListener('change', watchResolution);
    resolution = undefined;
    previews = undefined;
    attachment = undefined;
    if (attached) {
      mounted.delete(attached.container);
    }
    onFrame = undefined;
    motion = null;
    const renderer = backend;
    backend = null;
    runBoth(
      () => {
        try {
          activeLoop.dispose();
        } finally {
          view = null;
        }
      },
      () =>
        runBoth(
          () => {
            runBoth(
              () => {
                if (previous && renderer && (previous.storage === 'pyramid' || edge)) {
                  renderer.batchSceneChunks(() => {
                    edge?.release(renderer);
                    disposeHighlights();
                    previous.release(renderer);
                  }, true);
                }
              },
              () => {
                const releasingPyramid = revoking.size > 0;
                runBoth(finishRevocations, () => {
                  // Removing a focused surface fires blur and focusout synchronously.
                  // Its observers must see a disposed engine and a fully revoked map.
                  attached?.surface.remove();
                  if (releasingPyramid) {
                    attached?.canvas.remove();
                  }
                });
              },
            );
          },
          () => {
            runBoth(
              () => opening?.stop(),
              () => {
                terminalError = renderer?.error ?? null;
                runBoth(
                  () => renderer?.dispose(),
                  () =>
                    runBoth(
                      () => pendingHighlights?.dispose(),
                      () => runBoth(disposeHighlights, () => flushInput(true)),
                    ),
                );
              },
            );
          },
        ),
    );
  }

  function setScene(scene: PlanDiagram): void;
  function setScene(
    scene: SceneSnapshot,
    options: SceneOptions & { readonly placement: PlacementOptions },
  ): PlacementEditor | null;
  function setScene(scene: SceneSnapshot, options?: SceneOptions): void;
  function setScene(scene: PyramidScene, options: PyramidSceneOptions): void;
  function setScene(scene: null): void;
  function setScene(
    inputScene: SceneSnapshot | PyramidScene | PlanDiagram | null,
    sceneOptions?: SceneOptions | PyramidSceneOptions,
  ): PlacementEditor | null | void {
    alive();
    if (inputScene === null) {
      check(sceneOptions?.placement === undefined, 'Placement requires a packed grid snapshot');
      alive();
      revoke(undefined, true);
      return;
    }
    installationBackend();
    const token = lifetime;
    const rev = generation;
    const currentWorld = world;
    const labelRev = labelRevision;
    let next: SceneSnapshot | PyramidScene;
    let drawing;
    if (isDiagram(inputScene)) {
      check(sceneOptions === undefined, 'Diagrams do not accept map options');
      drawing = checkDiagram(inputScene);
      next = packDiagram(drawing);
    } else {
      next = inputScene;
    }
    if (isSource(next)) {
      const current = scene;
      const options = sceneOptions as PyramidSceneOptions | undefined;
      check(options?.placement === undefined, 'Placement requires a packed grid snapshot');
      check(options?.routing === undefined, 'Routing requires a packed layout snapshot');
      const budget = sourceBudget(options);
      const nextPack = options?.worldPack;
      const nextWorld = nextPack === undefined ? undefined : compileWorldPack(nextPack);
      if (
        !disposed &&
        lifetime === token &&
        generation === rev &&
        scene === current &&
        world === currentWorld &&
        !backendFailed()
      ) {
        // The retiring gesture must see the incoming map and its live request.
        mutate(() => openSource(next, budget, nextWorld, false));
      }
      return;
    }
    const snapshotOptions = sceneOptions as SceneOptions | undefined;
    const previousGraph = graphHost.opening;
    const current = previousGraph ? null : scene;
    const previous = current?.kind === 'explicit' && next === current.source ? current : undefined;
    check(!!previous || !borrowed.has(next), 'Scene is already mounted');
    const settings = readSceneOptions(snapshotOptions);
    const wantsEditor = settings.placement !== undefined;
    const none = (): null | undefined => (wantsEditor ? null : undefined);
    const names = sceneLabels(snapshotOptions);
    if (disposed || token !== lifetime || backendFailed()) {
      return none();
    }
    check(generation === rev && labelRevision === labelRev, 'Scene changed during preparation');
    if (previous && !previous.placement && !wantsEditor && sameStyle(previous, settings)) {
      // Scheduling the new labels can reenter setScene. Finish replacing
      // the installation first, even when it can reuse every page.
      mutate(() => {
        replaceLabels(previous, names, labelRev);
        generation++;
        presentation!.supersedeScene();
        if (requested) {
          engine.setEdgeHighlight(null);
        }
      });
      return;
    }
    const expectedPatch = patchGeneration;
    const prepared = prepareExplicit(
      next,
      world,
      'scene:' + (generation + 1),
      settings,
      previous,
      drawing,
    );
    prepared.labels = bindLabels(prepared, names, previous);
    // Reject a bad candidate before withdrawing a live source. Publication
    // checks again after teardown and highlight preparation.
    if (previousGraph || pyramid) {
      assertSnapshotUnchanged(prepared);
    }
    if (disposed || token !== lifetime || backendFailed()) {
      return none();
    }
    check(generation === rev && labelRevision === labelRev, 'Scene changed during preparation');
    generation++;
    if (previousGraph) {
      check(
        graphHost.opening === previousGraph && world === currentWorld && controller !== null,
        'Scene changed during preparation',
      );
      const detached = graphHost.takeForExplicitScene();
      try {
        if (
          !clearGraph(detached, undefined, fit?.automatic ? autoFit(null) : null, false) ||
          backendFailed()
        ) {
          return none();
        }
        if (disposed || token !== lifetime || world !== currentWorld || backendFailed()) {
          return none();
        }
        check(
          scene === null && !graphHost.active && controller !== null && world === currentWorld,
          'Scene changed during preparation',
        );
        check(!borrowed.has(next), 'Scene is already mounted');
        const installed = publishScene(null, prepared, 'replace');
        return wantsEditor ? installed : undefined;
      } finally {
        if (detached && !scene && !graphHost.active) {
          presentation?.flush();
        }
      }
    }
    if (current?.kind === 'explicit') {
      const installed = publishScene(current, prepared, 'replace', expectedPatch);
      return wantsEditor ? installed : undefined;
    }
    if (controller !== null && pyramid === null && current === null) {
      check(
        scene === null && !graphHost.active && world === currentWorld,
        'Scene changed during preparation',
      );
      const installed = publishScene(null, prepared, 'replace');
      return wantsEditor ? installed : undefined;
    }
    check(
      world === currentWorld && scene === current && !graphHost.active,
      'Scene changed during preparation',
    );
    const id = revoke();
    if (disposed || id !== lifetime || world !== currentWorld || backendFailed()) {
      return none();
    }
    assertSnapshotUnchanged(prepared);
    if (disposed || id !== lifetime || world !== currentWorld || backendFailed()) {
      return none();
    }
    check(scene === null && !graphHost.active, 'Scene changed during preparation');
    check(!borrowed.has(next), 'Scene is already mounted');
    // Reopening after a clear or a pyramid uses the same publication
    // boundary as replacing a live snapshot, including its first GL call.
    const revision = generation;
    try {
      fit = autoFit(null);
      bindController(null, resetInteraction);
      connectSurface(controller!);
    } catch (error) {
      if (!disposed && id === lifetime && revision === generation) {
        revoke();
      }
      throw error;
    }
    if (!disposed && id === lifetime && revision === generation && !backendFailed()) {
      const installed = publishScene(null, prepared, 'open');
      return wantsEditor ? installed : undefined;
    }
    return none();
  }

  let terminalError: Error | null = null;
  const engine: Engine = {
    get placement() {
      return placement.editor;
    },
    get pyramid() {
      return pyramid?.state === 'ready' ? navigation!.installation : null;
    },
    get interaction() {
      return interaction.api;
    },
    get specimens() {
      return disposed ? [] : world.specimens;
    },
    get highlightedEdgeId() {
      return cache?.trace.edge?.id ?? mapEdge(requested)?.edgeId ?? null;
    },
    get highlightedTargetIds() {
      return highlightedTargetIds;
    },
    setTargetHighlights(ids) {
      alive();
      const command = targetHighlightCommand;
      check(Array.isArray(ids), 'Invalid target highlight IDs');
      const len = ids.length;
      const seen = new Set<string>();
      const unique: string[] = [];
      for (let i = 0; i < len; i++) {
        check(Object.hasOwn(ids, i), 'Invalid target highlight IDs');
        const id: unknown = ids[i];
        check(typeof id === 'string' && id.length > 0, 'Invalid target highlight IDs');
        if (!seen.has(id)) {
          seen.add(id);
          unique.push(id);
        }
      }
      if (disposed || command !== targetHighlightCommand) {
        return;
      }
      check(
        scene?.kind !== 'explicit' || scene.drawing === undefined,
        'Diagrams do not accept map target highlights',
      );
      if (unique.length > 0) {
        check(
          scene !== null || graphHost.active || pyramid?.state === 'loading',
          'Target highlights require an installed map scene',
        );
      }
      targetHighlightCommand++;
      const same =
        unique.length === highlightedTargetIds.length &&
        unique.every((id, i) => highlightedTargetIds[i] === id);
      if (same) {
        return;
      }
      const nextIds = unique.length ? Object.freeze(unique) : EMPTY_IDS;
      highlightedTargetIds = nextIds;
      if (preparing) {
        framePatched = true;
      }
      if (drawingFrame) {
        targetHighlightsDirty = true;
        invalidate();
        return;
      }
      mutatePages(() => {
        if (!disposed && highlightedTargetIds === nextIds) {
          highlights?.syncTargetHighlights(nextIds);
        }
        if (!disposed && highlightedTargetIds === nextIds && staging) {
          stagedOverlay?.syncTargetHighlights(nextIds);
        }
        if (!disposed && highlightedTargetIds === nextIds) {
          graphHost.pending?.highlights.syncTargetHighlights(nextIds);
        }
      });
      if (!disposed && highlightedTargetIds === nextIds) {
        invalidate();
      }
    },
    setEdgeHighlight(edgeId) {
      alive();
      check(
        pyramid?.state !== 'loading' && pyramid?.state !== 'ready' && scene?.storage !== 'pyramid',
        'Use the map handle to highlight a pyramid edge',
      );
      check(
        scene?.kind !== 'explicit' || !scene.drawing,
        'Diagrams do not accept map edge requests',
      );
      check(edgeId === null || typeof edgeId === 'string', 'Invalid edge ID');
      if ((mapEdge(requested)?.edgeId ?? null) === edgeId) {
        return;
      }
      let next: RequestedEdge | undefined;
      if (edgeId !== null) {
        check(
          scene?.kind === 'explicit' && scene.routingEnabled && !!scene.routing,
          'Scene has no routing layout',
        );
        next = prepareHighlight(
          scene.routing,
          scene.targets,
          edgeId,
          scene.lod?.budget ?? Infinity,
        );
      }
      requested = next;
      if (preparing) {
        framePatched = true;
      }
      invalidate();
    },
    setDiagramHighlight(connectionIds) {
      alive();
      check(
        !graphHost.active && scene?.kind === 'explicit' && scene.drawing !== undefined,
        'Expected an installed diagram',
      );
      const drawing = scene.drawing;
      const command = diagramCommand;
      const prior = requested;
      const next = prepareDiagramHighlight(
        drawing,
        scene.snapshot,
        connectionIds,
        prior && 'ids' in prior ? prior : undefined,
      );
      // Reading the input can reenter this command. Even a nested clear
      // that leaves the same set wins, but an invalid request never does.
      // A pack change replaces the page bindings but keeps this drawing.
      if (scene?.kind !== 'explicit' || scene.drawing !== drawing || diagramCommand !== command) {
        return;
      }
      diagramCommand++;
      if (next === prior) {
        return;
      }
      requested = next;
      // The command can arrive while a restored context is replaying its
      // retained pages, even after the initial pre-upload reconciliation.
      if (backend?.state === 'pending') {
        releaseRoute(backend);
      }
      if (preparing) {
        framePatched = true;
      }
      invalidate();
    },
    setGraph(source, graphOptions) {
      // The outgoing preview observer can throw or replace the graph. Finish
      // installing the job that owns the new interaction token before calling it.
      return mutate(() => graphHost.install(source, graphOptions));
    },
    revokeGraph() {
      alive();
      graphHost.revoke();
    },
    setScene,
    setLabels(input) {
      installationBackend();
      check(
        !graphHost.active && scene?.kind === 'explicit' && !scene.drawing,
        'setLabels requires a scene snapshot. For precomputed maps, supply labelFor at build time.',
      );
      const rev = labelRevision;
      replaceLabels(scene, copyLabels(input), rev);
    },
    setLabelsVisible(visible) {
      alive();
      checkVisibility(visible);
      if (visible === labelsVisible) {
        return;
      }
      labelsVisible = visible;
      if (scene?.kind === 'explicit' && scene.drawing) {
        return;
      }
      if (hadShownLabels || labelSource(scene) || labelSource(staging)) {
        textChanged();
      }
    },
    patchAttribute(id, key, value) {
      const { backend: renderer } = active();
      check(
        !graphHost.active && scene?.kind === 'explicit' && !scene.drawing,
        scene?.storage === 'pyramid'
          ? 'Pyramid scenes are immutable'
          : 'patchAttribute requires a placed SceneSnapshot',
      );
      const current = scene;
      let applied: AttributePatch | null = null;
      mutatePages(() => {
        const expectedPatch = ++patchGeneration;
        const { patch, reshaped, visualChanged, changes } = current.patch(
          renderer,
          id,
          key,
          value,
          preservePress(current),
          () => scene === current && !disposed && expectedPatch === patchGeneration,
        );
        if (preparing && patch) {
          framePatched = true;
        }
        const changedSummary = changes.some(
          (change) =>
            regions?.level[change.regionIndex] === SUMMARY &&
            (change.leaderChange || presented.mode === 'isometric'),
        );
        let displayed: AssemblyDetail | undefined;
        if (shown && presented.mode === 'isometric' && reshaped.length) {
          const index = getControllerTargetIndex(controller!)!;
          displayed = regions
            ? regions.detailAt(index.slots.get(id)! - index.containerCount)
            : directDetail;
        }
        if (shown && (changedSummary || (displayed && reshaped.includes(displayed)))) {
          shapeRevision++;
          detachInput();
        }
        if (reshaped.length > 0) {
          highlights?.patch(id, displayed);
        }
        if (visualChanged || changedSummary) {
          invalidate();
        }
        applied = patch;
      });
      return applied;
    },
    setWorldPack(pack) {
      const renderer = alive();
      check(
        !graphHost.active && (scene?.kind === 'explicit' || (scene === null && pyramid === null)),
        graphHost.active || scene?.kind === 'overview' || scene?.kind === 'graph'
          ? 'setWorldPack is only supported on explicit scenes mounted via scene/setScene, not progressive graphs'
          : 'Pyramid scenes require a matching WorldPack',
      );
      check(renderer.state !== 'failed', 'Render backend failed');
      const token = lifetime;
      const rev = generation;
      const current = scene;
      const currentWorld = world;
      const labelRev = labelRevision;
      const nextWorld = compileWorldPack(pack);
      if (
        disposed ||
        token !== lifetime ||
        rev !== generation ||
        scene !== current ||
        world !== currentWorld ||
        graphHost.active ||
        backendFailed()
      ) {
        return;
      }
      if (current === null) {
        if (pyramid === null) {
          switchPack(nextWorld);
        }
        return;
      }
      const expectedPatch = patchGeneration;
      const prepared = preparePages(current, nextWorld, 'scene:' + (rev + 1), current.lod?.budget);
      prepared.labels = bindLabels(prepared, current.labels?.labels ?? [], current);
      if (disposed || token !== lifetime || backendFailed()) {
        return;
      }
      check(generation === rev && labelRevision === labelRev, 'Scene changed during preparation');
      generation++;
      publishScene(current, prepared, 'worldPack', expectedPatch);
    },
    setViewMode(mode) {
      alive();
      check(
        mode === 'plan' || scene?.kind !== 'explicit' || !scene.drawing,
        'Diagrams require plan view',
      );
      // Automatic fits drop excessive height in fitTargetBounds once the surface has room.
      if (mode === 'isometric' && fit?.bounds && !fit.automatic) {
        validateIsometricFitBounds(fit.bounds);
      }
      const previousMode = camera.mode;
      camera.setViewMode(mode);
      if (camera.mode !== previousMode) {
        lodFrame?.reset();
        resizeAnchor = null;
        if (graphHost.active && !scene && fit?.automatic && fit.bounds && confirmSurfaceSize()) {
          applyFit();
        }
        finishNavigation();
      }
    },
    setTheme(next, mono = false) {
      alive();
      checkTheme(next, mono);
      if (next !== theme || mono !== monochrome) {
        theme = next;
        monochrome = mono;
        invalidate();
      }
    },
    setReducedMotion(value) {
      alive();
      checkMotion(value);
      reducedMotion = value;
      applyMotion();
    },
    panBy,
    zoomAt,
    flyTo(pose, durationMs) {
      const { token } = active();
      const rev = generation;
      const { centerU, centerV, zoom } = pose;
      alive();
      if (token !== lifetime || rev !== generation || (!scene && !graphHost.active)) {
        return;
      }
      camera.flyTo({ centerU, centerV, zoom }, durationMs);
      fit = null;
      resizeAnchor = null;
      finishNavigation();
    },
    fitBounds(bounds, fitOptions) {
      const { token } = active();
      const rev = generation;
      requestFit(token, bounds, readFitOptions(fitOptions), rev);
    },
    flyToEntity(id, fitOptions) {
      alive();
      const token = lifetime;
      // Options may install another scene in the same lifetime. Each ID
      // lookup must still start and finish in a single scene.
      const initial = generation;
      if (!interaction.api.getTarget(id) || initial !== generation) {
        return false;
      }
      const settings = readFitOptions(fitOptions);
      alive();
      if (token !== lifetime || (!scene && !graphHost.active)) {
        return false;
      }
      const rev = generation;
      const target = interaction.api.getTarget(id);
      return target !== null && requestFit(token, target.bounds, settings, rev);
    },
    project(u, v, z, out) {
      return camera.project(u, v, z, out);
    },
    getPresentedCamera() {
      const { frameId } = sample;
      if (!presentedScene(frameId)) {
        return null;
      }
      if (presentedSnapshot?.frameId !== frameId) {
        presentedSnapshot = Object.freeze({ ...presented, frameId });
      }
      return presentedSnapshot;
    },
    pickPresented(frameId, xCss, yCss) {
      check(Number.isSafeInteger(frameId) && frameId > 0, 'Invalid frame ID');
      check(Number.isFinite(xCss) && Number.isFinite(yCss), 'Invalid screen point');
      if (
        !shown ||
        frameId !== sample.frameId ||
        xCss < 0 ||
        yCss < 0 ||
        xCss >= presented.widthCss ||
        yCss >= presented.heightCss ||
        previews!.contains(xCss, yCss, false)
      ) {
        return null;
      }
      const binding = presentedScene(frameId);
      if (!binding) {
        return null;
      }
      const hit = pickScene(binding, presented, xCss, yCss, directDetail, undefined, regions);
      if (!presentedIntact(binding, frameId)) {
        return null;
      }
      const index = controller ? getControllerTargetIndex(controller) : null;
      return index ? sourceAddress(index, hit) : hit;
    },
    getPresentedTarget(frameId, id) {
      check(Number.isSafeInteger(frameId) && frameId > 0, 'Invalid frame ID');
      check(typeof id === 'string' && id.length > 0, 'Invalid target ID');
      const binding = presentedScene(frameId);
      if (!binding) {
        return null;
      }
      const index = controller && getControllerTargetIndex(controller);
      if (!index) {
        return null;
      }
      const target = resolvePresentedTarget(binding, index, regions, presented, directDetail, id);
      return presentedIntact(binding, frameId) ? target : null;
    },
    getPresentedContainers(frameId) {
      check(Number.isSafeInteger(frameId) && frameId > 0, 'Invalid frame ID');
      const binding = presentedScene(frameId);
      if (!binding) {
        return null;
      }
      if (
        presentedContainersCache?.frameId === frameId &&
        presentedContainersCache.binding === binding
      ) {
        return presentedContainersCache.containers;
      }
      const index = controller && getControllerTargetIndex(controller);
      if (!index) {
        return null;
      }
      const containers = collectPresentedContainers(index, regions, presented);
      if (!presentedIntact(binding, frameId)) {
        return null;
      }
      presentedContainersCache = { frameId, binding, containers };
      return containers;
    },
    queryPresentedObjects(frameId, rectCss) {
      check(Number.isSafeInteger(frameId) && frameId > 0, 'Invalid frame ID');
      const rect = readScreenRect(rectCss);
      const binding = presentedScene(frameId);
      if (!binding) {
        return null;
      }
      const index = controller && getControllerTargetIndex(controller);
      if (!index) {
        return null;
      }
      const objects = queryPresentedObjectsInRect(
        binding,
        index,
        regions,
        presented,
        directDetail,
        rect,
        (x, y) => previews!.contains(x, y, false),
      );
      return presentedIntact(binding, frameId) ? objects : null;
    },
    setPreviews(views) {
      const { token } = active();
      const currentSnapshot = scene?.snapshot;
      const currentOpening = graphHost.opening;
      const next = copySpecimenPreviews(views);
      alive();
      if (
        token !== lifetime ||
        backendFailed() ||
        (!scene && !graphHost.active) ||
        scene?.snapshot !== currentSnapshot ||
        graphHost.opening !== currentOpening
      ) {
        return;
      }
      mutatePages(() => {
        previews!.set(next, world, debug);
        previewRevision++;
        previewsDirty = true;
        invalidate();
      });
    },
    setDebug(flags) {
      const { token } = active();
      const rev = generation;
      const next = copyDebugFlags(flags);
      alive();
      if (token !== lifetime || rev !== generation || (!scene && !graphHost.active)) {
        return;
      }
      mutatePages(() => {
        debug = next;
        highlights?.setDebug(next);
        if (!disposed && debug === next) {
          graphHost.setDebug(next);
        }
        if (!disposed && debug === next) {
          previews?.setDebug(next);
          invalidate();
        }
      });
    },
    getStats() {
      const state = backend?.state ?? 'disposed';
      return Object.freeze({
        ...sample,
        edgeHighlight: sample.edgeHighlight && Object.freeze({ ...sample.edgeHighlight }),
        pyramid: pyramid?.state === 'ready' ? readyPyramid() : pyramid,
        detailTransition: sample.detailTransition && Object.freeze({ ...sample.detailTransition }),
        backend: 'webgl2',
        state,
        error: backend?.error ?? terminalError,
        gpuRenderer: backend?.gpuRenderer ?? null,
        idle:
          state === 'ready' &&
          frameStatus === 'idle' &&
          !deferredSurfaceFrame &&
          !preparing &&
          deferredPostFrame === undefined &&
          deferredPostFrameDepth === 0 &&
          deferredContinueFrameId === null,
      });
    },
    dispose() {
      if (!disposed) {
        runBoth(flushStateNotification, close);
      }
    },
  };

  check(mounted.get(container) === startup, 'Container already has a mounted engine');
  check(!snapshot || !borrowed.has(snapshot), 'Scene is already mounted');
  attachment = { container, surface, canvas };
  mounted.set(container, engine);
  if (snapshot) {
    borrowed.add(snapshot);
  }
  try {
    container.append(surface);
    startup?.validate();
    surfaceSize = observeRuntimeSurface(surface, view, lifecycle.signal, resize);
    // This first layout is only a storage hint. ResizeObserver still publishes
    // the camera size, and each frame confirms the live layout before drawing.
    const size = surfaceSize.readSize();
    backend = createOwnedWebGL2Backend(
      canvas,
      {
        initialSize: { width: size.width * dpr, height: size.height * dpr },
        // Let the Worker or map supplier start before a color format query
        // can block the caller on a new WebGL context.
        deferTarget: hasGraph || isPyramid,
        deferReady: asynchronous,
        invalidate,
        onStateChange: notifyState,
        beforeSceneUpload() {
          // The request may have changed while frames were suspended. Only the
          // next frame should install new pages, including after context loss.
          cache?.trace.resetAnchors();
          if (backend) {
            input?.placement.release(backend);
            if (residentRoute && (scene?.storage === 'pyramid' || residentRoute !== requested)) {
              releaseRoute(backend);
            }
          }
        },
      },
      startup?.surface,
    );
    previews = createPreviews(backend);
    registerPack(backend, world);
    // Keep the new canvas private until the backend owns its WebGL context.
    surface.prepend(canvas);
    if (scene?.kind === 'explicit') {
      connect(scene);
    } else if (hasGraph) {
      connectSurface(controller!);
    }
    motion.addEventListener('change', applyMotion, { signal: lifecycle.signal });
    applyMotion();
    watchResolution();
    if (hasGraph) {
      const { lod, containerAccents } = options;
      graphHost.install(
        graph,
        {
          lod,
          ...(containerAccents === undefined ? {} : { containerAccents }),
        },
        asynchronous,
      );
    } else if (isPyramid) {
      openSource(source, initialBudget!, undefined, true);
    }
    // User-supplied options and DOM hooks can cancel or move the host
    // during installation. Roll back before exposing any live callbacks.
    startup?.validate();
    const onInstall = scene?.kind === 'explicit' ? scene.placementOptions?.onInstall : undefined;
    if (placement.editor && !backendFailed() && onInstall) {
      onInstall(placement.editor);
      startup?.validate();
    }
    if (!disposed) {
      published = true;
    }
  } catch (error) {
    close();
    throw error;
  }
  return engine;
}
