import { pointAt } from '../segment.js';
import { isTypedArray, typedArrayLength } from '../guards.js';
import { LodPass, type LodTransition } from './lod-pass.js';
import { LABEL_STRIDE, type LabelBatches } from './label-batch.js';
import { srgbToLinear } from '../color.js';
import { ISO_HEIGHT } from '../viewport/geometry.js';
import type {
  GroundBatch,
  PolylineBatch,
  RenderOverlay,
  RenderFrame,
  RenderChunk,
  RenderPalette,
  RenderPaletteRole,
  RenderView,
  ResourceId,
  SrgbColor,
} from './backend.js';
import {
  ATTRIBUTE_STRIDE,
  GROUND_STRIDE,
  INSTANCE_STRIDE,
  SEGMENT_STRIDE,
  VERTEX_STRIDE,
  WALL_CONTOUR,
  type AtlasData,
  type ChunkData,
  type InstanceRange,
  type TemplateData,
  type WallPolylineBatch,
} from './descriptors.js';
import {
  createBlendShaders,
  createGroundShaders,
  createLabelShaders,
  createLineShaders,
  createResolveShaders,
  createVolumeShaders,
  type GroundUniform,
  type LabelUniform,
  type LineUniform,
  type ResolveUniform,
  type ViewUniform,
  type VolumeUniform,
} from './shaders.js';
import { GLProgram, GLResources, WebGL2Error } from './webgl-resources.js';
import { LabelTexture } from './webgl-label-texture.js';

const LINE_STRIDE = 24;
const CUT_POSITION_WORDS = 12;
const VOLUME_INSTANCE_STRIDE = 15;
const MATERIAL_STRIDE = 4;
const EMPTY: readonly never[] = [];
const PALETTE_ROLES = ['field', 'outline', 'hairline', 'contact', 'accent'] as const;
const WHITE: SrgbColor = [1, 1, 1, 1];
const TRANSPARENT: SrgbColor = [0, 0, 0, 0];
type LinearColor = [number, number, number, number];

/** Only the mounted engine owns both resident cuts and their interactive overlays. */
export interface DetailBlend {
  readonly chunksB: readonly ResourceId[];
  readonly weightB: number;
  readonly active: 'a' | 'b';
  readonly highlights: readonly ResourceId[];
  /** Output for the engine to read only after a successful draw. */
  submittedB: number;
}

interface ColorTarget {
  readonly framebuffer: WebGLFramebuffer;
  readonly color: WebGLTexture;
}

interface Mesh {
  owners?: number;
  buffer: WebGLBuffer;
  vao: WebGLVertexArrayObject;
  count: number;
}

// The public backend captures fresh descriptors. Identity can be shared only
// by scene-owned immutable batches within this renderer generation.
function retainMesh<K extends object, T extends Mesh>(
  cache: WeakMap<K, T>,
  key: K,
  create: () => T | undefined,
): T | undefined {
  const existing = cache.get(key);
  if (existing?.owners) {
    existing.owners++;
    return existing;
  }
  const mesh = create();
  if (!mesh) {
    return;
  }
  mesh.owners = 1;
  cache.set(key, mesh);
  return mesh;
}

interface GroundMesh extends Mesh {
  linearColor: SrgbColor | RenderPaletteRole;
}

interface LabelMesh {
  readonly buffer: WebGLBuffer;
  readonly vao: WebGLVertexArrayObject;
  previous: Float32Array;
}

interface Labels {
  readonly program: GLProgram<LabelUniform>;
  msdf?: WebGLTexture;
  sdf?: LabelTexture;
  runs?: LabelTexture;
  ground?: LabelMesh;
  screen?: LabelMesh;
}

interface LineMesh extends GroundMesh {
  opacity: number;
  source: PolylineBatch;
  solidAxis: boolean;
  retainedData?: Float32Array;
  capacity: number;
}

interface OverlayMesh {
  source: RenderOverlay;
  lines: LineMesh[];
  owners: number;
}

interface TemplateMesh {
  vertices: WebGLBuffer;
  indices: WebGLBuffer;
  indexType: number;
  count: number;
}

interface VolumeMesh extends Mesh {
  attributeOffset: number;
  material: ResourceId | readonly ResourceId[];
  regionOffset: number;
  template: TemplateMesh;
  readonly slots: Uint32Array | null;
}

interface InstanceRows {
  readonly first: number;
  readonly end: number;
  readonly slots: Uint32Array | null;
}

function denseOffset(slots: Uint32Array | null, row: number): number {
  return slots ? slots[row]! : row;
}

function drawnRows({ first, end, slots }: InstanceRows): number {
  return denseOffset(slots, end) - denseOffset(slots, first);
}

function activeSlot(slots: Uint32Array | null, row: number): boolean {
  return slots === null || slots[row]! !== slots[row + 1]!;
}

function indexSlots(slots: Uint32Array, geometry: Float64Array): void {
  let count = 0;
  for (let row = 0; row < slots.length - 1; row++) {
    count += Number(geometry[row * INSTANCE_STRIDE + 3] !== 0);
    slots[row + 1] = count;
  }
}
interface ChunkMesh {
  ground: GroundMesh[];
  lines: LineMesh[];
  volumes: VolumeMesh[];
}

type ViewUniforms = Record<ViewUniform, WebGLUniformLocation | null>;

// Each endpoint stores local U, local V and projected height in high and low words.
function packEndpoints(
  data: Float32Array,
  offset: number,
  axis: number,
  start: number,
  end: number,
): void {
  const localStart = axis === 2 ? ISO_HEIGHT * start : start;
  const localEnd = axis === 2 ? ISO_HEIGHT * end : end;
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

function packVolumes(
  geometry: Float64Array,
  rows: InstanceRows,
  packed = new Float32Array(drawnRows(rows) * VOLUME_INSTANCE_STRIDE),
): Float32Array {
  let j = 0;
  for (let row = rows.first; row < rows.end; row++) {
    if (!activeSlot(rows.slots, row)) {
      continue;
    }
    const i = row * INSTANCE_STRIDE;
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
    packed[j + 12] = Math.log2(su || 1);
    packed[j + 13] = Math.log2(sv || 1);
    packed[j + 14] = Math.log2(sz || 1);
    j += VOLUME_INSTANCE_STRIDE;
  }
  return packed;
}

function premultiply([r, g, b, a]: SrgbColor) {
  return [srgbToLinear(r) * a, srgbToLinear(g) * a, srgbToLinear(b) * a, a] as const;
}

function prepareColor(color: SrgbColor | RenderPaletteRole): SrgbColor | RenderPaletteRole {
  return typeof color === 'string' ? color : premultiply(color);
}

// Converting the palette to linear RGB preserves alpha. Use the same rule
// for the frame being priced and the converted palette used by the pass.
function colorFor(color: SrgbColor | RenderPaletteRole, palette?: RenderPalette): SrgbColor {
  if (typeof color !== 'string') {
    return color;
  }
  return palette ? (palette[color] ?? TRANSPARENT) : WHITE;
}

function lineColor(mesh: LineMesh, palette?: RenderPalette): SrgbColor | null {
  const color = colorFor(mesh.linearColor, palette);
  return mesh.count === 0 || color[3] === 0 ? null : color;
}

function isGuide(mesh: LineMesh): boolean {
  return mesh.linearColor === 'hairline';
}

function lineInstances(lines: readonly LineMesh[], palette?: RenderPalette): number {
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const mesh = lines[i]!;
    if (lineColor(mesh, palette)) {
      count += mesh.count;
    }
  }
  return count;
}

export class WebGLRenderer {
  readonly resources: GLResources;
  attributeUploadBytes = 0;
  private readonly linearPalette: Record<RenderPaletteRole, LinearColor> = {
    field: [1, 1, 1, 1],
    outline: [1, 1, 1, 1],
    hairline: [1, 1, 1, 1],
    contact: [1, 1, 1, 1],
    accent: [1, 1, 1, 1],
  };
  private monochrome = false;
  private drawInterrupted = false;
  private readonly isInterrupted = () => this.drawInterrupted;
  enteredResolve = false;
  // Keep the full viewport's origin and extent for SDF units when the GPU
  // viewport is cropped to the visible framebuffer.
  private readonly viewTarget = {
    x: 0,
    y: 0,
    cssPerPixelX: 1,
    cssPerPixelY: 1,
    cssOffsetX: 0,
    cssOffsetY: 0,
    scaleX: 1,
    scaleY: 1,
    offsetX: 0,
    offsetY: 0,
  };
  private readonly ground: GLProgram<GroundUniform>;
  private readonly lines: GLProgram<LineUniform>;
  private readonly outlines?: GLProgram<LineUniform>;
  private readonly volumes: GLProgram<VolumeUniform>;
  private readonly lod?: LodPass;
  private readonly bayer?: GLProgram<VolumeUniform>;
  private readonly blend?: GLProgram<'u_linear'>;
  private readonly resolve: GLProgram<ResolveUniform>;
  private readonly programs;
  private resolveVao!: WebGLVertexArrayObject;
  private main!: ColorTarget;
  private spare?: ColorTarget;
  private spareReady = false;
  private depth!: WebGLRenderbuffer;
  private readonly depthRange = { originU: 0, originV: 0, far: Infinity, near: -Infinity };
  private linearFormat = 0;
  private width = 0;
  private height = 0;
  private readonly templates = new Map<ResourceId, TemplateMesh>();
  private readonly groundMeshes = new WeakMap<GroundBatch, GroundMesh>();
  private readonly chunkLineMeshes = new WeakMap<PolylineBatch, LineMesh>();
  private readonly chunks = new Map<ResourceId, ChunkMesh>();
  private readonly overlays = new Map<ResourceId, OverlayMesh>();
  private readonly staticOverlays = new WeakMap<RenderOverlay, OverlayMesh>();
  private albedo: WebGLTexture | null = null;
  private masks: WebGLTexture | null = null;
  private atlas: AtlasData | null = null;
  private labels?: Labels;
  private attributeScratch: Float32Array | null = null;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly ownsContext: boolean,
    experimentalLod = false,
    prepareTarget = false,
  ) {
    this.resources = new GLResources(gl);
    try {
      if (prepareTarget) {
        this.prepareTarget();
      }
      this.ground = new GLProgram(this.resources, createGroundShaders());
      this.lines = new GLProgram(this.resources, createLineShaders());
      this.volumes = new GLProgram(this.resources, createVolumeShaders(ownsContext));
      if (experimentalLod) {
        this.lod = new LodPass(gl);
        this.bayer = new GLProgram(this.resources, createVolumeShaders(false, true));
      } else if (ownsContext) {
        this.blend = new GLProgram(this.resources, createBlendShaders());
        this.outlines = new GLProgram(this.resources, createLineShaders(true));
      }
      this.resolve = new GLProgram(this.resources, createResolveShaders(experimentalLod));
      this.programs = [
        this.ground,
        this.lines,
        this.volumes,
        this.resolve,
        ...(this.bayer ? [this.bayer] : []),
        ...(this.blend ? [this.blend] : []),
        ...(this.outlines ? [this.outlines] : []),
      ] as const;
      if (prepareTarget) {
        gl.flush();
      }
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

  finish(prepareAfterLink: boolean): void {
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
    // A fresh engine canvas already has the defaults. Enabling optional
    // state extensions here would synchronize with the driver at startup.
    if (!this.ownsContext) {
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
    }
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
    gl.bindSampler(2, null);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

    if (this.bayer) {
      gl.useProgram(this.bayer.program);
      gl.uniform1i(this.bayer.locations.u_albedo, 0);
      gl.uniform1i(this.bayer.locations.u_masks, 1);
    }
    if (this.blend) {
      gl.useProgram(this.blend.program);
      gl.uniform1i(this.blend.locations.u_linear, 0);
    }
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

    if (prepareAfterLink) {
      this.prepareTarget();
    }
    if (!this.main) {
      this.createTargets();
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.main.framebuffer);
      try {
        this.validateTarget();
      } finally {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
    }
    resources.check('Initialize renderer');
  }

  /**
   * Some drivers specialize a linked program only on its first draw.
   * Queue the field and outline pipelines while waiting for the first RAF.
   * A zero viewport on the offscreen target produces no pixels.
   */
  prepareSurfaceDraws(): void {
    const { gl, outlines } = this;
    const template = this.templates.values().next().value;
    if (!outlines || !this.width || !this.height || !template?.count) {
      return;
    }
    const vao = this.resources.keep(gl.createVertexArray(), (v) => gl.deleteVertexArray(v));
    try {
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, template.vertices);
      // Engine templates have at least one quad. Reuse 16 of their floats
      // for all inputs up to the last endpoint attribute. Constant inputs
      // can trigger another driver specialization on the first frame.
      for (let location = 0; location <= 9; location++) {
        gl.enableVertexAttribArray(location);
        gl.vertexAttribPointer(location, 4, gl.FLOAT, false, 0, 0);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.main.framebuffer);
      gl.viewport(0, 0, 0, 0);
      gl.enable(gl.BLEND);
      gl.depthMask(false);
      gl.useProgram(this.ground.program);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.useProgram(outlines.program);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      this.resources.deferCheck('Prepare surface draws');
    } finally {
      gl.disable(gl.BLEND);
      gl.depthMask(true);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.bindVertexArray(null);
      this.resources.remove(vao);
      gl.useProgram(null);
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    }
    gl.flush();
  }

  private createTargets(): void {
    const { gl, resources } = this;
    // Both formats blend in linear space. Encoding the 8-bit target in sRGB
    // preserves dark colors that would be rounded away in a linear RGBA8 target.
    this.linearFormat = gl.getExtension('EXT_color_buffer_float') ? gl.RGBA16F : gl.SRGB8_ALPHA8;
    this.main = this.colorTarget();
    this.depth = resources.keep(gl.createRenderbuffer(), (r) => gl.deleteRenderbuffer(r));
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

  setAtlas(atlas: AtlasData | null, isCurrent?: () => boolean): void {
    const { gl, resources } = this;
    if (this.albedo) {
      resources.remove(this.albedo);
    }
    if (this.masks) {
      resources.remove(this.masks);
    }
    this.albedo = this.masks = null;
    // Intervening patches still use these UVs. A newer atlas supersedes the
    // borrowed pixels and replaces any partial textures before the next draw.
    this.atlas = atlas;
    if (!atlas || (isCurrent && !isCurrent())) {
      return;
    }
    const { width, height, albedo, masks } = atlas.source;
    gl.activeTexture(gl.TEXTURE0);
    try {
      this.albedo = this.texture(gl.LINEAR);
      if (isCurrent && !isCurrent()) {
        return;
      }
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
      if (isCurrent && !isCurrent()) {
        return;
      }
      this.masks = this.texture(gl.LINEAR);
      if (isCurrent && !isCurrent()) {
        return;
      }
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, width, height, 0, gl.RG, gl.UNSIGNED_BYTE, masks);
    } finally {
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    if (isCurrent && !isCurrent()) {
      return;
    }
    try {
      for (const chunk of this.chunks.values()) {
        for (const mesh of chunk.volumes) {
          // A shared region must stay current even when all slots are
          // hidden. A geometry-only patch can reveal them later.
          const { material, regionOffset, slots } = mesh;
          if (!regionOffset || (!mesh.count && typeof material !== 'string')) {
            continue;
          }
          const regions =
            typeof material === 'string'
              ? new Float32Array(atlas.uvRegions.get(material)!)
              : this.packRegions(material, { first: 0, end: material.length, slots });
          gl.bindBuffer(gl.ARRAY_BUFFER, mesh.buffer);
          gl.bufferSubData(gl.ARRAY_BUFFER, 4 * regionOffset, regions);
          if (isCurrent && !isCurrent()) {
            return;
          }
        }
      }
    } finally {
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
    }
  }

  private createBuffer(): WebGLBuffer {
    const gl = this.gl;
    return this.resources.keep(gl.createBuffer(), (b) => gl.deleteBuffer(b));
  }

  private decodeAttributes(
    attributes: Float32Array,
    rows: InstanceRows,
    out?: Float32Array,
  ): Float32Array {
    if (!out) {
      const length = drawnRows(rows) * ATTRIBUTE_STRIDE;
      if (!this.attributeScratch || this.attributeScratch.length < length) {
        this.attributeScratch = new Float32Array(length);
      }
      out = this.attributeScratch.subarray(0, length);
    }
    let j = 0;
    for (let row = rows.first; row < rows.end; row++) {
      if (!activeSlot(rows.slots, row)) {
        continue;
      }
      const i = row * ATTRIBUTE_STRIDE;
      const red = attributes[i]!;
      out[j] = red < 0 ? red : srgbToLinear(red);
      out[j + 1] = srgbToLinear(attributes[i + 1]!);
      out[j + 2] = srgbToLinear(attributes[i + 2]!);
      out[j + 3] = attributes[i + 3]!;
      j += ATTRIBUTE_STRIDE;
    }
    return out;
  }

  private packRegions(
    materials: readonly ResourceId[],
    rows: InstanceRows,
    packed = new Float32Array(drawnRows(rows) * MATERIAL_STRIDE),
  ): Float32Array {
    const regions = this.atlas!.uvRegions;
    let offset = 0;
    for (let row = rows.first; row < rows.end; row++) {
      if (activeSlot(rows.slots, row)) {
        packed.set(regions.get(materials[row]!)!, offset);
        offset += MATERIAL_STRIDE;
      }
    }
    return packed;
  }

  setTemplate(id: ResourceId, data: TemplateData | null, isCurrent?: () => boolean): void {
    const { gl, resources } = this;
    let mesh = this.templates.get(id);
    if (!data) {
      if (mesh) {
        this.templates.delete(id);
        resources.remove(mesh.vertices);
        resources.remove(mesh.indices);
      }
      return;
    }

    // Queued chunks may already reference this slot. Keep stable buffer
    // handles, but never read a released template's vertex or index arrays.
    if (!mesh) {
      mesh = {
        vertices: this.createBuffer(),
        indices: this.createBuffer(),
        indexType: gl.UNSIGNED_SHORT,
        count: 0,
      };
      this.templates.set(id, mesh);
    }
    gl.bindVertexArray(null);
    try {
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.vertices);
      if (isCurrent && !isCurrent()) {
        return;
      }
      gl.bufferData(gl.ARRAY_BUFFER, data.source.vertices, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.indices);
      if (isCurrent && !isCurrent()) {
        return;
      }
      // WebGL reserves the maximum index for primitive restart. Calling a
      // borrowed view's own methods here could release it before bufferData.
      const { indices } = data.source;
      const elementData =
        isTypedArray(indices, 'Uint16Array') && Uint16Array.prototype.includes.call(indices, 0xffff)
          ? new Uint32Array(indices)
          : indices;
      mesh.indexType = isTypedArray(elementData, 'Uint16Array')
        ? gl.UNSIGNED_SHORT
        : gl.UNSIGNED_INT;
      mesh.count = typedArrayLength(elementData);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, elementData, gl.STATIC_DRAW);
    } finally {
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    }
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

  private mesh(
    data: Float32Array,
    count: number,
    dynamic = false,
    isCurrent?: () => boolean,
  ): Mesh {
    const gl = this.gl;
    const vao = this.resources.keep(gl.createVertexArray(), (v) => gl.deleteVertexArray(v));
    gl.bindVertexArray(vao);
    const buffer = this.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    // Ground rectangles are borrowed directly. Even binding the buffer can
    // release them. The caller retires the unfinished mesh in that case.
    if (!isCurrent || isCurrent()) {
      gl.bufferData(gl.ARRAY_BUFFER, data, dynamic ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
    }
    return { vao, buffer, count };
  }

  // A nested upload can change both bindings while bufferData is running.
  private bindMesh(mesh: Mesh): void {
    this.gl.bindVertexArray(mesh.vao);
    this.gl.bindBuffer(this.gl.ARRAY_BUFFER, mesh.buffer);
  }

  private lineMesh(
    source: PolylineBatch,
    dynamic = false,
    previous?: LineMesh,
    isCurrent?: () => boolean,
  ): LineMesh {
    const rows = source.segments;
    const opacity = (source as WallPolylineBatch)[WALL_CONTOUR] === true ? 0.4 : 1;
    const length = typedArrayLength(rows);
    let cutOffset = LINE_STRIDE;
    if (!dynamic) {
      cutOffset = 0;
      for (let i = 0; i < length; i += SEGMENT_STRIDE) {
        if (rows[i + 13] !== 0 || rows[i + 14] !== 1) {
          cutOffset = LINE_STRIDE;
          break;
        }
      }
    }
    // Whole spans need only their original endpoints. Dynamic meshes reserve
    // space for clipped endpoints so later updates keep the same VAO layout.
    const stride = cutOffset ? LINE_STRIDE + CUT_POSITION_WORDS : LINE_STRIDE;
    // A dynamic buffer always reserves cut coordinates, even when the
    // current overlay consists entirely of uncut horizontal or vertical spans.
    let solidAxis = !source.dash;
    const data = new Float32Array((length / SEGMENT_STRIDE) * stride);
    for (let i = 0, j = 0; i < length; i += SEGMENT_STRIDE, j += stride) {
      const t0 = rows[i + 13]!;
      const t1 = rows[i + 14]!;
      for (let axis = 0; axis < 3; axis++) {
        const start = rows[i + axis]!;
        const end = rows[i + 3 + axis]!;
        packEndpoints(data, j, axis, start, end);
        if (cutOffset) {
          packEndpoints(
            data,
            j + cutOffset,
            axis,
            pointAt(start, end, t0),
            pointAt(start, end, t1),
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
      solidAxis &&= axial && t0 === 0 && t1 === 1;
      data[j + 23] = Number(t0 > 0) + 2 * Number(t1 < 1) + 4 * Number(axial);
    }
    const count = data.length / stride;
    const capacity = dynamic ? stride * Math.max(8, Math.ceil(count * 1.5)) : data.length;
    if (dynamic && previous?.retainedData) {
      if (data.length <= previous.capacity) {
        this.updateLineRange(previous, data, stride);
      } else {
        const storage = new Float32Array(capacity);
        storage.set(data);
        const gl = this.gl;
        gl.bindBuffer(gl.ARRAY_BUFFER, previous.buffer);
        gl.bufferData(gl.ARRAY_BUFFER, storage, gl.DYNAMIC_DRAW);
        previous.capacity = capacity;
        previous.count = count;
        previous.retainedData = data;
      }
      previous.opacity = opacity;
      previous.solidAxis = solidAxis;
      previous.source = source;
      previous.linearColor = prepareColor(source.color);
      return previous;
    }
    if (previous) {
      this.resources.remove(previous.vao);
      this.resources.remove(previous.buffer);
    }
    const storage = dynamic ? new Float32Array(capacity) : data;
    if (dynamic) {
      storage.set(data);
    }
    const mesh = this.mesh(storage, count, dynamic);
    const line = {
      ...mesh,
      solidAxis,
      opacity,
      source,
      capacity,
      ...(dynamic ? { retainedData: data } : {}),
      linearColor: prepareColor(source.color),
    };
    if (isCurrent) {
      if (!isCurrent()) {
        return line;
      }
      this.bindMesh(mesh);
    }
    this.attribute(0, 3, stride, 0, 1);
    this.attribute(1, 3, stride, 3, 1);
    this.attribute(2, 3, stride, 15, 1);
    this.attribute(3, 3, stride, 18, 1);
    this.attribute(4, 3, stride, 21, 1);
    this.attribute(5, 3, stride, 12, 1);
    this.attribute(8, 3, stride, 6, 1);
    this.attribute(9, 3, stride, 9, 1);
    if (cutOffset) {
      this.attribute(6, 3, stride, cutOffset, 1);
      this.attribute(7, 3, stride, cutOffset + 3, 1);
      this.attribute(10, 3, stride, cutOffset + 6, 1);
      this.attribute(11, 3, stride, cutOffset + 9, 1);
    }
    return line;
  }

  private updateLineRange(mesh: LineMesh, data: Float32Array, stride: number): void {
    const previous = mesh.retainedData!;
    let start = 0;
    let end = data.length;
    while (start < end && data[start] === previous[start]) {
      start++;
    }
    while (end > start && data[end - 1] === previous[end - 1]) {
      end--;
    }
    if (start < end) {
      const gl = this.gl;
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.buffer);
      gl.bufferSubData(
        gl.ARRAY_BUFFER,
        start * Float32Array.BYTES_PER_ELEMENT,
        data.subarray(start, end),
      );
    }
    mesh.retainedData = data;
    mesh.count = data.length / stride;
  }

  private removeMeshes(meshes: readonly Mesh[]): void {
    for (const mesh of meshes) {
      if (mesh.owners !== undefined && --mesh.owners > 0) {
        continue;
      }
      this.resources.remove(mesh.vao);
      this.resources.remove(mesh.buffer);
    }
  }

  patchInstances(id: ResourceId, source: RenderChunk, updates: readonly InstanceRange[]): void {
    const { gl } = this;
    const volumes = this.chunks.get(id)?.volumes;
    if (!volumes) {
      // The upload this queued patch followed was cancelled before publication.
      return;
    }
    const rebuilt = new Set<number>();
    for (const update of updates) {
      const { batch, offset, count, geometry, attributes, materials } = update;
      if (rebuilt.has(batch)) {
        continue;
      }
      const mesh = volumes[batch]!;
      const before = mesh.slots;
      const data = source.volumes![batch]!;
      // Retain the material IDs for the next atlas, even for an empty batch.
      mesh.material = data.material;
      let first = offset;
      const end = offset + count;
      let last = end;
      if (geometry && before) {
        for (let row = offset; row < end; row++) {
          if (activeSlot(before, row) !== (data.geometry[row * INSTANCE_STRIDE + 3] !== 0)) {
            // Staging stays at its logical slot. Repack this bounded page in
            // the same order only when the dense GPU indices change.
            indexSlots(before, data.geometry);
            first = 0;
            last = before.length - 1;
            mesh.count = before[last]!;
            rebuilt.add(batch);
            break;
          }
        }
      }
      const rows = { first, end: last, slots: before };
      if (drawnRows(rows) === 0) {
        continue;
      }
      const start = denseOffset(before, first);
      const topologyChanged = rebuilt.has(batch);
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.buffer);
      if (geometry || topologyChanged) {
        gl.bufferSubData(
          gl.ARRAY_BUFFER,
          start * VOLUME_INSTANCE_STRIDE * 4,
          packVolumes(data.geometry, rows),
        );
      }
      if (attributes || topologyChanged) {
        const packed = this.decodeAttributes(data.attributes, rows);
        gl.bufferSubData(
          gl.ARRAY_BUFFER,
          (mesh.attributeOffset + start * ATTRIBUTE_STRIDE) * 4,
          packed,
        );
        this.attributeUploadBytes += packed.byteLength;
      }
      if ((materials || topologyChanged) && typeof data.material !== 'string') {
        gl.bufferSubData(
          gl.ARRAY_BUFFER,
          (mesh.regionOffset + start * MATERIAL_STRIDE) * 4,
          this.packRegions(data.material, rows),
        );
      }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  setChunk(id: ResourceId, source: RenderChunk | null, isCurrent?: () => boolean): boolean {
    const gl = this.gl;
    let uploaded = false;
    const old = this.chunks.get(id);
    if (old) {
      this.removeMeshes(old.ground);
      this.removeMeshes(old.lines);
      this.removeMeshes(old.volumes);
      this.chunks.delete(id);
    }
    if (source) {
      const ground: GroundMesh[] = [];
      const lines: LineMesh[] = [];
      const volumes: VolumeMesh[] = [];
      const interrupt = (mesh?: Mesh) => {
        if (!isCurrent || isCurrent()) {
          return false;
        }
        if (mesh) {
          // This mesh has not been published or shared yet.
          this.resources.remove(mesh.vao);
          this.resources.remove(mesh.buffer);
        }
        this.removeMeshes(ground);
        this.removeMeshes(lines);
        this.removeMeshes(volumes);
        gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
        return true;
      };
      for (const batch of source.ground ?? EMPTY) {
        if (interrupt()) {
          return false;
        }
        const item = retainMesh(this.groundMeshes, batch, () => {
          const mesh = this.mesh(
            batch.rectangles,
            typedArrayLength(batch.rectangles) / GROUND_STRIDE,
            false,
            isCurrent,
          );
          if (interrupt(mesh)) {
            return;
          }
          this.attribute(0, 4, GROUND_STRIDE, 0, 1);
          uploaded ||= mesh.count > 0;
          return { ...mesh, linearColor: prepareColor(batch.color) };
        });
        if (!item) {
          return false;
        }
        ground.push(item);
      }
      for (const batch of source.polylines ?? EMPTY) {
        if (interrupt()) {
          return false;
        }
        const item = retainMesh(this.chunkLineMeshes, batch, () => {
          const mesh = this.lineMesh(batch);
          if (interrupt(mesh)) {
            return;
          }
          uploaded ||= mesh.count > 0;
          return mesh;
        });
        if (!item) {
          return false;
        }
        lines.push(item);
      }
      for (const batch of source.volumes ?? EMPTY) {
        if (interrupt()) {
          return false;
        }
        const capacity = typedArrayLength(batch.geometry) / INSTANCE_STRIDE;
        const slots = batch.bounds ? new Uint32Array(capacity + 1) : null;
        if (slots) {
          indexSlots(slots, batch.geometry);
        }
        const rows = { first: 0, end: capacity, slots };
        // Contiguous streams share one allocation while remaining independently patchable.
        const attributeOffset = capacity * VOLUME_INSTANCE_STRIDE;
        const regionOffset = attributeOffset + capacity * ATTRIBUTE_STRIDE;
        const perInstance = typeof batch.material !== 'string';
        // A shared UV rectangle covers the entire capacity, even if a
        // patch reveals hidden rows. Only per-row materials advance on
        // every instance, including in a batch with a single slot.
        const regionCount = perInstance ? capacity : Math.min(capacity, 1);
        const words = regionOffset + regionCount * MATERIAL_STRIDE;
        const data = new Float32Array(words);
        packVolumes(batch.geometry, rows, data);
        this.decodeAttributes(batch.attributes, rows, data.subarray(attributeOffset, regionOffset));
        if (capacity && !perInstance) {
          data.set(this.atlas!.uvRegions.get(batch.material)!, regionOffset);
        } else if (capacity && perInstance) {
          this.packRegions(batch.material, rows, data.subarray(regionOffset));
        }
        const mesh = this.mesh(data, drawnRows(rows), true);
        if (interrupt(mesh)) {
          return false;
        }
        uploaded ||= data.byteLength > 0;
        this.attribute(3, 3, VOLUME_INSTANCE_STRIDE, 0, 1);
        this.attribute(4, 3, VOLUME_INSTANCE_STRIDE, 3, 1);
        this.attribute(5, 3, VOLUME_INSTANCE_STRIDE, 6, 1);
        this.attribute(6, 3, VOLUME_INSTANCE_STRIDE, 9, 1);
        this.attribute(7, 3, VOLUME_INSTANCE_STRIDE, 12, 1);
        this.attribute(8, 4, ATTRIBUTE_STRIDE, attributeOffset, 1);
        this.attribute(
          9,
          4,
          MATERIAL_STRIDE,
          regionOffset,
          perInstance ? 1 : Math.max(2, capacity),
        );
        const template = this.templates.get(batch.template)!;
        this.templateInputs(template);
        volumes.push({
          ...mesh,
          slots,
          attributeOffset,
          template,
          material: batch.material,
          regionOffset,
        });
      }
      gl.bindVertexArray(null);
      this.chunks.set(id, { ground, lines, volumes });
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    return uploaded;
  }

  private releaseOverlay(entry: OverlayMesh): void {
    if (--entry.owners === 0) {
      this.staticOverlays.delete(entry.source);
      this.removeMeshes(entry.lines);
    }
  }

  setOverlay(id: ResourceId, overlay: RenderOverlay | null, isCurrent?: () => boolean): void {
    const old = this.overlays.get(id);
    if (old?.source === overlay) {
      return;
    }
    let reusable: LineMesh[] | undefined;
    if (old) {
      // Detach before upload. A nested change to this slot must never
      // decrement the same owner twice or reuse its in-flight buffers.
      this.overlays.delete(id);
      if (old.owners === 1 && old.source.dynamic && overlay?.dynamic) {
        old.owners--;
        reusable = old.lines;
      } else {
        this.releaseOverlay(old);
      }
    }
    try {
      if (!overlay) {
        return;
      }
      if (old && !reusable && isCurrent && !isCurrent()) {
        return;
      }
      let discarded: LineMesh[] | undefined;
      let entry = !overlay.dynamic ? this.staticOverlays.get(overlay) : undefined;
      if (!entry) {
        const lines: LineMesh[] = [];
        for (const batch of overlay.polylines) {
          lines.push(this.lineMesh(batch, overlay.dynamic, reusable?.[lines.length], isCurrent));
          if (isCurrent && !isCurrent()) {
            if (reusable) {
              this.removeMeshes(reusable.slice(lines.length));
            }
            this.removeMeshes(lines);
            return;
          }
        }
        if (reusable && reusable.length > lines.length) {
          discarded = reusable.slice(lines.length);
        }
        // An intervening upload can have installed the same immutable
        // descriptor on a different chunk, or even in this very slot.
        const shared = !overlay.dynamic ? this.staticOverlays.get(overlay) : undefined;
        if (shared) {
          discarded = lines;
          entry = shared;
        } else {
          entry = { source: overlay, lines, owners: 0 };
          if (!overlay.dynamic) {
            this.staticOverlays.set(overlay, entry);
          }
        }
      }
      // Commit the owner before deletion callbacks can clear or replace
      // this slot. A nested update must see and retire the new entry.
      const current = this.overlays.get(id);
      if (current !== entry) {
        entry.owners++;
        this.overlays.set(id, entry);
        if (current) {
          this.releaseOverlay(current);
        }
      }
      if (discarded) {
        this.removeMeshes(discarded);
      }
    } finally {
      this.gl.bindVertexArray(null);
      this.gl.bindBuffer(this.gl.ARRAY_BUFFER, null);
    }
  }

  private colorTarget(): ColorTarget {
    const { gl, resources } = this;
    gl.activeTexture(gl.TEXTURE0);
    return {
      framebuffer: resources.keep(gl.createFramebuffer(), (f) => gl.deleteFramebuffer(f)),
      color: this.texture(gl.NEAREST),
    };
  }

  private resizeColor(target: ColorTarget, width: number, height: number): void {
    const { gl } = this;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, target.color);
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
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target.color, 0);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.depth);
  }

  private validateTarget(): void {
    const { gl, resources } = this;
    resources.check('Resize render target');
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new WebGL2Error('GPU_RESOURCE_FAILED', 'Linear framebuffer is incomplete');
    }
  }

  private prepareTarget(): void {
    const { gl } = this;
    const { drawingBufferWidth: width, drawingBufferHeight: height } = gl;
    const limit = Math.min(
      gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
      gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as number,
    );
    if (!width || !height || width > limit || height > limit) {
      return;
    }
    this.createTargets();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.main.framebuffer);
    this.resizeMain(width, height);
    // Fresh contexts have default write masks and no scissor. Initialize
    // the offscreen storage before the completeness check in finish().
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private resizeMain(width: number, height: number): void {
    const { gl } = this;
    gl.bindRenderbuffer(gl.RENDERBUFFER, this.depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, width, height);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    this.resizeColor(this.main, width, height);
    this.width = width;
    this.height = height;
    // Recheck the second FBO after any change to the shared depth storage,
    // even if intervening single frames returned to the original dimensions.
    this.spareReady = false;
  }

  private target(width: number, height: number): void {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.main.framebuffer);
    if (this.width !== width || this.height !== height) {
      this.resizeMain(width, height);
      this.validateTarget();
    }
  }

  private secondTarget(): WebGLTexture {
    const { gl } = this;
    const target = (this.spare ??= this.colorTarget());
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    if (!this.spareReady) {
      this.resizeColor(target, this.width, this.height);
      this.validateTarget();
      this.spareReady = true;
    }
    return target.color;
  }

  private view(
    locations: ViewUniforms,
    width: number,
    height: number,
    zoom: number,
    iso: boolean,
  ): void {
    const gl = this.gl;
    const target = this.viewTarget;
    gl.uniform2f(locations.u_css, width, height);
    gl.uniform1f(locations.u_zoom, zoom);
    gl.uniform1i(locations.u_iso, iso ? 1 : 0);
    gl.uniform2f(locations.u_clipScale, target.scaleX, target.scaleY);
    gl.uniform2f(locations.u_clipOffset, target.offsetX, target.offsetY);
  }

  private viewport(
    x: number,
    y: number,
    width: number,
    height: number,
    centerX: number,
    centerY: number,
    cssPerPixelX: number,
    cssPerPixelY: number,
  ): void {
    const target = this.viewTarget;
    target.x = x;
    target.y = y;
    target.cssPerPixelX = cssPerPixelX;
    target.cssPerPixelY = cssPerPixelY;
    target.cssOffsetX = (x - centerX) * cssPerPixelX;
    target.cssOffsetY = (y - centerY) * cssPerPixelY;
    target.scaleX = 2 / width / cssPerPixelX;
    target.scaleY = -2 / height / cssPerPixelY;
    target.offsetX = (2 / width) * (centerX - (x + width * 0.5));
    target.offsetY = (2 / height) * (centerY - (y + height * 0.5));
    this.gl.viewport(x, y, width, height);
  }

  private setPalette(palette: RenderPalette | undefined): void {
    this.monochrome = palette?.monochrome ?? false;
    for (let i = 0; i < PALETTE_ROLES.length; i++) {
      const role = PALETTE_ROLES[i]!;
      const color = colorFor(role, palette);
      const target = this.linearPalette[role];
      const a = color[3];
      target[0] = srgbToLinear(color[0]) * a;
      target[1] = srgbToLinear(color[1]) * a;
      target[2] = srgbToLinear(color[2]) * a;
      target[3] = a;
    }
  }

  /** Mesh counts already reflect dense packing, patches and overlay revisions. */
  instanceCount(id: ResourceId, palette?: RenderPalette): number {
    const entry = this.chunks.get(id);
    if (!entry) {
      return 0;
    }
    const { ground, lines, volumes } = entry;
    let count = lineInstances(lines, palette);
    for (let i = 0; i < ground.length; i++) {
      count += ground[i]!.count;
    }
    for (let i = 0; i < volumes.length; i++) {
      count += volumes[i]!.count;
    }
    const overlay = this.overlays.get(id);
    return overlay ? count + lineInstances(overlay.lines, palette) : count;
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
  ): number {
    const { gl, ground } = this;
    const u = ground.locations;
    let submitted = 0;
    let active = false;
    // The standalone backend preserves caller order for every palette role.
    const showGrid = this.ownsContext && this.linearPalette.hairline[3] > 0;
    let splitGrid = false;
    for (let i = 0; i < ids.length && !this.drawInterrupted; i++) {
      const id = ids[i]!;
      const { ground: meshes, lines } = this.chunks.get(id)!;
      if (meshes.length === 0) {
        continue;
      }
      // Direct pages group guides with the field. Adaptive views already
      // prepend separate guide pages without any rectangles.
      splitGrid ||= showGrid && lines.some(isGuide);
      const { source } = chunks.get(id)!;
      let originSent = false;
      for (let j = 0; j < meshes.length && !this.drawInterrupted; j++) {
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
        const c = colorFor(mesh.linearColor, this.linearPalette);
        gl.uniform4f(u.u_color, c[0], c[1], c[2], c[3]);
        gl.bindVertexArray(mesh.vao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, mesh.count);
        submitted += mesh.count;
      }
    }
    // A guide can cover a wall in a neighboring chunk.
    if (splitGrid) {
      submitted += this.linePass(ids, chunks, centerU, centerV, w, h, zoom, iso, 'grid');
    }
    const layer = splitGrid ? 'aboveGrid' : 'ground';
    return submitted + this.linePass(ids, chunks, centerU, centerV, w, h, zoom, iso, layer);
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
    layer: 'grid' | 'aboveGrid' | 'ground' | 'overlay',
  ): number {
    const overlay = layer === 'overlay';
    if (overlay && this.overlays.size === 0) {
      return 0;
    }
    const grid = layer === 'grid';
    const splitGrid = grid || layer === 'aboveGrid';
    const { gl, lines, outlines } = this;
    let submitted = 0;
    const pitch = zoom * (iso ? Math.sqrt(1.25) : 1);
    let active: GLProgram<LineUniform> | undefined;
    for (let i = 0; i < ids.length && !this.drawInterrupted; i++) {
      const id = ids[i]!;
      const meshes = (overlay ? this.overlays.get(id)?.lines : this.chunks.get(id)?.lines) ?? EMPTY;
      if (meshes.length === 0) {
        continue;
      }
      const { source } = chunks.get(id)!;
      let originSent = false;
      for (let j = 0; j < meshes.length && !this.drawInterrupted; j++) {
        const mesh = meshes[j]!;
        if (splitGrid && isGuide(mesh) !== grid) {
          continue;
        }
        const c = lineColor(mesh, this.linearPalette);
        if (!c) {
          continue;
        }
        const program = outlines && mesh.solidAxis ? outlines : lines;
        const u = program.locations;
        if (program !== active) {
          if (!active) {
            gl.disable(gl.DEPTH_TEST);
            gl.depthMask(false);
            gl.enable(gl.BLEND);
          }
          gl.useProgram(program.program);
          this.view(u, w, h, zoom, iso);
          const target = this.viewTarget;
          gl.uniform2f(u.u_cssPerPixel, target.cssPerPixelX, target.cssPerPixelY);
          gl.uniform2f(u.u_viewportOrigin, target.x, target.y);
          gl.uniform2f(u.u_cssOffset, target.cssOffsetX, target.cssOffsetY);
          active = program;
          originSent = false;
        }
        if (!originSent) {
          this.origin(u, source.originU - centerU, source.originV - centerV);
          originSent = true;
        }
        const { width, widthUnit, dash } = mesh.source;
        const { opacity } = mesh;
        gl.uniform4f(u.u_color, c[0] * opacity, c[1] * opacity, c[2] * opacity, c[3] * opacity);
        gl.uniform1f(u.u_width, Math.max(1, width * (widthUnit === 'world' ? pitch : 1)));
        if (program === lines) {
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
        }
        gl.bindVertexArray(mesh.vao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, mesh.count);
        submitted += mesh.count;
      }
    }
    return submitted;
  }

  // Both complete views share one normalization. A different depth origin or
  // scale could reverse a near tie on a neighbour that never changed detail.
  private prepareView(
    view: RenderView,
    chunks: ReadonlyMap<ResourceId, ChunkData>,
    ids = view.chunks,
    next: readonly ResourceId[] = EMPTY,
  ): void {
    if (this.drawInterrupted) {
      return;
    }
    this.setPalette(view.palette);
    const nativeIso = view.camera.mode === 'isometric' && !this.ownsContext;
    const range = this.depthRange;
    let far = Infinity;
    let near = -Infinity;
    for (let i = 0, n = ids.length + next.length; i < n; i++) {
      const id = i < ids.length ? ids[i]! : next[i - ids.length]!;
      const { source, bounds } = chunks.get(id)!;
      if (!bounds) {
        continue;
      }
      if (far === Infinity) {
        range.originU = source.originU;
        range.originV = source.originV;
      }
      const offset = nativeIso
        ? ISO_HEIGHT * (source.originU - range.originU + (source.originV - range.originV))
        : 0;
      const low = (nativeIso ? ISO_HEIGHT * (bounds.minU + bounds.minV) : 0) + bounds.minZ;
      const high = (nativeIso ? ISO_HEIGHT * (bounds.maxU + bounds.maxV) : 0) + bounds.maxZ;
      far = Math.min(far, offset + low);
      near = Math.max(near, offset + high);
    }
    range.far = far;
    range.near = near;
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
  ): number {
    const { far, near, originU, originV } = this.depthRange;
    const { atlas } = this;
    if (this.drawInterrupted || !atlas || !this.albedo || !this.masks || far === Infinity) {
      return 0;
    }
    const { gl } = this;
    const dither = this.lod?.dithering ? this.lod : undefined;
    const volumes = dither ? this.bayer! : this.volumes;
    const u = volumes.locations;
    const nativeIso = iso && !this.ownsContext;
    const center = 0.5 * (far + near);
    // Keep an interior margin so a rounded extreme never clips an outer face.
    const depthScale = 1.98 / Math.max(near - far, 1);

    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.useProgram(volumes.program);
    this.view(u, w, h, zoom, iso);
    gl.uniform1f(u.u_depthScale, depthScale);
    if (this.ownsContext && iso) {
      const target = this.viewTarget;
      gl.uniform4f(
        u.u_assemblyRay,
        target.x - target.cssOffsetX / target.cssPerPixelX,
        target.y - target.cssOffsetY / target.cssPerPixelY,
        target.cssPerPixelX / zoom,
        -target.cssPerPixelY / zoom,
      );
      const lift = ISO_HEIGHT * center;
      const liftHi = Math.fround(lift);
      gl.uniform2f(u.u_depthLift, liftHi, lift - liftHi);
    }
    const accent = this.linearPalette.accent;
    const outline = this.linearPalette.outline;
    gl.uniform3f(u.u_accentTint, accent[0], accent[1], accent[2]);
    gl.uniform3f(u.u_outlineTint, outline[0], outline[1], outline[2]);
    gl.uniform1i(u.u_monochrome, this.monochrome ? 1 : 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.albedo);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.masks);

    let submitted = 0;
    for (let i = 0; i < ids.length && !this.drawInterrupted; i++) {
      const id = ids[i]!;
      const meshes = this.chunks.get(id)!.volumes;
      if (meshes.length === 0) {
        continue;
      }
      const { source, bounds } = chunks.get(id)!;
      if (!bounds) {
        continue;
      }
      dither?.mask(id, u.u_mask);
      this.origin(u, source.originU - centerU, source.originV - centerV);
      const offset = nativeIso
        ? ISO_HEIGHT * (source.originU - originU + (source.originV - originV))
        : 0;
      const shift = offset - center;
      const shiftHi = Math.fround(shift);
      gl.uniform2f(u.u_depthShift, shiftHi, shift - shiftHi);
      for (let j = 0; j < meshes.length && !this.drawInterrupted; j++) {
        const mesh = meshes[j]!;
        if (mesh.count === 0) {
          continue;
        }
        gl.bindVertexArray(mesh.vao);
        gl.drawElementsInstanced(
          gl.TRIANGLES,
          mesh.template.count,
          mesh.template.indexType,
          0,
          mesh.count,
        );
        submitted += mesh.count;
      }
    }
    return submitted;
  }

  private createLabels(range: number): Labels {
    const { gl, resources } = this;
    const program = new GLProgram(resources, createLabelShaders(range));
    program.finish(resources);
    gl.useProgram(program.program);
    gl.uniform1i(program.locations.u_msdf, 0);
    gl.uniform1i(program.locations.u_sdf, 1);
    gl.uniform1i(program.locations.u_runs, 2);
    return { program };
  }

  private allocateLabelTexture(
    labels: Labels,
    key: 'msdf' | 'sdf' | 'runs',
    batch: LabelBatches,
  ): void {
    const { gl, resources } = this;
    gl.activeTexture(key === 'msdf' ? gl.TEXTURE0 : key === 'sdf' ? gl.TEXTURE1 : gl.TEXTURE2);
    if (this.drawInterrupted) {
      return;
    }
    const texture = this.texture(gl.LINEAR);
    try {
      if (this.drawInterrupted) {
        return;
      }
      if (key === 'msdf') {
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA8,
          batch.font.width,
          batch.font.height,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          batch.font.pixels(),
        );
        resources.check('Upload label atlas');
        if (!this.drawInterrupted) {
          labels.msdf = texture;
        }
      } else {
        const page = new LabelTexture(resources, texture, key === 'sdf' ? 1 : 4);
        if (!this.drawInterrupted) {
          labels[key] = page;
        }
      }
    } finally {
      if (!labels[key]) {
        resources.remove(texture);
      }
    }
  }

  private bindLabelTextures(labels: Labels, batch: LabelBatches): void {
    const { gl } = this;
    if (batch.msdf && !labels.msdf) {
      this.allocateLabelTexture(labels, 'msdf', batch);
      if (this.drawInterrupted) {
        return;
      }
    }
    if (batch.sdf && !labels.sdf) {
      this.allocateLabelTexture(labels, 'sdf', batch);
      if (this.drawInterrupted) {
        return;
      }
    }
    if (batch.runs && !labels.runs) {
      this.allocateLabelTexture(labels, 'runs', batch);
      if (this.drawInterrupted) {
        return;
      }
    }

    // Every active sampler needs a complete texture even on a single-script map.
    const fallback = labels.msdf ?? labels.sdf?.texture ?? labels.runs!.texture;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, labels.msdf ?? fallback);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, labels.sdf?.texture ?? fallback);
    if (batch.sdf) {
      labels.sdf!.upload(batch.sdf, this.isInterrupted);
      if (this.drawInterrupted) {
        return;
      }
    }
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, labels.runs?.texture ?? fallback);
    if (batch.runs) {
      labels.runs!.upload(batch.runs, this.isInterrupted);
    }
  }

  private createLabelMesh(): LabelMesh {
    const { gl, resources } = this;
    const vao = resources.keep(gl.createVertexArray(), (v) => gl.deleteVertexArray(v));
    const buffer = resources.keep(gl.createBuffer(), (b) => gl.deleteBuffer(b));
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    this.attribute(0, 2, LABEL_STRIDE, 0, 1);
    this.attribute(1, 2, LABEL_STRIDE, 2, 1);
    this.attribute(2, 2, LABEL_STRIDE, 4, 1);
    this.attribute(3, 4, LABEL_STRIDE, 6, 1);
    this.attribute(4, 1, LABEL_STRIDE, 10, 1);
    return { vao, buffer, previous: new Float32Array(0) };
  }

  private updateLabelMesh(mesh: LabelMesh, data: Float32Array, count: number): void {
    const { gl } = this;
    const length = count * LABEL_STRIDE;
    try {
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.buffer);
      if (this.drawInterrupted) {
        return;
      }
      if (length > mesh.previous.length) {
        const next = new Float32Array(
          Math.max(length, mesh.previous.length * 2, 64 * LABEL_STRIDE),
        ).fill(NaN);
        try {
          gl.bufferData(gl.ARRAY_BUFFER, next.byteLength, gl.DYNAMIC_DRAW);
          this.resources.check('Allocate label instances');
        } catch (error) {
          mesh.previous.fill(NaN);
          throw error;
        }
        mesh.previous = next;
        if (this.drawInterrupted) {
          return;
        }
      }

      // Never publish the CPU shadow ahead of a write. A callback can
      // interrupt after replacing only a prefix of the dirty ranges.
      const { previous } = mesh;
      let start = -1;
      for (let row = 0; row <= length; row += LABEL_STRIDE) {
        let dirty = false;
        if (row < length) {
          for (let i = row; i < row + LABEL_STRIDE; i++) {
            if (previous[i] !== data[i]) {
              dirty = true;
              break;
            }
          }
        }
        if (dirty) {
          if (start < 0) {
            start = row;
          }
        } else if (start >= 0) {
          if (this.drawInterrupted) {
            return;
          }
          previous.fill(NaN, start, row);
          gl.bufferSubData(gl.ARRAY_BUFFER, start * 4, data, start, row - start);
          if (this.drawInterrupted) {
            return;
          }
          for (let i = start; i < row; i++) {
            previous[i] = data[i]!;
          }
          start = -1;
        }
      }
    } finally {
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
    }
  }

  private labelPass(batch: LabelBatches, layer: 'ground' | 'screen', w: number, h: number): number {
    const { gl } = this;
    const count = layer === 'ground' ? batch.groundCount : batch.screenCount;
    try {
      const labels = (this.labels ??= this.createLabels(batch.font.range));
      if (this.drawInterrupted) {
        return 0;
      }
      this.bindLabelTextures(labels, batch);
      if (this.drawInterrupted) {
        return 0;
      }
      const mesh = (labels[layer] ??= this.createLabelMesh());
      if (this.drawInterrupted) {
        return 0;
      }
      this.updateLabelMesh(mesh, batch[layer], count);
      if (this.drawInterrupted) {
        return 0;
      }
      gl.disable(gl.DEPTH_TEST);
      gl.depthMask(false);
      gl.enable(gl.BLEND);
      gl.useProgram(labels.program.program);
      const u = labels.program.locations;
      const field = this.linearPalette.field;
      gl.uniform3f(u.u_field, field[0], field[1], field[2]);
      gl.uniform1i(u.u_lightInk, Number(batch.lightInk));
      gl.uniform2f(u.u_css, w, h);
      gl.uniform2f(u.u_scale, this.width / w, this.height / h);
      gl.uniform1i(u.u_ground, Number(layer === 'ground'));
      gl.bindVertexArray(mesh.vao);
      if (this.drawInterrupted) {
        return 0;
      }
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    } finally {
      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      for (let unit = 2; unit >= 0; unit--) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
    }
    return count;
  }

  private drawView(
    view: RenderView,
    chunks: ReadonlyMap<ResourceId, ChunkData>,
    ids = view.chunks,
    labels?: LabelBatches,
  ): number {
    if (this.drawInterrupted) {
      return 0;
    }
    const { gl } = this;
    const { background } = view;
    const { centerU, centerV, widthCss: w, heightCss: h, mode, zoom } = view.camera;
    const iso = mode === 'isometric';
    const scale = iso ? zoom / 2 : zoom;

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
    let submitted = this.groundPass(ids, chunks, centerU, centerV, w, h, scale, iso);
    if (labels?.groundCount && !this.drawInterrupted) {
      submitted += this.labelPass(labels, 'ground', w, h);
    }
    submitted += this.volumePass(ids, chunks, centerU, centerV, w, h, scale, iso);
    submitted += this.linePass(ids, chunks, centerU, centerV, w, h, scale, iso, 'overlay');
    return submitted;
  }

  /** A nested scene update can unlink the meshes of either side of a blend. */
  interruptDraw(): void {
    this.drawInterrupted = true;
  }

  private blendViews(colorB: WebGLTexture, weightB: number): void {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.main.framebuffer);
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.blendColor(0, 0, 0, weightB);
    gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
    gl.useProgram(this.blend!.program);
    gl.bindVertexArray(this.resolveVao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, colorB);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.blendColor(0, 0, 0, 0);
  }

  draw(
    frame: RenderFrame,
    chunks: ReadonlyMap<ResourceId, ChunkData>,
    transition?: LodTransition,
    blend?: DetailBlend,
    labels?: LabelBatches,
  ): number | undefined {
    this.drawInterrupted = false;
    this.enteredResolve = false;
    this.resources.checkDeferred();
    if (this.drawInterrupted) {
      return;
    }
    const { gl, resolve } = this;
    const { widthPx, heightPx } = frame;
    const { widthCss, heightCss } = frame.camera;
    const ratioX = widthPx / widthCss;
    const ratioY = heightPx / heightCss;
    this.target(widthPx, heightPx);

    this.viewport(
      0,
      0,
      widthPx,
      heightPx,
      widthPx * 0.5,
      heightPx * 0.5,
      widthCss / widthPx,
      heightCss / heightPx,
    );
    const ids = this.lod?.begin(frame.chunks, transition) ?? frame.chunks;
    const next = blend?.chunksB ?? (transition?.method === 'composite' ? transition.next : EMPTY);
    this.prepareView(frame, chunks, ids, next);
    gl.disable(gl.SCISSOR_TEST);
    const rowsA = this.drawView(frame, chunks, ids, blend ? undefined : labels);
    if (this.drawInterrupted) {
      return;
    }
    let rowsB = 0;
    let activeOverlay = 0;
    if (blend) {
      const colorB = this.secondTarget();
      rowsB = this.drawView(frame, chunks, next);
      if (this.drawInterrupted) {
        return;
      }
      this.blendViews(colorB, blend.weightB);
      const { centerU, centerV, zoom, mode } = frame.camera;
      const iso = mode === 'isometric';
      activeOverlay = this.linePass(
        blend.highlights,
        chunks,
        centerU,
        centerV,
        widthCss,
        heightCss,
        iso ? zoom / 2 : zoom,
        iso,
        'overlay',
      );
    } else if (
      this.lod &&
      transition?.method === 'composite' &&
      this.lod.scissor(widthPx, heightPx, ratioX, ratioY, transition)
    ) {
      this.secondTarget();
      this.drawView(frame, chunks, next);
      gl.disable(gl.SCISSOR_TEST);
    }

    if (labels?.screenCount && !this.drawInterrupted) {
      activeOverlay += this.labelPass(labels, 'screen', widthCss, heightCss);
    }
    if (this.drawInterrupted) {
      return;
    }
    if (blend) {
      blend.submittedB = rowsB + (blend.active === 'b' ? activeOverlay : 0);
    }

    const views = frame.views ?? EMPTY;
    if (views.length) {
      gl.enable(gl.SCISSOR_TEST);
    }
    for (let i = 0; i < views.length; i++) {
      if (this.drawInterrupted) {
        break;
      }
      const view = views[i]!;
      const { rectCss: rect, clipCss: clip, camera } = view;
      if (!rect.width || !rect.height || !camera.widthCss || !camera.heightCss) {
        continue;
      }
      const right = rect.x + rect.width;
      const bottom = rect.y + rect.height;
      // Round edges rather than widths, so cards with a shared CSS edge also
      // share a backing-buffer edge at any device scale.
      const x0 = Math.round(Math.max(0, rect.x, clip?.x ?? rect.x) * ratioX);
      const x1 = Math.round(Math.min(widthCss, right, clip ? clip.x + clip.width : right) * ratioX);
      const y0 =
        heightPx -
        Math.round(Math.min(heightCss, bottom, clip ? clip.y + clip.height : bottom) * ratioY);
      const y1 = heightPx - Math.round(Math.max(0, rect.y, clip?.y ?? rect.y) * ratioY);
      if (x1 <= x0 || y1 <= y0) {
        continue;
      }
      const fullLeft = Math.round(rect.x * ratioX);
      const fullRight = Math.round(right * ratioX);
      const fullTop = Math.round(rect.y * ratioY);
      const fullBottom = Math.round(bottom * ratioY);
      const fullWidth = fullRight - fullLeft;
      const fullHeight = fullBottom - fullTop;
      // Form the center before converting to pixels when an uncut edge would
      // overflow. The clip itself is always bounded by the framebuffer.
      const centerX =
        Number.isFinite(fullLeft) && Number.isFinite(fullRight)
          ? fullLeft * 0.5 + fullRight * 0.5
          : (rect.x + rect.width * 0.5) * ratioX;
      const centerY =
        heightPx -
        (Number.isFinite(fullTop) && Number.isFinite(fullBottom)
          ? fullTop * 0.5 + fullBottom * 0.5
          : (rect.y + rect.height * 0.5) * ratioY);
      const clipWidth = x1 - x0;
      const clipHeight = y1 - y0;
      const cssPerPixelX = Number.isFinite(fullWidth)
        ? camera.widthCss / fullWidth
        : camera.widthCss / rect.width / ratioX;
      const cssPerPixelY = Number.isFinite(fullHeight)
        ? camera.heightCss / fullHeight
        : camera.heightCss / rect.height / ratioY;
      this.viewport(x0, y0, clipWidth, clipHeight, centerX, centerY, cssPerPixelX, cssPerPixelY);
      gl.scissor(x0, y0, clipWidth, clipHeight);
      this.prepareView(view, chunks);
      this.drawView(view, chunks);
    }

    if (views.length) {
      gl.disable(gl.SCISSOR_TEST);
      gl.viewport(0, 0, widthPx, heightPx);
    }
    if (this.drawInterrupted) {
      return;
    }
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.disable(gl.BLEND);
    if (this.drawInterrupted) {
      return;
    }
    this.enteredResolve = true;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(this.resolveVao);
    gl.useProgram(resolve.program);
    this.lod?.resolve(resolve.locations, this.spare?.color ?? this.main.color);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.main.color);
    if (!this.drawInterrupted) {
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    return this.drawInterrupted ? undefined : rowsA + rowsB + activeOverlay;
  }

  dispose(): void {
    this.interruptDraw();
    this.attributeScratch = null;
    this.resources.dispose();
  }
}
