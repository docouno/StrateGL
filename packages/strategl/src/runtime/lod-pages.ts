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
import type { Bounds, Chunk, SceneSnapshot } from '../layout/snapshot.js';
import type { SummaryHierarchy } from '../layout/summary.js';
import type { RenderChunk, RenderFrame } from '../render/backend.js';
import { SEGMENT_STRIDE } from '../render/descriptors.js';
import type { DetailBlend, OwnedWebGL2Backend } from '../render/webgl2.js';
import type { ViewportCamera } from '../viewport/camera.js';
import { queryFrustumLeaves, sortIndices } from '../viewport/frustum.js';
import { createDetailTransition, type Cut } from './detail-transition.js';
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
  readonly decor: InstancePage['decor'];
}

export interface LodPages {
  readonly geometry?: SceneSnapshot;
  readonly budget: number;
  readonly summary: SummaryPages;
  readonly ground: readonly (readonly GroundPage[])[];
  readonly detail: readonly (readonly DetailPage[])[];
}

/** Every page has a single activation condition. Shared summary pages occur
 * only on ancestor paths, so they cannot coexist in a complete cut. */
export function createLodPages(
  model: SummaryHierarchy,
  budget: number,
  register: (id: string, page: RenderChunk) => void,
) {
  const ground = model.regions.map((): GroundPage[] => []);
  const detail = model.regions.map((): DetailPage[] => []);
  return {
    addGround(
      part: number,
      id: string,
      chunk: number,
      origin: Float64Array,
      bounds: Bounds,
      page: RenderChunk,
    ): void {
      const guides = page.polylines!.filter((line) => line.color === 'hairline');
      const grid = guides.length ? id + ':grid' : undefined;
      if (grid) {
        register(grid, {
          originU: page.originU,
          originV: page.originV,
          geometryRevision: page.geometryRevision,
          polylines: guides,
        });
      }
      // Each grid ground page owns a single clipped fragment and no routes.
      const polylines = page.polylines!.filter((line) => line.color !== 'hairline');
      ground[part]!.push({ id, bounds, grid, chunk, origin, perimeter: polylines[0]?.segments });
      register(id, { ...page, polylines });
    },
    addDetail(
      chunk: Chunk,
      page: InstancePage,
      ordinals: Uint32Array | undefined,
      portTops: Float64Array,
    ): void {
      const { region, first, end, plan, coarse, full, decor } = page;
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
    finish(summary: SummaryPages, geometry?: SceneSnapshot): LodPages {
      return { budget, summary, ground, detail, ...(geometry && { geometry }) };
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
  targets: TargetIndex,
  renderer: Pick<OwnedWebGL2Backend, 'instanceCount' | 'contextLost' | 'state'>,
  frame: RenderFrame,
  camera: ViewportCamera,
  highlights: RuntimeHighlights,
  interaction: Pick<InteractionPresentation, 'intent' | 'focusOrigin' | 'selected'>,
  fromOverview = false,
) {
  const { summary, ground, detail, budget, geometry } = pages;
  // A borrowed scene keeps its public identity for commands. Select and
  // price frames from the validated tables, just like the direct renderer.
  const index = geometry ? { ...targets, snapshot: geometry } : targets;
  const { model } = summary.overview;
  const { regions } = model;
  const selector = createSelector(index, model);
  const views = createRegionView(index, summary.overview);
  const blocks: string[] = [];
  const transition = createDetailTransition(index, model);
  if (fromOverview) {
    // Rebind the successful summary by its identity in the new model.
    // Neither target slots nor part ordinals survive the handoff.
    const level = new Uint8Array(regions.length);
    level[model.root] = SUMMARY;
    transition.commit({ level, active: [model.root], requiredInstances: null }, undefined);
  }
  const mainGrid: string[] = [];
  const otherGrid: string[] = [];
  const otherParts: number[] = [];
  const blend = {
    chunksB: [] as string[],
    highlights: [] as string[],
    weightB: 0,
    active: 'a' as 'a' | 'b',
    submittedB: 0,
  };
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
    highlights.setFocusOrigin(id);
    if (id !== origin) {
      origin = id;
      rank = -1;
      const slot = id === null ? undefined : index.slots.get(id);
      if (slot !== undefined) {
        const row = slot - index.containerCount;
        rank = row < 0 ? -1 : (index.peak?.rank ?? row);
        let part =
          rank < 0
            ? model.regionByFragment[index.primaryFragments[slot]!]!
            : model.regionByRank[row]!;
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
  // Visibility and outline queries can run getters on a borrowed scene.
  // Its renderer may still be ready after the entire page set was retired.
  function instanceCount(id: string): number {
    highlights.checkActive();
    return renderer.instanceCount(id, frame);
  }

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
          const cost = instanceCount(page.id);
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

  function focusCost(level: Uint8Array, changed: number, inBand?: (i: number) => boolean) {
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
      if (!inBand) {
        proposal.reserve = 0;
        return proposal;
      }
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

  // Charge every cached contour before tracing any new ones, independent
  // of selection order. The band includes the newly priced visible rows.
  const missing: string[] = [];
  let missingCount = 0;
  function measuredOutline(id: string, level: number, margin: number): number {
    if (level !== FULL) {
      return outline(id, level, margin);
    }
    const known = highlights.knownFullCost(id, camera.mode);
    if (known !== undefined) {
      return known;
    }
    missing[missingCount++] = id;
    return 0;
  }

  function selectedCost(part: number, level: number, margin: number, limit: number) {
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
        if (cost > limit) {
          break;
        }
        const slot = index.slots.get(id);
        if (slot !== undefined && slot >= index.containerCount) {
          const rank = slot - index.containerCount;
          if (model.regionByRank[rank] === part && visibleRank(index, camera, rank, margin)) {
            cost += measuredOutline(id, level, margin);
          }
        }
      }
    } else if (level !== OPEN) {
      for (const rank of region.rows) {
        if (cost > limit) {
          break;
        }
        const id = idAtSlot(index.snapshot, index.containerCount + rank);
        if (selected.has(id) && visibleRank(index, camera, rank, margin)) {
          cost += measuredOutline(id, level, margin);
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
    return instanceCount(id);
  }
  function visit(
    part: number,
    level: number,
    margin: number,
    out?: string[],
    guides?: string[],
  ): number {
    let count = 0;
    if (fields[part]) {
      const price = field(part);
      count = margin ? price.wide : price.cost;
      if (out) {
        for (const page of price.visible) {
          out.push(page.id);
          if (page.grid) {
            guides!.push(page.grid);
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
          if (typeof page.decor === 'string') {
            count += submit(page.decor, out);
          } else {
            for (const id of page.decor) {
              count += submit(id, out);
            }
          }
        }
      }
    }
    return count;
  }

  function measuredCost(part: number, level: number, margin: number, limit: number) {
    const body = visit(part, level, margin);
    // Full is optional. The minimum summary still needs an exact price
    // even when it exceeds the budget, for requiredInstances.
    const remaining = level === FULL ? limit - body : Infinity;
    return remaining < 0 ? body : body + selectedCost(part, level, margin, remaining);
  }

  function traceMissing(cost: number, limit: number, start: number, end: number) {
    for (let i = start; i < end && cost <= limit; i++) {
      cost += highlights.objectCost(missing[i]!, 'full', camera.mode, index);
    }
    return cost;
  }

  const prices = {
    cost(part: number, level: number, wide: boolean, limit = budget, bandLimit = Infinity) {
      missingCount = 0;
      let total = measuredCost(part, level, wide ? band : 0, limit);
      const count = missingCount;
      if (!count) {
        return total;
      }
      // A cold visible contour also consumes space in the band. Skip it
      // when already priced incoming rows leave no room to admit the leaf.
      if (total <= limit && bandLimit !== Infinity) {
        const expanded = measuredCost(part, FULL, band, bandLimit);
        bandLimit -= expanded - total;
      }
      total = traceMissing(total, Math.min(limit, bandLimit), 0, count);
      return total > bandLimit && total <= limit ? NaN : total;
    },
    focusCredit(part: number, wide: boolean) {
      if (part !== cursor || origin === null || rank < 0 || interaction.selected.has(origin)) {
        return 0;
      }
      // Only a leaf upgrade can call this. Its fallback stays in place,
      // and the new object may already cost more than the old outline.
      const known = highlights.knownFullCost(origin, camera.mode);
      if (focused) {
        const cost = accepted.cost - (known ?? 0);
        if (!wide) {
          return cost;
        }
        const reserve =
          known === undefined || visibleRank(index, camera, rank, -band)
            ? 0
            : Math.max(0, accepted.fallback - known);
        return cost + accepted.reserve - reserve;
      }
      if (!wide || !visibleRank(index, camera, rank, band)) {
        return 0;
      }
      return (
        accepted.cost + accepted.reserve - Math.max(accepted.cost, accepted.fallback, known ?? 0)
      );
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
  function ready(inputsCurrent?: () => boolean) {
    highlights.checkActive();
    return renderer.state === 'ready' && !renderer.contextLost && (inputsCurrent?.() ?? true);
  }
  let choice: Selection;
  let step: ReturnType<typeof transition.prepare>;
  let activeCost = 0;
  let otherCost = 0;
  let rowsB = 0;

  // A retained cut can now be too expensive, even at the same camera.
  // Reserve its projected focus as if it were about to take control.
  function mandatory(cut: Cut): number {
    if (cut === choice) {
      return choice.cost;
    }
    let count = 0;
    for (const i of cut.active) {
      count += measuredCost(i, cut.level[i]!, 0, budget - count);
      if (count > budget) {
        return count;
      }
    }
    if (origin !== null && index.slots.has(origin)) {
      let i = model.root;
      while (next[i]! >= 0 && cut.level[next[i]!]) {
        i = next[i]!;
      }
      const state = cut.level[i]!;
      const exact = focused && presentsObject(i, state);
      const id = exact ? origin : regions[i]!.id;
      if (!interaction.selected.has(id)) {
        count += exact ? measuredOutline(id, state, 0) : outline(id, state, 0);
      }
    }
    return count;
  }

  // Both sides can be retained while a third destination waits. Collect
  // their page and cached outline costs before tracing either side.
  function priceTransition(pair: NonNullable<typeof step>): boolean {
    missingCount = 0;
    let costA = mandatory(pair.a);
    if (costA > budget) {
      return false;
    }
    const split = missingCount;
    let costB = mandatory(pair.b);
    if (costB > budget) {
      return false;
    }
    costA = traceMissing(costA, budget, 0, split);
    if (costA > budget) {
      return false;
    }
    costB = traceMissing(costB, budget, split, missingCount);
    if (costB > budget) {
      return false;
    }
    activeCost = pair.active === 'a' ? costA : costB;
    otherCost = pair.active === 'a' ? costB : costA;
    return true;
  }

  function collect(cut: Pick<Cut, 'level' | 'active'>, out: string[], grid: string[]) {
    out.length = blocks.length = grid.length = 0;
    let parts = cut.active;
    if (cut === choice) {
      // Only a new destination can still be in selection priority order.
      otherParts.length = parts.length;
      for (let i = 0; i < parts.length; i++) {
        otherParts[i] = parts[i]!;
      }
      sortIndices(otherParts, regions.length);
      parts = otherParts;
    }
    for (const i of parts) {
      visit(i, cut.level[i]!, 0, out, grid);
    }
    for (const id of blocks) {
      out.push(id);
    }
  }

  function prepend(out: string[], grid: string[]) {
    out.length += grid.length;
    out.copyWithin(grid.length, 0, out.length - grid.length);
    for (let i = 0; i < grid.length; i++) {
      out[i] = grid[i]!;
    }
  }

  return {
    get selection(): Selection {
      return choice;
    },
    get blend(): DetailBlend | undefined {
      return step?.weightB ? blend : undefined;
    },
    get expectedB(): number {
      return rowsB;
    },
    reset(): void {
      transition.reset();
    },
    get transitioning(): boolean {
      return transition.running;
    },
    commit(): void {
      transition.commit(choice, step);
    },
    prepare(
      marginCss: number,
      now: number,
      reduced: boolean,
      previous?: Selection,
      shown?: RegionView,
    ): RegionView {
      pass++;
      stroke = marginCss;
      band = reserveMargin(camera);
      resetFocus();
      choice = selector.select(camera, budget, interaction.intent, prices, previous);
      step = transition.prepare(camera, choice, now, reduced);
      if (step) {
        if (priceTransition(step)) {
          blend.weightB = step.weightB;
          blend.active = step.active;
          return views.prepare(camera, step.active === 'a' ? step.a : step.b, shown);
        }
        step = undefined;
      }
      activeCost = choice.cost;
      return views.prepare(camera, choice, shown);
    },
    append(view: RegionView, out: string[], inputsCurrent?: () => boolean): number | null {
      rowsB = 0;
      const double = !!step?.weightB;
      const a = !double || blend.active === 'a';
      const main = a ? out : blend.chunksB;
      const other = a ? blend.chunksB : out;
      const lines = double ? blend.highlights : main;
      if (double) {
        lines.length = 0;
        collect(a ? step!.b : step!.a, other, otherGrid);
      }
      collect(view, main, mainGrid);
      highlights.appendLod(view, camera.mode, visibleGround, 'mandatory', lines, lines.length);
      // A lazy contour upload can fail or lose the context before draw().
      if (!ready(inputsCurrent)) {
        return null;
      }
      let count = total(main) + (double ? total(lines) : 0);
      let secondary = double ? total(other) : 0;
      check(
        count === activeCost && count <= budget && (!double || secondary <= otherCost),
        'Inconsistent mandatory instance count',
      );
      for (const layer of OPTIONAL) {
        if (layer === 'grid') {
          const cost = total(mainGrid);
          const extra = double ? total(otherGrid) : 0;
          if (count + cost <= budget && (!double || otherCost + extra <= budget)) {
            if (cost) {
              prepend(main, mainGrid);
              count += cost;
            }
            if (extra) {
              prepend(other, otherGrid);
              secondary += extra;
            }
          }
          continue;
        }
        const start = lines.length;
        highlights.appendLod(view, camera.mode, visibleGround, layer, lines, start, budget - count);
        if (!ready(inputsCurrent)) {
          return null;
        }
        const cost = total(lines, start);
        if (count + cost > budget) {
          lines.length = start;
        } else {
          count += cost;
        }
      }
      rowsB = a ? secondary : count;
      return count + secondary;
    },
  };
}
const OPTIONAL = ['hover', 'grid', 'debug'] as const;
