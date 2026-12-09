import type {
  RenderBackend,
  RenderBackendState,
  RenderRect,
  RenderView,
  ResourceId,
} from './backend.js';
import {
  type AtlasData,
  type ChunkData,
  type OverlayData,
  type TemplateData,
  applyInstancePatches,
  checkColor,
  checkLines,
  checkRevision,
  chunkBounds,
  prepareAtlas,
  prepareChunk,
  prepareTemplate,
  replaceAttributes,
  validateInstancePatches,
} from './descriptors.js';
import { WebGLRenderer } from './webgl-renderer.js';
import { WebGL2Error } from './webgl-resources.js';

type Canvas = typeof globalThis extends { HTMLCanvasElement: { prototype: infer E } } ? E : never;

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
  resizeDrawingBuffer(
    widthPx: number,
    heightPx: number,
    out: { width: number; height: number },
  ): void;
}

export interface WebGL2BackendOptions {
  readonly invalidate?: () => void;
  readonly onStateChange?: (state: RenderBackendState) => void;
}

export function createWebGL2Backend(
  canvas: Canvas,
  options: WebGL2BackendOptions = {},
): WebGL2Backend {
  return createBackend(canvas, options, false);
}

export function createOwnedWebGL2Backend(
  canvas: Canvas,
  options: WebGL2BackendOptions,
): OwnedWebGL2Backend {
  return createBackend(canvas, options, true);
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
  options: WebGL2BackendOptions,
  ownsContext: boolean,
): OwnedWebGL2Backend {
  let gl: WebGL2RenderingContext | null;
  try {
    gl = canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
    });
  } catch {
    gl = null;
  }
  if (!gl) {
    throw new WebGL2Error('WEBGL2_UNAVAILABLE', 'A WebGL 2 canvas context is required');
  }
  const context = gl;
  let state: RenderBackendState = context.isContextLost() ? 'lost' : 'pending';
  let error: WebGL2Error | null = null;
  let gpuRenderer: string | null = null;
  let renderer: WebGLRenderer | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let viewNumber = 0;
  let epoch = 0;
  let atlas: AtlasData | null = null;
  let pendingChunkUploads = 0;
  let pendingPreviewUploads = 0;
  let chunkUploads = 0;
  let previewChunkUploads = 0;
  let attributeUploadBytes = 0;
  let maxWidth = 0;
  let maxHeight = 0;
  const templates = new Map<ResourceId, TemplateData>();
  const chunks = new Map<ResourceId, RegisteredChunk>();
  const overlays = new Map<ResourceId, OverlayData>();

  function transition(next: RenderBackendState): void {
    if (next !== state) {
      state = next;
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
    renderer?.dispose();
    renderer = null;
    gpuRenderer = null;
    pendingChunkUploads = pendingPreviewUploads = 0;
  }

  function uploadChunk(active: WebGLRenderer, id: ResourceId, chunk: RegisteredChunk): void {
    if (active.setChunk(id, chunk)) {
      if (chunk.preview) {
        pendingPreviewUploads++;
      } else {
        pendingChunkUploads++;
      }
    }
  }

  function clearDescriptors(): void {
    chunks.clear();
    overlays.clear();
    templates.clear();
    atlas = null;
  }

  function fail(cause: unknown): void {
    if (context.isContextLost()) {
      return;
    }
    releaseRenderer();
    clearDescriptors();
    error =
      cause instanceof WebGL2Error ? cause : new WebGL2Error('GPU_RESOURCE_FAILED', String(cause));
    transition('failed');
  }

  function start(): void {
    if (state !== 'pending' || context.isContextLost()) {
      return;
    }
    const token = ++epoch;
    let generation: WebGLRenderer;
    let completionEnum: number | undefined;
    try {
      // Errors from the previous canvas owner must precede our diagnostics.
      while (context.getError() !== context.NO_ERROR) {
        if (context.isContextLost()) {
          return;
        }
      }
      completionEnum = context.getExtension('KHR_parallel_shader_compile')?.COMPLETION_STATUS_KHR;
      generation = new WebGLRenderer(context);
      renderer = generation;
    } catch (cause) {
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

    function waitForPrograms(): void {
      if (state !== 'pending' || renderer !== generation || context.isContextLost()) {
        return;
      }
      pollTimer = null;
      try {
        if (!generation.poll(completionEnum)) {
          pollTimer = setTimeout(waitForPrograms, 16);
          return;
        }
        generation.finish();
        if (ownsContext) {
          const viewport: Int32Array = context.getParameter(
            context.MAX_VIEWPORT_DIMS,
          ) as Int32Array;
          const texture = context.getParameter(context.MAX_TEXTURE_SIZE) as number;
          const depth = context.getParameter(context.MAX_RENDERBUFFER_SIZE) as number;
          maxWidth = Math.min(viewport[0]!, texture, depth);
          maxHeight = Math.min(viewport[1]!, texture, depth);
        }
        generation.setAtlas(atlas);
        for (const [id, template] of templates) {
          generation.setTemplate(id, template);
        }
        for (const [id, chunk] of chunks) {
          uploadChunk(generation, id, chunk);
        }
        for (const [id, overlay] of overlays) {
          generation.setOverlay(id, overlay);
        }
      } catch (cause) {
        fail(cause);
        return;
      }
      if (!context.isContextLost()) {
        gpuRenderer = rendererName(context);
        try {
          transition('ready');
        } finally {
          if (renderer === generation && !context.isContextLost()) {
            options.invalidate?.();
          }
        }
      }
    }

    pollTimer = setTimeout(waitForPrograms, 0);
  }

  function onLost(event: Event): void {
    if (state === 'disposed' || state === 'failed') {
      return;
    }
    event.preventDefault();
    releaseRenderer();
    transition('lost');
  }

  function onRestored(): void {
    if (state === 'lost' && !context.isContextLost()) {
      try {
        transition('pending');
      } finally {
        start();
      }
    }
  }

  function canUpdate(): boolean {
    return state !== 'disposed' && state !== 'failed';
  }

  function updateGpu(apply: (active: WebGLRenderer) => void): void {
    if (state === 'ready' && renderer && !context.isContextLost()) {
      try {
        apply(renderer);
      } catch (cause) {
        fail(cause);
      }
    }
  }

  function checkView(view: RenderView): void {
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
    for (let i = 0; i < view.chunks.length; i++) {
      const id = view.chunks[i]!;
      const chunk = chunks.get(id);
      if (!chunk || chunk.view === viewNumber) {
        throw new RangeError(`Unknown or duplicate view chunk: ${id}`);
      }
      chunk.view = viewNumber;
    }
  }

  canvas.addEventListener('webglcontextlost', onLost);
  canvas.addEventListener('webglcontextrestored', onRestored);
  start();

  return {
    get contextLost() {
      return context.isContextLost();
    },
    resizeDrawingBuffer(widthPx, heightPx, out) {
      const width = Math.min(maxWidth, widthPx);
      const height = Math.min(maxHeight, heightPx);
      if (canvas.width !== width) {
        canvas.width = width;
      }
      if (canvas.height !== height) {
        canvas.height = height;
      }
      out.width = context.drawingBufferWidth;
      out.height = context.drawingBufferHeight;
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
      for (const [chunk, value] of bounds) {
        chunk.bounds = value;
      }
      updateGpu((active) => active.setTemplate(id, template));
    },

    setMaterialAtlas(source) {
      if (!canUpdate()) {
        return;
      }
      const next = source && prepareAtlas(source);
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
      atlas = next;
      updateGpu((active) => active.setAtlas(next));
    },

    setChunk(id, source, registration) {
      if (!canUpdate()) {
        return;
      }
      const previous = chunks.get(id);
      if (!source) {
        if (chunks.delete(id)) {
          const hadOverlay = overlays.delete(id);
          updateGpu((active) => {
            if (hadOverlay) {
              active.setOverlay(id, null);
            }
            active.setChunk(id, null);
          });
        }
        return;
      }
      checkRevision(source.geometryRevision);
      checkRevision(source.attributeRevision);
      if (previous && previous.source.geometryRevision === source.geometryRevision) {
        if (source.attributeRevision === previous.source.attributeRevision) {
          return;
        }
        previous.source = replaceAttributes(previous.source, source);
        updateGpu((active) => active.updateChunkAttributes(id, previous));
      } else {
        const chunk = {
          ...prepareChunk(source, templates, atlas),
          preview: registration?.preview ?? previous?.preview ?? false,
        };
        chunks.set(id, chunk);
        updateGpu((active) => uploadChunk(active, id, chunk));
      }
    },

    patchInstances(id, updates) {
      if (!canUpdate() || updates.length === 0) {
        return;
      }
      const owner = chunks.get(id);
      if (!owner) {
        throw new RangeError(`Unknown instance chunk: ${id}`);
      }
      validateInstancePatches(owner.source, updates, templates, atlas);
      applyInstancePatches(owner.source, updates);
      updateGpu((active) => active.patchInstances(id, updates));
    },

    setOverlay(id, overlay) {
      if (!canUpdate()) {
        return;
      }
      if (!overlay) {
        if (overlays.delete(id)) {
          updateGpu((active) => active.setOverlay(id, null));
        }
        return;
      }
      const owner = chunks.get(id);
      if (!owner) {
        throw new RangeError(`Unknown overlay chunk: ${id}`);
      }
      checkRevision(overlay.revision);
      if (overlay.dynamic !== undefined && typeof overlay.dynamic !== 'boolean') {
        throw new RangeError('Invalid overlay usage');
      }
      if (overlay.revision === overlays.get(id)?.revision) {
        return;
      }
      const { originU, originV } = owner.source;
      checkLines(overlay.polylines, owner.source);
      // An existing overlay stays in the chart in which its geometry was registered.
      const data: OverlayData = { ...overlay, originU, originV };
      overlays.set(id, data);
      updateGpu((active) => active.setOverlay(id, data));
    },

    draw(frame) {
      if (state !== 'ready' || !renderer || context.isContextLost()) {
        return false;
      }
      const { widthPx, heightPx, camera } = frame;
      if (!widthPx || !heightPx || !camera.widthCss || !camera.heightCss) {
        return false;
      }
      if (widthPx !== context.drawingBufferWidth || heightPx !== context.drawingBufferHeight) {
        throw new RangeError('Frame pixel dimensions must match the canvas drawing buffer');
      }
      checkView(frame);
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
      try {
        renderer.draw(frame, chunks);
        if (context.isContextLost()) {
          return false;
        }
        chunkUploads = pendingChunkUploads;
        previewChunkUploads = pendingPreviewUploads;
        attributeUploadBytes = renderer.attributeUploadBytes;
        pendingChunkUploads = pendingPreviewUploads = renderer.attributeUploadBytes = 0;
        return true;
      } catch (cause) {
        fail(cause);
        return false;
      }
    },

    dispose() {
      if (state === 'disposed') {
        return;
      }
      canvas.removeEventListener('webglcontextlost', onLost);
      canvas.removeEventListener('webglcontextrestored', onRestored);
      releaseRenderer();
      clearDescriptors();
      if (ownsContext && !context.isContextLost()) {
        context.getExtension('WEBGL_lose_context')?.loseContext();
      }
      transition('disposed');
    },
  };
}
