import type { Page } from '@playwright/test';
import type * as StrateGL from 'strategl';
import type {
  CompiledWorldPack,
  AssemblyPoint,
  MaterialAtlas,
  PolylineBatch,
  ResolvedAssembly,
  WorldStroke,
  RenderChunk,
  RenderFrame,
  RenderOverlay,
  SrgbColor,
  ViewMode,
  ViewportCamera,
  VolumeBatch,
  VolumeTemplate,
  WebGL2Backend,
  WebGL2BackendOptions,
} from 'strategl';

interface Write {
  path: string;
  handle: number;
  bytes: number;
}

interface Trace {
  writes: Write[];
  bufferOffsets: number[];
  instances: number[];
  draws: number;
  created: number[];
  deleted: number[];
  linkChecks: number;
  polls: number;
}

interface Lab {
  gl: WebGL2RenderingContext;
  canvas: HTMLCanvasElement;
  api: typeof StrateGL;
  create(options?: WebGL2BackendOptions): WebGL2Backend;
  backend: WebGL2Backend;
  states: string[];
  trace: Trace;
  afterUpload?: (write: Write) => void;
  bindingsClear(): boolean;
  ready: Promise<void>;
  frame(camera: ViewportCamera, chunks: string[], color?: SrgbColor): RenderFrame;
  image(): number[];
  pixel(x: number, y: number): number[];
  resize(width: number, height: number, ratio?: number): void;
  camera(mode: ViewMode, zoom: number, centerU?: number, centerV?: number): ViewportCamera;
  box(): VolumeTemplate;
  atlas(): MaterialAtlas;
  volume(geometry: number[], attributes: number[], material?: string): VolumeBatch;
  registerWorld(world: CompiledWorldPack): void;
  assemblyVolumes(result: ResolvedAssembly, mode: ViewMode, anchor?: AssemblyPoint): VolumeBatch[];
  path(points: readonly AssemblyPoint[], style: WorldStroke, closed?: boolean): PolylineBatch;
  chunk(volumes?: VolumeBatch[], originU?: number, originV?: number): RenderChunk;
  line(segments: number[][], width?: number, color?: SrgbColor): RenderOverlay;
  anchoredLine(
    segments: number[][],
    originU: number,
    originV: number,
    width?: number,
    color?: SrgbColor,
  ): RenderOverlay;
  reset(): void;
  controls: { finish: boolean; tasks: Map<number, () => void>; disableFloat: boolean };
  programs: WebGLProgram[];
  shaders: WebGLShader[];
  invalidations: number;
}

declare global {
  interface Window {
    renderLab: Lab;
  }
}

export async function mountRenderer(
  page: Page,
  mode: 'normal' | 'parallel' | 'failed-link' | 'no-float' = 'normal',
): Promise<void> {
  await page.route('https://renderer.test/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (/^\/[\w-]+\.mjs$/.test(path)) {
      await route.fulfill({
        path: '../../packages/strategl/dist' + path,
        contentType: 'text/javascript',
      });
      return;
    }
    await route.fulfill({
      contentType: 'text/html',
      body: '<script type="importmap">{"imports":{"strategl":"/index.mjs","strategl/layout":"/layout.mjs"}}</script><canvas width="128" height="128"></canvas>',
    });
  });
  await page.goto('https://renderer.test/');
  await page.evaluate(async (mode) => {
    const api = await import('strategl');
    const canvas = document.querySelector('canvas')!;
    const gl = canvas.getContext('webgl2', { antialias: false })!;
    const ids = new Map<unknown, number>();
    const trace: Trace = {
      writes: [],
      bufferOffsets: [],
      instances: [],
      draws: 0,
      created: [],
      deleted: [],
      linkChecks: 0,
      polls: 0,
    };
    const controls = {
      finish: false,
      tasks: new Map<number, () => void>(),
      disableFloat: mode === 'no-float',
    };
    const programs: WebGLProgram[] = [];
    const shaders: WebGLShader[] = [];
    const bound = gl.getParameter.bind(gl);
    function wrap(
      name: keyof WebGL2RenderingContext,
      intercept: (args: unknown[], next: () => unknown) => unknown,
    ): void {
      const original: unknown = Reflect.get(gl, name);
      if (typeof original !== 'function') {
        throw new Error('Invalid GL instrumentation');
      }
      Object.defineProperty(gl, name, {
        configurable: true,
        value: (...args: unknown[]) => intercept(args, () => Reflect.apply(original, gl, args)),
      });
    }
    for (const kind of [
      'Program',
      'Shader',
      'Buffer',
      'Texture',
      'Framebuffer',
      'Renderbuffer',
      'VertexArray',
    ] as const) {
      wrap(`create${kind}`, (_args, next) => {
        const handle = next();
        if (handle) {
          const id = ids.size + 1;
          ids.set(handle, id);
          trace.created.push(id);
          if (kind === 'Program') {
            programs.push(handle);
          }
          if (kind === 'Shader') {
            shaders.push(handle);
          }
        }
        return handle;
      });
      wrap(`delete${kind}`, ([handle], next) => {
        trace.deleted.push(ids.get(handle) ?? -1);
        return next();
      });
    }
    for (const name of ['bufferData', 'bufferSubData'] as const) {
      wrap(name, ([target, value, data], next) => {
        const handle: unknown = bound(
          target === gl.ARRAY_BUFFER ? gl.ARRAY_BUFFER_BINDING : gl.ELEMENT_ARRAY_BUFFER_BINDING,
        );
        const input = (name === 'bufferData' ? value : data) as ArrayBufferView | number;
        if (name === 'bufferSubData') {
          trace.bufferOffsets.push(value as number);
        }
        trace.writes.push({
          path: name,
          handle: ids.get(handle) ?? -1,
          bytes: typeof input === 'number' ? input : input.byteLength,
        });
        const result = next();
        lab.afterUpload?.(trace.writes.at(-1)!);
        return result;
      });
    }
    for (const name of ['texImage2D', 'texSubImage2D'] as const) {
      wrap(name, (args, next) => {
        const data = args[8] as ArrayBufferView | null;
        const handle: unknown = bound(gl.TEXTURE_BINDING_2D);
        trace.writes.push({
          path: data ? name : 'attachment',
          handle: ids.get(handle) ?? -1,
          bytes: data?.byteLength ?? 0,
        });
        const result = next();
        lab.afterUpload?.(trace.writes.at(-1)!);
        return result;
      });
    }
    wrap('drawElementsInstanced', (args, next) => {
      trace.instances.push(args[4] as number);
      trace.draws++;
      return next();
    });
    for (const name of ['drawArraysInstanced', 'drawArrays'] as const) {
      wrap(name, (_args, next) => {
        trace.draws++;
        return next();
      });
    }
    wrap('getExtension', ([name], next) => {
      if (name === 'KHR_parallel_shader_compile') {
        return mode === 'parallel' ? { COMPLETION_STATUS_KHR: 0x91b1 } : null;
      }
      if (name === 'EXT_color_buffer_float' && controls.disableFloat) {
        return null;
      }
      return next();
    });
    wrap('getProgramParameter', ([, param], next) => {
      if (param === 0x91b1) {
        trace.polls++;
        return controls.finish;
      }
      if (param === gl.LINK_STATUS) {
        trace.linkChecks++;
      }
      return next();
    });
    if (mode === 'failed-link') {
      wrap('shaderSource', ([shader, source], next) => {
        if (shader === shaders[0]) {
          WebGL2RenderingContext.prototype.shaderSource.call(
            gl,
            shader as WebGLShader,
            '#version 300 es\ninvalid',
          );
          return;
        }
        if (typeof source !== 'string') {
          throw new Error('Missing shader source');
        }
        return next();
      });
    }
    if (mode === 'parallel') {
      let timer = 0;
      Object.defineProperty(window, 'setTimeout', {
        configurable: true,
        value: (callback: TimerHandler) => {
          if (typeof callback !== 'function') {
            throw new Error('Expected callable timer');
          }
          const id = ++timer;
          controls.tasks.set(id, callback as () => void);
          return id;
        },
      });
      Object.defineProperty(window, 'clearTimeout', {
        configurable: true,
        value: (id?: number) => {
          if (id !== undefined) {
            controls.tasks.delete(id);
          }
        },
      });
    }

    let cssWidth = 128,
      cssHeight = 128;
    const lab: Lab = {
      api,
      canvas,
      gl,
      trace,
      controls,
      programs,
      shaders,
      states: [],
      invalidations: 0,
      backend: undefined as unknown as WebGL2Backend,
      ready: Promise.resolve(),
      create(options = {}) {
        lab.backend = api.createWebGL2Backend(canvas, options);
        return lab.backend;
      },
      bindingsClear() {
        return bound(gl.VERTEX_ARRAY_BINDING) === null && bound(gl.ARRAY_BUFFER_BINDING) === null;
      },
      reset() {
        trace.writes.length =
          trace.bufferOffsets.length =
          trace.instances.length =
          trace.created.length =
          trace.deleted.length =
            0;
        trace.draws = 0;
      },
      resize(width, height, ratio = 1) {
        cssWidth = width;
        cssHeight = height;
        canvas.width = Math.round(width * ratio);
        canvas.height = Math.round(height * ratio);
        canvas.style.width = `${width}px`;
        canvas.style.height = `${height}px`;
      },
      camera(mode, zoom, centerU = 0, centerV = 0) {
        return api.createViewportCamera({
          mode,
          zoom,
          centerU,
          centerV,
          widthCss: cssWidth,
          heightCss: cssHeight,
        });
      },
      frame(camera, chunks, background = [0, 0, 0, 1]) {
        return { camera, chunks, widthPx: canvas.width, heightPx: canvas.height, background };
      },
      image() {
        const pixels = new Uint8Array(canvas.width * canvas.height * 4);
        gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        return Array.from(pixels);
      },
      pixel(x, y) {
        const value = new Uint8Array(4);
        gl.readPixels(x, canvas.height - 1 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, value);
        return Array.from(value);
      },
      box() {
        const vertices: number[] = [];
        const indices: number[] = [];
        for (const [axis, side] of [
          [0, 0],
          [0, 1],
          [1, 0],
          [1, 1],
          [2, 0],
          [2, 1],
        ] as const) {
          const base = vertices.length / 8;
          for (const [s, t] of [
            [0, 0],
            [1, 0],
            [0, 1],
            [1, 1],
          ] as const) {
            const position = [0, 0, 0],
              normal = [0, 0, 0];
            position[axis] = side;
            position[(axis + 1) % 3] = s;
            position[(axis + 2) % 3] = t;
            normal[axis] = side * 2 - 1;
            vertices.push(...position, ...normal, s, t);
          }
          indices.push(base, base + 1, base + 2, base + 2, base + 1, base + 3);
        }
        return { vertices: new Float32Array(vertices), indices: new Uint16Array(indices) };
      },
      atlas() {
        return {
          width: 3,
          height: 1,
          albedo: new Uint8Array([255, 255, 255, 255, 128, 128, 128, 255, 255, 0, 255, 255]),
          masks: new Uint8Array([255, 0, 0, 255, 255, 255]),
          materials: [
            { id: 'plain', x: 0, y: 0, width: 1, height: 1 },
            { id: 'glow', x: 1, y: 0, width: 1, height: 1 },
            { id: 'neighbor', x: 2, y: 0, width: 1, height: 1 },
          ],
        };
      },
      volume(geometry, attributes, material = 'plain') {
        return {
          template: 'box',
          material,
          geometry: new Float64Array(geometry),
          attributes: new Float32Array(attributes),
        };
      },
      registerWorld(world) {
        lab.backend.setMaterialAtlas(world.atlas);
        for (const [id, template] of world.templates) {
          lab.backend.setTemplate(id, template);
        }
      },
      assemblyVolumes(result, mode, [u, v, z] = [0, 0, 0]) {
        return result.parts.map((part) => ({
          template: part.template,
          material: part.material,
          geometry: new Float64Array([u, v, mode === 'plan' ? 0 : z, ...result.scale]),
          attributes: new Float32Array([...part.tint, result.emissive]),
        }));
      },
      path(points, style, closed = false) {
        const zero: AssemblyPoint = [0, 0, 0];
        const diff = (end: AssemblyPoint, start: AssemblyPoint): AssemblyPoint => [
          end[0] - start[0],
          end[1] - start[1],
          end[2] - start[2],
        ];
        const segments: number[] = [];
        const count = points.length - Number(!closed);
        const point = (index: number) => points[(index + points.length) % points.length]!;
        let prefix = 0;
        for (let i = 0; i < count; i++) {
          const start = point(i);
          const end = point(i + 1);
          const before = closed || i > 0 ? diff(start, point(i - 1)) : zero;
          const after = closed || i < count - 1 ? diff(point(i + 2), end) : zero;
          segments.push(...start, ...end, ...before, ...after, prefix, 0, 1);
          prefix += Math.hypot(...diff(end, start));
        }
        return {
          segments: new Float64Array(segments),
          width: style.widthCss,
          widthUnit: 'css',
          color: style.color,
        };
      },
      chunk(volumes = [], originU = 0, originV = 0) {
        return { originU, originV, geometryRevision: 0, volumes };
      },
      line(segments, width = 8, color = [1, 1, 1, 1]) {
        return {
          revision: 0,
          polylines: [
            {
              width,
              widthUnit: 'css',
              color,
              segments: new Float64Array(segments.flat()),
            },
          ],
        };
      },
      anchoredLine(segments, originU, originV, width, color) {
        return lab.line(
          segments.map(([u, v, z, endU, endV, ...rest]) => [
            u! - originU,
            v! - originV,
            z!,
            endU! - originU,
            endV! - originV,
            ...rest,
          ]),
          width,
          color,
        );
      },
    };
    window.renderLab = lab;
    if (mode !== 'parallel' && mode !== 'failed-link') {
      lab.ready = new Promise((resolve) => {
        lab.create({
          onStateChange: (state) => lab.states.push(state),
          invalidate() {
            lab.invalidations++;
            resolve();
          },
        });
      });
    }
  }, mode);
}
