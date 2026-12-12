import type { PressGeometry } from '../interaction/pick.js';
import { buildOverviewIndex, type OverviewIndex } from '../layout/overview-index.js';
import type { SummaryModel, SummaryPeak, SummaryRegion } from '../layout/summary.js';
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
import { prepareBlocks, type BlockPage } from './summary-blocks.js';

export { summaryTemplates } from './summary-blocks.js';

export interface Overview {
  readonly model: SummaryModel;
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

export function prepareSummaryPages(
  model: SummaryModel,
  world: CompiledWorldPack,
  geometryRevision: number,
  namespace: string,
  objects: ReadonlyMap<string, ObjectEntry>,
  register: (id: string, chunk: RenderChunk) => void,
): SummaryPages {
  const { regions } = model;
  const index = buildOverviewIndex(regions, geometryRevision);
  const silhouettes: (AssemblySilhouette | null)[] = [];
  const prefix = namespace + ':region:';
  const blocks = prepareBlocks(
    regions,
    world.atlas.materials[0]!.id,
    geometryRevision,
    prefix,
    register,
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
    const { u, v } = region.fragment;
    const data = resolveAssemblyRender(world, objects.get(region.peak.id)!.request);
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
