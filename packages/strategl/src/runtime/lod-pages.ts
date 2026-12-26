import type { EdgeHighlight, RequestedEdge } from './routing.js';
import { check, typedArrayLength } from '../guards.js';
import type { InteractionPresentation } from '../interaction/controller.js';
import { idAtSlot, type TargetIndex } from '../interaction/target-index.js';
import { COARSE, FULL, OPEN, SUMMARY } from '../layout/detail.js';
import type { Bounds, Chunk } from '../layout/snapshot.js';
import type { RenderChunk, RenderFrame } from '../render/backend.js';
import { SEGMENT_STRIDE } from '../render/descriptors.js';
import type { DetailBlend, OwnedWebGL2Backend } from '../render/webgl2.js';
import type { CameraView, ViewportCamera } from '../viewport/camera.js';
import type { ViewMode } from '../viewport/geometry.js';
import { sortIndices } from '../viewport/frustum.js';
import { createDetailTransition, type Cut, type DetailHistory } from './detail-transition.js';
import { Openings, createWallSelection } from './wall-selection.js';
import { indexPages } from './page-index.js';
import type { WallPage } from './boundaries.js';
import type { GroundContour, RuntimeHighlights } from './highlights.js';
import type { ChunkInstances, InstancePage } from './instances.js';
import type { PlacementOverlay } from './placement-overlay.js';
import type { PyramidCache } from './pyramid-cache.js';
import { createRegionView, type RegionView } from './region-view.js';
import {
  createSelector,
  remapSelection,
  type ProbeConditions,
  type RuntimeSummaryTree,
  type Selection,
} from './selector.js';
import { EMPTY_BLOCKS, type LazyTilePrice, type SummaryPages } from './summary-pages.js';
import {
  intersects,
  pyramidMargin,
  reserveMargin,
  visibleGround as intersectsGround,
  visiblePyramidVolume,
  visibleRank,
} from './visibility.js';

export interface GroundPage extends GroundContour {
  readonly id: string;
  readonly bounds: Bounds;
  readonly grid: string | undefined;
}

export interface LazyGroundPrice {
  readonly bounds: Bounds;
  readonly count: number;
  readonly perimeter: number;
}

export interface DetailPage {
  readonly chunk?: number;
  readonly bounds: Bounds;
  readonly plan: string;
  readonly coarse: string;
  readonly full?: {
    readonly volume: string;
    readonly decor: InstancePage['decor'];
  };
}

const EMPTY_GROUND: readonly GroundPage[] = /* @__PURE__ */ Object.freeze([]);
export const EMPTY_DETAIL: readonly DetailPage[] = /* @__PURE__ */ Object.freeze([]);

type DetailPageAction<T> = (
  part: number,
  pageIndex: number,
  mode: ViewMode,
  level: number,
  needVolume: boolean,
  needDecor: boolean,
) => T;

export interface LazyGraphPages {
  priceGround(part: number): readonly LazyGroundPrice[];
  getGroundTile(part: number, tileIndex: number): GroundPage | undefined;
  ensureGroundTile(part: number, tileIndex: number): GroundPage;
  priceGrid(gridId: string): number;
  ensureGrid(gridId: string): void;
  priceSummaryBlocks(part: number, mode: ViewMode): readonly LazyTilePrice[];
  ensureSilhouette(part: number): void;
  ensureSummaryBlocks(part: number, mode: ViewMode): void;
  detailPages(part: number): readonly DetailPage[];
  readonly priceDetailPage: DetailPageAction<number>;
  readonly ensureDetailPage: DetailPageAction<void>;
}

export interface DeferredPages {
  price(id: string, palette: RenderFrame['palette']): number | undefined;
  ensure(ids: readonly string[], ready: () => boolean): void;
}

export interface LodPages {
  readonly budget: number;
  readonly summary: SummaryPages;
  readonly ground: readonly (readonly GroundPage[] | undefined)[];
  readonly detail: readonly (readonly DetailPage[] | undefined)[];
  readonly walls?: ReadonlyMap<number, readonly WallPage[]>;
  readonly lazy?: LazyGraphPages;
  readonly deferred?: DeferredPages;
}

export interface LodPageBuilder {
  readonly detail: readonly (readonly DetailPage[] | undefined)[];
  addGround(
    part: number,
    id: string,
    origin: Float64Array,
    bounds: Bounds,
    page: RenderChunk,
    contour?: number[],
  ): void;
  addGroundPage(part: number, page: GroundPage): void;
  addTerminal(part: number, page: DetailPage): void;
  addDetails(index: number, chunk: Chunk, draw: ChunkInstances): void;
  prepareDetails(
    chunks: ReadonlyMap<number, Chunk>,
    previous: readonly ChunkInstances[],
    updated: ReadonlyMap<number, ChunkInstances>,
  ): () => void;
  finish(summary: SummaryPages): LodPages;
}

function detailPage(
  index: number,
  chunk: Chunk,
  { ordinals, portTops }: ChunkInstances,
  page: InstancePage,
): DetailPage {
  const { first, end, plan, coarse, full, decor } = page;
  check(typeof plan === 'string', 'Expected a disjoint grid page');
  let minU = Infinity;
  let minV = Infinity;
  let maxU = -Infinity;
  let maxV = -Infinity;
  let maxHeightZ = 0;
  const count = typedArrayLength(chunk.nodes.entityIndex);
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
  return { chunk: index, bounds, plan, coarse, full: { volume: full, decor } };
}

/** Every page has a single activation condition. Shared summary pages occur
 * only on ancestor paths, so they cannot coexist in a complete cut. */
export function createLodPages(
  budget: number,
  register: (id: string, page: RenderChunk) => void,
  lazy?: LazyGraphPages,
  walls?: ReadonlyMap<number, readonly WallPage[]>,
): LodPageBuilder {
  const ground: GroundPage[][] = [];
  const detail: DetailPage[][] = [];
  return {
    detail,
    addGround(
      part: number,
      id: string,
      origin: Float64Array,
      bounds: Bounds,
      page: RenderChunk,
      contour?: number[],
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
      const polylines = page.polylines!.filter((line) => line.color !== 'hairline');
      // Each grid ground page owns a single clipped fragment and no routes.
      (ground[part] ??= []).push({
        id,
        bounds,
        grid,
        originU: origin[0]!,
        originV: origin[1]!,
        perimeter: contour
          ? contour.length
            ? new Float64Array(contour)
            : undefined
          : polylines[0]?.segments,
      });
      register(id, { ...page, polylines });
    },
    addGroundPage(part: number, page: GroundPage): void {
      (ground[part] ??= []).push(page);
    },
    addTerminal(part: number, page: DetailPage): void {
      (detail[part] ??= []).push(page);
    },
    addDetails(index, chunk, draw) {
      for (const page of draw.pages) {
        (detail[page.region] ??= []).push(detailPage(index, chunk, draw, page));
      }
    },
    prepareDetails(chunks, previous, updated) {
      // A terminal can span multiple chunks. Preserve the pages of the
      // other chunks and the submission order of a fresh installation.
      const changed = new Map<number, DetailPage[]>();
      function pages(region: number) {
        let list = changed.get(region);
        if (!list) {
          list = detail[region]?.filter((page) => !chunks.has(page.chunk!)) ?? [];
          changed.set(region, list);
        }
        return list;
      }
      for (const [index, chunk] of chunks) {
        for (const page of previous[index]!.pages) {
          pages(page.region);
        }
        const draw = updated.get(index)!;
        for (const page of draw.pages) {
          pages(page.region).push(detailPage(index, chunk, draw, page));
        }
      }
      for (const list of changed.values()) {
        list.sort((a, b) => a.chunk! - b.chunk!);
      }
      return () => {
        for (const [region, list] of changed) {
          detail[region] = list;
        }
      };
    },
    finish(summary: SummaryPages): LodPages {
      return {
        budget,
        summary,
        ground,
        detail,
        ...(lazy && { lazy }),
        ...(walls?.size && { walls }),
      };
    },
  };
}

// The same view determines which probes may be repeated and which
// refusal still explains a missing roof after its packet was evicted.
interface ProbeView extends CameraView {
  readonly budget: number;
  readonly surfaceMargin: number;
  readonly stroke: number;
  readonly outline: boolean;
  readonly focusRevision: number;
  readonly focusOrigin: string | null;
  readonly reveal: string | null;
  readonly selectionRevision: number;
  readonly revision: number;
  readonly cost: number;
  readonly refused: boolean;
  readonly requiredInstances: number | null;
}

export interface LodHistory {
  readonly model: RuntimeSummaryTree;
  readonly selection: Selection;
  readonly transition: DetailHistory | undefined;
  readonly probe: ProbeView | undefined;
}

function resumeHistory(
  history: LodHistory,
  index: TargetIndex,
  transition: ReturnType<typeof createDetailTransition>,
) {
  check(index.storage === 'pyramid', 'Expected pyramid history');
  const { selection, remap } = remapSelection(history.selection, history.model, index.snapshot);
  if (history.transition) {
    transition.restore(history.transition, selection, remap);
  }
  return selection;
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
  interaction: Pick<
    InteractionPresentation,
    'intent' | 'focusOrigin' | 'selected' | 'selectionRevision' | 'reveal' | 'focusAncestors'
  >,
  fromOverview = false,
  isCurrent: () => boolean = () => true,
  history?: LodHistory,
  awaitingCoverage?: PyramidCache['awaitingCoverage'],
) {
  const { summary, ground, detail, budget, lazy, deferred } = pages;
  const model: RuntimeSummaryTree = summary.overview.model;
  const { regions } = model;
  const selector = createSelector(index, model);
  const views = createRegionView(index, summary.overview);
  const blocks: string[] = [];
  const transition = createDetailTransition(index, model);
  let committed = history && resumeHistory(history, index, transition);
  let probe = history?.probe;
  let demandKey = probe?.revision ?? 0;
  let surfaceMargin = 0;
  if (!history && fromOverview) {
    // Rebind the successful summary by its identity in the new model.
    // Neither target slots nor part ordinals survive the handoff.
    const level = new Uint8Array(regions.length);
    level[model.root] = SUMMARY;
    transition.commit({ level, active: [model.root], requiredInstances: null }, undefined);
  }
  const mainGrid: string[] = [];
  const otherGrid: string[] = [];
  const mandatoryLines: string[] = [];
  const hoverLines: string[] = [];
  const otherParts: number[] = [];
  const blend = {
    chunksB: [] as string[],
    highlights: [] as string[],
    weightB: 0,
    active: 'a' as 'a' | 'b',
    submittedB: 0,
  };
  const blockTrees: (ReturnType<typeof indexPages> | null | undefined)[] | undefined =
    index.storage === 'pyramid'
      ? undefined
      : lazy
        ? new Array<ReturnType<typeof indexPages> | null | undefined>(regions.length)
        : summary.blocks.map((pages) => indexPages(pages ?? EMPTY_BLOCKS) ?? null);
  let pass = 0;
  let stroke = 0;
  let band = 0;

  // Only one path can change the focused outline. Advance the cursor with
  // accepted replacements, including when a promoted entity changes parent.
  const path: number[] = [];
  const fallback: number[] = [];
  let deepest = 0;
  let origin: string | null = null;
  let rank = -1;
  let cursor = -1;
  let pending = -1;
  let focused = false;
  let reveal: string | null = null;
  let revealRegion = -1;
  let revealObject = false;
  let focusId: string | null = null;
  let focusedReveal = false;
  function resetFocus() {
    cursor = pending = model.root;
    let id = interaction.focusOrigin;
    if (index.storage === 'pyramid') {
      if (id !== null && !index.slots.has(id)) {
        id = null;
        for (const ancestor of interaction.focusAncestors) {
          if (index.slots.has(ancestor)) {
            id = ancestor;
            break;
          }
        }
      }
      reveal = interaction.reveal;
      const slot = reveal === null ? undefined : index.slots.get(reveal);
      revealRegion = -1;
      if (slot !== undefined) {
        const row = slot - index.containerCount;
        revealObject = row >= 0;
        if (!revealObject) {
          revealRegion = model.regionByFragment[index.primaryFragments[slot]!]!;
        } else if (
          index.snapshot.addresses[row]!.source === 'object' &&
          visibleRank(index, camera, row)
        ) {
          revealRegion = model.regionByRank[row]!;
        }
      }
    }
    if (id !== origin) {
      origin = id;
      rank = -1;
      path.length = 0;
      const slot = id === null ? undefined : index.slots.get(id);
      if (slot !== undefined) {
        const row = slot - index.containerCount;
        rank = row < 0 ? -1 : index.storage === 'snapshot' ? (index.peak?.rank ?? row) : row;
        let part =
          rank < 0
            ? model.regionByFragment[index.primaryFragments[slot]!]!
            : model.regionByRank[row]!;
        while (part !== model.root) {
          path.push(part);
          part = regions[part]!.parent;
        }
        path.push(model.root);
      }
    }
    deepest = path.length;
    focused = id !== null && index.slots.has(id) && rank >= 0 && visibleRank(index, camera, rank);
  }

  // The field and its highlight have identical clipping. Charge both from
  // the same pages once per primary, even on a deep technical focus path.
  function createField(surfaces: readonly GroundPage[], entries?: readonly LazyGroundPrice[]) {
    return {
      entries,
      query: indexPages(entries ?? surfaces),
      visible: [] as GroundPage[],
      visibleIndices: [] as number[],
      pass: -1,
      emitted: false,
      cost: 0,
      wide: 0,
      perimeter: 0,
      widePerimeter: 0,
    };
  }
  type FieldState = ReturnType<typeof createField>;
  const fields = lazy
    ? new Array<FieldState | undefined>(regions.length)
    : ground.map((pages) => (pages?.length ? createField(pages) : undefined));
  function hasField(part: number): boolean {
    return lazy ? regions[part]!.kind === 'primary' : fields[part] !== undefined;
  }
  function pageCost(id: string): number {
    return deferred?.price(id, frame.palette) ?? renderer.instanceCount(id, frame);
  }
  function field(part: number, needPages = false): FieldState {
    const child = part !== model.root ? lazy : undefined;
    const surfaces = ground[part] ?? EMPTY_GROUND;
    const price = (fields[part] ??= createField(surfaces, child?.priceGround(part)));
    if (price.pass !== pass) {
      price.pass = pass;
      price.cost = price.wide = price.perimeter = price.widePerimeter = 0;
      const { entries } = price;
      let count = 0;
      const patches = price.query?.(camera, pass, stroke + band);
      const n = patches?.length ?? entries?.length ?? surfaces.length;
      for (let i = 0; i < n; i++) {
        const idx = patches ? patches[i]! : i;
        const entry = entries?.[idx];
        const bounds = entry ? entry.bounds : surfaces[idx]!.bounds;
        if (!intersects(camera, bounds, stroke + band)) {
          continue;
        }
        const built = child ? child.getGroundTile(part, idx) : surfaces[idx]!;
        const cost = built ? pageCost(built.id) : entry!.count;
        const perimeter = built
          ? (built.perimeter?.length ?? 0) / SEGMENT_STRIDE
          : entry!.perimeter;
        price.wide += cost;
        price.widePerimeter += perimeter;
        if (intersects(camera, bounds, stroke)) {
          price.cost += cost;
          price.perimeter += perimeter;
          if (child) {
            price.visibleIndices[count++] = idx;
          } else {
            price.visible[count++] = built!;
          }
        }
      }
      if (child) {
        price.visibleIndices.length = count;
        price.emitted = false;
      } else {
        price.visible.length = count;
      }
    }
    if (child && needPages && !price.emitted) {
      for (let i = 0; i < price.visibleIndices.length; i++) {
        const page = child.ensureGroundTile(part, price.visibleIndices[i]!);
        if (!ready()) {
          price.visible.length = 0;
          price.pass = -1;
          return price;
        }
        price.visible[i] = page;
      }
      price.visible.length = price.visibleIndices.length;
      price.emitted = true;
    }
    return price;
  }

  function visibleGround(fragment: number) {
    return field(model.regionByFragment[fragment]!, true).visible;
  }

  function outline(id: string, level: number, margin: number) {
    const slot = index.slots.get(id)!;
    if (slot < index.containerCount) {
      const price = field(model.regionByFragment[index.primaryFragments[slot]!]!);
      return margin ? price.widePerimeter : price.perimeter;
    }
    return highlights.objectCost(id, level === FULL ? 'full' : 'coarse', camera.mode, index);
  }
  const accepted = { cost: 0, reserve: 0 };
  const proposal = { cost: 0, reserve: 0 };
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

  function presentsReveal(state: number | undefined): boolean {
    return revealObject ? state === COARSE : !!state;
  }

  function focusedId(part: number, state: number): string {
    return focused && presentsObject(part, state) ? origin! : regions[part]!.id;
  }

  function representative(level: Uint8Array, part: number): string | null {
    if (presentsReveal(level[revealRegion])) {
      return reveal;
    }
    if (!path.length || !level[part]) {
      return null;
    }
    return focusedId(part, level[part]);
  }

  function focusPart(cut: Cut) {
    if (presentsReveal(cut.level[revealRegion])) {
      return revealRegion;
    }
    let at = path.length - 1;
    while (at > 0 && cut.level[path[at - 1]!]) {
      at--;
    }
    return path[at] ?? model.root;
  }

  function focusCost(
    levelOf: (i: number) => number,
    changed: number,
    inBand: (i: number) => boolean,
  ) {
    pending = cursor;
    const revealed = revealRegion >= 0 ? levelOf(revealRegion) : 0;
    if (presentsReveal(revealed)) {
      proposal.cost = focusOutline(reveal!, revealed, 0);
      proposal.reserve = focusOutline(reveal!, revealed, band) - proposal.cost;
    } else if (origin === null || !index.slots.has(origin)) {
      proposal.cost = proposal.reserve = 0;
    } else if (changed !== cursor) {
      proposal.cost = accepted.cost;
      proposal.reserve = accepted.reserve;
    } else {
      // The path runs from the target to the root. Cache each physical
      // fallback once, even if a series of probes cannot afford it.
      while (deepest > 0 && levelOf(path[deepest - 1]!)) {
        const part = path[--deepest]!;
        const owner = regions[part]!;
        const prior = part === model.root ? 0 : fallback[deepest + 1]!;
        if (owner.kind === 'primary' || part === model.root) {
          const perimeter = focusOutline(owner.id, SUMMARY, band);
          fallback[deepest] = intersects(camera, owner.bounds, -band)
            ? perimeter
            : Math.max(prior, perimeter);
        } else {
          fallback[deepest] = prior;
        }
      }
      // A sibling probe can expose a shorter prefix than the previous one.
      let at = deepest;
      if (!levelOf(path[at]!)) {
        let end = path.length - 1;
        while (at < end) {
          const mid = (at + end) >>> 1;
          if (levelOf(path[mid]!)) {
            end = mid;
          } else {
            at = mid + 1;
          }
        }
      }
      pending = path[at]!;
      const child = path[at - 1] ?? -1;
      const state = levelOf(pending);
      const id = focusedId(pending, state);
      const exact = rank >= 0 && id === origin;
      proposal.cost = focusOutline(id, state, 0);
      // At the edge the target can leave or return. Carry the largest
      // fallback on the active path up to the nearest primary that cannot
      // leave during this pan. Technical parts keep their logical owner.
      let wide =
        exact && visibleRank(index, camera, rank, -band)
          ? proposal.cost
          : Math.max(proposal.cost, fallback[at]!);
      // A child and then its peak can enter under an already open parent.
      const incoming = state === OPEN && child >= 0 && inBand(child);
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

  // The outermost selected wrapper is present whenever a descendant
  // can be drawn. It pays for one shared contour, even under focus.
  const shared = new Map<readonly string[], string>();
  let sharedRevision = -1;
  function ownsOutline(id: string) {
    const group = highlights.docked?.get(id);
    if (!group) {
      return true;
    }
    if (sharedRevision !== interaction.selectionRevision) {
      sharedRevision = interaction.selectionRevision;
      shared.clear();
    }
    let first = shared.get(group);
    if (first === undefined) {
      first = group.find((member) => interaction.selected.has(member))!;
      shared.set(group, first);
    }
    return first === id;
  }
  function selectedCost(part: number, level: number, margin: number) {
    const region = regions[part]!;
    const selected = interaction.selected;
    if (!selected.size) {
      return 0;
    }
    let cost =
      region.kind === 'primary' && selected.has(region.id) && ownsOutline(region.id)
        ? outline(region.id, level, margin)
        : 0;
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
    return pageCost(id);
  }
  function visit(
    part: number,
    level: number,
    margin: number,
    out?: string[],
    guides?: string[],
  ): number {
    let count = 0;
    if (hasField(part)) {
      const price = field(part, out !== undefined);
      if (out && !ready()) {
        return 0;
      }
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
        if (out) {
          const id = summary.peakPage(part, camera.mode);
          if (!ready()) {
            return 0;
          }
          out.push(id);
        } else if (lazy) {
          count += 1;
        } else {
          count += pageCost(summary.peakPage(part, camera.mode));
        }
      }
      if (lazy && !out) {
        const priced = lazy.priceSummaryBlocks(part, camera.mode);
        let tree = blockTrees?.[part];
        if (blockTrees && tree === undefined) {
          tree = indexPages(priced) ?? null;
          blockTrees[part] = tree;
        }
        const visible = tree?.(camera, pass, band);
        for (let i = 0, n = visible?.length ?? priced.length; i < n; i++) {
          const tile = priced[visible ? visible[i]! : i]!;
          if (intersects(camera, tile.bounds, margin)) {
            count += tile.count;
          }
        }
      } else {
        lazy?.ensureSummaryBlocks(part, camera.mode);
        if (!ready()) {
          return 0;
        }
        const tiles = summary.blocks[part] ?? EMPTY_BLOCKS;
        let tree = blockTrees?.[part];
        if (blockTrees && tree === undefined) {
          tree = indexPages(tiles) ?? null;
          blockTrees[part] = tree;
        }
        const visible = tree?.(camera, pass, band);
        for (let i = 0, n = visible?.length ?? tiles.length; i < n; i++) {
          const page = tiles[visible ? visible[i]! : i]!;
          if (intersects(camera, page.bounds, margin)) {
            count += submit(page[camera.mode], out && blocks);
          }
        }
      }
    } else if (level !== OPEN) {
      const pages = lazy ? lazy.detailPages(part) : (detail[part] ?? EMPTY_DETAIL);
      for (let i = 0; i < pages.length; i++) {
        const page = pages[i]!;
        const volumeVisible = intersects(camera, page.bounds, margin);
        const decorVisible = level === FULL && intersects(camera, page.bounds, stroke + margin);
        if (!volumeVisible && !decorVisible) {
          continue;
        }
        if (lazy) {
          if (!out) {
            count += lazy.priceDetailPage(part, i, camera.mode, level, volumeVisible, decorVisible);
            continue;
          }
          lazy.ensureDetailPage(part, i, camera.mode, level, volumeVisible, decorVisible);
          if (!ready()) {
            return 0;
          }
        }
        if (volumeVisible) {
          count += submit(
            camera.mode === 'plan' ? page.plan : level === FULL ? page.full!.volume : page.coarse,
            out,
          );
        }
        if (decorVisible) {
          const decor = page.full!.decor;
          if (typeof decor === 'string') {
            count += submit(decor, out);
          } else {
            for (const id of decor) {
              count += submit(id, out);
            }
          }
        }
      }
    }
    return count;
  }

  const walls = pages.walls && createWallSelection(pages.walls, regions, camera, pageCost);
  const prices = {
    walls,
    cost(part: number, level: number, wide: boolean) {
      const margin = wide ? band : 0;
      return visit(part, level, margin) + selectedCost(part, level, margin);
    },
    focusCost,
    accept() {
      cursor = pending;
      accepted.cost = proposal.cost;
      accepted.reserve = proposal.reserve;
    },
  };
  function total(ids: readonly string[], start = 0): number {
    let cost = 0;
    for (let i = start; i < ids.length; i++) {
      cost += renderer.instanceCount(ids[i]!, frame);
    }
    return cost;
  }
  function gridCost(ids: string[]): number {
    if (!lazy) {
      return total(ids);
    }
    let cost = 0;
    let kept = 0;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      const segments = lazy.priceGrid(id);
      if (segments) {
        ids[kept++] = id;
        cost += segments;
      }
    }
    ids.length = kept;
    return cost;
  }
  let appendIntact: (() => boolean) | undefined;
  function ready() {
    // The engine's submission guard already checks the context. A query can
    // withdraw this cut, so verify its owner after the last external call.
    return (
      (appendIntact ? appendIntact() : renderer.state === 'ready' && !renderer.contextLost) &&
      isCurrent()
    );
  }
  let choice: Selection;
  let step: ReturnType<typeof transition.prepare>;
  let activeCost = 0;
  let otherCost = 0;
  let rowsB = 0;
  let remaining = 0;
  let edgeStatus: EdgeHighlight['status'] | undefined;
  const used: number[] = [];

  function sameView(view: ProbeView): boolean {
    return (
      view.mode === camera.mode &&
      view.centerU === camera.centerU &&
      view.centerV === camera.centerV &&
      view.zoom === camera.zoom &&
      view.widthCss === camera.widthCss &&
      view.heightCss === camera.heightCss &&
      view.budget === budget &&
      view.surfaceMargin === surfaceMargin &&
      view.stroke === stroke &&
      view.outline === (frame.palette?.outline[3] !== 0) &&
      view.focusRevision === interaction.intent.revision &&
      view.focusOrigin === interaction.focusOrigin &&
      view.reveal === interaction.reveal &&
      view.selectionRevision === interaction.selectionRevision
    );
  }

  // This storage belongs to the new projection. A staged replacement must
  // never edit the previous frame's view before it has drawn successfully.
  const snapshot = {
    mode: camera.mode,
    centerU: 0,
    centerV: 0,
    zoom: 0,
    widthCss: 0,
    heightCss: 0,
    budget,
    surfaceMargin: 0,
    stroke: 0,
    outline: false,
    focusRevision: 0,
    focusOrigin: null as string | null,
    reveal: null as string | null,
    selectionRevision: 0,
    revision: 0,
    cost: 0,
    refused: false,
    requiredInstances: null as number | null,
  };
  function commitView(): void {
    snapshot.mode = camera.mode;
    snapshot.centerU = camera.centerU;
    snapshot.centerV = camera.centerV;
    snapshot.zoom = camera.zoom;
    snapshot.widthCss = camera.widthCss;
    snapshot.heightCss = camera.heightCss;
    snapshot.surfaceMargin = surfaceMargin;
    snapshot.stroke = stroke;
    snapshot.outline = frame.palette?.outline[3] !== 0;
    snapshot.focusRevision = interaction.intent.revision;
    snapshot.focusOrigin = interaction.focusOrigin;
    snapshot.reveal = interaction.reveal;
    snapshot.selectionRevision = interaction.selectionRevision;
    snapshot.revision = demandKey;
    snapshot.cost = choice.cost;
    snapshot.refused = selector.roofRefused;
    snapshot.requiredInstances = choice.requiredInstances;
    probe = snapshot;
  }

  // An open part supplies all child summaries. A closed summary needs
  // only its parent's packet, except at the root. Keep both sides and
  // the admitted destination until the last frame of a reversal.
  function retain(cut: Cut, first?: Cut, second?: Cut) {
    for (const i of cut.active) {
      const threshold = i === model.root ? 0 : SUMMARY;
      if (
        cut.level[i]! > threshold &&
        !(first && first.level[i]! > threshold) &&
        !(second && second.level[i]! > threshold)
      ) {
        used.push(regions[i]!.partId!);
      }
    }
  }

  // A retained cut can now be too expensive, even at the same camera.
  // Reserve its projected focus as if it were about to take control.
  function mandatory(cut: Cut): number {
    if (cut === choice) {
      return choice.cost;
    }
    let count = 0;
    for (const i of cut.active) {
      count += prices.cost(i, cut.level[i]!, false);
    }
    if (walls) {
      count += walls.visit(cut);
    }
    const part = focusPart(cut);
    const id = representative(cut.level, part);
    if (id !== null) {
      count += focusOutline(id, cut.level[part]!, 0);
    }
    return count;
  }

  const mainOpenings = new Openings();
  const otherOpenings = new Openings();
  function collect(
    cut: Pick<Cut, 'level' | 'active'>,
    out: string[],
    grid: string[],
    openings: Openings,
    edge?: RequestedEdge,
  ) {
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
      if (!ready()) {
        return 0;
      }
    }
    const delta = walls?.visit(cut, out, edge?.doors, openings) ?? 0;
    for (const id of blocks) {
      out.push(id);
    }
    deferred?.ensure(out, ready);
    return delta;
  }

  function prepend(out: string[], grid: string[]) {
    out.length += grid.length;
    out.copyWithin(grid.length, 0, out.length - grid.length);
    for (let i = 0; i < grid.length; i++) {
      out[i] = grid[i]!;
    }
  }

  return {
    get history(): LodHistory | undefined {
      return committed && { model, selection: committed, transition: transition.history, probe };
    },
    get coverage(): ProbeConditions {
      return selector.coverage;
    },
    get demandKey(): number {
      return demandKey;
    },
    get used(): readonly number[] {
      return used;
    },
    get demand(): readonly number[] {
      return selector.demand;
    },
    get focusId(): string | null {
      return focusId;
    },
    get focusedReveal(): boolean {
      return focusedReveal;
    },
    get revealDeferred(): boolean {
      return choice.requiredInstances !== null || selector.focusDeferred;
    },
    get selection(): Selection {
      return choice;
    },
    get blend(): DetailBlend | undefined {
      return step?.weightB ? blend : undefined;
    },
    get mandatoryRemaining(): number {
      return budget - activeCost;
    },
    get remaining(): number {
      return remaining;
    },
    get edgeStatus(): EdgeHighlight['status'] | undefined {
      return edgeStatus;
    },
    get expectedB(): number {
      return rowsB;
    },
    reset(changedRegions?: Iterable<number>): void {
      transition.reset();
      if (changedRegions) {
        // The same focus ID can now belong to a different terminal.
        origin = null;
        path.length = 0;
        rank = -1;
        if (blockTrees) {
          for (const region of changedRegions) {
            blockTrees[region] = undefined;
          }
        }
      }
    },
    get transitioning(): boolean {
      return transition.running;
    },
    commit(): void {
      committed = choice;
      if (index.storage === 'pyramid') {
        commitView();
      }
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
      walls?.begin(pass, stroke, band);
      resetFocus();
      surfaceMargin = index.storage === 'pyramid' ? pyramidMargin(camera, frame) : 0;
      const prior = probe && sameView(probe) ? probe : undefined;
      choice = selector.select(
        camera,
        budget,
        interaction.intent,
        prices,
        previous ?? committed,
        surfaceMargin,
        prior?.refused ? prior : undefined,
      );
      // The first visible roof changes which paths may be explored.
      // Later price changes only affect probes that exceeded the budget.
      demandKey = (probe?.revision ?? 0) + Number(!prior || (!prior.cost && choice.cost > 0));
      step = transition.prepare(camera, choice, now, reduced);
      if (
        step &&
        index.storage === 'pyramid' &&
        camera.mode === 'isometric' &&
        !intersectsGround(camera, regions[model.root]!.bounds, surfaceMargin) &&
        (!visiblePyramidVolume(camera, index.snapshot, step.a, surfaceMargin) ||
          !visiblePyramidVolume(camera, index.snapshot, step.b, surfaceMargin))
      ) {
        step = undefined;
      }
      if (step) {
        const costA = mandatory(step.a);
        const costB = mandatory(step.b);
        if (costA <= budget && costB <= budget) {
          const a = step.active === 'a';
          activeCost = a ? costA : costB;
          otherCost = a ? costB : costA;
        } else {
          step = undefined;
        }
      }
      const activeCut = step ? (step.active === 'a' ? step.a : step.b) : choice;
      if (index.storage === 'pyramid') {
        focusId = representative(activeCut.level, focusPart(activeCut));
        focusedReveal = presentsReveal(activeCut.level[revealRegion]);
        used.length = 0;
        retain(choice);
        if (step) {
          if (step.a !== choice) {
            retain(step.a, choice);
          }
          if (step.b !== choice) {
            retain(step.b, choice, step.a);
          }
        }
      }
      if (lazy) {
        for (let i = 0; i < activeCut.active.length; i++) {
          const part = activeCut.active[i]!;
          if (activeCut.level[part] === SUMMARY) {
            lazy.ensureSilhouette(part);
          }
        }
      }
      if (step) {
        const a = step.active === 'a';
        blend.weightB = step.weightB;
        blend.active = step.active;
        return views.prepare(camera, a ? step.a : step.b, shown);
      }
      activeCost = choice.cost;
      // Both an unanswered probe and a refused roof suspend background clicks.
      const uncovered =
        !choice.active.length &&
        (selector.roofRefused ||
          (awaitingCoverage?.(selector.demand, demandKey) ?? selector.demand.length > 0));
      return views.prepare(camera, choice, shown, uncovered);
    },
    append(
      view: RegionView,
      out: string[],
      intact?: () => boolean,
      edge?: RequestedEdge,
      hint?: PlacementOverlay,
    ): number | null {
      try {
        edgeStatus = undefined;
        appendIntact = intact;
        if (!ready()) {
          return null;
        }
        rowsB = 0;
        const double = !!step?.weightB;
        const a = !double || blend.active === 'a';
        const main = a ? out : blend.chunksB;
        const other = a ? blend.chunksB : out;
        const lines = double ? blend.highlights : main;
        mandatoryLines.length = 0;
        hoverLines.length = 0;
        let otherDelta = 0;
        if (double) {
          lines.length = 0;
          otherDelta = collect(a ? step!.b : step!.a, other, otherGrid, otherOpenings, edge);
          if (!ready()) {
            return null;
          }
        }
        const delta = collect(view, main, mainGrid, mainOpenings, edge);
        if (!ready()) {
          return null;
        }
        highlights.appendLod(view, camera.mode, visibleGround, 'mandatory', mandatoryLines, 0);
        // A lazy contour upload can fail or lose the context before draw().
        if (!ready()) {
          return null;
        }
        let count = total(main) + total(mandatoryLines);
        let secondary = double ? total(other) : 0;
        if (!ready()) {
          return null;
        }
        check(
          count === activeCost && count <= budget && (!double || secondary <= otherCost),
          'Inconsistent mandatory instance count',
        );
        if (hint) {
          count += hint.cost;
          check(count <= budget, 'Inconsistent placement hint cost');
        }
        let reserveB = otherCost;
        if (edge) {
          edgeStatus = edge.admit(camera, budget - count, view);
          if (edgeStatus === 'shown' || edgeStatus === 'portal') {
            if (count + edge.cost + delta > budget || secondary + otherDelta > budget) {
              edgeStatus = 'budget';
            } else {
              mainOpenings.apply(main);
              count += edge.cost + delta;
              if (double) {
                otherOpenings.apply(other);
                secondary += otherDelta;
                reserveB += otherDelta;
              }
            }
          }
        }
        for (const layer of OPTIONAL) {
          if (layer === 'grid') {
            if (frame.palette && frame.palette.hairline === null) {
              continue;
            }
            const cost = gridCost(mainGrid);
            const extra = double ? gridCost(otherGrid) : 0;
            if (
              (cost > 0 || extra > 0) &&
              count + cost <= budget &&
              (!double || reserveB + extra <= budget)
            ) {
              if (lazy) {
                for (let i = 0; i < mainGrid.length; i++) {
                  lazy.ensureGrid(mainGrid[i]!);
                }
                if (double) {
                  for (let i = 0; i < otherGrid.length; i++) {
                    lazy.ensureGrid(otherGrid[i]!);
                  }
                }
                if (!ready()) {
                  return null;
                }
              }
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
          if (layer === 'hover') {
            highlights.appendLod(
              view,
              camera.mode,
              visibleGround,
              'hover',
              hoverLines,
              0,
              budget - count,
            );
            if (!ready()) {
              return null;
            }
            const cost = total(hoverLines, 0);
            if (count + cost > budget) {
              hoverLines.length = 0;
            } else {
              count += cost;
            }
            continue;
          }
          const start = lines.length;
          highlights.appendLod(
            view,
            camera.mode,
            visibleGround,
            layer,
            lines,
            start,
            budget - count,
          );
          if (!ready()) {
            return null;
          }
          const cost = total(lines, start);
          if (count + cost > budget) {
            lines.length = start;
          } else {
            count += cost;
          }
        }
        remaining = budget - count;
        // Draw overlays bottom-to-top: target -> debug -> hover -> selected/focused -> edge.
        for (let i = 0; i < hoverLines.length; i++) {
          lines.push(hoverLines[i]!);
        }
        for (let i = 0; i < mandatoryLines.length; i++) {
          lines.push(mandatoryLines[i]!);
        }
        if (edge && (edgeStatus === 'shown' || edgeStatus === 'portal')) {
          edge.append(lines);
        }
        hint?.append(lines);
        rowsB = a ? secondary : count;
        return count + secondary;
      } finally {
        appendIntact = undefined;
      }
    },
  };
}
const OPTIONAL = ['hover', 'target', 'grid', 'debug'] as const;
