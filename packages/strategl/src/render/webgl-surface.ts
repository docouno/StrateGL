import { WebGLRenderer } from './webgl-renderer.js';
import { WebGL2Error } from './webgl-resources.js';

interface Size {
  readonly width: number;
  readonly height: number;
}

export function canPrepare(size?: Size): boolean {
  // Keep speculative storage within 64 MiB (RGBA8 canvas, RGBA16F color
  // and a 32-bit depth slot per pixel). Large or fractional layouts wait
  // for the normal device-clamped resize, as do hidden surfaces.
  const { width = 0, height = 0 } = size ?? {};
  return (
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width > 0 &&
    height > 0 &&
    width <= 4096 &&
    height <= 4096 &&
    width * height <= 4 * 1024 * 1024
  );
}

export function openContext(
  canvas: HTMLCanvasElement,
  ownsContext: boolean,
  size?: Size,
): { context: WebGL2RenderingContext; deviceLost: () => boolean } {
  if (size && canPrepare(size)) {
    canvas.width = size.width;
    canvas.height = size.height;
  }
  let gl: WebGL2RenderingContext | null;
  try {
    gl = canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      // The owned canvas receives only the fullscreen resolve. All depth
      // testing uses the shared offscreen DEPTH_COMPONENT24 attachment.
      depth: !ownsContext,
    });
  } catch {
    gl = null;
  }
  if (!gl) {
    throw new WebGL2Error('WEBGL2_UNAVAILABLE', 'A WebGL 2 canvas context is required');
  }
  // Capture the platform check as soon as the context is ours. Temporary
  // instrumentation during async setup must not run after a layout read.
  const platform = Object.getPrototypeOf(gl) as WebGL2RenderingContext;
  return { context: gl, deviceLost: platform.isContextLost.bind(gl) };
}

/** Exclusive ownership of a detached canvas until the engine accepts it. */
export class PendingSurface {
  private renderer: WebGLRenderer | undefined;
  readonly context: WebGL2RenderingContext;
  readonly deviceLost: () => boolean;

  constructor(
    readonly canvas: HTMLCanvasElement,
    size: Size,
  ) {
    const { context: gl, deviceLost } = openContext(canvas, true, size);
    this.context = gl;
    this.deviceLost = deviceLost;
    try {
      gl.getExtension('KHR_parallel_shader_compile');
      this.renderer = new WebGLRenderer(gl, true, false, true);
    } catch (error) {
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      throw error;
    }
  }

  assertLive(): void {
    if (!this.renderer || this.context.isContextLost()) {
      throw new WebGL2Error('WEBGL2_UNAVAILABLE', 'Lost the prepared WebGL context during startup');
    }
  }

  take(): WebGLRenderer {
    this.assertLive();
    const renderer = this.renderer!;
    this.renderer = undefined;
    return renderer;
  }

  dispose(): void {
    const renderer = this.renderer;
    if (!renderer) {
      return;
    }
    this.renderer = undefined;
    try {
      renderer.dispose();
    } finally {
      this.context.getExtension('WEBGL_lose_context')?.loseContext();
    }
  }
}
