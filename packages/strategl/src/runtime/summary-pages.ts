import type { PressGeometry } from '../interaction/pick.js';
import type { Point } from '../layout/model.js';
import { buildOverviewIndex, type OverviewIndex } from '../layout/overview-index.js';
import type { SummaryModel, SummaryPeak, SummaryRegion, SummaryTree } from '../layout/summary.js';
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
import { prepareBlocks, type BlockPage } from './summary-blocks.js';

export { summaryTemplates } from './summary-blocks.js';

export interface Overview<T extends SummaryTree = SummaryTree> {
  readonly model: T;
  readonly index: OverviewIndex;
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
function promotionBounds(region: SummaryRegion) {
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
  readonly blocks: readonly (readonly BlockPage[])[];
  peakPage(region: number, mode: ViewMode): string;
}

interface EditablePages extends SummaryPages<SummaryModel> {
  prepareEdit(
    target: ObjectEntry,
    resolved: AssemblyRender,
    updates: InstanceEdit[],
  ): {
    changes: readonly SummaryPageChange[];
    commit(press?: PressGeometry): void;
  };
}

function createPages<T extends SummaryTree>(
  model: T,
  world: CompiledWorldPack,
  geometryRevision: number,
  namespace: string,
  source: PyramidView | ReadonlyMap<string, ObjectEntry>,
  register: (id: string, chunk: RenderChunk) => void,
) {
  const { regions } = model;
  const precomputed = 'part' in source;
  const index = precomputed ? source.part.index : buildOverviewIndex(regions);
  const silhouettes: (AssemblySilhouette | null)[] = [];
  const prefix = namespace + ':region:';
  const blocks = prepareBlocks(
    regions,
    world.atlas.materials[0]!.id,
    geometryRevision,
    prefix,
    register,
    !precomputed,
  );
  const peaks: (PeakPages | null)[] = [];
  for (const [i, region] of regions.entries()) {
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
    // An immutable winner has its own exact anchor even when the primary
    // spans billions of units. Editable pages retain their promotion range.
    const origin = precomputed ? region.peak : region.fragment;
    const data = precomputed
      ? source.recipes[region.peak.rank]!
      : resolveAssemblyRender(world, source.get(region.peak.id)!.request);
    const pair = peakPages(prefix + i, origin, region.peak, data);
    const bounds = precomputed ? source.chunks[region.peak.rank]!.bounds : promotionBounds(region);
    for (const page of [pair.plan, pair.isometric]) {
      register(page.id, {
        originU: origin.u,
        originV: origin.v,
        geometryRevision,
        volumes: [volumeFor(bounds, origin.u, origin.v, page, page === pair.plan)],
      });
    }
    peaks.push(pair);
    silhouettes.push(precomputed ? source.silhouettes[region.peak.rank]! : coarseSilhouette(data));
  }

  const pages: SummaryPages<T> = {
    overview: { model, index, silhouettes },
    blocks: blocks.pages,
    peakPage(region, mode) {
      return peaks[region]![mode].id;
    },
  };
  return { pages, prefix, peaks, silhouettes, blocks };
}

/** The supplied index is already complete for both available cuts. */
export function preparePyramidPages(
  view: PyramidView,
  world: CompiledWorldPack,
  namespace: string,
  register: (id: string, chunk: RenderChunk) => void,
): SummaryPages {
  return createPages(view.model, world, view.geometryRevision, namespace, view, register).pages;
}

export function prepareSummaryPages(
  model: SummaryModel,
  world: CompiledWorldPack,
  geometryRevision: number,
  namespace: string,
  objects: ReadonlyMap<string, ObjectEntry>,
  register: (id: string, chunk: RenderChunk) => void,
): EditablePages {
  const { regions } = model;
  const { pages, prefix, peaks, silhouettes, blocks } = createPages(
    model,
    world,
    geometryRevision,
    namespace,
    objects,
    register,
  );
  return {
    ...pages,
    prepareEdit(target, resolved, updates) {
      const id = target.record.id;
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
            peak.id === id ? resolved : resolveAssemblyRender(world, objects.get(peak.id)!.request);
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
