import type { CheckedDiagram } from '../layout/diagram.js';
import { prepareDiagramPages, type DiagramPages } from './diagram.js';
import type { Owners } from '../labels/owners.js';
import { preparePacketLabels, PyramidLabels, type PacketLabels } from '../labels/packet.js';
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
import {
  createSnapshotEditor,
  defineAttribute,
  type AttributePatch,
  type RowAddress,
} from '../layout/handle.js';
import type { Scalar } from '../layout/model.js';
import { createPlacement, type PlacementDraft, type PlacementModel } from '../layout/placement.js';
import {
  createPlacementGeometry,
  type PlacementGeometry,
  type PlacementGeometryEdit,
} from '../layout/placement-geometry.js';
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
  GROUND_STRIDE,
  INSTANCE_STRIDE,
  prepareAtlas,
  prepareTemplate,
  SEGMENT_STRIDE,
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
import { prepareBoundaries, type DockedSides } from './boundaries.js';
import {
  appendFragmentPerimeter,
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
  type ChunkInstances,
  type InstancePage,
  type ObjectEntry,
  type PlanRun,
  type Representation,
} from './instances.js';
import {
  createLodPages,
  type DeferredPages,
  type DetailPage,
  type GroundPage,
  type LodPages,
} from './lod-pages.js';
import { readPlacementOptions, type PlacementOptions } from './placement.js';
import { orderedPlanChunks } from './plan-order.js';
import { visitPyramidRows } from './pyramid-residency.js';
import { createPyramidView, type PyramidView } from './pyramid-view.js';
import { moveRouteEnd } from './routing.js';
import {
  preparePyramidPages,
  preparePyramidSummary,
  type PyramidSummaryPage,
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
  readonly labels: PyramidLabels | undefined;
  readonly world: CompiledWorldPack;
  readonly lod: LodPages;
  readonly overview: Overview;
  readonly bounds: Bounds;
  readonly accents: ReadonlyMap<string, string>;
  validate(part: PyramidPart): void;
  stage(resident: ReadonlyMap<number, PyramidPart>): PyramidBinding;
  commit(backend: RenderBackend): void;
  rollback(backend: RenderBackend): void;
  evict(partId: number, backend: RenderBackend): void;
}

interface ExplicitGeometry {
  readonly drawing?: CheckedDiagram;
  readonly snapshot: CapturedSnapshot;
  readonly source: SceneSnapshot;
  readonly sourceChunks: readonly Chunk[];
  readonly sourceTables: SourceTables;
  readonly targets: ValidatedTargetData;
  /** Prepared on first enable and owned by this geometry until replacement. */
  readonly routing: RouteIndex | undefined;
  readonly routingEnabled: boolean;
  readonly placement: PlacementModel | undefined;
  readonly placementOptions: PlacementOptions | undefined;
  readonly working: PlacementGeometry | undefined;
  readonly index: SpatialIndex;
  readonly bounds: Bounds | null;
  readonly accents: ReadonlyMap<string, string>;
}

export interface ExplicitSceneBinding extends Resources, ExplicitGeometry, DirectPages {
  readonly diagram?: DiagramPages;
  readonly docked: DockedSides | undefined;
  objectById(id: string): ObjectEntry | undefined;
  labels: Owners | undefined;
  readonly kind: 'explicit';
  readonly storage: 'snapshot';
  readonly world: CompiledWorldPack;
  readonly lod: LodPages | undefined;
  readonly overview: Overview<SummaryModel> | undefined;
  portTop(this: void, address: RowAddress): number;
  prepareMove(draft: PlacementDraft): {
    readonly geometry: PlacementGeometryEdit;
    readonly regions: Iterable<number> | undefined;
    commit(backend: Pick<OwnedWebGL2Backend, 'installSceneChunk' | 'setChunk'>): void;
  };
  patch(
    backend: Pick<RenderBackend, 'patchInstances'>,
    id: string,
    key: string,
    value: Scalar,
    press?: PressGeometry,
    isCurrent?: () => boolean,
  ): ScenePatch;
}

export interface DirectPages {
  countVisible(camera: CameraView, chunks: readonly number[], marginCss: number): number;
  append(
    chunks: readonly number[],
    camera: CameraView,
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
      registrations.clear();
    },
  };
  return { resources, register, registrations, templates, atlas };
}

function prepareTerminal(
  view: PyramidView,
  region: number,
  namespace: string,
  register: (id: string, chunk: RenderChunk) => void,
): DetailPage[] {
  const material = view.world.atlas.materials[0]!.id;
  function build(id: string, rows: readonly number[], bounds: Bounds): DetailPage {
    const { minU: originU, minV: originV } = bounds;
    const plan = makePage(id + ':plan', rows.length, material);
    const coarse = makePage(id + ':coarse', rows.length, material);
    // Keep source-rank order within a bounded terminal in plan. Isometric
    // ties follow the (v, u, ID) traversal of the supplied terminal.
    const order = [...rows].sort((a, b) => view.objects[a]!.rank - view.objects[b]!.rank);
    for (const [i, rank] of rows.entries()) {
      const row = view.objects[rank]!;
      const other = order[i]!;
      const flat = view.objects[other]!;
      encode(plan, i, 'plan', flat.u - originU, flat.v - originV, 0, view.recipes[other]!);
      encode(coarse, i, 'coarse', row.u - originU, row.v - originV, 0, view.recipes[rank]!);
    }
    for (const page of [plan, coarse]) {
      register(page.id, {
        originU,
        originV,
        geometryRevision: view.geometryRevision,
        volumes: [volumeFor(bounds, originU, originV, page, page === plan)],
      });
    }
    return { bounds, plan: plan.id, coarse: coarse.id };
  }
  const { rows, bounds } = view.model.regions[region]!;
  if (
    bounds.maxU - bounds.minU > MAX_VOLUME_EXTENT ||
    bounds.maxV - bounds.minV > MAX_VOLUME_EXTENT
  ) {
    return rows.map((rank, i) => build(namespace + ':' + i, [rank], view.chunks[rank]!.bounds));
  }
  let maxHeightZ = 0;
  for (const rank of rows) {
    maxHeightZ = Math.max(maxHeightZ, view.objects[rank]!.heightEnvelope);
  }
  return [build(namespace, rows, { ...bounds, maxHeightZ })];
}

interface PacketPages extends Pick<
  ReturnType<typeof prepareResources>,
  'register' | 'registrations'
> {
  readonly labels: PacketLabels | undefined;
  readonly summaries: Map<number, { page: PyramidSummaryPage; ground?: GroundPage }>;
  terminal?: DetailPage[];
}

// Immutable pyramid pages have no overlays. Count packed instances, including
// multi-copy block templates, and leave the field outline to the live palette.
function pendingPage(chunk: ChunkData) {
  let count = 0;
  let outline = 0;
  for (const batch of chunk.source.ground ?? []) {
    count += batch.rectangles.length / GROUND_STRIDE;
  }
  for (const { geometry, bounds } of chunk.source.volumes ?? []) {
    for (let i = 3; i < geometry.length; i += INSTANCE_STRIDE) {
      count += Number(!bounds || geometry[i] !== 0);
    }
  }
  for (const line of chunk.source.polylines ?? []) {
    check(line.color === 'outline', 'Unexpected pyramid line style');
    outline += line.segments.length / SEGMENT_STRIDE;
  }
  return { chunk, count, outline };
}

/** A packet owns its children's summaries and fields, or its own terminal.
 * The root packet also owns the root summary. A new dense preorder only
 * binds these retained resources to slots, never replacing a neighbor. */
export function preparePyramidScene(
  part: PyramidPart,
  world: CompiledWorldPack,
  namespace: string,
  lod: { readonly maxInstances: number },
): PyramidBinding {
  const installed = new Map<number, PacketPages>();
  let names: PyramidLabels | undefined;
  const pending = new Map<string, ReturnType<typeof pendingPage>>();
  const style = world.fieldStyle({ mode: 'isometric' });
  let renderer: Pick<OwnedWebGL2Backend, 'installSceneChunk'> | undefined;
  let disposed = false;

  // Only a page collected for a submitted cut leaves pending. From then on
  // the backend owns its price and restores it on context recovery.
  const deferred: DeferredPages = {
    price(id, palette) {
      const page = pending.get(id);
      return page && page.count + (palette?.outline[3] === 0 ? 0 : page.outline);
    },
    ensure(ids, ready) {
      if (!pending.size || !renderer) {
        return;
      }
      for (const id of ids) {
        const page = pending.get(id);
        if (page) {
          pending.delete(id);
          renderer.installSceneChunk(id, page.chunk);
          if (!ready() || !pending.size) {
            return;
          }
        }
      }
    },
  };

  function remove(id: number, backend: RenderBackend) {
    const packet = installed.get(id);
    if (packet) {
      installed.delete(id);
      if (packet.labels) {
        names!.remove(packet.labels);
      }
      for (const key of packet.registrations.keys()) {
        if (!pending.delete(key)) {
          backend.setChunk(key, null);
        }
      }
      packet.registrations.clear();
    }
  }

  function project(snapshot: PyramidView): PyramidBinding {
    const { model } = snapshot;
    const added = new Map<number, PacketPages>();
    function packet(id: number): PacketPages {
      let pages = installed.get(id) ?? added.get(id);
      if (!pages) {
        pages = {
          ...prepareResources(world, true),
          summaries: new Map(),
          labels: preparePacketLabels(snapshot.parts.get(id)!),
        };
        added.set(id, pages);
      }
      return pages;
    }
    const summaries: PyramidSummaryPage[] = [];
    const ground: GroundPage[][] = [];
    const detail: DetailPage[][] = [];
    for (const [i, region] of model.regions.entries()) {
      const id = region.partId!;
      const owner = packet(region.carrierId!);
      let stored = owner.summaries.get(id);
      if (!stored) {
        const { register } = owner;
        const prefix = namespace + ':region:' + id;
        const inherited =
          region.peak && model.regions[region.parent]?.peak?.id === region.peak.id
            ? summaries[region.parent]!.peak
            : undefined;
        stored = { page: preparePyramidSummary(snapshot, region, prefix, register, inherited) };
        if (region.kind === 'primary') {
          const field = primaryGround(region.fragment, style.outline.widthCss);
          const key = prefix + ':ground';
          register(key, field);
          stored.ground = {
            id: key,
            bounds: { ...region.bounds, maxHeightZ: 0 },
            grid: undefined,
            originU: field.originU,
            originV: field.originV,
            perimeter: field.polylines![0]!.segments,
          };
        }
        owner.summaries.set(id, stored);
      }
      summaries.push(stored.page);
      if (stored.ground) {
        ground[i] = [stored.ground];
      }
      if (region.rows.length) {
        const terminal = packet(id);
        detail[i] = terminal.terminal ??= prepareTerminal(
          snapshot,
          i,
          namespace + ':terminal:' + id,
          terminal.register,
        );
      }
    }
    const summary = preparePyramidPages(snapshot, summaries);
    const root = model.regions[model.root]!;
    return {
      kind: 'pyramid',
      storage: 'pyramid',
      snapshot,
      get labels() {
        return names?.cache.size ? names : undefined;
      },
      world,
      bounds: { ...root.bounds, maxHeightZ: root.peak?.height ?? 0 },
      accents: new Map(),
      lod: { budget: lod.maxInstances, summary, ground, detail, deferred },
      overview: summary.overview,
      validate(packet) {
        const inherited = packet.summary.peak?.id;
        visitPyramidRows(packet, (object) => {
          if (object.id !== inherited) {
            snapshot.resolve(object);
          }
        });
      },
      stage(resident) {
        return project(createPyramidView(part, world, resident, snapshot));
      },
      install(backend) {
        if (disposed) {
          return;
        }
        renderer = backend;
        for (const [id, packet] of added) {
          if (installed.has(id)) {
            continue;
          }
          installed.set(id, packet);
          if (packet.labels) {
            (names ??= new PyramidLabels(installed)).install(packet.labels);
          }
          for (const [key, { chunk }] of packet.registrations) {
            pending.set(key, pendingPage(chunk));
          }
        }
      },
      commit(backend) {
        added.clear();
        for (const id of installed.keys()) {
          if (!snapshot.parts.has(id)) {
            remove(id, backend);
          }
        }
      },
      rollback(backend) {
        for (const [id, packet] of added) {
          if (installed.get(id) === packet) {
            remove(id, backend);
          }
        }
        added.clear();
      },
      evict(id, backend) {
        snapshot.evict(id);
        remove(id, backend);
      },
      release(backend) {
        disposed = true;
        renderer = undefined;
        for (const id of installed.keys()) {
          remove(id, backend);
        }
        names?.cache.clear();
        names = undefined;
      },
    };
  }
  return project(createPyramidView(part, world));
}

export function checkLodBudget(budget: unknown): asserts budget is number {
  check(
    typeof budget === 'number' && Number.isSafeInteger(budget) && budget > 0,
    'Expected a positive safe integer for lod.maxInstances',
  );
}

interface DrawChunk extends ChunkInstances {
  ground: { id: string }[];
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
  if (targets.base) {
    verifySnapshotBuffers(targets.base, error);
  }
}

interface ResolvedSceneOptions {
  readonly budget: number | undefined;
  readonly accents: ReadonlyMap<string, string>;
  readonly enabled: boolean;
  readonly placement: PlacementOptions | undefined;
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
  return {
    budget,
    accents,
    enabled: enabled === true,
    placement: readPlacementOptions(options.placement),
  };
}

export function prepareScene(
  snapshot: SceneSnapshot,
  world: CompiledWorldPack,
  namespace: string,
  options: SceneOptions = {},
  drawing?: CheckedDiagram,
): ExplicitSceneBinding {
  const binding = prepareExplicit(
    snapshot,
    world,
    namespace,
    readSceneOptions(options),
    undefined,
    drawing,
  );
  assertSnapshotUnchanged(binding);
  return binding;
}

export function prepareExplicit(
  source: SceneSnapshot,
  world: CompiledWorldPack,
  namespace: string,
  { budget, accents, enabled, placement: options }: ResolvedSceneOptions,
  current?: ExplicitSceneBinding,
  drawing?: CheckedDiagram,
): ExplicitSceneBinding {
  // Options on a borrowed snapshot change the presentation, not its target identity.
  if (current?.source === source && !current.placement && !options) {
    validateContainerAccents(accents, current.snapshot.containers, current.targets);
    const routing =
      current.routing ??
      (enabled
        ? validateSceneSnapshot(current.snapshot, { buildRouting: true }).routing
        : undefined);
    return preparePages(
      { ...current, accents, routing, routingEnabled: enabled },
      world,
      namespace,
      budget,
    );
  }
  const validated = validateSceneSnapshot(source, {
    collectTargets: true,
    buildRouting: enabled || !!options,
    captureAttributes: !!options,
  });
  const bounds = sceneBounds(validated.chunkBounds, validated.chunkCount);
  validateContainerAccents(accents, validated.captured!.containers, validated.targets);
  const routing = enabled ? validated.routing : undefined;
  let placement: PlacementModel | undefined;
  let working: PlacementGeometry | undefined;
  let placementOptions: PlacementOptions | undefined;
  if (options) {
    const { initial, ...policy } = options;
    placement = createPlacement(validated, policy.baseKey, initial);
    placementOptions = Object.freeze(policy);
    verifySnapshotBuffers(validated.targets!);
    working = createPlacementGeometry(validated, placement);
    if (routing) {
      placement.forEachPin((id, point) => moveRouteEnd(routing, id, point));
    }
  }
  return preparePages(
    {
      source,
      snapshot: working?.snapshot ?? validated.captured!,
      targets: working?.targets ?? validated.targets!,
      routing,
      routingEnabled: enabled,
      placement,
      placementOptions,
      working,
      ...(drawing && { drawing }),
      bounds,
      accents,
      index: working?.index ?? drain(buildSpatialIndexFromStructure(validated)),
      sourceChunks: validated.sourceChunks!,
      sourceTables: validated.sourceTables!,
    },
    world,
    namespace,
    budget,
  );
}

interface Repack {
  readonly moved: number;
  readonly objects: readonly ObjectEntry[];
  readonly previous: DrawChunk;
  readonly removed: Set<string>;
}

// Coarse pages contain exactly one instance per object, in the same order as
// the other representations and their decorations, even with split port rings.
function reusablePages({ previous, moved, objects }: Repack, rows: ReturnType<typeof prepareRows>) {
  const replaced = new Map(previous.pages.map((page) => [page.coarse, page]));
  const retained = new Map<number, InstancePage>();
  function retain(first: number, end: number, region: number) {
    const page = replaced.get(objects[rows[first]!.rank]!.addresses[1].page.id);
    if (!page || page.region !== region || page.end - page.first !== end - first) {
      return;
    }
    for (let i = first; i < end; i++) {
      const { rank } = rows[i]!;
      const address = objects[rank]!.addresses[1];
      if (rank === moved || address.page.id !== page.coarse || address.offset !== i - first) {
        return;
      }
    }
    replaced.delete(page.coarse);
    retained.set(first, page);
    return page;
  }
  return { replaced, retained, retain };
}

// Keep decoration interning local to a single batch. A long-lived editor
// must not retain every arrangement of the same few footprints.
function instanceBuilder(
  snapshot: CapturedSnapshot,
  world: CompiledWorldPack,
  put: (object: ObjectEntry) => void,
  register: ReturnType<typeof prepareResources>['register'],
  regionFor: ((rank: number) => number) | undefined,
  editable: boolean,
  ordered: PlanRun[] = [],
) {
  const prepareDecorations = createDecorationBuilder(world);
  return (
    chunk: Chunk,
    prefix: string,
    ground: DrawChunk['ground'],
    resolved: ReturnType<typeof prepareRows>,
    keys?: Uint32Array,
    edit?: Repack,
  ): DrawChunk => {
    const ordinals = groupRegionRows(resolved, regionFor, keys);
    const rows = ordinals ? Array.from(ordinals, (i) => resolved[i]!) : resolved;
    const reuse = edit && reusablePages(edit, rows);
    const pages = prepareInstances(
      rows,
      chunk.origin,
      chunk.bounds,
      world.atlas.materials[0]!.id,
      prefix,
      {
        put,
        register,
        regionFor,
        order: ordinals && keys?.length ? ordinals.map((i) => keys[i]!) : keys,
        ordered,
        editable,
        retain: reuse?.retain,
      },
    );
    const portTops = new Float64Array(resolved.length);
    for (const page of pages) {
      const { decor, first, end } = page;
      const prior = reuse?.retained.get(first);
      if (edit && prior) {
        const old = edit.previous;
        for (let i = first; i < end; i++) {
          const j = prior.first + i - first;
          portTops[ordinals?.[i] ?? i] = old.portTops[old.ordinals?.[j] ?? j]!;
        }
        continue;
      }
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
    }
    if (edit && reuse) {
      for (const { plan, full, coarse, decor } of reuse.replaced.values()) {
        check(typeof plan === 'string', 'Expected a disjoint grid page');
        edit.removed.add(plan).add(full).add(coarse);
        if (typeof decor === 'string') {
          edit.removed.add(decor);
        } else {
          for (const id of decor) {
            edit.removed.add(id);
          }
        }
      }
    }
    return { ground, pages, portTops, ordinals };
  };
}

// A pack change replaces recipes and pages without reopening host geometry.
export function preparePages(
  geometry: ExplicitGeometry,
  world: CompiledWorldPack,
  namespace: string,
  budget: number | undefined,
): ExplicitSceneBinding {
  const {
    source,
    snapshot,
    targets,
    routing,
    routingEnabled,
    placement,
    placementOptions,
    working,
    bounds,
    accents,
    index,
    sourceChunks,
    sourceTables,
  } = geometry;
  verifySnapshotBuffers(targets);
  const { resources, register, registrations, templates, atlas } = prepareResources(
    world,
    budget !== undefined,
  );
  if (geometry.drawing) {
    function rejectPlacement(): never {
      throw new RangeError('Placement requires a packed grid snapshot');
    }
    return {
      portTop: rejectPlacement,
      prepareMove: rejectPlacement,
      ...geometry,
      docked: undefined,
      kind: 'explicit',
      storage: 'snapshot',
      world,
      labels: undefined,
      lod: undefined,
      overview: undefined,
      ...resources,
      ...prepareDiagramPages(geometry.drawing, snapshot, namespace, register),
      objectById: () => undefined,
      patch() {
        throw new RangeError('Diagram attributes cannot be patched');
      },
    };
  }
  const {
    chunkOrigins,
    chunkNodeCounts,
    chunkNodes,
    chunkLandmarks,
    chunkOriginBuffers,
    chunkNodeBuffers,
    chunkLandmarkBuffers,
  } = targets;
  const handle = createSnapshotEditor({
    targets: targets.base ?? targets,
    sourceChunks,
    captured: snapshot,
  });
  // The target catalog already owns the ID-to-rank mapping. Index draw
  // entries by the same rank used for picking and attribute edits.
  const objects = new Array<ObjectEntry>(targets.entityRows.length);
  function objectById(id: string): ObjectEntry | undefined {
    const slot = targets.slots.get(id);
    return slot === undefined || slot < targets.containerCount
      ? undefined
      : objects[slot - targets.containerCount];
  }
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
    buildSummaries(
      snapshot,
      ({ chunk, kind, row }) => {
        const first = kind === 'nodes' ? 0 : chunkNodeCounts[chunk]!;
        return rows[chunk]![first + row]!.recipe.actualHeight;
      },
      !!placement,
    );
  verifySnapshotBuffers(targets);
  const conflicts = model || placement ? undefined : orderedPlanChunks(snapshot, index);
  const ordered: PlanRun[] = [];
  const visibleOrder: number[] = [];
  const regionFor = model && ((rank: number) => model.regionByRank[rank]!);
  const build = instanceBuilder(
    snapshot,
    world,
    (object) => {
      objects[object.rank] = object;
    },
    register,
    regionFor,
    !!placement,
    ordered,
  );
  const boundaries = prepareBoundaries(
    snapshot,
    model,
    namespace,
    world.fieldStyle({ mode: 'isometric', cellPitchCss: Number.MAX_VALUE }).outline.widthCss,
    register,
  );
  const prepareGround = createGroundBuilder(world, boundaries);
  const lodPages = model && createLodPages(budget!, register, undefined, boundaries?.walls);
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
        // A selected primary always has its entire perimeter, even on an open field.
        let contour: number[] | undefined;
        if (boundaries?.outlines.has(model.regions[region]!.fragmentIndex)) {
          contour = [];
          appendFragmentPerimeter(contour, snapshot.origin, chunk, fragment);
        }
        lodPages.addGround(
          region,
          id,
          chunk.origin,
          groundBounds(snapshot.origin, chunk, fragment),
          page,
          contour,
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
    const entry = build(chunk, prefix, ground, resolved, conflicts?.get(chunkIndex));
    lodPages?.addDetails(chunkIndex, chunk, entry);
    if (!lodPages || placement) {
      draw.push(entry);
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
    docked: boundaries?.docked,
    source,
    snapshot,
    sourceChunks,
    sourceTables,
    objectById,
    labels: undefined,
    targets,
    routing,
    routingEnabled,
    placement,
    placementOptions,
    working,
    world,
    index,
    lod: summary && lodPages!.finish(summary),
    overview: summary?.overview,
    bounds,
    accents,
    ...resources,
    prepareMove({ transaction, point }) {
      check(!!working, 'Placement requires an editable snapshot');
      const rank = targets.slots.get(transaction.forward.nodeId)! - targets.containerCount;
      const geometry = working.prepare(rank, point.u, point.v);
      const move = model?.prepareMove!(rank, point.u, point.v, geometry.addresses);
      const staged = prepareResources(world, !!summary);
      const removed = new Set<string>();
      const nextObjects = new Map<number, ObjectEntry>();
      const nextDraw = new Map<number, DrawChunk>();
      function stage(id: string, page: RenderChunk, overlay?: RenderOverlay) {
        staged.register(id, { ...page, geometryRevision: transaction.revision }, overlay);
      }
      const prepare = instanceBuilder(
        snapshot,
        world,
        (object) => nextObjects.set(object.rank, object),
        stage,
        move && ((row) => (row === rank ? move.region : regionFor!(row))),
        true,
      );
      for (const [ci, chunk] of geometry.chunks) {
        const old = draw[ci]!;
        const edit = { moved: rank, objects, previous: old, removed };
        nextDraw.set(
          ci,
          prepare(chunk, namespace + ':' + ci, old.ground, resolveRows(chunk), undefined, edit),
        );
      }
      const details = lodPages?.prepareDetails(geometry.chunks, draw, nextDraw);
      const overview = move && summary!.prepareMove(move, stage, (id) => removed.add(id));
      const labels = this.labels?.prepareMove(geometry, nextObjects);
      return {
        geometry,
        regions: move?.regions.keys(),
        commit(backend) {
          geometry.commit();
          move?.commit();
          details?.();
          overview?.();
          for (const [ci, entry] of nextDraw) {
            draw[ci] = entry;
          }
          for (const [row, object] of nextObjects) {
            objects[row] = object;
          }
          labels?.();
          // A replacement may have fewer pages or decorations. Drop
          // obsolete registrations, including overlays sharing a page ID.
          for (const id of removed) {
            registrations.delete(id);
            backend.setChunk(id, null);
          }
          for (const [id, entry] of staged.registrations) {
            registrations.set(id, entry);
            backend.installSceneChunk(id, entry.chunk, entry.overlay);
          }
        },
      };
    },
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
      Object.defineProperty(snapshot.chunks[patch.chunk]!, 'attributeRevision', {
        value: patch.attributeRevision,
      });
      if (placement) {
        // The working request and picker share the captured scalar record.
        defineAttribute(attributes, key, value);
      } else {
        (target.request as { attributes: typeof attributes }).attributes = result.attributes;
      }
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
    portTop({ chunk, kind, row }) {
      const ordinal = kind === 'nodes' ? row : chunkNodeCounts[chunk]! + row;
      return draw[chunk]!.portTops[ordinal]!;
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
    append(chunks, { mode }, detail, out) {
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
