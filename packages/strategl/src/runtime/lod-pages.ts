import { check } from '../guards.js';
import type { InteractionPresentation } from '../interaction/controller.js';
import { idAtSlot, type TargetIndex } from '../interaction/target-index.js';
import { COARSE, FULL, OPEN, SUMMARY } from '../layout/detail.js';
import type { Bounds, Chunk } from '../layout/snapshot.js';
import type { SummaryModel } from '../layout/summary.js';
import type { RenderFrame } from '../render/backend.js';
import type { OwnedWebGL2Backend } from '../render/webgl2.js';
import type { ViewportCamera } from '../viewport/camera.js';
import { sortIndices } from '../viewport/frustum.js';
import type { RuntimeHighlights } from './highlights.js';
import type { InstancePage } from './instances.js';
import { createRegionView, type RegionView } from './region-view.js';
import { createSelector, type Selection } from './selector.js';
import type { SummaryPages } from './summary-pages.js';
import { intersects, reserveMargin, visibleRank } from './visibility.js';

interface GroundPage {
  readonly id: string;
  readonly bounds: Bounds;
  readonly grid: string | undefined;
}

interface DetailPage {
  readonly bounds: Bounds;
  readonly plan: string;
  readonly coarse: string;
  readonly full: string;
  readonly decor: string;
}

export interface LodPages {
  readonly budget: number;
  readonly summary: SummaryPages;
  readonly ground: readonly (readonly GroundPage[])[];
  readonly detail: readonly (readonly DetailPage[])[];
}

/** Every page has a single activation condition. Shared summary pages occur
 * only on ancestor paths, so they cannot coexist in a complete cut. */
export function createLodPages(model: SummaryModel, budget: number) {
  const ground = model.regions.map((): GroundPage[] => []);
  const detail = model.regions.map((): DetailPage[] => []);
  return {
    addGround(part: number, id: string, bounds: Bounds, grid: string | undefined): void {
      ground[part]!.push({ id, bounds, grid });
    },
    addDetail(
      chunk: Chunk,
      page: InstancePage,
      decor: string,
      ordinals: Uint32Array | undefined,
      portTops: Float64Array,
    ): void {
      const { region, first, end, plan, coarse, full } = page;
      check(typeof plan === 'string', 'Expected a disjoint grid page');
      let minU = Infinity;
      let minV = Infinity;
      let maxU = -Infinity;
      let maxV = -Infinity;
      let maxHeightZ = 0;
      const count = chunk.nodes.entityIndex.length;
      for (let i = first; i < end; i++) {
        const ordinal = ordinals?.[i] ?? i;
        const columns = ordinal < count ? chunk.nodes : chunk.landmarks;
        const row = ordinal < count ? ordinal : ordinal - count;
        const u = chunk.origin[0]! + columns.u[row]!;
        const v = chunk.origin[1]! + columns.v[row]!;
        minU = Math.min(minU, u);
        minV = Math.min(minV, v);
        maxU = Math.max(maxU, u + columns.spanU[row]!);
        maxV = Math.max(maxV, v + columns.spanV[row]!);
        maxHeightZ = Math.max(maxHeightZ, columns.heightEnvelope[row]!, portTops[ordinal]!);
      }
      const bounds = { minU, minV, minZ: 0, maxU, maxV, maxHeightZ };
      detail[region]!.push({ bounds, plan, coarse, full, decor });
    },
    finish(summary: SummaryPages): LodPages {
      return { budget, summary, ground, detail };
    },
  };
}

/** All stages refer to the same resident pages. Price a proposed step locally,
 * then submit just the final active parts in stable depth-tie order. */
export function createLodFrame(
  pages: LodPages,
  index: TargetIndex,
  renderer: Pick<OwnedWebGL2Backend, 'instanceCount'>,
  frame: RenderFrame,
  camera: ViewportCamera,
  highlights: RuntimeHighlights,
  interaction: Pick<InteractionPresentation, 'intent' | 'focusOrigin' | 'selected'>,
) {
  const { summary, ground, detail, budget } = pages;
  const { model } = summary.overview;
  const { regions } = model;
  const selector = createSelector(index, model);
  const views = createRegionView(index, summary.overview);
  const parts: number[] = [];
  const blocks: string[] = [];
  const guides: string[] = [];
  let stroke = 0;
  let band = 0;

  // Only one path can change the focused outline. Advance the cursor with
  // accepted replacements, including when a promoted entity changes parent.
  const next = new Int32Array(regions.length);
  let origin: string | null = null;
  let rank = -1;
  let cursor = -1;
  let pending = -1;
  let focused = false;
  function resetFocus() {
    cursor = pending = model.root;
    const id = interaction.focusOrigin;
    if (id !== origin) {
      origin = id;
      const slot = id === null ? undefined : index.slots.get(id);
      if (slot !== undefined) {
        rank = slot - index.containerCount;
        let part =
          rank < 0
            ? model.regionByFragment[index.primaryFragments[slot]!]!
            : model.regionByRank[rank]!;
        next[part] = -1;
        while (part !== model.root) {
          const parent = regions[part]!.parent;
          next[parent] = part;
          part = parent;
        }
      }
    }
    focused = id !== null && index.slots.has(id) && rank >= 0 && visibleRank(index, camera, rank);
  }

  function outline(id: string, level: number, margin: number) {
    return highlights.cost(id, level === FULL ? 'full' : 'coarse', camera, margin, index);
  }
  let acceptedFocusCost = 0;
  let proposedFocusCost = 0;
  function focusCost(level: Uint8Array, changed: number): number {
    if (origin === null || !index.slots.has(origin)) {
      return 0;
    }
    pending = cursor;
    if (changed !== cursor) {
      proposedFocusCost = acceptedFocusCost;
      return proposedFocusCost;
    }
    const child = next[cursor]!;
    if (child >= 0 && level[child]) {
      pending = child;
    }
    const part = regions[pending]!;
    const state = level[pending]!;
    const exact =
      focused &&
      (state === COARSE || state === FULL || (state === SUMMARY && part.peak?.rank === rank));
    const id = exact ? origin : part.id;
    proposedFocusCost = interaction.selected.has(id) ? 0 : outline(id, state, stroke);
    return proposedFocusCost;
  }

  function selectedCost(part: number, level: number, margin: number) {
    const region = regions[part]!;
    const selected = interaction.selected;
    if (!selected.size) {
      return 0;
    }
    let cost =
      region.kind === 'primary' && selected.has(region.id)
        ? outline(region.id, level, stroke + margin)
        : 0;
    if (level === SUMMARY) {
      const peak = region.peak;
      if (peak && selected.has(peak.id) && visibleRank(index, camera, peak.rank, margin)) {
        cost += outline(peak.id, COARSE, stroke + margin);
      }
    } else if (level !== OPEN && selected.size < region.rows.length) {
      for (const id of selected) {
        const slot = index.slots.get(id);
        if (slot !== undefined && slot >= index.containerCount) {
          const rank = slot - index.containerCount;
          if (model.regionByRank[rank] === part && visibleRank(index, camera, rank, margin)) {
            cost += outline(id, level, stroke + margin);
          }
        }
      }
    } else if (level !== OPEN) {
      for (const rank of region.rows) {
        const id = idAtSlot(index.snapshot, index.containerCount + rank);
        if (selected.has(id) && visibleRank(index, camera, rank, margin)) {
          cost += outline(id, level, stroke + margin);
        }
      }
    }
    return cost;
  }

  function submit(id: string, out?: string[]): number {
    if (out) {
      out.push(id);
      return 0;
    }
    return renderer.instanceCount(id, frame);
  }
  function visit(part: number, level: number, margin: number, out?: string[]): number {
    let count = 0;
    for (const page of ground[part]!) {
      if (intersects(camera, page.bounds, stroke + margin)) {
        count += submit(page.id, out);
        if (out && page.grid) {
          guides.push(page.grid);
        }
      }
    }
    if (level === SUMMARY) {
      const peak = regions[part]!.peak;
      if (peak && visibleRank(index, camera, peak.rank, margin)) {
        count += submit(summary.peakPage(part, camera.mode), out);
      }
      for (const page of summary.blocks[part]!) {
        if (intersects(camera, page.bounds, margin)) {
          count += submit(page[camera.mode], out && blocks);
        }
      }
    } else if (level !== OPEN) {
      for (const page of detail[part]!) {
        if (intersects(camera, page.bounds, margin)) {
          count += submit(
            camera.mode === 'plan' ? page.plan : level === FULL ? page.full : page.coarse,
            out,
          );
        }
        if (level === FULL && intersects(camera, page.bounds, stroke + margin)) {
          count += submit(page.decor, out);
        }
      }
    }
    return count;
  }

  const prices = {
    cost(part: number, level: number, wide: boolean) {
      const margin = wide ? band : 0;
      return visit(part, level, margin) + selectedCost(part, level, margin);
    },
    focusCost,
    accept() {
      cursor = pending;
      acceptedFocusCost = proposedFocusCost;
    },
  };
  function total(ids: readonly string[], start = 0): number {
    let cost = 0;
    for (let i = start; i < ids.length; i++) {
      cost += renderer.instanceCount(ids[i]!, frame);
    }
    return cost;
  }
  let choice: Selection;
  return {
    get selection(): Selection {
      return choice;
    },
    prepare(marginCss: number, previous?: Selection, shown?: RegionView): RegionView {
      stroke = marginCss;
      band = reserveMargin(camera);
      resetFocus();
      choice = selector.select(camera, budget, interaction.intent, prices, previous);
      return views.prepare(camera, choice, shown);
    },
    append(view: RegionView, out: string[]): number {
      out.length = blocks.length = guides.length = 0;
      if (choice.requiredInstances !== null) {
        return 0;
      }
      parts.length = choice.active.length;
      for (let i = 0; i < parts.length; i++) {
        parts[i] = choice.active[i]!;
      }
      sortIndices(parts, regions.length);
      for (const i of parts) {
        visit(i, view.level[i]!, 0, out);
      }
      for (const id of blocks) {
        out.push(id);
      }
      highlights.appendLod(view, camera, stroke, 'mandatory', out, out.length);
      let count = total(out);
      check(count === choice.cost && count <= budget, 'Inconsistent mandatory instance count');
      for (const layer of OPTIONAL) {
        const start = out.length;
        if (layer === 'grid') {
          for (const id of guides) {
            out.push(id);
          }
        } else {
          highlights.appendLod(view, camera, stroke, layer, out, start);
        }
        const cost = total(out, start);
        if (count + cost > budget) {
          out.length = start;
        } else {
          count += cost;
        }
      }
      return count;
    },
  };
}
const OPTIONAL = ['hover', 'grid', 'debug'] as const;
