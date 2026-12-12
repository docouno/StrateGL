import type { PressGeometry } from '../interaction/pick.js';
import { buildOverviewIndex, type OverviewIndex } from '../layout/overview-index.js';
import type { Bounds } from '../layout/snapshot.js';
import {
  RUN_STRIDE,
  type SummaryCell,
  type SummaryModel,
  type SummaryPeak,
  type SummaryRegion,
} from '../layout/summary.js';
import type { RenderChunk } from '../render/backend.js';
import type { CameraView } from '../viewport/camera.js';
import { queryFrustumLeaves } from '../viewport/frustum.js';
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

export interface Overview {
  readonly model: SummaryModel;
  readonly index: OverviewIndex;
  readonly silhouettes: readonly (AssemblySilhouette | null)[];
}

interface Pages {
  readonly plan: Page;
  readonly isometric: Page;
}

function peakPages(
  prefix: string,
  region: SummaryRegion,
  peak: SummaryPeak,
  data: AssemblyRender,
): Pages {
  const u = peak.u - region.fragment.u;
  const v = peak.v - region.fragment.v;
  const plan = makePage(prefix + ':plan', 1, data.flatPart.material);
  const isometric = makePage(prefix + ':coarse', 1, data.flatPart.material);
  encode(plan, 0, 'plan', u, v, 0, data);
  encode(isometric, 0, 'coarse', u, v, 0, data);
  return { plan, isometric };
}

/** The peak stays in the source statistics. Only the residual contributes volume. */
function blockPages(prefix: string, material: string, cell: SummaryCell): Pages {
  const { count, blockCount, blockHeight, density, meanHeight, runs, peakOffset } = cell;
  const plan = makePage(prefix + ':plan', count, material);
  const isometric = makePage(prefix + ':coarse', count, material);
  if (blockCount > 0) {
    // A midtone separates the block from both Prisms accents and keeps
    // even the densest group below the untinted signal in monochrome.
    const height = meanHeight / (1 + meanHeight);
    const color = [0.42 + 0.13 * density, 0.44 + 0.07 * height, 0.6 + 0.1 * density, 0];
    let row = 0;
    for (let i = 0; i < runs.length; i += RUN_STRIDE) {
      const u = runs[i]!;
      const v = runs[i + 1]!;
      const spanU = runs[i + 2]!;
      const spanV = runs[i + 3]!;
      const step = runs[i + 4]!;
      const copies = runs[i + 5]!;
      for (let j = 0; j < copies; j++, row++) {
        const offset = row * 6;
        plan.geometry[offset] = u + j * step;
        plan.geometry[offset + 1] = v;
        plan.geometry[offset + 3] = spanU;
        plan.geometry[offset + 4] = spanV;
        plan.geometry[offset + 5] = 1;
        plan.attributes.set(color, row * 4);
        if (row !== peakOffset) {
          isometric.geometry[offset] = u + j * step;
          isometric.geometry[offset + 1] = v;
          isometric.geometry[offset + 3] = spanU;
          isometric.geometry[offset + 4] = spanV;
          isometric.geometry[offset + 5] = blockHeight;
          isometric.attributes.set(color, row * 4);
        }
      }
    }
  }
  return { plan, isometric };
}

function diff(updates: InstanceEdit[], current: Pages, next: Pages): void {
  diffPage(updates, current.isometric, next.isometric, 'coarse');
  diffPage(updates, current.plan, next.plan, 'plan');
}

interface SummaryPages {
  readonly overview: Overview;
  peakPage(region: number, mode: ViewMode): string;
  cull(camera: CameraView, expanded: Uint8Array): void;
  appendBlocks(mode: ViewMode, expanded: Uint8Array, out: string[], offset: number): number;
  prepareEdit(
    target: ObjectEntry,
    resolved: AssemblyRender,
    updates: InstanceEdit[],
  ): {
    leaderChange: readonly [string, string] | undefined;
    changed: boolean;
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
  const index = buildOverviewIndex(model.regions, geometryRevision);
  const silhouettes: (AssemblySilhouette | null)[] = [];
  const material = world.atlas.materials[0]!.id;
  const prefix = namespace + ':region:';
  const pages = model.regions.map((region, i) => {
    const { u, v } = region.fragment;
    function install(pair: Pages, bounds: Bounds) {
      for (const page of [pair.plan, pair.isometric]) {
        register(page.id, {
          originU: u,
          originV: v,
          geometryRevision,
          volumes: [volumeFor(bounds, u, v, page, page === pair.plan)],
        });
      }
      return pair;
    }
    const cells = region.cells.map((cell, j) =>
      cell.count ? install(blockPages(prefix + i + ':' + j, material, cell), cell.bounds) : null,
    );
    let peak = null;
    if (region.peak) {
      const data = resolveAssemblyRender(world, objects.get(region.peak.id)!.request);
      peak = install(peakPages(prefix + i, region, region.peak, data), region.bounds);
      silhouettes.push(coarseSilhouette(data));
    } else {
      silhouettes.push(null);
    }
    return { peak, cells };
  });
  const visible = { out: [] as number[] };
  return {
    overview: { model, index, silhouettes },
    peakPage(region: number, mode: ViewMode) {
      return pages[region]!.peak![mode].id;
    },
    cull(camera: CameraView, expanded: Uint8Array) {
      if (expanded.includes(0)) {
        queryFrustumLeaves(index, camera, visible);
      } else {
        visible.out.length = 0;
      }
    },
    appendBlocks(mode: ViewMode, expanded: Uint8Array, out: string[], offset: number) {
      for (const leaf of visible.out) {
        const i = index.refs[leaf * 2]! - 1;
        const j = index.refs[leaf * 2 + 1]! - 1;
        if (!expanded[i] && j >= 0 && model.regions[i]!.cells[j]!.blockCount) {
          out[offset++] = pages[i]!.cells[j]![mode].id;
        }
      }
      return offset;
    },
    prepareEdit(target: ObjectEntry, resolved: AssemblyRender, updates: InstanceEdit[]) {
      const { region: i, record } = target;
      const patch = model.preparePatch(record.id, resolved.actualHeight);
      const region = model.regions[i];
      const first = updates.length;
      let leaderChange: readonly [string, string] | undefined;
      let silhouette: AssemblySilhouette | undefined;
      if (region) {
        const current = region.peak!;
        const next = patch?.peak ?? current;
        if (current.id !== next.id) {
          leaderChange = [current.id, next.id];
        }
        if (leaderChange || next.id === record.id) {
          const data =
            next.id === record.id
              ? resolved
              : resolveAssemblyRender(world, objects.get(next.id)!.request);
          diff(updates, pages[i]!.peak!, peakPages(prefix + i, region, next, data));
          silhouette = coarseSilhouette(data);
        }
        if (patch) {
          for (let k = 0; k < patch.cells.length; k++) {
            const j = patch.cells[k]!;
            const pair = blockPages(prefix + i + ':' + j, material, patch.nextCells[k]!);
            diff(updates, pages[i]!.cells[j]!, pair);
          }
        }
      }
      return {
        leaderChange,
        changed: !!leaderChange || updates.some(({ update }, k) => k >= first && !!update.geometry),
        commit(press?: PressGeometry) {
          if (press && region && (patch || silhouette)) {
            let displayed = press.regions.get(region);
            if (!displayed) {
              displayed = { peak: region.peak!, silhouette: silhouettes[i]!, cells: new Map() };
              press.regions.set(region, displayed);
            }
            for (const cell of patch?.cells ?? []) {
              if (!displayed.cells.has(cell)) {
                displayed.cells.set(cell, region.cells[cell]!);
              }
            }
          }
          patch?.commit();
          if (silhouette) {
            silhouettes[i] = silhouette;
          }
        },
      };
    },
  };
}
