import { afterRead, check, type ReadSignal } from '../guards.js';
import { recordAt } from '../interaction/target-index.js';
import type { PressGeometry } from '../interaction/pick.js';
import { checkAttribute, readSnapshotAttribute } from '../layout/attributes.js';
import {
  createSnapshotEditor,
  editedSince,
  editSequence,
  type AttributePatch,
} from '../layout/handle.js';
import type { Scalar } from '../layout/model.js';
import type { Bounds, Chunk, SceneSnapshot } from '../layout/snapshot.js';
import { buildOverviewIndex } from '../layout/overview-index.js';
import { drain } from '../layout/steps.js';
import { buildSummaries, type SummaryHierarchy, type SummaryPeak } from '../layout/summary.js';
import type { GraphDelivery } from '../progressive/delivery.js';
import type { WaitForStep } from '../progressive/steps.js';
import { indexSnapshot, type SpatialIndex } from '../layout/spatial-index.js';
import type { RenderBackend, RenderChunk, RenderOverlay } from '../render/backend.js';
import {
  checkRevision,
  INSTANCE_STRIDE,
  prepareAtlas,
  prepareTemplate,
  SEGMENT_STRIDE,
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
  rootFrames,
} from './ground.js';
import { unitBoxTemplate } from '../world/geometry.js';
import {
  assemblyRequest,
  groupRegionRows,
  PORTS_PER_PAGE,
  VOLUME_ROWS_PER_BATCH,
  prepareRows,
  type PlanRun,
  SCENE_BOX,
  prepareInstances,
  prepareInstanceEdits,
  publishInstanceEdits,
  type InstancePage,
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
const OVERLAY_SEGMENTS_PER_BATCH = 8_192;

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

interface OverviewBinding {
  readonly snapshot: undefined;
  readonly index: undefined;
  readonly world: CompiledWorldPack;
  readonly lod: LodPages;
  readonly overview: Overview;
  readonly bounds: Bounds;
  readonly accents: ReadonlyMap<string, string>;
  release(backend: RenderBackend): void;
}

export type SceneBinding = ResidentBinding | OverviewBinding;

export interface ResidentBinding {
  readonly snapshot: SceneSnapshot;
  checkPrepared(): void;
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
    signal?: ReadSignal,
  ): ScenePatch;
  countVisible(camera: CameraView, chunks: readonly number[], marginCss: number): number;
  append(
    chunks: readonly number[],
    mode: CameraView['mode'],
    detail: AssemblyDetail,
    out: string[],
  ): number;
}

type Registrations = Map<string, { chunk: ChunkData; overlay?: RenderOverlay }>;

type SceneSource = GraphDelivery | { phase: 'placed'; snapshot: SceneSnapshot };

export function copyAccents(
  colors: ReadonlyMap<string, string>,
  accents: Map<string, string>,
  guard: ReadSignal,
): void {
  // A custom map may release the input between iterator steps, even in
  // the getter for "done". Check ownership before requesting the value.
  const entries = Reflect.apply(afterRead(colors[Symbol.iterator], guard), colors, []);
  try {
    guard.throwIfAborted();
    const next = afterRead(Reflect.get(entries, 'next'), guard);
    for (;;) {
      const step = afterRead(Reflect.apply(next, entries, []), guard);
      const { done } = step;
      guard.throwIfAborted();
      if (done) {
        break;
      }
      const pair = afterRead(step.value, guard);
      const id = afterRead(pair[0], guard);
      const color = afterRead(pair[1], guard);
      check(typeof color === 'string', 'Invalid container accent');
      accents.set(id, color);
    }
  } catch (error) {
    try {
      entries.return?.();
    } catch {
      // IteratorClose preserves the original error.
    }
    throw error;
  }
}

export function prepareScene(
  snapshot: SceneSnapshot,
  world: CompiledWorldPack,
  namespace: string,
  containerAccents?: ReadonlyMap<string, string>,
  lod?: { readonly maxInstances: number },
  signal?: ReadSignal,
): ResidentBinding {
  const binding = drain(
    bind({ phase: 'placed', snapshot }, world, namespace, containerAccents, lod, new Map(), signal),
  );
  signal?.throwIfAborted();
  check(binding.snapshot !== undefined, 'Missing resident scene');
  return binding;
}

type CandidateBackend = Pick<
  OwnedWebGL2Backend,
  'batchSceneChunks' | 'installSceneChunk' | 'setChunk' | 'state'
>;

/** The producer owns every registration until the final yield. Closing
 * the iterator during upload rolls back this namespace, including the
 * page whose registration may have failed halfway through. */
export function* prepareGraphScene<Wait extends WaitForStep | void = void>(
  delivery: GraphDelivery,
  world: CompiledWorldPack,
  namespace: string,
  containerAccents: ReadonlyMap<string, string> | undefined,
  lod: { readonly maxInstances: number },
  backend: CandidateBackend,
  beforeBatch?: () => Wait | undefined,
): Generator<void | Wait, SceneBinding> {
  const registrations: Registrations = new Map();
  const binding = yield* bind(delivery, world, namespace, containerAccents, lod, registrations);
  const pages = registrations.entries();
  let next = pages.next();
  let published = false;
  let count = 0;
  try {
    while (!next.done) {
      const wait = beforeBatch?.();
      if (wait) {
        yield wait;
        continue;
      }
      backend.batchSceneChunks(() => {
        let remainingSegments = OVERLAY_SEGMENTS_PER_BATCH;
        let remainingRows = VOLUME_ROWS_PER_BATCH;
        for (let i = 0; i < 128 && !next.done; i++) {
          const [id, { chunk, overlay }] = next.value;
          if (overlay) {
            for (const line of overlay.polylines) {
              remainingSegments -= line.segments.length / SEGMENT_STRIDE;
            }
          }
          if (chunk.source.volumes) {
            for (const batch of chunk.source.volumes) {
              remainingRows -= batch.geometry.length / INSTANCE_STRIDE;
            }
          }
          // A single page can exceed the budget. Install it alone to keep advancing.
          if (i > 0 && (remainingSegments < 0 || remainingRows < 0)) {
            break;
          }
          count++;
          backend.installSceneChunk(id, chunk, overlay);
          next = pages.next();
          if (
            remainingSegments <= 0 ||
            remainingRows <= 0 ||
            backend.state === 'failed' ||
            backend.state === 'disposed'
          ) {
            break;
          }
        }
      });
      check(
        backend.state !== 'failed' && backend.state !== 'disposed',
        'Unable to install graph pages',
      );
      yield;
    }
    published = true;
    return binding;
  } finally {
    if (!published && backend.state !== 'failed' && backend.state !== 'disposed') {
      backend.batchSceneChunks(() => {
        for (const id of registrations.keys()) {
          if (count === 0) {
            break;
          }
          count--;
          backend.setChunk(id, null);
        }
      });
    }
  }
}

interface DrawChunk {
  ground: { id: string }[];
  pages: InstancePage[];
  portTops: Float64Array;
  ordinals: Uint32Array | undefined;
}

function* bind(
  source: SceneSource,
  world: CompiledWorldPack,
  namespace: string,
  containerAccents: ReadonlyMap<string, string> | undefined,
  lod: { readonly maxInstances: number } | undefined,
  registrations: Registrations,
  signal?: ReadSignal,
): Generator<void, SceneBinding> {
  // Host getters and iterators can patch or transfer the candidate snapshot.
  // Finish reading them before validation and recipe resolution.
  const budget = afterRead(lod?.maxInstances, signal);
  check(
    lod === undefined || (typeof budget === 'number' && Number.isSafeInteger(budget) && budget > 0),
    'Expected a positive safe integer for lod.maxInstances',
  );
  check(containerAccents !== null, 'Invalid container accents');
  const accents = new Map(signal ? undefined : containerAccents);
  if (signal && containerAccents !== undefined) {
    copyAccents(containerAccents, accents, signal);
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

  function release(backend: RenderBackend): void {
    for (const id of registrations.keys()) {
      backend.setChunk(id, null);
    }
  }
  const prepareGround = createGroundBuilder(world);
  function* addRoot(
    model: SummaryHierarchy,
    pages: ReturnType<typeof createLodPages>,
    revision: number,
  ): Generator<void> {
    const { fragment } = model.regions[model.root]!;
    let i = 0;
    for (const chunk of rootFrames(fragment, revision)) {
      const id = namespace + ':root:' + i;
      const page = prepareGround({ root: fragment, chunk });
      pages.addGround(model.root, id, i, chunk.origin, chunk.bounds, page);
      if (++i % 16 === 0) {
        yield;
      }
    }
  }
  function entity(rank: number, edit?: ReadSignal) {
    // A patch reads live attributes. Preparation and visibility use only
    // the structural fields captured during validation.
    const table = edit && source.phase === 'placed' ? source.snapshot : snapshot;
    const nodes = snapshot.nodes.length;
    return rank < nodes
      ? recordAt(table, 'nodes', rank, edit)
      : recordAt(table, 'landmarks', rank - nodes, edit);
  }
  function resolvePeak(peak: SummaryPeak, edit?: ReadSignal) {
    const record = source.phase === 'overview' ? source.peak! : entity(peak.rank, edit);
    const owner = edit ?? signal;
    const request = assemblyRequest(
      record,
      peak.landmarkKind,
      peak.spanU,
      peak.spanV,
      peak.heightEnvelope,
      accents,
      owner,
    );
    return resolveAssemblyRender(world, request, undefined, owner);
  }

  if (source.phase === 'overview') {
    // No detail can enter this cut. The sole local object slot, when
    // present, carries its final source rank and primary in root.peak.
    const { root, overviewIndex } = source;
    const model: SummaryHierarchy = {
      regions: [root],
      root: 0,
      regionByFragment: new Int32Array(1),
      regionByRank: new Int32Array(root.peak ? 1 : 0),
    };
    const pages = createLodPages(model, budget!, register);
    yield* addRoot(model, pages, overviewIndex.geometryRevision);
    const summary = yield* prepareSummaryPages(
      model,
      world,
      overviewIndex,
      namespace,
      resolvePeak,
      register,
    );
    return {
      snapshot: undefined,
      index: undefined,
      world,
      accents,
      bounds: root.bounds,
      overview: summary.overview,
      lod: pages.finish(summary),
      release,
    };
  }
  const initialEdit = editSequence;
  const indexed =
    source.phase === 'complete'
      ? source
      : yield* indexSnapshot(source.snapshot, 'resident', signal);
  const { index, snapshot } = indexed;
  const handle =
    source.phase === 'placed' ? createSnapshotEditor(source.snapshot, snapshot) : undefined;
  const bounds =
    source.phase === 'complete'
      ? source.model.regions[source.model.root]!.bounds
      : sceneBounds(snapshot);
  if (accents.size) {
    const ids = new Set(snapshot.containers.map(({ id }) => id));
    for (const [id, color] of accents) {
      check(ids.has(id) && typeof color === 'string', 'Invalid container accent');
    }
  }
  // An immutable graph never needs the patch maps or all resolved rows
  // at once. Prepare a single chunk at a time from the supplied model.
  const objectsById = handle && new Map<string, ObjectEntry>();
  const resolveRows = (chunk: Chunk) => prepareRows(snapshot, chunk, world, accents, signal);
  const rows = handle && budget !== undefined ? snapshot.chunks.map(resolveRows) : undefined;
  const editable =
    rows &&
    buildSummaries(snapshot, ({ chunk, kind, row }) => {
      const first = kind === 'nodes' ? 0 : snapshot.chunks[chunk]!.nodes.entityIndex.length;
      return rows[chunk]![first + row]!.recipe.actualHeight;
    });
  const model = source.phase === 'complete' ? source.model : editable;
  const conflicts = model ? undefined : orderedPlanChunks(snapshot, index);
  const ordered: PlanRun[] = [];
  const visibleOrder: number[] = [];
  const prepareDecorations = createDecorationBuilder(world);
  const lodPages = model && createLodPages(model, budget!, register);
  if (source.phase === 'complete') {
    yield* addRoot(source.model, lodPages!, snapshot.geometryRevision);
  }
  const draw: DrawChunk[] = [];
  for (const [chunkIndex, chunk] of snapshot.chunks.entries()) {
    const prefix = namespace + ':' + chunkIndex;
    const ground: DrawChunk['ground'] = [];
    // A chain of nested containers can put thousands of fields in one chunk.
    let fields = 0;
    for (const { region, rows } of groundRanges(
      chunk,
      model,
      source.phase === 'complete' ? source.model.root : undefined,
    )) {
      const id = prefix + ':ground:' + region;
      const page = prepareGround({ snapshot, chunk, rows });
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
  // Stable sorting also preserves the original order of pages sharing a key.
  ordered.sort((a, b) => a.order - b.order);
  ordered.forEach((page, i) => {
    page.order = i;
  });
  const summary =
    model &&
    (yield* prepareSummaryPages(
      model,
      world,
      source.phase === 'complete'
        ? source.overviewIndex
        : buildOverviewIndex(model.regions, snapshot.geometryRevision),
      namespace,
      resolvePeak,
      register,
      editable?.preparePatch.bind(editable),
    ));

  signal = undefined;
  return {
    snapshot: source.snapshot,
    checkPrepared() {
      // Only a synchronous edit during installation needs this second look.
      // Requests retain the original records, so this cannot call host getters.
      if (initialEdit !== editSequence && objectsById) {
        for (const { request } of objectsById.values()) {
          check(!editedSince(request.attributes!, initialEdit), 'Scene changed during preparation');
        }
      }
    },
    world,
    index,
    lod: summary && lodPages!.finish(summary, source.phase === 'placed' ? snapshot : undefined),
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
      signal?: ReadSignal,
    ) {
      check(handle !== undefined && objectsById !== undefined, 'Cannot patch a graph');
      const target = objectsById.get(id);
      check(target !== undefined, 'Unknown patch target: ' + id);
      checkAttribute(key, value);
      const attributes = afterRead(entity(target.rank, signal).attributes, signal);
      if (readSnapshotAttribute(attributes, key, signal) === value) {
        return { patch: null, reshaped: [], visualChanged: false, changes: [] };
      }
      const resolved = target.mappedAttributes.has(key)
        ? resolveAssemblyRender(world, target.request, { key, value }, signal)
        : null;
      const updates = resolved ? prepareInstanceEdits(world, target, resolved) : [];
      const reshaped = updates
        .filter(({ update }) => update.geometry !== undefined)
        .map(({ representation }) => representation);
      const edit = resolved ? summary?.prepareEdit(target, resolved, updates, signal) : undefined;
      signal?.throwIfAborted();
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
      const previous =
        press && (reshaped.length || press.world !== world) && !press.attributes.has(id)
          ? afterRead({ ...attributes }, signal)
          : undefined;
      const patch = handle.patchAttribute(id, key, value, signal);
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
