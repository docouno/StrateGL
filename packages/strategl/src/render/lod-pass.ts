import type { RenderRect } from './backend.js';
import { type GLResources, WebGL2Error } from './webgl-resources.js';

/** Experimental, opaque volume chunks only. Both endpoints include all unchanged neighbours. */
export interface LodTransition {
  readonly next: readonly string[];
  readonly progress: number;
  readonly method: 'bayer' | 'composite';
  /** Conservative union of changed bounds in surface CSS pixels. Omit for full viewport. */
  readonly clipCss?: RenderRect;
}

// One spare linear target per generation. Both endpoints clear and use the same
// depth attachment consecutively. No depth survives into the resolve.
export class LodPass {
  private surface?: { fbo: WebGLFramebuffer; color: WebGLTexture; width: number; height: number };
  private clip = new Float32Array(4);
  private progress = 0;
  private masks = new Map<string, number>();

  constructor(private readonly resources: GLResources) {}

  begin(ids: readonly string[], transition?: LodTransition): readonly string[] {
    this.progress = 0;
    this.masks.clear();
    if (transition?.method !== 'bayer') {
      return ids;
    }
    const combined = [...ids];
    for (const id of ids) {
      this.masks.set(id, -1);
    }
    for (const id of transition.next) {
      if (this.masks.has(id)) {
        this.masks.delete(id);
      } else {
        this.masks.set(id, 1);
        combined.push(id);
      }
    }
    this.progress = this.dithering ? transition.progress : 0;
    return combined;
  }

  get dithering(): boolean {
    return this.masks.size > 0;
  }

  mask(id: string, location: WebGLUniformLocation | null): void {
    this.resources.gl.uniform2f(location, this.masks.get(id) ?? 0, this.progress);
  }

  second(
    width: number,
    height: number,
    format: number,
    depth: WebGLRenderbuffer,
    rect: RenderRect,
    progress: number,
    draw: () => void,
  ): void {
    const { gl } = this.resources;
    const x = Math.max(0, Math.floor(rect.x));
    const y = Math.max(0, height - Math.ceil(rect.y + rect.height));
    const right = Math.min(width, Math.ceil(rect.x + rect.width));
    const top = Math.min(height, height - Math.floor(rect.y));
    if (x >= right || y >= top) {
      return;
    }
    this.surface ??= {
      fbo: this.resources.keep(gl.createFramebuffer(), (f) => gl.deleteFramebuffer(f)),
      color: this.resources.keep(gl.createTexture(), (t) => gl.deleteTexture(t)),
      width: 0,
      height: 0,
    };
    const surface = this.surface;
    gl.bindFramebuffer(gl.FRAMEBUFFER, surface.fbo);
    if (width !== surface.width || height !== surface.height) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, surface.color);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        format,
        width,
        height,
        0,
        gl.RGBA,
        format === gl.RGBA16F ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
        null,
      );
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        surface.color,
        0,
      );
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
      this.resources.check('Resize LOD target');
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        throw new WebGL2Error('GPU_RESOURCE_FAILED', 'Incomplete LOD target');
      }
      surface.width = width;
      surface.height = height;
    }
    this.clip.set([x, y, right, top]);
    this.progress = progress;
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(x, y, right - x, top - y);
    draw();
    gl.disable(gl.SCISSOR_TEST);
  }

  resolve(
    u: Record<'u_next' | 'u_clip' | 'u_progress', WebGLUniformLocation | null>,
    fallback: WebGLTexture,
  ): void {
    const { gl } = this.resources;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.surface?.color ?? fallback);
    gl.uniform1i(u.u_next, 1);
    gl.uniform4fv(u.u_clip, this.clip);
    gl.uniform1f(u.u_progress, this.dithering ? 0 : this.progress);
  }
}
