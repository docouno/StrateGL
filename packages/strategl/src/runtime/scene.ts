import { assertBuffersAttached, check, isBufferAttached, isPlainObject } from '../guards.js';
import type { PressGeometry } from '../interaction/pick.js';
import { buildTargetIndexFromValidated, type TargetIndex } from '../interaction/target-index.js';
import { checkAttribute, readAttribute } from '../layout/attributes.js';
import type { ObjectColumns } from '../layout/columns.js';
import {
  openCheckedSnapshot,
  type AttributePatch,
  type CheckedSnapshotHandle,
} from '../layout/handle.js';
import type { Scalar } from '../layout/model.js';
import type { RouteIndex } from '../layout/route-index.js';
import type { Bounds, SceneSnapshot } from '../layout/snapshot.js';
import { buildSummaries } from '../layout/summary.js';
import { buildSpatialIndexFromValidated, type SpatialIndex } from '../layout/spatial-index.js';
import {
  validateSceneSnapshot,
  type ValidatedSnapshotStructure,
} from '../layout/validate-snapshot.js';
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

function sceneBounds(chunkBounds: Float64Array, chunkCount: number): Bounds | null {
  if (chunkCount === 0) {
    return null;
  }
  let minU = Infinity;
  let minV = Infinity;
  let minZ = Infinity;
  let maxU = -Infinity;
  let maxV = -Infinity;
  let maxHeightZ = -Infinity;
  for (let i = 0; i < chunkCount; i++) {
    const o = i * 6;
    minU = Math.min(minU, chunkBounds[o]!);
    minV = Math.min(minV, chunkBounds[o + 1]!);
    minZ = Math.min(minZ, chunkBounds[o + 2]!);
    maxU = Math.max(maxU, chunkBounds[o + 3]!);
    maxV = Math.max(maxV, chunkBounds[o + 4]!);
    maxHeightZ = Math.max(maxHeightZ, chunkBounds[o + 5]!);
  }
  return { minU, minV, minZ, maxU, maxV, maxHeightZ };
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
  readonly targetIndex: TargetIndex | undefined;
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
    isCurrent?: () => boolean,
  ): ScenePatch;
  countVisible(camera: CameraView, chunks: readonly number[], marginCss: number): number;
  append(
    chunks: readonly number[],
    mode: CameraView['mode'],
    detail: AssemblyDetail,
    out: string[],
  ): number;
}

const EMPTY_ACCENTS: ReadonlyMap<string, string> = new Map();

export interface ParsedSceneOptions {
  readonly accents: ReadonlyMap<string, string>;
  readonly budget: number | undefined;
  readonly routing: boolean;
}

export function readSceneOptions(rawOptions: unknown): ParsedSceneOptions {
  check(isPlainObject(rawOptions), 'Invalid scene options');
  const containerAccents = rawOptions.containerAccents;
  const lod = rawOptions.lod;
  const routing = rawOptions.routing;
  check(
    lod === undefined || isPlainObject(lod),
    'Expected a positive safe integer for lod.maxInstances',
  );
  const budget = lod?.maxInstances;
  check(
    lod === undefined || (typeof budget === 'number' && Number.isSafeInteger(budget) && budget > 0),
    'Expected a positive safe integer for lod.maxInstances',
  );
  let accents: ReadonlyMap<string, string> = EMPTY_ACCENTS;
  if (containerAccents !== undefined) {
    check(
      containerAccents !== null &&
        typeof containerAccents === 'object' &&
        typeof (containerAccents as Record<PropertyKey, unknown>)[Symbol.iterator] === 'function',
      'Invalid container accents',
    );
    const copied = new Map<string, string>();
    for (const entry of containerAccents as Iterable<unknown>) {
      check(entry !== null && typeof entry === 'object', 'Invalid container accent');
      const key = (entry as Record<number, unknown>)[0];
      const color = (entry as Record<number, unknown>)[1];
      check(typeof key === 'string' && typeof color === 'string', 'Invalid container accent');
      copied.set(key, color);
    }
    accents = copied;
  }
  check(routing === undefined || typeof routing === 'boolean', 'Expected a boolean for routing');
  return {
    accents,
    budget: budget as number | undefined,
    routing: routing === true,
  };
}

export interface PrepareSceneOptions {
  readonly containerAccents?: ReadonlyMap<string, string>;
  readonly lod?: { readonly maxInstances: number };
  readonly routing?: boolean;
  readonly parsed?: ParsedSceneOptions;
  readonly prebuiltRouting?: RouteIndex;
  readonly collectTargets?: boolean;
}

type SceneRegistration = { chunk: ChunkData; overlay?: RenderOverlay };

interface ChunkDraw {
  readonly ground: readonly { readonly id: string; readonly region: number }[];
  readonly pages: ReturnType<typeof prepareInstances>;
  readonly decor: readonly string[];
  readonly portTops: Float64Array;
  readonly ordinals: Uint32Array | undefined;
}

interface SceneBindingState {
  readonly routing: RouteIndex | undefined;
  readonly targetIndex: TargetIndex | undefined;
  readonly snapshot: SceneSnapshot;
  readonly world: CompiledWorldPack;
  readonly index: SpatialIndex;
  readonly lod: LodPages | undefined;
  readonly overview: Overview | undefined;
  readonly bounds: Bounds | null;
  readonly accents: ReadonlyMap<string, string>;
  readonly handle: CheckedSnapshotHandle;
  readonly objectsById: Map<string, ObjectEntry>;
  readonly registrations: Map<string, SceneRegistration>;
  readonly templates: Map<string, ReturnType<typeof prepareTemplate>>;
  readonly atlas: ReturnType<typeof prepareAtlas>;
  readonly draw: readonly ChunkDraw[];
  readonly chunkNodeCounts: Uint32Array;
  readonly chunkOrigins: readonly Float64Array<ArrayBuffer>[];
  readonly chunkNodes: readonly (ObjectColumns | null)[];
  readonly chunkLandmarks: readonly (ObjectColumns | null)[];
  readonly chunkOriginBuffers: readonly ArrayBuffer[];
  readonly chunkNodeBuffers: readonly (ArrayBuffer | readonly ArrayBuffer[])[];
  readonly chunkLandmarkBuffers: readonly (ArrayBuffer | readonly ArrayBuffer[])[];
  readonly ordered: readonly PlanRun[];
  readonly visibleOrder: number[];
  readonly summary: ReturnType<typeof prepareSummaryPages> | undefined;
}

function createSceneRegistrar(
  registrations: Map<string, SceneRegistration>,
  templates: ReadonlyMap<string, ReturnType<typeof prepareTemplate>>,
  atlas: ReturnType<typeof prepareAtlas>,
): (id: string, chunk: RenderChunk, overlay?: RenderOverlay) => void {
  return (id, chunk, overlay) => {
    // Runtime pages and their arrays are private to this binding and its owned backend.
    checkRevision(chunk.geometryRevision);
    const data = { source: chunk, bounds: validateChunk(chunk, templates, atlas) };
    if (overlay) {
      checkRevision(overlay.revision);
      registrations.set(id, { chunk: data, overlay });
    } else {
      registrations.set(id, { chunk: data });
    }
  };
}

function verifySnapshotBuffers(validated: ValidatedSnapshotStructure): void {
  assertBuffersAttached(validated.checkedBuffers, 'Invalid or detached snapshot chunk');
  assertBuffersAttached(validated.chunkOriginBuffers, 'Invalid or detached snapshot chunk');
  assertBuffersAttached(validated.chunkNodeBuffers, 'Invalid or detached snapshot chunk');
  assertBuffersAttached(validated.chunkLandmarkBuffers, 'Invalid or detached snapshot chunk');
}

function createSceneBinding(state: SceneBindingState): SceneBinding {
  const {
    routing,
    targetIndex,
    snapshot,
    world,
    index,
    lod,
    overview,
    bounds,
    accents,
    handle,
    objectsById,
    registrations,
    templates,
    atlas,
    draw,
    chunkNodeCounts,
    chunkOrigins,
    chunkNodes,
    chunkLandmarks,
    chunkOriginBuffers,
    chunkNodeBuffers,
    chunkLandmarkBuffers,
    ordered,
    visibleOrder,
    summary,
  } = state;
  return {
    routing,
    targetIndex,
    snapshot,
    world,
    index,
    lod,
    overview,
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
      isCurrent?: () => boolean,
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
      const savedAttributes =
        press && (reshaped.length || press.world !== world) && !press.attributes.has(id)
          ? { ...target.record.attributes }
          : undefined;
      check(!isCurrent || isCurrent(), 'Scene changed during attribute patch');
      const patch = handle.patchAttribute(id, key, value, isCurrent);
      if (patch === null) {
        return { patch: null, reshaped: [], visualChanged: false, changes: [] };
      }
      if (savedAttributes && press && !press.attributes.has(id)) {
        press.attributes.set(id, savedAttributes);
      }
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
        check(
          isBufferAttached(chunkOriginBuffers[index]!) &&
            isBufferAttached(chunkNodeBuffers[index]!) &&
            isBufferAttached(chunkLandmarkBuffers[index]!),
          'Invalid or detached snapshot chunk',
        );
        const origin = chunkOrigins[index]!;
        const nodeCols = chunkNodes[index];
        const landmarkCols = chunkLandmarks[index];
        const { portTops, pages, ordinals } = draw[index]!;
        const nodeCount = chunkNodeCounts[index]!;
        for (const page of pages) {
          page.visible = 0;
          const { first, end } = page;
          let shown = 0;
          for (let position = first; position < end; position++) {
            const ordinal = ordinals ? ordinals[position]! : position;
            const columns = ordinal < nodeCount ? nodeCols! : landmarkCols!;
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
  const { parsed, prebuiltRouting, collectTargets } = options;
  const { accents, budget, routing: routingEnabled } = parsed ?? readSceneOptions(options);
  const validated = validateSceneSnapshot(snapshot, {
    collectTargets: collectTargets === true,
    buildRouting: routingEnabled && prebuiltRouting === undefined,
  });
  const routing = prebuiltRouting ?? validated.routing;
  const targetIndex = validated.targets
    ? buildTargetIndexFromValidated(snapshot, validated.targets)
    : undefined;
  const index = buildSpatialIndexFromValidated(validated);
  const handle = openCheckedSnapshot(snapshot);
  const bounds = sceneBounds(validated.chunkBounds, validated.chunkCount);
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
  const registrations = new Map<string, SceneRegistration>();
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
  const register = createSceneRegistrar(registrations, templates, atlas);
  const { chunks } = snapshot;
  const rows =
    budget !== undefined
      ? Array.from({ length: chunks.length }, (_, i) =>
          prepareRows(snapshot, chunks[i]!, world, accents),
        )
      : undefined;
  if (rows) {
    verifySnapshotBuffers(validated);
  }
  const model =
    rows &&
    buildSummaries(snapshot, ({ chunk, kind, row }) => {
      const first = kind === 'nodes' ? 0 : validated.chunkNodeCounts[chunk]!;
      return rows[chunk]![first + row]!.recipe.actualHeight;
    });
  verifySnapshotBuffers(validated);
  const conflicts = model
    ? undefined
    : orderedPlanChunks(snapshot, index, undefined, {
        chunkBounds: validated.chunkBounds,
        chunkOrigins: validated.chunkOrigins,
        chunkNodes: validated.chunkNodes,
        chunkLandmarks: validated.chunkLandmarks,
      });
  const ordered: PlanRun[] = [];
  const visibleOrder: number[] = [];
  const prepareGround = createGroundBuilder(world);
  const prepareDecorations = createDecorationBuilder(world);
  const lodPages = model && createLodPages(model, budget!);
  const draw: ChunkDraw[] = Array.from({ length: chunks.length }, (_, chunkIndex) => {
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
    const source = rows?.[chunkIndex] ?? prepareRows(snapshot, chunk, world, accents);
    if (!rows) {
      check(
        isBufferAttached(validated.chunkOriginBuffers[chunkIndex]!) &&
          isBufferAttached(validated.chunkNodeBuffers[chunkIndex]!) &&
          isBufferAttached(validated.chunkLandmarkBuffers[chunkIndex]!),
        'Invalid or detached snapshot chunk',
      );
    }
    const keys = conflicts?.get(chunkIndex);
    const ordinals = groupRegionRows(source, model?.regionByRank, keys);
    const bo = chunkIndex * 6;
    const chunkBounds: Bounds = {
      minU: validated.chunkBounds[bo]!,
      minV: validated.chunkBounds[bo + 1]!,
      minZ: validated.chunkBounds[bo + 2]!,
      maxU: validated.chunkBounds[bo + 3]!,
      maxV: validated.chunkBounds[bo + 4]!,
      maxHeightZ: validated.chunkBounds[bo + 5]!,
    };
    const chunkOrigin = validated.chunkOrigins[chunkIndex]!;
    const pages = prepareInstances(
      ordinals ? Array.from(ordinals, (i) => source[i]!) : source,
      chunkOrigin,
      chunkBounds,
      world.atlas.materials[0]!.id,
      prefix,
      objectsById,
      register,
      model?.regionByRank,
      ordinals && keys?.length ? ordinals.map((i) => keys[i]!) : keys,
      ordered,
    );
    const portTops = new Float64Array(
      validated.chunkNodeCounts[chunkIndex]! + validated.chunkLandmarkCounts[chunkIndex]!,
    );
    const decor = pages.map(({ first, end }, page) => {
      const overlay = prepareDecorations(snapshot, chunk, first, end, portTops, ordinals);
      const originU = chunkOrigin[0];
      const originV = chunkOrigin[1];
      check(originU !== undefined && originV !== undefined, 'Invalid or detached snapshot chunk');
      const id = prefix + ':decor:' + page;
      register(
        id,
        {
          originU,
          originV,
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
  // Re-verify buffer attachment after recipe/summary resolution so a getter on
  // entity.attributes cannot detach buffers after initial snapshot validation.
  verifySnapshotBuffers(validated);

  return createSceneBinding({
    routing,
    targetIndex,
    snapshot,
    world,
    index,
    lod: summary && lodPages!.finish(summary),
    overview: summary?.overview,
    bounds,
    accents,
    handle,
    objectsById,
    registrations,
    templates,
    atlas,
    draw,
    chunkNodeCounts: validated.chunkNodeCounts,
    chunkOrigins: validated.chunkOrigins,
    chunkNodes: validated.chunkNodes,
    chunkLandmarks: validated.chunkLandmarks,
    chunkOriginBuffers: validated.chunkOriginBuffers,
    chunkNodeBuffers: validated.chunkNodeBuffers,
    chunkLandmarkBuffers: validated.chunkLandmarkBuffers,
    ordered,
    visibleOrder,
    summary,
  });
}
