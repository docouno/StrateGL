import type { TargetIndex } from '../interaction/target-index.js';
import { COARSE, FULL, HIDDEN, OPEN, SUMMARY } from '../layout/detail.js';
import { SLOT_PITCH } from '../layout/summary-partition.js';
import type { SummaryRegion, SummaryTree } from '../layout/summary.js';
import type { CameraView, ViewportCamera } from '../viewport/camera.js';
import {
  contains,
  intersects,
  reserveMargin,
  visibleContent,
  visibleFrontier,
  visibleGround,
  visiblePyramidVolume,
  visibleRank,
} from './visibility.js';

export interface Prices {
  /** Local pages and selected outlines. The wider query includes the visible pages. */
  cost(region: number, level: number, band: boolean): number;
  /** One extra outline for the projected focus, unless already selected. */
  focusCost?(
    level: Uint8Array,
    changed: number,
    inBand: (i: number) => boolean,
  ): { readonly cost: number; readonly reserve: number };
  accept?(changed: number): void;
}

interface Focus {
  readonly id: string | null;
  readonly revision: number;
}

export interface Selection {
  readonly level: Uint8Array;
  readonly active: readonly number[];
  readonly openOrder: Uint32Array;
  readonly fullOrder: Uint32Array;
  readonly focusRegion: number;
  readonly focusRevision: number;
  readonly cost: number;
  readonly requiredInstances: number | null;
  readonly deferredExpansions: number;
  /** Root plus children examined for replacement, before viewport rejection. */
  readonly visited: number;
}

function buffer(size: number) {
  return {
    level: new Uint8Array(size),
    active: [] as number[],
    openOrder: new Uint32Array(size),
    fullOrder: new Uint32Array(size),
    focusRegion: -1,
    focusRevision: -1,
    cost: 0,
    requiredInstances: null as number | null,
    deferredExpansions: 0,
    visited: 0,
  };
}

export const OPEN_PITCH = 6;
const CLOSE_PITCH = 5.1;
const RESERVE_DENOMINATOR = 50;

function summaryThreshold(retained: number | undefined): number {
  return retained ? CLOSE_PITCH : OPEN_PITCH;
}

function reaches(pitch: number, threshold: number): boolean {
  return pitch >= threshold - 4 * Number.EPSILON * threshold;
}

export interface RuntimeSummaryRegion extends SummaryRegion {
  /** True on frontier regions whose children/objects are not loaded in memory. */
  readonly unloaded?: boolean;
}

export interface RuntimeSummaryTree extends SummaryTree {
  readonly regions: readonly RuntimeSummaryRegion[];
  /** True when terminals only supply Coarse pages (no Full detail pages). */
  readonly coarseOnly?: boolean;
}

// Walk through technical parts only. A primary contributes its whole footprint,
// even if only one corner intersects. A set of objects contributes one slot pitch.
export function visibleExtent(
  index: TargetIndex,
  regions: readonly RuntimeSummaryRegion[],
  root: number,
  camera: CameraView,
  retained?: Uint32Array,
): number {
  const part = regions[root]!;
  let best = 0;
  for (let i = root; i < part.end && best < part.extent;) {
    const child = regions[i]!;
    if (retained && !retained[i]) {
      i = child.end;
      continue;
    }
    if (i !== root && child.kind === 'primary') {
      const extent = Math.max(child.fragment.spanU, child.fragment.spanV);
      if (extent > best && intersects(camera, child.bounds)) {
        best = extent;
      }
    } else if (child.extent > best && intersects(camera, child.bounds)) {
      // In the hysteresis band an open group can have only closed children.
      // A new focus path needs an eligible terminal, even in a fully visible group.
      if ((!retained || !child.children.length) && contains(camera, child.bounds)) {
        best = child.extent;
      } else if (child.children.length) {
        i++;
        continue;
      } else if (child.unloaded) {
        // An unloaded frontier exposes its peak and summary support runs.
        // Any visible member witnesses at least one slot pitch (or peak span in a group).
        const frontier = visibleFrontier(index, child, camera);
        if (frontier) {
          const witnessed =
            child.kind === 'group' && frontier === 2 && child.peak
              ? Math.min(child.extent, Math.max(SLOT_PITCH, child.peak.spanU, child.peak.spanV))
              : Math.min(child.extent, SLOT_PITCH);
          if (witnessed > best) {
            best = witnessed;
          }
        }
      } else {
        for (const rank of child.rows) {
          if (visibleContent(index, camera, rank, 0)) {
            best = SLOT_PITCH;
            break;
          }
        }
      }
    }
    i = child.end;
  }
  return best;
}

function distance(camera: CameraView, part: SummaryRegion): number {
  const { minU, maxU, minV, maxV } = part.bounds;
  const u = minU - camera.centerU + (maxU - minU) / 2;
  const v = minV - camera.centerV + (maxV - minV) / 2;
  return camera.mode === 'plan' ? Math.hypot(u, v) : Math.hypot(u - v, (u + v) / 2);
}

function byKey(a: SummaryRegion, b: SummaryRegion): number {
  if (a.kind !== b.kind) {
    return a.kind < b.kind ? -1 : 1;
  }
  if (a.id !== b.id) {
    return a.id < b.id ? -1 : 1;
  }
  return a.level - b.level || a.tileV - b.tileV || a.tileU - b.tileU;
}

// Keep the eligible prefix of the last successful choice, including when a
// budget change temporarily prevents reaching the chosen terminal part.
function focusRegion(
  index: TargetIndex,
  model: SummaryTree,
  camera: ViewportCamera,
  focus: Focus,
  previous?: Selection,
): number {
  const slot = focus.id === null ? undefined : index.slots.get(focus.id);
  if (slot === undefined) {
    return -1;
  }
  const rank = slot - index.containerCount;
  if (rank >= 0) {
    return visibleRank(index, camera, index.peak?.rank ?? rank) ? model.regionByRank[rank]! : -1;
  }
  const { regions } = model;
  const primary = model.regionByFragment[index.primaryFragments[slot]!]!;
  const owner = regions[primary]!;
  if (!intersects(camera, owner.bounds)) {
    return -1;
  }
  for (const child of owner.children) {
    if (regions[child]!.kind !== 'direct') {
      return primary;
    }
  }
  const old = previous?.focusRevision === focus.revision ? previous.focusRegion : -1;
  const pitch = camera.cellPitchCss(SLOT_PITCH);
  // A budget refusal clears the admitted step, not the user's binding.
  // Only offer() may decide whether that step can actually open again.
  if (
    old > primary &&
    old < owner.end &&
    reaches(pitch, CLOSE_PITCH) &&
    visibleExtent(index, regions, old, camera)
  ) {
    return old;
  }
  if (!reaches(pitch, summaryThreshold(previous?.openOrder[primary]))) {
    return primary;
  }
  const retained = reaches(pitch, OPEN_PITCH) ? undefined : previous?.openOrder;
  let i = primary;
  while (regions[i]!.children.length) {
    let next = -1;
    let nearest = Infinity;
    for (const j of regions[i]!.children) {
      const child = regions[j]!;
      if (!visibleExtent(index, regions, j, camera, retained)) {
        continue;
      }
      if (j <= old && old < child.end) {
        next = j;
        break;
      }
      const d = distance(camera, child);
      if (d < nearest || (d === nearest && (next < 0 || byKey(child, regions[next]!) < 0))) {
        next = j;
        nearest = d;
      }
    }
    if (next < 0) {
      return primary;
    }
    i = next;
  }
  return i;
}

/** At most one available step per region. Retained steps replay in acceptance order. */
function frontier(regions: readonly SummaryRegion[]) {
  const heap = new Uint32Array(regions.length);
  const priority = new Float64Array(regions.length);
  const measure = new Float64Array(regions.length);
  const proximity = new Float64Array(regions.length);
  let length = 0;

  function before(i: number, j: number): boolean {
    return (
      (priority[i]! - priority[j]! ||
        measure[j]! - measure[i]! ||
        proximity[i]! - proximity[j]! ||
        byKey(regions[i]!, regions[j]!)) < 0
    );
  }

  return {
    priority,
    measure,
    proximity,
    clear() {
      length = 0;
    },
    push(i: number) {
      let at = length++;
      while (at > 0) {
        const parent = (at - 1) >>> 1;
        if (!before(i, heap[parent]!)) {
          break;
        }
        heap[at] = heap[parent]!;
        at = parent;
      }
      heap[at] = i;
    },
    pop() {
      if (!length) {
        return -1;
      }
      const first = heap[0]!;
      const last = heap[--length]!;
      let at = 0;
      while (at * 2 + 1 < length) {
        let child = at * 2 + 1;
        if (child + 1 < length && before(heap[child + 1]!, heap[child]!)) {
          child++;
        }
        if (!before(heap[child]!, last)) {
          break;
        }
        heap[at] = heap[child]!;
        at = child;
      }
      heap[at] = last;
      return first;
    },
  };
}

function replacement(region: SummaryRegion, current: number): number {
  return current === COARSE ? FULL : region.children.length ? OPEN : COARSE;
}

export interface Selector {
  /** Only a successful draw may supply the next frame's previous selection. */
  select(
    this: void,
    camera: ViewportCamera,
    budget: number,
    focus: Focus,
    prices: Prices,
    previous?: Selection,
    surfaceMargin?: number,
  ): Selection;
}

export function createSelector(index: TargetIndex, model: RuntimeSummaryTree): Selector {
  const { root, regions } = model;
  const precomputed = index.storage === 'pyramid';
  const size = regions.length;
  const a = buffer(size);
  const b = buffer(size);
  const queue = frontier(regions);
  const deferred = new Uint32Array(size);
  const visible = new Uint8Array(size);
  const localCost = new Float64Array(size);
  const bandCost = new Float64Array(size);
  const delta = new Float64Array(size);
  const extra = new Float64Array(size);

  function select(
    camera: ViewportCamera,
    budget: number,
    focus: Focus,
    prices: Prices,
    previous?: Selection,
    surfaceMargin = 0,
  ): Selection {
    const result = previous === a ? b : a;
    const { level, active, openOrder, fullOrder } = result;
    for (const i of active) {
      level[i] = HIDDEN;
      openOrder[i] = fullOrder[i] = 0;
    }
    active.length = 0;
    result.cost = result.deferredExpansions = 0;
    result.requiredInstances = null;
    result.focusRevision = focus.revision;
    result.focusRegion = -1;
    result.visited = 1;
    queue.clear();
    if (!intersects(camera, regions[root]!.bounds)) {
      return result;
    }

    const goal = focusRegion(index, model, camera, focus, previous);
    result.focusRegion = goal;
    const focusObject = goal >= 0 && regions[goal]!.id !== focus.id;
    const margin = reserveMargin(camera);
    const minimumReserve = Math.ceil(budget / RESERVE_DENOMINATOR);
    let order = 0;
    let rejected = 0;

    function inBand(i: number): boolean {
      return intersects(camera, regions[i]!.bounds, margin);
    }

    // Only the focus outline can depend on the rest of the candidate. Keep
    // both local price deltas across retries, including incoming neighbors.
    function offer(i: number): void {
      const part = regions[i]!;
      const full = level[i] === COARSE;
      if (part.unloaded || (full && model.coarseOnly)) {
        return;
      }
      const retained = full ? previous?.fullOrder[i] : previous?.openOrder[i];
      const threshold = full ? (retained ? 8 : 10) : summaryThreshold(retained);
      if (!full && !reaches(camera.cellPitchCss(part.extent), threshold)) {
        return;
      }
      const pitch = camera.cellPitchCss(full ? 1 : visibleExtent(index, regions, i, camera));
      if (!reaches(pitch, threshold)) {
        return;
      }
      const focused = i <= goal && goal < part.end && (!full || focusObject);
      queue.priority[i] = focused ? 0 : retained || Infinity;
      queue.measure[i] = pitch;
      queue.proximity[i] = distance(camera, part);
      const next = replacement(part, level[i]!);
      const old = localCost[i]!;
      const wide = bandCost[i]!;
      localCost[i] = prices.cost(i, next, false);
      bandCost[i] = prices.cost(i, next, true);
      let change = localCost[i] - old;
      let withBand = bandCost[i] - wide;
      // One witness opens the whole cut. A sibling's block can bridge a gap
      // or rise above a short member even when no source row is in view.
      for (const j of part.children) {
        result.visited++;
        visible[j] = Number(intersects(camera, regions[j]!.bounds));
        if (visible[j]) {
          localCost[j] = prices.cost(j, SUMMARY, false);
          change += localCost[j];
        }
        if (visible[j] || inBand(j)) {
          bandCost[j] = prices.cost(j, SUMMARY, true);
          withBand += bandCost[j];
        }
      }
      delta[i] = change;
      extra[i] = withBand - change;
      queue.push(i);
    }

    function hideRoot(required: number | null): Selection {
      result.requiredInstances = required;
      level[root] = HIDDEN;
      active.length = 0;
      return result;
    }

    level[root] = SUMMARY;
    active.push(root);
    // Above the ground either cut can be the only one with a visible roof.
    // Price the eligible replacement even if an invisible root exceeds the limit.
    const aboveGround =
      precomputed &&
      camera.mode === 'isometric' &&
      !visibleGround(camera, regions[root]!.bounds, surfaceMargin);
    const summaryVisible =
      !aboveGround || visiblePyramidVolume(camera, index.snapshot, result, surfaceMargin);
    localCost[root] = prices.cost(root, SUMMARY, false);
    const initial = prices.focusCost?.(level, root, inBand);
    let outline = initial?.cost ?? 0;
    let focusReserve = initial?.reserve ?? 0;
    let cost = localCost[root] + outline;
    if (cost > budget && summaryVisible) {
      return hideRoot(cost);
    }
    prices.accept?.(root);
    // The first delivery has the final extent but no replacement pages.
    // A distant or unexpandable root has no candidate to reserve space for.
    let reserve = 0;
    if (
      (regions[root]!.children.length > 0 || regions[root]!.rows.length > 0) &&
      reaches(
        camera.cellPitchCss(regions[root]!.extent),
        summaryThreshold(previous?.openOrder[root]),
      )
    ) {
      bandCost[root] = prices.cost(root, SUMMARY, true);
      reserve = bandCost[root] - localCost[root] + focusReserve;
      offer(root);
    }
    for (let i = queue.pop(); i >= 0; i = queue.pop()) {
      const region = regions[i]!;
      const prior = level[i]!;
      const start = active.length;
      level[i] = replacement(region, prior);
      for (const j of region.children) {
        if (visible[j]) {
          level[j] = SUMMARY;
          active.push(j);
        }
      }
      const proposed = prices.focusCost?.(level, i, inBand);
      const nextOutline = proposed?.cost ?? 0;
      const nextFocusReserve = proposed?.reserve ?? 0;
      const nextCost = cost + delta[i]! + nextOutline - outline;
      const nextReserve = reserve + extra[i]! + nextFocusReserve - focusReserve;
      const growing = nextCost > cost || nextReserve > reserve;
      const hold =
        growing && queue.priority[i] === Infinity ? Math.max(minimumReserve, nextReserve) : 0;
      const empty =
        aboveGround && !visiblePyramidVolume(camera, index.snapshot, result, surfaceMargin);
      if (empty || nextCost + hold > budget) {
        level[i] = prior;
        while (active.length > start) {
          level[active.pop()!] = HIDDEN;
        }
        if (empty) {
          continue;
        }
        if (!summaryVisible) {
          if (!reaches(queue.measure[i]!, OPEN_PITCH)) {
            return hideRoot(null);
          }
          // A fresh retry opens without retained priority and reserves 2% of its own limit.
          const floor = Math.ceil(nextCost / (RESERVE_DENOMINATOR - 1));
          return hideRoot(nextCost + (growing ? Math.max(floor, nextReserve) : 0));
        }
        deferred[rejected++] = i;
        continue;
      }

      prices.accept?.(i);
      (prior === SUMMARY ? openOrder : fullOrder)[i] = ++order;
      if (nextCost < cost || nextReserve < reserve) {
        while (rejected) {
          queue.push(deferred[--rejected]!);
        }
      }
      cost = nextCost;
      reserve = nextReserve;
      outline = nextOutline;
      focusReserve = nextFocusReserve;
      if (level[i] === COARSE) {
        offer(i);
      }
      for (let k = start; k < active.length; k++) {
        offer(active[k]!);
      }
    }
    if (!summaryVisible && level[root] === SUMMARY) {
      return hideRoot(null);
    }
    result.cost = cost;
    result.deferredExpansions = rejected;
    return result;
  }

  return { select };
}
