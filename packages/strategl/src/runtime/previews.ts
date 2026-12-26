import { check, forEachDense, isPlainObject, own } from '../guards.js';
import type { Bounds } from '../layout/snapshot.js';
import type {
  InstancePatch,
  RenderBackend,
  RenderChunk,
  RenderFrame,
  RenderOverlay,
  RenderRect,
  RenderSubview,
} from '../render/backend.js';
import {
  checkLines,
  prepareAtlas,
  prepareTemplate,
  validateChunk,
  validateInstancePatches,
  type AtlasData,
  type TemplateData,
} from '../render/descriptors.js';
import { createViewportCamera } from '../viewport/camera.js';
import type { ScreenPoint, ViewMode } from '../viewport/geometry.js';
import { OUTLINE_TINT, resolveAssemblyRender } from '../world/compile.js';
import type { AssemblySpecimen, CompiledWorldPack, WorldTheme } from '../world/types.js';
import { worldPalette } from './appearance.js';
import { appendObjectDecor, objectDecorBatches, type DebugFlags } from './lines.js';

export type { DebugFlags } from './lines.js';
export type CssRect = RenderRect;

export interface SpecimenPreview {
  readonly key: string;
  readonly specimenId: string;
  /** Full card in surface-local CSS pixels. */
  readonly rectCss: CssRect;
  /** Optional additional crop in the same CSS pixels. */
  readonly clipCss?: CssRect;
  readonly mode: ViewMode;
  readonly theme?: WorldTheme;
  readonly monochrome?: boolean;
  readonly lit?: boolean;
  readonly debug?: DebugFlags;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

interface Preview {
  readonly id: string;
  readonly options: SpecimenPreview;
  readonly specimen: AssemblySpecimen;
  readonly chunk: RenderChunk;
  readonly debug: Required<DebugFlags>;
  readonly view: Mutable<RenderSubview>;
  theme: WorldTheme;
  monochrome: boolean;
}

interface Change {
  readonly preview: Preview;
  readonly replaceChunk: boolean;
  readonly instances?: readonly InstancePatch[];
  readonly overlay?: RenderOverlay;
}

export interface PreviewMask {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

const PREVIEW_REGISTRATION = { preview: true } as const;

interface PreviewResources {
  readonly templates: ReadonlyMap<string, TemplateData>;
  readonly atlas: AtlasData;
}

const validationResources = new WeakMap<CompiledWorldPack, PreviewResources>();

function resourcesFor(world: CompiledWorldPack): PreviewResources {
  let resources = validationResources.get(world);
  if (!resources) {
    resources = {
      templates: new Map(
        Array.from(world.templates, ([id, template]) => [id, prepareTemplate(template)]),
      ),
      atlas: prepareAtlas(world.atlas),
    };
    validationResources.set(world, resources);
  }
  return resources;
}

/** Center of a drawing-buffer pixel and a rasterization margin in CSS pixels. */
export interface ExposedPixel extends ScreenPoint {
  marginX: number;
  marginY: number;
}

export interface Previews {
  /** Candidate frame, valid through draw. Only the first maskCount entries are live. */
  readonly masks: readonly PreviewMask[];
  readonly maskCount: number;
  set(input: readonly SpecimenPreview[], world: CompiledWorldPack, debug: DebugFlags): void;
  setDebug(debug: DebugFlags): void;
  clear(): void;
  collect(frame: RenderFrame, theme: WorldTheme, monochrome: boolean): readonly RenderSubview[];
  commit(): void;
  resetCommitted(): void;
  contains(x: number, y: number, candidate: boolean): boolean;
  exposedPixel(
    x: number,
    y: number,
    candidate: boolean,
    out: ExposedPixel,
    strokeCss?: number,
  ): ExposedPixel | null;
}

function optionalBoolean(value: unknown, name: string): boolean | undefined {
  check(value === undefined || typeof value === 'boolean', `Invalid ${name}`);
  return value;
}

export function copyDebugFlags(value: unknown): DebugFlags {
  check(isPlainObject(value), 'Invalid debug flags');
  const footprint = optionalBoolean(own(value, 'footprint'), 'debug footprint flag');
  const ports = optionalBoolean(own(value, 'ports'), 'debug ports flag');
  const origin = optionalBoolean(own(value, 'origin'), 'debug origin flag');
  return {
    ...(footprint === undefined ? {} : { footprint }),
    ...(ports === undefined ? {} : { ports }),
    ...(origin === undefined ? {} : { origin }),
  };
}

function copyRect(value: unknown, name: string): CssRect {
  check(isPlainObject(value), `Invalid preview ${name}`);
  const x = own(value, 'x');
  const y = own(value, 'y');
  const width = own(value, 'width');
  const height = own(value, 'height');
  check(
    typeof x === 'number' &&
      typeof y === 'number' &&
      typeof width === 'number' &&
      typeof height === 'number' &&
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      width >= 0 &&
      height >= 0 &&
      Number.isFinite(x + width) &&
      Number.isFinite(y + height),
    `Invalid preview ${name}`,
  );
  return { x, y, width, height };
}

export function copySpecimenPreviews(input: readonly SpecimenPreview[]): SpecimenPreview[] {
  const previews: SpecimenPreview[] = [];
  const keys = new Set<string>();
  forEachDense(input, 'specimen previews', (raw) => {
    check(isPlainObject(raw), 'Invalid specimen preview');
    const key = own(raw, 'key');
    const specimenId = own(raw, 'specimenId');
    const mode = own(raw, 'mode');
    const theme = own(raw, 'theme');
    const rawClip = own(raw, 'clipCss');
    const rawDebug = own(raw, 'debug');
    const monochrome = optionalBoolean(own(raw, 'monochrome'), 'preview monochrome flag');
    const lit = optionalBoolean(own(raw, 'lit'), 'preview lit flag');
    check(typeof key === 'string' && !keys.has(key), 'Invalid or duplicate preview key');
    check(typeof specimenId === 'string', 'Invalid preview specimen ID');
    check(mode === 'plan' || mode === 'isometric', 'Invalid preview mode');
    check(theme === undefined || theme === 'dark' || theme === 'light', 'Invalid preview theme');
    const rectCss = copyRect(own(raw, 'rectCss'), 'rectangle');
    const clipCss = rawClip === undefined ? undefined : copyRect(rawClip, 'clip');
    keys.add(key);
    previews.push({
      key,
      specimenId,
      mode,
      rectCss,
      ...(clipCss === undefined ? {} : { clipCss }),
      ...(theme === undefined ? {} : { theme }),
      ...(monochrome === undefined ? {} : { monochrome }),
      ...(lit === undefined ? {} : { lit }),
      ...(rawDebug === undefined ? {} : { debug: copyDebugFlags(rawDebug) }),
    });
  });
  return previews;
}

function currentDebug(local: DebugFlags | undefined, inherited: DebugFlags): Required<DebugFlags> {
  return {
    footprint: local?.footprint ?? inherited.footprint ?? false,
    ports: local?.ports ?? inherited.ports ?? false,
    origin: local?.origin ?? inherited.origin ?? false,
  };
}

function hasSameDebug(a: Required<DebugFlags>, b: Required<DebugFlags>): boolean {
  return a.footprint === b.footprint && a.ports === b.ports && a.origin === b.origin;
}

function specimenBounds(specimen: AssemblySpecimen, mode: ViewMode): Bounds {
  const {
    footprint: [maxU, maxV],
    heightEnvelope,
  } = specimen;
  return {
    minU: 0,
    minV: 0,
    minZ: 0,
    maxU,
    maxV,
    // The volume recipe uses the Float32 envelope. Port heights retain authored precision.
    maxHeightZ: mode === 'plan' ? 0 : Math.max(heightEnvelope, Math.fround(heightEnvelope)),
  };
}

function prepareGeometry(
  world: CompiledWorldPack,
  specimen: AssemblySpecimen,
  options: SpecimenPreview,
  revision: number,
): RenderChunk {
  const source = {
    type: 'specimen' as const,
    id: specimen.id,
    ...(options.lit === undefined ? {} : { lit: options.lit }),
  };
  const recipe = resolveAssemblyRender(world, {
    source,
    view: { mode: options.mode },
  });
  const flat = options.mode === 'plan' || recipe.height === 0;
  const parts = flat ? [recipe.flatPart] : recipe.parts;
  const bounds = specimenBounds(specimen, options.mode);
  const chunk: RenderChunk = {
    originU: 0,
    originV: 0,
    geometryRevision: revision,
    volumes: parts.map(({ template, material, outline }) => ({
      template,
      material,
      bounds,
      geometry: Float64Array.of(0, 0, 0, ...recipe.footprint, flat ? 1 : recipe.height),
      attributes: Float32Array.of(...(outline ? OUTLINE_TINT : recipe.accent), recipe.emissive),
    })),
  };
  const { templates, atlas } = resourcesFor(world);
  validateChunk(chunk, templates, atlas);
  return chunk;
}

function prepareOverlay(
  world: CompiledWorldPack,
  preview: Preview,
  revision: number,
): RenderOverlay {
  const { options, specimen } = preview;
  const field = world.fieldStyle({ mode: options.mode });
  const decor = { outline: [], contact: [] };
  appendObjectDecor(
    decor,
    {
      u: 0,
      v: 0,
      z: 0,
      footprint: specimen.footprint,
      origin: specimen.origin,
      ports: specimen.ports,
    },
    options.mode,
    field.contact.radiusWorld,
    true,
    preview.debug,
  );
  const polylines = objectDecorBatches(decor, field);
  checkLines(polylines);
  return { revision, polylines };
}

function fitSpecimen(specimen: AssemblySpecimen, options: SpecimenPreview) {
  const { width: widthCss, height: heightCss } = options.rectCss;
  const camera = createViewportCamera({ mode: options.mode, widthCss, heightCss });
  camera.fitBounds(specimenBounds(specimen, options.mode), {
    paddingCss: Math.min(10, Math.min(widthCss, heightCss) / 4),
    durationMs: 0,
  });
  return camera;
}

function coverage() {
  return {
    masks: [] as Mutable<PreviewMask>[],
    count: 0,
    ratioX: 0,
    ratioY: 0,
    widthPx: 0,
    heightPx: 0,
  };
}

export function createPreviews(backend: RenderBackend): Previews {
  let entries = new Map<string, Preview>();
  let world: CompiledWorldPack | null = null;
  let catalog = new Map<string, AssemblySpecimen>();
  let nextId = 0;
  let nextRevision = 0;
  const views: RenderSubview[] = [];
  let pending = coverage();
  let committed = coverage();
  let ordered: Preview[] = [];

  function set(
    input: readonly SpecimenPreview[],
    nextWorld: CompiledWorldPack,
    debug: DebugFlags,
  ): void {
    const sameWorld = world === nextWorld;
    const nextCatalog = sameWorld
      ? catalog
      : new Map(nextWorld.specimens.map((item) => [item.id, item]));
    const next = new Map<string, Preview>();
    const changes: Change[] = [];
    for (const options of input) {
      const { key, specimenId, mode, rectCss, clipCss, theme, monochrome, lit } = options;
      const specimen = nextCatalog.get(specimenId);
      check(specimen !== undefined, `Unknown preview specimen: ${specimenId}`);

      const old = sameWorld ? entries.get(key) : undefined;
      const id = old?.id ?? `preview:${nextId++}`;
      const sameShape = !!old && old.specimen === specimen && old.options.mode === mode;
      const chunk = sameShape
        ? old.chunk
        : prepareGeometry(nextWorld, specimen, options, ++nextRevision);
      const current = currentDebug(options.debug, debug);
      const renderTheme = theme ?? old?.theme ?? 'dark';
      const renderMonochrome = monochrome ?? old?.monochrome ?? false;
      const { background, palette } =
        old?.options.mode === mode &&
        old.theme === renderTheme &&
        old.monochrome === renderMonochrome
          ? { background: old.view.background, palette: old.view.palette! }
          : worldPalette(nextWorld, mode, renderTheme, renderMonochrome);
      const camera =
        sameShape &&
        rectCss.width === old.options.rectCss.width &&
        rectCss.height === old.options.rectCss.height
          ? old.view.camera
          : fitSpecimen(specimen, options);
      const preview: Preview = {
        id,
        options,
        specimen,
        chunk,
        debug: current,
        theme: renderTheme,
        monochrome: renderMonochrome,
        view: {
          camera,
          background,
          palette,
          chunks: old?.view.chunks ?? [id],
          rectCss,
          ...(clipCss === undefined ? {} : { clipCss }),
        },
      };
      next.set(key, preview);
      let instances: InstancePatch[] | undefined;
      if (sameShape && (old.options.lit ?? false) !== (lit ?? false)) {
        instances = chunk.volumes!.map(({ attributes }, batch) => ({
          batch,
          offset: 0,
          attributes: Float32Array.of(attributes[0]!, attributes[1]!, attributes[2]!, lit ? 1 : 0),
        }));
        const { templates, atlas } = resourcesFor(nextWorld);
        validateInstancePatches(chunk, instances, templates, atlas);
      }
      if (!sameShape || !hasSameDebug(current, old.debug)) {
        changes.push({
          preview,
          replaceChunk: !sameShape,
          ...(instances === undefined ? {} : { instances }),
          overlay: prepareOverlay(nextWorld, preview, ++nextRevision),
        });
      } else if (instances) {
        changes.push({ preview, replaceChunk: false, instances });
      }
    }
    const previous = entries;
    entries = next;
    ordered = [...next.values()];
    world = nextWorld;
    catalog = nextCatalog;
    for (const [key, preview] of previous) {
      if (next.get(key)?.id !== preview.id) {
        backend.setChunk(preview.id, null);
      }
    }
    for (const { preview, replaceChunk, instances, overlay } of changes) {
      if (replaceChunk) {
        backend.setChunk(preview.id, preview.chunk, PREVIEW_REGISTRATION);
      }
      if (instances?.length) {
        backend.patchInstances(preview.id, instances);
      }
      if (overlay) {
        backend.setOverlay(preview.id, overlay);
      }
    }
  }

  function setDebug(debug: DebugFlags): void {
    if (!world) {
      return;
    }
    const changes: { key: string; preview: Preview; overlay: RenderOverlay }[] = [];
    for (const [key, old] of entries) {
      const current = currentDebug(old.options.debug, debug);
      if (!hasSameDebug(old.debug, current)) {
        const preview = { ...old, debug: current };
        changes.push({ key, preview, overlay: prepareOverlay(world, preview, ++nextRevision) });
      }
    }
    for (const { key, preview, overlay } of changes) {
      entries.set(key, preview);
      backend.setOverlay(preview.id, overlay);
    }
    if (changes.length > 0) {
      ordered = [...entries.values()];
    }
  }

  return {
    set,
    setDebug,
    get masks() {
      return pending.masks;
    },
    get maskCount() {
      return pending.count;
    },
    clear(): void {
      const previous = entries;
      entries = new Map();
      world = null;
      catalog.clear();
      pending.count = views.length = 0;
      ordered.length = 0;
      for (const preview of previous.values()) {
        backend.setChunk(preview.id, null);
      }
    },
    collect(frame: RenderFrame, theme: WorldTheme, monochrome: boolean): readonly RenderSubview[] {
      const { widthCss, heightCss } = frame.camera;
      const { masks } = pending;
      pending.ratioX = frame.widthPx / widthCss;
      pending.ratioY = frame.heightPx / heightCss;
      pending.widthPx = frame.widthPx;
      pending.heightPx = frame.heightPx;
      let count = 0;
      if (widthCss && heightCss && world) {
        for (let i = 0; i < ordered.length; i++) {
          const preview = ordered[i]!;
          const { rectCss: rect, clipCss: clip = rect } = preview.options;
          const left = Math.max(0, rect.x, clip.x);
          const top = Math.max(0, rect.y, clip.y);
          const right = Math.min(widthCss, rect.x + rect.width, clip.x + clip.width);
          const bottom = Math.min(heightCss, rect.y + rect.height, clip.y + clip.height);
          // Input and map label placement share CSS coverage even if the GPU scissor rounds to zero.
          if (left >= right || top >= bottom) {
            continue;
          }
          const nextTheme = preview.options.theme ?? theme;
          const nextMonochrome = preview.options.monochrome ?? monochrome;
          if (preview.theme !== nextTheme || preview.monochrome !== nextMonochrome) {
            const appearance = worldPalette(world, preview.options.mode, nextTheme, nextMonochrome);
            preview.view.background = appearance.background;
            preview.view.palette = appearance.palette;
            preview.theme = nextTheme;
            preview.monochrome = nextMonochrome;
          }
          const mask = (masks[count] ??= { left, top, right, bottom });
          mask.left = left;
          mask.top = top;
          mask.right = right;
          mask.bottom = bottom;
          views[count++] = preview.view;
        }
      }
      pending.count = views.length = count;
      return views;
    },
    commit(): void {
      const previous = committed;
      committed = pending;
      pending = previous;
    },
    resetCommitted(): void {
      committed.count = 0;
    },
    contains(x, y, candidate): boolean {
      const { masks, count } = candidate ? pending : committed;
      for (let i = 0; i < count; i++) {
        const { left, top, right, bottom } = masks[i]!;
        if (x >= left && x < right && y >= top && y < bottom) {
          return true;
        }
      }
      return false;
    },
    exposedPixel(x, y, candidate, out, strokeCss) {
      // Input and labels use CSS rectangles. For a visible placement
      // sample also require a pixel outside the rounded scissor edges.
      if (this.contains(x, y, candidate)) {
        return null;
      }
      const { masks, count, ratioX, ratioY, widthPx, heightPx } = candidate ? pending : committed;
      // A direction mark needs at least one drawing-buffer pixel across
      // its stroke. Keep the scene detail thresholds entirely in CSS units.
      if (strokeCss !== undefined && strokeCss * Math.min(ratioX, ratioY) < 1) {
        return null;
      }
      const px = Math.floor(x * ratioX);
      const py = Math.floor(y * ratioY);
      if (!(px >= 0 && py >= 0 && px < widthPx && py < heightPx)) {
        return null;
      }
      for (let i = 0; i < count; i++) {
        const { left, top, right, bottom } = masks[i]!;
        if (
          px >= Math.round(left * ratioX) &&
          px < Math.round(right * ratioX) &&
          py >= Math.round(top * ratioY) &&
          py < Math.round(bottom * ratioY)
        ) {
          return null;
        }
      }
      out.x = (px + 0.5) / ratioX;
      out.y = (py + 0.5) / ratioY;
      // One subpixel at the minimum four fractional bits in OpenGL ES 3.
      // The rounded buffer dimensions can give each axis a different scale.
      out.marginX = 1 / (16 * ratioX);
      out.marginY = 1 / (16 * ratioY);
      return out;
    },
  };
}
