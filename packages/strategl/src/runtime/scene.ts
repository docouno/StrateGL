import { check, isPlainObject, typedArrayLength } from '../guards.js';
import type { PressGeometry } from '../interaction/pick.js';
import { checkAttribute, readAttribute } from '../layout/attributes.js';
import { openSnapshot, type AttributePatch } from '../layout/handle.js';
import type { Scalar } from '../layout/model.js';
import type { RouteIndex } from '../layout/route-index.js';
import type { Bounds, Chunk, SceneSnapshot } from '../layout/snapshot.js';
import { buildSummaries } from '../layout/summary.js';
import { buildSpatialIndexFromValidated, type SpatialIndex } from '../layout/spatial-index.js';
import { validateSceneSnapshot } from '../layout/validate-snapshot.js';
import type { RenderBackend, RenderChunk, RenderOverlay } from '../render/backend.js';
import {
  checkRevision,
  prepareAtlas,
  prepareTemplate,
  validateChunk,
  validateInstancePatches,
  type ChunkData,
} from '../render/descriptors.js';
import type { OwnedWebGL2Backend } from '../render/webgl2.js';
import type { CameraView } from '../viewport/camera.js';
import { sortIndices } from '../viewport/frustum.js';
import { intersectsFrustum, upper } from '../viewport/geometry.js';
import { resolveAssemblyRender } from '../world/compile.js';
import type { AssemblyDetail, CompiledWorldPack } from '../world/types.js';
import {
  createDecorationBuilder,
  createGroundBuilder,
  groundBounds,
  groundRanges,
} from './ground.js';
import { unitBoxTemplate } from '../world/geometry.js';
import {
  groupRegionRows,
  prepareRows,
  type PlanRun,
  SCENE_BOX,
  prepareInstances,
  prepareInstanceEdits,
  publishInstanceEdits,
  type ObjectEntry,
  type Representation,
} from './instances.js';
import { createLodPages, type LodPages } from './lod-pages.js';
import { orderedPlanChunks } from './plan-order.js';
import {
  prepareSummaryPages,
  summaryTemplates,
  type Overview,
  type SummaryPageChange,
} from './summary-pages.js';

const SHOW_VOLUME = 1;
const SHOW_DECOR = 2;

function sceneBounds(snapshot: SceneSnapshot): Bounds | null {
  let minU = Infinity;
  let minV = Infinity;
  let minZ = Infinity;
  let maxU = -Infinity;
  let maxV = -Infinity;
  let maxHeightZ = -Infinity;
  for (let i = 0; i < snapshot.chunks.length; i++) {
    const { bounds } = snapshot.chunks[i]!;
    minU = Math.min(minU, bounds.minU);
    minV = Math.min(minV, bounds.minV);
    minZ = Math.min(minZ, bounds.minZ);
    maxU = Math.max(maxU, bounds.maxU);
    maxV = Math.max(maxV, bounds.maxV);
    maxHeightZ = Math.max(maxHeightZ, bounds.maxHeightZ);
  }
  return snapshot.chunks.length ? { minU, minV, minZ, maxU, maxV, maxHeightZ } : null;
}

export function chooseDetail(
  previous: AssemblyDetail,
  visible: number,
  pitch: number,
): AssemblyDetail {
  if (previous === 'full') {
    return visible > 2_500 || pitch < 8 ? 'coarse' : 'full';
  }
  return visible <= 2_000 && pitch >= 10 ? 'full' : 'coarse';
}

interface ScenePatch {
  readonly patch: AttributePatch | null;
  readonly reshaped: readonly Representation[];
  readonly visualChanged: boolean;
  readonly changes: readonly SummaryPageChange[];
}

export interface SceneBinding {
  readonly routing: RouteIndex | undefined;
  readonly snapshot: SceneSnapshot;
  readonly world: CompiledWorldPack;
  readonly index: SpatialIndex;
  readonly lod: LodPages | undefined;
  readonly overview: Overview | undefined;
  readonly bounds: Bounds | null;
  readonly accents: ReadonlyMap<string, string>;
  install(backend: Pick<OwnedWebGL2Backend, 'installSceneChunk'>): void;
  release(backend: RenderBackend): void;
  patch(
    backend: Pick<RenderBackend, 'patchInstances'>,
    id: string,
    key: string,
    value: Scalar,
    press?: PressGeometry,
  ): ScenePatch;
  countVisible(camera: CameraView, chunks: readonly number[], marginCss: number): number;
  append(
    chunks: readonly number[],
    mode: CameraView['mode'],
    detail: AssemblyDetail,
    out: string[],
  ): number;
}

export interface PrepareSceneOptions {
  readonly containerAccents?: ReadonlyMap<string, string>;
  readonly lod?: { readonly maxInstances: number };
  readonly routing?: boolean;
  readonly prebuiltRouting?: RouteIndex;
}

export function prepareScene(
  snapshot: SceneSnapshot,
  world: CompiledWorldPack,
  namespace: string,
  options: PrepareSceneOptions = {},
): SceneBinding {
  const rawOptions: unknown = options;
  check(isPlainObject(rawOptions), 'Invalid scene options');
  // Host getters and iterators can patch or transfer the candidate snapshot.
  // Finish reading them before validation and recipe resolution.
  const { containerAccents, lod, routing: routingOption, prebuiltRouting } = options;
  const rawLod: unknown = lod;
  check(
    lod === undefined || isPlainObject(rawLod),
    'Expected a positive safe integer for lod.maxInstances',
  );
  const budget = lod?.maxInstances;
  check(
    lod === undefined || (typeof budget === 'number' && Number.isSafeInteger(budget) && budget > 0),
    'Expected a positive safe integer for lod.maxInstances',
  );
  check(containerAccents !== null, 'Invalid container accents');
  const accents = new Map(containerAccents);
  check(
    routingOption === undefined || typeof routingOption === 'boolean',
    'Expected a boolean for routing',
  );
  const validated = validateSceneSnapshot(snapshot, {
    buildRouting: routingOption === true && prebuiltRouting === undefined,
  });
  const routing = prebuiltRouting ?? validated.routing;
  const index = buildSpatialIndexFromValidated(validated);
  const handle = openSnapshot(snapshot);
  const bounds = sceneBounds(snapshot);
  if (accents.size) {
    const ids = new Set<string>();
    for (let i = 0; i < snapshot.containers.length; i++) {
      ids.add(snapshot.containers[i]!.id);
    }
    for (const [id, color] of accents) {
      check(ids.has(id) && typeof color === 'string', 'Invalid container accent');
    }
  }
  const objectsById = new Map<string, ObjectEntry>();
  const registrations = new Map<string, { chunk: ChunkData; overlay?: RenderOverlay }>();
  const templates = new Map(
    Array.from(world.templates, ([id, template]) => [id, prepareTemplate(template)]),
  );
  templates.set(SCENE_BOX, prepareTemplate(unitBoxTemplate()));
  if (budget !== undefined) {
    for (const [id, template] of summaryTemplates()) {
      templates.set(id, prepareTemplate(template));
    }
  }
  const atlas = prepareAtlas(world.atlas);
  function register(id: string, chunk: RenderChunk, overlay?: RenderOverlay): void {
    // Runtime pages and their arrays are private to this binding and its owned backend.
    checkRevision(chunk.geometryRevision);
    const data = { source: chunk, bounds: validateChunk(chunk, templates, atlas) };
    if (overlay) {
      checkRevision(overlay.revision);
      registrations.set(id, { chunk: data, overlay });
    } else {
      registrations.set(id, { chunk: data });
    }
  }

  const resolveRows = (chunk: Chunk) => prepareRows(snapshot, chunk, world, accents);
  const { chunks } = snapshot;
  const rows =
    budget !== undefined
      ? Array.from({ length: chunks.length }, (_, i) => resolveRows(chunks[i]!))
      : undefined;
  const model =
    rows &&
    buildSummaries(snapshot, ({ chunk, kind, row }) => {
      const first =
        kind === 'nodes' ? 0 : typedArrayLength(snapshot.chunks[chunk]!.nodes.entityIndex);
      return rows[chunk]![first + row]!.recipe.actualHeight;
    });
  const conflicts = model ? undefined : orderedPlanChunks(snapshot, index);
  const ordered: PlanRun[] = [];
  const visibleOrder: number[] = [];
  const prepareGround = createGroundBuilder(world);
  const prepareDecorations = createDecorationBuilder(world);
  const lodPages = model && createLodPages(model, budget!);
  const draw = Array.from({ length: chunks.length }, (_, chunkIndex) => {
    const chunk = chunks[chunkIndex]!;
    const prefix = namespace + ':' + chunkIndex;
    const ground = groundRanges(chunk, model).map(({ region, rows }) => {
      const id = prefix + ':ground:' + region;
      const page = prepareGround(snapshot, chunk, rows);
      if (lodPages) {
        const fragment = model.regions[region]!.fragment;
        const bounds = groundBounds(snapshot, chunk, fragment);
        const guides = page.polylines!.filter((line) => line.color === 'hairline');
        const grid = guides.length ? id + ':grid' : undefined;
        if (grid) {
          register(grid, {
            originU: page.originU,
            originV: page.originV,
            geometryRevision: page.geometryRevision,
            polylines: guides,
          });
        }
        // Each grid ground page owns a single clipped fragment and no routes.
        const polylines = page.polylines!.filter((line) => line.color !== 'hairline');
        lodPages.addGround(region, {
          id,
          bounds,
          grid,
          chunk: chunkIndex,
          perimeter: polylines[0]?.segments,
        });
        register(id, { ...page, polylines });
      } else {
        register(id, page);
      }
      return { id, region };
    });
    const source = rows?.[chunkIndex] ?? resolveRows(chunk);
    const keys = conflicts?.get(chunkIndex);
    const ordinals = groupRegionRows(source, model?.regionByRank, keys);
    const pages = prepareInstances(
      ordinals ? Array.from(ordinals, (i) => source[i]!) : source,
      chunk,
      world.atlas.materials[0]!.id,
      prefix,
      objectsById,
      register,
      model?.regionByRank,
      ordinals && keys?.length ? ordinals.map((i) => keys[i]!) : keys,
      ordered,
    );
    const portTops = new Float64Array(
      typedArrayLength(chunk.nodes.entityIndex) + typedArrayLength(chunk.landmarks.entityIndex),
    );
    const decor = pages.map(({ first, end }, page) => {
      const overlay = prepareDecorations(snapshot, chunk, first, end, portTops, ordinals);
      const id = prefix + ':decor:' + page;
      register(
        id,
        {
          originU: chunk.origin[0]!,
          originV: chunk.origin[1]!,
          geometryRevision: 0,
        },
        overlay,
      );
      lodPages?.addDetail(chunk, pages[page]!, id, ordinals, portTops);
      return id;
    });
    return { ground, pages, decor, portTops, ordinals };
  });
  // Stable sorting also preserves the original order of pages sharing a key.
  ordered.sort((a, b) => a.order - b.order);
  ordered.forEach((page, i) => {
    page.order = i;
  });
  const summary =
    model &&
    prepareSummaryPages(model, world, snapshot.geometryRevision, namespace, objectsById, register);

  return {
    routing,
    snapshot,
    world,
    index,
    lod: summary && lodPages!.finish(summary),
    overview: summary?.overview,
    bounds,
    accents,
    install(backend) {
      for (const [id, { chunk, overlay }] of registrations) {
        backend.installSceneChunk(id, chunk, overlay);
      }
    },
    release(backend: RenderBackend) {
      for (const id of registrations.keys()) {
        backend.setChunk(id, null);
      }
    },
    patch(
      backend: Pick<RenderBackend, 'patchInstances'>,
      id: string,
      key: string,
      value: Scalar,
      press?: PressGeometry,
    ) {
      const target = objectsById.get(id);
      check(target !== undefined, 'Unknown patch target: ' + id);
      checkAttribute(key, value);
      if (readAttribute(target.record.attributes, key) === value) {
        return { patch: null, reshaped: [], visualChanged: false, changes: [] };
      }
      const resolved = target.mappedAttributes.has(key)
        ? resolveAssemblyRender(world, target.request, { key, value })
        : null;
      const updates = resolved ? prepareInstanceEdits(world, target, resolved) : [];
      const reshaped = updates
        .filter(({ update }) => update.geometry !== undefined)
        .map(({ representation }) => representation);
      const edit = resolved ? summary?.prepareEdit(target, resolved, updates) : undefined;
      // A stage change can introduce new geometry. Validate every destination
      // before advancing the snapshot revision or publishing the reduction.
      for (const { page, update } of updates) {
        validateInstancePatches(
          registrations.get(page.id)!.chunk.source,
          [update],
          templates,
          atlas,
        );
      }
      // Only a shape change can affect the current ray. A replacement pack
      // may map different attributes from the pack that is still on screen.
      if (press && (reshaped.length || press.world !== world) && !press.attributes.has(id)) {
        press.attributes.set(id, { ...target.record.attributes });
      }
      const patch = handle.patchAttribute(id, key, value);
      edit?.commit(press);
      publishInstanceEdits(backend, updates);
      return {
        patch,
        reshaped,
        visualChanged: updates.length > 0 || !!edit?.changes.length,
        changes: edit?.changes ?? [],
      };
    },
    countVisible(camera, chunks, marginCss) {
      const { mode, centerU, centerV } = camera;
      const planZoom = mode === 'plan' ? camera.zoom : camera.zoom * 0.5;
      const halfX = upper(camera.widthCss / 2 / planZoom);
      const halfY = upper(camera.heightCss / 2 / planZoom);
      const diagonal = mode === 'isometric' ? halfY + halfX / 2 : 0;
      const decorX = upper((camera.widthCss / 2 + marginCss) / planZoom);
      const decorY = upper((camera.heightCss / 2 + marginCss) / planZoom);
      const decorDiagonal = mode === 'isometric' ? decorY + decorX / 2 : 0;
      let count = 0;
      for (const index of chunks) {
        const chunk = snapshot.chunks[index]!;
        const { origin } = chunk;
        const { portTops, pages, ordinals } = draw[index]!;
        const nodeCount = typedArrayLength(chunk.nodes.entityIndex);
        for (const page of pages) {
          page.visible = 0;
          const { first, end } = page;
          let shown = 0;
          for (let position = first; position < end; position++) {
            const ordinal = ordinals ? ordinals[position]! : position;
            const columns = ordinal < nodeCount ? chunk.nodes : chunk.landmarks;
            const row = ordinal < nodeCount ? ordinal : ordinal - nodeCount;
            const u = columns.u[row]!;
            const v = columns.v[row]!;
            const z = columns.baseZ[row]!;
            const minU = origin[0]! + u;
            const minV = origin[1]! + v;
            const maxU = origin[0]! + (u + columns.spanU[row]!);
            const maxV = origin[1]! + (v + columns.spanV[row]!);
            if (
              intersectsFrustum(
                mode,
                centerU,
                centerV,
                halfX,
                halfY,
                diagonal,
                minU,
                minV,
                z,
                maxU,
                maxV,
                z + columns.heightEnvelope[row]!,
              )
            ) {
              count++;
              shown |= SHOW_VOLUME;
            }
            if (
              !(shown & SHOW_DECOR) &&
              intersectsFrustum(
                mode,
                centerU,
                centerV,
                decorX,
                decorY,
                decorDiagonal,
                minU,
                minV,
                z,
                maxU,
                maxV,
                portTops[ordinal]!,
              )
            ) {
              shown |= SHOW_DECOR;
            }
          }
          page.visible = shown;
        }
      }
      return count;
    },
    append(chunks, mode, detail, out) {
      let offset = 0;
      let orderCount = 0;
      for (const index of chunks) {
        const { ground, pages, decor } = draw[index]!;
        for (const entry of ground) {
          out[offset++] = entry.id;
        }
        for (let i = 0; i < pages.length; i++) {
          const page = pages[i]!;
          if (page.visible & SHOW_VOLUME) {
            if (mode === 'isometric') {
              out[offset++] = page[detail];
            } else if (typeof page.plan === 'string') {
              out[offset++] = page.plan;
            } else {
              for (const run of page.plan) {
                visibleOrder[orderCount++] = run.order;
              }
            }
          }
          if (detail === 'full' && page.visible & SHOW_DECOR) {
            out[offset++] = decor[i]!;
          }
        }
      }
      if (orderCount) {
        visibleOrder.length = orderCount;
        sortIndices(visibleOrder, ordered.length);
        for (const order of visibleOrder) {
          out[offset++] = ordered[order]!.id;
        }
      }
      return offset;
    },
  };
}
