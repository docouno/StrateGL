import { ISO_HEIGHT } from '../viewport/geometry.js';
import type { PolylineBatch, RenderFrame, ResourceId, SrgbColor } from './backend.js';
import {
  ATTRIBUTE_STRIDE,
  GROUND_STRIDE,
  INSTANCE_STRIDE,
  SEGMENT_STRIDE,
  VERTEX_STRIDE,
  type AtlasData,
  type ChunkData,
  type ChunkOrigin,
  type OverlayData,
  type TemplateData,
} from './descriptors.js';
import { groundShaders, lineShaders, resolveShaders, volumeShaders } from './shaders.js';
import { GLProgram, GLResources, WebGL2Error } from './webgl-resources.js';

const SPAN_STRIDE = 13;
const EMPTY: readonly never[] = [];

interface Mesh {
  buffer: WebGLBuffer;
  vao: WebGLVertexArrayObject;
  count: number;
}

interface GroundMesh extends Mesh {
  color: SrgbColor;
}

interface LineMesh extends GroundMesh {
  source: PolylineBatch;
  sectionDistances: WebGLBuffer | null;
  spanEndpoints: WebGLBuffer | null;
}

interface TemplateMesh {
  vertices: WebGLBuffer;
  indices: WebGLBuffer;
  indexType: number;
  count: number;
}

interface VolumeMesh extends Mesh {
  attributes: WebGLBuffer;
  templateId: ResourceId;
  materialId: ResourceId;
  template: TemplateMesh;
}

interface ChunkMesh {
  ground: GroundMesh[];
  lines: LineMesh[];
  volumes: VolumeMesh[];
}

type ViewUniforms = Record<
  'u_css' | 'u_zoom' | 'u_iso' | 'u_origin' | 'u_originResidual',
  WebGLUniformLocation | null
>;

// Reconstruct each shared cut in world space before converting to the owner's GPU chart.
function sectionPositions(
  source: Float32Array,
  distances: Float32Array,
  points: Float64Array,
  origin: ChunkOrigin,
): { segments: Float32Array; cuts: Float32Array } {
  const segments = new Float32Array(source);
  const cuts = new Float32Array(distances.length * 3);
  for (let row = 0; row < distances.length / 2; row++) {
    const span = row * 6;
    const length = Math.hypot(
      points[span + 3]! - points[span]!,
      points[span + 4]! - points[span + 1]!,
      points[span + 5]! - points[span + 2]!,
    );
    for (let side = 0; side < 2; side++) {
      const distance = distances[row * 2 + side]!;
      if (distance === 0) {
        continue;
      }
      cuts[span + side] = 1;
      const near = distance <= length / 2;
      const farDistance = near ? Math.fround(length - distance) : distance;
      const remaining = length - farDistance;
      // A rounded far distance can lose the entire short section. In that case
      // its submitted local endpoint still locates the cut to the input precision.
      if (!near && remaining <= 0) {
        continue;
      }
      const fraction = (remaining > 0 ? remaining : distance) / length;
      const fromStart = side === 0 ? near : !near;
      const first = fromStart ? span : span + 3;
      const last = fromStart ? span + 3 : span;
      for (let axis = 0; axis < 3; axis++) {
        const start = points[first + axis]!;
        const world = start + (points[last + axis]! - start) * fraction;
        const anchor = axis === 0 ? origin.originU : axis === 1 ? origin.originV : 0;
        const local = world - anchor;
        const k = row * SEGMENT_STRIDE + side * 3 + axis;
        segments[k] = local;
        if (axis < 2) {
          cuts[span + 2 + side * 2 + axis] = local - segments[k];
        }
      }
    }
  }
  return { segments, cuts };
}

function decode(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function premultiply([r, g, b, a]: SrgbColor): SrgbColor {
  return [decode(r) * a, decode(g) * a, decode(b) * a, a];
}

export class WebGLRenderer {
  readonly resources: GLResources;
  private readonly ground: GLProgram<(typeof groundShaders.uniforms)[number]>;
  private readonly lines: GLProgram<(typeof lineShaders.uniforms)[number]>;
  private readonly volumes: GLProgram<(typeof volumeShaders.uniforms)[number]>;
  private readonly resolve: GLProgram<(typeof resolveShaders.uniforms)[number]>;
  private readonly programs;
  private resolveVao!: WebGLVertexArrayObject;
  private framebuffer!: WebGLFramebuffer;
  private color!: WebGLTexture;
  private depth!: WebGLRenderbuffer;
  private linearFormat = 0;
  private width = 0;
  private height = 0;
  private outputAlpha = true;
  private outputPremultiplied = true;
  private readonly templates = new Map<ResourceId, TemplateMesh>();
  private readonly chunks = new Map<ResourceId, ChunkMesh>();
  private readonly overlays = new Map<ResourceId, LineMesh[]>();
  private albedo: WebGLTexture | null = null;
  private masks: WebGLTexture | null = null;
  private atlas: AtlasData | null = null;

  constructor(private readonly gl: WebGL2RenderingContext) {
    this.resources = new GLResources(gl);
    try {
      this.ground = new GLProgram(this.resources, groundShaders);
      this.lines = new GLProgram(this.resources, lineShaders);
      this.volumes = new GLProgram(this.resources, volumeShaders);
      this.resolve = new GLProgram(this.resources, resolveShaders);
      this.programs = [this.ground, this.lines, this.volumes, this.resolve] as const;
    } catch (error) {
      this.resources.dispose();
      throw error;
    }
  }

  poll(completionEnum: number | undefined): boolean {
    let ready = true;
    for (const program of this.programs) {
      ready = program.poll(this.gl, completionEnum) && ready;
    }
    return ready;
  }

  finish(): void {
    const { gl, resources } = this;
    for (const program of this.programs) {
      program.finish(resources);
    }
    const attributes = gl.getContextAttributes();
    this.outputAlpha = attributes?.alpha !== false;
    this.outputPremultiplied = attributes?.premultipliedAlpha !== false;
    const surface = gl as WebGL2RenderingContext & {
      readonly drawingBufferFormat?: number;
      drawingBufferStorage(format: number, width: number, height: number): void;
    };
    if (surface.drawingBufferFormat === gl.SRGB8_ALPHA8) {
      // The resolve already encodes sRGB, including premultiplication after encoding.
      surface.drawingBufferStorage(gl.RGBA8, gl.drawingBufferWidth, gl.drawingBufferHeight);
    }
    if (gl.drawingBufferColorSpace === 'display-p3') {
      gl.drawingBufferColorSpace = 'srgb';
    }
    const polygon = gl.getExtension('WEBGL_polygon_mode') as {
      polygonModeWEBGL(face: number, mode: number): void;
      FILL_WEBGL: number;
    } | null;
    polygon?.polygonModeWEBGL(gl.FRONT_AND_BACK, polygon.FILL_WEBGL);
    const clip = gl.getExtension('EXT_clip_control') as {
      clipControlEXT(origin: number, depth: number): void;
      LOWER_LEFT_EXT: number;
      NEGATIVE_ONE_TO_ONE_EXT: number;
    } | null;
    clip?.clipControlEXT(clip.LOWER_LEFT_EXT, clip.NEGATIVE_ONE_TO_ONE_EXT);
    // WebGL checks disabled active inputs against their generic attribute type even
    // when the shader skips the source endpoints. The prior owner may have used integers.
    for (let location = 8; location <= 11; location++) {
      gl.vertexAttrib4f(location, 0, 0, 0, 0);
    }
    this.resolveVao = resources.keep(gl.createVertexArray(), (vao) => gl.deleteVertexArray(vao));
    // The host may have disabled writes to the default framebuffer before handoff.
    // Set its draw destination once for this generation, before the first resolve.
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.drawBuffers([gl.BACK]);
    // Both formats blend in linear space. Encoding the 8-bit target in sRGB
    // preserves dark colors that would be rounded away in a linear RGBA8 target.
    this.linearFormat = gl.getExtension('EXT_color_buffer_float') ? gl.RGBA16F : gl.SRGB8_ALPHA8;
    this.framebuffer = resources.keep(gl.createFramebuffer(), (f) => gl.deleteFramebuffer(f));
    this.color = this.texture(gl.NEAREST);
    this.depth = resources.keep(gl.createRenderbuffer(), (r) => gl.deleteRenderbuffer(r));
    resources.check('Initialize renderer');
  }

  private texture(filter: number): WebGLTexture {
    const gl = this.gl;
    const texture = this.resources.keep(gl.createTexture(), (t) => gl.deleteTexture(t));
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  setAtlas(atlas: AtlasData | null): void {
    const { gl, resources } = this;
    if (this.albedo) {
      resources.remove(this.albedo);
    }
    if (this.masks) {
      resources.remove(this.masks);
    }
    this.albedo = null;
    this.masks = null;
    this.atlas = atlas;
    if (atlas) {
      const { width, height, albedo, masks } = atlas.source;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      this.albedo = this.texture(gl.LINEAR);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.SRGB8_ALPHA8,
        width,
        height,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        albedo,
      );
      this.masks = this.texture(gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, width, height, 0, gl.RG, gl.UNSIGNED_BYTE, masks);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      resources.check('Upload material atlas');
    }
  }

  private upload(
    target: number,
    data: Float32Array | Uint16Array | Uint32Array,
    usage: number,
  ): WebGLBuffer {
    const gl = this.gl;
    const buffer = this.resources.keep(gl.createBuffer(), (b) => gl.deleteBuffer(b));
    gl.bindBuffer(target, buffer);
    gl.bufferData(target, data, usage);
    return buffer;
  }

  setTemplate(id: ResourceId, data: TemplateData | null): void {
    const { gl, resources } = this;
    const old = this.templates.get(id);
    if (data) {
      gl.bindVertexArray(null);
      const { vertices, indices } = data.source;
      // WebGL reserves the maximum value of the index type for primitive restart.
      const elementData =
        indices.BYTES_PER_ELEMENT === 2 && indices.includes(0xffff)
          ? new Uint32Array(indices)
          : indices;
      const mesh: TemplateMesh = {
        vertices: this.upload(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW),
        indices: this.upload(gl.ELEMENT_ARRAY_BUFFER, elementData, gl.STATIC_DRAW),
        indexType: elementData.BYTES_PER_ELEMENT === 2 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT,
        count: elementData.length,
      };
      this.templates.set(id, mesh);
      if (old) {
        for (const chunk of this.chunks.values()) {
          for (const volume of chunk.volumes) {
            if (volume.templateId === id) {
              gl.bindVertexArray(volume.vao);
              this.templateInputs(mesh);
              volume.template = mesh;
            }
          }
        }
      }
      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    } else {
      this.templates.delete(id);
    }
    if (old) {
      resources.remove(old.vertices);
      resources.remove(old.indices);
    }
    resources.check('Update volume template');
  }

  private attribute(
    location: number,
    size: number,
    stride: number,
    offset: number,
    divisor: number,
  ): void {
    const gl = this.gl;
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, size, gl.FLOAT, false, 4 * stride, 4 * offset);
    gl.vertexAttribDivisor(location, divisor);
  }

  private templateInputs(template: TemplateMesh): void {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, template.vertices);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, template.indices);
    this.attribute(0, 3, VERTEX_STRIDE, 0, 0);
    this.attribute(1, 3, VERTEX_STRIDE, 3, 0);
    this.attribute(2, 2, VERTEX_STRIDE, 6, 0);
  }

  private mesh(data: Float32Array, stride: number): Mesh {
    const gl = this.gl;
    const vao = this.resources.keep(gl.createVertexArray(), (v) => gl.deleteVertexArray(v));
    gl.bindVertexArray(vao);
    const buffer = this.upload(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    return { vao, buffer, count: data.length / stride };
  }

  private spanBuffer(points: Float64Array, origin: ChunkOrigin): WebGLBuffer {
    // Pack the forward vector before rounding, both local endpoints and their XY low words.
    const packed = new Float32Array((points.length / 6) * SPAN_STRIDE);
    for (let i = 0, j = 0; i < points.length; i += 6, j += SPAN_STRIDE) {
      for (let axis = 0; axis < 3; axis++) {
        const anchor = axis === 0 ? origin.originU : axis === 1 ? origin.originV : 0;
        const start = points[i + axis]!;
        const end = points[i + axis + 3]!;
        const localStart = start - anchor;
        const localEnd = end - anchor;
        packed[j + axis] = end - start;
        packed[j + 3 + axis] = localStart;
        packed[j + 6 + axis] = localEnd;
        if (axis < 2) {
          packed[j + 9 + axis] = localStart - packed[j + 3 + axis]!;
          packed[j + 11 + axis] = localEnd - packed[j + 6 + axis]!;
        }
      }
    }
    const buffer = this.upload(this.gl.ARRAY_BUFFER, packed, this.gl.STATIC_DRAW);
    this.attribute(7, 3, SPAN_STRIDE, 0, 1);
    this.attribute(8, 3, SPAN_STRIDE, 3, 1);
    this.attribute(9, 3, SPAN_STRIDE, 6, 1);
    this.attribute(10, 4, SPAN_STRIDE, 9, 1);
    return buffer;
  }

  private lineMeshes(lines: readonly PolylineBatch[], origin: ChunkOrigin): LineMesh[] {
    return lines.map((source) => {
      const positions =
        source.sectionDistances && source.spanEndpoints
          ? sectionPositions(source.segments, source.sectionDistances, source.spanEndpoints, origin)
          : null;
      const mesh = this.mesh(positions?.segments ?? source.segments, SEGMENT_STRIDE);
      for (let i = 0; i < 4; i++) {
        this.attribute(i, 3, SEGMENT_STRIDE, i * 3, 1);
      }
      this.attribute(4, 1, SEGMENT_STRIDE, 12, 1);
      let sectionDistances: WebGLBuffer | null = null;
      if (source.sectionDistances) {
        const stream = positions?.cuts ?? source.sectionDistances;
        sectionDistances = this.upload(this.gl.ARRAY_BUFFER, stream, this.gl.STATIC_DRAW);
        this.attribute(6, 2, positions ? 6 : 2, 0, 1);
        if (positions) {
          this.attribute(11, 4, 6, 2, 1);
        }
      }
      return {
        ...mesh,
        source,
        color: premultiply(source.color),
        sectionDistances,
        spanEndpoints: source.spanEndpoints ? this.spanBuffer(source.spanEndpoints, origin) : null,
      };
    });
  }

  private removeMeshes(meshes: readonly Mesh[]): void {
    for (const mesh of meshes) {
      this.resources.remove(mesh.vao);
      this.resources.remove(mesh.buffer);
    }
  }

  private removeLines(lines: readonly LineMesh[]): void {
    this.removeMeshes(lines);
    for (const line of lines) {
      if (line.sectionDistances) {
        this.resources.remove(line.sectionDistances);
      }
      if (line.spanEndpoints) {
        this.resources.remove(line.spanEndpoints);
      }
    }
  }

  setChunk(id: ResourceId, data: ChunkData | null, attributesOnly = false): void {
    const gl = this.gl;
    const old = this.chunks.get(id);
    if (attributesOnly && old && data) {
      const batches = data.source.volumes ?? EMPTY;
      for (let i = 0; i < old.volumes.length; i++) {
        gl.bindBuffer(gl.ARRAY_BUFFER, old.volumes[i]!.attributes);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, batches[i]!.attributes);
      }
    } else {
      if (old) {
        this.removeMeshes(old.ground);
        this.removeLines(old.lines);
        this.removeMeshes(old.volumes);
        for (const volume of old.volumes) {
          this.resources.remove(volume.attributes);
        }
        this.chunks.delete(id);
      }
      if (data) {
        const { source } = data;
        const ground = (source.ground ?? EMPTY).map((batch) => {
          const mesh = this.mesh(batch.rectangles, GROUND_STRIDE);
          this.attribute(0, 4, GROUND_STRIDE, 0, 1);
          return { ...mesh, color: premultiply(batch.color) };
        });
        const lines = this.lineMeshes(source.polylines ?? EMPTY, source);
        const volumes = (source.volumes ?? EMPTY).map((batch) => {
          const mesh = this.mesh(batch.geometry, INSTANCE_STRIDE);
          this.attribute(3, 3, INSTANCE_STRIDE, 0, 1);
          this.attribute(4, 3, INSTANCE_STRIDE, 3, 1);
          const attributes = this.upload(gl.ARRAY_BUFFER, batch.attributes, gl.DYNAMIC_DRAW);
          this.attribute(5, 4, ATTRIBUTE_STRIDE, 0, 1);
          const template = this.templates.get(batch.template)!;
          this.templateInputs(template);
          return {
            ...mesh,
            attributes,
            template,
            templateId: batch.template,
            materialId: batch.material,
          };
        });
        gl.bindVertexArray(null);
        this.chunks.set(id, { ground, lines, volumes });
      }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    this.resources.check('Update render chunk');
  }

  setOverlay(id: ResourceId, overlay: OverlayData | null): void {
    const old = this.overlays.get(id);
    if (old) {
      this.removeLines(old);
      this.overlays.delete(id);
    }
    if (overlay) {
      this.overlays.set(id, this.lineMeshes(overlay.polylines, overlay));
    }
    this.gl.bindVertexArray(null);
    this.gl.bindBuffer(this.gl.ARRAY_BUFFER, null);
    this.resources.check('Update render overlay');
  }

  private target(width: number, height: number): void {
    const { gl, resources } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    if (this.width === width && this.height === height) {
      return;
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, this.color);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      this.linearFormat,
      width,
      height,
      0,
      gl.RGBA,
      this.linearFormat === gl.RGBA16F ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
      null,
    );
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.color, 0);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindRenderbuffer(gl.RENDERBUFFER, this.depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, width, height);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.depth);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    resources.check('Resize render target');
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new WebGL2Error('GPU_RESOURCE_FAILED', 'Linear framebuffer is incomplete');
    }
    this.width = width;
    this.height = height;
  }

  private view(
    locations: ViewUniforms,
    width: number,
    height: number,
    zoom: number,
    iso: boolean,
  ): void {
    const gl = this.gl;
    gl.uniform2f(locations.u_css, width, height);
    gl.uniform1f(locations.u_zoom, zoom);
    gl.uniform1i(locations.u_iso, iso ? 1 : 0);
  }

  private origin(u: ViewUniforms, du: number, dv: number): void {
    const hiU = Math.fround(du);
    const hiV = Math.fround(dv);
    this.gl.uniform2f(u.u_origin, hiU, hiV);
    this.gl.uniform2f(u.u_originResidual, du - hiU, dv - hiV);
  }

  private linePass(
    ids: readonly ResourceId[],
    chunks: ReadonlyMap<ResourceId, ChunkData>,
    centerU: number,
    centerV: number,
    w: number,
    h: number,
    zoom: number,
    iso: boolean,
    overlay: boolean,
  ): void {
    const { gl, lines } = this;
    const u = lines.locations;
    gl.useProgram(lines.program);
    this.view(u, w, h, zoom, iso);
    gl.uniform2f(u.u_cssPerPixel, w / this.width, h / this.height);
    const pitch = zoom * (iso ? Math.sqrt(1.25) : 1);
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      const meshes = (overlay ? this.overlays.get(id) : this.chunks.get(id)?.lines) ?? EMPTY;
      if (meshes.length === 0) {
        continue;
      }
      const { source } = chunks.get(id)!;
      this.origin(u, source.originU - centerU, source.originV - centerV);
      for (let j = 0; j < meshes.length; j++) {
        const mesh = meshes[j]!;
        const { width, widthUnit, dash } = mesh.source;
        const c = mesh.color;
        if (mesh.count === 0) {
          continue;
        }
        gl.uniform4f(u.u_color, c[0], c[1], c[2], c[3]);
        gl.uniform1f(u.u_width, Math.max(1, width * (widthUnit === 'world' ? pitch : 1)));
        if (!mesh.sectionDistances) {
          gl.vertexAttrib2f(6, 0, 0);
        }
        if (!mesh.spanEndpoints) {
          gl.vertexAttrib3f(7, 0, 0, 0);
        }
        const on = dash?.onCss ?? 0;
        const off = dash?.offCss ?? 0;
        const period = on + off;
        gl.uniform2f(u.u_dash, on, off);
        gl.uniform1f(u.u_dashPeriod, period);
        if (dash) {
          // Use the CSS period before uniform conversion. Quantizing the period
          // here would accumulate error with every cycle along the original path.
          const word = 2 ** 32;
          const cycles = ((pitch % period) / period) * word;
          const hi = Math.floor(cycles);
          gl.uniform2ui(u.u_phasePerStep, hi, Math.floor((cycles - hi) * word));
        }
        gl.bindVertexArray(mesh.vao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, mesh.count);
      }
    }
  }

  private volumePass(
    ids: readonly ResourceId[],
    chunks: ReadonlyMap<ResourceId, ChunkData>,
    centerU: number,
    centerV: number,
    w: number,
    h: number,
    zoom: number,
    iso: boolean,
  ): void {
    if (!this.atlas) {
      return;
    }
    const { gl, volumes } = this;
    const u = volumes.locations;
    const { width, height } = this.atlas.source;
    let far = Infinity,
      near = -Infinity;
    for (let i = 0; i < ids.length; i++) {
      const { source, bounds } = chunks.get(ids[i]!)!;
      if (!bounds) {
        continue;
      }
      const offset = iso ? ISO_HEIGHT * (source.originU - centerU + (source.originV - centerV)) : 0;
      const low = iso ? ISO_HEIGHT * (bounds.minU + bounds.minV) + bounds.minZ : bounds.minZ;
      const high = iso ? ISO_HEIGHT * (bounds.maxU + bounds.maxV) + bounds.maxZ : bounds.maxZ;
      far = Math.min(far, offset + low);
      near = Math.max(near, offset + high);
    }
    if (far === Infinity) {
      return;
    }
    const center = far / 2 + near / 2;
    // Keep an interior margin so a rounded extreme never clips an outer face.
    const scale = 1.98 / Math.max(near - far, 1);

    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.depthFunc(gl.LESS);
    gl.disable(gl.BLEND);
    gl.useProgram(volumes.program);
    this.view(u, w, h, zoom, iso);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindSampler(0, null);
    gl.bindTexture(gl.TEXTURE_2D, this.albedo);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindSampler(1, null);
    gl.bindTexture(gl.TEXTURE_2D, this.masks);
    gl.uniform1i(u.u_albedo, 0);
    gl.uniform1i(u.u_masks, 1);

    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      const meshes = this.chunks.get(id)!.volumes;
      if (meshes.length === 0) {
        continue;
      }
      const { source } = chunks.get(id)!;
      const du = source.originU - centerU,
        dv = source.originV - centerV;
      this.origin(u, du, dv);
      gl.uniform2f(u.u_depth, scale, ((iso ? ISO_HEIGHT * (du + dv) : 0) - center) * scale);
      for (let j = 0; j < meshes.length; j++) {
        const mesh = meshes[j]!;
        if (mesh.count === 0) {
          continue;
        }
        const region = this.atlas.materials.get(mesh.materialId)!;
        gl.uniform4f(
          u.u_region,
          (region.x + 0.5) / width,
          (region.y + 0.5) / height,
          (region.x + region.width - 0.5) / width,
          (region.y + region.height - 0.5) / height,
        );
        gl.bindVertexArray(mesh.vao);
        gl.drawElementsInstanced(
          gl.TRIANGLES,
          mesh.template.count,
          mesh.template.indexType,
          0,
          mesh.count,
        );
      }
    }
  }

  draw(frame: RenderFrame, chunks: ReadonlyMap<ResourceId, ChunkData>): void {
    const { gl, ground, resolve } = this;
    const { widthPx, heightPx, background, chunks: ids } = frame;
    const { centerU, centerV, widthCss: w, heightCss: h, mode, zoom } = frame.camera;
    const iso = mode === 'isometric';
    const scale = iso ? zoom / 2 : zoom;
    this.target(widthPx, heightPx);

    gl.viewport(0, 0, widthPx, heightPx);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.RASTERIZER_DISCARD);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
    gl.disable(gl.SAMPLE_COVERAGE);
    gl.disable(gl.DITHER);
    gl.colorMask(true, true, true, true);
    gl.depthRange(0, 1);
    gl.depthMask(true);
    gl.clearDepth(1);
    const a = background[3];
    gl.clearColor(
      decode(background[0]) * a,
      decode(background[1]) * a,
      decode(background[2]) * a,
      a,
    );
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // All ground comes before any corridor, including across chunk boundaries.
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const u = ground.locations;
    gl.useProgram(ground.program);
    this.view(u, w, h, scale, iso);
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      const { source } = chunks.get(id)!;
      const meshes = this.chunks.get(id)!.ground;
      if (meshes.length === 0) {
        continue;
      }
      this.origin(u, source.originU - centerU, source.originV - centerV);
      for (let j = 0; j < meshes.length; j++) {
        const mesh = meshes[j]!;
        const c = mesh.color;
        if (mesh.count === 0) {
          continue;
        }
        gl.uniform4f(u.u_color, c[0], c[1], c[2], c[3]);
        gl.bindVertexArray(mesh.vao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, mesh.count);
      }
    }
    this.linePass(ids, chunks, centerU, centerV, w, h, scale, iso, false);
    this.volumePass(ids, chunks, centerU, centerV, w, h, scale, iso);

    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    this.linePass(ids, chunks, centerU, centerV, w, h, scale, iso, true);

    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(this.resolveVao);
    gl.useProgram(resolve.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindSampler(0, null);
    gl.bindTexture(gl.TEXTURE_2D, this.color);
    gl.uniform1i(resolve.locations.u_linear, 0);
    gl.uniform1i(resolve.locations.u_alpha, this.outputAlpha ? 1 : 0);
    gl.uniform1i(resolve.locations.u_premultiply, this.outputPremultiplied ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
  }

  dispose(): void {
    this.resources.dispose();
  }
}
