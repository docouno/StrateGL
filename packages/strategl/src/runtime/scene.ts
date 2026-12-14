import { check } from '../guards.js';
import type { PressGeometry } from '../interaction/pick.js';
import { checkAttribute } from '../layout/attributes.js';
import { createSnapshotEditor, type AttributePatch } from '../layout/handle.js';
import type { Scalar } from '../layout/model.js';
import { buildOverviewIndex } from '../layout/overview-index.js';
import type { Bounds, Chunk, SceneSnapshot } from '../layout/snapshot.js';
import { indexSnapshot, type SpatialIndex } from '../layout/spatial-index.js';
import { drain } from '../layout/steps.js';
import { buildSummaries, type SummaryPeak } from '../layout/summary.js';
import type { ValidatedTargetData } from '../layout/validate-snapshot.js';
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
import { unitBoxTemplate } from '../world/geometry.js';
import type { AssemblyDetail, CompiledWorldPack } from '../world/types.js';
import {
  createDecorationBuilder,
  createGroundBuilder,
  groundBounds,
  groundRanges,
} from './ground.js';
import {
  assemblyRequest,
  groupRegionRows,
  PORTS_PER_PAGE,
  prepareInstanceEdits,
  prepareInstances,
  prepareRows,
  publishInstanceEdits,
  SCENE_BOX,
  type InstancePage,
  type ObjectEntry,
  type PlanRun,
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
  for (const { bounds } of snapshot.chunks) {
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

export interface OverviewBinding {
  readonly kind: 'overview';
  readonly snapshot: undefined;
  readonly index: undefined;
  readonly world: CompiledWorldPack;
  readonly lod: LodPages;
  readonly overview: Overview;
  readonly bounds: Bounds;
  readonly accents: ReadonlyMap<string, string>;
  release(backend: RenderBackend): void;
}

export interface ProgressiveSceneBinding {
  readonly kind: 'graph';
  readonly snapshot: SceneSnapshot;
  readonly targets: ValidatedTargetData | undefined;
  readonly world: CompiledWorldPack;
  readonly index: SpatialIndex;
  readonly lod: LodPages;
  readonly overview: Overview;
  readonly bounds: Bounds;
  readonly accents: ReadonlyMap<string, string>;
  release(backend: RenderBackend): void;
}

export interface ExplicitSceneBinding {
  readonly kind: 'explicit';
  readonly snapshot: SceneSnapshot;
  readonly targets: ValidatedTargetData | undefined;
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

export type SceneBinding = OverviewBinding | ProgressiveSceneBinding | ExplicitSceneBinding;

type Registrations = Map<string, { chunk: ChunkData; overlay?: RenderOverlay }>;

export function prepareScene(
  snapshot: SceneSnapshot,
  world: CompiledWorldPack,
  namespace: string,
  containerAccents?: ReadonlyMap<string, string>,
  lod?: { readonly maxInstances: number },
): ExplicitSceneBinding {
  return drain(bindPlacedScene(snapshot, world, namespace, containerAccents, lod, new Map()));
}

interface DrawChunk {
  ground: { id: string }[];
  pages: InstancePage[];
  portTops: Float64Array;
  ordinals: Uint32Array | undefined;
}

/** Eager scene binding for explicit PlacedScene / SceneSnapshot inputs (supports attribute patching). */
function* bindPlacedScene(
  snapshot: SceneSnapshot,
  world: CompiledWorldPack,
  namespace: string,
  containerAccents: ReadonlyMap<string, string> | undefined,
  lod: { readonly maxInstances: number } | undefined,
  registrations: Registrations,
): Generator<void, ExplicitSceneBinding> {
  const budget = lod?.maxInstances;
  check(
    lod === undefined || (typeof budget === 'number' && Number.isSafeInteger(budget) && budget > 0),
    'Expected a positive safe integer for lod.maxInstances',
  );
  check(containerAccents !== null, 'Invalid container accents');
  const accents = new Map<string, string>();
  if (containerAccents !== undefined) {
    for (const [id, color] of containerAccents) {
      check(typeof color === 'string', 'Invalid container accent');
      accents.set(id, color);
    }
  }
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
    checkRevision(chunk.geometryRevision);
    const data = { source: chunk, bounds: validateChunk(chunk, templates, atlas) };
    if (overlay) {
      checkRevision(overlay.revision);
      registrations.set(id, { chunk: data, overlay });
    } else {
      registrations.set(id, { chunk: data });
    }
  }

  function release(backend: RenderBackend): void {
    for (const id of registrations.keys()) {
      backend.setChunk(id, null);
    }
  }
  const prepareGround = createGroundBuilder(world);
  function entity(rank: number) {
    const nodes = snapshot.nodes.length;
    return rank < nodes ? snapshot.nodes[rank]! : snapshot.landmarks[rank - nodes]!;
  }
  function resolvePeak(peak: SummaryPeak) {
    const record = entity(peak.rank);
    const request = assemblyRequest(
      record,
      peak.landmarkKind,
      peak.spanU,
      peak.spanV,
      peak.heightEnvelope,
      accents,
    );
    return resolveAssemblyRender(world, request);
  }

  const indexed = yield* indexSnapshot(snapshot, true);
  const index = indexed.index;
  const targets = indexed.targets ?? undefined;
  const handle = createSnapshotEditor(snapshot, targets);
  const bounds = sceneBounds(snapshot);
  if (accents.size) {
    const ids = new Set(snapshot.containers.map(({ id }) => id));
    for (const [id, color] of accents) {
      check(ids.has(id) && typeof color === 'string', 'Invalid container accent');
    }
  }
  const objectsById = new Map<string, ObjectEntry>();
  const resolveRows = (chunk: Chunk) => prepareRows(snapshot, chunk, world, accents);
  const rows = budget !== undefined ? snapshot.chunks.map(resolveRows) : undefined;
  const editable =
    rows &&
    buildSummaries(snapshot, ({ chunk, kind, row }) => {
      const first = kind === 'nodes' ? 0 : snapshot.chunks[chunk]!.nodes.entityIndex.length;
      return rows[chunk]![first + row]!.recipe.actualHeight;
    });
  const model = editable;
  const conflicts = model ? undefined : orderedPlanChunks(snapshot, index);
  const ordered: PlanRun[] = [];
  const visibleOrder: number[] = [];
  const prepareDecorations = createDecorationBuilder(world);
  const lodPages = model && createLodPages(model, budget!, register);
  const draw: DrawChunk[] = [];
  for (const [chunkIndex, chunk] of snapshot.chunks.entries()) {
    const prefix = namespace + ':' + chunkIndex;
    const ground: DrawChunk['ground'] = [];
    let fields = 0;
    for (const { region, rows: groundRows } of groundRanges(chunk, model, undefined)) {
      const id = prefix + ':ground:' + region;
      const page = prepareGround({ snapshot, chunk, rows: groundRows });
      if (lodPages) {
        const fragment = model.regions[region]!.fragment;
        lodPages.addGround(
          region,
          id,
          chunkIndex,
          chunk.origin,
          groundBounds(snapshot.origin, chunk, fragment),
          page,
        );
      } else {
        register(id, page);
        ground.push({ id });
      }
      if (++fields % 64 === 0) {
        yield;
      }
    }
    const resolved = rows?.[chunkIndex] ?? resolveRows(chunk);
    const keys = conflicts?.get(chunkIndex);
    const ordinals = groupRegionRows(resolved, model?.regionByRank, keys);
    const pages = yield* prepareInstances(
      ordinals ? Array.from(ordinals, (i) => resolved[i]!) : resolved,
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
      chunk.nodes.entityIndex.length + chunk.landmarks.entityIndex.length,
    );
    let ports = 0;
    for (const page of pages) {
      const { decor, first, end } = page;
      const parts = typeof decor === 'string' ? 1 : decor.length;
      for (let i = 0; i < parts; i++) {
        const offset = i * PORTS_PER_PAGE;
        const count = Math.min(PORTS_PER_PAGE, page.portCount - offset);
        if (ports + count >= PORTS_PER_PAGE) {
          yield;
          ports = 0;
        }
        ports += count;
        register(
          typeof decor === 'string' ? decor : decor[i]!,
          {
            originU: chunk.origin[0]!,
            originV: chunk.origin[1]!,
            geometryRevision: 0,
          },
          prepareDecorations(snapshot, chunk, first, end, portTops, ordinals, offset),
        );
      }
      lodPages?.addDetail(chunk, page, ordinals, portTops);
    }
    if (!lodPages) {
      draw.push({ ground, pages, portTops, ordinals });
    }
    yield;
  }
  ordered.sort((a, b) => a.order - b.order);
  ordered.forEach((page, i) => {
    page.order = i;
  });
  const summary =
    model &&
    (yield* prepareSummaryPages(
      model,
      world,
      buildOverviewIndex(model.regions, snapshot.geometryRevision),
      namespace,
      resolvePeak,
      register,
      editable?.preparePatch.bind(editable),
    ));

  return {
    kind: 'explicit',
    snapshot,
    targets,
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
    release,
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
      const attributes = entity(target.rank).attributes;
      if (Object.hasOwn(attributes, key) && attributes[key] === value) {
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
      for (const { page, update } of updates) {
        validateInstancePatches(
          registrations.get(page.id)!.chunk.source,
          [update],
          templates,
          atlas,
        );
      }
      const previous =
        press && (reshaped.length || press.world !== world) && !press.attributes.has(id)
          ? { ...attributes }
          : undefined;
      const patch = handle.patchAttribute(id, key, value);
      if (previous) {
        press!.attributes.set(id, previous);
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
        const chunk = snapshot.chunks[index]!;
        const { origin } = chunk;
        const { portTops, pages, ordinals } = draw[index]!;
        const nodeCount = chunk.nodes.entityIndex.length;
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
        const { ground, pages } = draw[index]!;
        for (const entry of ground) {
          out[offset++] = entry.id;
        }
        for (const page of pages) {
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
            if (typeof page.decor === 'string') {
              out[offset++] = page.decor;
            } else {
              for (const id of page.decor) {
                out[offset++] = id;
              }
            }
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
