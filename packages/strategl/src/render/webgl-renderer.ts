import { srgbToLinear } from '../color.js';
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
import {
  createGroundShaders,
  createLineShaders,
  createResolveShaders,
  createVolumeShaders,
  type GroundUniform,
  type LineUniform,
  type ResolveUniform,
  type ViewUniform,
  type VolumeUniform,
} from './shaders.js';
import { GLProgram, GLResources, WebGL2Error } from './webgl-resources.js';

const LINE_STRIDE = 24;
const CUT_POSITION_WORDS = 12;
const VOLUME_INSTANCE_STRIDE = 15;
const EMPTY: readonly never[] = [];

interface Mesh {
  buffer: WebGLBuffer;
  vao: WebGLVertexArrayObject;
  count: number;
}

interface GroundMesh extends Mesh {
  linearColor: ReturnType<typeof premultiply>;
}

interface LineMesh extends GroundMesh {
  source: PolylineBatch;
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

type ViewUniforms = Record<ViewUniform, WebGLUniformLocation | null>;

// A shared t must produce the same world point before either chunk subtracts its origin.
function pointAt(start: number, end: number, t: number): number {
  if (t === 0) {
    return start;
  }
  if (t === 1) {
    return end;
  }
  return t <= 0.5 ? start + t * (end - start) : end + (1 - t) * (start - end);
}

// Each endpoint stores local U, local V and projected height in high and low words.
function packEndpoints(
  data: Float32Array,
  offset: number,
  axis: number,
  start: number,
  end: number,
  origin: number,
): void {
  const localStart = axis === 2 ? ISO_HEIGHT * start : start - origin;
  const localEnd = axis === 2 ? ISO_HEIGHT * end : end - origin;
  const startHi = Math.fround(localStart);
  const endHi = Math.fround(localEnd);
  data[offset + axis] = startHi;
  data[offset + 3 + axis] = endHi;
  data[offset + 6 + axis] = localStart - startHi;
  data[offset + 9 + axis] = localEnd - endHi;
}

// Cancel the isometric viewing direction in Float64 before GPU conversion.
function packDirection(
  data: Float32Array,
  offset: number,
  du: number,
  dv: number,
  dz: number,
): void {
  const diagonal = du - dv;
  const mean = 0.5 * (du + dv);
  const vertical = mean - ISO_HEIGHT * dz;
  const scale = Math.max(Math.abs(diagonal), Math.abs(mean), Math.abs(vertical)) || 1;
  data[offset] = diagonal / scale;
  data[offset + 1] = mean / scale;
  data[offset + 2] = vertical / scale;
}

function packVolumes(geometry: Float64Array): Float32Array {
  const count = geometry.length / INSTANCE_STRIDE;
  const packed = new Float32Array(count * VOLUME_INSTANCE_STRIDE);
  for (let i = 0, j = 0; i < geometry.length; i += INSTANCE_STRIDE, j += VOLUME_INSTANCE_STRIDE) {
    const u = geometry[i]!;
    const v = geometry[i + 1]!;
    const z = geometry[i + 2]!;
    const su = geometry[i + 3]!;
    const sv = geometry[i + 4]!;
    const sz = geometry[i + 5]!;
    const uHi = Math.fround(u);
    const vHi = Math.fround(v);
    const zHi = Math.fround(z);
    const suHi = Math.fround(su);
    const svHi = Math.fround(sv);
    const szHi = Math.fround(sz);
    packed[j] = uHi;
    packed[j + 1] = vHi;
    packed[j + 2] = zHi;
    packed[j + 3] = u - uHi;
    packed[j + 4] = v - vHi;
    packed[j + 5] = z - zHi;
    packed[j + 6] = suHi;
    packed[j + 7] = svHi;
    packed[j + 8] = szHi;
    packed[j + 9] = su - suHi;
    packed[j + 10] = sv - svHi;
    packed[j + 11] = sz - szHi;
    // Preserve mixed normal directions even when an inverse scale would overflow.
    packed[j + 12] = Math.log2(su);
    packed[j + 13] = Math.log2(sv);
    packed[j + 14] = Math.log2(sz);
  }
  return packed;
}

function premultiply([r, g, b, a]: SrgbColor) {
  return [srgbToLinear(r) * a, srgbToLinear(g) * a, srgbToLinear(b) * a, a] as const;
}

export class WebGLRenderer {
  readonly resources: GLResources;
  private readonly ground: GLProgram<GroundUniform>;
  private readonly lines: GLProgram<LineUniform>;
  private readonly volumes: GLProgram<VolumeUniform>;
  private readonly resolve: GLProgram<ResolveUniform>;
  private readonly programs;
  private resolveVao!: WebGLVertexArrayObject;
  private framebuffer!: WebGLFramebuffer;
  private color!: WebGLTexture;
  private depth!: WebGLRenderbuffer;
  private linearFormat = 0;
  private width = 0;
  private height = 0;
  private readonly templates = new Map<ResourceId, TemplateMesh>();
  private readonly chunks = new Map<ResourceId, ChunkMesh>();
  private readonly overlays = new Map<ResourceId, LineMesh[]>();
  private albedo: WebGLTexture | null = null;
  private masks: WebGLTexture | null = null;
  private atlas: AtlasData | null = null;
  private attributeScratch: Float32Array | null = null;

  constructor(private readonly gl: WebGL2RenderingContext) {
    this.resources = new GLResources(gl);
    try {
      this.ground = new GLProgram(this.resources, createGroundShaders());
      this.lines = new GLProgram(this.resources, createLineShaders());
      this.volumes = new GLProgram(this.resources, createVolumeShaders());
      this.resolve = new GLProgram(this.resources, createResolveShaders());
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
    this.resolveVao = resources.keep(gl.createVertexArray(), (vao) => gl.deleteVertexArray(vao));
    // The host may have disabled writes to the default framebuffer before handoff.
    // Set its draw destination once for this generation, before the first resolve.
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.drawBuffers([gl.BACK]);
    // These settings are shared by every pass for the lifetime of this context generation.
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
    gl.depthFunc(gl.LESS);
    gl.clearDepth(1);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindSampler(0, null);
    gl.bindSampler(1, null);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

    gl.useProgram(this.volumes.program);
    gl.uniform1i(this.volumes.locations.u_albedo, 0);
    gl.uniform1i(this.volumes.locations.u_masks, 1);
    const attributes = gl.getContextAttributes();
    gl.useProgram(this.resolve.program);
    gl.uniform1i(this.resolve.locations.u_linear, 0);
    gl.uniform1i(this.resolve.locations.u_alpha, attributes?.alpha === false ? 0 : 1);
    gl.uniform1i(
      this.resolve.locations.u_premultiply,
      attributes?.premultipliedAlpha === false ? 0 : 1,
    );
    gl.useProgram(null);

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

  private decodeAttributes(attributes: Float32Array): Float32Array {
    if (!this.attributeScratch || this.attributeScratch.length < attributes.length) {
      this.attributeScratch = new Float32Array(attributes.length);
    }
    const out = this.attributeScratch.subarray(0, attributes.length);
    for (let i = 0; i < attributes.length; i += ATTRIBUTE_STRIDE) {
      out[i] = srgbToLinear(attributes[i]!);
      out[i + 1] = srgbToLinear(attributes[i + 1]!);
      out[i + 2] = srgbToLinear(attributes[i + 2]!);
      out[i + 3] = attributes[i + 3]!;
    }
    return out;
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
      const indexType = elementData.BYTES_PER_ELEMENT === 2 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT;
      if (old) {
        gl.bindBuffer(gl.ARRAY_BUFFER, old.vertices);
        gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, old.indices);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, elementData, gl.STATIC_DRAW);
        old.indexType = indexType;
        old.count = elementData.length;
      } else {
        this.templates.set(id, {
          vertices: this.upload(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW),
          indices: this.upload(gl.ELEMENT_ARRAY_BUFFER, elementData, gl.STATIC_DRAW),
          indexType,
          count: elementData.length,
        });
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    } else if (old) {
      this.templates.delete(id);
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

  private lineMeshes(lines: readonly PolylineBatch[], origin: ChunkOrigin): LineMesh[] {
    return lines.map((source) => {
      const rows = source.segments;
      let cutOffset = 0;
      for (let i = 0; i < rows.length; i += SEGMENT_STRIDE) {
        if (rows[i + 13] !== 0 || rows[i + 14] !== 1) {
          cutOffset = LINE_STRIDE;
          break;
        }
      }
      // Whole spans reuse their original endpoints as both VAO inputs.
      const stride = cutOffset ? LINE_STRIDE + CUT_POSITION_WORDS : LINE_STRIDE;
      const data = new Float32Array((rows.length / SEGMENT_STRIDE) * stride);
      for (let i = 0, j = 0; i < rows.length; i += SEGMENT_STRIDE, j += stride) {
        const t0 = rows[i + 13]!;
        const t1 = rows[i + 14]!;
        for (let axis = 0; axis < 3; axis++) {
          const start = rows[i + axis]!;
          const end = rows[i + 3 + axis]!;
          const anchor = axis === 0 ? origin.originU : axis === 1 ? origin.originV : 0;
          packEndpoints(data, j, axis, start, end, anchor);
          if (cutOffset) {
            packEndpoints(
              data,
              j + cutOffset,
              axis,
              pointAt(start, end, t0),
              pointAt(start, end, t1),
              anchor,
            );
          }
        }
        const du = rows[i + 3]! - rows[i]!;
        const dv = rows[i + 4]! - rows[i + 1]!;
        const dz = rows[i + 5]! - rows[i + 2]!;
        packDirection(data, j + 12, du, dv, dz);
        packDirection(data, j + 15, rows[i + 6]!, rows[i + 7]!, rows[i + 8]!);
        packDirection(data, j + 18, rows[i + 9]!, rows[i + 10]!, rows[i + 11]!);
        const prefix = rows[i + 12]!;
        const prefixHi = Math.fround(prefix);
        data[j + 21] = prefixHi;
        data[j + 22] = prefix - prefixHi;
        const axial = dz === 0 && (du === 0) !== (dv === 0);
        data[j + 23] = Number(t0 > 0) + 2 * Number(t1 < 1) + 4 * Number(axial);
      }
      const mesh = this.mesh(data, stride);
      this.attribute(0, 3, stride, cutOffset, 1);
      this.attribute(1, 3, stride, cutOffset + 3, 1);
      this.attribute(2, 3, stride, 15, 1);
      this.attribute(3, 3, stride, 18, 1);
      this.attribute(4, 3, stride, 21, 1);
      this.attribute(5, 3, stride, 12, 1);
      this.attribute(6, 3, stride, 0, 1);
      this.attribute(7, 3, stride, 3, 1);
      this.attribute(8, 3, stride, 6, 1);
      this.attribute(9, 3, stride, 9, 1);
      this.attribute(10, 3, stride, cutOffset + 6, 1);
      this.attribute(11, 3, stride, cutOffset + 9, 1);
      return { ...mesh, source, linearColor: premultiply(source.color) };
    });
  }

  private removeMeshes(meshes: readonly Mesh[]): void {
    for (const mesh of meshes) {
      this.resources.remove(mesh.vao);
      this.resources.remove(mesh.buffer);
    }
  }

  updateChunkAttributes(id: ResourceId, data: ChunkData): void {
    const gl = this.gl;
    const volumes = this.chunks.get(id)!.volumes;
    const batches = data.source.volumes ?? EMPTY;
    for (let i = 0; i < volumes.length; i++) {
      gl.bindBuffer(gl.ARRAY_BUFFER, volumes[i]!.attributes);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.decodeAttributes(batches[i]!.attributes));
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    this.resources.check('Update volume attributes');
  }

  setChunk(id: ResourceId, data: ChunkData | null): void {
    const gl = this.gl;
    const old = this.chunks.get(id);
    if (old) {
      this.removeMeshes(old.ground);
      this.removeMeshes(old.lines);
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
        return { ...mesh, linearColor: premultiply(batch.color) };
      });
      const lines = this.lineMeshes(source.polylines ?? EMPTY, source);
      const volumes = (source.volumes ?? EMPTY).map((batch) => {
        const mesh = this.mesh(packVolumes(batch.geometry), VOLUME_INSTANCE_STRIDE);
        this.attribute(3, 3, VOLUME_INSTANCE_STRIDE, 0, 1);
        this.attribute(4, 3, VOLUME_INSTANCE_STRIDE, 3, 1);
        this.attribute(5, 3, VOLUME_INSTANCE_STRIDE, 6, 1);
        this.attribute(6, 3, VOLUME_INSTANCE_STRIDE, 9, 1);
        this.attribute(7, 3, VOLUME_INSTANCE_STRIDE, 12, 1);
        const attributes = this.upload(
          gl.ARRAY_BUFFER,
          this.decodeAttributes(batch.attributes),
          gl.DYNAMIC_DRAW,
        );
        this.attribute(8, 4, ATTRIBUTE_STRIDE, 0, 1);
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
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    this.resources.check('Update render chunk');
  }

  setOverlay(id: ResourceId, overlay: OverlayData | null): void {
    const old = this.overlays.get(id);
    if (old) {
      this.removeMeshes(old);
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

  private groundPass(
    ids: readonly ResourceId[],
    chunks: ReadonlyMap<ResourceId, ChunkData>,
    centerU: number,
    centerV: number,
    w: number,
    h: number,
    zoom: number,
    iso: boolean,
  ): void {
    const { gl, ground } = this;
    const u = ground.locations;
    let active = false;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      const meshes = this.chunks.get(id)!.ground;
      if (meshes.length === 0) {
        continue;
      }
      const { source } = chunks.get(id)!;
      let originSent = false;
      for (let j = 0; j < meshes.length; j++) {
        const mesh = meshes[j]!;
        if (mesh.count === 0) {
          continue;
        }
        if (!active) {
          gl.disable(gl.DEPTH_TEST);
          gl.depthMask(false);
          gl.enable(gl.BLEND);
          gl.useProgram(ground.program);
          this.view(u, w, h, zoom, iso);
          active = true;
        }
        if (!originSent) {
          this.origin(u, source.originU - centerU, source.originV - centerV);
          originSent = true;
        }
        const c = mesh.linearColor;
        gl.uniform4f(u.u_color, c[0], c[1], c[2], c[3]);
        gl.bindVertexArray(mesh.vao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, mesh.count);
      }
    }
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
    if (overlay && this.overlays.size === 0) {
      return;
    }
    const { gl, lines } = this;
    const u = lines.locations;
    const pitch = zoom * (iso ? Math.sqrt(1.25) : 1);
    let active = false;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      const meshes = (overlay ? this.overlays.get(id) : this.chunks.get(id)?.lines) ?? EMPTY;
      if (meshes.length === 0) {
        continue;
      }
      const { source } = chunks.get(id)!;
      let originSent = false;
      for (let j = 0; j < meshes.length; j++) {
        const mesh = meshes[j]!;
        if (mesh.count === 0) {
          continue;
        }
        if (!active) {
          gl.disable(gl.DEPTH_TEST);
          gl.depthMask(false);
          gl.enable(gl.BLEND);
          gl.useProgram(lines.program);
          this.view(u, w, h, zoom, iso);
          gl.uniform2f(u.u_cssPerPixel, w / this.width, h / this.height);
          active = true;
        }
        if (!originSent) {
          this.origin(u, source.originU - centerU, source.originV - centerV);
          originSent = true;
        }
        const { width, widthUnit, dash } = mesh.source;
        const c = mesh.linearColor;
        gl.uniform4f(u.u_color, c[0], c[1], c[2], c[3]);
        gl.uniform1f(u.u_width, Math.max(1, width * (widthUnit === 'world' ? pitch : 1)));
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
    let baseOriginU = 0;
    let baseOriginV = 0;
    let hasVolumes = false;
    let far = Infinity;
    let near = -Infinity;
    for (let i = 0; i < ids.length; i++) {
      const { source, bounds } = chunks.get(ids[i]!)!;
      if (!bounds) {
        continue;
      }
      if (!hasVolumes) {
        baseOriginU = source.originU;
        baseOriginV = source.originV;
        hasVolumes = true;
      }
      const offset = iso
        ? ISO_HEIGHT * (source.originU - baseOriginU + (source.originV - baseOriginV))
        : 0;
      const low = (iso ? ISO_HEIGHT * (bounds.minU + bounds.minV) : 0) + bounds.minZ;
      const high = (iso ? ISO_HEIGHT * (bounds.maxU + bounds.maxV) : 0) + bounds.maxZ;
      far = Math.min(far, offset + low);
      near = Math.max(near, offset + high);
    }
    if (!hasVolumes) {
      return;
    }
    const center = 0.5 * (far + near);
    // Keep an interior margin so a rounded extreme never clips an outer face.
    const depthScale = 1.98 / Math.max(near - far, 1);

    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.useProgram(volumes.program);
    this.view(u, w, h, zoom, iso);
    gl.uniform1f(u.u_depthScale, depthScale);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.albedo);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.masks);

    let lastMaterial: ResourceId | null = null;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      const meshes = this.chunks.get(id)!.volumes;
      if (meshes.length === 0) {
        continue;
      }
      const { source, bounds } = chunks.get(id)!;
      if (!bounds) {
        continue;
      }
      this.origin(u, source.originU - centerU, source.originV - centerV);
      const offset = iso
        ? ISO_HEIGHT * (source.originU - baseOriginU + (source.originV - baseOriginV))
        : 0;
      const shift = offset - center;
      const shiftHi = Math.fround(shift);
      gl.uniform2f(u.u_depthShift, shiftHi, shift - shiftHi);
      for (let j = 0; j < meshes.length; j++) {
        const mesh = meshes[j]!;
        if (mesh.count === 0) {
          continue;
        }
        if (mesh.materialId !== lastMaterial) {
          const region = this.atlas.uvRegions.get(mesh.materialId)!;
          gl.uniform4f(u.u_region, region[0], region[1], region[2], region[3]);
          lastMaterial = mesh.materialId;
        }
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
    const { gl, resolve } = this;
    const { widthPx, heightPx, background, chunks: ids } = frame;
    const { centerU, centerV, widthCss: w, heightCss: h, mode, zoom } = frame.camera;
    const iso = mode === 'isometric';
    const scale = iso ? zoom / 2 : zoom;
    this.target(widthPx, heightPx);

    gl.viewport(0, 0, widthPx, heightPx);
    gl.depthMask(true);
    const a = background[3];
    gl.clearColor(
      srgbToLinear(background[0]) * a,
      srgbToLinear(background[1]) * a,
      srgbToLinear(background[2]) * a,
      a,
    );
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // All ground comes before any corridor, including across chunk boundaries.
    this.groundPass(ids, chunks, centerU, centerV, w, h, scale, iso);
    this.linePass(ids, chunks, centerU, centerV, w, h, scale, iso, false);
    this.volumePass(ids, chunks, centerU, centerV, w, h, scale, iso);
    this.linePass(ids, chunks, centerU, centerV, w, h, scale, iso, true);

    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(this.resolveVao);
    gl.useProgram(resolve.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.color);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
  }

  dispose(): void {
    this.attributeScratch = null;
    this.resources.dispose();
  }
}
