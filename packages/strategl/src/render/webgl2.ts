import type { LodTransition } from './lod-pass.js';
import type { LabelBatches } from './label-batch.js';
import { check } from '../guards.js';
import type {
  RenderBackend,
  RenderBackendState,
  RenderChunk,
  RenderFrame,
  RenderOverlay,
  RenderRect,
  RenderView,
  ResourceId,
} from './backend.js';
import {
  type AtlasData,
  type ChunkData,
  type TemplateData,
  applyInstancePatches,
  checkColor,
  checkLines,
  checkRevision,
  chunkBounds,
  forkPatchedMaterials,
  prepareAtlas,
  prepareTemplate,
  readChunk,
  readFrame,
  readRect,
  readInstancePatches,
  readPolylines,
  validateChunk,
  validateInstancePatches,
} from './descriptors.js';
import { WebGLRenderer, type DetailBlend } from './webgl-renderer.js';
import { WebGL2Error } from './webgl-resources.js';
import { canPrepare, openContext, type PendingSurface } from './webgl-surface.js';

export type { DetailBlend };

type Canvas = typeof globalThis extends { HTMLCanvasElement: { prototype: infer E } } ? E : never;
type GpuUpdate = (active: WebGLRenderer) => void;

export interface WebGL2Backend extends RenderBackend {
  readonly error: WebGL2Error | null;
  readonly gpuRenderer: string | null;
  /** Uploads accumulated through the last successful draw. */
  readonly chunkUploads: number;
  readonly previewChunkUploads: number;
  readonly attributeUploadBytes: number;
}

export interface OwnedWebGL2Backend extends WebGL2Backend {
  readonly contextLost: boolean;
  hasBindings(): boolean;
  didEnterResolve(): boolean;
  interruptDraw(): void;
  /** Main view only, committed with the last successful draw. */
  readonly submittedInstances: number;
  draw(
    frame: RenderFrame,
    blend?: DetailBlend,
    labels?: LabelBatches,
    canSubmit?: () => boolean,
  ): boolean;
  /** Visit exactly the pages in this submission for CPU occlusion tests. */
  visitPages(
    ids: readonly ResourceId[],
    visit: (source: RenderChunk, overlay: RenderOverlay | undefined) => void,
  ): void;
  /** Price a resident chunk with its overlay before submitting the frame. */
  instanceCount(id: ResourceId, frame: RenderFrame): number;
  batchSceneChunks(update: () => void, onlyIfMutated?: boolean): void;
  /** Bind all pages before the first WebGL call. Publish only the latest
   * replacement catalog after the outer upload succeeds. */
  commitSceneChunks(
    update: () => void,
    onlyIfMutated?: boolean,
    publish?: (online: boolean) => void,
  ): void;
  /** Drop every scene registration, including pages still being prepared. */
  clearSceneChunks(): void;
  /** Install a fresh engine-owned registration after the complete scene passed preflight. */
  installSceneChunk(id: ResourceId, chunk: ChunkData, overlay?: RenderOverlay): void;
  resizeDrawingBuffer(
    widthPx: number,
    heightPx: number,
    out: { width: number; height: number },
  ): boolean;
}

export interface WebGL2BackendOptions {
  readonly invalidate?: () => void;
  readonly onStateChange?: (state: RenderBackendState) => void;
}

interface OwnedBackendOptions extends WebGL2BackendOptions {
  readonly initialSize?: { width: number; height: number };
  readonly deferTarget?: boolean;
  readonly deferReady?: boolean;
  /** Drop obsolete registrations before replaying the scene into a fresh context. */
  readonly beforeSceneUpload?: () => void;
}

export function createWebGL2Backend(
  canvas: Canvas,
  options: WebGL2BackendOptions = {},
): WebGL2Backend {
  return createBackend(canvas, options, false).backend;
}

/** @experimental Transitions operate on opaque volumes in a single view. */
export interface ExperimentalLodBackend extends WebGL2Backend {
  drawTransition(frame: RenderFrame, transition: LodTransition): boolean;
}

export function createExperimentalLodBackend(
  canvas: Canvas,
  options: WebGL2BackendOptions = {},
): ExperimentalLodBackend {
  const { backend, drawTransition } = createBackend(canvas, options, false, true);
  return Object.assign(backend, { drawTransition });
}

export function createOwnedWebGL2Backend(
  canvas: Canvas,
  options: OwnedBackendOptions,
  pending?: PendingSurface,
): OwnedWebGL2Backend {
  const { backend, scene } = createBackend(canvas, options, true, false, pending);
  return Object.assign(backend, scene);
}

type RegisteredChunk = ChunkData & { readonly preview: boolean; view?: number };

function checkRect(rect: RenderRect): void {
  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    !Number.isFinite(rect.x + rect.width) ||
    !Number.isFinite(rect.y + rect.height) ||
    rect.width < 0 ||
    rect.height < 0
  ) {
    throw new RangeError('Invalid subview rectangle');
  }
}

function rendererName(gl: WebGL2RenderingContext): string | null {
  try {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    const name: unknown = info && gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
    return typeof name === 'string' ? name : null;
  } catch {
    return null;
  }
}

function createBackend(
  canvas: Canvas,
  options: OwnedBackendOptions,
  ownsContext: boolean,
  experimentalLod = false,
  pending?: PendingSurface,
) {
  const size = ownsContext ? options.initialSize : undefined;
  const sizeKnown = canPrepare(size);
  const context = pending?.context ?? openContext(canvas, ownsContext, size);
  pending?.assertLive();
  let state: RenderBackendState = context.isContextLost() ? 'lost' : 'pending';
  let error: WebGL2Error | null = null;
  let gpuRenderer: string | null = null;
  let renderer: WebGLRenderer | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let viewNumber = 0;
  let batchingSceneChunks = false;
  let batchedGpuOps = false;
  let offlineCommitDepth = 0;
  let bindingOwner: WebGLRenderer | null = null;
  let deferred: GpuUpdate[] | undefined;
  let pendingPublish: { readonly fn: (online: boolean) => void } | undefined;
  let latestPublish: { readonly fn: (online: boolean) => void } | undefined;
  let epoch = 0;
  let atlas: AtlasData | null = null;
  let retainedRevision = 0;
  let pendingChunkUploads = 0;
  let pendingPreviewUploads = 0;
  let chunkUploads = 0;
  let previewChunkUploads = 0;
  let attributeUploadBytes = 0;
  let submittedInstances = 0;
  let enteredResolve = false;
  let maxWidth = 0;
  let maxHeight = 0;
  const templates = new Map<ResourceId, TemplateData>();
  const chunks = new Map<ResourceId, RegisteredChunk>();
  const overlays = new Map<ResourceId, RenderOverlay>();

  function transition(next: RenderBackendState): void {
    if (next === state || (next !== 'disposed' && !canUpdate())) {
      return;
    }
    // Retire the generation before cleanup can call back into the backend.
    // A nested disposal also supersedes the notification in progress.
    state = next;
    if (next === 'disposed') {
      canvas.removeEventListener('webglcontextlost', onLost);
      canvas.removeEventListener('webglcontextrestored', onRestored);
    }
    if (next === 'lost' || next === 'failed' || next === 'disposed') {
      releaseRenderer();
      if (next !== 'lost') {
        clearDescriptors();
      }
      if (next === 'disposed' && !bindingOwner) {
        releaseContext();
      }
    }
    if (state === next) {
      options.onStateChange?.(next);
    }
  }

  function cancelPoll(): void {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function releaseRenderer(): void {
    epoch++;
    cancelPoll();
    const active = renderer;
    renderer = null;
    gpuRenderer = null;
    pendingChunkUploads = pendingPreviewUploads = 0;
    if (active && bindingOwner === active) {
      active.interruptDraw();
    } else {
      active?.dispose();
    }
  }

  function releaseContext(): void {
    if (ownsContext && !context.isContextLost()) {
      context.getExtension('WEBGL_lose_context')?.loseContext();
    }
  }

  function deliverPublish(
    publish: { readonly fn: (online: boolean) => void },
    active?: WebGLRenderer,
  ): void {
    const current = active ?? renderer;
    const online =
      state === 'ready' &&
      current !== null &&
      !context.isContextLost() &&
      state === 'ready' &&
      renderer === current;
    if (canUpdate() && latestPublish === publish) {
      latestPublish = undefined;
      publish.fn(online);
    }
  }

  function releaseBindings(active: WebGLRenderer, suppressPublish = false): void {
    // Lazy batches release bindings between writes. A scene installed by
    // one of those writes still belongs to the enclosing batch and final check.
    const flush = !batchingSceneChunks;
    const publish = flush && !suppressPublish ? pendingPublish : undefined;
    if (flush) {
      pendingPublish = undefined;
      if (suppressPublish) {
        latestPublish = undefined;
      }
    }
    deferred = undefined;
    bindingOwner = null;
    // Disposal can detach a generation while its VAO is still being set up.
    if (renderer !== active) {
      active.dispose();
      if (state === 'disposed') {
        releaseContext();
      }
    }
    // A replacement made during loss or replay is still CPU-only.
    // Its controller publishes on ready, after replay has relinquished GL.
    if (publish) {
      deliverPublish(publish, active);
    }
  }

  function uploadChunk(
    active: WebGLRenderer,
    id: ResourceId,
    source: RenderChunk,
    preview: boolean,
    isCurrent: () => boolean,
  ): void {
    if (active.setChunk(id, source, isCurrent)) {
      if (preview) {
        pendingPreviewUploads++;
      } else {
        pendingChunkUploads++;
      }
    }
  }

  function clearDescriptors(): void {
    retainedRevision++;
    pendingPublish = undefined;
    latestPublish = undefined;
    chunks.clear();
    overlays.clear();
    templates.clear();
    atlas = null;
  }

  function fail(cause: unknown): void {
    const token = epoch;
    if (!canUpdate() || context.isContextLost()) {
      return;
    }
    // Keep diagnostics after disposal without retaining the interrupted
    // upload's generator and scene through a lazily captured stack.
    const failure =
      cause instanceof WebGL2Error
        ? new WebGL2Error(cause.code, cause.message, cause.program)
        : new WebGL2Error('GPU_RESOURCE_FAILED', String(cause));
    failure.stack = failure.toString();
    if (token === epoch) {
      error = failure;
      transition('failed');
    }
  }

  // During restoration only the CPU descriptors are live. A host may
  // revoke or replace them synchronously inside an upload. Reconcile
  // just the differences before publishing this renderer generation.
  function syncRetained(
    generation: WebGLRenderer,
    current: () => boolean,
    prepareSurface: boolean,
  ): boolean {
    let uploadedAtlas: AtlasData | null | undefined = null;
    const uploadedTemplates = new Map<ResourceId, TemplateData | null>();
    const uploadedChunks = new Map<ResourceId, RegisteredChunk | null>();
    const uploadedOverlays = new Map<ResourceId, RenderOverlay | null>();
    sync: while (current()) {
      const revision = retainedRevision;
      const stillSyncing = () => current() && retainedRevision === revision;
      for (const id of uploadedOverlays.keys()) {
        if (!overlays.has(id)) {
          generation.setOverlay(id, null);
          uploadedOverlays.delete(id);
        }
      }
      // Release dependent meshes before their atlas or templates change.
      for (const [id, chunk] of uploadedChunks) {
        if (chunks.get(id) !== chunk) {
          generation.setChunk(id, null);
          uploadedChunks.delete(id);
        }
      }
      for (const id of uploadedTemplates.keys()) {
        if (!templates.has(id)) {
          generation.setTemplate(id, null);
          uploadedTemplates.delete(id);
        }
      }
      if (!stillSyncing()) {
        continue;
      }
      if (uploadedAtlas !== atlas) {
        const target: AtlasData | null = atlas;
        generation.setAtlas(target, stillSyncing);
        if (!stillSyncing()) {
          uploadedAtlas = undefined;
          continue;
        }
        uploadedAtlas = target;
      }
      for (const [id, template] of templates) {
        if (uploadedTemplates.get(id) === template) {
          continue;
        }
        generation.setTemplate(id, template, stillSyncing);
        if (!stillSyncing()) {
          uploadedTemplates.set(id, null);
          continue sync;
        }
        uploadedTemplates.set(id, template);
      }
      for (const [id, chunk] of chunks) {
        if (uploadedChunks.get(id) === chunk) {
          continue;
        }
        uploadChunk(generation, id, chunk.source, chunk.preview, stillSyncing);
        if (!stillSyncing()) {
          uploadedChunks.set(id, null);
          continue sync;
        }
        uploadedChunks.set(id, chunk);
      }
      for (const [id, overlay] of overlays) {
        if (uploadedOverlays.get(id) === overlay) {
          continue;
        }
        generation.setOverlay(id, overlay, stillSyncing);
        if (!stillSyncing()) {
          // Interruption can happen on unbind, after the mesh was installed.
          // Keep the slot in the removal pass even if the CPU entry is gone.
          uploadedOverlays.set(id, null);
          continue sync;
        }
        uploadedOverlays.set(id, overlay);
      }
      if (!stillSyncing()) {
        continue;
      }
      generation.resources.check('Upload retained scene chunks');
      if (stillSyncing()) {
        const name = rendererName(context);
        if (prepareSurface && stillSyncing()) {
          prepareSurface = false;
          generation.prepareSurfaceDraws();
        }
        if (stillSyncing()) {
          gpuRenderer = name;
          return true;
        }
      }
    }
    return false;
  }

  function start(freshOwnedContext: boolean, prepared?: PendingSurface): void {
    if (state !== 'pending') {
      return;
    }
    const token = ++epoch;
    if (context.isContextLost() || token !== epoch) {
      return;
    }
    let generation: WebGLRenderer;
    let completionEnum: number | undefined;
    const prepare = freshOwnedContext && sizeKnown;
    const beforeLink = prepared !== undefined || (prepare && !options.deferTarget);
    try {
      // Only a handoff or restoration can leave earlier errors to drain.
      // On a fresh canvas this query can stall before the first shader command.
      while (!freshOwnedContext && context.getError() !== context.NO_ERROR) {
        if (context.isContextLost()) {
          return;
        }
      }
      completionEnum = context.getExtension('KHR_parallel_shader_compile')?.COMPLETION_STATUS_KHR;
      if (token !== epoch) {
        return;
      }
      generation =
        prepared?.take() ?? new WebGLRenderer(context, ownsContext, experimentalLod, beforeLink);
      if (token !== epoch) {
        generation.dispose();
        return;
      }
      renderer = generation;
    } catch (cause) {
      if (token !== epoch) {
        return;
      }
      // Keep factory callbacks asynchronous even when allocation fails.
      pollTimer = setTimeout(() => {
        if (token !== epoch) {
          return;
        }
        pollTimer = null;
        if (state === 'pending') {
          fail(cause);
        }
      }, 0);
      return;
    }

    let pollDelay = 1;
    // A context query itself can retire the generation. Check ownership last.
    const current = () => !context.isContextLost() && renderer === generation;
    function waitForPrograms(): void {
      if (token !== epoch || !current()) {
        return;
      }
      pollTimer = null;
      bindingOwner = generation;
      let synced = false;
      try {
        const complete = generation.poll(completionEnum);
        if (renderer !== generation) {
          return;
        }
        if (!complete) {
          pollTimer = setTimeout(waitForPrograms, pollDelay);
          pollDelay = Math.min(prepare ? 4 : 16, pollDelay * 2);
          return;
        }
        generation.finish(prepare && !beforeLink);
        if (ownsContext && renderer === generation) {
          const viewport: Int32Array = context.getParameter(
            context.MAX_VIEWPORT_DIMS,
          ) as Int32Array;
          const texture = context.getParameter(context.MAX_TEXTURE_SIZE) as number;
          const depth = context.getParameter(context.MAX_RENDERBUFFER_SIZE) as number;
          maxWidth = Math.min(viewport[0]!, texture, depth);
          maxHeight = Math.min(viewport[1]!, texture, depth);
          if (renderer === generation) {
            options.beforeSceneUpload?.();
          }
        }
        if (!syncRetained(generation, current, prepared !== undefined)) {
          return;
        }
        synced = true;
      } catch (cause) {
        fail(cause);
        return;
      } finally {
        releaseBindings(generation, synced);
      }
      try {
        transition('ready');
      } finally {
        if (token === epoch && current()) {
          options.invalidate?.();
        }
      }
    }

    // Let an async caller receive its engine before a ready callback.
    if (beforeLink && !options.deferReady) {
      queueMicrotask(waitForPrograms);
    } else {
      pollTimer = setTimeout(waitForPrograms, 0);
    }
  }

  function onLost(event: Event): void {
    if (state === 'disposed' || state === 'failed') {
      return;
    }
    event.preventDefault();
    transition('lost');
  }

  function onRestored(): void {
    if (!context.isContextLost() && state === 'lost') {
      try {
        transition('pending');
      } finally {
        start(false);
      }
    }
  }

  function canUpdate(): boolean {
    return state !== 'disposed' && state !== 'failed';
  }

  // A host can replace the scene inside a GL call. Descriptors change
  // immediately, but the current upload or draw still owns the bindings.
  // Drain nested writes in order before returning to the outer caller.
  function flushGpu(active: WebGLRenderer): void {
    while (deferred) {
      const queue = deferred;
      deferred = undefined;
      for (const apply of queue) {
        if (context.isContextLost() || renderer !== active || state !== 'ready') {
          return;
        }
        apply(active);
      }
    }
  }

  function updateGpu(apply: GpuUpdate, chunkOperation?: string): void {
    const active = renderer;
    if (state === 'ready' && active) {
      const operation = batchingSceneChunks ? undefined : chunkOperation;
      if (batchingSceneChunks) {
        batchedGpuOps = true;
      }
      if (bindingOwner) {
        active.interruptDraw();
        (deferred ??= []).push(apply);
        if (operation) {
          deferred.push((target) => target.resources.check(operation));
        }
        return;
      }
      bindingOwner = active;
      try {
        if (context.isContextLost() || renderer !== active) {
          return;
        }
        apply(active);
        if (operation && !context.isContextLost() && renderer === active && state === 'ready') {
          active.resources.check(operation);
        }
        flushGpu(active);
      } catch (cause) {
        fail(cause);
      } finally {
        releaseBindings(active);
      }
    }
  }

  function checkView(
    view: RenderView,
    ids = view.chunks,
    highlights?: readonly ResourceId[],
  ): void {
    checkColor(view.background);
    if (view.palette) {
      const { accent, field, outline, contact, hairline } = view.palette;
      checkColor(accent);
      checkColor(field);
      checkColor(outline);
      checkColor(contact);
      if (hairline !== null) {
        checkColor(hairline);
      }
    }
    viewNumber++;
    checkIds(ids);
    if (highlights) {
      checkIds(highlights);
    }
  }

  function checkIds(ids: readonly ResourceId[]): void {
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      const chunk = chunks.get(id);
      if (!chunk || chunk.view === viewNumber) {
        throw new RangeError(`Unknown or duplicate view chunk: ${id}`);
      }
      chunk.view = viewNumber;
    }
  }

  canvas.addEventListener('webglcontextlost', onLost);
  canvas.addEventListener('webglcontextrestored', onRestored);
  start(ownsContext, pending);

  function batchSceneChunks(update: () => void, onlyIfMutated = false): void {
    if (batchingSceneChunks || state !== 'ready') {
      if (batchingSceneChunks && !onlyIfMutated) {
        batchedGpuOps = true;
      }
      update();
      return;
    }
    // WebGL retains errors until read. Check the synchronous replacement
    // before notifying observers, without a round trip for each chunk,
    // and allow per-frame lazy batches to skip gl.getError() when no GPU mutations occurred.
    batchingSceneChunks = true;
    batchedGpuOps = false;
    let failed = false;
    let primary: unknown;
    try {
      update();
    } catch (error) {
      failed = true;
      primary = error;
    }
    try {
      const checkNeeded = batchedGpuOps;
      batchingSceneChunks = false;
      batchedGpuOps = false;
      if (!onlyIfMutated || checkNeeded) {
        updateGpu((active) => active.resources.check('Replace scene chunks'));
      }
      if (!bindingOwner && offlineCommitDepth === 0 && pendingPublish) {
        const publish = pendingPublish;
        pendingPublish = undefined;
        deliverPublish(publish);
      }
    } catch (error) {
      if (!failed) {
        throw error;
      }
    }
    if (failed) {
      throw primary;
    }
  }

  function commitSceneChunks(
    update: () => void,
    onlyIfMutated = false,
    publish?: (online: boolean) => void,
  ): void {
    const active = renderer;
    const previousPublish = pendingPublish;
    const previousLatest = latestPublish;
    const entry = publish && canUpdate() ? { fn: publish } : undefined;
    if (entry) {
      pendingPublish = entry;
      latestPublish = entry;
    }
    if (bindingOwner || state !== 'ready' || !active) {
      const trackOffline = !bindingOwner;
      const flushOffline = trackOffline && !batchingSceneChunks;
      if (trackOffline) {
        offlineCommitDepth++;
      }
      let failed = false;
      let primary: unknown;
      try {
        batchSceneChunks(update, onlyIfMutated);
      } catch (error) {
        failed = true;
        primary = error;
        if (entry && pendingPublish === entry) {
          pendingPublish = previousPublish;
        }
        if (entry && latestPublish === entry) {
          latestPublish = previousLatest;
        }
      } finally {
        if (trackOffline) {
          offlineCommitDepth--;
        }
      }
      if (
        flushOffline &&
        offlineCommitDepth === 0 &&
        !bindingOwner &&
        !batchingSceneChunks &&
        pendingPublish
      ) {
        const flush = pendingPublish;
        pendingPublish = undefined;
        try {
          deliverPublish(flush);
        } catch (error) {
          if (!failed) {
            throw error;
          }
        }
      }
      if (failed) {
        throw primary;
      }
      return;
    }
    // Even a context query can synchronously install another scene. Give
    // nested edits the complete set of pages, templates and overlays. Their
    // writes join the same queue behind the edit they observed.
    bindingOwner = active;
    let failed = false;
    let primary: unknown;
    try {
      batchSceneChunks(update, onlyIfMutated);
    } catch (error) {
      failed = true;
      primary = error;
      if (entry && pendingPublish === entry) {
        pendingPublish = previousPublish;
      }
      if (entry && latestPublish === entry) {
        latestPublish = previousLatest;
      }
    }
    try {
      try {
        let forceCheck = batchingSceneChunks && !onlyIfMutated;
        flushGpu(active);
        while (
          batchingSceneChunks &&
          (forceCheck || batchedGpuOps) &&
          state === 'ready' &&
          renderer === active
        ) {
          forceCheck = false;
          batchedGpuOps = false;
          if (context.isContextLost() || renderer !== active || state !== 'ready') {
            break;
          }
          active.resources.check('Replace scene chunks');
          flushGpu(active);
        }
      } catch (cause) {
        fail(cause);
      } finally {
        releaseBindings(active);
      }
    } catch (error) {
      if (!failed) {
        throw error;
      }
    }
    if (failed) {
      throw primary;
    }
  }

  function storeChunk(id: ResourceId, chunk: RegisteredChunk): void {
    retainedRevision++;
    chunks.set(id, chunk);
    // Keep this write's material IDs, but borrow its geometry only until
    // release. The host can immediately reuse both the ID and the revision.
    const { source, preview } = chunk;
    updateGpu(
      (active) => uploadChunk(active, id, source, preview, () => chunks.get(id) === chunk),
      'Update render chunk',
    );
  }

  function clearSceneChunks(): void {
    for (const [id, chunk] of chunks) {
      if (!chunk.preview) {
        backend.setChunk(id, null);
      }
    }
  }

  function storeOverlay(id: ResourceId, overlay: RenderOverlay): void {
    retainedRevision++;
    overlays.set(id, overlay);
    updateGpu((active) => {
      if (overlays.get(id) === overlay) {
        active.setOverlay(
          id,
          overlay,
          () => !context.isContextLost() && renderer === active && overlays.get(id) === overlay,
        );
      }
    }, 'Update render overlay');
  }

  function installSceneChunk(id: ResourceId, data: ChunkData, overlay?: RenderOverlay): void {
    if (!canUpdate()) {
      return;
    }
    const chunk = { ...data, preview: false };
    storeChunk(id, chunk);
    if (overlay && chunks.get(id) === chunk) {
      storeOverlay(id, overlay);
    }
  }

  const visitPages: OwnedWebGL2Backend['visitPages'] = (ids, visit) => {
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      visit(chunks.get(id)!.source, overlays.get(id));
    }
  };

  const scene = {
    hasBindings() {
      return bindingOwner !== null || offlineCommitDepth > 0;
    },
    didEnterResolve() {
      return enteredResolve;
    },
    interruptDraw() {
      if (bindingOwner && bindingOwner === renderer) {
        bindingOwner.interruptDraw();
      }
    },
    batchSceneChunks,
    commitSceneChunks,
    clearSceneChunks,
    installSceneChunk,
    visitPages,
  };
  type Backend = Omit<OwnedWebGL2Backend, keyof typeof scene>;
  const backend: Backend = {
    get contextLost() {
      return context.isContextLost();
    },
    get submittedInstances() {
      return submittedInstances;
    },
    instanceCount(id, frame) {
      // Pricing uses CPU metadata. Check the context at frame boundaries, never per page.
      return state === 'ready' && renderer ? renderer.instanceCount(id, frame.palette) : 0;
    },
    resizeDrawingBuffer(widthPx, heightPx, out) {
      const width = Math.min(maxWidth, widthPx);
      const height = Math.min(maxHeight, heightPx);
      let resized = false;
      if (canvas.width !== width) {
        canvas.width = width;
        resized = true;
      }
      if (canvas.height !== height) {
        canvas.height = height;
        resized = true;
      }
      out.width = context.drawingBufferWidth;
      out.height = context.drawingBufferHeight;
      return resized;
    },
    get state() {
      return state;
    },
    get error() {
      return error;
    },
    get gpuRenderer() {
      return gpuRenderer;
    },
    get chunkUploads() {
      return chunkUploads;
    },
    get previewChunkUploads() {
      return previewChunkUploads;
    },
    get attributeUploadBytes() {
      return attributeUploadBytes;
    },

    setTemplate(id, source) {
      if (!canUpdate()) {
        return;
      }
      const template = source && prepareTemplate(source);
      if (!canUpdate()) {
        return;
      }
      const bounds = new Map<ChunkData, ChunkData['bounds']>();
      if (templates.has(id)) {
        for (const chunk of chunks.values()) {
          if (chunk.source.volumes?.some((batch) => batch.template === id)) {
            if (!template) {
              throw new RangeError(`Template is still in use: ${id}`);
            }
            bounds.set(chunk, chunkBounds(chunk.source, templates, { id, template }));
          }
        }
      }
      if (template) {
        templates.set(id, template);
      } else if (!templates.delete(id)) {
        return;
      }
      retainedRevision++;
      for (const [chunk, value] of bounds) {
        chunk.bounds = value;
      }
      updateGpu(
        (active) => active.setTemplate(id, template, () => templates.get(id) === template),
        'Update volume template',
      );
    },

    setMaterialAtlas(source) {
      if (!canUpdate()) {
        return;
      }
      const next = source && prepareAtlas(source);
      if (!canUpdate()) {
        return;
      }
      for (const chunk of chunks.values()) {
        for (const { material } of chunk.source.volumes ?? []) {
          if (typeof material === 'string') {
            if (!next?.uvRegions.has(material)) {
              throw new RangeError(`Material is still in use: ${material}`);
            }
          } else {
            for (const id of material) {
              if (!next?.uvRegions.has(id)) {
                throw new RangeError(`Material is still in use: ${id}`);
              }
            }
          }
        }
      }
      retainedRevision++;
      atlas = next;
      updateGpu((active) => active.setAtlas(next, () => atlas === next), 'Upload material atlas');
    },

    setChunk(id, source, registration) {
      if (!canUpdate()) {
        return;
      }
      if (!source) {
        if (chunks.delete(id)) {
          retainedRevision++;
          const hadOverlay = overlays.delete(id);
          updateGpu((active) => {
            if (hadOverlay) {
              active.setOverlay(id, null);
            }
            active.setChunk(id, null);
          }, 'Remove render chunk');
        }
        return;
      }
      const { geometryRevision } = source;
      const preview = registration?.preview;
      if (!canUpdate()) {
        return;
      }
      checkRevision(geometryRevision);
      check(preview === undefined || typeof preview === 'boolean', 'Invalid preview flag');
      if (chunks.get(id)?.source.geometryRevision === geometryRevision) {
        return;
      }
      const prepared = readChunk(source, geometryRevision);
      const previous = chunks.get(id);
      if (!canUpdate() || previous?.source.geometryRevision === geometryRevision) {
        return;
      }
      const chunk = {
        source: prepared,
        bounds: validateChunk(prepared, templates, atlas),
        preview: preview ?? previous?.preview ?? false,
      };
      storeChunk(id, chunk);
    },

    patchInstances(id, updates) {
      if (!canUpdate()) {
        return;
      }
      const ranges = readInstancePatches(updates);
      if (!canUpdate() || ranges.length === 0) {
        return;
      }
      const owner = chunks.get(id);
      if (!owner) {
        throw new RangeError(`Unknown instance chunk: ${id}`);
      }
      validateInstancePatches(owner.source, ranges, templates, atlas);
      const source = bindingOwner ? forkPatchedMaterials(owner.source, ranges) : owner.source;
      applyInstancePatches(source, ranges);
      retainedRevision++;
      if (state === 'pending') {
        // Replay may already have consumed the old instance data.
        chunks.set(id, { ...owner, source });
      } else {
        // A patch keeps the registration alive for earlier queued writes.
        owner.source = source;
      }
      updateGpu(
        (active) => active.patchInstances(id, source, ranges),
        'Update retained instance ranges',
      );
    },

    setOverlay(id, overlay) {
      if (!canUpdate()) {
        return;
      }
      if (!overlay) {
        if (overlays.delete(id)) {
          retainedRevision++;
          updateGpu((active) => active.setOverlay(id, null), 'Remove render overlay');
        }
        return;
      }
      const { revision, dynamic } = overlay;
      checkRevision(revision);
      check(dynamic === undefined || typeof dynamic === 'boolean', 'Invalid overlay usage');
      const polylines = readPolylines(overlay.polylines);
      checkLines(polylines);
      if (!canUpdate()) {
        return;
      }
      if (!chunks.has(id)) {
        throw new RangeError(`Unknown overlay chunk: ${id}`);
      }
      if (revision === overlays.get(id)?.revision) {
        return;
      }
      const data = { revision, polylines, ...(dynamic === undefined ? {} : { dynamic }) };
      storeOverlay(id, data);
    },

    draw(input, blend, labels, canSubmit) {
      return ownsContext ? submit(input, undefined, blend, labels, canSubmit) : submit(input);
    },

    dispose() {
      transition('disposed');
    },
  };
  function submit(
    input: RenderFrame,
    transition?: LodTransition,
    blend?: DetailBlend,
    labels?: LabelBatches,
    canSubmit?: () => boolean,
  ): boolean {
    enteredResolve = false;
    if (bindingOwner || state !== 'ready' || !renderer || context.isContextLost()) {
      return false;
    }
    // The engine supplies its own reusable frame. Standalone callers can
    // execute callbacks while their frame and view properties are read.
    const frame = ownsContext ? input : readFrame(input);
    const active = renderer;
    if (state !== 'ready' || !active || context.isContextLost()) {
      return false;
    }
    const { widthPx, heightPx, camera } = frame;
    if (!widthPx || !heightPx || !camera.widthCss || !camera.heightCss) {
      return false;
    }
    const matches =
      widthPx === context.drawingBufferWidth && heightPx === context.drawingBufferHeight;
    // The host can withdraw both sides of a blend during a context query.
    if (renderer !== active || (canSubmit && !canSubmit())) {
      return false;
    }
    if (!matches) {
      throw new RangeError('Frame pixel dimensions must match the canvas drawing buffer');
    }
    checkView(frame, frame.chunks, blend?.active === 'a' ? blend.highlights : undefined);
    if (blend) {
      check(blend.weightB > 0 && blend.weightB < 1, 'Expected an interior detail weight');
      checkView(frame, blend.chunksB, blend.active === 'b' ? blend.highlights : undefined);
    }
    if (transition) {
      if (
        frame.views?.length ||
        !Number.isFinite(transition.progress) ||
        transition.progress < 0 ||
        transition.progress > 1 ||
        (transition.method !== 'bayer' && transition.method !== 'composite')
      ) {
        throw new RangeError('Invalid LOD transition');
      }
      if (transition.clipCss) {
        checkRect(transition.clipCss);
      }
      checkView(frame, transition.next);
    }
    const views = frame.views;
    if (views) {
      for (let i = 0; i < views.length; i++) {
        const view = views[i]!;
        checkRect(view.rectCss);
        if (view.clipCss) {
          checkRect(view.clipCss);
        }
        checkView(view);
      }
    }
    bindingOwner = active;
    try {
      const submitted = active.draw(frame, chunks, transition, blend, labels);
      // Only a frame the engine can publish ends the upload interval.
      if (
        submitted === undefined ||
        context.isContextLost() ||
        (canSubmit && !canSubmit()) ||
        renderer !== active ||
        deferred
      ) {
        flushGpu(active);
        return false;
      }
      submittedInstances = submitted;
      chunkUploads = pendingChunkUploads;
      previewChunkUploads = pendingPreviewUploads;
      attributeUploadBytes = active.attributeUploadBytes;
      pendingChunkUploads = pendingPreviewUploads = active.attributeUploadBytes = 0;
      return true;
    } catch (cause) {
      fail(cause);
      return false;
    } finally {
      enteredResolve = active.enteredResolve;
      releaseBindings(active);
    }
  }

  function drawTransition(frame: RenderFrame, transition: LodTransition): boolean {
    const { next, method, progress, clipCss } = transition;
    return submit(frame, {
      next: [...next],
      method,
      progress,
      ...(clipCss ? { clipCss: readRect(clipCss) } : {}),
    });
  }
  return { backend, scene, drawTransition };
}
