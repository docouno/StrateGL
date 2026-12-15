import type { prepareLabels } from '../labels/placement.js';
import type { RouteIndex } from '../layout/route-index.js';
import { drain } from '../layout/steps.js';
import type { SceneOptions } from './engine.js';
import {
  assertBuffersAttached,
  snapshotField,
  check,
  isBufferAttached,
  hasPlainObject,
} from '../guards.js';
import type { PressGeometry } from '../interaction/pick.js';
import { checkAttribute, readAttribute } from '../layout/attributes.js';
import { createSnapshotEditor, type AttributePatch } from '../layout/handle.js';
import type { Scalar } from '../layout/model.js';
import type { PyramidPart } from '../layout/pyramid.js';
import type { Bounds, Chunk, SceneSnapshot } from '../layout/snapshot.js';
import { buildSpatialIndexFromStructure, type SpatialIndex } from '../layout/spatial-index.js';
import { buildSummaries, type SummaryModel } from '../layout/summary.js';
import {
  readChunkRevision,
  validateSceneSnapshot,
  type CapturedSnapshot,
  type SourceTables,
  type ValidatedTargetData,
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
import { MAX_VOLUME_EXTENT } from '../render/limits.js';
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
  primaryGround,
} from './ground.js';
import {
  encode,
  groupRegionRows,
  makePage,
  PORTS_PER_PAGE,
  prepareInstanceEdits,
  prepareInstances,
  prepareRows,
  publishInstanceEdits,
  SCENE_BOX,
  volumeFor,
  type InstancePage,
  type ObjectEntry,
  type PlanRun,
  type Representation,
} from './instances.js';
import { createLodPages, type LodPages } from './lod-pages.js';
import { orderedPlanChunks } from './plan-order.js';
import { createPyramidView, type PyramidView } from './pyramid-view.js';
import {
  preparePyramidPages,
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

interface Resources {
  install(backend: Pick<OwnedWebGL2Backend, 'installSceneChunk'>): void;
  release(backend: RenderBackend): void;
}

export interface OverviewBinding {
  readonly kind: 'overview';
  readonly storage: 'snapshot';
  readonly snapshot: undefined;
  readonly index: undefined;
  readonly world: CompiledWorldPack;
  readonly lod: LodPages;
  readonly overview: Overview;
  readonly bounds: Bounds;
  release(backend: RenderBackend): void;
}

export interface ProgressiveSceneBinding {
  readonly kind: 'graph';
  readonly storage: 'snapshot';
  readonly snapshot: SceneSnapshot;
  readonly world: CompiledWorldPack;
  readonly index: SpatialIndex;
  readonly lod: LodPages;
  readonly overview: Overview;
  readonly bounds: Bounds;
  release(backend: RenderBackend): void;
}

export interface PyramidBinding extends Resources {
  readonly kind: 'pyramid';
  readonly storage: 'pyramid';
  readonly snapshot: PyramidView;
  readonly world: CompiledWorldPack;
  readonly lod: LodPages;
  readonly overview: Overview;
  readonly bounds: Bounds;
  readonly accents: ReadonlyMap<string, string>;
}

interface ExplicitGeometry {
  readonly snapshot: CapturedSnapshot;
  readonly source: SceneSnapshot;
  readonly sourceChunks: readonly Chunk[];
  readonly sourceTables: SourceTables;
  readonly targets: ValidatedTargetData;
  readonly routing: RouteIndex | undefined;
  readonly index: SpatialIndex;
  readonly bounds: Bounds | null;
  readonly accents: ReadonlyMap<string, string>;
}

export interface ExplicitSceneBinding extends Resources, ExplicitGeometry {
  objectById(id: string): ObjectEntry | undefined;
  labels: ReturnType<typeof prepareLabels>;
  readonly kind: 'explicit';
  readonly storage: 'snapshot';
  readonly world: CompiledWorldPack;
  readonly lod: LodPages | undefined;
  readonly overview: Overview<SummaryModel> | undefined;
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

export type SceneBinding =
  OverviewBinding | ProgressiveSceneBinding | ExplicitSceneBinding | PyramidBinding;

export type PreparedPackResources = {
  readonly templates: Map<string, ReturnType<typeof prepareTemplate>>;
  readonly atlas: ReturnType<typeof prepareAtlas>;
};

const packResourceCache = /* @__PURE__ */ new WeakMap<
  CompiledWorldPack,
  { plain?: PreparedPackResources; summaries?: PreparedPackResources }
>();
let cachedUnitBox: ReturnType<typeof prepareTemplate> | undefined;
let cachedSummaryTemplates: Map<string, ReturnType<typeof prepareTemplate>> | undefined;

export function preparedPackResources(
  world: CompiledWorldPack,
  summaries: boolean,
): PreparedPackResources {
  let entry = packResourceCache.get(world);
  if (!entry) {
    entry = {};
    packResourceCache.set(world, entry);
  }
  const cached = summaries ? entry.summaries : entry.plain;
  if (cached) {
    return cached;
  }
  const base = entry.plain;
  const templates = base
    ? new Map(base.templates)
    : new Map(Array.from(world.templates, ([id, template]) => [id, prepareTemplate(template)]));
  if (!base) {
    cachedUnitBox ??= prepareTemplate(unitBoxTemplate());
    templates.set(SCENE_BOX, cachedUnitBox);
  }
  if (summaries) {
    cachedSummaryTemplates ??= new Map(
      Array.from(summaryTemplates(), ([id, template]) => [id, prepareTemplate(template)]),
    );
    for (const [id, template] of cachedSummaryTemplates) {
      templates.set(id, template);
    }
  }
  const atlas = base?.atlas ?? prepareAtlas(world.atlas);
  const prepared: PreparedPackResources = { templates, atlas };
  if (summaries) {
    entry.summaries = prepared;
  } else {
    entry.plain = prepared;
  }
  return prepared;
}

function prepareResources(world: CompiledWorldPack, summaries: boolean) {
  const registrations = new Map<string, { chunk: ChunkData; overlay?: RenderOverlay }>();
  const { templates, atlas } = preparedPackResources(world, summaries);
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
  const resources: Resources = {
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
  };
  return { resources, register, registrations, templates, atlas };
}

/** One bounded level. No scene packing, resident tree or per-slot ground mesh. */
export function preparePyramidScene(
  part: PyramidPart,
  world: CompiledWorldPack,
  namespace: string,
  lod: { readonly maxInstances: number },
): PyramidBinding {
  const snapshot = createPyramidView(part, world);
  const { model, geometryRevision } = snapshot;
  const { register, resources } = prepareResources(world, true);
  const pages = createLodPages(lod.maxInstances, register);
  const style = world.fieldStyle({ mode: 'isometric' });
  for (const [region, summary] of model.regions.entries()) {
    if (summary.kind !== 'primary') {
      continue;
    }
    const id = namespace + ':ground:' + region;
    const field = primaryGround(summary.fragment, style.outline.widthCss);
    register(id, field);
    pages.addGroundPage(region, {
      id,
      bounds: { ...summary.bounds, maxHeightZ: 0 },
      grid: undefined,
      originU: field.originU,
      originV: field.originV,
      perimeter: field.polylines![0]!.segments,
    });
  }
  const summary = preparePyramidPages(snapshot, world, namespace, register);
  const root = model.regions[model.root]!;
  // A terminal contains at most 256 exact records. Preserve source order
  // for plan ties and physical traversal order for the isometric page.
  if (root.rows.length) {
    const material = world.atlas.materials[0]!.id;
    const spanU = root.bounds.maxU - root.bounds.minU;
    const spanV = root.bounds.maxV - root.bounds.minV;
    if (spanU <= MAX_VOLUME_EXTENT && spanV <= MAX_VOLUME_EXTENT) {
      const originU = root.bounds.minU;
      const originV = root.bounds.minV;
      const plan = makePage(namespace + ':plan', root.rows.length, material);
      const coarse = makePage(namespace + ':coarse', root.rows.length, material);
      let maxHeightZ = 0;
      for (const [i, rank] of root.rows.entries()) {
        const row = snapshot.objects[rank]!;
        const u = row.u - originU;
        const v = row.v - originV;
        maxHeightZ = Math.max(maxHeightZ, row.heightEnvelope);
        encode(plan, rank, 'plan', u, v, 0, snapshot.recipes[rank]!);
        encode(coarse, i, 'coarse', u, v, 0, snapshot.recipes[rank]!);
      }
      const bounds = { ...root.bounds, maxHeightZ };
      for (const page of [plan, coarse]) {
        register(page.id, {
          originU,
          originV,
          geometryRevision,
          volumes: [volumeFor(bounds, originU, originV, page, page === plan)],
        });
      }
      pages.addTerminal(model.root, { bounds, plan: plan.id, coarse: coarse.id });
    } else {
      for (const [i, rank] of root.rows.entries()) {
        const row = snapshot.objects[rank]!;
        const originU = row.u;
        const originV = row.v;
        const bounds: Bounds = {
          minU: originU,
          minV: originV,
          minZ: 0,
          maxU: originU + row.spanU,
          maxV: originV + row.spanV,
          maxHeightZ: row.heightEnvelope,
        };
        const plan = makePage(namespace + ':plan:' + i, 1, material);
        const coarse = makePage(namespace + ':coarse:' + i, 1, material);
        encode(plan, 0, 'plan', 0, 0, 0, snapshot.recipes[rank]!);
        encode(coarse, 0, 'coarse', 0, 0, 0, snapshot.recipes[rank]!);
        for (const page of [plan, coarse]) {
          register(page.id, {
            originU,
            originV,
            geometryRevision,
            volumes: [volumeFor(bounds, originU, originV, page, page === plan)],
          });
        }
        pages.addTerminal(model.root, { bounds, plan: plan.id, coarse: coarse.id });
      }
    }
  }
  return {
    kind: 'pyramid',
    storage: 'pyramid',
    snapshot,
    world,
    // The highest submitted object bounds every summary block. Authored
    // ports still participate in culling through the original region bounds.
    bounds: { ...root.bounds, maxHeightZ: root.peak?.height ?? 0 },
    accents: new Map(),
    lod: pages.finish(summary),
    overview: summary.overview,
    ...resources,
  };
}

export function checkLodBudget(budget: unknown): asserts budget is number {
  check(
    typeof budget === 'number' && Number.isSafeInteger(budget) && budget > 0,
    'Expected a positive safe integer for lod.maxInstances',
  );
}

interface DrawChunk {
  ground: { id: string }[];
  pages: InstancePage[];
  portTops: Float64Array;
  ordinals: Uint32Array | undefined;
}

/** Copy and validate container accent color strings up front. */
export function copyContainerAccents(
  containerAccents?: ReadonlyMap<string, string>,
): Map<string, string> {
  const accents = new Map<string, string>();
  if (containerAccents !== undefined) {
    check(
      containerAccents !== null && typeof containerAccents === 'object',
      'Invalid container accents',
    );
    const iterator = containerAccents[Symbol.iterator];
    check(typeof iterator === 'function', 'Invalid container accents');
    const entries: Iterable<unknown> = { [Symbol.iterator]: () => iterator.call(containerAccents) };
    for (const entry of entries) {
      check(entry !== null && typeof entry === 'object', 'Invalid container accent');
      const key = (entry as Record<number, unknown>)[0];
      const color = (entry as Record<number, unknown>)[1];
      check(typeof key === 'string' && typeof color === 'string', 'Invalid container accent');
      accents.set(key, color);
    }
  }
  return accents;
}

/** Verify every accent references an existing container without allocating an O(C) Set. */
export function validateContainerAccents(
  accents: ReadonlyMap<string, string>,
  containers: readonly { readonly id: string }[],
  validated?: ValidatedTargetData,
  readContainer?: (index: number) => { readonly id: string },
): void {
  if (!accents.size) {
    return;
  }
  if (validated) {
    for (const id of accents.keys()) {
      const slot = validated.slots.get(id);
      check(slot !== undefined && slot < validated.containerCount, 'Invalid container accent');
    }
    return;
  }
  const missing = new Set(accents.keys());
  const count = containers.length;
  for (let i = 0; i < count && missing.size; i++) {
    const row = readContainer ? readContainer(i) : containers[i]!;
    missing.delete(row.id);
  }
  check(!missing.size, 'Invalid container accent');
}

export function verifySnapshotBuffers(
  validated: ValidatedTargetData,
  message = 'Invalid or detached snapshot chunk',
): void {
  assertBuffersAttached(validated.checkedBuffers, message);
  assertBuffersAttached(validated.chunkOriginBuffers, message);
  assertBuffersAttached(validated.chunkNodeBuffers, message);
  assertBuffersAttached(validated.chunkLandmarkBuffers, message);
}

// Only attributes remain live. A getter or a teardown callback can edit a
// candidate before publication, so compare data properties without invoking it.
export function assertTargetId(binding: ExplicitSceneBinding, slot: number, id: string): void {
  const { snapshot, sourceTables: tables, targets } = binding;
  const error = 'Scene changed during preparation';
  const rank = slot - targets.containerCount;
  if (rank < 0) {
    const index = targets.primaryFragments[slot]!;
    const fragment = snapshotField(tables.fragments, index);
    check(
      snapshotField(snapshotField(tables.containers, slot), 'id') === id &&
        snapshotField(fragment, 'logicalContainerId') === id &&
        snapshotField(fragment, 'fragmentId') === snapshot.fragments[index]!.fragmentId,
      error,
    );
    return;
  }
  const node = rank < targets.nodeCount;
  const kind = node ? 'nodes' : 'landmarks';
  const index = node ? rank : rank - targets.nodeCount;
  const row = snapshotField(tables[kind], index);
  check(row === snapshot[kind][index]!.source && snapshotField(row, 'id') === id, error);
}

export function assertSnapshotUnchanged(binding: ExplicitSceneBinding): void {
  const { source, snapshot, sourceChunks, sourceTables: tables, targets } = binding;
  const error = 'Scene changed during preparation';
  for (const key of Object.keys(tables) as (keyof SourceTables)[]) {
    const field = Object.getOwnPropertyDescriptor(source, key);
    check(
      field !== undefined &&
        (!Object.hasOwn(field, 'value') || field.value === tables[key]) &&
        tables[key].length === snapshot[key].length,
      error,
    );
  }
  check(snapshotField(source, 'geometryRevision') === snapshot.geometryRevision, error);
  for (let i = 0; i < sourceChunks.length; i++) {
    const chunk = sourceChunks[i]!;
    check(
      snapshotField(tables.chunks, i) === chunk &&
        snapshotField(chunk, 'geometryRevision') === snapshot.geometryRevision &&
        readChunkRevision(chunk) === snapshot.chunks[i]!.attributeRevision,
      error,
    );
  }
  for (let i = 0; i < tables.corridorIds.length; i++) {
    check(snapshotField(tables.corridorIds, i) === snapshot.corridorIds[i], error);
  }
  targets.slots.forEach((slot, id) => assertTargetId(binding, slot, id));
  verifySnapshotBuffers(targets, error);
}

interface ResolvedSceneOptions {
  readonly budget: number | undefined;
  readonly accents: ReadonlyMap<string, string>;
  readonly enabled: boolean;
}

export function readSceneOptions(options: SceneOptions = {}): ResolvedSceneOptions {
  check(hasPlainObject(options), 'Invalid scene options');
  const { lod, containerAccents, routing: enabled } = options;
  check(enabled === undefined || typeof enabled === 'boolean', 'Expected a boolean for routing');
  check(
    lod === undefined || hasPlainObject(lod),
    'Expected a positive safe integer for lod.maxInstances',
  );
  const budget = lod?.maxInstances;
  if (lod !== undefined) {
    checkLodBudget(budget);
  }
  const accents = copyContainerAccents(containerAccents);
  return { budget, accents, enabled: enabled === true };
}

export function prepareScene(
  snapshot: SceneSnapshot,
  world: CompiledWorldPack,
  namespace: string,
  options: SceneOptions = {},
): ExplicitSceneBinding {
  const binding = prepareExplicit(snapshot, world, namespace, readSceneOptions(options));
  assertSnapshotUnchanged(binding);
  return binding;
}

export function prepareExplicit(
  source: SceneSnapshot,
  world: CompiledWorldPack,
  namespace: string,
  { budget, accents, enabled }: ResolvedSceneOptions,
  current?: ExplicitSceneBinding,
): ExplicitSceneBinding {
  // Options on a borrowed snapshot change the presentation, not its target identity.
  if (current?.source === source) {
    validateContainerAccents(accents, current.snapshot.containers, current.targets);
    const routing = enabled
      ? (current.routing ?? validateSceneSnapshot(current.snapshot, { buildRouting: true }).routing)
      : undefined;
    return preparePages({ ...current, accents, routing }, world, namespace, budget);
  }
  const validated = validateSceneSnapshot(source, { collectTargets: true, buildRouting: enabled });
  const targets = validated.targets!;
  const snapshot = validated.captured!;
  const bounds = sceneBounds(validated.chunkBounds, validated.chunkCount);
  validateContainerAccents(accents, snapshot.containers, targets);
  return preparePages(
    {
      source,
      snapshot,
      targets,
      routing: validated.routing,
      bounds,
      accents,
      index: drain(buildSpatialIndexFromStructure(validated)),
      sourceChunks: validated.sourceChunks!,
      sourceTables: validated.sourceTables!,
    },
    world,
    namespace,
    budget,
  );
}

// A pack change replaces recipes and pages without reopening host geometry.
export function preparePages(
  {
    source,
    snapshot,
    targets,
    routing,
    bounds,
    accents,
    index,
    sourceChunks,
    sourceTables,
  }: ExplicitGeometry,
  world: CompiledWorldPack,
  namespace: string,
  budget: number | undefined,
): ExplicitSceneBinding {
  verifySnapshotBuffers(targets);
  const {
    chunkOrigins,
    chunkNodeCounts,
    chunkNodes,
    chunkLandmarks,
    chunkOriginBuffers,
    chunkNodeBuffers,
    chunkLandmarkBuffers,
  } = targets;
  const handle = createSnapshotEditor(source, { targets, sourceChunks, captured: snapshot });
  // The target catalog already owns the ID-to-rank mapping. Index draw
  // entries by the same rank used for picking and attribute edits.
  const objects = new Array<ObjectEntry>(targets.entityRows.length);
  function objectById(id: string): ObjectEntry | undefined {
    const slot = targets.slots.get(id);
    return slot === undefined || slot < targets.containerCount
      ? undefined
      : objects[slot - targets.containerCount];
  }
  const { resources, register, registrations, templates, atlas } = prepareResources(
    world,
    budget !== undefined,
  );
  const prepareGround = createGroundBuilder(world);
  const entity = (rank: number) => {
    const nodes = snapshot.nodes.length;
    return rank < nodes ? snapshot.nodes[rank]! : snapshot.landmarks[rank - nodes]!;
  };
  const resolveRows = (chunk: Chunk) => prepareRows(snapshot, chunk, world, accents);
  const rows =
    budget !== undefined
      ? Array.from({ length: snapshot.chunks.length }, (_, i) => resolveRows(snapshot.chunks[i]!))
      : undefined;
  if (rows) {
    verifySnapshotBuffers(targets);
  }
  const model =
    rows &&
    buildSummaries(snapshot, ({ chunk, kind, row }) => {
      const first = kind === 'nodes' ? 0 : chunkNodeCounts[chunk]!;
      return rows[chunk]![first + row]!.recipe.actualHeight;
    });
  verifySnapshotBuffers(targets);
  const conflicts = model ? undefined : orderedPlanChunks(snapshot, index);
  const ordered: PlanRun[] = [];
  const visibleOrder: number[] = [];
  const prepareDecorations = createDecorationBuilder(world);
  const lodPages = model && createLodPages(budget!, register);
  const draw: DrawChunk[] = [];
  for (let chunkIndex = 0; chunkIndex < snapshot.chunks.length; chunkIndex++) {
    const chunk = snapshot.chunks[chunkIndex]!;
    const prefix = namespace + ':' + chunkIndex;
    const ground: DrawChunk['ground'] = [];
    for (const { region, rows: groundRows } of groundRanges(chunk, model)) {
      const id = prefix + ':ground:' + region;
      const page = prepareGround({ snapshot, chunk, rows: groundRows });
      if (lodPages) {
        const fragment = model.regions[region]!.fragment;
        lodPages.addGround(
          region,
          id,
          chunk.origin,
          groundBounds(snapshot.origin, chunk, fragment),
          page,
        );
      } else {
        register(id, page);
        ground.push({ id });
      }
    }
    const resolved = rows?.[chunkIndex] ?? resolveRows(chunk);
    if (!rows) {
      check(
        isBufferAttached(targets.chunkOriginBuffers[chunkIndex]!) &&
          isBufferAttached(targets.chunkNodeBuffers[chunkIndex]!) &&
          isBufferAttached(targets.chunkLandmarkBuffers[chunkIndex]!),
        'Invalid or detached snapshot chunk',
      );
    }
    const keys = conflicts?.get(chunkIndex);
    const ordinals = groupRegionRows(resolved, model?.regionByRank, keys);
    const pages = prepareInstances(
      ordinals ? Array.from(ordinals, (i) => resolved[i]!) : resolved,
      chunk.origin,
      chunk.bounds,
      world.atlas.materials[0]!.id,
      prefix,
      objects,
      register,
      model?.regionByRank,
      ordinals && keys?.length ? ordinals.map((i) => keys[i]!) : keys,
      ordered,
    );
    const portTops = new Float64Array(
      chunkNodeCounts[chunkIndex]! + targets.chunkLandmarkCounts[chunkIndex]!,
    );
    for (const page of pages) {
      const { decor, first, end } = page;
      const parts = typeof decor === 'string' ? 1 : decor.length;
      for (let i = 0; i < parts; i++) {
        const offset = i * PORTS_PER_PAGE;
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
  }
  ordered.sort((a, b) => a.order - b.order);
  ordered.forEach((page, i) => {
    page.order = i;
  });
  const summary =
    model &&
    prepareSummaryPages(model, world, snapshot.geometryRevision, namespace, objects, register);

  verifySnapshotBuffers(targets);
  return {
    kind: 'explicit',
    storage: 'snapshot',
    source,
    snapshot,
    sourceChunks,
    sourceTables,
    objectById,
    labels: undefined,
    targets,
    routing,
    world,
    index,
    lod: summary && lodPages!.finish(summary),
    overview: summary?.overview,
    bounds,
    accents,
    ...resources,
    patch(
      backend: Pick<RenderBackend, 'patchInstances'>,
      id: string,
      key: string,
      value: Scalar,
      press?: PressGeometry,
      isCurrent?: () => boolean,
    ) {
      const target = objectById(id);
      check(target !== undefined, 'Unknown patch target: ' + id);
      checkAttribute(key, value);
      const attributes = entity(target.rank).attributes;
      if (readAttribute(attributes, key) === value) {
        return { patch: null, reshaped: [], visualChanged: false, changes: [] };
      }
      const resolved = target.mappedAttributes.has(key)
        ? resolveAssemblyRender(world, target.request, { key, value })
        : null;
      const updates = resolved ? prepareInstanceEdits(world, target, resolved) : [];
      const reshaped = updates
        .filter(({ update }) => update.geometry !== undefined)
        .map(({ representation }) => representation);
      const edit = resolved
        ? summary?.prepareEdit(id, target.region, resolved, updates)
        : undefined;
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
      check(!isCurrent || isCurrent(), 'Scene changed during attribute patch');
      const result = handle.patchAttribute(id, key, value, isCurrent);
      if (!result) {
        return { patch: null, reshaped: [], visualChanged: false, changes: [] };
      }
      const { patch } = result;
      (target.request as { attributes: typeof attributes }).attributes = result.attributes;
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
        check(
          isBufferAttached(chunkOriginBuffers[index]!) &&
            (!chunkNodes[index] || isBufferAttached(chunkNodeBuffers[index]!)) &&
            (!chunkLandmarks[index] || isBufferAttached(chunkLandmarkBuffers[index]!)),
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
