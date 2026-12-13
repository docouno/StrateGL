import { check } from '../guards.js';
import {
  attachRuntimeAccessibility,
  type AccessibilityHandle,
  type AccessibilityOptions,
} from '../interaction/accessibility.js';
import {
  createInteractionControllerWithLifetime,
  subscribeHighlightChanges,
  type ActiveController,
  type InteractionControllerOptions,
} from '../interaction/controller.js';
import { getControllerTargetIndex } from '../interaction/target-index.js';
import { SUMMARY } from '../layout/detail.js';
import { pickScene, type PressGeometry } from '../interaction/pick.js';
import type { AttributePatch } from '../layout/handle.js';
import type { Scalar } from '../layout/model.js';
import type { PyramidVersion } from '../layout/pyramid.js';
import type { Bounds, SceneSnapshot } from '../layout/snapshot.js';
import type { RenderBackendState, RenderFrame } from '../render/backend.js';
import {
  createOwnedWebGL2Backend,
  type OwnedWebGL2Backend,
  type WebGL2Backend,
} from '../render/webgl2.js';
import {
  createViewportCamera,
  MIN_PLAN,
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
  preparePyramidScene,
  checkLodBudget,
  type PyramidBinding,
  type SceneBinding,
  type SnapshotBinding,
} from './scene.js';

import {
  captureSource,
  isSource,
  requestRoot,
  type PyramidScene,
  type PyramidState,
} from './pyramid-source.js';
import { assertPyramidAttached, type SceneData } from './pyramid-view.js';
import { intersects, pyramidMargin } from './visibility.js';

export type { PyramidScene, PyramidState } from './pyramid-source.js';
export type ReducedMotion = 'system' | boolean;

export interface SceneOptions {
  /** Adapt a grid scene recursively within a hard main-view instance limit. */
  readonly lod?: { readonly maxInstances: number };
  readonly containerAccents?: ReadonlyMap<string, string>;
}

interface PyramidSceneOptions {
  readonly lod?: { readonly maxInstances: number };
  readonly containerAccents?: never;
}

type CameraMap = Pick<PyramidVersion, 'source' | 'view'>;

type SceneChange =
  | [scene: SceneSnapshot, options?: SceneOptions]
  | [scene: PyramidScene, options?: PyramidSceneOptions]
  | [scene: null];

export type EngineOptions = (
  | (SceneOptions & { readonly scene: SceneSnapshot })
  | (PyramidSceneOptions & {
      readonly scene: PyramidScene;
      readonly lod: { readonly maxInstances: number };
    })
) & {
  readonly onPyramidStateChange?: (state: PyramidState) => void;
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
  ActiveController,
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
  readonly pyramid: PyramidState | null;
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

export interface Engine {
  readonly interaction: EngineInteraction;
  readonly specimens: readonly AssemblySpecimen[];
  setScene(...args: SceneChange): void;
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
type FrameStats = Omit<
  EngineStats,
  'pyramid' | 'backend' | 'state' | 'error' | 'gpuRenderer' | 'idle'
>;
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

function sourceBudget(options?: SceneOptions, previous?: number): number {
  check(options?.containerAccents === undefined, 'Pyramid scenes do not accept containerAccents');
  const lod = options?.lod;
  const budget = lod === undefined ? previous : lod?.maxInstances;
  checkLodBudget(budget);
  return budget;
}

// A retained method keeps only this slot. Revocation clears its sole
// reference to the controller before the outgoing host can run.
function interactionSlot() {
  let current: ActiveController | null = null;
  function write() {
    check(current !== null, 'No current interaction');
    return current;
  }
  const api: EngineInteraction = {
    get selection() {
      return current?.selection ?? [];
    },
    get hoveredId() {
      return current?.hoveredId ?? null;
    },
    get focusedId() {
      return current?.focusedId ?? null;
    },
    getTarget(id) {
      return current?.getTarget(id) ?? null;
    },
    select(id, mode, source) {
      write().select(id, mode, source);
    },
    clearSelection(source) {
      write().clearSelection(source);
    },
    setHover(id, source) {
      write().setHover(id, source);
    },
    setFocus(id, source) {
      write().setFocus(id, source);
    },
    sync(state) {
      write().sync(state);
    },
    subscribe(listener) {
      return write().subscribe(listener);
    },
  };
  return {
    api,
    set(controller: ActiveController | null) {
      current = controller;
    },
  };
}

function sourceError(error: unknown): Error {
  try {
    return error instanceof Error ? error : new Error(String(error));
  } catch {
    return new Error('Pyramid source failed');
  }
}

export function mount(container: Surface, options: EngineOptions): Engine {
  let view = container?.ownerDocument?.defaultView;
  check(
    view !== null && view !== undefined && container instanceof view.HTMLElement,
    'Expected an HTML mount container',
  );
  check(!mounted.has(container), 'Container already has a mounted engine');
  const initial = options.scene;
  const snapshot = isSource(initial) ? null : initial;
  check(!snapshot || !borrowed.has(snapshot), 'Scene is already mounted');
  let notifyPyramid = options.onPyramidStateChange;
  check(
    notifyPyramid === undefined || typeof notifyPyramid === 'function',
    'Invalid onPyramidStateChange callback',
  );
  const initialInteraction = { ...options.interaction };
  let accessibilityOptions: EngineOptions['accessibility'] = { ...options.accessibility };
  const initialBudget = snapshot ? undefined : sourceBudget(options);
  if (!snapshot) {
    const { selection, defaultSelection, hover, defaultHover } = initialInteraction;
    check(
      (selection === undefined || defaultSelection === undefined) &&
        (hover === undefined || defaultHover === undefined) &&
        [selection, defaultSelection].every(
          (value) => value === undefined || (Array.isArray(value) && !value.length),
        ) &&
        (hover === undefined || hover === null) &&
        (defaultHover === undefined || defaultHover === null),
      'Expected empty initial pyramid interaction',
    );
  }
  // Keep the ownership modes and callbacks, never the previous proposal.
  let resetInteraction: typeof initialInteraction | undefined = {
    ...initialInteraction,
    ...(initialInteraction.selection !== undefined && { selection: [] }),
    ...(initialInteraction.hover !== undefined && { hover: null }),
  };
  delete resetInteraction.defaultSelection;
  delete resetInteraction.defaultHover;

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
    { container: Surface; surface: HTMLElement; canvas: HTMLCanvasElement } | undefined;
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
      }
    },
    now: () => clock.now(),
  });
  let lifetime = 0;
  let pyramid: PyramidState | null = null;
  let request: AbortController | undefined;
  let lastBudget = initialBudget;
  let controller: ActiveController | null = null;
  let interaction = interactionSlot();
  let presentation:
    ReturnType<typeof createInteractionControllerWithLifetime>['presentation'] | undefined;
  let clearListeners: (() => void) | undefined;
  let lodFrame: ReturnType<typeof createLodFrame> | undefined;
  let selection: Selection | undefined;
  let regions: RegionView | undefined;
  let candidate: RegionView | undefined;
  // Interaction options may run host getters. Resolve recipes only after
  // those reads, and keep only the empty control modes for future installs.
  if (snapshot) {
    bindController(snapshot, initialInteraction);
  }
  let world = compileWorldPack(options.worldPack ?? Prisms);
  let scene: SceneBinding | null = snapshot
    ? prepareScene(snapshot, world, 'scene:0', options.containerAccents, options.lod)
    : null;
  let fit: Fit | null = scene ? autoFit(scene.bounds) : null;

  function bindController(data: SceneData, settings: EngineOptions['interaction']) {
    const token = lifetime;
    const binding = createInteractionControllerWithLifetime(
      { ...settings, snapshot: data, invalidate },
      () => !disposed && token === lifetime,
      canPick,
      (id) => input?.recordHover(id),
      () => presentedView() !== null,
    );
    controller = binding.controller;
    if (pyramid?.state !== 'loading') {
      interaction.set(controller);
    }
    presentation = binding.presentation;
    clearListeners = binding.clearListeners;
  }
  if (scene?.overview) {
    presentation!.reset(true);
  }
  if (scene) {
    lastBudget = scene.lod?.budget;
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

  function alive(): void {
    check(!disposed && backend !== null, 'Engine is disposed');
  }

  function active(): { scene: SceneBinding; backend: OwnedWebGL2Backend; token: number } {
    alive();
    check(scene !== null && backend !== null, 'Engine has no active scene');
    return { scene, backend, token: lifetime };
  }

  function invalidate(): void {
    if (
      scene &&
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

  function requestFit(token: number, bounds: Bounds, options: Required<FitOptions>): void {
    const next = { minU: 0, minV: 0, minZ: 0, maxU: 0, maxV: 0, maxHeightZ: 0 };
    readBounds(bounds, next);
    alive();
    if (token !== lifetime) {
      return;
    }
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

  // The fit uses the first confirmed surface and the actual projection of
  // this frame. Only the ground and rendered heights matter. An invisible
  // port may extend the culling envelope far beyond the viewport.
  function prepareOpening({ bounds }: PyramidBinding, now: number): RegionView {
    const ground = { ...bounds, maxHeightZ: 0 };
    const paddingCss = Math.min(8, camera.widthCss / 4, camera.heightCss / 4);
    const margin = pyramidMargin(camera, submission);
    if (cameraMap && intersects(camera, bounds, margin)) {
      const current = prepareCut(now);
      // The selector charges only a cut that would present a visible surface.
      if (current.targets.unsupported || current.targets.slots.length) {
        return current;
      }
    }
    const lift = ISO_HEIGHT * bounds.maxHeightZ * MIN_PLAN;
    const groundOnly = camera.mode === 'isometric' && lift > camera.heightCss - 2 * paddingCss;
    fit = null;
    const { centerU, centerV, zoom } = camera;
    poseBeforeFit = { centerU, centerV, zoom };
    fittingOpening = true;
    try {
      camera.fitBounds(groundOnly ? ground : bounds, { paddingCss, durationMs: 0 });
    } finally {
      fittingOpening = false;
    }
    check(intersects(camera, ground, margin), 'Cannot fit pyramid ground');
    return prepareCut(now);
  }

  function preparePaint(pitch: number) {
    const paint = worldPalette(world, camera.mode, theme, monochrome, pitch);
    submission.background = paint.background;
    submission.palette = paint.palette;
    return paint.style;
  }

  function prepareCut(now: number): RegionView {
    const style = preparePaint(camera.cellPitchCss(1));
    const margin = strokeMarginCss(style, camera, camera.widthCss, camera.heightCss);
    return lodFrame!.prepare(margin, now, reduce, selection, regions);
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
    preparing = true;
    try {
      surfaceSize!.writeBackingSize(dpr, drawingBuffer);
      renderer.resizeDrawingBuffer(drawingBuffer.width, drawingBuffer.height, drawingBuffer);
      const { width: widthPx, height: heightPx } = drawingBuffer;
      if (!widthPx || !heightPx) {
        return;
      }
      const opening = binding.storage === 'pyramid' && pyramid?.state === 'loading';
      let animated = camera.advance(now);
      if (binding.storage === 'pyramid') {
        try {
          assertPyramidAttached(binding.snapshot);
        } catch (error) {
          failSource(error);
          return;
        }
      }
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
        lodFrame ??= createLodFrame(
          binding.lod,
          getControllerTargetIndex(controller!)!,
          renderer,
          submission,
          camera,
          highlights!,
          presentation!,
        );
        if (opening) {
          try {
            candidate = prepareOpening(binding, now);
            if (poseBeforeFit) {
              animated = false;
            }
          } catch (error) {
            failSource(error);
            return;
          }
        } else {
          candidate = prepareCut(now);
        }
        if (
          opening &&
          (!candidate.targets.slots.length ||
            candidate.targets.unsupported ||
            !lodFrame.selection.cost)
        ) {
          failSource(
            new Error('Cannot present a complete pyramid root'),
            lodFrame.selection.requiredInstances,
          );
          return;
        }
        visible = candidate.visibleInstances;
        detail = 'coarse';
      } else {
        check(binding.storage === 'snapshot', 'Missing pyramid LOD');
        const pitch = camera.cellPitchCss(1);
        frustum.marginCss = strokeMarginCss(preparePaint(pitch), camera, widthPx, heightPx);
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
        highlights!.apply(updates);
        if (scene !== binding || renderer.state !== 'ready' || renderer.contextLost) {
          return;
        }
      }
      let expected: number | undefined;
      if (candidate) {
        const rows = lodFrame!.append(candidate, drawIds);
        if (rows === null || scene !== binding) {
          return;
        }
        expected = rows;
      } else {
        check(binding.storage === 'snapshot', 'Missing pyramid view');
        let draws = binding.append(chunks, camera.mode, detail, drawIds);
        for (const index of chunks) {
          draws = highlights!.append(index, camera.mode, detail, drawIds, draws);
        }
        drawIds.length = draws;
      }
      const prepMs = clock.now() - prepStart;
      const blend = lodFrame?.blend;
      if (
        scene !== binding ||
        disposed ||
        !renderer.draw(submission, blend) ||
        scene !== binding ||
        renderer.state !== 'ready' ||
        renderer.contextLost
      ) {
        continuous = false;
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
      const committedInput = input!;
      committedInput.commit();
      const { canvas } = attachment!;
      if (canvas.style.visibility) {
        canvas.style.visibility = '';
      }
      if (opening) {
        poseBeforeFit = undefined;
        pyramid = Object.freeze({ state: 'ready', error: null });
        const { source, view } = binding.snapshot.part.ref.version;
        cameraMap = { source, view };
        interaction.set(controller);
      }
      if (animated || lodFrame?.transitioning) {
        invalidate();
      }
      try {
        presentation!.flush();
        if (opening && scene === binding && presentedView()) {
          notifyPyramid?.(pyramid!);
        }
        if (scene === binding && presentedView()) {
          onFrame?.(sample.frameId);
        }
      } finally {
        // A local pack change can keep a tap on the displayed footprint.
        // A different installation has a separate input queue.
        if (input === committedInput && presentedView()) {
          committedInput.flush();
        }
      }
    } finally {
      // The fit belongs to the candidate until its first successful draw.
      if (poseBeforeFit && scene === binding) {
        camera.flyTo(poseBeforeFit, 0);
        poseBeforeFit = undefined;
      }
      candidate = undefined;
      preparing = false;
      continuous = frameQueued;
      if (stagedHighlights && scene === binding) {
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
    previous: SnapshotBinding,
    next: SnapshotBinding,
    changingPack: boolean,
  ): void {
    const namespace = 'highlight:' + generation;
    const { backend: renderer } = active();
    const nextHighlights = createHighlights(
      renderer,
      next.snapshot,
      next.world,
      namespace,
      debug,
      !!next.lod,
    );
    check(scene === previous, 'Scene changed during preparation');
    const replacingSnapshot = previous.snapshot !== next.snapshot;
    const replacingRegions = !!previous.lod !== !!next.lod;
    check(!replacingSnapshot || !borrowed.has(next.snapshot), 'Scene is already mounted');
    mutate(() => {
      if (replacingSnapshot) {
        borrowed.add(next.snapshot);
        borrowed.delete(previous.snapshot);
      }
      scene = next;
      world = next.world;
      lastBudget = next.lod?.budget;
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
      highlights = nextHighlights;
      renderer.batchSceneChunks(() => {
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
      if (!replacingSnapshot) {
        highlights.sync(controller!.getHighlights());
      }
      if (replacingSnapshot || replacingRegions) {
        controller!.setScene(next.snapshot);
      }
    });
  }

  function setPyramidState(state: PyramidState): void {
    pyramid = Object.freeze(state);
    notifyPyramid?.(pyramid);
  }

  function revoke(next?: CameraMap): number {
    const id = ++lifetime;
    const pending = request;
    request = undefined;
    const previous = scene;
    scene = null;
    pyramid = null;
    interaction.set(null);
    if (!next || next.source !== cameraMap?.source || next.view !== cameraMap.view) {
      cameraMap = undefined;
    }
    controller = null;
    presentation = undefined;
    // Cover a still-composited canvas before any observer, including abort.
    attachment!.canvas.style.visibility = 'hidden';
    shown = false;
    shownShape = -1;
    directDetail = 'full';
    lodFrame = undefined;
    regions = selection = candidate = undefined;
    pressed = undefined;
    fit = resizeAnchor = null;
    camera.flyTo(poseBeforeFit ?? camera, 0);
    poseBeforeFit = undefined;
    stopFrames();
    Object.assign(sample, {
      detail: 'empty',
      detailTransition: null,
      submittedInstances: 0,
      visibleInstances: 0,
      requiredInstances: null,
      deferredExpansions: 0,
      frameAtMs: null,
      frameTimeMs: null,
      cpuFramePrepMs: null,
      attributeUploadBytes: 0,
      chunkUploads: 0,
      previewChunkUploads: 0,
    });
    chunks.length = drawIds.length = 0;
    delete submission.views;
    unsubscribe?.();
    unsubscribe = undefined;
    clearListeners?.();
    clearListeners = undefined;
    accessibility?.dispose();
    accessibility = undefined;
    input?.dispose();
    input = undefined;
    if (previous?.storage === 'snapshot') {
      borrowed.delete(previous.snapshot);
    }
    const renderer = backend!;
    mutate(() => {
      renderer.batchSceneChunks(() => {
        highlights?.dispose();
        highlights = undefined;
        previews?.clear();
        previews?.resetCommitted();
        previous?.release(renderer);
      });
    });
    pending?.abort();
    if (!disposed && id === lifetime) {
      interaction = interactionSlot();
    }
    return id;
  }

  function failSource(error: unknown, required: number | null = null) {
    // A failed attempt can be retried on the same map. Explicit revocation
    // and changes of source or view still discard the camera association.
    const id = revoke(cameraMap);
    if (disposed || id !== lifetime) {
      return;
    }
    // A rejection reason can reenter setScene even during conversion.
    const reason = sourceError(error);
    if (!disposed && id === lifetime) {
      sample.requiredInstances = required;
      setPyramidState({ state: 'error', error: reason });
    }
  }

  function install(binding: SceneBinding): void {
    scene = binding;
    bindController(binding.snapshot, resetInteraction);
    if (binding.overview) {
      presentation!.reset(true);
    }
    mutate(() => {
      connect(binding);
      if (binding.storage === 'snapshot') {
        fit = autoFit(binding.bounds);
        if (confirmSurfaceSize()) {
          applyFit();
        }
      }
      invalidate();
    });
  }

  function openSource(next: PyramidScene, budget: number): void {
    const before = lifetime;
    const current = scene;
    let captured;
    try {
      captured = captureSource(next);
    } catch (error) {
      if (!disposed && before === lifetime && scene === current) {
        failSource(error);
      }
      return;
    }
    if (disposed || before !== lifetime || scene !== current) {
      return;
    }
    const token = revoke(captured.ref.version);
    if (disposed || token !== lifetime) {
      return;
    }
    lastBudget = budget;
    const operation = new view!.AbortController();
    request = operation;
    try {
      setPyramidState({ state: 'loading', error: null });
    } finally {
      // A throwing observer must not strand the current operation. If it
      // installed a different map, requestRoot sees the aborted signal.
      requestRoot(captured, operation.signal, {
        install(part) {
          if (disposed || token !== lifetime) {
            return;
          }
          const binding = preparePyramidScene(part, world, 'scene:' + ++generation, {
            maxInstances: budget,
          });
          if (!disposed && token === lifetime) {
            install(binding);
          }
        },
        fail(error) {
          if (!disposed && token === lifetime) {
            failSource(error);
          }
        },
      });
    }
  }

  function connect(binding: SceneBinding) {
    const renderer = backend!;
    const owner = controller!;
    highlights = createHighlights(
      renderer,
      binding.snapshot,
      world,
      'highlight:' + generation,
      debug,
      !!binding.lod,
    );
    binding.install(renderer);
    highlights.sync(owner.getHighlights());
    unsubscribe = subscribeHighlightChanges(owner, (changes) =>
      mutate(() => {
        if (changes) {
          highlights?.apply(changes);
        } else {
          highlights?.sync(controller!.getHighlights());
        }
      }),
    );
    const { surface } = attachment!;
    const keys = createSurfaceKeys(() => presentedView() !== null);
    accessibility = attachRuntimeAccessibility(
      surface,
      {
        ...accessibilityOptions,
        controller: owner,
        camera: presented,
      },
      keys,
    );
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
        controller: owner,
        size: surfaceSize!.readSize,
        scale: surfaceSize!.readInputScale,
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
      keys,
    );
  }

  function close(): void {
    if (disposed) {
      return;
    }
    disposed = true;
    lifetime++;
    interaction.set(null);
    notifyPyramid = undefined;
    cameraMap = undefined;
    resetInteraction = undefined;
    accessibilityOptions = undefined;
    pyramid = null;
    const pending = request;
    request = undefined;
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
    highlights = undefined;
    if (scene) {
      if (scene.storage === 'snapshot') {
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
    pending?.abort();
    renderer?.dispose();
  }

  let terminalError: Error | null = null;
  const engine: Engine = {
    get interaction() {
      return interaction.api;
    },
    get specimens() {
      return disposed ? [] : world.specimens;
    },
    setScene(...[next, sceneOptions]: SceneChange) {
      alive();
      if (next === null) {
        revoke();
        return;
      }
      const token = lifetime;
      const current = scene;
      if (isSource(next)) {
        const budget = sourceBudget(sceneOptions, lastBudget);
        if (!disposed && lifetime === token && scene === current) {
          openSource(next, budget);
        }
        return;
      }
      if (
        current?.storage === 'snapshot' &&
        next === current.snapshot &&
        sceneOptions === undefined &&
        !current.overview &&
        !current.accents.size
      ) {
        return;
      }
      check(next === current?.snapshot || !borrowed.has(next), 'Scene is already mounted');
      const prepared = prepareScene(
        next,
        world,
        'scene:' + ++generation,
        sceneOptions?.containerAccents,
        sceneOptions?.lod,
      );
      if (disposed || token !== lifetime) {
        return;
      }
      if (current?.storage === 'snapshot') {
        publishScene(current, prepared, false);
        return;
      }
      const id = revoke();
      if (disposed || id !== lifetime) {
        return;
      }
      check(!borrowed.has(next), 'Scene is already mounted');
      borrowed.add(next);
      lastBudget = prepared.lod?.budget;
      install(prepared);
    },
    patchAttribute(id, key, value) {
      const { scene: current, backend: renderer } = active();
      check(current.storage === 'snapshot', 'Pyramid scenes are immutable');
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
        if (reshaped.length > 0) {
          highlights!.patch(id);
        }
        if (visualChanged || changedSummary) {
          invalidate();
        }
        return patch;
      });
    },
    setWorldPack(pack) {
      const { scene: current } = active();
      check(current.storage === 'snapshot', 'Pyramid scenes require a matching WorldPack');
      const world = compileWorldPack(pack);
      publishScene(
        current,
        prepareScene(
          current.snapshot,
          world,
          'scene:' + ++generation,
          current.accents,
          current.lod ? { maxInstances: current.lod.budget } : undefined,
        ),
        true,
      );
    },
    setViewMode(mode) {
      alive();
      if (mode === 'isometric' && fit?.bounds) {
        validateIsometricFitBounds(fit.bounds);
      }
      const previousMode = camera.mode;
      camera.setViewMode(mode);
      if (camera.mode !== previousMode) {
        lodFrame?.reset();
        resizeAnchor = null;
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
      const { centerU, centerV, zoom } = pose;
      alive();
      if (token !== lifetime) {
        return;
      }
      camera.flyTo({ centerU, centerV, zoom }, durationMs);
      fit = null;
      resizeAnchor = null;
    },
    fitBounds(bounds, options) {
      const { token } = active();
      requestFit(token, bounds, readFitOptions(options));
    },
    flyToEntity(id, options) {
      alive();
      const token = lifetime;
      if (!interaction.api.getTarget(id)) {
        return false;
      }
      const settings = readFitOptions(options);
      alive();
      // A local edit can move the same target. A new installation owns
      // different targets even when their IDs are identical.
      if (token !== lifetime || !scene) {
        return false;
      }
      const target = interaction.api.getTarget(id);
      if (!target) {
        return false;
      }
      requestFit(token, target.bounds, settings);
      return true;
    },
    project(u, v, z, out) {
      return camera.project(u, v, z, out);
    },
    setPreviews(views) {
      const { token } = active();
      const next = copySpecimenPreviews(views);
      alive();
      if (token !== lifetime) {
        return;
      }
      mutate(() => {
        previews!.set(next, world, debug);
        previewsDirty = true;
        invalidate();
      });
    },
    setDebug(flags) {
      const { token } = active();
      const next = copyDebugFlags(flags);
      alive();
      if (token !== lifetime) {
        return;
      }
      mutate(() => {
        highlights!.setDebug(next);
        previews!.setDebug(next);
        debug = next;
        invalidate();
      });
    },
    getStats() {
      const state = backend?.state ?? 'disposed';
      return Object.freeze({
        ...sample,
        pyramid,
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
  check(!snapshot || !borrowed.has(snapshot), 'Scene is already mounted');
  attachment = { container, surface, canvas };
  mounted.add(container);
  if (snapshot) {
    borrowed.add(snapshot);
  }
  try {
    backend = createOwnedWebGL2Backend(canvas, { invalidate, onStateChange: notifyState });
    previews = createPreviews(backend);
    registerPack(backend, world);
    container.append(surface);
    surfaceSize = observeRuntimeSurface(surface, view, lifecycle.signal, resize);
    if (scene) {
      connect(scene);
    }
    motion.addEventListener('change', applyMotion, { signal: lifecycle.signal });
    applyMotion();
    watchResolution();
    published = true;
    if (isSource(initial)) {
      openSource(initial, initialBudget!);
    }
  } catch (error) {
    close();
    throw error;
  }
  return engine;
}
