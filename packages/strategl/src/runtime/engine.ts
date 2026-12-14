import { check, isPlainObject } from '../guards.js';
import {
  attachAccessibility,
  type AccessibilityHandle,
  type AccessibilityOptions,
} from '../interaction/accessibility.js';
import {
  createInteractionControllerWithLifetime,
  subscribeHighlightChanges,
  type InteractionController,
  type InteractionControllerOptions,
} from '../interaction/controller.js';
import {
  assertAttached,
  getControllerTargetIndex,
  type TargetIndex,
} from '../interaction/target-index.js';
import { SUMMARY } from '../layout/detail.js';
import { pickScene, type PressGeometry } from '../interaction/pick.js';
import type { AttributePatch } from '../layout/handle.js';
import { prepareHighlight, type RequestedEdge, type EdgeHighlight } from './routing.js';
import type { Scalar } from '../layout/model.js';
import type { Bounds, SceneSnapshot } from '../layout/snapshot.js';
import type { RenderBackendState, RenderFrame } from '../render/backend.js';
import {
  createOwnedWebGL2Backend,
  type OwnedWebGL2Backend,
  type WebGL2Backend,
} from '../render/webgl2.js';
import {
  createViewportCamera,
  validateIsometricFitBounds,
  type CameraPose,
  type CameraView,
  type FitOptions,
} from '../viewport/camera.js';
import { createFrameLoop, type FrameClock } from '../viewport/frame-loop.js';
import { queryFrustumChunks } from '../viewport/frustum.js';
import { nonnegative, readBounds, type ScreenPoint, type ViewMode } from '../viewport/geometry.js';
import type { Surface } from '../viewport/surface-events.js';
import { compileWorldPack } from '../world/compile.js';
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
import { strokeMarginCss } from './ground.js';
import { createHighlights } from './highlights.js';
import { attachRuntimeInput } from './input.js';
import { observeRuntimeSurface } from './surface-size.js';
import { SCENE_BOX } from './instances.js';
import {
  copyDebugFlags,
  copySpecimenPreviews,
  createPreviews,
  type DebugFlags,
  type SpecimenPreview,
} from './previews.js';
import type { FrameDetail, RegionView } from './region-view.js';
import type { Selection } from './selector.js';
import { createLodFrame } from './lod-pages.js';
import { summaryTemplates } from './summary-pages.js';
import {
  chooseDetail,
  prepareScene,
  readSceneOptions,
  type ParsedSceneOptions,
  type SceneBinding,
} from './scene.js';

export type { EdgeHighlight, FrameDetail };

export type ReducedMotion = 'system' | boolean;

export interface SceneOptions {
  /** Enable on-demand routes on the packed grid layout in this snapshot. */
  readonly routing?: boolean;
  /** Adapt a grid scene recursively within a hard main-view instance limit. */
  readonly lod?: { readonly maxInstances: number };
  readonly containerAccents?: ReadonlyMap<string, string>;
}

export interface EngineOptions extends SceneOptions {
  readonly scene: SceneSnapshot;
  readonly worldPack?: WorldPack;
  readonly viewMode?: ViewMode;
  readonly theme?: WorldTheme;
  readonly monochrome?: boolean;
  readonly reducedMotion?: ReducedMotion;
  readonly interaction?: Omit<InteractionControllerOptions, 'snapshot' | 'invalidate'>;
  readonly accessibility?: Omit<AccessibilityOptions, 'controller' | 'camera'>;
  readonly onFrame?: (frameId: number) => void;
  readonly onStateChange?: (state: RenderBackendState) => void;
}

export type EngineInteraction = Pick<
  InteractionController,
  | 'selection'
  | 'hoveredId'
  | 'focusedId'
  | 'getTarget'
  | 'select'
  | 'clearSelection'
  | 'setHover'
  | 'setFocus'
  | 'sync'
  | 'subscribe'
>;

export interface EngineStats {
  readonly backend: 'webgl2';
  readonly state: RenderBackendState;
  readonly error: Error | null;
  readonly gpuRenderer: string | null;
  readonly viewMode: ViewMode;
  readonly detail: FrameDetail;
  /** Admission in the last presented frame, independent of selection and focus. */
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
  /** Minimum root coverage when it exceeds the budget. */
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

export interface Engine {
  readonly interaction: EngineInteraction;
  readonly specimens: readonly AssemblySpecimen[];
  readonly highlightedEdgeId: string | null;
  setScene(snapshot: SceneSnapshot, options?: SceneOptions): void;
  setEdgeHighlight(edgeId: string | null): void;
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
  setPreviews(views: readonly SpecimenPreview[]): void;
  setDebug(flags: DebugFlags): void;
  getStats(): EngineStats;
  dispose(): void;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type FrameStats = Omit<EngineStats, 'backend' | 'state' | 'error' | 'gpuRenderer' | 'idle'>;
type Fit = {
  readonly bounds: Bounds | null;
  readonly options: Required<FitOptions>;
  readonly automatic: boolean;
};
const mounted = new WeakSet<object>();
const borrowed = new WeakSet<SceneSnapshot>();

function checkTheme(theme: WorldTheme, monochrome: boolean): void {
  check(theme === 'dark' || theme === 'light', 'Invalid world theme');
  check(typeof monochrome === 'boolean', 'Invalid monochrome flag');
}

function checkMotion(value: ReducedMotion): void {
  check(value === 'system' || typeof value === 'boolean', 'Invalid reduced motion preference');
}

function readFitOptions(options: FitOptions = {}): Required<FitOptions> {
  return {
    paddingCss: nonnegative(options.paddingCss ?? 0, 'paddingCss'),
    durationMs: nonnegative(options.durationMs ?? 240, 'durationMs'),
  };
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

function prepareInitialScene(
  interactionOptions: InteractionControllerOptions,
  world: CompiledWorldPack,
  parsed: ParsedSceneOptions,
  isActive: () => boolean,
  canPick: () => boolean,
  recordHover: (id: string | null | undefined) => void,
  hasView: () => boolean,
) {
  let initialScene!: SceneBinding;
  const interactionBinding = createInteractionControllerWithLifetime(
    interactionOptions,
    isActive,
    canPick,
    recordHover,
    hasView,
    (candidateSnapshot) => {
      initialScene = prepareScene(candidateSnapshot, world, 'scene:0', {
        parsed,
        collectTargets: true,
      });
      return initialScene.targetIndex!;
    },
  );
  return { interactionBinding, initialScene };
}

export function mount(container: Surface, options: EngineOptions): Engine {
  let view = container?.ownerDocument?.defaultView;
  check(
    view !== null && view !== undefined && container instanceof view.HTMLElement,
    'Expected an HTML mount container',
  );
  check(!mounted.has(container), 'Container already has a mounted engine');
  check(isPlainObject(options), 'Expected engine options');
  const snapshot = options.scene;
  check(!borrowed.has(snapshot), 'Scene is already mounted');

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
  // Read all host-supplied engine options before validating the snapshot so a
  // getter on a later option cannot mutate the snapshot after TargetIndex capture.
  const mode = options.viewMode;
  const world = compileWorldPack(options.worldPack ?? Prisms);
  const initialSceneOptions = readSceneOptions(options);
  const rawAccessibility = options.accessibility;
  check(
    rawAccessibility === undefined || isPlainObject(rawAccessibility),
    'Invalid accessibility options',
  );
  const accessibilityOptions = rawAccessibility === undefined ? undefined : { ...rawAccessibility };
  const rawInteraction = options.interaction;
  check(
    rawInteraction === undefined || isPlainObject(rawInteraction),
    'Expected interaction controller options',
  );
  const interactionOptions = rawInteraction === undefined ? undefined : { ...rawInteraction };

  const doc = container.ownerDocument;
  const surface = doc.createElement('div');
  surface.tabIndex = 0;
  surface.style.cssText =
    'position:relative;box-sizing:border-box;width:100%;height:100%;overflow:hidden;touch-action:none';
  const canvas = doc.createElement('canvas');
  canvas.style.cssText = 'display:block;width:100%;height:100%;touch-action:none';
  canvas.setAttribute('aria-hidden', 'true');
  surface.append(canvas);
  const lifecycle = new view.AbortController();
  const clock: FrameClock = {
    now: () => view!.performance.now(),
    requestFrame: (fn) => view!.requestAnimationFrame(fn),
    cancelFrame: (id) => view!.cancelAnimationFrame(id),
    setTimer: (fn, delay) => view!.setTimeout(fn, delay),
    clearTimer: (id) => view!.clearTimeout(id),
  };

  let attachment: { container: Surface; surface: HTMLElement } | undefined;
  let disposed = false;
  let published = false;
  let backend: OwnedWebGL2Backend | null = null;
  let input: ReturnType<typeof attachRuntimeInput> | undefined;
  let accessibility: AccessibilityHandle | undefined;
  let surfaceSize: ReturnType<typeof observeRuntimeSurface> | undefined;
  let awaitingSurfaceSize = true;
  let deferredSurfaceFrame = false;
  let resizeAnchor: (ScreenPoint & { zoom: number }) | null = null;
  let unsubscribe: (() => void) | undefined;
  let previews: ReturnType<typeof createPreviews> | undefined;
  let requested: RequestedEdge | undefined;
  let highlights: ReturnType<typeof createHighlights> | undefined;
  let generation = 0;
  let pressed: PressGeometry | undefined;
  let debug: DebugFlags = {};
  let dpr = view.devicePixelRatio || 1;
  let frameQueued = false;
  let preparing = false;
  let continuous = false;
  let reduce = false;
  let shapeRevision = 0;
  let frameStateRevision = 0;
  let patchGeneration = 0;
  let activeFrameBinding: SceneBinding | null = null;
  let activeFrameRevision = 0;
  let activeControllerRevision = 0;
  let shownShape = -1;
  let shown = false;
  let directDetail: AssemblyDetail = 'full';
  let mutationDepth = 0;
  let stateNotification: RenderBackendState | undefined;
  let loop = createFrameLoop(frame, clock);
  const camera = createViewportCamera({
    ...(mode === undefined ? {} : { mode }),
    invalidate,
    now: () => clock.now(),
  });
  const { interactionBinding, initialScene } = prepareInitialScene(
    { ...interactionOptions, snapshot, invalidate },
    world,
    initialSceneOptions,
    () => !disposed,
    canPick,
    (id) => input?.recordHover(id),
    () => presentedView() !== null,
  );
  let scene: SceneBinding | null = initialScene;
  if (scene.overview) {
    interactionBinding.presentation.reset(true);
  }
  let presentation: typeof interactionBinding.presentation | undefined =
    interactionBinding.presentation;
  let lodFrame: ReturnType<typeof createLodFrame> | undefined;
  let selection: Selection | undefined;
  let regions: RegionView | undefined;
  let candidate: RegionView | undefined;
  let controller: InteractionController | null = interactionBinding.controller;
  let commitControllerScene: ((nextIndex: TargetIndex) => void) | undefined =
    interactionBinding.commitPreparedScene;
  let clearListeners: (() => void) | undefined = interactionBinding.clearListeners;
  let fit: Fit | null = autoFit(scene.bounds);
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
  const edgeStats: Mutable<EdgeHighlight> = { edgeId: '', status: 'hidden' };
  const transitionStats = { weightB: 0, active: 'a' as 'a' | 'b', submittedA: 0, submittedB: 0 };
  const sample: Mutable<FrameStats> = {
    edgeHighlight: null,
    detailTransition: null,
    viewMode: camera.mode,
    detail: scene.lod ? 'empty' : 'full',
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
  const initialPaint = worldPalette(scene.world, camera.mode, theme, monochrome);
  const submission: Mutable<RenderFrame> = {
    camera,
    widthPx: 0,
    heightPx: 0,
    chunks: drawIds,
    background: initialPaint.background,
    palette: initialPaint.palette,
  };

  function active(): { scene: SceneBinding; backend: OwnedWebGL2Backend } {
    if (disposed || !scene || !backend) {
      throw new Error('Engine is disposed');
    }
    return { scene, backend };
  }

  function invalidate(): void {
    if (preparing) {
      frameStateRevision++;
    }
    if (backend?.state === 'ready' && !disposed && camera.widthCss > 0 && camera.heightCss > 0) {
      frameQueued = true;
      if (!deferredSurfaceFrame) {
        loop.invalidate();
      }
    }
  }

  function discardPresentation(): void {
    shown = false;
    lodFrame?.reset();
    pressed = undefined;
    shownShape = -1;
    previews?.resetCommitted();
    input?.reset();
  }

  function stopFrames(): void {
    deferredSurfaceFrame = false;
    continuous = false;
    if (frameQueued) {
      loop.dispose();
      frameQueued = false;
      if (!disposed) {
        loop = createFrameLoop(frame, clock);
      }
    }
  }

  function notifyState(state: RenderBackendState): void {
    if (state !== 'ready') {
      discardPresentation();
      stopFrames();
    }
    if (!published) {
      return;
    }
    if (mutationDepth > 0) {
      stateNotification = state;
    } else {
      deliverState(state);
    }
  }

  function deliverState(state: RenderBackendState): void {
    const observer = onStateChange;
    if (state === 'disposed') {
      onStateChange = undefined;
    }
    observer?.(state);
  }

  function flushStateNotification(): void {
    if (stateNotification !== undefined) {
      const state = stateNotification;
      stateNotification = undefined;
      deliverState(state);
    }
  }

  function mutate<T>(fn: () => T): T {
    mutationDepth++;
    try {
      return fn();
    } finally {
      mutationDepth--;
      if (mutationDepth === 0) {
        flushStateNotification();
      }
    }
  }

  function autoFit(bounds: Bounds | null): Fit {
    return { bounds, options: { paddingCss: 8, durationMs: 0 }, automatic: true };
  }

  function applyFit(): void {
    if (fit?.bounds && Math.min(camera.widthCss, camera.heightCss) > fit.options.paddingCss * 2) {
      const { bounds, options } = fit;
      fit = null;
      camera.fitBounds(bounds, options);
    }
  }

  function confirmSurfaceSize(): boolean {
    if (surfaceSize?.sizeIsCurrent()) {
      return true;
    }
    awaitingSurfaceSize = true;
    return false;
  }

  function requestFit(bounds: Bounds, options: Required<FitOptions>): void {
    const next = { minU: 0, minV: 0, minZ: 0, maxU: 0, maxV: 0, maxHeightZ: 0 };
    readBounds(bounds, next);
    active();
    if (camera.mode === 'isometric') {
      validateIsometricFitBounds(next);
    }
    resizeAnchor = null;
    fit = { bounds: next, options, automatic: false };
    if (confirmSurfaceSize()) {
      applyFit();
    }
  }

  function resize(width: number, height: number): void {
    const wasAwaiting = awaitingSurfaceSize;
    if (resizeAnchor && width && height) {
      const scale = camera.zoom / resizeAnchor.zoom;
      // The old displayed anchor stretches with the box. Rebase that initial
      // point once, after all zooms and against the actual resulting size.
      const dx = ((scale * resizeAnchor.x) / width - 0.5) * (width - camera.widthCss);
      const dy = ((scale * resizeAnchor.y) / height - 0.5) * (height - camera.heightCss);
      if (dx || dy) {
        camera.panBy(dx, dy);
      }
    }
    resizeAnchor = null;
    camera.resize(width, height);
    if (!width || !height) {
      discardPresentation();
      stopFrames();
    }
    try {
      applyFit();
    } finally {
      awaitingSurfaceSize = false;
    }
    if (deferredSurfaceFrame) {
      deferredSurfaceFrame = false;
      // Complete the RAF that waited for the settled size.
      frame(clock.now());
    } else if (wasAwaiting && frameQueued) {
      invalidate();
    } else if (wasAwaiting && presentedView()) {
      input?.flush(true);
    }
  }

  function applyMotion(): void {
    const next = reducedMotion === 'system' ? (motion?.matches ?? false) : reducedMotion;
    if (next !== reduce) {
      reduce = next;
      camera.setReducedMotion(reduce);
      if (reduce && lodFrame?.transitioning) {
        // A second preference change before the next RAF must not revive the blend.
        lodFrame.reset();
        invalidate();
      }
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

  function isFrameAlive(): boolean {
    return (
      activeFrameBinding !== null &&
      scene === activeFrameBinding &&
      !disposed &&
      backend?.state === 'ready'
    );
  }

  function isFrameCurrent(): boolean {
    return (
      isFrameAlive() &&
      frameStateRevision === activeFrameRevision &&
      presentation!.stateRevision === activeControllerRevision
    );
  }

  function abortStale(): boolean {
    if (!isFrameAlive() || backend!.contextLost) {
      return true;
    }
    if (
      frameStateRevision === activeFrameRevision &&
      presentation!.stateRevision === activeControllerRevision
    ) {
      return false;
    }
    invalidate();
    return true;
  }

  function frame(now: number): void {
    frameQueued = false;
    const binding = scene;
    const renderer = backend;
    if (
      !binding ||
      renderer?.state !== 'ready' ||
      renderer.contextLost ||
      !camera.widthCss ||
      !camera.heightCss
    ) {
      continuous = false;
      return;
    }
    const prepStart = clock.now();
    if (!confirmSurfaceSize()) {
      deferredSurfaceFrame = true;
      return;
    }
    let stagedHighlights = false;
    let presentedFrame = false;
    preparing = true;
    try {
      surfaceSize!.writeBackingSize(dpr, drawingBuffer);
      renderer.resizeDrawingBuffer(drawingBuffer.width, drawingBuffer.height, drawingBuffer);
      const { width: widthPx, height: heightPx } = drawingBuffer;
      if (!widthPx || !heightPx) {
        return;
      }
      const animated = camera.advance(now);
      activeFrameBinding = binding;
      activeFrameRevision = frameStateRevision;
      activeControllerRevision = presentation!.stateRevision;
      const pitch = camera.cellPitchCss(1);
      const paint = worldPalette(binding.world, camera.mode, theme, monochrome, pitch);
      submission.background = paint.background;
      submission.palette = paint.palette;
      submission.widthPx = widthPx;
      submission.heightPx = heightPx;
      submission.views = previews!.collect(
        camera.widthCss,
        camera.heightCss,
        widthPx,
        heightPx,
        theme,
        monochrome,
      );
      let visible: number;
      let detail: AssemblyDetail;
      if (binding.lod) {
        const margin = strokeMarginCss(paint.style, camera, camera.widthCss, camera.heightCss);
        lodFrame ??= createLodFrame(
          binding.lod,
          getControllerTargetIndex(controller!)!,
          renderer,
          submission,
          camera,
          highlights!,
          presentation!,
          isFrameCurrent,
        );
        const preparedView = lodFrame.prepare(margin, now, reduce, selection, regions);
        if (abortStale() || !preparedView) {
          return;
        }
        candidate = preparedView;
        visible = candidate.visibleInstances;
        detail = 'coarse';
      } else {
        frustum.marginCss = strokeMarginCss(paint.style, camera, widthPx, heightPx);
        queryFrustumChunks(binding.index, camera, frustum);
        visible = binding.countVisible(camera, chunks, frustum.marginCss);
        detail = chooseDetail(directDetail, visible, pitch);
      }
      const compositionChanged = regions?.targets !== candidate?.targets;
      const changed =
        compositionChanged ||
        !shown ||
        shownShape !== shapeRevision ||
        (candidate ? candidate.detailChanged : directDetail !== detail) ||
        presented.mode !== camera.mode ||
        presented.zoom !== camera.zoom ||
        presented.centerU !== camera.centerU ||
        presented.centerV !== camera.centerV ||
        presented.widthCss !== camera.widthCss ||
        presented.heightCss !== camera.heightCss ||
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
          ? input!.prepareHover(camera, detail, recheckHover)
          : undefined;
      if (abortStale()) {
        return;
      }
      const updates = presentation!.prepare(candidate?.targets, hover);
      if (updates) {
        stagedHighlights = true;
        highlights!.apply(updates);
        if (abortStale()) {
          return;
        }
      }
      const edge = requested;
      let expected: number | undefined;
      let edgeStatus: EdgeHighlight['status'] | undefined;
      if (candidate) {
        const rows = lodFrame!.append(candidate, drawIds, edge);
        if (abortStale() || rows === null) {
          return;
        }
        expected = rows;
        edgeStatus = lodFrame!.edgeStatus;
      } else {
        let draws = binding.append(chunks, camera.mode, detail, drawIds);
        for (const index of chunks) {
          draws = highlights!.append(index, camera.mode, detail, drawIds, draws);
        }
        drawIds.length = draws;
        if (edge) {
          edgeStatus = edge.admit(camera, Infinity);
          if (edgeStatus === 'shown') {
            edge.append(drawIds);
          }
        }
      }
      const prepMs = clock.now() - prepStart;
      // A lazy contour can reenter the engine and replace scene, interaction or route state.
      // Only submit the installation, state and request used to price this frame.
      if (abortStale()) {
        return;
      }
      const blend = lodFrame?.blend;
      if (!renderer.draw(submission, blend)) {
        return;
      }

      const submittedB = blend?.submittedB ?? 0;
      check(
        expected === undefined ||
          (expected === renderer.submittedInstances && lodFrame!.expectedB === submittedB),
        'Unexpected main view submission',
      );
      stagedHighlights = false;
      lodFrame?.commit();
      selection = lodFrame?.selection;
      if (blend) {
        transitionStats.active = blend.active;
        transitionStats.weightB = blend.weightB;
        transitionStats.submittedB = submittedB;
        transitionStats.submittedA = renderer.submittedInstances - submittedB;
      }
      if (edge) {
        edgeStats.edgeId = edge.edgeId;
        edgeStats.status = edgeStatus!;
        sample.edgeHighlight = edgeStats;
      } else {
        sample.edgeHighlight = null;
      }
      sample.detailTransition = blend ? transitionStats : null;
      sample.submittedInstances = renderer.submittedInstances;
      sample.requiredInstances = selection?.requiredInstances ?? null;
      sample.deferredExpansions = selection?.deferredExpansions ?? 0;
      sample.frameTimeMs = continuous && sample.frameAtMs !== null ? now - sample.frameAtMs : null;
      sample.frameId++;
      sample.frameAtMs = now;
      presentedFrame = true;
      sample.cpuFramePrepMs = prepMs;
      sample.viewMode = camera.mode;
      sample.visibleInstances = visible;
      sample.detail = candidate?.detail ?? detail;
      sample.dpr = dpr;
      sample.chunkUploads = renderer.chunkUploads;
      sample.previewChunkUploads = renderer.previewChunkUploads;
      sample.attributeUploadBytes = renderer.attributeUploadBytes;
      presented.mode = camera.mode;
      presented.centerU = camera.centerU;
      presented.centerV = camera.centerV;
      presented.zoom = camera.zoom;
      presented.widthCss = camera.widthCss;
      presented.heightCss = camera.heightCss;
      previews!.commit();
      previewsDirty = false;
      shownShape = shapeRevision;
      shown = true;
      regions = candidate;
      pressed = undefined;
      directDetail = detail;
      presentation!.commit();
      input!.commit();
      if (animated || lodFrame?.transitioning) {
        invalidate();
      }
      try {
        presentation!.flush();
        if (scene === binding && presentedView()) {
          onFrame?.(sample.frameId);
        }
      } finally {
        if (presentedView()) {
          input?.flush();
        }
      }
    } finally {
      activeFrameBinding = null;
      candidate = undefined;
      preparing = false;
      continuous = presentedFrame && frameQueued;
      if (stagedHighlights && scene === binding && !disposed) {
        // The backend retains overlay descriptors through context loss.
        // Roll them back together with the uncommitted interaction state.
        highlights!.sync(controller!.getHighlights());
      }
    }
  }

  function presentedView(): CameraView | null {
    return shown && backend?.state === 'ready' && !backend.contextLost ? presented : null;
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

  function panBy(x: number, y: number): void {
    active();
    camera.panBy(x, y);
    fit = null;
  }

  function zoomAt(x: number, y: number, factor: number): void {
    active();
    camera.zoomAt(x, y, factor);
    resizeAnchor = null;
    fit = null;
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
  }

  function publishScene(
    previous: SceneBinding,
    next: SceneBinding,
    changingPack: boolean,
    expectedPatch: number,
  ): void {
    const namespace = 'highlight:' + generation;
    const { backend: renderer } = active();
    const initialDebug = debug;
    const nextHighlights = createHighlights(
      renderer,
      next.snapshot,
      next.world,
      namespace,
      initialDebug,
      !!next.lod,
    );
    active();
    check(scene === previous, 'Scene changed during preparation');
    const replacingSnapshot = previous.snapshot !== next.snapshot;
    const replacingRegions = !!previous.lod !== !!next.lod;
    check(
      replacingSnapshot || patchGeneration === expectedPatch,
      'Scene changed during preparation',
    );
    check(!replacingSnapshot || !borrowed.has(next.snapshot), 'Scene is already mounted');
    // Re-verify buffer attachment and isometric fit bounds before mutating engine state or GPU.
    const nextTargetIndex = replacingSnapshot ? next.targetIndex : undefined;
    if (nextTargetIndex) {
      assertAttached(nextTargetIndex);
    } else {
      assertAttached(getControllerTargetIndex(controller!)!);
    }
    if (replacingSnapshot && fit?.automatic && next.bounds && camera.mode === 'isometric') {
      validateIsometricFitBounds(next.bounds);
    }
    mutate(() => {
      frameStateRevision++;
      if (replacingSnapshot) {
        borrowed.add(next.snapshot);
        borrowed.delete(previous.snapshot);
      }
      scene = next;
      lodFrame = undefined;
      if (changingPack) {
        preservePress(previous);
        // Ordinary plan footprints are independent of recipes. A summary
        // can change its promoted ID even when every footprint stays flat.
        if (presented.mode === 'isometric' || next.overview) {
          shownShape = -1;
        }
        previews!.clear();
        previewsDirty = true;
      } else if (replacingSnapshot || replacingRegions) {
        discardPresentation();
        regions = undefined;
        selection = undefined;
        directDetail = 'full';
        presentation!.reset(!!next.overview);
        if (replacingSnapshot) {
          fit = fit?.automatic ? autoFit(next.bounds) : null;
        }
      }
      highlights!.dispose();
      if (debug !== initialDebug) {
        nextHighlights.setDebug(debug);
      }
      highlights = nextHighlights;
      renderer.batchSceneChunks(() => {
        if (!changingPack) {
          requested?.release(renderer);
          requested = undefined;
        }
        previous.release(renderer);
        if (changingPack) {
          for (const id of previous.world.templates.keys()) {
            renderer.setTemplate(id, null);
          }
          registerPack(renderer, next.world);
        }
        next.install(renderer);
      });
      if (fit?.bounds && confirmSurfaceSize()) {
        applyFit();
      }
      invalidate();
      if (nextTargetIndex) {
        commitControllerScene!(nextTargetIndex);
      } else {
        if (scene === next && !disposed) {
          highlights.sync(controller!.getHighlights());
        }
        if (replacingRegions && scene === next && !disposed) {
          controller!.setScene(next.snapshot);
        }
      }
      if (scene === next && !disposed) {
        assertAttached(getControllerTargetIndex(controller!)!);
      }
    });
  }

  function close(): void {
    if (disposed) {
      return;
    }
    disposed = true;
    activeFrameBinding = null;
    pressed = undefined;
    loop.dispose();
    frameQueued = false;
    deferredSurfaceFrame = false;
    lifecycle.abort();
    surfaceSize = undefined;
    resolution?.removeEventListener('change', watchResolution);
    resolution = undefined;
    input?.dispose();
    input = undefined;
    accessibility?.dispose();
    accessibility = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    clearListeners?.();
    clearListeners = undefined;
    previews = undefined;
    highlights?.dispose();
    highlights = undefined;
    requested = undefined;
    if (scene) {
      borrowed.delete(scene.snapshot);
      scene = null;
    }
    controller = null;
    commitControllerScene = undefined;
    lodFrame = undefined;
    selection = undefined;
    regions = undefined;
    candidate = undefined;
    presentation = undefined;
    const attached = attachment;
    attachment = undefined;
    if (attached) {
      mounted.delete(attached.container);
      attached.surface.remove();
    }
    onFrame = undefined;
    motion = null;
    view = null;
    fit = null;
    resizeAnchor = null;
    chunks.length = drawIds.length = 0;
    delete submission.views;
    const renderer = backend;
    terminalError = renderer?.error ?? null;
    backend = null;
    renderer?.dispose();
  }

  let terminalError: Error | null = null;
  const interaction: EngineInteraction = {
    get selection() {
      return controller?.selection ?? [];
    },
    get hoveredId() {
      return controller?.hoveredId ?? null;
    },
    get focusedId() {
      return controller?.focusedId ?? null;
    },
    getTarget(id) {
      return controller?.getTarget(id) ?? null;
    },
    select(id, mode, source) {
      active();
      controller!.select(id, mode, source);
    },
    clearSelection(source) {
      active();
      controller!.clearSelection(source);
    },
    setHover(id, source) {
      active();
      controller!.setHover(id, source);
    },
    setFocus(id, source) {
      active();
      controller!.setFocus(id, source);
    },
    sync(state) {
      active();
      controller!.sync(state);
    },
    subscribe(listener) {
      active();
      return controller!.subscribe(listener);
    },
  };

  const engine: Engine = {
    interaction,
    get specimens() {
      return scene?.world.specimens ?? [];
    },
    get highlightedEdgeId() {
      return requested?.edgeId ?? null;
    },
    setEdgeHighlight(edgeId) {
      const { scene: current, backend: renderer } = active();
      check(edgeId === null || typeof edgeId === 'string', 'Invalid edge ID');
      if ((requested?.edgeId ?? null) === edgeId) {
        return;
      }
      check(edgeId === null || !!current.routing, 'Scene has no routing layout');
      const next =
        edgeId === null
          ? undefined
          : prepareHighlight(
              current.routing!,
              getControllerTargetIndex(controller!)!,
              edgeId,
              current.lod?.budget ?? Infinity,
            );
      mutate(() => {
        frameStateRevision++;
        renderer.batchSceneChunks(() => {
          requested?.release(renderer);
          requested = undefined;
          next?.install(renderer);
          requested = next;
        });
        invalidate();
      });
    },
    setScene(next, rawSceneOptions) {
      const { scene: current } = active();
      const parsed = rawSceneOptions === undefined ? undefined : readSceneOptions(rawSceneOptions);
      active();
      check(scene === current, 'Scene changed during preparation');
      if (
        next === current.snapshot &&
        parsed === undefined &&
        !current.overview &&
        !current.routing &&
        !current.accents.size
      ) {
        assertAttached(getControllerTargetIndex(controller!)!);
        return;
      }
      check(next === current.snapshot || !borrowed.has(next), 'Scene is already mounted');
      const expectedPatch = patchGeneration;
      const prepared = prepareScene(next, current.world, 'scene:' + ++generation, {
        ...(parsed ? { parsed } : {}),
        collectTargets: next !== current.snapshot,
      });
      publishScene(current, prepared, false, expectedPatch);
    },
    patchAttribute(id, key, value) {
      const { scene: current, backend: renderer } = active();
      const expectedPatch = ++patchGeneration;
      return mutate(() => {
        const { patch, reshaped, visualChanged, changes } = current.patch(
          renderer,
          id,
          key,
          value,
          preservePress(current),
          () => scene === current && !disposed && patchGeneration === expectedPatch,
        );
        if (scene !== current || disposed) {
          return patch;
        }
        if (patch !== null) {
          frameStateRevision++;
        }
        const changedSummary = changes.some(
          (change) =>
            regions?.level[change.regionIndex] === SUMMARY &&
            (change.leaderChange || presented.mode === 'isometric'),
        );
        if (shown && changedSummary) {
          shapeRevision++;
        } else if (shown && presented.mode === 'isometric' && reshaped.length) {
          const index = getControllerTargetIndex(controller!)!;
          const detail = regions
            ? regions.detailAt(index.slots.get(id)! - index.containerCount)
            : directDetail;
          if (detail && reshaped.includes(detail)) {
            shapeRevision++;
          }
        }
        if (visualChanged || changedSummary) {
          invalidate();
        }
        if (reshaped.length > 0) {
          highlights!.patch(id);
        }
        return patch;
      });
    },
    setWorldPack(pack) {
      const { scene: current } = active();
      const world = compileWorldPack(pack);
      active();
      check(scene === current, 'Scene changed during preparation');
      const expectedPatch = patchGeneration;
      publishScene(
        current,
        prepareScene(current.snapshot, world, 'scene:' + ++generation, {
          parsed: {
            accents: current.accents,
            budget: current.lod?.budget,
            routing: !!current.routing,
          },
          ...(current.routing ? { prebuiltRouting: current.routing } : {}),
        }),
        true,
        expectedPatch,
      );
    },
    setViewMode(mode) {
      active();
      if (mode === 'isometric' && fit?.bounds) {
        validateIsometricFitBounds(fit.bounds);
      }
      const previousMode = camera.mode;
      camera.setViewMode(mode);
      if (camera.mode !== previousMode) {
        frameStateRevision++;
        lodFrame?.reset();
        resizeAnchor = null;
      }
    },
    setTheme(next, mono = false) {
      active();
      checkTheme(next, mono);
      if (next !== theme || mono !== monochrome) {
        frameStateRevision++;
        theme = next;
        monochrome = mono;
        invalidate();
      }
    },
    setReducedMotion(value) {
      active();
      checkMotion(value);
      frameStateRevision++;
      reducedMotion = value;
      applyMotion();
    },
    panBy,
    zoomAt,
    flyTo(pose, durationMs) {
      active();
      const { centerU, centerV, zoom } = pose;
      active();
      camera.flyTo({ centerU, centerV, zoom }, durationMs);
      fit = null;
      resizeAnchor = null;
    },
    fitBounds(bounds, options) {
      active();
      requestFit(bounds, readFitOptions(options));
    },
    flyToEntity(id, options) {
      active();
      if (!controller!.getTarget(id)) {
        return false;
      }
      const settings = readFitOptions(options);
      active();
      const target = controller!.getTarget(id);
      if (!target) {
        return false;
      }
      requestFit(target.bounds, settings);
      return true;
    },
    project(u, v, z, out) {
      return camera.project(u, v, z, out);
    },
    setPreviews(views) {
      active();
      const next = copySpecimenPreviews(views);
      const { scene: current } = active();
      mutate(() => {
        frameStateRevision++;
        previews!.set(next, current.world, debug);
        previewsDirty = true;
        invalidate();
      });
    },
    setDebug(flags) {
      active();
      const next = copyDebugFlags(flags);
      active();
      mutate(() => {
        frameStateRevision++;
        debug = next;
        previews!.setDebug(next);
        invalidate();
        highlights!.setDebug(next);
      });
    },
    getStats() {
      const state = backend?.state ?? 'disposed';
      return Object.freeze({
        ...sample,
        edgeHighlight: sample.edgeHighlight && Object.freeze({ ...sample.edgeHighlight }),
        detailTransition: sample.detailTransition && Object.freeze({ ...sample.detailTransition }),
        backend: 'webgl2',
        state,
        error: backend?.error ?? terminalError,
        gpuRenderer: backend?.gpuRenderer ?? null,
        idle: state === 'ready' && !frameQueued && !deferredSurfaceFrame && !preparing,
      });
    },
    dispose() {
      if (!disposed) {
        try {
          // A resource failure can be queued while a scene observer requests
          // disposal. Publish that state while its diagnostics are current.
          flushStateNotification();
        } finally {
          close();
        }
      }
    },
  };

  // Preparation can read host-supplied iterators. Check both owners again
  // before acquiring either one.
  check(!mounted.has(container), 'Container already has a mounted engine');
  check(!borrowed.has(snapshot), 'Scene is already mounted');
  attachment = { container, surface };
  mounted.add(container);
  borrowed.add(snapshot);
  try {
    backend = createOwnedWebGL2Backend(canvas, { invalidate, onStateChange: notifyState });
    previews = createPreviews(backend);
    highlights = createHighlights(
      backend,
      scene.snapshot,
      scene.world,
      'highlight:0',
      debug,
      !!scene.lod,
    );
    registerPack(backend, scene.world);
    scene.install(backend);
    highlights.sync(controller.getHighlights());
    assertAttached(getControllerTargetIndex(controller)!);
    unsubscribe = subscribeHighlightChanges(controller, (changes) =>
      mutate(() => {
        if (changes) {
          highlights?.apply(changes);
        } else {
          highlights?.sync(controller!.getHighlights());
        }
      }),
    );
    container.append(surface);
    accessibility = attachAccessibility(surface, {
      ...accessibilityOptions,
      controller,
      camera: presented,
    });
    surfaceSize = observeRuntimeSurface(surface, view, lifecycle.signal, resize);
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
        controller,
        size: surfaceSize.readSize,
        scale: surfaceSize.readInputScale,
        zoomAt: zoomFromPointer,
        view: presentedView,
        blocked: (x, y, pending) => previews!.contains(x, y, pending),
        canResolve,
        canPick,
        resolve: (xCss, yCss, needsHit) =>
          pickScene(scene!, presented, xCss, yCss, directDetail, needsHit, regions),
        resolvePress: (xCss, yCss, needsHit) =>
          pickScene(scene!, presented, xCss, yCss, directDetail, needsHit, regions, pressed),
        resolveCandidate: (xCss, yCss, detail, needsHit) =>
          pickScene(scene!, camera, xCss, yCss, detail, needsHit, candidate),
      },
    );
    motion.addEventListener('change', applyMotion, { signal: lifecycle.signal });
    applyMotion();
    watchResolution();
  } catch (error) {
    close();
    throw error;
  }
  published = true;
  return engine;
}
