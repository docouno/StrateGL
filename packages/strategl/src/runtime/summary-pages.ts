import type { PressGeometry } from '../interaction/pick.js';
import type { Point } from '../layout/model.js';
import {
  buildOverviewIndex,
  buildPlacementOverview,
  type OverviewIndex,
} from '../layout/overview-index.js';
import { sameBounds, type Bounds } from '../layout/snapshot.js';
import { drain } from '../layout/steps.js';
import type {
  SummaryModel,
  SummaryMove,
  SummaryPeak,
  SummaryRegion,
  SummaryTree,
} from '../layout/summary.js';
import type { RenderChunk } from '../render/backend.js';
import type { ViewMode } from '../viewport/geometry.js';
import { coarseSilhouette, resolveAssemblyRender } from '../world/compile.js';
import type { AssemblySilhouette, CompiledWorldPack } from '../world/types.js';
import {
  diffPage,
  encode,
  makePage,
  volumeFor,
  type AssemblyRender,
  type InstanceEdit,
  type ObjectEntry,
  type Page,
} from './instances.js';
import type { PyramidView } from './pyramid-view.js';
import {
  buildLazyBlockChunk,
  countBlockInstances,
  partitionRegionTiles,
  prepareBlocks,
  type BlockPage,
} from './summary-blocks.js';

export { summaryTemplates } from './summary-blocks.js';

export interface Overview<T extends SummaryTree = SummaryTree> {
  readonly model: T;
  readonly index: OverviewIndex;
  readonly sections?: readonly OverviewIndex[];
  readonly silhouettes: readonly (AssemblySilhouette | null)[];
}

interface PeakPages {
  readonly origin: Point;
  readonly plan: Page;
  readonly isometric: Page;
}

function peakPages(
  prefix: string,
  origin: Point,
  peak: SummaryPeak,
  data: AssemblyRender,
): PeakPages {
  const u = peak.u - origin.u;
  const v = peak.v - origin.v;
  const plan = makePage(prefix + ':plan', 1, data.flatPart.material);
  const isometric = makePage(prefix + ':coarse', 1, data.flatPart.material);
  encode(plan, 0, 'plan', u, v, 0, data);
  encode(isometric, 0, 'coarse', u, v, 0, data);
  return { origin, plan, isometric };
}

// A patch can promote any member. Cell heights cover all candidates
// and exclude the ports included in the region's visibility bounds.
function promotionBounds(region: SummaryRegion): Bounds {
  let maxHeightZ = 0;
  for (const cell of region.cells) {
    maxHeightZ = Math.max(maxHeightZ, cell.bounds.maxHeightZ);
  }
  return { ...region.bounds, maxHeightZ };
}

export interface SummaryPageChange {
  readonly regionIndex: number;
  readonly leaderChange?: readonly [string, string];
}

export interface SummaryPages<T extends SummaryTree = SummaryTree> {
  readonly overview: Overview<T>;
  readonly blocks: readonly (readonly BlockPage[] | undefined)[];
  peakPage(region: number, mode: ViewMode): string;
}

export interface EditableSummaryPages extends SummaryPages<SummaryModel> {
  prepareMove(
    move: SummaryMove,
    stage: (id: string, chunk: RenderChunk) => void,
    release: (id: string) => void,
  ): () => void;
  prepareEdit(
    id: string,
    region: number,
    resolved: AssemblyRender,
    updates: InstanceEdit[],
  ): {
    changes: readonly SummaryPageChange[];
    commit(press?: PressGeometry): void;
  };
}

// Equal counts cease to imply equal membership as soon as a sibling receives
// its first node. Only coincident unary regions keep sharing after a move.
function placementOwners(regions: readonly SummaryRegion[]): Int32Array {
  const owners = new Int32Array(regions.length);
  for (const [i, { parent, cells, bounds }] of regions.entries()) {
    const previous = regions[parent];
    owners[i] =
      previous?.children.length === 1 &&
      previous.cells === cells &&
      sameBounds(previous.bounds, bounds)
        ? owners[parent]!
        : i;
  }
  return owners;
}

function registerPeak(
  prefix: string,
  origin: Point,
  peak: SummaryPeak,
  data: AssemblyRender,
  bounds: Bounds,
  geometryRevision: number,
  register: (id: string, chunk: RenderChunk) => void,
): PeakPages {
  const pair = peakPages(prefix, origin, peak, data);
  for (const page of [pair.plan, pair.isometric]) {
    register(page.id, {
      originU: origin.u,
      originV: origin.v,
      geometryRevision,
      volumes: [volumeFor(bounds, origin.u, origin.v, page, page === pair.plan)],
    });
  }
  return pair;
}

export interface PyramidSummaryPage {
  readonly blocks: readonly BlockPage[];
  readonly peak: Readonly<Record<ViewMode, string>> | undefined;
}

/** One lifetime per carrier. Immutable peaks use the exact lower corner,
 * even when a primary spans billions of world units. */
export function preparePyramidSummary(
  view: PyramidView,
  region: SummaryRegion,
  prefix: string,
  register: (id: string, chunk: RenderChunk) => void,
  inherited: PyramidSummaryPage['peak'],
): PyramidSummaryPage {
  const blocks = prepareBlocks(
    [region],
    view.world.atlas.materials[0]!.id,
    view.geometryRevision,
    prefix,
    register,
    false,
  ).pages[0]!;
  const peak = region.peak;
  if (!peak || inherited) {
    return { blocks, peak: inherited };
  }
  const pair = registerPeak(
    prefix,
    peak,
    peak,
    view.recipes[peak.rank]!,
    view.chunks[peak.rank]!.bounds,
    view.geometryRevision,
    register,
  );
  return { blocks, peak: { plan: pair.plan.id, isometric: pair.isometric.id } };
}

/** Bind stable page keys to the current dense preorder. The picker uses
 * each packet's supplied index through the same view. */
export function preparePyramidPages(
  view: PyramidView,
  pages: readonly PyramidSummaryPage[],
): SummaryPages {
  const silhouettes = view.model.regions.map(({ peak }) =>
    peak ? view.silhouettes[peak.rank]! : null,
  );
  return {
    overview: { model: view.model, index: view.part.index, silhouettes },
    blocks: pages.map((page) => page.blocks),
    peakPage(region, mode) {
      return pages[region]!.peak![mode];
    },
  };
}

export function prepareSummaryPages(
  model: SummaryModel,
  world: CompiledWorldPack,
  geometryRevision: number,
  namespace: string,
  objects: readonly ObjectEntry[],
  register: (id: string, chunk: RenderChunk) => void,
): EditableSummaryPages {
  const { regions } = model;
  const prefix = namespace + ':region:';
  const owners = model.prepareMove && placementOwners(regions);
  const local = owners && buildPlacementOverview(regions, owners);
  const blocks = prepareBlocks(
    regions,
    world.atlas.materials[0]!.id,
    geometryRevision,
    prefix,
    register,
    true,
    owners,
  );
  const peaks: (PeakPages | null)[] = [];
  const silhouettes: (AssemblySilhouette | null)[] = [];
  for (const [i, region] of regions.entries()) {
    if (!region.peak) {
      peaks.push(null);
      silhouettes.push(null);
      continue;
    }
    const parent = region.parent;
    if (owners ? owners[i] !== i : parent >= 0 && regions[parent]!.count === region.count) {
      peaks.push(peaks[parent]!);
      silhouettes.push(silhouettes[parent]!);
      continue;
    }
    const data = resolveAssemblyRender(world, objects[region.peak.rank]!.request);
    peaks.push(
      registerPeak(
        prefix + i,
        region.fragment,
        region.peak,
        data,
        promotionBounds(region),
        geometryRevision,
        register,
      ),
    );
    silhouettes.push(coarseSilhouette(data));
  }
  return {
    overview: local
      ? { model, index: local.index, sections: local.sections, silhouettes }
      : { model, index: buildOverviewIndex(regions), silhouettes },
    blocks: blocks.pages,
    peakPage(region, mode) {
      return peaks[region]![mode].id;
    },
    prepareMove({ regions: changes }, stage, release) {
      const commitIndex = local!.prepareMove(changes);
      const commitBlocks = blocks.prepareMove(changes, stage, release);
      const replacements = new Map<
        number,
        { pages: PeakPages | null; silhouette: AssemblySilhouette | null }
      >();
      for (const [i, region] of changes) {
        if (owners![i] !== i) {
          continue;
        }
        const { peak } = region;
        const previous = regions[i]!;
        // A later height patch may promote the highest envelope in this region.
        // Moving one member within the region preserves that envelope, even
        // though the peak itself may keep its ID while changing position.
        if (
          previous.peak?.rank === peak?.rank &&
          previous.peak?.u === peak?.u &&
          previous.peak?.v === peak?.v &&
          (previous.count === region.count ||
            promotionBounds(previous).maxHeightZ === promotionBounds(region).maxHeightZ)
        ) {
          continue;
        }
        const old = peaks[i];
        if (old) {
          release(old.plan.id);
          release(old.isometric.id);
        }
        if (!peak) {
          replacements.set(i, { pages: null, silhouette: null });
          continue;
        }
        const data = resolveAssemblyRender(world, objects[peak.rank]!.request);
        const pages = registerPeak(
          prefix + i,
          region.fragment,
          peak,
          data,
          promotionBounds(region),
          geometryRevision,
          stage,
        );
        replacements.set(i, { pages, silhouette: coarseSilhouette(data) });
      }
      return () => {
        commitIndex();
        commitBlocks();
        for (const i of changes.keys()) {
          const replacement = replacements.get(owners![i]!);
          if (replacement) {
            peaks[i] = replacement.pages;
            silhouettes[i] = replacement.silhouette;
          }
        }
      };
    },
    prepareEdit(id, region, resolved, updates) {
      const patch = model.preparePatch(id, resolved.actualHeight);
      const first = updates.length;
      const changes: SummaryPageChange[] = [];
      const nextShapes = new Map<PeakPages, AssemblySilhouette>();
      function preparePeak(regionIndex: number, peak: SummaryPeak) {
        const current = regions[regionIndex]!.peak!;
        const pair = peaks[regionIndex]!;
        if (peak.id !== current.id) {
          changes.push({ regionIndex, leaderChange: [current.id, peak.id] });
        } else {
          changes.push({ regionIndex });
        }
        if ((peak.id !== current.id || peak.id === id) && !nextShapes.has(pair)) {
          const data =
            peak.id === id ? resolved : resolveAssemblyRender(world, objects[peak.rank]!.request);
          const next = peakPages(prefix, pair.origin, peak, data);
          diffPage(updates, pair.isometric, next.isometric, 'coarse');
          diffPage(updates, pair.plan, next.plan, 'plan');
          nextShapes.set(pair, coarseSilhouette(data));
        }
      }

      if (patch) {
        for (const { regionIndex, peak } of patch.changes) {
          preparePeak(regionIndex, peak);
        }
      } else {
        // A different stage or tint can preserve the actual height.
        for (let i = region; i >= 0; i = regions[i]!.parent) {
          const peak = regions[i]!.peak!;
          if (peak.id !== id) {
            break;
          }
          preparePeak(i, peak);
        }
      }
      const commitBlocks = patch && blocks.prepareEdit(patch.changes, updates);
      const changed =
        changes.some((change) => change.leaderChange) ||
        updates.some(({ update }, k) => k >= first && !!update.geometry);
      return {
        // A tint update still writes a page but never changes the hit surface.
        changes: changed ? changes : [],
        commit(press) {
          for (const [k, { regionIndex: i }] of changes.entries()) {
            const region = regions[i]!;
            if (press && changed) {
              let displayed = press.regions.get(region);
              if (!displayed) {
                displayed = { peak: region.peak!, silhouette: silhouettes[i]!, cells: new Map() };
                press.regions.set(region, displayed);
              }
              for (const cell of patch?.changes[k]?.cells ?? []) {
                if (!displayed.cells.has(cell)) {
                  displayed.cells.set(cell, region.cells[cell]!);
                }
              }
            }
            const shape = nextShapes.get(peaks[i]!);
            if (shape) {
              silhouettes[i] = shape;
            }
          }
          patch?.commit();
          commitBlocks?.();
        },
      };
    },
  };
}

export interface LazyTilePrice {
  readonly bounds: Bounds;
  readonly count: number;
}

export interface LazySummaryController {
  readonly summary: SummaryPages;
  stageRegion(part: number, mode: ViewMode): Generator<void>;
  priceBlocks(part: number, mode: ViewMode): readonly LazyTilePrice[];
  ensureSilhouette(part: number): void;
  ensureBlocks(part: number, mode: ViewMode): void;
}

const MODE_PLAN = 1;
const MODE_ISO = 2;
export const EMPTY_BLOCKS: readonly BlockPage[] = /* @__PURE__ */ Object.freeze([]);

/**
 * Lazy on-demand summary page builder for immutable progressive graphs.
 * Stages only the root region for the active viewMode initially and builds child regions
 * or alternate viewMode chunks on first access without eagerly uploading unused pages.
 */
export function createLazySummaryPages(
  model: SummaryTree,
  world: CompiledWorldPack,
  index: OverviewIndex,
  namespace: string,
  resolve: (peak: SummaryPeak) => AssemblyRender,
  stageRegister: (id: string, chunk: RenderChunk) => void,
  installLive: (id: string, chunk: RenderChunk) => void,
): LazySummaryController {
  const { regions } = model;
  const geometryRevision = 0;
  const material = world.atlas.materials[0]!.id;
  const prefix = namespace + ':region:';
  const regionCount = regions.length;

  // Grow sparse caches on first use. Even reserving every slot stalls large openings.
  const silhouettes: (AssemblySilhouette | null)[] = [];
  const blockPages: BlockPage[][] = [];
  const tileSpecs: ReturnType<typeof partitionRegionTiles>[] = [];
  const tilePricesPlan: LazyTilePrice[][] = [];
  const tilePricesIso: LazyTilePrice[][] = [];
  const blockFlags = new Uint8Array(regionCount);
  const peakFlags = new Uint8Array(regionCount);
  const peakData: AssemblyRender[] = [];
  const peakIds: ({ plan: string; isometric: string } | null)[] = [];
  let serial = 0;

  function ensureTileSpecs(part: number): ReturnType<typeof partitionRegionTiles> {
    let specs = tileSpecs[part];
    if (!specs) {
      specs = partitionRegionTiles(regions[part]!);
      tileSpecs[part] = specs;
      const pages = (blockPages[part] ??= []);
      for (let i = 0; i < specs.length; i++) {
        const base = prefix + 'block:' + serial++;
        pages.push({
          bounds: specs[i]!.bounds,
          plan: base + ':p',
          isometric: base + ':i',
        });
      }
    }
    return specs;
  }

  function priceBlocks(part: number, mode: ViewMode): readonly LazyTilePrice[] {
    const cache = mode === 'plan' ? tilePricesPlan : tilePricesIso;
    let list = cache[part];
    if (!list) {
      const specs = ensureTileSpecs(part);
      list = new Array<LazyTilePrice>(specs.length);
      for (let i = 0; i < specs.length; i++) {
        const spec = specs[i]!;
        list[i] = {
          bounds: spec.bounds,
          count: countBlockInstances(spec.cells, mode),
        };
      }
      cache[part] = list;
    }
    return list;
  }

  function ensurePeakOwner(part: number): number {
    let owner = part;
    while (owner > 0) {
      const parent = regions[owner]!.parent;
      if (parent >= 0 && regions[parent]!.count === regions[owner]!.count) {
        owner = parent;
      } else {
        break;
      }
    }
    return owner;
  }

  function buildPeakMode(
    part: number,
    mode: ViewMode,
    emit: (id: string, chunk: RenderChunk) => void,
  ): void {
    const region = regions[part]!;
    if (!region.peak) {
      peakIds[part] = null;
      return;
    }
    const owner = ensurePeakOwner(part);
    const bit = mode === 'plan' ? MODE_PLAN : MODE_ISO;
    if (!(peakFlags[owner]! & bit)) {
      const ownerRegion = regions[owner]!;
      const peak = ownerRegion.peak!;
      let data = peakData[owner];
      if (!data) {
        data = resolve(peak);
        peakData[owner] = data;
        silhouettes[owner] = coarseSilhouette(data);
      }
      let ids = peakIds[owner];
      if (!ids) {
        ids = { plan: prefix + owner + ':plan', isometric: prefix + owner + ':coarse' };
        peakIds[owner] = ids;
      }
      const originU = peak.u;
      const originV = peak.v;
      const page = makePage(ids[mode], 1, data.flatPart.material);
      encode(page, 0, mode === 'plan' ? 'plan' : 'coarse', 0, 0, 0, data);
      const bounds: Bounds = {
        minU: peak.u,
        minV: peak.v,
        minZ: 0,
        maxU: peak.u + peak.spanU,
        maxV: peak.v + peak.spanV,
        maxHeightZ: peak.heightEnvelope,
      };
      emit(page.id, {
        originU,
        originV,
        geometryRevision,
        volumes: [volumeFor(bounds, originU, originV, page, mode === 'plan')],
      });
      peakFlags[owner] = peakFlags[owner]! | bit;
    }
    if (owner !== part) {
      peakIds[part] = peakIds[owner]!;
      silhouettes[part] = silhouettes[owner]!;
      peakFlags[part] = peakFlags[owner]!;
    }
  }

  function* emitBlocksMode(
    part: number,
    mode: ViewMode,
    emit: (id: string, chunk: RenderChunk) => void,
    cooperative: boolean,
  ): Generator<void> {
    const bit = mode === 'plan' ? MODE_PLAN : MODE_ISO;
    if (blockFlags[part]! & bit) {
      return;
    }
    const region = regions[part]!;
    const specs = ensureTileSpecs(part);
    const pages = blockPages[part] ?? EMPTY_BLOCKS;
    for (let i = 0; i < specs.length; i++) {
      if (cooperative && i && i % 8 === 0) {
        yield;
      }
      const spec = specs[i]!;
      const id = pages[i]![mode];
      emit(
        id,
        buildLazyBlockChunk(id, region, spec.cells, spec.bounds, material, geometryRevision, mode),
      );
    }
    blockFlags[part] = blockFlags[part]! | bit;
  }

  function* stageRegion(part: number, mode: ViewMode): Generator<void> {
    buildPeakMode(part, mode, stageRegister);
    yield* emitBlocksMode(part, mode, stageRegister, true);
  }

  function ensureSilhouette(part: number): void {
    const region = regions[part]!;
    if (!region.peak || silhouettes[part]) {
      return;
    }
    const owner = ensurePeakOwner(part);
    let data = peakData[owner];
    if (!data) {
      data = resolve(regions[owner]!.peak!);
      peakData[owner] = data;
      silhouettes[owner] = coarseSilhouette(data);
    }
    if (owner !== part) {
      silhouettes[part] = silhouettes[owner]!;
    }
  }

  return {
    summary: {
      overview: { model, index, silhouettes },
      blocks: blockPages,
      peakPage(region, mode) {
        buildPeakMode(region, mode, installLive);
        return peakIds[region]![mode];
      },
    },
    stageRegion,
    priceBlocks,
    ensureSilhouette,
    ensureBlocks(part, mode) {
      if (blockFlags[part]! & (mode === 'plan' ? MODE_PLAN : MODE_ISO)) {
        return;
      }
      drain(emitBlocksMode(part, mode, installLive, false));
    },
  };
}
