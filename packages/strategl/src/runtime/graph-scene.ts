import { check } from '../guards.js';
import { FULL } from '../layout/detail.js';
import type { Chunk, SceneSnapshot } from '../layout/snapshot.js';
import type { SummaryPeak, SummaryTree } from '../layout/summary.js';
import type { ValidatedTargetData } from '../layout/validate-snapshot.js';
import type { GraphDelivery } from '../progressive/produce.js';
import type { WaitForStep } from '../progressive/steps.js';
import type { RenderBackend, RenderChunk, RenderOverlay } from '../render/backend.js';
import {
  checkRevision,
  INSTANCE_STRIDE,
  SEGMENT_STRIDE,
  validateChunk,
  type ChunkData,
} from '../render/descriptors.js';
import { fitsVolumeCoordinate, fitsWorldOrigin } from '../render/limits.js';
import type { OwnedWebGL2Backend } from '../render/webgl2.js';
import type { CameraView } from '../viewport/camera.js';
import type { ViewMode } from '../viewport/geometry.js';
import { placementRequest, resolveAssemblyRender } from '../world/compile.js';
import type { CompiledWorldPack } from '../world/types.js';
import {
  countDecorations,
  countGuides,
  createDecorationBuilder,
  createGroundBuilder,
  groundTileStep,
  rootFrames,
  type GroundFrameSource,
} from './ground.js';
import {
  encode,
  makePage,
  PORTS_PER_PAGE,
  VOLUME_ROWS_PER_BATCH,
  volumeFor,
  type AssemblyRender,
  type Representation,
} from './instances.js';
import {
  createLodPages,
  EMPTY_DETAIL,
  type DetailPage,
  type GroundPage,
  type LazyGraphPages,
  type LazyGroundPrice,
} from './lod-pages.js';
import {
  checkLodBudget,
  preparedPackResources,
  type OverviewBinding,
  type ProgressiveSceneBinding,
} from './scene.js';
import { OPEN_PITCH } from './selector.js';
import { createLazySummaryPages } from './summary-pages.js';
import { intersects } from './visibility.js';

const INSTANCE_PAGE_SIZE = 64;
const DETAIL_PLAN = 1;
const DETAIL_COARSE = 2;
const DETAIL_FULL = 4;
const DETAIL_DECOR = 8;
const EMPTY_ACCENTS: ReadonlyMap<string, string> = new Map();

type Registrations = Map<string, ChunkData>;

type CandidateBackend = Pick<
  OwnedWebGL2Backend,
  'batchSceneChunks' | 'installSceneChunk' | 'setChunk' | 'state'
>;

export interface PrewarmView {
  readonly camera: CameraView;
  readonly pitchCss: number;
}

interface LazyDetailPageSpec {
  readonly chunkIndex: number;
  readonly ordinals: Uint32Array;
  readonly first: number;
  readonly end: number;
  readonly portCount: number;
  readonly maxHeightZ: number;
  readonly page: DetailPage;
  builtMask: number;
  fullVolumeCount: number | undefined;
  decorCount: number | undefined;
}

/**
 * Progressive graph scene preparation with lazy on-demand WebGL2 uploads.
 * Only stages and uploads the root region (and for complete deliveries, the visible
 * initial summary frontier) for the active viewMode before painting; child ground,
 * hairline guides, offscreen/deep summary regions, alternate viewMode chunks,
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
  prewarmView?: PrewarmView,
  isDisposed?: () => boolean,
  signal?: AbortSignal,
): Generator<void | Wait, OverviewBinding | ProgressiveSceneBinding> {
  const budget = lod.maxInstances;
  checkLodBudget(budget);
  const accents = containerAccents ?? EMPTY_ACCENTS;
  if (delivery.phase === 'complete') {
    check(validated !== undefined, 'Missing validated graph targets');
    let checked = 0;
    for (const id of accents.keys()) {
      const slot = validated.slots.get(id);
      check(slot !== undefined && slot < validated.containerCount, 'Invalid container accent');
      if (++checked % 4096 === 0) {
        yield;
      }
    }
  }
  const { templates, atlas } = preparedPackResources(world, true);
  const staged: Registrations = new Map();
  let stagedInstances = 0;
  const installedIds = new Set<string>();
  let released = false;
  const dead = () => released || Boolean(isDisposed?.());
  const stopped = () => dead() || Boolean(signal?.aborted);

  function buildChunkData(chunk: RenderChunk): ChunkData {
    checkRevision(chunk.geometryRevision);
    // Engine-generated progressive volume chunks carry precomputed local bounds.
    const volumes = chunk.volumes;
    if (
      volumes !== undefined &&
      volumes.length > 0 &&
      chunk.ground === undefined &&
      chunk.polylines === undefined &&
      volumes.every((v) => v.bounds !== undefined)
    ) {
      check(
        fitsWorldOrigin(chunk.originU) && fitsWorldOrigin(chunk.originV),
        'Invalid chunk origin',
      );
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
        check(
          fitsVolumeCoordinate(b.minU) &&
            fitsVolumeCoordinate(b.minV) &&
            fitsVolumeCoordinate(b.minZ) &&
            fitsVolumeCoordinate(b.maxU) &&
            fitsVolumeCoordinate(b.maxV) &&
            fitsVolumeCoordinate(b.maxHeightZ) &&
            b.minU <= b.maxU &&
            b.minV <= b.maxV &&
            b.minZ <= b.maxHeightZ,
          'Invalid chunk volume bounds',
        );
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

  function chunkInstanceCount(chunk: RenderChunk): number {
    let total = 0;
    if (chunk.ground) {
      for (const batch of chunk.ground) {
        total += batch.rectangles.length / 4;
      }
    }
    if (chunk.polylines) {
      for (const batch of chunk.polylines) {
        total += batch.segments.length / SEGMENT_STRIDE;
      }
    }
    if (chunk.volumes) {
      for (const batch of chunk.volumes) {
        total += batch.geometry.length / INSTANCE_STRIDE;
      }
    }
    return total;
  }

  function stageRegister(id: string, chunk: RenderChunk): void {
    const data = buildChunkData(chunk);
    stagedInstances += chunkInstanceCount(chunk);
    staged.set(id, data);
  }

  function installLive(id: string, chunk: RenderChunk, overlay?: RenderOverlay): void {
    if (dead() || installedIds.has(id)) {
      return;
    }
    const data = buildChunkData(chunk);
    if (overlay) {
      checkRevision(overlay.revision);
    }
    installedIds.add(id);
    backend.installSceneChunk(id, data, overlay);
    if (dead()) {
      if (!isDisposed?.()) {
        backend.setChunk(id, null);
      }
      installedIds.delete(id);
    }
  }

  function release(target: Pick<RenderBackend, 'setChunk'>): void {
    released = true;
    for (const id of installedIds) {
      target.setChunk(id, null);
    }
    installedIds.clear();
  }

  const prepareGround = createGroundBuilder(world);
  // After upload only the exact price is needed for subsequent frames.
  const grids = new Map<string, GroundFrameSource | number>();

  function priceGrid(id: string): number {
    const grid = grids.get(id) ?? 0;
    return typeof grid === 'number' ? grid : countGuides(grid);
  }

  function ensureGrid(id: string): void {
    const grid = grids.get(id);
    if (grid && typeof grid !== 'number') {
      const guides = prepareGround.guides(grid);
      check(guides !== null, 'Expected nonempty graph guides');
      installLive(id, guides);
      grids.set(id, chunkInstanceCount(guides));
    }
  }

  const model: SummaryTree =
    delivery.phase === 'overview'
      ? {
          regions: [delivery.root],
          root: 0,
          regionByFragment: new Int32Array(1),
          regionByRank: new Int32Array(delivery.root.peak ? 1 : 0),
        }
      : delivery.model;

  const completeSnapshot: SceneSnapshot | undefined =
    delivery.phase === 'complete' ? delivery.snapshot : undefined;

  function resolvePeak(peak: SummaryPeak): AssemblyRender {
    const record =
      delivery.phase === 'overview'
        ? delivery.peak!
        : peak.rank < completeSnapshot!.nodes.length
          ? completeSnapshot!.nodes[peak.rank]!
          : completeSnapshot!.landmarks[peak.rank - completeSnapshot!.nodes.length]!;
    const request = placementRequest(
      peak.landmarkKind,
      [peak.spanU, peak.spanV],
      peak.heightEnvelope,
      record.attributes,
      accents.get(record.containerId),
    );
    return resolveAssemblyRender(world, request);
  }

  const overviewIndex = delivery.overviewIndex;
  const revision = 0;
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
  const groundTiles: (GroundPage | undefined)[][] = [];
  const groundPrices: LazyGroundPrice[][] = [];
  const detailSpecs: LazyDetailPageSpec[][] = [];
  const prepareDecorations = completeSnapshot ? createDecorationBuilder(world) : undefined;
  const contactRadius = world.fieldStyle({ mode: 'isometric' }).contact.radiusWorld;
  const fallbackMaterial = world.atlas.materials[0]!.id;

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
    const f = region.fragment;
    const { stepU, stepV } = groundTileStep(f.spanU, f.spanV);
    const minU = f.u;
    const minV = f.v;
    const maxU = minU + f.spanU;
    const maxV = minV + f.spanV;
    for (let v = minV; v < maxV; v += stepV) {
      const cMaxV = Math.min(maxV, v + stepV);
      for (let u = minU; u < maxU; u += stepU) {
        const cMaxU = Math.min(maxU, u + stepU);
        const edges =
          (v === minV ? 1 : 0) +
          (cMaxU === maxU ? 1 : 0) +
          (cMaxV === maxV ? 1 : 0) +
          (u === minU ? 1 : 0);
        list.push({
          bounds: { minU: u, minV: v, minZ: 0, maxU: cMaxU, maxV: cMaxV, maxHeightZ: 0 },
          count: 1 + edges,
          perimeter: edges,
        });
      }
    }
    return list;
  }

  function buildGroundTile(
    part: number,
    tileIndex: number,
    chunk: GroundFrameSource['chunk'],
    emit: (id: string, page: RenderChunk) => void,
  ): GroundPage {
    const id = namespace + ':p' + part + ':g' + tileIndex;
    const groundSource: GroundFrameSource = { root: model.regions[part]!.fragment, chunk };
    const page = prepareGround(groundSource, false);
    const gridId = prepareGround.hasHairline ? id + ':grid' : undefined;
    if (gridId) {
      grids.set(gridId, groundSource);
    }
    emit(id, page);
    return {
      id,
      bounds: chunk.bounds,
      grid: gridId,
      originU: chunk.origin[0]!,
      originV: chunk.origin[1]!,
      perimeter: page.polylines![0]?.segments,
    };
  }

  function getGroundTile(part: number, tileIndex: number): GroundPage | undefined {
    return groundTiles[part]?.[tileIndex];
  }

  function materializeGroundTile(
    part: number,
    tileIndex: number,
    emit: (id: string, page: RenderChunk) => void,
  ): GroundPage {
    const prices = priceGround(part);
    const tiles = (groundTiles[part] ??= new Array<GroundPage | undefined>(prices.length));
    const { bounds } = prices[tileIndex]!;
    const chunk = {
      origin: new Float64Array([bounds.minU, bounds.minV, 0]),
      bounds,
      geometryRevision: revision,
    };
    const tile = buildGroundTile(part, tileIndex, chunk, emit);
    tiles[tileIndex] = tile;
    return tile;
  }

  function ensureGroundTile(part: number, tileIndex: number): GroundPage {
    return getGroundTile(part, tileIndex) ?? materializeGroundTile(part, tileIndex, installLive);
  }

  function stageGroundTile(part: number, tileIndex: number): void {
    materializeGroundTile(part, tileIndex, stageRegister);
  }

  function initDetailSpecs(part: number): LazyDetailPageSpec[] {
    const existing = detailSpecs[part];
    if (existing) {
      return existing;
    }
    const snap = completeSnapshot!;
    const { entityChunks, entityRows } = validated!;
    const region = model.regions[part]!;
    const nodeCount = snap.nodes.length;
    // Group region.rows by spatial chunk while keeping deterministic source order per chunk.
    const byChunk = new Map<number, number[]>();
    for (let i = 0; i < region.rows.length; i++) {
      const rank = region.rows[i]!;
      const ci = entityChunks[rank]!;
      let list = byChunk.get(ci);
      if (!list) {
        list = [];
        byChunk.set(ci, list);
      }
      list.push(rank);
    }
    const specs: LazyDetailPageSpec[] = [];
    for (const [ci, ranks] of byChunk) {
      const chunk = snap.chunks[ci]!;
      const chunkNodeCount = chunk.nodes.entityIndex.length;
      const ordinals = new Uint32Array(ranks.length);
      for (let i = 0; i < ranks.length; i++) {
        const rank = ranks[i]!;
        const row = entityRows[rank]!;
        ordinals[i] = rank < nodeCount ? row : chunkNodeCount + row;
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
          // A port can round down to the Float32 envelope. Bound that half-ULP
          // without reading any port coordinates on an offscreen page.
          const top = count
            ? Math.min(chunk.bounds.maxHeightZ, env + Math.max(env * 2 ** -24, 2 ** -150))
            : env;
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
          full: { volume: prefix + ':full:' + start, decor },
        };
        lodBuilder.addTerminal(part, page);
        specs.push({
          chunkIndex: ci,
          ordinals,
          first: start,
          end,
          portCount,
          maxHeightZ,
          page,
          builtMask: 0,
          fullVolumeCount: undefined,
          decorCount: undefined,
        });
        start = end;
      }
    }
    detailSpecs[part] = specs;
    return specs;
  }

  function resolveRecipe(snap: SceneSnapshot, chunk: Chunk, ordinal: number): AssemblyRender {
    const nodeCount = chunk.nodes.entityIndex.length;
    const isNode = ordinal < nodeCount;
    const kind = isNode ? 'nodes' : 'landmarks';
    const row = isNode ? ordinal : ordinal - nodeCount;
    const cols = chunk[kind];
    const index = cols.entityIndex[row]!;
    const record = snap[kind][index]!;
    const request = placementRequest(
      isNode ? undefined : snap.landmarks[index]!.kind,
      [cols.spanU[row]!, cols.spanV[row]!],
      cols.heightEnvelope[row]!,
      record.attributes,
      accents.get(record.containerId),
    );
    return resolveAssemblyRender(world, request);
  }

  function fullRows(recipe: AssemblyRender): number {
    return recipe.height === 0 ? 1 : recipe.boxes.length;
  }

  function volumeCount(spec: LazyDetailPageSpec, full: boolean): number {
    if (!full) {
      return spec.end - spec.first;
    }
    if (spec.fullVolumeCount === undefined) {
      const snap = completeSnapshot!;
      const chunk = snap.chunks[spec.chunkIndex]!;
      let rows = 0;
      for (let i = spec.first; i < spec.end; i++) {
        rows += fullRows(resolveRecipe(snap, chunk, spec.ordinals[i]!));
        if (dead()) {
          return 0;
        }
      }
      spec.fullVolumeCount = rows;
    }
    return spec.fullVolumeCount;
  }

  function priceDetailPage(
    part: number,
    pageIndex: number,
    mode: ViewMode,
    level: number,
    needVolume: boolean,
    needDecor: boolean,
  ): number {
    if (dead()) {
      return 0;
    }
    const spec = initDetailSpecs(part)[pageIndex]!;
    const rows = needVolume ? volumeCount(spec, mode !== 'plan' && level === FULL) : 0;
    if (!needDecor || dead()) {
      return rows;
    }
    if (spec.decorCount === undefined) {
      const snap = completeSnapshot!;
      spec.decorCount = spec.portCount
        ? countDecorations(
            snap,
            snap.chunks[spec.chunkIndex]!,
            spec.first,
            spec.end,
            spec.ordinals,
            contactRadius,
          )
        : (spec.end - spec.first) * 4;
    }
    return rows + spec.decorCount;
  }

  function ensureDetailPage(
    part: number,
    pageIndex: number,
    mode: ViewMode,
    level: number,
    needVolume: boolean,
    needDecor: boolean,
  ): void {
    if (dead()) {
      return;
    }
    const spec = initDetailSpecs(part)[pageIndex]!;
    const repBit = mode === 'plan' ? DETAIL_PLAN : level === FULL ? DETAIL_FULL : DETAIL_COARSE;
    const missing = ((needVolume ? repBit : 0) | (needDecor ? DETAIL_DECOR : 0)) & ~spec.builtMask;
    if (!missing) {
      return;
    }
    const snap = completeSnapshot!;
    const chunk = snap.chunks[spec.chunkIndex]!;
    const originU = chunk.origin[0]!;
    const originV = chunk.origin[1]!;
    if (missing & repBit) {
      const rep: Representation = mode === 'plan' ? 'plan' : level === FULL ? 'full' : 'coarse';
      const id = rep === 'full' ? spec.page.full!.volume : spec.page[rep];
      const count = volumeCount(spec, rep === 'full');
      if (dead()) {
        return;
      }
      const page = makePage(id, count, fallbackMaterial);
      const nodeCount = chunk.nodes.entityIndex.length;
      let offset = 0;
      for (let i = spec.first; i < spec.end; i++) {
        const ordinal = spec.ordinals[i]!;
        const cols = ordinal < nodeCount ? chunk.nodes : chunk.landmarks;
        const row = ordinal < nodeCount ? ordinal : ordinal - nodeCount;
        const recipe = resolveRecipe(snap, chunk, ordinal);
        if (dead()) {
          return;
        }
        encode(page, offset, rep, cols.u[row]!, cols.v[row]!, cols.baseZ[row]!, recipe);
        offset += rep === 'full' ? fullRows(recipe) : 1;
      }
      const volBounds = { ...chunk.bounds, minZ: 0, maxHeightZ: spec.maxHeightZ };
      installLive(id, {
        originU,
        originV,
        geometryRevision: 0,
        volumes: [volumeFor(volBounds, originU, originV, page, rep === 'plan')],
      });
    }
    if (missing & DETAIL_DECOR && !dead()) {
      const { decor } = spec.page.full!;
      const parts = typeof decor === 'string' ? 1 : decor.length;
      for (let i = 0; i < parts; i++) {
        if (dead()) {
          return;
        }
        installLive(
          typeof decor === 'string' ? decor : decor[i]!,
          { originU, originV, geometryRevision: 0 },
          prepareDecorations!(
            snap,
            chunk,
            spec.first,
            spec.end,
            undefined,
            spec.ordinals,
            i * PORTS_PER_PAGE,
          ),
        );
      }
    }
    spec.builtMask |= missing;
  }

  const lazy: LazyGraphPages = {
    priceGround,
    getGroundTile,
    ensureGroundTile,
    priceGrid,
    ensureGrid,
    priceSummaryBlocks: (part, mode) => lazySummary.priceBlocks(part, mode),
    ensureSilhouette(part) {
      if (!dead()) {
        lazySummary.ensureSilhouette(part);
      }
    },
    ensureSummaryBlocks: (part, mode) => lazySummary.ensureBlocks(part, mode),
    detailPages(part) {
      if (dead()) {
        return EMPTY_DETAIL;
      }
      if (completeSnapshot) {
        initDetailSpecs(part);
      }
      return lodBuilder.detail[part] ?? EMPTY_DETAIL;
    },
    priceDetailPage,
    ensureDetailPage,
  };

  const lodBuilder = createLodPages(budget, stageRegister, lazy);

  // Stage ONLY root ground (without guides) + root summary for the active initialMode.
  const rootFragment = model.regions[model.root]!.fragment;
  let rootTileIndex = 0;
  for (const chunk of rootFrames(rootFragment, revision)) {
    const page = buildGroundTile(model.root, rootTileIndex++, chunk, stageRegister);
    lodBuilder.addGroundPage(model.root, page);
    if (rootTileIndex % 16 === 0) {
      yield;
    }
  }
  yield* lazySummary.stageRegion(model.root, initialMode);

  // For complete deliveries with a known viewport, cooperatively pre-stage the
  // visible summary frontier that will be drawn on the first ready frame so handoff
  // does not stall requestAnimationFrame with synchronous uploads.
  if (!stopped() && delivery.phase === 'complete' && prewarmView && prewarmView.pitchCss > 0) {
    const PREWARM_CAP = 16_000;
    const MAX_REJECTED = 64;
    const { camera: viewCamera, pitchCss } = prewarmView;
    const willOpen = (part: number): boolean => {
      const region = model.regions[part]!;
      return region.children.length > 0 && region.extent * pitchCss >= OPEN_PITCH;
    };
    const stack: number[] = [];
    if (willOpen(model.root)) {
      for (const childIndex of model.regions[model.root]!.children) {
        if (intersects(viewCamera, model.regions[childIndex]!.bounds, 0)) {
          stack.push(childIndex);
        }
      }
    }
    const visibleTiles: number[] = [];
    let stagedTiles = 0;
    let visited = 0;
    let rejected = 0;
    while (
      !stopped() &&
      stack.length > 0 &&
      staged.size < PREWARM_CAP &&
      stagedInstances < budget
    ) {
      if (visited && visited % 16 === 0) {
        yield;
      }
      visited++;
      const part = stack.pop()!;
      const region = model.regions[part]!;
      if (region.kind === 'primary') {
        const prices = priceGround(part);
        visibleTiles.length = 0;
        let estimatedGround = 0;
        for (let i = 0; i < prices.length; i++) {
          const tile = prices[i]!;
          if (intersects(viewCamera, tile.bounds, 0)) {
            visibleTiles.push(i);
            estimatedGround += tile.count;
          }
        }
        if (
          staged.size + visibleTiles.length > PREWARM_CAP ||
          stagedInstances + estimatedGround > budget
        ) {
          if (++rejected >= MAX_REJECTED) {
            break;
          }
          continue;
        }
        rejected = 0;
        for (const index of visibleTiles) {
          stageGroundTile(part, index);
          if (++stagedTiles % 16 === 0) {
            yield;
          }
        }
        if (staged.size >= PREWARM_CAP || stagedInstances >= budget) {
          break;
        }
      }
      if (willOpen(part)) {
        // Warm summary tile pricing for opened intermediate regions so Frame 2 selector
        // does not compute partitionRegionTiles + countBlockInstances inside rAF.
        lazySummary.priceBlocks(part, initialMode);
        for (const childIndex of region.children) {
          if (intersects(viewCamera, model.regions[childIndex]!.bounds, 0)) {
            stack.push(childIndex);
          }
        }
      } else {
        const blockTiles = lazySummary.priceBlocks(part, initialMode);
        const peakPages = region.peak ? 1 : 0;
        let estimatedSummary = peakPages;
        for (const tile of blockTiles) {
          estimatedSummary += tile.count;
        }
        if (
          staged.size + blockTiles.length + peakPages > PREWARM_CAP ||
          stagedInstances + estimatedSummary > budget
        ) {
          if (++rejected >= MAX_REJECTED) {
            break;
          }
          continue;
        }
        rejected = 0;
        yield* lazySummary.stageRegion(part, initialMode);
      }
    }
  }

  const lodPages = lodBuilder.finish(lazySummary.summary);
  const binding: OverviewBinding | ProgressiveSceneBinding =
    delivery.phase === 'overview'
      ? {
          kind: 'overview',
          storage: 'snapshot',
          snapshot: undefined,
          index: undefined,
          world,
          bounds: delivery.root.bounds,
          overview: lazySummary.summary.overview,
          lod: lodPages,
          release,
        }
      : {
          kind: 'graph',
          storage: 'snapshot',
          snapshot: delivery.snapshot,
          world,
          index: delivery.index,
          lod: lodPages,
          overview: lazySummary.summary.overview,
          bounds: delivery.model.regions[delivery.model.root]!.bounds,
          release,
        };

  // Upload staged root/frontier pages in sliced batches; unwind on cancellation or backend failure.
  const entries = staged.entries();
  let next = entries.next();
  let published = false;
  try {
    while (!next.done) {
      if (stopped()) {
        return binding;
      }
      const wait = beforeBatch?.();
      if (wait) {
        yield wait;
        continue;
      }
      if (stopped()) {
        return binding;
      }
      backend.batchSceneChunks(() => {
        let remainingRows = VOLUME_ROWS_PER_BATCH;
        for (let i = 0; i < 48 && !next.done; i++) {
          const [id, chunk] = next.value;
          if (chunk.source.volumes) {
            for (const batch of chunk.source.volumes) {
              remainingRows -= batch.geometry.length / INSTANCE_STRIDE;
            }
          }
          if (i > 0 && remainingRows < 0) {
            break;
          }
          installedIds.add(id);
          backend.installSceneChunk(id, chunk);
          next = entries.next();
          if (
            remainingRows <= 0 ||
            stopped() ||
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
    if (stopped()) {
      return binding;
    }
    staged.clear();
    published = true;
    return binding;
  } finally {
    if (!published) {
      released = true;
      if (
        installedIds.size &&
        !isDisposed?.() &&
        backend.state !== 'failed' &&
        backend.state !== 'disposed'
      ) {
        backend.batchSceneChunks(() => release(backend));
      }
    }
  }
}
