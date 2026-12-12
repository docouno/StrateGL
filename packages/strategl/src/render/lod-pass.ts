import type { RenderRect } from './backend.js';

/** Experimental, opaque volume chunks only. Both endpoints include all unchanged neighbours. */
export interface LodTransition {
  readonly next: readonly string[];
  readonly progress: number;
  readonly method: 'bayer' | 'composite';
  /** Conservative union of changed bounds in surface CSS pixels. Omit for full viewport. */
  readonly clipCss?: RenderRect;
}

export class LodPass {
  private clip = new Float32Array(4);
  private progress = 0;
  private masks = new Map<string, number>();

  constructor(private readonly gl: WebGL2RenderingContext) {}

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
    this.gl.uniform2f(location, this.masks.get(id) ?? 0, this.progress);
  }

  scissor(
    width: number,
    height: number,
    ratioX: number,
    ratioY: number,
    transition: LodTransition,
  ): boolean {
    const rect = transition.clipCss;
    const x = rect ? Math.max(0, Math.floor(rect.x * ratioX)) : 0;
    const y = rect ? Math.max(0, height - Math.ceil(rect.y * ratioY + rect.height * ratioY)) : 0;
    const right = rect ? Math.min(width, Math.ceil(rect.x * ratioX + rect.width * ratioX)) : width;
    const top = rect ? Math.min(height, height - Math.floor(rect.y * ratioY)) : height;
    if (x >= right || y >= top) {
      return false;
    }
    const { gl } = this;
    this.clip.set([x, y, right, top]);
    this.progress = transition.progress;
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(x, y, right - x, top - y);
    return true;
  }

  resolve(
    u: Record<'u_next' | 'u_clip' | 'u_progress', WebGLUniformLocation | null>,
    next: WebGLTexture,
  ): void {
    const { gl } = this;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, next);
    gl.uniform1i(u.u_next, 1);
    gl.uniform4fv(u.u_clip, this.clip);
    gl.uniform1f(u.u_progress, this.dithering ? 0 : this.progress);
  }
}
