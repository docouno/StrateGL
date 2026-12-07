import type { RenderBackend, RenderBackendState, ResourceId } from './backend.js';
import {
  type AtlasData,
  type ChunkData,
  type OverlayData,
  type TemplateData,
  checkColor,
  checkLines,
  checkRevision,
  chunkBounds,
  prepareAtlas,
  prepareChunk,
  prepareTemplate,
  replaceAttributes,
} from './descriptors.js';
import { WebGLRenderer } from './webgl-renderer.js';
import { WebGL2Error } from './webgl-resources.js';

type Canvas = typeof globalThis extends { HTMLCanvasElement: { prototype: infer E } } ? E : never;

export interface WebGL2Backend extends RenderBackend {
  readonly error: WebGL2Error | null;
}

export interface WebGL2BackendOptions {
  readonly invalidate?: () => void;
  readonly onStateChange?: (state: RenderBackendState) => void;
}

export function createWebGL2Backend(
  canvas: Canvas,
  options: WebGL2BackendOptions = {},
): WebGL2Backend {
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
  let renderer: WebGLRenderer | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let frameNumber = 0;
  let epoch = 0;
  let atlas: AtlasData | null = null;
  const templates = new Map<ResourceId, TemplateData>();
  const chunks = new Map<ResourceId, ChunkData & { frame?: number }>();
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
        generation.setAtlas(atlas);
        for (const [id, template] of templates) {
          generation.setTemplate(id, template);
        }
        for (const [id, chunk] of chunks) {
          generation.setChunk(id, chunk);
        }
        for (const [id, overlay] of overlays) {
          generation.setOverlay(id, overlay);
        }
      } catch (cause) {
        fail(cause);
        return;
      }
      if (!context.isContextLost()) {
        transition('ready');
        if (renderer === generation && !context.isContextLost()) {
          options.invalidate?.();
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
      transition('pending');
      start();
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

  canvas.addEventListener('webglcontextlost', onLost);
  canvas.addEventListener('webglcontextrestored', onRestored);
  start();

  return {
    get state() {
      return state;
    },
    get error() {
      return error;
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
        for (const batch of chunk.source.volumes ?? []) {
          if (!next?.materials.has(batch.material)) {
            throw new RangeError(`Material is still in use: ${batch.material}`);
          }
        }
      }
      atlas = next;
      updateGpu((active) => active.setAtlas(next));
    },

    setChunk(id, source) {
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
      const attributesOnly = previous?.source.geometryRevision === source.geometryRevision;
      if (previous && attributesOnly) {
        if (source.attributeRevision === previous.source.attributeRevision) {
          return;
        }
        previous.source = replaceAttributes(previous.source, source);
        updateGpu((active) => active.setChunk(id, previous, true));
      } else {
        const chunk = prepareChunk(source, templates, atlas);
        chunks.set(id, chunk);
        updateGpu((active) => active.setChunk(id, chunk));
      }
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
      checkColor(frame.background);
      frameNumber++;
      for (let i = 0; i < frame.chunks.length; i++) {
        const id = frame.chunks[i]!;
        const chunk = chunks.get(id);
        if (!chunk || chunk.frame === frameNumber) {
          throw new RangeError(`Unknown or duplicate frame chunk: ${id}`);
        }
        chunk.frame = frameNumber;
      }
      try {
        renderer.draw(frame, chunks);
        return !context.isContextLost();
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
      transition('disposed');
    },
  };
}
