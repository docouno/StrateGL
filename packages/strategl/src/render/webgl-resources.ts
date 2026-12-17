export type WebGL2DiagnosticCode =
  'WEBGL2_UNAVAILABLE' | 'PROGRAM_LINK_FAILED' | 'GPU_RESOURCE_FAILED';

export class WebGL2Error extends Error {
  constructor(
    readonly code: WebGL2DiagnosticCode,
    message: string,
    readonly program?: string,
  ) {
    super(message);
    this.name = 'WebGL2Error';
  }
}

export interface ShaderSource<U extends string> {
  readonly name: string;
  readonly vertex: string;
  readonly fragment: string;
  readonly uniforms: readonly U[];
}

export class GLResources {
  private readonly owned = new Map<object, () => void>();
  private retiring: object[] | undefined;

  constructor(readonly gl: WebGL2RenderingContext) {}

  keep<T extends object>(resource: T | null, free: (resource: T) => void): T {
    if (!resource) {
      throw new WebGL2Error('GPU_RESOURCE_FAILED', 'Could not allocate a WebGL 2 object');
    }
    this.owned.set(resource, () => free(resource));
    return resource;
  }

  remove(resource: object): void {
    if (this.retiring) {
      this.retiring.push(resource);
    } else {
      this.release(resource);
    }
  }

  private release(resource: object): void {
    const free = this.owned.get(resource);
    this.owned.delete(resource);
    free?.();
  }

  /** Unlink a scene before the first GL deletion can run a host callback.
   * Disposal can still claim every object left in the batch. */
  deferRemovals(update: () => void): void {
    if (this.retiring) {
      update();
      return;
    }
    const pending: object[] = [];
    this.retiring = pending;
    try {
      update();
    } finally {
      this.retiring = undefined;
      for (const resource of pending) {
        this.release(resource);
      }
    }
  }

  dispose(): void {
    const gl = this.gl;
    if (!gl.isContextLost()) {
      const current = gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null;
      if (current && this.owned.has(current)) {
        gl.useProgram(null);
      }
      for (const resource of this.owned.keys()) {
        this.release(resource);
      }
    }
    this.owned.clear();
  }

  check(operation: string): void {
    const error = this.gl.getError();
    if (error !== this.gl.NO_ERROR) {
      throw new WebGL2Error(
        'GPU_RESOURCE_FAILED',
        `${operation} failed (WebGL error 0x${error.toString(16)})`,
      );
    }
  }
}

export class GLProgram<U extends string> {
  readonly program: WebGLProgram;
  readonly locations = {} as Record<U, WebGLUniformLocation | null>;
  private readonly shaders: readonly WebGLShader[];
  private completed = false;

  constructor(
    resources: GLResources,
    private readonly source: ShaderSource<U>,
  ) {
    const gl = resources.gl;
    this.program = resources.keep(gl.createProgram(), (p) => gl.deleteProgram(p));
    const vertex = resources.keep(gl.createShader(gl.VERTEX_SHADER), (s) => gl.deleteShader(s));
    const fragment = resources.keep(gl.createShader(gl.FRAGMENT_SHADER), (s) => gl.deleteShader(s));
    this.shaders = [vertex, fragment];
    gl.shaderSource(vertex, source.vertex);
    gl.shaderSource(fragment, source.fragment);
    gl.compileShader(vertex);
    gl.compileShader(fragment);
    gl.attachShader(this.program, vertex);
    gl.attachShader(this.program, fragment);
    gl.linkProgram(this.program);
  }

  poll(gl: WebGL2RenderingContext, completionEnum: number | undefined): boolean {
    this.completed ||=
      completionEnum === undefined || Boolean(gl.getProgramParameter(this.program, completionEnum));
    return this.completed;
  }

  finish(resources: GLResources): void {
    const gl = resources.gl;
    if (!gl.getProgramParameter(this.program, gl.LINK_STATUS)) {
      throw new WebGL2Error(
        'PROGRAM_LINK_FAILED',
        gl.getProgramInfoLog(this.program) || `Could not link the ${this.source.name} program`,
        this.source.name,
      );
    }
    for (const name of this.source.uniforms) {
      this.locations[name] = gl.getUniformLocation(this.program, name);
    }
    for (const shader of this.shaders) {
      gl.detachShader(this.program, shader);
      resources.remove(shader);
    }
  }
}
