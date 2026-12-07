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

export const GROUND_STRIDE = 4;
export const SEGMENT_STRIDE = 13;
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

export interface AtlasData {
  source: MaterialAtlas;
  materials: Map<ResourceId, MaterialRegion>;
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

function checkArray(array: Float32Array, stride: number, label: string): void {
  requireCondition(array.length % stride === 0, `Invalid ${label} stride`);
  for (let i = 0; i < array.length; i++) {
    requireCondition(Number.isFinite(array[i]), `Non-finite ${label} value`);
  }
}

export function checkColor(color: SrgbColor): void {
  for (let i = 0; i < 4; i++) {
    requireCondition(color[i]! >= 0 && color[i]! <= 1, 'Expected sRGB and alpha channels in [0,1]');
  }
}

export function checkRevision(revision: number): void {
  requireCondition(Number.isSafeInteger(revision) && revision >= 0, 'Invalid render revision');
}

export function prepareTemplate(source: VolumeTemplate): TemplateData {
  const { vertices, indices } = source;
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
    Number.isSafeInteger(width) &&
      width > 0 &&
      Number.isSafeInteger(height) &&
      height > 0 &&
      albedo.length === width * height * 4 &&
      masks.length === width * height * 2,
    'Invalid atlas dimensions or pixel lengths',
  );
  const materials = new Map<ResourceId, MaterialRegion>();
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
  }
  return { source, materials };
}

function checkGround(batch: GroundBatch): void {
  checkColor(batch.color);
  checkArray(batch.rectangles, GROUND_STRIDE, 'ground rectangle');
  for (let i = 0; i < batch.rectangles.length; i += GROUND_STRIDE) {
    requireCondition(
      batch.rectangles[i + 2]! > 0 && batch.rectangles[i + 3]! > 0,
      'Invalid ground dimensions',
    );
  }
}

export function checkLines(batches: readonly PolylineBatch[], origin: ChunkOrigin): void {
  for (const {
    segments,
    sectionDistances,
    spanEndpoints,
    width,
    widthUnit,
    color,
    dash,
  } of batches) {
    checkArray(segments, SEGMENT_STRIDE, 'line segment');
    const count = segments.length / SEGMENT_STRIDE;
    if (spanEndpoints) {
      requireCondition(
        spanEndpoints.length === count * 6,
        'Expected two span endpoints per segment',
      );
    }
    if (sectionDistances) {
      requireCondition(
        sectionDistances.length === count * 2,
        'Expected two section distances per segment',
      );
      for (const distance of sectionDistances) {
        requireCondition(Number.isFinite(distance) && distance >= 0, 'Invalid section distance');
      }
    }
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
      requireCondition(
        segments[i + 12]! >= 0 &&
          (segments[i]! !== segments[i + 3]! ||
            segments[i + 1]! !== segments[i + 4]! ||
            segments[i + 2]! !== segments[i + 5]!),
        'Invalid segment length or endpoints',
      );
      if (spanEndpoints) {
        const j = (i / SEGMENT_STRIDE) * 6;
        let forward = 0;
        for (let axis = 0; axis < 3; axis++) {
          const start = spanEndpoints[j + axis]!;
          const end = spanEndpoints[j + axis + 3]!;
          const anchor = axis === 0 ? origin.originU : axis === 1 ? origin.originV : 0;
          const direction = Math.fround(end - start);
          requireCondition(
            Number.isFinite(Math.fround(start - anchor)) &&
              Number.isFinite(Math.fround(end - anchor)) &&
              Number.isFinite(direction),
            'Span exceeds the local Float32 range',
          );
          forward += direction * (segments[i + axis + 3]! - segments[i + axis]!);
        }
        requireCondition(forward > 0, 'Span endpoints must follow the section');
      }
    }
  }
}

function checkAttributes(batch: VolumeBatch, count: number): void {
  const { attributes } = batch;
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
        Number.isFinite(attributes[i + 3]!),
      'Invalid instance tint or emissive strength',
    );
  }
}

export function chunkBounds(
  source: RenderChunk,
  templates: ReadonlyMap<ResourceId, TemplateData>,
  replacing?: { id: ResourceId; template: TemplateData },
): VolumeBounds | null {
  const bounds = emptyBounds();
  for (const batch of source.volumes ?? []) {
    const template =
      replacing?.id === batch.template ? replacing.template : templates.get(batch.template);
    if (!template) {
      throw new RangeError(`Unknown template: ${batch.template}`);
    }
    const b = template.bounds;
    const g = batch.geometry;
    for (let i = 0; i < g.length; i += INSTANCE_STRIDE) {
      bounds.minU = Math.min(bounds.minU, g[i]! + b.minU * g[i + 3]!);
      bounds.maxU = Math.max(bounds.maxU, g[i]! + b.maxU * g[i + 3]!);
      bounds.minV = Math.min(bounds.minV, g[i + 1]! + b.minV * g[i + 4]!);
      bounds.maxV = Math.max(bounds.maxV, g[i + 1]! + b.maxV * g[i + 4]!);
      bounds.minZ = Math.min(bounds.minZ, g[i + 2]! + b.minZ * g[i + 5]!);
      bounds.maxZ = Math.max(bounds.maxZ, g[i + 2]! + b.maxZ * g[i + 5]!);
    }
  }
  if (bounds.minU === Infinity) {
    return null;
  }
  for (const value of [
    bounds.minU,
    bounds.maxU,
    bounds.minV,
    bounds.maxV,
    bounds.minZ,
    bounds.maxZ,
  ]) {
    requireCondition(Number.isFinite(Math.fround(value)), 'Volume bounds exceed Float32 range');
  }
  return bounds;
}

export function prepareChunk(
  source: RenderChunk,
  templates: ReadonlyMap<ResourceId, TemplateData>,
  atlas: AtlasData | null,
): ChunkData {
  requireCondition(
    Number.isFinite(source.originU) && Number.isFinite(source.originV),
    'Invalid chunk origin',
  );
  for (const ground of source.ground ?? []) {
    checkGround(ground);
  }
  checkLines(source.polylines ?? [], source);
  for (const batch of source.volumes ?? []) {
    requireCondition(
      atlas?.materials.has(batch.material) ?? false,
      `Unknown material: ${batch.material}`,
    );
    const { geometry } = batch;
    checkArray(geometry, INSTANCE_STRIDE, 'instance geometry');
    for (let i = 0; i < geometry.length; i += INSTANCE_STRIDE) {
      requireCondition(
        geometry[i + 3]! > 0 && geometry[i + 4]! > 0 && geometry[i + 5]! > 0,
        'Invalid instance scale',
      );
    }
    checkAttributes(batch, geometry.length / INSTANCE_STRIDE);
  }
  return { source, bounds: chunkBounds(source, templates) };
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
