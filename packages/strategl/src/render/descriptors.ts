import { ISO_HEIGHT } from '../viewport/geometry.js';
import type {
  GroundBatch,
  InstancePatch,
  MaterialAtlas,
  PolylineBatch,
  RenderChunk,
  RenderFrame,
  RenderPaletteRole,
  RenderRect,
  RenderView,
  ResourceId,
  SrgbColor,
  VolumeBatch,
  VolumeTemplate,
} from './backend.js';
import {
  check,
  forEachDense,
  isAttachedArrayBuffer,
  isPlainObject,
  isTypedArray,
  typedArrayBuffer,
  typedArrayLength,
} from '../guards.js';
import { readCameraView, type ReadCameraView } from '../viewport/camera.js';
import { fitsVolumeCoordinate, fitsVolumeExtent, fitsWorldOrigin } from './limits.js';

export const GROUND_STRIDE = 4;
export const SEGMENT_STRIDE = 15;
export const WALL_CONTOUR: unique symbol = Symbol('wallContour');
export type WallPolylineBatch = PolylineBatch & { readonly [WALL_CONTOUR]?: true };
export const VERTEX_STRIDE = 8;
export const INSTANCE_STRIDE = 6;
export const ATTRIBUTE_STRIDE = 4;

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

function checkArray(array: Float32Array | Float64Array, stride: number, label: string): void {
  const length = typedArrayLength(array);
  check(length % stride === 0, `Invalid ${label} stride`);
  for (let i = 0; i < length; i++) {
    check(Number.isFinite(array[i]), `Non-finite ${label} value`);
  }
}

export function checkColor(color: SrgbColor): void {
  check(Array.isArray(color) && color.length === 4, 'Expected sRGB RGBA color tuple');
  for (let i = 0; i < 4; i++) {
    const channel: unknown = color[i];
    check(
      typeof channel === 'number' && channel >= 0 && channel <= 1,
      'Expected sRGB and alpha channels in [0,1]',
    );
  }
}

function checkPaint(color: SrgbColor | RenderPaletteRole): void {
  if (
    color !== 'field' &&
    color !== 'outline' &&
    color !== 'hairline' &&
    color !== 'contact' &&
    color !== 'accent'
  ) {
    checkColor(color);
  }
}

function readPaint(color: SrgbColor | RenderPaletteRole): SrgbColor | RenderPaletteRole {
  if (typeof color === 'string') {
    return color;
  }
  return readColor(color);
}

function readColor(color: SrgbColor): SrgbColor {
  check(Array.isArray(color) && color.length === 4, 'Expected sRGB RGBA color tuple');
  return [color[0], color[1], color[2], color[3]];
}

const frameCamera: ReadCameraView = {
  mode: 'plan',
  centerU: 0,
  centerV: 0,
  planZoom: 1,
  widthCss: 0,
  heightCss: 0,
};

function readView(view: RenderView): RenderView {
  const { camera, background, chunks, palette } = view;
  readCameraView(camera, frameCamera);
  const { mode, centerU, centerV, planZoom, widthCss, heightCss } = frameCamera;
  const captured = {
    camera: {
      mode,
      centerU,
      centerV,
      zoom: mode === 'plan' ? planZoom : 2 * planZoom,
      widthCss,
      heightCss,
    },
    background: readColor(background),
    chunks: [...chunks],
  };
  if (!palette) {
    return captured;
  }
  const { field, outline, hairline, contact, accent, monochrome } = palette;
  return {
    ...captured,
    palette: {
      field: readColor(field),
      outline: readColor(outline),
      hairline: hairline === null ? null : readColor(hairline),
      contact: readColor(contact),
      accent: readColor(accent),
      ...(monochrome === undefined ? {} : { monochrome }),
    },
  };
}

export function readRect({ x, y, width, height }: RenderRect): RenderRect {
  return { x, y, width, height };
}

export function readFrame(frame: RenderFrame): RenderFrame {
  const { widthPx, heightPx, views } = frame;
  const main = readView(frame);
  return {
    ...main,
    widthPx,
    heightPx,
    ...(views === undefined
      ? {}
      : {
          views: Array.from(views, (view) => {
            const { rectCss, clipCss } = view;
            return {
              ...readView(view),
              rectCss: readRect(rectCss),
              ...(clipCss === undefined ? {} : { clipCss: readRect(clipCss) }),
            };
          }),
        }),
  };
}

export function checkRevision(revision: number): void {
  check(Number.isSafeInteger(revision) && revision >= 0, 'Invalid render revision');
}

export function prepareTemplate(source: VolumeTemplate): TemplateData {
  const { vertices, indices } = source;
  check(isTypedArray(vertices, 'Float32Array'), 'Expected Float32 template vertices');
  check(
    isTypedArray(indices, 'Uint16Array') || isTypedArray(indices, 'Uint32Array'),
    'Expected Uint16 or Uint32 template indices',
  );
  checkArray(vertices, VERTEX_STRIDE, 'template vertex');
  const indexCount = typedArrayLength(indices);
  const vertexWords = typedArrayLength(vertices);
  check(indexCount > 0 && indexCount % 3 === 0, 'Expected indexed triangles');
  const bounds = emptyBounds();
  for (let i = 0; i < indexCount; i++) {
    const j = indices[i]! * VERTEX_STRIDE;
    check(j < vertexWords, 'Index outside template vertices');
    bounds.minU = Math.min(bounds.minU, vertices[j]!);
    bounds.maxU = Math.max(bounds.maxU, vertices[j]!);
    bounds.minV = Math.min(bounds.minV, vertices[j + 1]!);
    bounds.maxV = Math.max(bounds.maxV, vertices[j + 1]!);
    bounds.minZ = Math.min(bounds.minZ, vertices[j + 2]!);
    bounds.maxZ = Math.max(bounds.maxZ, vertices[j + 2]!);
  }
  for (let i = 0; i < vertexWords; i += VERTEX_STRIDE) {
    check(
      (vertices[i + 3]! !== 0 || vertices[i + 4]! !== 0 || vertices[i + 5]! !== 0) &&
        vertices[i + 6]! >= 0 &&
        vertices[i + 6]! <= 1 &&
        vertices[i + 7]! >= 0 &&
        vertices[i + 7]! <= 1,
      'Expected a nonzero template normal and UV within [0,1]',
    );
  }
  return { source: { vertices, indices }, bounds };
}

export function prepareAtlas(source: MaterialAtlas): AtlasData {
  const { width, height, albedo, masks, materials: regions } = source;
  check(
    isTypedArray(albedo, 'Uint8Array') && isTypedArray(masks, 'Uint8Array'),
    'Expected Uint8 material atlas buffers',
  );
  check(
    Number.isSafeInteger(width) &&
      width > 0 &&
      Number.isSafeInteger(height) &&
      height > 0 &&
      typedArrayLength(albedo) === width * height * 4 &&
      typedArrayLength(masks) === width * height * 2,
    'Invalid atlas dimensions or pixel lengths',
  );
  const uvRegions = new Map<ResourceId, MaterialUvRect>();
  for (const region of regions) {
    const { id, x, y, width: w, height: h } = region;
    check(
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
        !uvRegions.has(id),
      'Invalid or duplicate material region',
    );
    uvRegions.set(id, [
      (x + 0.5) / width,
      (y + 0.5) / height,
      (x + w - 0.5) / width,
      (y + h - 0.5) / height,
    ]);
  }
  return { source: { width, height, albedo, masks, materials: regions }, uvRegions };
}

function checkGround(batch: GroundBatch): void {
  checkPaint(batch.color);
  check(isTypedArray(batch.rectangles, 'Float32Array'), 'Expected Float32 ground rectangles');
  checkArray(batch.rectangles, GROUND_STRIDE, 'ground rectangle');
  const length = typedArrayLength(batch.rectangles);
  for (let i = 0; i < length; i += GROUND_STRIDE) {
    check(
      batch.rectangles[i + 2]! > 0 && batch.rectangles[i + 3]! > 0,
      'Invalid ground dimensions',
    );
  }
}

export function readPolylines(batches: readonly PolylineBatch[]): PolylineBatch[] {
  return batches.map((batch) => {
    const { segments, width, widthUnit, color, dash } = batch;
    const isWall = (batch as WallPolylineBatch)[WALL_CONTOUR] === true;
    return {
      segments,
      width,
      widthUnit,
      color: readPaint(color),
      ...(dash === undefined ? {} : { dash: { onCss: dash.onCss, offCss: dash.offCss } }),
      ...(isWall ? { [WALL_CONTOUR]: true as const } : {}),
    };
  });
}

export function checkLines(batches: readonly PolylineBatch[]): void {
  for (const { segments, width, widthUnit, color, dash } of batches) {
    check(isTypedArray(segments, 'Float64Array'), 'Expected Float64 line segments');
    const length = typedArrayLength(segments);
    check(length % SEGMENT_STRIDE === 0, 'Invalid line segment stride');
    try {
      checkPaint(color);
      check(
        typeof width === 'number' &&
          Number.isFinite(Math.fround(width)) &&
          Math.fround(width) > 0 &&
          (widthUnit === 'css' || widthUnit === 'world'),
        'Invalid line width',
      );
      if (dash) {
        const { onCss, offCss } = dash;
        check(
          typeof onCss === 'number' &&
            typeof offCss === 'number' &&
            Math.fround(onCss) > 0 &&
            Math.fround(offCss) > 0 &&
            Number.isFinite(Math.fround(onCss + offCss)),
          'Invalid dash pattern',
        );
      }
      for (let i = 0; i < length; i += SEGMENT_STRIDE) {
        const prefix = segments[i + 12]!;
        const from = segments[i + 13]!;
        const to = segments[i + 14]!;
        check(prefix >= 0 && Number.isFinite(Math.fround(prefix)), 'Invalid path prefix');
        check(from >= 0 && from < to && to <= 1, 'Invalid section interval');
        let nonzero = false;
        for (let axis = 0; axis < 3; axis++) {
          const start = segments[i + axis]!;
          const end = segments[i + axis + 3]!;
          const startValue = axis === 2 ? ISO_HEIGHT * start : start;
          const endValue = axis === 2 ? ISO_HEIGHT * end : end;
          const difference = Math.fround(end - start);
          check(
            Number.isFinite(Math.fround(startValue)) &&
              Number.isFinite(Math.fround(endValue)) &&
              Number.isFinite(difference) &&
              Number.isFinite(Math.fround(segments[i + axis + 6]!)) &&
              Number.isFinite(Math.fround(segments[i + axis + 9]!)),
            'Line exceeds the local Float32 range',
          );
          nonzero ||= difference !== 0;
        }
        check(nonzero, 'Expected a nonzero line span');
      }
    } catch (error) {
      // Range checks cover every word on valid input. Keep the more specific
      // non-finite diagnostic when reporting a malformed batch.
      checkArray(segments, SEGMENT_STRIDE, 'line segment');
      throw error;
    }
  }
}

function checkVolumeAttributes(attributes: Float32Array, count: number): void {
  check(
    isTypedArray(attributes, 'Float32Array') && isAttachedArrayBuffer(typedArrayBuffer(attributes)),
    'Expected Float32 instance attributes',
  );
  const length = typedArrayLength(attributes);
  check(length === count * ATTRIBUTE_STRIDE, 'Invalid instance attribute count');
  for (let i = 0; i < length; i += ATTRIBUTE_STRIDE) {
    const r = attributes[i]!;
    const g = attributes[i + 1]!;
    const b = attributes[i + 2]!;
    const literalTint = r >= 0 && r <= 1 && g >= 0 && g <= 1 && b >= 0 && b <= 1;
    const paletteTint = (r === -1 || r === -2) && g === 0 && b === 0;
    check(
      (literalTint || paletteTint) &&
        attributes[i + 3]! >= 0 &&
        Number.isFinite(Math.fround(attributes[i + 3]!)),
      'Invalid instance tint or emissive strength',
    );
  }
}

function getVolumeBounds(
  geometry: Float64Array,
  templateBounds: VolumeBounds,
  page: boolean,
): VolumeBounds {
  check(
    isTypedArray(geometry, 'Float64Array') && isAttachedArrayBuffer(typedArrayBuffer(geometry)),
    'Expected Float64 instance geometry',
  );
  const length = typedArrayLength(geometry);
  check(length % INSTANCE_STRIDE === 0, 'Invalid instance geometry stride');
  const bounds = emptyBounds();
  const {
    minU: tMinU,
    maxU: tMaxU,
    minV: tMinV,
    maxV: tMaxV,
    minZ: tMinZ,
    maxZ: tMaxZ,
  } = templateBounds;
  // A page anchor can already include the physical offset of an authored part.
  const fitsAnchor = page ? fitsVolumeCoordinate : fitsVolumeExtent;
  for (let i = 0; i < length; i += INSTANCE_STRIDE) {
    const u = geometry[i]!;
    const v = geometry[i + 1]!;
    const z = geometry[i + 2]!;
    const su = geometry[i + 3]!;
    const sv = geometry[i + 4]!;
    const sz = geometry[i + 5]!;
    check(
      fitsAnchor(u) && fitsAnchor(v) && fitsAnchor(z),
      'Instance anchor exceeds supported local range',
    );
    if (page && su === 0 && sv === 0 && sz === 0) {
      continue;
    }
    check(
      fitsVolumeExtent(su) &&
        Math.fround(su) > 0 &&
        fitsVolumeExtent(sv) &&
        Math.fround(sv) > 0 &&
        fitsVolumeExtent(sz) &&
        (page ? sz >= 0 : Math.fround(sz) > 0),
      'Invalid instance scale',
    );
    const minU = u + tMinU * su;
    const maxU = u + tMaxU * su;
    const minV = v + tMinV * sv;
    const maxV = v + tMaxV * sv;
    const minZ = z + tMinZ * sz;
    const maxZ = z + tMaxZ * sz;
    check(
      fitsVolumeCoordinate(minU) &&
        fitsVolumeCoordinate(maxU) &&
        fitsVolumeCoordinate(minV) &&
        fitsVolumeCoordinate(maxV) &&
        fitsVolumeCoordinate(minZ) &&
        fitsVolumeCoordinate(maxZ),
      'Scaled template or instance anchor exceeds supported local range',
    );
    bounds.minU = Math.min(minU, bounds.minU);
    bounds.maxU = Math.max(maxU, bounds.maxU);
    bounds.minV = Math.min(minV, bounds.minV);
    bounds.maxV = Math.max(maxV, bounds.maxV);
    bounds.minZ = Math.min(minZ, bounds.minZ);
    bounds.maxZ = Math.max(maxZ, bounds.maxZ);
  }
  return bounds;
}

function checkEnvelope(
  bounds: VolumeBounds,
  envelope: NonNullable<VolumeBatch['bounds']>,
): VolumeBounds {
  check(envelope !== null && typeof envelope === 'object', 'Invalid instance page envelope');
  const { minU, maxU, minV, maxV, minZ, maxHeightZ: maxZ } = envelope;
  check(
    fitsVolumeCoordinate(minU) &&
      fitsVolumeCoordinate(maxU) &&
      minU <= maxU &&
      fitsVolumeCoordinate(minV) &&
      fitsVolumeCoordinate(maxV) &&
      minV <= maxV &&
      fitsVolumeCoordinate(minZ) &&
      fitsVolumeCoordinate(maxZ) &&
      minZ <= maxZ,
    'Invalid instance page envelope',
  );
  check(
    bounds.minU >= minU &&
      bounds.maxU <= maxU &&
      bounds.minV >= minV &&
      bounds.maxV <= maxV &&
      bounds.minZ >= minZ &&
      bounds.maxZ <= maxZ,
    'Instance geometry exceeds its page envelope',
  );
  return { minU, maxU, minV, maxV, minZ, maxZ };
}

export function checkVolumeMaterials(
  materials: VolumeBatch['material'],
  count: number,
  atlas: AtlasData | null,
): void {
  const regions = atlas?.uvRegions;
  if (typeof materials === 'string') {
    check(regions?.has(materials) ?? false, `Unknown material: ${materials}`);
    return;
  }
  check(Array.isArray(materials) && materials.length === count, 'Invalid instance material count');
  for (let i = 0; i < count; i++) {
    const material: unknown = materials[i];
    check(
      typeof material === 'string' && (regions?.has(material) ?? false),
      'Unknown instance material',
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
    const geometry = getVolumeBounds(batch.geometry, template.bounds, batch.bounds !== undefined);
    const extent = batch.bounds === undefined ? geometry : checkEnvelope(geometry, batch.bounds);
    if (typedArrayLength(batch.geometry) === 0) {
      continue;
    }
    bounds.minU = Math.min(bounds.minU, extent.minU);
    bounds.maxU = Math.max(bounds.maxU, extent.maxU);
    bounds.minV = Math.min(bounds.minV, extent.minV);
    bounds.maxV = Math.max(bounds.maxV, extent.maxV);
    bounds.minZ = Math.min(bounds.minZ, extent.minZ);
    bounds.maxZ = Math.max(bounds.maxZ, extent.maxZ);
  }
  return bounds.minU === Infinity ? null : bounds;
}

export function validateChunk(
  source: RenderChunk,
  templates: ReadonlyMap<ResourceId, TemplateData>,
  atlas: AtlasData | null,
): ChunkData['bounds'] {
  check(fitsWorldOrigin(source.originU) && fitsWorldOrigin(source.originV), 'Invalid chunk origin');
  for (const ground of source.ground ?? []) {
    checkGround(ground);
  }
  checkLines(source.polylines ?? []);
  const bounds = chunkBounds(source, templates);
  for (const batch of source.volumes ?? []) {
    const count = typedArrayLength(batch.geometry) / INSTANCE_STRIDE;
    checkVolumeMaterials(batch.material, count, atlas);
    checkVolumeAttributes(batch.attributes, count);
  }
  return bounds;
}

export function readChunk(source: RenderChunk, geometryRevision: number): RenderChunk {
  const { originU, originV, ground, polylines, volumes } = source;
  return {
    originU,
    originV,
    geometryRevision,
    ...(ground === undefined
      ? {}
      : {
          ground: ground.map(({ rectangles, color }) => ({
            rectangles,
            color: readPaint(color),
          })),
        }),
    ...(polylines === undefined ? {} : { polylines: readPolylines(polylines) }),
    ...(volumes === undefined
      ? {}
      : {
          volumes: volumes.map(({ template, geometry, attributes, material, bounds }) => {
            check(
              isTypedArray(attributes, 'Float32Array') &&
                isAttachedArrayBuffer(typedArrayBuffer(attributes)),
              'Expected Float32 instance attributes',
            );
            check(
              isTypedArray(geometry, 'Float64Array') &&
                isAttachedArrayBuffer(typedArrayBuffer(geometry)),
              'Expected Float64 instance geometry',
            );
            return {
              template,
              geometry: bounds === undefined ? geometry : new Float64Array(geometry),
              attributes: new Float32Array(attributes),
              material: typeof material === 'string' ? material : [...material],
              ...(bounds === undefined ? {} : { bounds: { ...bounds } }),
            };
          }),
        }),
  };
}

function instancePatchLength({ geometry, attributes, materials }: InstancePatch): number {
  if (geometry !== undefined) {
    return typedArrayLength(geometry) / INSTANCE_STRIDE;
  }
  if (attributes !== undefined) {
    return typedArrayLength(attributes) / ATTRIBUTE_STRIDE;
  }
  return materials?.length ?? 0;
}

export interface InstanceRange extends InstancePatch {
  count: number;
}

export function readInstancePatches(input: readonly InstancePatch[]): InstanceRange[] {
  const updates: InstanceRange[] = [];
  forEachDense(input, 'instance patches', (raw) => {
    check(isPlainObject(raw), 'Invalid instance patch');
    const { batch, offset, geometry, attributes, materials } = raw as unknown as InstancePatch;
    check(
      geometry === undefined || isTypedArray(geometry, 'Float64Array'),
      'Expected Float64 instance geometry',
    );
    check(
      attributes === undefined || isTypedArray(attributes, 'Float32Array'),
      'Expected Float32 instance attributes',
    );
    let materialRows: ResourceId[] | undefined;
    if (materials !== undefined) {
      const rows: ResourceId[] = [];
      forEachDense(materials, 'instance materials', (value) => {
        check(typeof value === 'string', 'Invalid instance material');
        rows.push(value);
      });
      materialRows = rows;
    }
    updates.push({
      batch,
      offset,
      count: 0,
      ...(geometry === undefined ? {} : { geometry }),
      ...(attributes === undefined ? {} : { attributes }),
      ...(materialRows === undefined ? {} : { materials: materialRows }),
    });
  });
  return updates;
}

export function validateInstancePatches(
  source: RenderChunk,
  updates: readonly InstancePatch[],
  templates: ReadonlyMap<ResourceId, TemplateData>,
  atlas: AtlasData | null,
): void {
  for (const update of updates) {
    const { batch, offset, geometry, attributes, materials } = update;
    check(Number.isSafeInteger(batch) && batch >= 0, 'Invalid instance patch batch');
    const page = source.volumes?.[batch];
    check(page !== undefined, 'Unknown instance batch');
    const count = instancePatchLength(update);
    check(
      Number.isSafeInteger(offset) &&
        offset >= 0 &&
        Number.isSafeInteger(count) &&
        count > 0 &&
        offset + count <= typedArrayLength(page.geometry) / INSTANCE_STRIDE,
      'Invalid instance patch range',
    );
    if (geometry !== undefined) {
      check(page.bounds !== undefined, 'Geometry patches require an instance envelope');
      const actual = getVolumeBounds(geometry, templates.get(page.template)!.bounds, true);
      checkEnvelope(actual, page.bounds);
    }
    if (attributes !== undefined) {
      checkVolumeAttributes(attributes, count);
    }
    if (materials !== undefined) {
      check(
        page.bounds !== undefined && Array.isArray(materials) && typeof page.material !== 'string',
        'Expected per-instance page materials',
      );
      checkVolumeMaterials(materials, count, atlas);
    }
  }
}

// A nested edit can name a material that only exists in a queued atlas.
// Leave the current upload and any earlier queued writes on their own IDs.
export function forkPatchedMaterials(
  source: RenderChunk,
  updates: readonly InstancePatch[],
): RenderChunk {
  let volumes: VolumeBatch[] | undefined;
  for (const { batch, materials } of updates) {
    if (materials) {
      const page = source.volumes![batch]!;
      volumes ??= source.volumes!.slice();
      if (volumes[batch] === page) {
        volumes[batch] = { ...page, material: [...page.material] };
      }
    }
  }
  return volumes ? { ...source, volumes } : source;
}

export function applyInstancePatches(source: RenderChunk, updates: readonly InstanceRange[]): void {
  for (const update of updates) {
    // GPU writes use the retained streams. The caller can detach a patch on return.
    update.count = instancePatchLength(update);
    const { batch, offset, geometry, attributes, materials } = update;
    const page = source.volumes![batch]!;
    if (geometry) {
      page.geometry.set(geometry, offset * INSTANCE_STRIDE);
    }
    if (attributes) {
      page.attributes.set(attributes, offset * ATTRIBUTE_STRIDE);
    }
    if (materials) {
      const target = page.material as ResourceId[];
      for (let i = 0; i < materials.length; i++) {
        target[offset + i] = materials[i]!;
      }
    }
  }
}
