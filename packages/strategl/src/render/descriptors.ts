import { ISO_HEIGHT } from '../viewport/geometry.js';
import type {
  GroundBatch,
  MaterialAtlas,
  MaterialRegion,
  PolylineBatch,
  RenderChunk,
  RenderOverlay,
  ResourceId,
  SrgbColor,
  VolumeBatch,
  VolumeTemplate,
} from './backend.js';
import { fitsVolumeCoordinate, fitsVolumeExtent, fitsWorldOrigin, isTypedArray } from './limits.js';

export const GROUND_STRIDE = 4;
export const SEGMENT_STRIDE = 15;
export const VERTEX_STRIDE = 8;
export const INSTANCE_STRIDE = 6;
export const ATTRIBUTE_STRIDE = 4;

export type ChunkOrigin = Pick<RenderChunk, 'originU' | 'originV'>;
export type OverlayData = RenderOverlay & ChunkOrigin;

export interface VolumeBounds {
  minU: number;
  maxU: number;
  minV: number;
  maxV: number;
  minZ: number;
  maxZ: number;
}

export interface TemplateData {
  source: VolumeTemplate;
  bounds: VolumeBounds;
}

export type MaterialUvRect = readonly [u0: number, v0: number, u1: number, v1: number];

export interface AtlasData {
  source: MaterialAtlas;
  materials: Map<ResourceId, MaterialRegion>;
  uvRegions: Map<ResourceId, MaterialUvRect>;
}

export interface ChunkData {
  source: RenderChunk;
  bounds: VolumeBounds | null;
}

function emptyBounds(): VolumeBounds {
  return {
    minU: Infinity,
    maxU: -Infinity,
    minV: Infinity,
    maxV: -Infinity,
    minZ: Infinity,
    maxZ: -Infinity,
  };
}

function requireCondition(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new RangeError(message);
  }
}

function checkArray(array: ArrayLike<number>, stride: number, label: string): void {
  requireCondition(array.length % stride === 0, `Invalid ${label} stride`);
  for (let i = 0; i < array.length; i++) {
    requireCondition(Number.isFinite(array[i]), `Non-finite ${label} value`);
  }
}

export function checkColor(color: SrgbColor): void {
  requireCondition(Array.isArray(color) && color.length === 4, 'Expected sRGB RGBA color tuple');
  for (let i = 0; i < 4; i++) {
    requireCondition(color[i]! >= 0 && color[i]! <= 1, 'Expected sRGB and alpha channels in [0,1]');
  }
}

export function checkRevision(revision: number): void {
  requireCondition(Number.isSafeInteger(revision) && revision >= 0, 'Invalid render revision');
}

export function prepareTemplate(source: VolumeTemplate): TemplateData {
  const { vertices, indices } = source;
  requireCondition(
    isTypedArray(vertices, '[object Float32Array]'),
    'Expected Float32 template vertices',
  );
  requireCondition(
    isTypedArray(indices, '[object Uint16Array]') || isTypedArray(indices, '[object Uint32Array]'),
    'Expected Uint16 or Uint32 template indices',
  );
  checkArray(vertices, VERTEX_STRIDE, 'template vertex');
  requireCondition(indices.length > 0 && indices.length % 3 === 0, 'Expected indexed triangles');
  const bounds = emptyBounds();
  for (let i = 0; i < indices.length; i++) {
    const j = indices[i]! * VERTEX_STRIDE;
    requireCondition(j < vertices.length, 'Index outside template vertices');
    bounds.minU = Math.min(bounds.minU, vertices[j]!);
    bounds.maxU = Math.max(bounds.maxU, vertices[j]!);
    bounds.minV = Math.min(bounds.minV, vertices[j + 1]!);
    bounds.maxV = Math.max(bounds.maxV, vertices[j + 1]!);
    bounds.minZ = Math.min(bounds.minZ, vertices[j + 2]!);
    bounds.maxZ = Math.max(bounds.maxZ, vertices[j + 2]!);
  }
  for (let i = 0; i < vertices.length; i += VERTEX_STRIDE) {
    requireCondition(
      (vertices[i + 3]! !== 0 || vertices[i + 4]! !== 0 || vertices[i + 5]! !== 0) &&
        vertices[i + 6]! >= 0 &&
        vertices[i + 6]! <= 1 &&
        vertices[i + 7]! >= 0 &&
        vertices[i + 7]! <= 1,
      'Expected a nonzero template normal and UV within [0,1]',
    );
  }
  return { source, bounds };
}

export function prepareAtlas(source: MaterialAtlas): AtlasData {
  const { width, height, albedo, masks, materials: regions } = source;
  requireCondition(
    isTypedArray(albedo, '[object Uint8Array]') && isTypedArray(masks, '[object Uint8Array]'),
    'Expected Uint8 material atlas buffers',
  );
  requireCondition(
    Number.isSafeInteger(width) &&
      width > 0 &&
      Number.isSafeInteger(height) &&
      height > 0 &&
      albedo.length === width * height * 4 &&
      masks.length === width * height * 2,
    'Invalid atlas dimensions or pixel lengths',
  );
  const materials = new Map<ResourceId, MaterialRegion>();
  const uvRegions = new Map<ResourceId, MaterialUvRect>();
  for (const region of regions) {
    const { id, x, y, width: w, height: h } = region;
    requireCondition(
      Number.isSafeInteger(x) &&
        x >= 0 &&
        Number.isSafeInteger(y) &&
        y >= 0 &&
        Number.isSafeInteger(w) &&
        w > 0 &&
        Number.isSafeInteger(h) &&
        h > 0 &&
        x + w <= width &&
        y + h <= height &&
        !materials.has(id),
      'Invalid or duplicate material region',
    );
    materials.set(id, region);
    uvRegions.set(id, [
      (x + 0.5) / width,
      (y + 0.5) / height,
      (x + w - 0.5) / width,
      (y + h - 0.5) / height,
    ]);
  }
  return { source, materials, uvRegions };
}

function checkGround(batch: GroundBatch): void {
  checkColor(batch.color);
  requireCondition(
    isTypedArray(batch.rectangles, '[object Float32Array]'),
    'Expected Float32 ground rectangles',
  );
  checkArray(batch.rectangles, GROUND_STRIDE, 'ground rectangle');
  for (let i = 0; i < batch.rectangles.length; i += GROUND_STRIDE) {
    requireCondition(
      batch.rectangles[i + 2]! > 0 && batch.rectangles[i + 3]! > 0,
      'Invalid ground dimensions',
    );
  }
}

export function checkLines(batches: readonly PolylineBatch[], origin: ChunkOrigin): void {
  for (const { segments, width, widthUnit, color, dash } of batches) {
    requireCondition(
      isTypedArray(segments, '[object Float64Array]'),
      'Expected Float64 line segments',
    );
    checkArray(segments, SEGMENT_STRIDE, 'line segment');
    checkColor(color);
    requireCondition(
      Number.isFinite(Math.fround(width)) &&
        Math.fround(width) > 0 &&
        (widthUnit === 'css' || widthUnit === 'world'),
      'Invalid line width',
    );
    if (dash) {
      requireCondition(
        Math.fround(dash.onCss) > 0 &&
          Math.fround(dash.offCss) > 0 &&
          Number.isFinite(Math.fround(dash.onCss + dash.offCss)),
        'Invalid dash pattern',
      );
    }
    for (let i = 0; i < segments.length; i += SEGMENT_STRIDE) {
      const prefix = segments[i + 12]!;
      const from = segments[i + 13]!;
      const to = segments[i + 14]!;
      requireCondition(prefix >= 0 && Number.isFinite(Math.fround(prefix)), 'Invalid path prefix');
      requireCondition(from >= 0 && from < to && to <= 1, 'Invalid section interval');
      let nonzero = false;
      for (let axis = 0; axis < 3; axis++) {
        const start = segments[i + axis]!;
        const end = segments[i + axis + 3]!;
        const anchor = axis === 0 ? origin.originU : origin.originV;
        const startValue = axis === 2 ? ISO_HEIGHT * start : start - anchor;
        const endValue = axis === 2 ? ISO_HEIGHT * end : end - anchor;
        const difference = Math.fround(end - start);
        requireCondition(
          Number.isFinite(Math.fround(startValue)) &&
            Number.isFinite(Math.fround(endValue)) &&
            Number.isFinite(difference) &&
            Number.isFinite(Math.fround(segments[i + axis + 6]!)) &&
            Number.isFinite(Math.fround(segments[i + axis + 9]!)),
          'Line exceeds the local Float32 range',
        );
        nonzero ||= difference !== 0;
      }
      requireCondition(nonzero, 'Expected a nonzero line span');
    }
  }
}

function checkAttributes(batch: VolumeBatch, count: number): void {
  const { attributes } = batch;
  requireCondition(
    isTypedArray(attributes, '[object Float32Array]'),
    'Expected Float32 instance attributes',
  );
  requireCondition(
    attributes.length === count * ATTRIBUTE_STRIDE,
    'Invalid instance attribute count',
  );
  for (let i = 0; i < attributes.length; i += ATTRIBUTE_STRIDE) {
    requireCondition(
      attributes[i]! >= 0 &&
        attributes[i]! <= 1 &&
        attributes[i + 1]! >= 0 &&
        attributes[i + 1]! <= 1 &&
        attributes[i + 2]! >= 0 &&
        attributes[i + 2]! <= 1 &&
        attributes[i + 3]! >= 0 &&
        Number.isFinite(Math.fround(attributes[i + 3]!)),
      'Invalid instance tint or emissive strength',
    );
  }
}

function accumulateVolumeBounds(
  bounds: VolumeBounds,
  geometry: Float64Array,
  templateBounds: VolumeBounds,
): boolean {
  const {
    minU: tMinU,
    maxU: tMaxU,
    minV: tMinV,
    maxV: tMaxV,
    minZ: tMinZ,
    maxZ: tMaxZ,
  } = templateBounds;
  for (let i = 0; i < geometry.length; i += INSTANCE_STRIDE) {
    const u = geometry[i]!;
    const v = geometry[i + 1]!;
    const z = geometry[i + 2]!;
    const su = geometry[i + 3]!;
    const sv = geometry[i + 4]!;
    const sz = geometry[i + 5]!;
    requireCondition(
      fitsVolumeExtent(u) && fitsVolumeExtent(v) && fitsVolumeExtent(z),
      'Instance anchor exceeds supported local range',
    );
    requireCondition(
      fitsVolumeExtent(su) &&
        Math.fround(su) > 0 &&
        fitsVolumeExtent(sv) &&
        Math.fround(sv) > 0 &&
        fitsVolumeExtent(sz) &&
        Math.fround(sz) > 0,
      'Invalid instance scale',
    );
    const minU = u + tMinU * su;
    const maxU = u + tMaxU * su;
    const minV = v + tMinV * sv;
    const maxV = v + tMaxV * sv;
    const minZ = z + tMinZ * sz;
    const maxZ = z + tMaxZ * sz;
    requireCondition(
      fitsVolumeCoordinate(minU) &&
        fitsVolumeCoordinate(maxU) &&
        fitsVolumeCoordinate(minV) &&
        fitsVolumeCoordinate(maxV) &&
        fitsVolumeCoordinate(minZ) &&
        fitsVolumeCoordinate(maxZ),
      'Scaled template or instance anchor exceeds supported local range',
    );
    if (minU < bounds.minU) {
      bounds.minU = minU;
    }
    if (maxU > bounds.maxU) {
      bounds.maxU = maxU;
    }
    if (minV < bounds.minV) {
      bounds.minV = minV;
    }
    if (maxV > bounds.maxV) {
      bounds.maxV = maxV;
    }
    if (minZ < bounds.minZ) {
      bounds.minZ = minZ;
    }
    if (maxZ > bounds.maxZ) {
      bounds.maxZ = maxZ;
    }
  }
  return geometry.length > 0;
}

export function chunkBounds(
  source: RenderChunk,
  templates: ReadonlyMap<ResourceId, TemplateData>,
  replacing?: { id: ResourceId; template: TemplateData },
): VolumeBounds | null {
  const bounds = emptyBounds();
  let hasVolumes = false;
  for (const batch of source.volumes ?? []) {
    const template =
      replacing?.id === batch.template ? replacing.template : templates.get(batch.template);
    if (!template) {
      throw new RangeError(`Unknown template: ${batch.template}`);
    }
    if (accumulateVolumeBounds(bounds, batch.geometry, template.bounds)) {
      hasVolumes = true;
    }
  }
  return hasVolumes ? bounds : null;
}

export function prepareChunk(
  source: RenderChunk,
  templates: ReadonlyMap<ResourceId, TemplateData>,
  atlas: AtlasData | null,
): ChunkData {
  requireCondition(
    fitsWorldOrigin(source.originU) && fitsWorldOrigin(source.originV),
    'Invalid chunk origin',
  );
  for (const ground of source.ground ?? []) {
    checkGround(ground);
  }
  checkLines(source.polylines ?? [], source);
  const bounds = emptyBounds();
  let hasVolumes = false;
  for (const batch of source.volumes ?? []) {
    requireCondition(
      atlas?.materials.has(batch.material) ?? false,
      `Unknown material: ${batch.material}`,
    );
    const template = templates.get(batch.template);
    requireCondition(template !== undefined, `Unknown template: ${batch.template}`);
    const { geometry } = batch;
    requireCondition(
      isTypedArray(geometry, '[object Float64Array]'),
      'Expected Float64 instance geometry',
    );
    requireCondition(geometry.length % INSTANCE_STRIDE === 0, 'Invalid instance geometry stride');
    checkAttributes(batch, geometry.length / INSTANCE_STRIDE);
    if (accumulateVolumeBounds(bounds, geometry, template.bounds)) {
      hasVolumes = true;
    }
  }
  return { source, bounds: hasVolumes ? bounds : null };
}

/** Geometry fields are owned by geometryRevision, even if a new descriptor supplies copies. */
export function replaceAttributes(previous: RenderChunk, update: RenderChunk): RenderChunk {
  const volumes = previous.volumes ?? [];
  const next = update.volumes ?? [];
  requireCondition(
    volumes.length === next.length,
    'Attribute update must match retained volume batches',
  );
  return {
    ...previous,
    attributeRevision: update.attributeRevision,
    volumes: volumes.map((batch, i) => {
      checkAttributes(next[i]!, batch.geometry.length / INSTANCE_STRIDE);
      return { ...batch, attributes: next[i]!.attributes };
    }),
  };
}
