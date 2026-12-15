import { check } from '../guards.js';
import type { PressGeometry } from '../interaction/pick.js';
import { checkAttribute, readAttribute } from '../layout/attributes.js';
import { createSnapshotEditor, type AttributePatch } from '../layout/handle.js';
import type { Scalar } from '../layout/model.js';
import type { PyramidPart } from '../layout/pyramid.js';
import type { Bounds, Chunk, SceneSnapshot } from '../layout/snapshot.js';
import { indexSnapshot, type SpatialIndex } from '../layout/spatial-index.js';
import { buildSummaries, type SummaryModel } from '../layout/summary.js';
import type { ValidatedTargetData } from '../layout/validate-snapshot.js';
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
import {
  createLodPages,
  type DeferredPages,
  type DetailPage,
  type GroundPage,
  type LodPages,
} from './lod-pages.js';
import { orderedPlanChunks } from './plan-order.js';
import { visitPyramidRows } from './pyramid-residency.js';
import { createPyramidView, type PyramidView } from './pyramid-view.js';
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
  validate(part: PyramidPart): void;
  stage(resident: ReadonlyMap<number, PyramidPart>): PyramidBinding;
  commit(backend: RenderBackend): void;
  rollback(backend: RenderBackend): void;
  evict(partId: number, backend: RenderBackend): void;
}

export interface ExplicitSceneBinding extends Resources {
  readonly kind: 'explicit';
  readonly storage: 'snapshot';
  readonly snapshot: SceneSnapshot;
  readonly chunkRevisions: readonly number[];
  readonly targets: ValidatedTargetData | undefined;
  readonly world: CompiledWorldPack;
  readonly index: SpatialIndex;
  readonly lod: LodPages | undefined;
  readonly overview: Overview<SummaryModel> | undefined;
  readonly bounds: Bounds | null;
  readonly accents: ReadonlyMap<string, string>;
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
        pages = { ...prepareResources(world, true), summaries: new Map() };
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
  check(containerAccents !== null, 'Invalid container accents');
  const accents = new Map<string, string>();
  if (containerAccents !== undefined) {
    for (const [id, color] of containerAccents) {
      check(typeof color === 'string', 'Invalid container accent');
      accents.set(id, color);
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

export function prepareScene(
  snapshot: SceneSnapshot,
  world: CompiledWorldPack,
  namespace: string,
  containerAccents?: ReadonlyMap<string, string>,
  lod?: { readonly maxInstances: number },
): ExplicitSceneBinding {
  // Host getters and iterators can patch or transfer the candidate snapshot.
  // Finish reading them before validation and recipe resolution.
  const budget = lod?.maxInstances;
  if (lod !== undefined) {
    checkLodBudget(budget);
  }
  const accents = copyContainerAccents(containerAccents);
  const indexed = indexSnapshot(snapshot, true);
  const index = indexed.index;
  const targets = indexed.targets ?? undefined;
  const chunkRevisions = snapshot.chunks.map((chunk) => chunk.attributeRevision);
  const handle = createSnapshotEditor(snapshot, targets);
  const bounds = sceneBounds(snapshot);
  validateContainerAccents(accents, snapshot.containers, targets);
  const objectsById = new Map<string, ObjectEntry>();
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
  const rows = budget !== undefined ? snapshot.chunks.map(resolveRows) : undefined;
  const model =
    rows &&
    buildSummaries(snapshot, ({ chunk, kind, row }) => {
      const first = kind === 'nodes' ? 0 : snapshot.chunks[chunk]!.nodes.entityIndex.length;
      return rows[chunk]![first + row]!.recipe.actualHeight;
    });
  const conflicts = model ? undefined : orderedPlanChunks(snapshot, index);
  const ordered: PlanRun[] = [];
  const visibleOrder: number[] = [];
  const prepareDecorations = createDecorationBuilder(world);
  const lodPages = model && createLodPages(budget!, register);
  const draw: DrawChunk[] = [];
  for (const [chunkIndex, chunk] of snapshot.chunks.entries()) {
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
    const keys = conflicts?.get(chunkIndex);
    const ordinals = groupRegionRows(resolved, model?.regionByRank, keys);
    const pages = prepareInstances(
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
    prepareSummaryPages(model, world, snapshot.geometryRevision, namespace, objectsById, register);

  return {
    kind: 'explicit',
    storage: 'snapshot',
    snapshot,
    chunkRevisions,
    targets,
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
    ) {
      const target = objectsById.get(id);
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
      (target.request as { attributes: typeof attributes }).attributes = entity(
        target.rank,
      ).attributes;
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
