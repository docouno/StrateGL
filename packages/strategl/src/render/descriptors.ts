import { fitsVolumeHeight, ISO_HEIGHT } from '../viewport/geometry.js';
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
export const SEGMENT_STRIDE = 15;
export const VERTEX_STRIDE = 8;
export const INSTANCE_STRIDE = 6;
export const GPU_INSTANCE_STRIDE = 27;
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

interface ChunkVolumeBounds extends VolumeBounds {
  /** The chunk bounds are measured from this local anchor. */
  readonly originU: number;
  readonly originV: number;
  readonly originZ: number;
  readonly worldU: number;
  readonly worldV: number;
  readonly worldResidualU: number;
  readonly worldResidualV: number;
  /** Half the world U + V, split to avoid overflow before depth rebase. */
  readonly heading: number;
  readonly headingResidual: number;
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
  bounds: ChunkVolumeBounds | null;
  geometry: readonly Float32Array[];
}

/** Recover the part rounded away by a finite Float64 addition. */
function sumError(a: number, b: number, sum: number): number {
  const part = sum - a;
  return a - (sum - part) + (b - part);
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
  for (const { segments, width, widthUnit, color, dash } of batches) {
    requireCondition(
      ArrayBuffer.isView(segments) && segments.BYTES_PER_ELEMENT === Float64Array.BYTES_PER_ELEMENT,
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

function fitsAxis(min: number, max: number, anchor: number, scale: number): boolean {
  const high = Math.fround(anchor);
  const factor = Math.fround(scale);
  // A finite physical bound can still overflow when both high words round up.
  return (
    Number.isFinite(Math.fround(high + Math.fround(min * factor))) &&
    Number.isFinite(Math.fround(high + Math.fround(max * factor)))
  );
}

export function chunkBounds(
  source: RenderChunk,
  templates: ReadonlyMap<ResourceId, TemplateData>,
  replacing?: { id: ResourceId; template: TemplateData },
): ChunkVolumeBounds | null {
  const bounds = emptyBounds();
  let originU = 0;
  let originV = 0;
  let originZ = 0;
  for (const batch of source.volumes ?? []) {
    const template =
      replacing?.id === batch.template ? replacing.template : templates.get(batch.template);
    if (!template) {
      throw new RangeError(`Unknown template: ${batch.template}`);
    }
    const b = template.bounds;
    const g = batch.geometry;
    const maxLocalZ = Math.max(Math.abs(b.minZ), Math.abs(b.maxZ));
    for (let i = 0; i < g.length; i += INSTANCE_STRIDE) {
      requireCondition(
        fitsAxis(b.minU, b.maxU, g[i]!, g[i + 3]!) &&
          fitsAxis(b.minV, b.maxV, g[i + 1]!, g[i + 4]!) &&
          fitsAxis(b.minZ, b.maxZ, g[i + 2]!, g[i + 5]!) &&
          fitsVolumeHeight(maxLocalZ * g[i + 5]!, Math.fround(maxLocalZ * Math.fround(g[i + 5]!))),
        'Scaled template or instance anchor exceeds local Float32 range',
      );
      const anchorU = g[i]!;
      const anchorV = g[i + 1]!;
      const anchorZ = g[i + 2]!;
      if (bounds.minU === Infinity) {
        originU = anchorU;
        originV = anchorV;
        originZ = anchorZ;
      }
      const relativeU = anchorU - originU;
      const relativeV = anchorV - originV;
      const relativeZ = anchorZ - originZ;
      bounds.minU = Math.min(bounds.minU, relativeU + b.minU * g[i + 3]!);
      bounds.maxU = Math.max(bounds.maxU, relativeU + b.maxU * g[i + 3]!);
      bounds.minV = Math.min(bounds.minV, relativeV + b.minV * g[i + 4]!);
      bounds.maxV = Math.max(bounds.maxV, relativeV + b.maxV * g[i + 4]!);
      bounds.minZ = Math.min(bounds.minZ, relativeZ + b.minZ * g[i + 5]!);
      bounds.maxZ = Math.max(bounds.maxZ, relativeZ + b.maxZ * g[i + 5]!);
    }
  }
  if (bounds.minU === Infinity) {
    return null;
  }
  for (const value of [
    originU + bounds.minU,
    originU + bounds.maxU,
    originV + bounds.minV,
    originV + bounds.maxV,
    ISO_HEIGHT * (originZ + bounds.minZ),
    ISO_HEIGHT * (originZ + bounds.maxZ),
  ]) {
    requireCondition(Number.isFinite(Math.fround(value)), 'Volume bounds exceed Float32 range');
  }
  const worldU = source.originU + originU;
  const worldV = source.originV + originV;
  const worldResidualU = sumError(source.originU, originU, worldU);
  const worldResidualV = sumError(source.originV, originV, worldV);
  const halfU = worldU / 2;
  const halfV = worldV / 2;
  const heading = halfU + halfV;
  const headingResidual =
    sumError(halfU, halfV, heading) + (worldResidualU / 2 + worldResidualV / 2);
  return {
    ...bounds,
    originU,
    originV,
    originZ,
    worldU,
    worldV,
    worldResidualU,
    worldResidualV,
    heading,
    headingResidual,
  };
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
  const packed = (source.volumes ?? []).map((batch) => {
    requireCondition(
      atlas?.materials.has(batch.material) ?? false,
      `Unknown material: ${batch.material}`,
    );
    const { geometry } = batch;
    requireCondition(
      ArrayBuffer.isView(geometry) &&
        Object.prototype.toString.call(geometry) === '[object Float64Array]',
      'Expected Float64 instance geometry',
    );
    checkArray(geometry, INSTANCE_STRIDE, 'instance geometry');
    for (let i = 0; i < geometry.length; i += INSTANCE_STRIDE) {
      requireCondition(
        Number.isFinite(Math.fround(geometry[i]!)) &&
          Number.isFinite(Math.fround(geometry[i + 1]!)) &&
          Number.isFinite(Math.fround(ISO_HEIGHT * geometry[i + 2]!)),
        'Instance anchor exceeds local Float32 range',
      );
    }
    checkAttributes(batch, geometry.length / INSTANCE_STRIDE);
    return packGeometry(geometry);
  });
  return { source, bounds: chunkBounds(source, templates), geometry: packed };
}

function packGeometry(geometry: Float64Array): Float32Array {
  const packed = new Float32Array((geometry.length / INSTANCE_STRIDE) * GPU_INSTANCE_STRIDE);
  for (let i = 0, j = 0; i < geometry.length; i += INSTANCE_STRIDE, j += GPU_INSTANCE_STRIDE) {
    for (let axis = 0; axis < 3; axis++) {
      const anchor = geometry[i + axis]!;
      const scale = geometry[i + axis + 3]!;
      const high = Math.fround(scale);
      requireCondition(Number.isFinite(high) && high > 0, 'Invalid instance scale');
      packed[j + axis] = anchor;
      packed[j + axis + 3] = high;
      packed[j + axis + 6] = anchor - packed[j + axis]!;
      packed[j + axis + 9] = scale - high;
      // Preserve mixed normal directions even when an inverse scale would overflow.
      packed[j + axis + 12] = Math.log2(scale);
    }
    const anchorZ = geometry[i + 2]!;
    const projectedBase = ISO_HEIGHT * anchorZ;
    packed[j + 15] = projectedBase;
    const projectedResidual = projectedBase - packed[j + 15]!;
    packed[j + 16] = projectedResidual;
    // At tall baselines the viewport can resolve bits beyond a second Float32 word.
    packed[j + 17] = projectedResidual - packed[j + 16]!;
    packed[j + 18] = anchorZ - packed[j + 2]! - packed[j + 8]!;

    // Half-height keeps every representable instance scale in range before the vertex transform.
    const elevationScale = (ISO_HEIGHT * geometry[i + 5]!) / 2;
    packed[j + 19] = elevationScale;
    const elevationResidual = elevationScale - packed[j + 19]!;
    packed[j + 20] = elevationResidual;
    packed[j + 21] = elevationResidual - packed[j + 20]!;
    packed[j + 22] = geometry[i + 5]! - packed[j + 5]! - packed[j + 11]!;
    packed[j + 23] = geometry[i]! - packed[j]! - packed[j + 6]!;
    packed[j + 24] = geometry[i + 1]! - packed[j + 1]! - packed[j + 7]!;
    packed[j + 25] = geometry[i + 3]! - packed[j + 3]! - packed[j + 9]!;
    packed[j + 26] = geometry[i + 4]! - packed[j + 4]! - packed[j + 10]!;
  }
  return packed;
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
