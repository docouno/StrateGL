import { check } from '../guards.js';
import { FULL } from '../layout/detail.js';
import type { Bounds, PackedFragment, SceneSnapshot } from '../layout/snapshot.js';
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
import { fitsVolumeCoordinate, fitsVolumeExtent, fitsWorldOrigin } from '../render/limits.js';
import type { OwnedWebGL2Backend } from '../render/webgl2.js';
import type { CameraView } from '../viewport/camera.js';
import type { ViewMode } from '../viewport/geometry.js';
import { placementRequest, resolveAssemblyRender } from '../world/compile.js';
import type { CompiledWorldPack } from '../world/types.js';
import {
  createDecorationBuilder,
  createGroundBuilder,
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
  type DetailPage,
  type LazyDetailPrice,
  type LazyGraphPages,
  type LazyGroundPrice,
} from './lod-pages.js';
import {
  checkLodBudget,
  copyContainerAccents,
  preparedPackResources,
  validateContainerAccents,
  type OverviewBinding,
  type ProgressiveSceneBinding,
} from './scene.js';
import { OPEN_PITCH } from './selector.js';
import { GRAPH_ROOT_PAGE_SIZE } from './summary-blocks.js';
import { createLazySummaryPages } from './summary-pages.js';
import { intersects } from './visibility.js';

const OVERLAY_SEGMENTS_PER_BATCH = 8_192;
const INSTANCE_PAGE_SIZE = 64;
const DETAIL_PLAN = 1;
const DETAIL_COARSE = 2;
const DETAIL_FULL = 4;
const DETAIL_DECOR = 8;

type Registrations = Map<string, { chunk: ChunkData; overlay?: RenderOverlay }>;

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
  readonly portTops: Float64Array;
  readonly first: number;
  readonly end: number;
  readonly portCount: number;
  readonly maxHeightZ: number;
  readonly page: DetailPage;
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
): Generator<void | Wait, OverviewBinding | ProgressiveSceneBinding> {
  const budget = lod.maxInstances;
  checkLodBudget(budget);
  const accents = copyContainerAccents(containerAccents);
  const { templates, atlas } = preparedPackResources(world, true);
  const staged: Registrations = new Map();
  let stagedInstances = 0;
  const installedIds = new Set<string>();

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
            fitsVolumeExtent(b.minZ) &&
            fitsVolumeCoordinate(b.maxU) &&
            fitsVolumeCoordinate(b.maxV) &&
            fitsVolumeExtent(b.maxHeightZ) &&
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

  function chunkInstanceCount(chunk: RenderChunk, overlay?: RenderOverlay): number {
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
    if (overlay) {
      for (const batch of overlay.polylines) {
        total += batch.segments.length / SEGMENT_STRIDE;
      }
    }
    return total;
  }

  function stageRegister(id: string, chunk: RenderChunk, overlay?: RenderOverlay): void {
    const data = buildChunkData(chunk);
    stagedInstances += chunkInstanceCount(chunk, overlay);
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
  const pendingGuides = new Map<string, GroundFrameSource>();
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

  const model: SummaryTree =
    delivery.phase === 'overview'
      ? {
          regions: [delivery.root],
          root: 0,
          regionByFragment: new Int32Array(1),
          regionByRank: new Int32Array(delivery.root.peak ? 1 : 0),
        }
      : delivery.model;

  if (delivery.phase === 'complete' && accents.size) {
    validateContainerAccents(accents, delivery.snapshot.containers, validated);
  }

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
  const groundBuilt = new Uint8Array(model.regions.length);
  const groundPrices = new Array<LazyGroundPrice[] | undefined>(model.regions.length);
  const detailMask = new Uint8Array(model.regions.length);
  const detailSpecs = new Array<LazyDetailPageSpec[] | undefined>(model.regions.length);
  const detailPrices = new Array<
    | [
        readonly LazyDetailPrice[] | undefined,
        readonly LazyDetailPrice[] | undefined,
        readonly LazyDetailPrice[] | undefined,
      ]
    | undefined
  >(model.regions.length);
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
    const side = GRAPH_ROOT_PAGE_SIZE;
    const minU = f.u;
    const minV = f.v;
    const maxU = minU + f.spanU;
    const maxV = minV + f.spanV;
    for (let v = minV; v < maxV; v += side) {
      const cMaxV = Math.min(maxV, v + side);
      for (let u = minU; u < maxU; u += side) {
        const cMaxU = Math.min(maxU, u + side);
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

  function addPrimaryGroundTile(
    part: number,
    tileIndex: number,
    fragment: PackedFragment,
    chunk: { origin: Float64Array<ArrayBuffer>; bounds: Bounds; geometryRevision: number },
    emit: (id: string, page: RenderChunk) => void,
  ): void {
    const id = namespace + ':p' + part + ':g' + tileIndex;
    const groundSource: GroundFrameSource = { root: fragment, chunk };
    const page = prepareGround(groundSource, false);
    const gridId = prepareGround.hasHairline ? id + ':grid' : undefined;
    if (gridId) {
      pendingGuides.set(gridId, groundSource);
    }
    const polylines = page.polylines!;
    lodBuilder.addGroundPage(part, {
      id,
      bounds: chunk.bounds,
      grid: gridId,
      originU: chunk.origin[0]!,
      originV: chunk.origin[1]!,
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
    const f = completeSnapshot.fragments[region.fragmentIndex]!;
    let tileIndex = 0;
    for (const chunk of rootFrames(f, revision)) {
      addPrimaryGroundTile(part, tileIndex++, f, chunk, installLive);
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
    const f = completeSnapshot.fragments[region.fragmentIndex]!;
    let tileIndex = 0;
    for (const chunk of rootFrames(f, revision)) {
      addPrimaryGroundTile(part, tileIndex++, f, chunk, stageRegister);
      if (++stagedTiles % 16 === 0) {
        yield;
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
          full: { volume: prefix + ':full:' + start, decor },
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
          fullVolumeCount: undefined,
          decorCount: undefined,
        });
        start = end;
      }
    }
    detailSpecs[part] = specs;
    return specs;
  }

  function priceDetail(part: number, mode: ViewMode, level: number): readonly LazyDetailPrice[] {
    if (!completeSnapshot) {
      return [];
    }
    const cacheSlot = level === FULL ? (mode === 'plan' ? 1 : 2) : 0;
    let partCache = detailPrices[part];
    const cached = partCache?.[cacheSlot];
    if (cached !== undefined) {
      return cached;
    }
    const specs = initDetailSpecs(part);
    const snap = completeSnapshot;
    const isFull = level === FULL;
    const needFullVolumes = isFull && mode !== 'plan';
    const priced = new Array<LazyDetailPrice>(specs.length);
    for (let s = 0; s < specs.length; s++) {
      const spec = specs[s]!;
      const count = spec.end - spec.first;
      let volumeCount = count;
      if (needFullVolumes) {
        if (spec.fullVolumeCount === undefined) {
          const chunk = snap.chunks[spec.chunkIndex]!;
          const chunkNodeCount = chunk.nodes.entityIndex.length;
          let rows = 0;
          for (let i = 0; i < count; i++) {
            const ordinal = spec.ordinals[spec.first + i]!;
            const isNode = ordinal < chunkNodeCount;
            const kind = isNode ? 'nodes' : 'landmarks';
            const row = isNode ? ordinal : ordinal - chunkNodeCount;
            const cols = chunk[kind];
            const entityIdx = cols.entityIndex[row]!;
            const record = snap[kind][entityIdx]!;
            const request = placementRequest(
              isNode ? undefined : snap.landmarks[entityIdx]!.kind,
              [cols.spanU[row]!, cols.spanV[row]!],
              cols.heightEnvelope[row]!,
              record.attributes,
              accents.get(record.containerId),
            );
            const recipe = resolveAssemblyRender(world, request);
            rows += recipe.height === 0 ? 1 : recipe.boxes.length;
          }
          spec.fullVolumeCount = rows;
        }
        volumeCount = spec.fullVolumeCount;
      }
      let decorCount = 0;
      if (isFull) {
        if (spec.decorCount === undefined) {
          if (spec.portCount === 0) {
            spec.decorCount = count * 4;
          } else {
            const chunk = snap.chunks[spec.chunkIndex]!;
            const { decor } = spec.page.full!;
            const parts = typeof decor === 'string' ? 1 : decor.length;
            let segments = 0;
            for (let i = 0; i < parts; i++) {
              const overlay = prepareDecorations!(
                snap,
                chunk,
                spec.first,
                spec.end,
                spec.portTops,
                spec.ordinals,
                i * PORTS_PER_PAGE,
              );
              for (const line of overlay.polylines) {
                segments += line.segments.length / SEGMENT_STRIDE;
              }
            }
            spec.decorCount = segments;
          }
        }
        decorCount = spec.decorCount;
      }
      priced[s] = { bounds: spec.page.bounds, volumeCount, decorCount };
    }
    if (!partCache) {
      partCache = [undefined, undefined, undefined];
      detailPrices[part] = partCache;
    }
    partCache[cacheSlot] = priced;
    return priced;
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
          const request = placementRequest(
            isNode ? undefined : snap.landmarks[entityIdx]!.kind,
            [cols.spanU[row]!, cols.spanV[row]!],
            cols.heightEnvelope[row]!,
            record.attributes,
            accents.get(record.containerId),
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
        if (rep === 'full') {
          spec.fullVolumeCount = totalRows;
        }
        const id = rep === 'full' ? spec.page.full!.volume : spec.page[rep];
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
        const { decor } = spec.page.full!;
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
    priceDetail,
    ensureDetail,
  };

  const lodBuilder = createLodPages(model, budget, stageRegister, lazy);

  // Stage ONLY root ground (without guides) + root summary for the active initialMode.
  const rootFragment = model.regions[model.root]!.fragment;
  let rootTileIndex = 0;
  for (const chunk of rootFrames(rootFragment, revision)) {
    addPrimaryGroundTile(model.root, rootTileIndex++, rootFragment, chunk, stageRegister);
    if (rootTileIndex % 16 === 0) {
      yield;
    }
  }
  groundBuilt[model.root] = 1;
  yield* lazySummary.stageRegion(model.root, initialMode);

  // For complete deliveries with a known viewport, cooperatively pre-stage the
  // visible summary frontier that will be drawn on the first ready frame so handoff
  // does not stall requestAnimationFrame with synchronous uploads.
  if (delivery.phase === 'complete' && prewarmView && prewarmView.pitchCss > 0) {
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
    let stagedTiles = 0;
    let visited = 0;
    let rejected = 0;
    while (stack.length > 0 && staged.size < PREWARM_CAP && stagedInstances < budget) {
      if (visited && visited % 16 === 0) {
        yield;
      }
      visited++;
      const part = stack.pop()!;
      const region = model.regions[part]!;
      if (region.kind === 'primary') {
        const groundTiles = priceGround(part);
        let estimatedGround = 0;
        for (const tile of groundTiles) {
          estimatedGround += tile.count;
        }
        if (
          staged.size + groundTiles.length > PREWARM_CAP ||
          stagedInstances + estimatedGround > budget
        ) {
          if (++rejected >= MAX_REJECTED) {
            break;
          }
          continue;
        }
        rejected = 0;
        stagedTiles = yield* stageChildGround(part, stagedTiles);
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
          accents,
          bounds: delivery.root.bounds,
          overview: lazySummary.summary.overview,
          lod: lodPages,
          release,
        }
      : {
          kind: 'graph',
          storage: 'snapshot',
          snapshot: delivery.snapshot,
          targets: validated,
          world,
          index: delivery.index,
          lod: lodPages,
          overview: lazySummary.summary.overview,
          bounds: delivery.model.regions[delivery.model.root]!.bounds,
          accents,
          release,
        };

  // Upload staged root/frontier pages in sliced batches; unwind on cancellation or backend failure.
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
    if (
      !published &&
      !isDisposed?.() &&
      backend.state !== 'failed' &&
      backend.state !== 'disposed'
    ) {
      backend.batchSceneChunks(() => {
        for (const id of installedIds) {
          backend.setChunk(id, null);
        }
        installedIds.clear();
      });
    }
  }
}
