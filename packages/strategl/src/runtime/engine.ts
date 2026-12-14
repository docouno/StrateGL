import { check, isAttachedArrayBuffer, typedArrayBuffer } from '../guards.js';
import {
  attachControllerAccessibility,
  type AccessibilityHandle,
  type AccessibilityOptions,
} from '../interaction/accessibility.js';
import {
  createInteractionControllerWithLifetime,
  subscribeHighlightChanges,
  type GraphInstallation,
  type InteractionController,
  type InteractionControllerOptions,
} from '../interaction/controller.js';
import { pickScene, type PressGeometry } from '../interaction/pick.js';
import { buildTargetIndex, getControllerTargetIndex } from '../interaction/target-index.js';
import { readGeometryColumns, readObjectColumns } from '../layout/columns.js';
import { SUMMARY } from '../layout/detail.js';
import type { AttributePatch } from '../layout/handle.js';
import type { Scalar } from '../layout/model.js';
import type { Bounds, SceneSnapshot } from '../layout/snapshot.js';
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
  validateIsometricFitBounds,
  type CameraPose,
  type CameraView,
  type FitOptions,
} from '../viewport/camera.js';
import { createFrameLoop, type FrameClock } from '../viewport/frame-loop.js';
import { queryFrustumChunks } from '../viewport/frustum.js';
import { nonnegative, readBounds, type ScreenPoint, type ViewMode } from '../viewport/geometry.js';
import type { Surface } from '../viewport/surface-events.js';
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
import { SCENE_BOX } from './instances.js';
import { createLodFrame } from './lod-pages.js';
import {
  copyDebugFlags,
  copySpecimenPreviews,
  createPreviews,
  type DebugFlags,
  type SpecimenPreview,
} from './previews.js';
import type { FrameDetail, RegionView } from './region-view.js';
import {
  prepareScene,
  chooseDetail,
  type ExplicitSceneBinding,
  type SceneBinding,
} from './scene.js';
import type { Selection } from './selector.js';
import { summaryTemplates } from './summary-pages.js';
import { observeRuntimeSurface } from './surface-size.js';

export type ReducedMotion = 'system' | boolean;

export interface SceneOptions {
  /** Adapt a grid scene recursively within a hard main-view instance limit. */
  readonly lod?: { readonly maxInstances: number };
  readonly containerAccents?: ReadonlyMap<string, string>;
}

export interface GraphOptions extends SceneOptions {
  readonly lod: { readonly maxInstances: number };
}

export type EngineOptions = (
  | (SceneOptions & { readonly scene: SceneSnapshot; readonly graph?: never })
  | (GraphOptions & { readonly graph: GraphSource; readonly scene?: never })
) & {
  /** Default worker factory for progressive graph runs when `GraphSource.workerFactory` is omitted. */
  readonly workerFactory?: () => WorkerLike;
  readonly onGraphState?: (state: GraphState) => void;
  readonly worldPack?: WorldPack;
  readonly viewMode?: ViewMode;
  readonly theme?: WorldTheme;
  readonly monochrome?: boolean;
  readonly reducedMotion?: ReducedMotion;
  readonly interaction?: Omit<InteractionControllerOptions, 'snapshot' | 'invalidate'>;
  readonly accessibility?: Omit<AccessibilityOptions, 'controller' | 'camera'>;
  readonly onFrame?: (frameId: number) => void;
  readonly onStateChange?: (state: RenderBackendState) => void;
};

export type EngineInteraction = Pick<
  InteractionController,
  | 'installation'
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
  setGraph(source: GraphSource, options: GraphOptions): GraphInstallation;
  revokeGraph(): void;
  setScene(snapshot: SceneSnapshot, options?: SceneOptions): void;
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

export function mount(container: Surface, options: EngineOptions): Engine {
  let view = container?.ownerDocument?.defaultView;
  check(
    view !== null && view !== undefined && container instanceof view.HTMLElement,
    'Expected an HTML mount container',
  );
  check(!mounted.has(container), 'Container already has a mounted engine');
  const { scene: snapshot, graph, workerFactory } = options;
  check((snapshot === undefined) !== (graph === undefined), 'Expected exactly one scene or graph');
  check(
    workerFactory === undefined || typeof workerFactory === 'function',
    'Invalid worker factory',
  );
  check(
    options.onGraphState === undefined || typeof options.onGraphState === 'function',
    'Invalid graph observer',
  );
  check(snapshot === undefined || !borrowed.has(snapshot), 'Scene is already mounted');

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

  let attachment:
    | {
        container: Surface;
        surface: HTMLElement;
        canvas: HTMLCanvasElement;
        pack: WorldPack;
        world: CompiledWorldPack;
      }
    | undefined;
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
  let shownShape = -1;
  let shown = false;
  let directDetail: AssemblyDetail = 'full';
  let mutationDepth = 0;
  let stateNotification: RenderBackendState | undefined;
  let loop = createFrameLoop(frame, clock);
  const mode = options.viewMode;
  const camera = createViewportCamera({
    ...(mode === undefined ? {} : { mode }),
    invalidate,
    now: () => clock.now(),
  });
  const pack = options.worldPack ?? Prisms;
  const world = compileWorldPack(pack);
  const rawInteraction = options.interaction;
  const interactionOptions =
    rawInteraction !== null && typeof rawInteraction === 'object'
      ? {
          ...(rawInteraction.selection !== undefined
            ? { selection: rawInteraction.selection }
            : {}),
          ...(rawInteraction.defaultSelection !== undefined
            ? { defaultSelection: rawInteraction.defaultSelection }
            : {}),
          ...(rawInteraction.hover !== undefined ? { hover: rawInteraction.hover } : {}),
          ...(rawInteraction.defaultHover !== undefined
            ? { defaultHover: rawInteraction.defaultHover }
            : {}),
          ...(rawInteraction.onSelectionChange !== undefined
            ? { onSelectionChange: rawInteraction.onSelectionChange }
            : {}),
          ...(rawInteraction.onHoverChange !== undefined
            ? { onHoverChange: rawInteraction.onHoverChange }
            : {}),
          ...(rawInteraction.onBackgroundClick !== undefined
            ? { onBackgroundClick: rawInteraction.onBackgroundClick }
            : {}),
          ...(rawInteraction.onFocusChange !== undefined
            ? { onFocusChange: rawInteraction.onFocusChange }
            : {}),
        }
      : rawInteraction;
  let scene: SceneBinding | null =
    snapshot === undefined
      ? null
      : prepareScene(snapshot, world, 'scene:0', options.containerAccents, options.lod);
  const interactionBinding = createInteractionControllerWithLifetime(
    {
      interaction: interactionOptions,
      snapshot: snapshot ?? null,
      validatedTargets: scene?.snapshot ? scene.targets : undefined,
      invalidate,
    },
    () => !disposed,
    canPick,
    (id) => input?.recordHover(id),
    () => presentedView() !== null,
  );
  if (scene?.overview) {
    interactionBinding.presentation.reset(true);
  }
  let presentation: typeof interactionBinding.presentation | undefined =
    interactionBinding.presentation;
  let lodFrame: ReturnType<typeof createLodFrame> | undefined;
  let selection: Selection | undefined;
  let regions: RegionView | undefined;
  let candidate: RegionView | undefined;
  let controller: InteractionController | null = interactionBinding.controller;
  let clearListeners: (() => void) | undefined = interactionBinding.clearListeners;
  let fit: Fit | null = autoFit(scene?.bounds ?? null);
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
  const transitionStats = { weightB: 0, active: 'a' as 'a' | 'b', submittedA: 0, submittedB: 0 };
  const sample: Mutable<FrameStats> = {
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
  const submission: Mutable<RenderFrame> = {
    camera,
    widthPx: 0,
    heightPx: 0,
    chunks: drawIds,
    background: initialPaint.background,
    palette: initialPaint.palette,
  };

  const graphHost = createGraphHost({
    defaultWorkerFactory: workerFactory,
    onGraphState: options.onGraphState,
    isDisposed: () => disposed,
    getBackend: () => backend,
    requireBackend: installationBackend,
    getWorld: () => attachment!,
    getViewMode: () => camera.mode,
    getPrewarmView(bounds) {
      const w = camera.widthCss;
      const h = camera.heightCss;
      if (w <= 0 || h <= 0) {
        return undefined;
      }
      if (fit?.automatic) {
        const computed = fitBoundsPose(camera.mode, w, h, bounds, fit.options.paddingCss);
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
    hasCompleteScene: () => Boolean(scene?.snapshot),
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

  function active(): OwnedWebGL2Backend {
    if (disposed || !backend) {
      throw new Error('Engine is disposed');
    }
    return backend;
  }

  function installationBackend(): OwnedWebGL2Backend {
    const renderer = active();
    check(renderer.state !== 'failed', 'Render backend failed');
    return renderer;
  }

  function editable(action: string): ExplicitSceneBinding {
    installationBackend();
    check(
      !graphHost.active && scene?.kind === 'explicit',
      `${action} is only supported on explicit scenes mounted via scene/setScene, not progressive graphs`,
    );
    return scene;
  }

  function invalidate(): void {
    if (
      (graphHost.pending || scene) &&
      backend?.state === 'ready' &&
      !disposed &&
      camera.widthCss > 0 &&
      camera.heightCss > 0
    ) {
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
    if (state === 'ready') {
      graphHost.onBackendReady();
    } else {
      discardPresentation();
      stopFrames();
    }
    if (graphHost.active && state !== 'ready') {
      attachment!.canvas.style.visibility = 'hidden';
    }
    if (!published) {
      return;
    }
    mutate(() => {
      stateNotification = state;
      if (state === 'failed') {
        graphHost.onBackendFailed((failed) => releaseScene(failed));
      }
    });
  }

  function deliverState(state: RenderBackendState): void {
    const observer = onStateChange;
    if (state === 'disposed') {
      onStateChange = undefined;
    }
    observer?.(state);
  }

  function flushStateNotification(): void {
    try {
      graphHost.flushFailure();
    } finally {
      flushBackendState();
    }
  }

  function flushBackendState(): void {
    if (stateNotification !== undefined) {
      const state = stateNotification;
      stateNotification = undefined;
      if (state === 'failed' && !graphHost.active && scene) {
        releaseScene(undefined);
      }
      try {
        deliverState(state);
      } finally {
        if (state === 'failed') {
          presentation?.flush();
        }
      }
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
      // Keep the first graph fit live until a draw commits. A resize or mode
      // switch during context loss may invalidate the pose we just computed.
      if (!fit.automatic || !graphHost.active || scene) {
        fit = null;
      }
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

  function readFitOptions(options: FitOptions = {}): Required<FitOptions> {
    const paddingCss = nonnegative(options.paddingCss ?? 0, 'paddingCss');
    const durationMs = nonnegative(options.durationMs ?? 240, 'durationMs');
    return { paddingCss, durationMs };
  }

  function requestFit(bounds: Bounds, options: Required<FitOptions>): void {
    const next = { minU: 0, minV: 0, minZ: 0, maxU: 0, maxV: 0, maxHeightZ: 0 };
    readBounds(bounds, next);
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
      if (graphHost.active) {
        attachment!.canvas.style.visibility = 'hidden';
      }
    }
    try {
      applyFit();
    } finally {
      awaitingSurfaceSize = false;
    }
    if (deferredSurfaceFrame) {
      deferredSurfaceFrame = false;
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
        lodFrame.reset();
        invalidate();
      } else if (preparing) {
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

  function frame(now: number): void {
    frameQueued = false;
    const replacement = graphHost.pending;
    const binding = replacement?.binding ?? scene;
    const overlay = replacement?.highlights ?? highlights;
    const owner = graphHost.opening;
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
    let preparedLod = replacement ? undefined : lodFrame;
    preparing = true;
    try {
      surfaceSize!.writeBackingSize(dpr, drawingBuffer);
      renderer.resizeDrawingBuffer(drawingBuffer.width, drawingBuffer.height, drawingBuffer);
      const { width: widthPx, height: heightPx } = drawingBuffer;
      if (!widthPx || !heightPx) {
        return;
      }
      const animated = camera.advance(now);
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
        if (replacement) {
          overlay!.sync(presentation!.stage(replacement.targets));
        }
        preparedLod ??= createLodFrame(
          binding.lod,
          replacement?.targets ?? getControllerTargetIndex(controller!)!,
          renderer,
          submission,
          camera,
          overlay!,
          presentation!,
          !!replacement && shown && regions?.detail === 'summary',
        );
        renderer.batchSceneChunks(() => {
          candidate = preparedLod!.prepare(
            margin,
            now,
            reduce,
            replacement ? undefined : selection,
            replacement ? undefined : regions,
          );
        });
        if (renderer.state !== 'ready' || renderer.contextLost) {
          return;
        }
        visible = candidate!.visibleInstances;
        detail = 'coarse';
      } else {
        frustum.marginCss = strokeMarginCss(paint.style, camera, widthPx, heightPx);
        check(binding.kind === 'explicit', 'Missing resident index');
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
      const updates = presentation!.prepare(candidate?.targets, hover);
      if (updates) {
        stagedHighlights = true;
        overlay!.apply(updates);
        if (renderer.state !== 'ready' || renderer.contextLost) {
          return;
        }
      }
      let expected: number | undefined;
      if (candidate) {
        let rows: number | null = null;
        renderer.batchSceneChunks(() => {
          rows = preparedLod!.append(candidate!, drawIds);
        });
        if (rows === null || renderer.state !== 'ready' || renderer.contextLost) {
          return;
        }
        expected = rows;
      } else {
        check(binding.kind === 'explicit', 'Missing resident scene');
        let draws = binding.append(chunks, camera.mode, detail, drawIds);
        for (const index of chunks) {
          draws = highlights!.append(index, camera.mode, detail, drawIds, draws);
        }
        drawIds.length = draws;
      }
      const prepMs = clock.now() - prepStart;
      const blend = preparedLod?.blend;
      if (!renderer.draw(submission, blend)) {
        continuous = false;
        return;
      }
      if (renderer.state !== 'ready' || renderer.contextLost) {
        return;
      }
      const submittedB = blend?.submittedB ?? 0;
      check(
        expected === undefined ||
          (expected === renderer.submittedInstances && preparedLod!.expectedB === submittedB),
        'Unexpected main view submission',
      );
      stagedHighlights = false;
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
        highlights = overlay;
        graphHost.consumePending();
      }
      lodFrame = preparedLod;
      lodFrame?.commit();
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
      sample.frameTimeMs = continuous && sample.frameAtMs !== null ? now - sample.frameAtMs : null;
      sample.frameId++;
      sample.frameAtMs = now;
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
      if (replacement) {
        graphHost.markPublished(owner!, replacement.result);
        renderer.batchSceneChunks(() => {
          oldHighlights?.dispose();
          previous?.release(renderer);
        });
      }
      if (owner !== graphHost.opening || scene !== binding || !presentedView()) {
        return;
      }
      input!.commit();
      if (owner !== graphHost.opening || scene !== binding || !presentedView()) {
        return;
      }
      attachment!.canvas.style.visibility = '';
      if (animated || lodFrame?.transitioning) {
        invalidate();
      }
      let failure: { error: unknown } | undefined;
      try {
        presentation!.flush();
      } catch (error) {
        failure = { error };
      }
      if (owner) {
        try {
          graphHost.flushPublished(owner, () => scene === binding && presentedView() !== null);
        } catch (error) {
          failure ??= { error };
        }
      }
      try {
        if (scene === binding && presentedView()) {
          onFrame?.(sample.frameId);
        }
      } catch (error) {
        failure ??= { error };
      }
      try {
        if (presentedView()) {
          input?.flush();
        }
      } catch (error) {
        failure ??= { error };
      }
      if (failure) {
        throw failure.error;
      }
    } catch (error) {
      if (!replacement || !owner || !graphHost.failPending(owner, replacement, error)) {
        throw error;
      }
    } finally {
      if (replacement && replacement === graphHost.pending) {
        presentation?.discard();
      }
      candidate = undefined;
      preparing = false;
      continuous = frameQueued;
      if (stagedHighlights && scene === binding) {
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

  function clearGraph(
    previous: ReturnType<typeof graphHost.takeForExplicitScene>,
    next?: ReturnType<typeof graphHost.takeForExplicitScene>,
    nextFit: Fit | null = null,
  ): boolean {
    sample.detail = 'empty';
    sample.detailTransition = null;
    sample.submittedInstances = sample.visibleInstances = sample.deferredExpansions = 0;
    sample.requiredInstances = null;
    return releaseScene(previous, next, nextFit);
  }

  function releaseScene(
    previous: ReturnType<typeof graphHost.takeForExplicitScene>,
    next?: ReturnType<typeof graphHost.takeForExplicitScene>,
    nextFit: Fit | null = null,
  ): boolean {
    attachment!.canvas.style.visibility = 'hidden';
    const revision = ++generation;
    graphHost.clearTransient();
    discardPresentation();
    stopFrames();
    input?.reset(true);
    camera.panBy(0, 0);
    fit = nextFit;
    resizeAnchor = null;
    lodFrame = undefined;
    regions = selection = undefined;
    candidate = undefined;
    chunks.length = drawIds.length = 0;
    const former = scene;
    const overlay = highlights;
    highlights = undefined;
    scene = null;
    presentation?.clear(next?.installation ?? null, !previous && !next);
    if (former?.snapshot) {
      borrowed.delete(former.snapshot);
    }
    const renderer = backend;
    mutate(() => {
      try {
        renderer?.batchSceneChunks(() => {
          graphHost.dropPending();
          overlay?.dispose();
          former?.release(renderer);
        });
      } finally {
        previous?.stop();
      }
    });
    return generation === revision && !disposed;
  }

  function publishScene(
    previous: ExplicitSceneBinding | null,
    next: ExplicitSceneBinding,
    declaration?: WorldPack,
  ): void {
    const revision = generation;
    const renderer = installationBackend();
    const current = () => scene === next && renderer.state !== 'failed';
    const replacingSnapshot = previous?.snapshot !== next.snapshot;
    const replacingRegions = !!previous?.lod !== !!next.lod;
    const targets = replacingSnapshot ? buildTargetIndex(next.snapshot, next.targets) : undefined;
    const nextHighlights = createHighlights(
      renderer,
      next.snapshot,
      next.world,
      'highlight:' + revision,
      debug,
      !!next.lod,
    );
    check(!replacingSnapshot || !borrowed.has(next.snapshot), 'Scene is already mounted');
    mutate(() => {
      if (replacingSnapshot) {
        borrowed.add(next.snapshot);
        if (previous) {
          borrowed.delete(previous.snapshot);
        }
      }
      scene = next;
      lodFrame = undefined;
      if (declaration) {
        attachment!.pack = getWorldPackSnapshot(next.world);
        attachment!.world = next.world;
        preservePress(previous!);
        if (presented.mode === 'isometric' || next.overview) {
          shapeRevision++;
        }
        previews!.clear();
        previewsDirty = true;
      } else if (replacingSnapshot || replacingRegions) {
        discardPresentation();
        regions = undefined;
        selection = undefined;
        directDetail = 'full';
        presentation!.reset(!!next.overview, !replacingSnapshot);
        if (replacingSnapshot) {
          fit = fit?.automatic ? autoFit(next.bounds) : null;
        }
      }
      highlights?.dispose();
      highlights = nextHighlights;
      renderer.batchSceneChunks(() => {
        previous?.release(renderer);
        if (declaration) {
          for (const id of previous!.world.templates.keys()) {
            renderer.setTemplate(id, null);
          }
          registerPack(renderer, next.world);
        }
        next.install(renderer);
      });
      if (!current()) {
        return;
      }
      if (fit?.bounds && confirmSurfaceSize()) {
        applyFit();
      }
      invalidate();
      if (targets) {
        presentation!.setScene(targets);
      } else {
        highlights.sync(controller!.getHighlights());
        if (replacingRegions && current()) {
          presentation!.flush();
        }
      }
    });
  }

  function close(): void {
    if (disposed) {
      return;
    }
    disposed = true;
    const attached = attachment;
    attachment = undefined;
    const previous = graphHost.dispose();
    pressed = undefined;
    loop.dispose();
    frameQueued = false;
    deferredSurfaceFrame = false;
    lifecycle.abort('Engine disposed');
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
    const overlay = highlights;
    highlights = undefined;
    if (scene) {
      if (scene.snapshot) {
        borrowed.delete(scene.snapshot);
      }
      scene = null;
    }
    controller = null;
    lodFrame = undefined;
    selection = undefined;
    regions = undefined;
    candidate = undefined;
    presentation = undefined;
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
    backend = null;
    try {
      previous?.stop();
    } finally {
      terminalError = renderer?.error ?? null;
      try {
        renderer?.dispose();
      } finally {
        overlay?.dispose();
      }
    }
  }

  let terminalError: Error | null = null;
  const interaction: EngineInteraction = {
    get installation() {
      return controller?.installation ?? null;
    },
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
      return attachment?.world.specimens ?? [];
    },
    setGraph(source, graphOptions) {
      return graphHost.install(source, graphOptions);
    },
    revokeGraph() {
      active();
      graphHost.revoke();
    },
    setScene(next, sceneOptions) {
      installationBackend();
      const previous = graphHost.opening;
      const current = previous ? null : scene;
      if (
        next === current?.snapshot &&
        sceneOptions === undefined &&
        !current.overview &&
        !current.accents.size
      ) {
        return;
      }
      check(next === current?.snapshot || !borrowed.has(next), 'Scene is already mounted');
      const prepared = prepareScene(
        next,
        attachment!.world,
        'scene:' + (generation + 1),
        sceneOptions?.containerAccents,
        sceneOptions?.lod,
      );
      const renderer = installationBackend();
      generation++;
      const detached = graphHost.takeForExplicitScene();
      let revisions: number[] | undefined;
      if (detached) {
        revisions = next.chunks.map((chunk) => chunk.attributeRevision);
        if (
          !clearGraph(detached, undefined, fit?.automatic ? autoFit(null) : null) ||
          renderer.state === 'failed'
        ) {
          return;
        }
      }
      try {
        if (revisions) {
          check(!borrowed.has(next), 'Scene is already mounted');
          const scratch: ArrayBuffer[] = [];
          try {
            readGeometryColumns(next.corridorSpans, 'pathSpan', scratch);
            readGeometryColumns(next.edgeSpans, 'pathSpan', scratch);
            check(next.chunks.length === revisions.length, 'Scene changed during preparation');
            for (let i = 0; i < revisions.length; i++) {
              const c = next.chunks[i]!;
              check(
                c.attributeRevision === revisions[i] &&
                  isAttachedArrayBuffer(typedArrayBuffer(c.origin)) &&
                  readObjectColumns(c.nodes, null) !== false &&
                  readObjectColumns(c.landmarks, null) !== false,
                'Scene changed during preparation',
              );
              scratch.length = 0;
              readGeometryColumns(c.ground, 'ground', scratch);
              readGeometryColumns(c.corridors, 'section', scratch);
              readGeometryColumns(c.edges, 'section', scratch);
            }
          } catch {
            throw new RangeError('Scene changed during preparation');
          }
        }
        if (current && current.kind !== 'explicit') {
          throw new Error('Expected a placed scene');
        }
        check(scene === current, 'Scene changed during preparation');
        check(next === current?.snapshot || !borrowed.has(next), 'Scene is already mounted');
        publishScene(current, prepared);
      } finally {
        if (detached && !scene && !graphHost.active) {
          presentation?.flush();
        }
      }
    },
    patchAttribute(id, key, value) {
      const current = editable('patchAttribute');
      const renderer = active();
      return mutate(() => {
        const { patch, reshaped, visualChanged, changes } = current.patch(
          renderer,
          id,
          key,
          value,
          preservePress(current),
        );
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
        }
        if (reshaped.length > 0) {
          highlights!.patch(id, displayed);
        }
        if (visualChanged || changedSummary) {
          invalidate();
        }
        return patch;
      });
    },
    setWorldPack(declaration) {
      const current = editable('setWorldPack');
      const nextWorld = compileWorldPack(declaration);
      const next = prepareScene(
        current.snapshot,
        nextWorld,
        'scene:' + ++generation,
        current.accents,
        current.lod ? { maxInstances: current.lod.budget } : undefined,
      );
      publishScene(current, next, declaration);
    },
    setViewMode(mode) {
      active();
      if (mode === 'isometric' && fit?.bounds) {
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
      }
    },
    setTheme(next, mono = false) {
      active();
      checkTheme(next, mono);
      if (next !== theme || mono !== monochrome) {
        theme = next;
        monochrome = mono;
        invalidate();
      }
    },
    setReducedMotion(value) {
      active();
      checkMotion(value);
      reducedMotion = value;
      applyMotion();
    },
    panBy,
    zoomAt,
    flyTo(pose, durationMs) {
      active();
      camera.flyTo(pose, durationMs);
      fit = null;
      resizeAnchor = null;
    },
    fitBounds(bounds, fitOptions) {
      active();
      const settings = readFitOptions(fitOptions);
      active();
      requestFit(bounds, settings);
    },
    flyToEntity(id, fitOptions) {
      active();
      if (!controller!.getTarget(id)) {
        return false;
      }
      const settings = readFitOptions(fitOptions);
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
      mutate(() => {
        previews!.set(next, attachment!.world, debug);
        previewsDirty = true;
        invalidate();
      });
    },
    setDebug(flags) {
      active();
      const next = copyDebugFlags(flags);
      mutate(() => {
        debug = next;
        highlights?.setDebug(next);
        graphHost.setDebug(next);
        previews!.setDebug(next);
        invalidate();
      });
    },
    getStats() {
      const state = backend?.state ?? 'disposed';
      return Object.freeze({
        ...sample,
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
          flushStateNotification();
        } finally {
          close();
        }
      }
    },
  };

  check(!mounted.has(container), 'Container already has a mounted engine');
  check(snapshot === undefined || !borrowed.has(snapshot), 'Scene is already mounted');
  attachment = { container, surface, canvas, pack: getWorldPackSnapshot(world), world };
  mounted.add(container);
  if (snapshot) {
    borrowed.add(snapshot);
  }
  try {
    backend = createOwnedWebGL2Backend(canvas, { invalidate, onStateChange: notifyState });
    previews = createPreviews(backend);
    registerPack(backend, world);
    if (scene?.kind === 'explicit' && snapshot) {
      highlights = createHighlights(backend, snapshot, world, 'highlight:0', debug, !!scene.lod);
      scene.install(backend);
      highlights.sync(controller.getHighlights());
    }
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
    accessibility = attachControllerAccessibility(
      surface,
      controller,
      presented,
      options.accessibility,
    );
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
        blocked: (x, y, isPending) => previews!.contains(x, y, isPending),
        canResolve,
        canPick,
        shapeRevision: () => shapeRevision,
        resolve(source, xCss, yCss, needsHit, detail) {
          const next = source === 'candidate';
          return pickScene(
            (next && graphHost.pending ? graphHost.pending.binding : scene)!,
            next ? camera : presented,
            xCss,
            yCss,
            next ? detail : directDetail,
            needsHit,
            next ? candidate : regions,
            source === 'pressed' ? pressed : undefined,
          );
        },
      },
    );
    motion.addEventListener('change', applyMotion, { signal: lifecycle.signal });
    applyMotion();
    watchResolution();
    if (graph !== undefined) {
      graphHost.install(graph, options);
    }
  } catch (error) {
    close();
    throw error;
  }
  published = true;
  return engine;
}
