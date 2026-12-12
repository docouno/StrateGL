import { check } from '../guards.js';
import type { InteractionPresentation } from '../interaction/controller.js';
import { idAtSlot, type TargetIndex } from '../interaction/target-index.js';
import { COARSE, FULL, OPEN, SUMMARY } from '../layout/detail.js';
import {
  packTree,
  RADIX_SORT_THRESHOLD,
  treeLevelCount,
  treeNodeCount,
} from '../layout/packed-tree.js';
import type { Bounds, Chunk } from '../layout/snapshot.js';
import type { SummaryModel } from '../layout/summary.js';
import type { RenderFrame } from '../render/backend.js';
import { SEGMENT_STRIDE } from '../render/descriptors.js';
import type { OwnedWebGL2Backend } from '../render/webgl2.js';
import type { ViewportCamera } from '../viewport/camera.js';
import { queryFrustumLeaves } from '../viewport/frustum.js';
import type { GroundContour, RuntimeHighlights } from './highlights.js';
import type { InstancePage } from './instances.js';
import { createRegionView, type RegionView } from './region-view.js';
import { createSelector, type Selection } from './selector.js';
import type { SummaryPages } from './summary-pages.js';
import { intersects, reserveMargin, visibleRank } from './visibility.js';

interface GroundPage extends GroundContour {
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
    addGround(part: number, page: GroundPage): void {
      ground[part]!.push(page);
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

// A single ancestor can span thousands of ground or summary pages. Query
// the widest band once and refine this stable list for pricing and drawing.
function indexPages(pages: readonly { readonly bounds: Bounds }[]) {
  const size = pages.length;
  if (size < RADIX_SORT_THRESHOLD) {
    return;
  }
  const nodes = treeNodeCount(size);
  const tree = {
    dimensions: 3 as const,
    boxes: new Float64Array(nodes * 6),
    levels: new Uint32Array(treeLevelCount(size)),
    indices: new Uint32Array(nodes),
  };
  const leaves = new Float64Array(size * 6);
  for (let i = 0; i < size; i++) {
    const b = pages[i]!.bounds;
    leaves.set([b.minU, b.minV, b.minZ, b.maxU, b.maxV, b.maxHeightZ], i * 6);
  }
  packTree(
    tree,
    0,
    0,
    size,
    leaves,
    new Uint32Array(size),
    new Uint32Array(size),
    new Uint32Array(256),
  );
  const options = { out: [] as number[], marginCss: 0 };
  let last = -1;
  return (camera: ViewportCamera, pass: number, margin: number) => {
    if (last !== pass) {
      options.marginCss = margin;
      queryFrustumLeaves(tree, camera, options);
      last = pass;
    }
    return options.out;
  };
}

/** All stages refer to the same resident pages. Price a proposed step locally,
 * then submit just the final active parts in stable depth-tie order. */
export function createLodFrame(
  pages: LodPages,
  index: TargetIndex,
  renderer: Pick<OwnedWebGL2Backend, 'instanceCount' | 'contextLost' | 'state'>,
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
  const blocks: string[] = [];
  const guides: string[] = [];
  const blockTrees = summary.blocks.map(indexPages);
  let pass = 0;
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

  // The field and its highlight have identical clipping. Charge both from
  // the same pages once per primary, even on a deep technical focus path.
  const fields = ground.map((pages) =>
    pages.length
      ? {
          query: indexPages(pages),
          visible: [] as GroundPage[],
          pass: -1,
          cost: 0,
          wide: 0,
          perimeter: 0,
          widePerimeter: 0,
        }
      : undefined,
  );
  function field(part: number) {
    const price = fields[part]!;
    if (price.pass !== pass) {
      price.pass = pass;
      price.cost = price.wide = price.perimeter = price.widePerimeter = 0;
      const surfaces = ground[part]!;
      const patches = price.query?.(camera, pass, stroke + band);
      let count = 0;
      for (let i = 0, n = patches?.length ?? surfaces.length; i < n; i++) {
        const page = surfaces[patches ? patches[i]! : i]!;
        if (intersects(camera, page.bounds, stroke + band)) {
          const cost = renderer.instanceCount(page.id, frame);
          const perimeter = (page.perimeter?.length ?? 0) / SEGMENT_STRIDE;
          price.wide += cost;
          price.widePerimeter += perimeter;
          if (intersects(camera, page.bounds, stroke)) {
            price.visible[count++] = page;
            price.cost += cost;
            price.perimeter += perimeter;
          }
        }
      }
      price.visible.length = count;
    }
    return price;
  }

  function visibleGround(fragment: number) {
    return field(model.regionByFragment[fragment]!).visible;
  }

  function outline(id: string, level: number, margin: number) {
    const slot = index.slots.get(id)!;
    if (slot < index.containerCount) {
      const price = field(model.regionByFragment[index.primaryFragments[slot]!]!);
      return margin ? price.widePerimeter : price.perimeter;
    }
    return highlights.objectCost(id, level === FULL ? 'full' : 'coarse', camera.mode, index);
  }
  const accepted = { cost: 0, reserve: 0, fallback: 0 };
  const proposal = { cost: 0, reserve: 0, fallback: 0 };
  function focusOutline(id: string, state: number, margin: number): number {
    return interaction.selected.has(id) ? 0 : outline(id, state, margin);
  }

  function presentsObject(part: number, state: number) {
    return (
      rank >= 0 &&
      (state === COARSE ||
        state === FULL ||
        (state === SUMMARY && regions[part]!.peak?.rank === rank))
    );
  }

  function focusCost(level: Uint8Array, changed: number, inBand: (i: number) => boolean) {
    pending = cursor;
    proposal.fallback = accepted.fallback;
    if (origin === null || !index.slots.has(origin)) {
      proposal.cost = proposal.reserve = 0;
    } else if (changed !== cursor) {
      proposal.cost = accepted.cost;
      proposal.reserve = accepted.reserve;
    } else {
      const child = next[cursor]!;
      if (child >= 0 && level[child]) {
        pending = child;
      }
      const state = level[pending]!;
      const exact = focused && presentsObject(pending, state);
      const id = exact ? origin : regions[pending]!.id;
      proposal.cost = focusOutline(id, state, 0);
      // At the edge the target can leave or return. Carry the largest
      // fallback on the active path up to the nearest primary that cannot
      // leave during this pan. Technical parts keep their logical owner.
      const owner = regions[pending]!;
      if (pending === model.root || (pending !== cursor && owner.kind === 'primary')) {
        const perimeter = focusOutline(owner.id, state, band);
        proposal.fallback =
          pending === model.root || intersects(camera, owner.bounds, -band)
            ? perimeter
            : Math.max(accepted.fallback, perimeter);
      }
      let wide =
        exact && visibleRank(index, camera, rank, -band)
          ? proposal.cost
          : Math.max(proposal.cost, proposal.fallback);
      // A child and then its peak can enter under an already open parent.
      const incoming = pending === cursor && state === OPEN && child >= 0 && inBand(child);
      if (incoming) {
        wide = Math.max(wide, focusOutline(regions[child]!.id, SUMMARY, band));
      }
      const future = incoming ? SUMMARY : state;
      if (
        !exact &&
        presentsObject(incoming ? child : pending, future) &&
        visibleRank(index, camera, rank, band)
      ) {
        wide = Math.max(wide, focusOutline(origin, future, band));
      }
      proposal.reserve = Math.max(0, wide - proposal.cost);
    }
    return proposal;
  }

  function selectedCost(part: number, level: number, margin: number) {
    const region = regions[part]!;
    const selected = interaction.selected;
    if (!selected.size) {
      return 0;
    }
    let cost =
      region.kind === 'primary' && selected.has(region.id) ? outline(region.id, level, margin) : 0;
    if (level === SUMMARY) {
      const peak = region.peak;
      if (peak && selected.has(peak.id) && visibleRank(index, camera, peak.rank, margin)) {
        cost += outline(peak.id, COARSE, margin);
      }
    } else if (level !== OPEN && selected.size < region.rows.length) {
      for (const id of selected) {
        const slot = index.slots.get(id);
        if (slot !== undefined && slot >= index.containerCount) {
          const rank = slot - index.containerCount;
          if (model.regionByRank[rank] === part && visibleRank(index, camera, rank, margin)) {
            cost += outline(id, level, margin);
          }
        }
      }
    } else if (level !== OPEN) {
      for (const rank of region.rows) {
        const id = idAtSlot(index.snapshot, index.containerCount + rank);
        if (selected.has(id) && visibleRank(index, camera, rank, margin)) {
          cost += outline(id, level, margin);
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
    if (fields[part]) {
      const price = field(part);
      count = margin ? price.wide : price.cost;
      if (out) {
        for (const page of price.visible) {
          out.push(page.id);
          if (page.grid) {
            guides.push(page.grid);
          }
        }
      }
    }
    if (level === SUMMARY) {
      const peak = regions[part]!.peak;
      if (peak && visibleRank(index, camera, peak.rank, margin)) {
        count += submit(summary.peakPage(part, camera.mode), out);
      }
      const tiles = summary.blocks[part]!;
      const visible = blockTrees[part]?.(camera, pass, band);
      for (let i = 0, n = visible?.length ?? tiles.length; i < n; i++) {
        const page = tiles[visible ? visible[i]! : i]!;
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
      accepted.cost = proposal.cost;
      accepted.reserve = proposal.reserve;
      accepted.fallback = proposal.fallback;
    },
  };
  function total(ids: readonly string[], start = 0): number {
    let cost = 0;
    for (let i = start; i < ids.length; i++) {
      cost += renderer.instanceCount(ids[i]!, frame);
    }
    return cost;
  }
  function ready() {
    return renderer.state === 'ready' && !renderer.contextLost;
  }
  let choice: Selection;
  return {
    get selection(): Selection {
      return choice;
    },
    prepare(marginCss: number, previous?: Selection, shown?: RegionView): RegionView {
      pass++;
      stroke = marginCss;
      band = reserveMargin(camera);
      resetFocus();
      choice = selector.select(camera, budget, interaction.intent, prices, previous);
      return views.prepare(camera, choice, shown);
    },
    append(view: RegionView, out: string[]): number | null {
      out.length = blocks.length = guides.length = 0;
      if (choice.requiredInstances !== null) {
        return 0;
      }
      for (const i of view.active) {
        visit(i, view.level[i]!, 0, out);
      }
      for (const id of blocks) {
        out.push(id);
      }
      highlights.appendLod(view, camera.mode, visibleGround, 'mandatory', out, out.length);
      // A lazy contour upload can fail or lose the context before draw().
      if (!ready()) {
        return null;
      }
      let count = total(out);
      check(count === choice.cost && count <= budget, 'Inconsistent mandatory instance count');
      for (const layer of OPTIONAL) {
        const start = out.length;
        if (layer === 'grid') {
          const cost = total(guides);
          if (cost && count + cost <= budget) {
            // Reserve grid rows after hover but draw them under every perimeter.
            out.length += guides.length;
            out.copyWithin(guides.length, 0, start);
            for (let i = 0; i < guides.length; i++) {
              out[i] = guides[i]!;
            }
            count += cost;
          }
          continue;
        }
        highlights.appendLod(view, camera.mode, visibleGround, layer, out, start);
        if (!ready()) {
          return null;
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
