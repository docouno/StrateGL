import { expect, type Page } from '@playwright/test';
import type * as StrateGL from 'strategl';
import type * as Layout from 'strategl/layout';

type Engine = ReturnType<typeof StrateGL.mount>;
type MountOptions = Parameters<typeof StrateGL.mount>[1];

interface BufferWrite {
  readonly method: 'bufferData' | 'bufferSubData';
  readonly target: number;
  readonly buffer: number;
  readonly offset: number;
  readonly bytes: number;
}

interface Submission {
  calls: number;
  triangles: number;
  instances: number;
}

interface Trace {
  writes: BufferWrite[];
  createdBuffers: number;
  deletedBuffers: number;
  materialUploads: number;
  labelUploads: number;
  labelBytes: number;
  labelDraws: { order: number; instances: number; rows: number[] }[];
  indexedOrders: number[];
  indexed: { count: number; instances: number }[];
  instancedRows: number;
  draws: number;
  resolves: number;
  reads: number;
  requests: number;
  rendererInfoQueries: number;
}

interface RuntimeLab {
  readonly api: typeof StrateGL;
  readonly layout: typeof Layout;
  readonly host: HTMLDivElement;
  readonly contexts: Set<WebGL2RenderingContext>;
  readonly gl: WebGL2RenderingContext;
  readonly canvas: HTMLCanvasElement;
  readonly engine: Engine;
  readonly trace: Trace;
  readonly submissions: Submission[];
  readonly frames: ReturnType<Engine['getStats']>[];
  readonly states: { event: string; stats: ReturnType<Engine['getStats']> }[];
  readonly faults: {
    noContext: boolean;
    noRendererInfo: boolean;
    noFloat: boolean;
    failLink: boolean;
    holdPrograms: boolean;
  };
  mount(this: void, options: MountOptions): Engine;
  pixel(this: void, xCss: number, yCss: number): number[];
  area(this: void, xCss: number, yCss: number, widthCss: number, heightCss: number): number[];
  resetTrace(this: void): void;
  holdFrames(this: void, hold: boolean): void;
  step(this: void, ms?: number): ReturnType<Engine['getStats']>;
  ticks(this: void, count: number): Promise<void>;
  scene(this: void, offset?: number, count?: number, shift?: number): Layout.PlacedScene;
  pack(this: void): StrateGL.WorldPack;
}

declare global {
  interface Window {
    runtimeLab: RuntimeLab;
  }
}

export async function runtimePage(page: Page, { manual = false } = {}): Promise<void> {
  await page.route('https://runtime.test/**', async (route) => {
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
      body: `
        <script type="importmap">{"imports":{"strategl":"/index.mjs","strategl/layout":"/layout.mjs"}}</script>
        <style>body { margin: 0 } #host { width: 640px; height: 420px } #sentinel { position: absolute; left: 650px }</style>
        <div id="host"><button id="sentinel">Host button</button></div>
      `,
    });
  });
  await page.goto('https://runtime.test/');
  async function initialize(manual: boolean) {
    const api = await import('strategl');
    const layout = await import('strategl/layout');
    const host = document.querySelector<HTMLDivElement>('#host')!;
    const contexts = new Set<WebGL2RenderingContext>();
    const canvasContexts = new WeakMap<HTMLCanvasElement, WebGL2RenderingContext>();
    const frame = window.requestAnimationFrame.bind(window);
    const cancelFrame = window.cancelAnimationFrame.bind(window);
    const suspended = new Map<number, FrameRequestCallback>();
    const resumed = new Map<number, number>();
    let holdingFrames = false;
    let time = 0;
    let manualId = 0;
    if (manual) {
      Object.defineProperty(performance, 'now', { value: () => time });
    }
    const faults = {
      noContext: false,
      noRendererInfo: false,
      noFloat: false,
      failLink: false,
      holdPrograms: false,
    };
    const trace: Trace = {
      writes: [],
      createdBuffers: 0,
      deletedBuffers: 0,
      materialUploads: 0,
      labelUploads: 0,
      labelBytes: 0,
      labelDraws: [],
      indexedOrders: [],
      indexed: [],
      instancedRows: 0,
      draws: 0,
      resolves: 0,
      reads: 0,
      requests: 0,
      rendererInfoQueries: 0,
    };
    let submission: Submission = { calls: 0, triangles: 0, instances: 0 };
    let engine: Engine;
    let activeContext: WebGL2RenderingContext;
    let activeCanvas: HTMLCanvasElement;
    let pixels = new Uint8Array(0);
    let widthPx = 0;
    let heightPx = 0;
    let widthCss = 0;
    let heightCss = 0;
    window.requestAnimationFrame = (callback) => {
      trace.requests++;
      if (manual) {
        suspended.set(++manualId, callback);
        return manualId;
      }
      const id = frame((time) => {
        if (holdingFrames) {
          suspended.set(id, callback);
        } else {
          callback(time);
        }
      });
      return id;
    };
    window.cancelAnimationFrame = (id) => {
      suspended.delete(id);
      if (manual) {
        return;
      }
      const replacement = resumed.get(id);
      resumed.delete(id);
      cancelFrame(replacement ?? id);
    };

    function instrument(gl: WebGL2RenderingContext): void {
      const buffers = new WeakMap<object, number>();
      let nextBuffer = 0;
      const parameter = gl.getParameter.bind(gl);
      function wrap(
        key: keyof WebGL2RenderingContext,
        tap: (args: unknown[], next: () => unknown) => unknown,
      ): void {
        const original: unknown = Reflect.get(gl, key);
        if (typeof original !== 'function') {
          throw new Error(`Missing WebGL instrumentation target ${key}`);
        }
        Object.defineProperty(gl, key, {
          configurable: true,
          value: (...args: unknown[]) => tap(args, () => Reflect.apply(original, gl, args)),
        });
      }
      wrap('createBuffer', (_args, next) => {
        const buffer = next();
        if (typeof buffer === 'object' && buffer !== null) {
          buffers.set(buffer, ++nextBuffer);
          trace.createdBuffers++;
        }
        return buffer;
      });
      wrap('deleteBuffer', (_args, next) => {
        trace.deletedBuffers++;
        return next();
      });
      for (const method of ['bufferData', 'bufferSubData'] as const) {
        wrap(method, (args, next) => {
          const target = args[0] as number;
          const binding =
            target === gl.ARRAY_BUFFER ? gl.ARRAY_BUFFER_BINDING : gl.ELEMENT_ARRAY_BUFFER_BINDING;
          const buffer = buffers.get(parameter(binding) as WebGLBuffer) ?? -1;
          const whole = method === 'bufferData';
          const data = args[whole ? 1 : 2] as
            number | (ArrayBufferView & { readonly BYTES_PER_ELEMENT?: number });
          let bytes = typeof data === 'number' ? data : data.byteLength;
          if (typeof data !== 'number' && args.length > 3) {
            const stride = data.BYTES_PER_ELEMENT ?? 1;
            const sourceOffset = args[3] as number;
            const length = args[4] as number | undefined;
            bytes = length ? length * stride : bytes - sourceOffset * stride;
          }
          trace.writes.push({
            method,
            target,
            buffer,
            offset: whole ? 0 : (args[1] as number),
            bytes,
          });
          return next();
        });
      }
      const fonts = new WeakSet<WebGLTexture>();
      for (const method of ['texImage2D', 'texSubImage2D'] as const) {
        wrap(method, (args, next) => {
          const texture = parameter(gl.TEXTURE_BINDING_2D) as WebGLTexture;
          if (method === 'texImage2D' && args[2] === gl.RGBA8) {
            fonts.add(texture);
          }
          if (ArrayBuffer.isView(args[8])) {
            if (fonts.has(texture)) {
              const start = method === 'texImage2D' ? 3 : 4;
              trace.labelUploads++;
              trace.labelBytes += (args[start] as number) * (args[start + 1] as number) * 4;
            } else {
              trace.materialUploads++;
            }
          }
          return next();
        });
      }
      function record(mode: number, count: number, instances: number): void {
        if (mode !== gl.TRIANGLES && mode !== gl.TRIANGLE_STRIP) {
          throw new Error('Unexpected primitive in an instanced draw');
        }
        submission.instances += instances;
        submission.triangles += instances * (mode === gl.TRIANGLES ? count / 3 : count - 2);
        submission.calls++;
      }
      wrap('drawElementsInstanced', (args, next) => {
        record(args[0] as number, args[1] as number, args[4] as number);
        trace.indexedOrders.push(trace.draws);
        trace.draws++;
        trace.indexed.push({ count: args[1] as number, instances: args[4] as number });
        return next();
      });
      // Capture the active range, including rows retained from earlier frames.
      // The label VAO starts with a CSS origin in its 11-float instance record.
      const labelVAOs = new WeakSet<WebGLVertexArrayObject>();
      let labelsBound = false;
      wrap('bindVertexArray', ([vao], next) => {
        labelsBound = labelVAOs.has(vao as WebGLVertexArrayObject);
        return next();
      });
      wrap('vertexAttribPointer', ([location, size, , , stride], next) => {
        if (location === 0 && size === 2 && stride === 44) {
          labelVAOs.add(parameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject);
          labelsBound = true;
        }
        return next();
      });
      wrap('drawArraysInstanced', (args, next) => {
        const instances = args[3] as number;
        if (labelsBound) {
          const previous = parameter(gl.ARRAY_BUFFER_BINDING) as WebGLBuffer | null;
          const source = gl.getVertexAttrib(
            0,
            gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING,
          ) as WebGLBuffer;
          const offset = gl.getVertexAttribOffset(0, gl.VERTEX_ATTRIB_ARRAY_POINTER);
          const rows = new Float32Array(instances * 11);
          gl.bindBuffer(gl.ARRAY_BUFFER, source);
          gl.getBufferSubData(gl.ARRAY_BUFFER, offset, rows);
          gl.bindBuffer(gl.ARRAY_BUFFER, previous);
          trace.labelDraws.push({ order: trace.draws, instances, rows: [...rows] });
        }
        record(args[0] as number, args[2] as number, instances);
        trace.draws++;
        trace.instancedRows += instances;
        return next();
      });
      wrap('drawArrays', (_args, next) => {
        trace.draws++;
        if (!parameter(gl.DRAW_FRAMEBUFFER_BINDING)) {
          trace.resolves++;
        }
        return next();
      });
      wrap('readPixels', (_args, next) => {
        trace.reads++;
        return next();
      });
      const parallel = faults.holdPrograms;
      if (parallel) {
        wrap('getProgramParameter', ([, param], next) =>
          param === 0x91b1 ? !faults.holdPrograms : next(),
        );
      }
      wrap('getExtension', ([name], next) => {
        if (name === 'EXT_color_buffer_float' && faults.noFloat) {
          return null;
        }
        if (parallel && name === 'KHR_parallel_shader_compile') {
          return { COMPLETION_STATUS_KHR: 0x91b1 };
        }
        if (name === 'WEBGL_debug_renderer_info') {
          trace.rendererInfoQueries++;
          if (faults.noRendererInfo) {
            return null;
          }
        }
        return next();
      });
      if (faults.failLink) {
        const shaderSource = gl.shaderSource.bind(gl);
        wrap('shaderSource', ([shader]) =>
          shaderSource(shader as WebGLShader, '#version 300 es\nthis is not valid GLSL'),
        );
      }
    }

    function wrapContext(proto: HTMLCanvasElement | OffscreenCanvas): void {
      const native: unknown = Reflect.get(proto, 'getContext');
      if (typeof native !== 'function') {
        throw new Error('Missing canvas getContext');
      }
      Object.defineProperty(proto, 'getContext', {
        configurable: true,
        value(this: HTMLCanvasElement | OffscreenCanvas, kind: string, attributes?: unknown) {
          if (faults.noContext && kind === 'webgl2') {
            return null;
          }
          const gl: unknown = Reflect.apply(native, this, [kind, attributes]);
          if (gl instanceof WebGL2RenderingContext) {
            if (!contexts.has(gl)) {
              contexts.add(gl);
              instrument(gl);
            }
            if (this instanceof HTMLCanvasElement) {
              canvasContexts.set(this, gl);
            }
          }
          return gl;
        },
      });
    }
    wrapContext(HTMLCanvasElement.prototype);
    if (typeof OffscreenCanvas !== 'undefined') {
      wrapContext(OffscreenCanvas.prototype);
    }

    function cssPixel(x: number, y: number): number[] {
      const ix = Math.floor((x * widthPx) / widthCss);
      const iy = Math.floor((y * heightPx) / heightCss);
      if (ix < 0 || iy < 0 || ix >= widthPx || iy >= heightPx) {
        throw new RangeError(`Pixel probe outside the captured image: ${x},${y}`);
      }
      const offset = ((heightPx - 1 - iy) * widthPx + ix) * 4;
      return [...pixels.subarray(offset, offset + 4)];
    }

    const lab: RuntimeLab = {
      api,
      layout,
      host,
      contexts,
      faults,
      trace,
      frames: [],
      submissions: [],
      states: [],
      get engine() {
        return engine;
      },
      get canvas() {
        return activeCanvas;
      },
      get gl() {
        return activeContext;
      },
      mount(options) {
        engine = api.mount(host, {
          reducedMotion: true,
          ...options,
          onFrame(id) {
            const gl = activeContext;
            widthPx = gl.drawingBufferWidth;
            heightPx = gl.drawingBufferHeight;
            widthCss = activeCanvas.clientWidth;
            heightCss = activeCanvas.clientHeight;
            const bytes = widthPx * heightPx * 4;
            if (pixels.length !== bytes) {
              pixels = new Uint8Array(bytes);
            }
            gl.readPixels(0, 0, widthPx, heightPx, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
            const stats = engine.getStats();
            if (stats.frameId !== id) {
              throw new Error('onFrame received a frame before its stats were published');
            }
            lab.frames.push(stats);
            lab.submissions.push(submission);
            submission = { calls: 0, triangles: 0, instances: 0 };
            options.onFrame?.(id);
          },
          onStateChange(state) {
            if (state !== 'ready') {
              submission = { calls: 0, triangles: 0, instances: 0 };
            }
            lab.states.push({ event: state, stats: engine.getStats() });
            options.onStateChange?.(state);
          },
        });
        activeCanvas = host.querySelector('canvas')!;
        activeContext = canvasContexts.get(activeCanvas)!;
        return engine;
      },
      pixel: cssPixel,
      area(x, y, width, height) {
        const data = [];
        for (let dy = 0; dy < height; dy++) {
          for (let dx = 0; dx < width; dx++) {
            data.push(...cssPixel(x + dx, y + dy));
          }
        }
        return data;
      },
      resetTrace() {
        trace.writes.length = trace.indexed.length = 0;
        trace.indexedOrders.length = trace.labelDraws.length = 0;
        trace.instancedRows = 0;
        trace.materialUploads =
          trace.labelUploads =
          trace.labelBytes =
          trace.createdBuffers =
          trace.deletedBuffers =
          trace.draws =
          trace.resolves =
          trace.reads =
          trace.requests =
          trace.rendererInfoQueries =
            0;
      },
      holdFrames(hold) {
        if (manual) {
          throw new Error('Use step() for manual frames');
        }
        holdingFrames = hold;
        if (!hold) {
          for (const [id, callback] of suspended) {
            resumed.set(
              id,
              frame((time) => {
                resumed.delete(id);
                callback(time);
              }),
            );
          }
          suspended.clear();
        }
      },
      step(ms = 0) {
        if (!manual) {
          throw new Error('Enable manual frames before mounting');
        }
        time += ms;
        // Defer new requests to the next tick, honoring cancellations within this one.
        for (const [id, callback] of [...suspended]) {
          if (suspended.delete(id)) {
            callback(time);
          }
        }
        return engine.getStats();
      },
      async ticks(count) {
        for (let i = 0; i < count; i++) {
          await new Promise<void>((done) => frame(() => done()));
        }
      },
      scene(offset = 0, count = 2, shift = 0) {
        const origin = { u: offset, v: -offset };
        const nodes = Array.from({ length: count }, (_, index) => ({
          id: `test-${index}`,
          containerId: 'root',
          footprint: [1, 1] as const,
          attributes: { color: '#b02020', metric: 0, lit: false, height: 1 },
        }));
        return {
          origin,
          nodes,
          placements: nodes.map(({ id }, index) => ({
            entityId: id,
            fragmentId: 'floor',
            u: offset + (index === 0 ? 1 : index === 1 ? 3 : 13) + shift,
            v: -offset + (index < 2 ? 1 : 13),
            baseZ: 0,
            heightEnvelope: 3,
          })),
          landmarks: [],
          fragments: [
            {
              ...origin,
              fragmentId: 'floor',
              logicalContainerId: 'root',
              spatialHostId: 'root',
              role: 'primary',
              spanU: 16,
              spanV: 16,
            },
          ],
          containers: [{ id: 'root', parentId: null }],
          corridors: [],
          edges: [],
          routes: [],
        };
      },
      pack() {
        const ref = { assembly: 'fixture', variant: 'default' };
        const paint = {
          id: 'paint',
          albedo: Uint8Array.of(255, 255, 255, 255),
          masks: Uint8Array.of(255, 0),
        };
        const glow = {
          id: 'glow',
          albedo: Uint8Array.of(240, 240, 240, 255),
          masks: Uint8Array.of(255, 255),
        };
        return {
          ...api.Prisms,
          id: 'runtime-test',
          node: ref,
          landmarkFallback: ref,
          materials: { tileWidth: 1, tileHeight: 1, tiles: [paint, glow] },
          assemblies: [
            {
              id: ref.assembly,
              variants: [
                {
                  id: ref.variant,
                  sizes: [
                    {
                      footprint: [1, 1],
                      heightEnvelope: 3,
                      ports: [{ id: 'side', side: 'vMin', u: 0.7, v: 0, z: 1 }],
                    },
                  ],
                  channels: [
                    { attribute: 'color', channel: 'color' },
                    { attribute: 'metric', channel: 'stage' },
                    { attribute: 'lit', channel: 'indicator' },
                    { attribute: 'height', channel: 'height' },
                  ],
                  coarseMaterial: 'paint',
                  planMaterial: 'glow',
                  stages: [
                    {
                      id: 'base',
                      threshold: 0,
                      boxes: [{ min: [0, 0, 0], max: [1, 1, 0.35], material: 'paint' }],
                    },
                    {
                      id: 'tower',
                      threshold: 0.5,
                      boxes: [
                        { min: [0, 0, 0], max: [1, 1, 0.35], material: 'paint' },
                        { min: [0.2, 0.2, 0.35], max: [0.8, 0.8, 1], material: 'glow' },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        };
      },
    };
    window.runtimeLab = lab;
  }
  await page.evaluate(initialize, manual);
}

/** Wait for the next successful frame (or any published frame when no ID is supplied). */
export async function rendered(page: Page, after = 0): Promise<void> {
  await waitForFrame(page, after, false);
}

/** Drive manual frames through asynchronous resize and shader setup without advancing time. */
export async function startFrames(page: Page, after = 0): Promise<void> {
  await waitForFrame(page, after, true);
}

async function waitForFrame(page: Page, after: number, manual: boolean): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(
          ({ after, manual }) => {
            const lab = window.runtimeLab;
            const stats = manual ? lab.step() : lab.engine.getStats();
            if (stats.state === 'failed') {
              throw new Error(stats.error?.message ?? 'Runtime backend failed');
            }
            return stats.frameId > after;
          },
          { after, manual },
        ),
      { timeout: 20_000 },
    )
    .toBe(true);
}
