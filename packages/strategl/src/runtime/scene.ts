import { check } from '../guards.js';
import type { PressGeometry } from '../interaction/pick.js';
import { checkAttribute } from '../layout/attributes.js';
import { FULL } from '../layout/detail.js';
import { boundary, groundAxisRange } from '../layout/grid.js';
import { createSnapshotEditor, type AttributePatch } from '../layout/handle.js';
import type { Scalar } from '../layout/model.js';
import { buildOverviewIndex } from '../layout/overview-index.js';
import type { Bounds, Chunk, PackedFragment, SceneSnapshot } from '../layout/snapshot.js';
import { indexSnapshot, type SpatialIndex } from '../layout/spatial-index.js';
import { drain } from '../layout/steps.js';
import { buildSummaries, type SummaryHierarchy, type SummaryPeak } from '../layout/summary.js';
import type { ValidatedTargetData } from '../layout/validate-snapshot.js';
import type { GraphDelivery } from '../progressive/produce.js';
import type { WaitForStep } from '../progressive/steps.js';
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
import { intersectsFrustum, upper, type ViewMode } from '../viewport/geometry.js';
import { resolveAssemblyRender } from '../world/compile.js';
import { unitBoxTemplate } from '../world/geometry.js';
import type { AssemblyDetail, CompiledWorldPack } from '../world/types.js';
import {
  createDecorationBuilder,
  createGroundBuilder,
  groundBounds,
  groundRanges,
  rootFrames,
  type GroundSource,
} from './ground.js';
import {
  assemblyRequest,
  encode,
  groupRegionRows,
  makePage,
  PORTS_PER_PAGE,
  prepareInstanceEdits,
  prepareInstances,
  prepareRows,
  publishInstanceEdits,
  SCENE_BOX,
  VOLUME_ROWS_PER_BATCH,
  volumeFor,
  type AssemblyRender,
  type InstancePage,
  type ObjectEntry,
  type PlanRun,
  type Representation,
} from './instances.js';
import {
  createLodPages,
  type DetailPage,
  type LazyGraphPages,
  type LazyGroundPrice,
  type LodPages,
} from './lod-pages.js';
import { orderedPlanChunks } from './plan-order.js';
import {
  createLazySummaryPages,
  prepareSummaryPages,
  summaryTemplates,
  type Overview,
  type SummaryPageChange,
} from './summary-pages.js';

const SHOW_VOLUME = 1;
const SHOW_DECOR = 2;
const OVERLAY_SEGMENTS_PER_BATCH = 8_192;
const INSTANCE_PAGE_SIZE = 64;
const DETAIL_PLAN = 1;
const DETAIL_COARSE = 2;
const DETAIL_FULL = 4;
const DETAIL_DECOR = 8;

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

type Registrations = Map<string, { chunk: ChunkData; overlay?: RenderOverlay }>;

export function prepareScene(
  snapshot: SceneSnapshot,
  world: CompiledWorldPack,
  namespace: string,
  containerAccents?: ReadonlyMap<string, string>,
  lod?: { readonly maxInstances: number },
): ResidentBinding {
  return drain(bindPlacedScene(snapshot, world, namespace, containerAccents, lod, new Map()));
}

type CandidateBackend = Pick<
  OwnedWebGL2Backend,
  'batchSceneChunks' | 'installSceneChunk' | 'setChunk' | 'state'
>;

function findChunkByCell(chunks: readonly Chunk[], cellU: number, cellV: number): number {
  let lo = 0;
  let hi = chunks.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const c = chunks[mid]!;
    if (c.cellU < cellU || (c.cellU === cellU && c.cellV < cellV)) {
      lo = mid + 1;
    } else if (c.cellU > cellU || c.cellV > cellV) {
      hi = mid - 1;
    } else {
      return mid;
    }
  }
  return -1;
}

function findGroundRow(fragmentIndices: Uint32Array, fragmentIndex: number): number {
  let lo = 0;
  let hi = fragmentIndices.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const value = fragmentIndices[mid]!;
    if (value < fragmentIndex) {
      lo = mid + 1;
    } else if (value > fragmentIndex) {
      hi = mid - 1;
    } else {
      return mid;
    }
  }
  return -1;
}

interface LazyDetailPageSpec {
  readonly chunkIndex: number;
  readonly ordinals: Uint32Array;
  readonly portTops: Float64Array;
  readonly first: number;
  readonly end: number;
  readonly portCount: number;
  readonly maxHeightZ: number;
  readonly page: DetailPage;
}

/**
 * Progressive graph scene preparation with lazy on-demand WebGL2 uploads.
 * Only stages and uploads the root region for the active viewMode before painting;
 * child ground, hairline guides, child summary regions, alternate viewMode chunks,
 * and terminal detail pages are materialized and uploaded lazily on first access.
 */
export function* prepareGraphScene<Wait extends WaitForStep | void = void>(
  delivery: GraphDelivery,
  world: CompiledWorldPack,
  namespace: string,
  containerAccents: ReadonlyMap<string, string> | undefined,
  lod: { readonly maxInstances: number },
  backend: CandidateBackend,
  beforeBatch?: () => Wait | undefined,
  initialMode: ViewMode = 'isometric',
  validated?: ValidatedTargetData,
  initialPitchCss?: number,
): Generator<void | Wait, SceneBinding> {
  const budget = lod.maxInstances;
  check(
    typeof budget === 'number' && Number.isSafeInteger(budget) && budget > 0,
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
  for (const [id, template] of summaryTemplates()) {
    templates.set(id, prepareTemplate(template));
  }
  const atlas = prepareAtlas(world.atlas);
  const staged: Registrations = new Map();
  const installedIds = new Set<string>();

  function buildChunkData(chunk: RenderChunk): ChunkData {
    checkRevision(chunk.geometryRevision);
    // Engine-generated progressive volume chunks carry precomputed local bounds and single materials.
    const volumes = chunk.volumes;
    if (
      volumes !== undefined &&
      volumes.length > 0 &&
      chunk.ground === undefined &&
      chunk.polylines === undefined &&
      volumes.every((v) => v.bounds !== undefined && typeof v.material === 'string')
    ) {
      let minU = Infinity;
      let minV = Infinity;
      let minZ = Infinity;
      let maxU = -Infinity;
      let maxV = -Infinity;
      let maxZ = -Infinity;
      for (let i = 0; i < volumes.length; i++) {
        const v = volumes[i]!;
        if (v.geometry.length === 0) {
          continue;
        }
        const b = v.bounds!;
        if (b.minU < minU) {
          minU = b.minU;
        }
        if (b.minV < minV) {
          minV = b.minV;
        }
        if (b.minZ < minZ) {
          minZ = b.minZ;
        }
        if (b.maxU > maxU) {
          maxU = b.maxU;
        }
        if (b.maxV > maxV) {
          maxV = b.maxV;
        }
        if (b.maxHeightZ > maxZ) {
          maxZ = b.maxHeightZ;
        }
      }
      return {
        source: chunk,
        bounds: minU === Infinity ? null : { minU, minV, minZ, maxU, maxV, maxZ },
      };
    }
    return { source: chunk, bounds: validateChunk(chunk, templates, atlas) };
  }

  function stageRegister(id: string, chunk: RenderChunk, overlay?: RenderOverlay): void {
    const data = buildChunkData(chunk);
    if (overlay) {
      checkRevision(overlay.revision);
      staged.set(id, { chunk: data, overlay });
    } else {
      staged.set(id, { chunk: data });
    }
  }

  function installLive(id: string, chunk: RenderChunk, overlay?: RenderOverlay): void {
    if (installedIds.has(id)) {
      return;
    }
    const data = buildChunkData(chunk);
    if (overlay) {
      checkRevision(overlay.revision);
    }
    installedIds.add(id);
    backend.installSceneChunk(id, data, overlay);
  }

  function release(target: RenderBackend): void {
    for (const id of installedIds) {
      target.setChunk(id, null);
    }
    installedIds.clear();
  }

  const prepareGround = createGroundBuilder(world);
  const pendingGuides = new Map<string, GroundSource>();
  const builtGrids = new Map<string, boolean>();

  function ensureGrid(gridId: string): boolean {
    const existing = builtGrids.get(gridId);
    if (existing !== undefined) {
      return existing;
    }
    const source = pendingGuides.get(gridId);
    pendingGuides.delete(gridId);
    if (!source) {
      builtGrids.set(gridId, false);
      return false;
    }
    const guides = prepareGround.guides(source);
    if (!guides) {
      builtGrids.set(gridId, false);
      return false;
    }
    installLive(gridId, guides);
    builtGrids.set(gridId, true);
    return true;
  }

  const model: SummaryHierarchy =
    delivery.phase === 'overview'
      ? {
          regions: [delivery.root],
          root: 0,
          regionByFragment: new Int32Array(1),
          regionByRank: new Int32Array(delivery.root.peak ? 1 : 0),
        }
      : delivery.model;

  if (delivery.phase === 'complete' && accents.size) {
    const ids = new Set(delivery.snapshot.containers.map(({ id }) => id));
    for (const [id, color] of accents) {
      check(ids.has(id) && typeof color === 'string', 'Invalid container accent');
    }
  }

  const completeSnapshot = delivery.phase === 'complete' ? delivery.snapshot : undefined;

  function resolvePeak(peak: SummaryPeak): AssemblyRender {
    const record =
      delivery.phase === 'overview'
        ? delivery.peak!
        : peak.rank < completeSnapshot!.nodes.length
          ? completeSnapshot!.nodes[peak.rank]!
          : completeSnapshot!.landmarks[peak.rank - completeSnapshot!.nodes.length]!;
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

  const overviewIndex = delivery.overviewIndex;
  const lazySummary = createLazySummaryPages(
    model,
    world,
    overviewIndex,
    namespace,
    resolvePeak,
    stageRegister,
    installLive,
  );

  // Lazy ground & detail state for complete deliveries.
  const groundBuilt = new Uint8Array(model.regions.length);
  const groundPrices = new Array<LazyGroundPrice[] | undefined>(model.regions.length);
  const detailMask = new Uint8Array(model.regions.length);
  const detailSpecs = new Array<LazyDetailPageSpec[] | undefined>(model.regions.length);
  const prepareDecorations = completeSnapshot ? createDecorationBuilder(world) : undefined;
  const fallbackMaterial = world.atlas.materials[0]!.id;
  let entityChunks = validated?.entityChunks;
  let entityRows = validated?.entityRows;

  function ensureEntityAddresses(): void {
    if (entityChunks && entityRows) {
      return;
    }
    const snap = completeSnapshot!;
    const nodeCount = snap.nodes.length;
    const total = nodeCount + snap.landmarks.length;
    const chunks = new Uint32Array(total);
    const rows = new Uint32Array(total);
    for (let ci = 0; ci < snap.chunks.length; ci++) {
      const c = snap.chunks[ci]!;
      const nc = c.nodes.entityIndex;
      for (let r = 0; r < nc.length; r++) {
        const idx = nc[r]!;
        chunks[idx] = ci;
        rows[idx] = r;
      }
      const lc = c.landmarks.entityIndex;
      for (let r = 0; r < lc.length; r++) {
        const idx = nodeCount + lc[r]!;
        chunks[idx] = ci;
        rows[idx] = r;
      }
    }
    entityChunks = chunks;
    entityRows = rows;
  }

  function priceGround(part: number): readonly LazyGroundPrice[] {
    let list = groundPrices[part];
    if (list) {
      return list;
    }
    list = [];
    groundPrices[part] = list;
    if (!completeSnapshot || part === model.root) {
      return list;
    }
    const region = model.regions[part]!;
    if (region.kind !== 'primary') {
      return list;
    }
    const f = completeSnapshot.fragments[region.fragmentIndex]!;
    const minU = f.u;
    const minV = f.v;
    const maxU = minU + f.spanU;
    const maxV = minV + f.spanV;
    const us = groundAxisRange(completeSnapshot.origin.u, minU, maxU);
    const vs = groundAxisRange(completeSnapshot.origin.v, minV, maxV);
    for (let cellU = us.first; cellU <= us.last; cellU++) {
      const ou = boundary(completeSnapshot.origin.u, cellU);
      const endU = boundary(completeSnapshot.origin.u, cellU + 1);
      const cMinU = Math.max(minU, ou);
      const cMaxU = Math.min(maxU, endU);
      for (let cellV = vs.first; cellV <= vs.last; cellV++) {
        const ov = boundary(completeSnapshot.origin.v, cellV);
        const endV = boundary(completeSnapshot.origin.v, cellV + 1);
        const cMinV = Math.max(minV, ov);
        const cMaxV = Math.min(maxV, endV);
        const edges =
          (cMinV === minV ? 1 : 0) +
          (cMaxU === maxU ? 1 : 0) +
          (cMaxV === maxV ? 1 : 0) +
          (cMinU === minU ? 1 : 0);
        list.push({
          bounds: { minU: cMinU, minV: cMinV, minZ: 0, maxU: cMaxU, maxV: cMaxV, maxHeightZ: 0 },
          count: 1 + edges,
          perimeter: edges,
        });
      }
    }
    return list;
  }

  function addChildGroundTile(
    part: number,
    chunkIndex: number,
    row: number,
    f: PackedFragment,
    emit: (id: string, chunk: RenderChunk) => void,
  ): void {
    const chunk = completeSnapshot!.chunks[chunkIndex]!;
    const id = namespace + ':' + chunkIndex + ':ground:' + part;
    const groundSource: GroundSource = { snapshot: completeSnapshot!, chunk, rows: [row] };
    const page = prepareGround(groundSource, false);
    const gridId = prepareGround.hasHairline ? id + ':grid' : undefined;
    if (gridId) {
      pendingGuides.set(gridId, groundSource);
    }
    const polylines = page.polylines!;
    lodBuilder.ground[part]!.push({
      id,
      bounds: groundBounds(completeSnapshot!.origin, chunk, f),
      grid: gridId,
      chunk: chunkIndex,
      origin: chunk.origin,
      perimeter: polylines[0]?.segments,
    });
    emit(id, page);
  }

  function ensureGround(part: number): void {
    if (groundBuilt[part]) {
      return;
    }
    groundBuilt[part] = 1;
    if (!completeSnapshot || part === model.root) {
      return;
    }
    const region = model.regions[part]!;
    if (region.kind !== 'primary') {
      return;
    }
    const fi = region.fragmentIndex;
    const f = completeSnapshot.fragments[fi]!;
    const us = groundAxisRange(completeSnapshot.origin.u, f.u, f.u + f.spanU);
    const vs = groundAxisRange(completeSnapshot.origin.v, f.v, f.v + f.spanV);
    for (let cellU = us.first; cellU <= us.last; cellU++) {
      for (let cellV = vs.first; cellV <= vs.last; cellV++) {
        const chunkIndex = findChunkByCell(completeSnapshot.chunks, cellU, cellV);
        if (chunkIndex < 0) {
          continue;
        }
        const chunk = completeSnapshot.chunks[chunkIndex]!;
        const row = findGroundRow(chunk.ground.fragmentIndex, fi);
        if (row >= 0) {
          addChildGroundTile(part, chunkIndex, row, f, installLive);
        }
      }
    }
  }

  function* stageChildGround(part: number, stagedTiles: number): Generator<void, number> {
    if (groundBuilt[part]) {
      return stagedTiles;
    }
    groundBuilt[part] = 1;
    if (!completeSnapshot || part === model.root) {
      return stagedTiles;
    }
    const region = model.regions[part]!;
    if (region.kind !== 'primary') {
      return stagedTiles;
    }
    const fi = region.fragmentIndex;
    const f = completeSnapshot.fragments[fi]!;
    const us = groundAxisRange(completeSnapshot.origin.u, f.u, f.u + f.spanU);
    const vs = groundAxisRange(completeSnapshot.origin.v, f.v, f.v + f.spanV);
    for (let cellU = us.first; cellU <= us.last; cellU++) {
      for (let cellV = vs.first; cellV <= vs.last; cellV++) {
        const chunkIndex = findChunkByCell(completeSnapshot.chunks, cellU, cellV);
        if (chunkIndex < 0) {
          continue;
        }
        const chunk = completeSnapshot.chunks[chunkIndex]!;
        const row = findGroundRow(chunk.ground.fragmentIndex, fi);
        if (row >= 0) {
          addChildGroundTile(part, chunkIndex, row, f, stageRegister);
          if (++stagedTiles % 16 === 0) {
            yield;
          }
        }
      }
    }
    return stagedTiles;
  }

  function initDetailSpecs(part: number): LazyDetailPageSpec[] {
    const existing = detailSpecs[part];
    if (existing) {
      return existing;
    }
    const snap = completeSnapshot!;
    ensureEntityAddresses();
    const region = model.regions[part]!;
    const nodeCount = snap.nodes.length;
    // Group region.rows by spatial chunk while keeping deterministic source order per chunk.
    const byChunk = new Map<number, number[]>();
    for (let i = 0; i < region.rows.length; i++) {
      const rank = region.rows[i]!;
      const ci = entityChunks![rank]!;
      let list = byChunk.get(ci);
      if (!list) {
        list = [];
        byChunk.set(ci, list);
      }
      list.push(rank);
    }
    const specs: LazyDetailPageSpec[] = [];
    const outPages = lodBuilder.detail[part]!;
    for (const [ci, ranks] of byChunk) {
      const chunk = snap.chunks[ci]!;
      const chunkNodeCount = chunk.nodes.entityIndex.length;
      const ordinals = new Uint32Array(ranks.length);
      const portTops = new Float64Array(chunkNodeCount + chunk.landmarks.entityIndex.length);
      for (let i = 0; i < ranks.length; i++) {
        const rank = ranks[i]!;
        const row = entityRows![rank]!;
        const ordinal = rank < nodeCount ? row : chunkNodeCount + row;
        ordinals[i] = ordinal;
        const kind = rank < nodeCount ? 'nodes' : 'landmarks';
        const entityIdx = rank < nodeCount ? rank : rank - nodeCount;
        const record = snap[kind][entityIdx]!;
        const z = chunk[kind].baseZ[row]!;
        let top = z;
        for (const port of record.ports) {
          if (z + port.z > top) {
            top = z + port.z;
          }
        }
        portTops[ordinal] = top;
      }
      const prefix = namespace + ':' + ci + ':r' + part;
      for (let start = 0; start < ordinals.length;) {
        let portCount = 0;
        let maxHeightZ = 0;
        let minU = Infinity;
        let minV = Infinity;
        let maxU = -Infinity;
        let maxV = -Infinity;
        let maxBoundZ = 0;
        let end = start;
        while (end < ordinals.length && end - start < INSTANCE_PAGE_SIZE) {
          const ordinal = ordinals[end]!;
          const kind = ordinal < chunkNodeCount ? 'nodes' : 'landmarks';
          const row = ordinal < chunkNodeCount ? ordinal : ordinal - chunkNodeCount;
          const cols = chunk[kind];
          const record = snap[kind][cols.entityIndex[row]!]!;
          const count = record.ports.length;
          if (end > start && portCount + count > PORTS_PER_PAGE) {
            break;
          }
          portCount += count;
          const u = chunk.origin[0]! + cols.u[row]!;
          const v = chunk.origin[1]! + cols.v[row]!;
          const env = cols.heightEnvelope[row]!;
          if (u < minU) {
            minU = u;
          }
          if (v < minV) {
            minV = v;
          }
          if (u + cols.spanU[row]! > maxU) {
            maxU = u + cols.spanU[row]!;
          }
          if (v + cols.spanV[row]! > maxV) {
            maxV = v + cols.spanV[row]!;
          }
          if (env > maxHeightZ) {
            maxHeightZ = env;
          }
          const top = Math.max(env, portTops[ordinal]!);
          if (top > maxBoundZ) {
            maxBoundZ = top;
          }
          end++;
        }
        const decorParts = Math.max(1, Math.ceil(portCount / PORTS_PER_PAGE));
        const decor =
          decorParts === 1
            ? prefix + ':decor:' + start
            : Array.from({ length: decorParts }, (_, i) => prefix + ':decor:' + start + ':' + i);
        const page: DetailPage = {
          bounds: { minU, minV, minZ: 0, maxU, maxV, maxHeightZ: maxBoundZ },
          plan: prefix + ':plan:' + start,
          coarse: prefix + ':coarse:' + start,
          full: prefix + ':full:' + start,
          decor,
        };
        outPages.push(page);
        specs.push({
          chunkIndex: ci,
          ordinals,
          portTops,
          first: start,
          end,
          portCount,
          maxHeightZ,
          page,
        });
        start = end;
      }
    }
    detailSpecs[part] = specs;
    return specs;
  }

  function ensureDetail(part: number, mode: ViewMode, level: number): void {
    if (!completeSnapshot) {
      return;
    }
    const repBit = mode === 'plan' ? DETAIL_PLAN : level === FULL ? DETAIL_FULL : DETAIL_COARSE;
    const needRep = (detailMask[part]! & repBit) === 0;
    const needDecor = level === FULL && (detailMask[part]! & DETAIL_DECOR) === 0;
    if (!needRep && !needDecor) {
      return;
    }
    const specs = initDetailSpecs(part);
    const snap = completeSnapshot;
    const rep: Representation = mode === 'plan' ? 'plan' : level === FULL ? 'full' : 'coarse';
    for (const spec of specs) {
      const chunk = snap.chunks[spec.chunkIndex]!;
      const originU = chunk.origin[0]!;
      const originV = chunk.origin[1]!;
      if (needRep) {
        const chunkNodeCount = chunk.nodes.entityIndex.length;
        const count = spec.end - spec.first;
        const resolved = new Array<{
          u: number;
          v: number;
          z: number;
          recipe: AssemblyRender;
          capacity: number;
        }>(count);
        let totalRows = 0;
        for (let i = 0; i < count; i++) {
          const ordinal = spec.ordinals[spec.first + i]!;
          const isNode = ordinal < chunkNodeCount;
          const kind = isNode ? 'nodes' : 'landmarks';
          const row = isNode ? ordinal : ordinal - chunkNodeCount;
          const cols = chunk[kind];
          const entityIdx = cols.entityIndex[row]!;
          const record = snap[kind][entityIdx]!;
          const request = assemblyRequest(
            record,
            isNode ? undefined : snap.landmarks[entityIdx]!.kind,
            cols.spanU[row]!,
            cols.spanV[row]!,
            cols.heightEnvelope[row]!,
            accents,
          );
          const recipe = resolveAssemblyRender(world, request);
          const capacity = rep === 'full' ? (recipe.height === 0 ? 1 : recipe.boxes.length) : 1;
          totalRows += capacity;
          resolved[i] = {
            u: cols.u[row]!,
            v: cols.v[row]!,
            z: cols.baseZ[row]!,
            recipe,
            capacity,
          };
        }
        const id = spec.page[rep];
        const page = makePage(id, totalRows, fallbackMaterial);
        let offset = 0;
        for (let i = 0; i < count; i++) {
          const item = resolved[i]!;
          encode(page, offset, rep, item.u, item.v, item.z, item.recipe);
          offset += item.capacity;
        }
        const volBounds = { ...chunk.bounds, minZ: 0, maxHeightZ: spec.maxHeightZ };
        installLive(id, {
          originU,
          originV,
          geometryRevision: 0,
          volumes: [volumeFor(volBounds, originU, originV, page, rep === 'plan')],
        });
      }
      if (needDecor) {
        const { decor } = spec.page;
        const parts = typeof decor === 'string' ? 1 : decor.length;
        for (let i = 0; i < parts; i++) {
          const portOffset = i * PORTS_PER_PAGE;
          const decorId = typeof decor === 'string' ? decor : decor[i]!;
          installLive(
            decorId,
            { originU, originV, geometryRevision: 0 },
            prepareDecorations!(
              snap,
              chunk,
              spec.first,
              spec.end,
              spec.portTops,
              spec.ordinals,
              portOffset,
            ),
          );
        }
      }
    }
    detailMask[part] = detailMask[part]! | (needRep ? repBit : 0) | (needDecor ? DETAIL_DECOR : 0);
  }

  const lazy: LazyGraphPages = {
    isGroundBuilt: (part) => groundBuilt[part] === 1,
    priceGround,
    ensureGround,
    ensureGrid,
    priceSummaryBlocks: (part, mode) => lazySummary.priceBlocks(part, mode),
    ensureSilhouette: (part) => lazySummary.ensureSilhouette(part),
    ensureSummaryBlocks: (part, mode) => lazySummary.ensureBlocks(part, mode),
    ensureSummaryPeak: (part, mode) => lazySummary.ensurePeak(part, mode),
    ensureDetail,
  };

  const lodBuilder = createLodPages(model, budget, stageRegister, lazy);

  // Stage ONLY root ground (without guides) + root summary for the active initialMode.
  const rootFragment = model.regions[model.root]!.fragment;
  const revision = overviewIndex.geometryRevision;
  let rootTileIndex = 0;
  for (const chunk of rootFrames(rootFragment, revision)) {
    const id = namespace + ':root:' + rootTileIndex;
    const groundSource: GroundSource = { root: rootFragment, chunk };
    const page = prepareGround(groundSource, false);
    const gridId = prepareGround.hasHairline ? id + ':grid' : undefined;
    if (gridId) {
      pendingGuides.set(gridId, groundSource);
    }
    lodBuilder.addGround(model.root, id, rootTileIndex, chunk.origin, chunk.bounds, page, gridId);
    if (++rootTileIndex % 16 === 0) {
      yield;
    }
  }
  groundBuilt[model.root] = 1;
  yield* lazySummary.stageRoot(initialMode);

  // For complete deliveries with a known viewport pitch, cooperatively pre-stage
  // the summary frontier that will be drawn on the first ready frame so handoff
  // does not stall requestAnimationFrame with thousands of synchronous uploads.
  // Opened internal containers need only their ground; only frontier leaves need summary blocks.
  if (delivery.phase === 'complete' && initialPitchCss !== undefined && initialPitchCss > 0) {
    const PREWARM_CAP = 16_000;
    const willOpen = (part: number): boolean => {
      for (const childIndex of model.regions[part]!.children) {
        const child = model.regions[childIndex]!;
        if (child.kind === 'primary') {
          const side = Math.max(child.fragment.spanU, child.fragment.spanV);
          if (side * initialPitchCss >= 6) {
            return true;
          }
        }
      }
      return false;
    };
    const stack: number[] = [];
    if (willOpen(model.root)) {
      for (const childIndex of model.regions[model.root]!.children) {
        stack.push(childIndex);
      }
    }
    let stagedTiles = 0;
    while (stack.length > 0 && staged.size < PREWARM_CAP) {
      const part = stack.pop()!;
      const region = model.regions[part]!;
      if (region.kind === 'primary') {
        stagedTiles = yield* stageChildGround(part, stagedTiles);
        if (staged.size >= PREWARM_CAP) {
          break;
        }
      }
      if (willOpen(part)) {
        for (const childIndex of region.children) {
          stack.push(childIndex);
        }
      } else {
        yield* lazySummary.stageRegion(part, initialMode);
      }
    }
  }

  const lodPages = lodBuilder.finish(lazySummary.summary);
  const binding: SceneBinding =
    delivery.phase === 'overview'
      ? {
          snapshot: undefined,
          index: undefined,
          world,
          accents,
          bounds: delivery.root.bounds,
          overview: lazySummary.summary.overview,
          lod: lodPages,
          release,
        }
      : {
          snapshot: delivery.snapshot,
          targets: validated,
          world,
          index: delivery.index,
          lod: lodPages,
          overview: lazySummary.summary.overview,
          bounds: delivery.model.regions[delivery.model.root]!.bounds,
          accents,
          install() {
            throw new Error('Progressive graph scenes manage their own uploads');
          },
          release,
          patch() {
            throw new Error('Cannot patch a graph');
          },
          countVisible() {
            return 0;
          },
          append() {
            return 0;
          },
        };

  // Upload staged root pages in sliced batches; unwind on cancellation or backend failure.
  const entries = staged.entries();
  let next = entries.next();
  let published = false;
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
        for (let i = 0; i < 48 && !next.done; i++) {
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
          if (i > 0 && (remainingSegments < 0 || remainingRows < 0)) {
            break;
          }
          installedIds.add(id);
          backend.installSceneChunk(id, chunk, overlay);
          next = entries.next();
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
    staged.clear();
    published = true;
    return binding;
  } finally {
    if (!published && backend.state !== 'failed' && backend.state !== 'disposed') {
      backend.batchSceneChunks(() => {
        for (const id of installedIds) {
          backend.setChunk(id, null);
        }
        installedIds.clear();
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

/** Eager scene binding for explicit PlacedScene / SceneSnapshot inputs (supports attribute patching). */
function* bindPlacedScene(
  snapshot: SceneSnapshot,
  world: CompiledWorldPack,
  namespace: string,
  containerAccents: ReadonlyMap<string, string> | undefined,
  lod: { readonly maxInstances: number } | undefined,
  registrations: Registrations,
): Generator<void, ResidentBinding> {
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
