import type { PressGeometry } from '../interaction/pick.js';
import type { OverviewIndex } from '../layout/overview-index.js';
import type { Bounds } from '../layout/snapshot.js';
import type {
  SummaryHierarchy,
  SummaryModel,
  SummaryPeak,
  SummaryRegion,
} from '../layout/summary.js';
import type { RenderChunk } from '../render/backend.js';
import type { ViewMode } from '../viewport/geometry.js';
import { coarseSilhouette } from '../world/compile.js';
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
import {
  buildLazyBlockChunk,
  countBlockInstances,
  partitionRegionTiles,
  prepareBlocks,
  type BlockPage,
} from './summary-blocks.js';

export { summaryTemplates } from './summary-blocks.js';

export interface Overview {
  readonly model: SummaryHierarchy;
  readonly index: OverviewIndex;
  readonly silhouettes: readonly (AssemblySilhouette | null)[];
}

interface PeakPages {
  readonly owner: SummaryRegion;
  readonly plan: Page;
  readonly isometric: Page;
}

function peakPages(
  prefix: string,
  owner: SummaryRegion,
  peak: SummaryPeak,
  data: AssemblyRender,
): PeakPages {
  const u = peak.u - owner.fragment.u;
  const v = peak.v - owner.fragment.v;
  const plan = makePage(prefix + ':plan', 1, data.flatPart.material);
  const isometric = makePage(prefix + ':coarse', 1, data.flatPart.material);
  encode(plan, 0, 'plan', u, v, 0, data);
  encode(isometric, 0, 'coarse', u, v, 0, data);
  return { owner, plan, isometric };
}

export interface SummaryPageChange {
  readonly regionIndex: number;
  readonly leaderChange?: readonly [string, string];
}

export interface SummaryPages {
  readonly overview: Overview;
  readonly blocks: readonly (readonly BlockPage[])[];
  peakPage(region: number, mode: ViewMode): string;
  prepareEdit(
    target: ObjectEntry,
    resolved: AssemblyRender,
    updates: InstanceEdit[],
  ): {
    changes: readonly SummaryPageChange[];
    commit(press?: PressGeometry): void;
  };
}

export function* prepareSummaryPages(
  model: SummaryHierarchy,
  world: CompiledWorldPack,
  index: OverviewIndex,
  namespace: string,
  resolve: (peak: SummaryPeak) => AssemblyRender,
  register: (id: string, chunk: RenderChunk) => void,
  preparePatch?: SummaryModel['preparePatch'],
): Generator<void, SummaryPages> {
  const { regions } = model;
  const { geometryRevision } = index;
  const silhouettes: (AssemblySilhouette | null)[] = [];
  const prefix = namespace + ':region:';
  const blocks = yield* prepareBlocks(
    regions,
    world.atlas.materials[0]!.id,
    geometryRevision,
    prefix,
    register,
    !!preparePatch,
  );
  const peaks: (PeakPages | null)[] = [];
  for (const [i, region] of regions.entries()) {
    if (i % 64 === 0) {
      yield;
    }
    if (!region.peak) {
      peaks.push(null);
      silhouettes.push(null);
      continue;
    }
    const parent = region.parent;
    if (parent >= 0 && regions[parent]!.count === region.count) {
      peaks.push(peaks[parent]!);
      silhouettes.push(silhouettes[parent]!);
      continue;
    }
    const { u, v } = region.fragment;
    const data = resolve(region.peak);
    const pair = peakPages(prefix + i, region, region.peak, data);
    // A patch can promote any member. Cell heights cover all candidates
    // and exclude the ports included in the region's visibility bounds.
    let maxHeightZ = 0;
    for (const cell of region.cells) {
      maxHeightZ = Math.max(maxHeightZ, cell.bounds.maxHeightZ);
    }
    const bounds = { ...region.bounds, maxHeightZ };
    for (const page of [pair.plan, pair.isometric]) {
      register(page.id, {
        originU: u,
        originV: v,
        geometryRevision,
        volumes: [volumeFor(bounds, u, v, page, page === pair.plan)],
      });
    }
    peaks.push(pair);
    silhouettes.push(coarseSilhouette(data));
  }

  return {
    overview: { model, index, silhouettes },
    blocks: blocks.pages,
    peakPage(region, mode) {
      return peaks[region]![mode].id;
    },
    prepareEdit(target, resolved, updates) {
      const { id } = target;
      const patch = preparePatch!(id, resolved.actualHeight);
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
          const data = peak.id === id ? resolved : resolve(peak);
          const next = peakPages(prefix, pair.owner, peak, data);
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
        for (let i = target.region; i >= 0; i = regions[i]!.parent) {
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
  stageRoot(mode: ViewMode): Generator<void>;
  stageRegion(part: number, mode: ViewMode): Generator<void>;
  priceBlocks(part: number, mode: ViewMode): readonly LazyTilePrice[];
  ensureSilhouette(part: number): void;
  ensureBlocks(part: number, mode: ViewMode): void;
  ensurePeak(part: number, mode: ViewMode): void;
}

const MODE_PLAN = 1;
const MODE_ISO = 2;

/**
 * Lazy on-demand summary page builder for immutable progressive graphs.
 * Stages only the root region for the active viewMode initially and builds child regions
 * or alternate viewMode chunks on first access without eagerly uploading unused pages.
 */
export function createLazySummaryPages(
  model: SummaryHierarchy,
  world: CompiledWorldPack,
  index: OverviewIndex,
  namespace: string,
  resolve: (peak: SummaryPeak) => AssemblyRender,
  stageRegister: (id: string, chunk: RenderChunk) => void,
  installLive: (id: string, chunk: RenderChunk) => void,
): LazySummaryController {
  const { regions } = model;
  const { geometryRevision } = index;
  const material = world.atlas.materials[0]!.id;
  const prefix = namespace + ':region:';
  const regionCount = regions.length;

  const silhouettes = new Array<AssemblySilhouette | null>(regionCount).fill(null);
  const blockPages = new Array<BlockPage[]>(regionCount);
  for (let i = 0; i < regionCount; i++) {
    blockPages[i] = [];
  }
  const tileSpecs = new Array<ReturnType<typeof partitionRegionTiles> | undefined>(regionCount);
  const tilePricesPlan = new Array<LazyTilePrice[] | undefined>(regionCount);
  const tilePricesIso = new Array<LazyTilePrice[] | undefined>(regionCount);
  const blockFlags = new Uint8Array(regionCount);
  const peakFlags = new Uint8Array(regionCount);
  const peakData = new Array<AssemblyRender | undefined>(regionCount);
  const peakIds = new Array<{ plan: string; isometric: string } | null | undefined>(regionCount);
  let serial = 0;

  function ensureTileSpecs(part: number): ReturnType<typeof partitionRegionTiles> {
    let specs = tileSpecs[part];
    if (!specs) {
      specs = partitionRegionTiles(regions[part]!);
      tileSpecs[part] = specs;
      const pages = blockPages[part]!;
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
          count: countBlockInstances(spec.cells, mode, spec.hasPeak),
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
      let data = peakData[owner];
      if (!data) {
        data = resolve(ownerRegion.peak!);
        peakData[owner] = data;
        silhouettes[owner] = coarseSilhouette(data);
      }
      let ids = peakIds[owner];
      if (!ids) {
        ids = { plan: prefix + owner + ':plan', isometric: prefix + owner + ':coarse' };
        peakIds[owner] = ids;
      }
      const { u, v } = ownerRegion.fragment;
      const page = makePage(ids[mode], 1, data.flatPart.material);
      encode(
        page,
        0,
        mode === 'plan' ? 'plan' : 'coarse',
        ownerRegion.peak!.u - u,
        ownerRegion.peak!.v - v,
        0,
        data,
      );
      let maxHeightZ = 0;
      for (const cell of ownerRegion.cells) {
        if (cell.bounds.maxHeightZ > maxHeightZ) {
          maxHeightZ = cell.bounds.maxHeightZ;
        }
      }
      const bounds = { ...ownerRegion.bounds, maxHeightZ };
      emit(page.id, {
        originU: u,
        originV: v,
        geometryRevision,
        volumes: [volumeFor(bounds, u, v, page, mode === 'plan')],
      });
      peakFlags[owner] = peakFlags[owner]! | bit;
    }
    if (owner !== part) {
      peakIds[part] = peakIds[owner];
      silhouettes[part] = silhouettes[owner]!;
      peakFlags[part] = peakFlags[owner]!;
    }
  }

  function buildBlocksMode(
    part: number,
    mode: ViewMode,
    emit: (id: string, chunk: RenderChunk) => void,
  ): void {
    const bit = mode === 'plan' ? MODE_PLAN : MODE_ISO;
    if (blockFlags[part]! & bit) {
      return;
    }
    const region = regions[part]!;
    const specs = ensureTileSpecs(part);
    const pages = blockPages[part]!;
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i]!;
      const id = pages[i]![mode];
      emit(
        id,
        buildLazyBlockChunk(
          id,
          region,
          spec.cells,
          spec.bounds,
          spec.hasPeak,
          material,
          geometryRevision,
          mode,
        ),
      );
    }
    blockFlags[part] = blockFlags[part]! | bit;
  }

  function* stageRegion(part: number, mode: ViewMode): Generator<void> {
    buildPeakMode(part, mode, stageRegister);
    const bit = mode === 'plan' ? MODE_PLAN : MODE_ISO;
    if (blockFlags[part]! & bit) {
      return;
    }
    const region = regions[part]!;
    const specs = ensureTileSpecs(part);
    const pages = blockPages[part]!;
    for (let i = 0; i < specs.length; i++) {
      if (i && i % 8 === 0) {
        yield;
      }
      const spec = specs[i]!;
      const id = pages[i]![mode];
      stageRegister(
        id,
        buildLazyBlockChunk(
          id,
          region,
          spec.cells,
          spec.bounds,
          spec.hasPeak,
          material,
          geometryRevision,
          mode,
        ),
      );
    }
    blockFlags[part] = blockFlags[part]! | bit;
  }

  function* stageRoot(mode: ViewMode): Generator<void> {
    yield* stageRegion(model.root, mode);
  }

  function ensureSilhouette(part: number): void {
    const region = regions[part]!;
    if (!region.peak || silhouettes[part] !== null) {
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
      prepareEdit() {
        throw new Error('Cannot patch a graph');
      },
    },
    stageRoot,
    stageRegion,
    priceBlocks,
    ensureSilhouette,
    ensureBlocks(part, mode) {
      buildBlocksMode(part, mode, installLive);
    },
    ensurePeak(part, mode) {
      buildPeakMode(part, mode, installLive);
    },
  };
}
