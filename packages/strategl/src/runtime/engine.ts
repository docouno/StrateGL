import { afterRead, check, errorMessage, type ReadSignal } from '../guards.js';
import {
  attachControllerAccessibility,
  type AccessibilityHandle,
  type AccessibilityOptions,
} from '../interaction/accessibility.js';
import {
  createInteractionControllerWithLifetime,
  subscribeHighlightChanges,
  type InteractionController,
  type InteractionControllerOptions,
} from '../interaction/controller.js';
import type { GraphSource, GraphState } from '../progressive/source.js';
import type { GraphDelivery, CompleteDelivery } from '../progressive/delivery.js';
import { Opening } from '../progressive/open.js';
import { runSteps } from '../progressive/steps.js';
import {
  buildOverviewTargets,
  buildGraphTargets,
  buildTargetIndex,
  getControllerTargetIndex,
  type TargetIndex,
} from '../interaction/target-index.js';
import { SUMMARY } from '../layout/detail.js';
import { pickScene, type PressGeometry } from '../interaction/pick.js';
import type { AttributePatch } from '../layout/handle.js';
import type { Scalar } from '../layout/model.js';
import type { Bounds, SceneSnapshot } from '../layout/snapshot.js';
import type { ValidatedTargetData } from '../layout/validate-snapshot.js';
import { readRow } from '../layout/validation.js';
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
import { captureWorldPack } from '../world/capture.js';
import { compileWorldPack, getFastSilhouetteResolver } from '../world/compile.js';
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
import { createHighlights, RETIRED_HIGHLIGHTS } from './highlights.js';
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
  copyAccents,
  prepareGraphScene,
  prepareScene,
  type ResidentBinding,
  type SceneBinding,
} from './scene.js';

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
  setGraph(source: GraphSource, options: GraphOptions): void;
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

interface GraphSettings {
  readonly lod: { maxInstances: number };
  readonly accents: Map<string, string>;
}

// Copy display options under the same ownership checks as the input. Frame
// callbacks retain only these settings, never the caller's mount options.
function readGraphOptions(
  options: GraphOptions,
  settings: GraphSettings,
  input: GraphSource['input'],
  guard: ReadSignal,
): void {
  const lod = afterRead(options?.lod, guard);
  const maxInstances = afterRead(lod?.maxInstances, guard);
  check(Number.isSafeInteger(maxInstances) && maxInstances > 0, 'Invalid graph instance budget');
  settings.lod.maxInstances = maxInstances;
  const colors = afterRead(options.containerAccents, guard);
  check(colors !== null, 'Invalid container accents');
  if (colors === undefined) {
    return;
  }
  const { accents } = settings;
  copyAccents(colors, accents, guard);
  if (accents.size) {
    const missing = new Set(accents.keys());
    const containers = afterRead(input.containers, guard);
    const count = afterRead(containers.length, guard);
    for (let i = 0; i < count && missing.size; i++) {
      const row = readRow(containers, i, 'containers', guard);
      missing.delete(afterRead(row.id, guard));
    }
    check(!missing.size, 'Invalid container accent');
  }
}

export function mount(container: Surface, options: EngineOptions): Engine {
  let view = container?.ownerDocument?.defaultView;
  check(
    view !== null && view !== undefined && container instanceof view.HTMLElement,
    'Expected an HTML mount container',
  );
  check(!mounted.has(container), 'Container already has a mounted engine');
  const { scene: snapshot, graph } = options;
  check((snapshot === undefined) !== (graph === undefined), 'Expected exactly one scene or graph');
  let onGraphState = options.onGraphState;
  check(onGraphState === undefined || typeof onGraphState === 'function', 'Invalid graph observer');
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
  let graphRevision = 0;
  let revocation = 0;
  let pressed: PressGeometry | undefined;
  let debug: DebugFlags = {};
  let dpr = view.devicePixelRatio || 1;
  let frameQueued = false;
  let preparing = false;
  let interactionRevision = 0;
  let continuous = false;
  let reduce = false;
  let shapeRevision = 0;
  let sceneEdits = 0;
  let shownShape = -1;
  let shown = false;
  let directDetail: AssemblyDetail = 'full';
  let mutationDepth = 0;
  let stateNotification: RenderBackendState | undefined;
  let graphFailure: (() => void) | undefined;
  let loop = createFrameLoop(frame, clock);
  const mode = options.viewMode;
  const camera = createViewportCamera({
    ...(mode === undefined ? {} : { mode }),
    invalidate,
    now: () => clock.now(),
  });
  const interactionBinding = createInteractionControllerWithLifetime(
    { interaction: options.interaction, snapshot: snapshot ?? null, invalidate },
    () => !disposed,
    canPick,
    (id) => input?.recordHover(id),
    () => presentedView() !== null,
  );
  // Reading interaction options can mount, edit and release the candidate.
  // Resolve its recipes and summaries only after those reads finish.
  const pack = captureWorldPack(options.worldPack ?? Prisms);
  const world = compileWorldPack(pack);
  let scene: SceneBinding | null =
    snapshot === undefined
      ? null
      : prepareScene(snapshot, world, 'scene:0', options.containerAccents, options.lod);
  let opening: Opening | undefined;
  let waitingUploads: Partial<Record<GraphDelivery['phase'], () => void>> | undefined;
  let graphNotification: (() => void) | undefined;
  let pending:
    | {
        readonly binding: SceneBinding;
        readonly targets: TargetIndex;
        readonly highlights: ReturnType<typeof createHighlights>;
        readonly result: CompleteDelivery | undefined;
      }
    | undefined;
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

  function editable(): ResidentBinding {
    installationBackend();
    check(!opening && scene?.snapshot !== undefined, 'Expected a placed scene');
    return scene;
  }

  function invalidate(): void {
    if (
      (pending || scene) &&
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
      // These only post tasks. Each task checks readiness again before uploading.
      const uploads = waitingUploads;
      waitingUploads = undefined;
      uploads?.overview?.();
      uploads?.complete?.();
    } else {
      discardPresentation();
      stopFrames();
    }
    if (opening && state !== 'ready') {
      attachment!.canvas.style.visibility = 'hidden';
    }
    if (!published) {
      return;
    }
    // Withdraw access immediately. An outer teardown may still own a worker,
    // so wait for it to finish before invoking either set of observers.
    mutate(() => {
      stateNotification = state;
      if (opening && state === 'failed') {
        const failed = opening;
        if (releaseScene(failed)) {
          graphFailure = failed.ended('failed', 'Render backend failed');
        }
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
    const announce = graphFailure;
    graphFailure = undefined;
    try {
      announce?.();
    } finally {
      flushBackendState();
    }
  }

  function flushBackendState(): void {
    if (stateNotification !== undefined) {
      const state = stateNotification;
      stateNotification = undefined;
      // A placed scene can fail on its first draw or during restoration.
      // A graph replacement may already have cleared the targets. Either
      // way the empty selection must reach subscribers even if a callback throws.
      if (state === 'failed' && !opening && scene) {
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
      if (!fit.automatic || !opening || scene) {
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

  function currentCameraCommand(revision: number): boolean {
    active();
    return graphRevision === revision;
  }

  // A getter can replace the graph and release the rest of the argument.
  // Read only the fields of the engine-owned destination, in order.
  function copyCameraFields<T extends CameraPose | Bounds>(source: T, out: Mutable<T>): boolean {
    const revision = graphRevision;
    for (const key in out) {
      if (Object.hasOwn(out, key)) {
        out[key] = source[key];
        if (!currentCameraCommand(revision)) {
          return false;
        }
      }
    }
    return true;
  }

  function readFitOptions(options: FitOptions = {}): Required<FitOptions> | null {
    const revision = graphRevision;
    const paddingCss = options.paddingCss ?? 0;
    if (!currentCameraCommand(revision)) {
      return null;
    }
    nonnegative(paddingCss, 'paddingCss');
    const durationMs = options.durationMs ?? 240;
    return currentCameraCommand(revision)
      ? { paddingCss, durationMs: nonnegative(durationMs, 'durationMs') }
      : null;
  }

  function requestFit(bounds: Bounds, options: Required<FitOptions>): boolean {
    const next = { minU: 0, minV: 0, minZ: 0, maxU: 0, maxV: 0, maxHeightZ: 0 };
    if (bounds !== null && typeof bounds === 'object') {
      if (!copyCameraFields(bounds, next)) {
        return false;
      }
      bounds = next;
    }
    readBounds(bounds, next);
    if (camera.mode === 'isometric') {
      validateIsometricFitBounds(next);
    }
    resizeAnchor = null;
    fit = { bounds: next, options, automatic: false };
    if (confirmSurfaceSize()) {
      applyFit();
    }
    return true;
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
      if (opening) {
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
    const replacement = pending;
    const binding = replacement?.binding ?? scene;
    const overlay = replacement?.highlights ?? highlights;
    const owner = opening;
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
    interactionRevision = presentation!.revision;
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
        if (!ownsFrame(owner, binding)) {
          return;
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
        candidate = preparedLod.prepare(
          margin,
          now,
          reduce,
          replacement ? undefined : selection,
          replacement ? undefined : regions,
        );
        visible = candidate.visibleInstances;
        detail = 'coarse';
      } else {
        frustum.marginCss = strokeMarginCss(paint.style, camera, widthPx, heightPx);
        check(binding.index !== undefined, 'Missing resident index');
        queryFrustumChunks(binding.index, camera, frustum);
        visible = binding.countVisible(camera, chunks, frustum.marginCss);
        detail = chooseDetail(directDetail, visible, pitch);
      }
      if (!ownsFrame(owner, binding)) {
        return;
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
      // Both the pick and its interaction descriptors can read an explicit
      // scene whose getters replace the source or dispose the engine.
      if (!ownsFrame(owner, binding)) {
        return;
      }
      const updates = presentation!.prepare(candidate?.targets, hover);
      if (!ownsFrame(owner, binding)) {
        return;
      }
      if (updates) {
        stagedHighlights = true;
        overlay!.apply(updates);
        if (!ownsFrame(owner, binding) || renderer.contextLost) {
          return;
        }
      }
      let expected: number | undefined;
      if (candidate) {
        const rows = preparedLod!.append(candidate, drawIds, frameInputsCurrent);
        if (rows === null || !ownsFrame(owner, binding)) {
          return;
        }
        expected = rows;
      } else {
        check(binding.snapshot !== undefined, 'Missing resident scene');
        let draws = binding.append(chunks, camera.mode, detail, drawIds);
        for (const index of chunks) {
          draws = highlights!.append(index, camera.mode, detail, drawIds, draws);
        }
        drawIds.length = draws;
      }
      const prepMs = clock.now() - prepStart;
      if (!ownsFrame(owner, binding)) {
        return;
      }
      const blend = preparedLod?.blend;
      if (!renderer.draw(submission, blend)) {
        continuous = false;
        return;
      }

      if (!ownsFrame(owner, binding) || renderer.contextLost) {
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
        pending = undefined;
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
        // Keep the notification across context loss until this binding is
        // visible. A new installation always clears it with the old scene.
        graphNotification = owner!.published(replacement.result);
        renderer.batchSceneChunks(() => {
          oldHighlights?.dispose();
          previous?.release(renderer);
        });
      }
      if (owner !== opening || scene !== binding || !presentedView()) {
        return;
      }
      input!.commit();
      if (owner !== opening || scene !== binding || !presentedView()) {
        return;
      }
      attachment!.canvas.style.visibility = '';
      if (animated || lodFrame?.transitioning) {
        invalidate();
      }
      // All of these observe a committed frame. A throwing observer must not
      // suppress the ready notification or leave other consumers waiting.
      let failure: { error: unknown } | undefined;
      try {
        presentation!.flush();
      } catch (error) {
        failure = { error };
      }
      if (graphNotification && scene === binding && owner === opening && presentedView()) {
        const announce = graphNotification;
        graphNotification = undefined;
        try {
          announce();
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
      if (error === RETIRED_HIGHLIGHTS) {
        return;
      }
      if (!replacement || pending !== replacement || opening !== owner) {
        throw error;
      }
      owner!.fail(errorMessage(error, 'Frame preparation failed', owner!.work.signal));
    } finally {
      if (replacement && replacement === pending) {
        presentation?.discard();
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

  function frameInputsCurrent(): boolean {
    // A getter can change camera, geometry or input while pricing or
    // assembling a frame. Even a hidden controlled ID can change the
    // proposed view without scheduling a repaint of the current one.
    if (frameQueued) {
      return false;
    }
    if (presentation?.revision !== interactionRevision) {
      invalidate();
      return false;
    }
    return true;
  }

  function ownsFrame(owner: Opening | undefined, binding: SceneBinding): boolean {
    return (
      owner === opening &&
      (pending?.binding ?? scene) === binding &&
      backend?.state === 'ready' &&
      frameInputsCurrent()
    );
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

  function dropPending(): void {
    const next = pending;
    pending = undefined;
    if (next && backend) {
      presentation?.discard();
      const renderer = backend;
      renderer.batchSceneChunks(() => {
        next.highlights.dispose();
        next.binding.release(renderer);
      });
    }
  }

  function clearGraph(
    previous: Opening | undefined,
    next?: Opening,
    nextFit: Fit | null = null,
  ): boolean {
    // Replacing or revoking a graph withdraws its counts. A terminal backend
    // failure releases the same resources but keeps the last successful sample.
    sample.detail = 'empty';
    sample.detailTransition = null;
    sample.submittedInstances = sample.visibleInstances = sample.deferredExpansions = 0;
    sample.requiredInstances = null;
    return releaseScene(previous, next, nextFit);
  }

  function releaseScene(
    previous: Opening | undefined,
    next?: Opening,
    nextFit: Fit | null = null,
  ): boolean {
    attachment!.canvas.style.visibility = 'hidden';
    const revision = ++generation;
    // Cancel camera commands still reading host arguments, even if a getter
    // switches from a placed scene to a graph and back to the same snapshot.
    graphRevision++;
    graphNotification = undefined;
    waitingUploads = undefined;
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
    // A GL error releasing either binding must never expose the other one.
    // Both the scene and its interaction catalog are already detached.
    mutate(() => {
      try {
        renderer?.batchSceneChunks(() => {
          dropPending();
          overlay?.dispose();
          former?.release(renderer);
        });
      } finally {
        // A custom terminate() can synchronously install another scene.
        previous?.stop();
      }
    });
    return generation === revision && !disposed;
  }

  function setGraph(source: GraphSource, options: GraphOptions): void {
    installationBackend();
    const before = generation;
    const revoked = revocation;
    function checkSource(): void {
      check(
        !disposed && generation === before && revocation === revoked,
        'Source changed during preparation',
      );
    }
    const settings = { lod: { maxInstances: 0 }, accents: new Map<string, string>() };
    const job = new Opening(source, {
      pack: attachment!.pack,
      silhouette: getFastSilhouetteResolver(attachment!.world)!,
      assertCurrent: checkSource,
      prepare: readGraphOptions.bind(null, options, settings),
      state: (event) => {
        if (opening === job && !disposed) {
          onGraphState?.(event);
        }
      },
      receive: (delivery, validated) => {
        if (opening === job && !job.work.signal.aborted) {
          stageDelivery(job, delivery, settings, validated);
        }
      },
      discard: () => {
        if (opening === job) {
          waitingUploads = undefined;
          dropPending();
        }
      },
      mutate,
    });
    checkSource();
    installationBackend();
    const previous = opening;
    opening = job;
    if (!clearGraph(previous, job, autoFit(null))) {
      return;
    }
    // Allow mount to return its handle before any host callback or factory.
    queueMicrotask(() => {
      if (opening === job && !disposed) {
        job.start();
      }
    });
    presentation!.flush();
  }

  function stageDelivery(
    job: Opening,
    delivery: GraphDelivery,
    { accents, lod }: GraphSettings,
    validated?: ValidatedTargetData,
  ): void {
    const renderer = active();
    const id = ++generation;
    const { signal } = job.work;
    const fail = (error: unknown) =>
      job.fail(errorMessage(error, 'Graph preparation failed', signal));
    // Prepare descriptors concurrently with shader compilation. Registering
    // them early would make backend startup replay every page in one task.
    const wait = (resume: () => void) => {
      (waitingUploads ??= {})[delivery.phase] = resume;
    };
    runSteps(
      prepareGraphScene(delivery, attachment!.world, 'scene:' + id, accents, lod, renderer, () => {
        const { state } = renderer;
        return state === 'pending' ||
          state === 'lost' ||
          (state === 'ready' && renderer.contextLost)
          ? wait
          : undefined;
      }),
      (binding) => {
        // A tiny final delivery may overtake an overview that is still uploading.
        if (opening !== job || signal.aborted || pending?.result || scene?.snapshot) {
          renderer.batchSceneChunks(() => binding.release(renderer));
          return;
        }
        try {
          const targets =
            delivery.phase === 'complete'
              ? buildGraphTargets(delivery.snapshot, validated)
              : buildOverviewTargets(delivery);
          const overlay = createHighlights(
            renderer,
            targets.snapshot,
            binding.world,
            'highlight:' + id,
            debug,
            true,
          );
          dropPending();
          if (signal.aborted || opening !== job) {
            renderer.batchSceneChunks(() => binding.release(renderer));
            return;
          }
          pending = {
            binding,
            targets,
            highlights: overlay,
            result: delivery.phase === 'complete' ? delivery : undefined,
          };
          if (fit?.automatic && !fit.bounds) {
            fit = autoFit(binding.bounds);
            if (confirmSurfaceSize()) {
              applyFit();
            }
          }
          invalidate();
        } catch (error) {
          if (pending?.binding !== binding) {
            renderer.batchSceneChunks(() => binding.release(renderer));
          }
          fail(error);
        }
      },
      fail,
      signal,
    );
  }

  function publishScene(
    previous: ResidentBinding | null,
    next: ResidentBinding,
    declaration?: WorldPack,
  ): void {
    const revision = generation;
    const renderer = installationBackend();
    const current = () => scene === next && renderer.state !== 'failed';
    const replacingSnapshot = previous?.snapshot !== next.snapshot;
    const replacingRegions = !!previous?.lod !== !!next.lod;
    const owner: ReadSignal = {
      throwIfAborted() {
        check(
          !disposed && generation === revision && scene === previous && !opening,
          'Scene changed during preparation',
        );
      },
    };
    // Both the target index and the overlay read caller-owned records. A
    // getter can replace the source even if the engine is still blank.
    const targets = replacingSnapshot ? buildTargetIndex(next.snapshot, owner) : undefined;
    owner.throwIfAborted();
    const initialDebug = debug;
    const nextHighlights = createHighlights(
      renderer,
      next.snapshot,
      next.world,
      'highlight:' + revision,
      initialDebug,
      !!next.lod,
      owner,
    );
    owner.throwIfAborted();
    next.checkPrepared();
    installationBackend();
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
        attachment!.pack = declaration;
        attachment!.world = next.world;
        preservePress(previous!);
        // Ordinary plan footprints are independent of recipes. A summary
        // can change its promoted ID even when every footprint stays flat.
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
        presentation!.reset(!!next.overview);
        if (replacingSnapshot) {
          fit = fit?.automatic ? autoFit(next.bounds) : null;
        }
      }
      highlights?.dispose();
      // A fragment getter can change the flags before this layer is live.
      if (debug !== initialDebug) {
        nextHighlights.setDebug(debug);
      }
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
      // The state notification retires a failed installation at the end of
      // this mutation. Never expose its targets to interaction subscribers.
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
        // A detail change keeps the same target index. Its contour reads
        // can retire that index, so never reinstall it after syncing.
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
    const previous = opening;
    opening = undefined;
    onGraphState = undefined;
    graphNotification = undefined;
    waitingUploads = undefined;
    pending = undefined;
    pressed = undefined;
    loop.dispose();
    frameQueued = false;
    deferredSurfaceFrame = false;
    // A default AbortError can retain the interrupted observer's graph on its stack.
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
    terminalError = renderer?.error ?? null;
    backend = null;
    previous?.stop();
    try {
      renderer?.dispose();
    } finally {
      // An explicit scene getter may still be preparing a contour on this stack.
      overlay?.dispose();
    }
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
      return attachment?.world.specimens ?? [];
    },
    setGraph,
    revokeGraph() {
      active();
      const previous = opening;
      if (!previous) {
        // Cancel a setGraph reading host data without superseding a revoke
        // that is already stopping its worker and still owes a notification.
        revocation++;
        return;
      }
      opening = undefined;
      mutate(() => {
        if (clearGraph(previous)) {
          try {
            onGraphState?.({ stage: 'revoked', installation: previous.installation });
          } finally {
            if (!opening) {
              presentation?.flush();
            }
          }
        }
      });
    },
    setScene(next, sceneOptions) {
      installationBackend();
      const previous = opening;
      const current = previous ? null : scene;
      const before = generation;
      if (
        next === current?.snapshot &&
        sceneOptions === undefined &&
        !current.overview &&
        !current.accents.size
      ) {
        return;
      }
      check(next === current?.snapshot || !borrowed.has(next), 'Scene is already mounted');
      const owner: ReadSignal = {
        throwIfAborted() {
          check(
            !disposed && before === generation && opening === previous,
            'Scene changed during preparation',
          );
        },
      };
      const prepared = prepareScene(
        next,
        attachment!.world,
        'scene:' + (before + 1),
        afterRead(sceneOptions?.containerAccents, owner),
        afterRead(sceneOptions?.lod, owner),
        owner,
      );
      const renderer = installationBackend();
      generation++;
      if (previous) {
        opening = undefined;
        if (
          !clearGraph(previous, undefined, fit?.automatic ? autoFit(null) : null) ||
          renderer.state === 'failed'
        ) {
          return;
        }
      }
      if (current && current.snapshot === undefined) {
        throw new Error('Expected a placed scene');
      }
      try {
        publishScene(current, prepared);
      } finally {
        // A terminated worker can edit the candidate before publication.
        // If publication fails, observers still need the empty selection.
        if (previous && !scene && !opening) {
          presentation?.flush();
        }
      }
    },
    patchAttribute(id, key, value) {
      const current = editable();
      const renderer = active();
      return mutate(() => {
        // A getter can remount the same snapshot or change a competing
        // peak on this binding while its replacement is being resolved.
        const before = sceneEdits;
        const owner: ReadSignal = {
          throwIfAborted() {
            check(
              scene === current && !disposed && sceneEdits === before,
              'Scene changed during preparation',
            );
          },
        };
        const { patch, reshaped, visualChanged, changes } = current.patch(
          renderer,
          id,
          key,
          value,
          preservePress(current),
          owner,
        );
        if (patch) {
          sceneEdits++;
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
    setWorldPack(value) {
      const current = editable();
      const owner: ReadSignal = {
        throwIfAborted() {
          check(scene === current, 'Scene changed during preparation');
        },
      };
      const declaration = captureWorldPack(value, owner);
      const nextWorld = compileWorldPack(declaration);
      const next = prepareScene(
        current.snapshot,
        nextWorld,
        'scene:' + ++generation,
        current.accents,
        current.lod ? { maxInstances: current.lod.budget } : undefined,
        owner,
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
        if (opening && !scene && fit?.automatic && fit.bounds && confirmSurfaceSize()) {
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
      const next = { centerU: 0, centerV: 0, zoom: 0 };
      if (!copyCameraFields(pose, next)) {
        return;
      }
      camera.flyTo(next, durationMs);
      fit = null;
      resizeAnchor = null;
    },
    fitBounds(bounds, options) {
      active();
      const settings = readFitOptions(options);
      if (settings) {
        requestFit(bounds, settings);
      }
    },
    flyToEntity(id, options) {
      active();
      if (!controller!.getTarget(id)) {
        return false;
      }
      const settings = readFitOptions(options);
      if (!settings) {
        return false;
      }
      const target = controller!.getTarget(id);
      return target !== null && requestFit(target.bounds, settings);
    },
    project(u, v, z, out) {
      return camera.project(u, v, z, out);
    },
    setPreviews(views) {
      active();
      const next = copySpecimenPreviews(views);
      active();
      mutate(() => {
        previews!.set(next, attachment!.world, debug);
        previewsDirty = true;
        invalidate();
      });
    },
    setDebug(flags) {
      active();
      const next = copyDebugFlags(flags);
      active();
      mutate(() => {
        // Reading ports can install a new scene or change the flags again.
        debug = next;
        highlights?.setDebug(next);
        if (disposed || debug !== next) {
          return;
        }
        pending?.highlights.setDebug(next);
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
  check(snapshot === undefined || !borrowed.has(snapshot), 'Scene is already mounted');
  if (scene?.snapshot) {
    scene.checkPrepared();
  }
  attachment = { container, surface, canvas, pack, world };
  mounted.add(container);
  if (snapshot) {
    borrowed.add(snapshot);
  }
  try {
    backend = createOwnedWebGL2Backend(canvas, { invalidate, onStateChange: notifyState });
    previews = createPreviews(backend);
    registerPack(backend, world);
    if (scene && snapshot) {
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
        blocked: (x, y, pending) => previews!.contains(x, y, pending),
        canResolve,
        canPick,
        shapeRevision: () => shapeRevision,
        resolve(source, xCss, yCss, signal, needsHit, detail) {
          const next = source === 'candidate';
          return pickScene(
            (next && pending ? pending.binding : scene)!,
            next ? camera : presented,
            xCss,
            yCss,
            next ? detail : directDetail,
            needsHit,
            next ? candidate : regions,
            source === 'pressed' ? pressed : undefined,
            signal,
          );
        },
      },
    );
    motion.addEventListener('change', applyMotion, { signal: lifecycle.signal });
    applyMotion();
    watchResolution();
    if (graph !== undefined) {
      setGraph(graph, options);
    }
  } catch (error) {
    close();
    throw error;
  }
  published = true;
  return engine;
}
