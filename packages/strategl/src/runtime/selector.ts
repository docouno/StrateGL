import type { TargetIndex } from '../interaction/target-index.js';
import { COARSE, FULL, HIDDEN, OPEN, SUMMARY } from '../layout/detail.js';
import type { Bounds } from '../layout/snapshot.js';
import { SLOT_PITCH } from '../layout/summary-partition.js';
import type { SummaryModel, SummaryRegion, SummaryTree } from '../layout/summary.js';
import type { CameraView, ViewportCamera } from '../viewport/camera.js';
import type { WallSelection } from './wall-selection.js';
import type { PyramidView } from './pyramid-view.js';
import {
  contains,
  intersects,
  reserveMargin,
  visibleContent,
  visibleFrontier,
  visibleGround,
  visibleRank,
  visibleRegionVolume,
} from './visibility.js';

export interface Prices {
  /** Local pages and selected outlines. The wider query includes the visible pages. */
  cost(region: number, level: number, band: boolean): number;
  readonly walls?: WallSelection | undefined;
  /** One extra outline for the projected focus, unless already selected. */
  focusCost?(
    levelOf: (i: number) => number,
    changed: number,
    inBand: (i: number) => boolean,
  ): { readonly cost: number; readonly reserve: number };
  accept?(changed: number): void;
}

interface Focus {
  readonly id: string | null;
  readonly revision: number;
}

// Evicting a carrier removes even the child's ordinal. Keep only the
// admission order and the numbers needed to disqualify an absent step.
interface MissingStep {
  readonly carrierId: number;
  readonly order: number;
  readonly extent: number;
  readonly bounds: Bounds;
}

export interface Selection {
  readonly level: Uint8Array;
  readonly active: readonly number[];
  /** Previously admitted steps still eligible while coverage is unavailable. */
  readonly held: readonly number[];
  readonly missing: ReadonlyMap<number, MissingStep>;
  readonly openOrder: Uint32Array;
  readonly fullOrder: Uint32Array;
  readonly focusRegion: number;
  readonly focusRevision: number;
  readonly cost: number;
  readonly bandCost: number;
  readonly requiredInstances: number | null;
  readonly deferredExpansions: number;
  /** Root plus children examined for replacement, before viewport rejection. */
  readonly visited: number;
}

function buffer(size: number) {
  return {
    level: new Uint8Array(size),
    active: [] as number[],
    held: [] as number[],
    missing: new Map<number, MissingStep>(),
    openOrder: new Uint32Array(size),
    fullOrder: new Uint32Array(size),
    focusRegion: -1,
    focusRevision: -1,
    cost: 0,
    bandCost: 0,
    requiredInstances: null as number | null,
    deferredExpansions: 0,
    visited: 0,
  };
}

/** Transfer only committed steps. An unrelated branch may have shifted
 * every dense ordinal on the focus path. */
export function remapSelection(
  previous: Selection,
  previousModel: RuntimeSummaryTree,
  { model, regionByPart }: PyramidView,
): { selection: Selection; remap: (i: number) => number } {
  const remap = (i: number) => regionByPart.get(previousModel.regions[i]!.partId!) ?? -1;
  const mapped = buffer(model.regions.length);
  mapped.focusRegion = previous.focusRegion < 0 ? -1 : remap(previous.focusRegion);
  mapped.focusRevision = previous.focusRevision;
  mapped.cost = previous.cost;
  mapped.bandCost = previous.bandCost;
  const shown = previous.active.length > 0;
  const destination = shown ? mapped.active : mapped.held;
  for (const old of shown ? previous.active : previous.held) {
    const i = remap(old);
    if (i >= 0) {
      destination.push(i);
      mapped.level[i] = previous.level[old]!;
      mapped.openOrder[i] = previous.openOrder[old]!;
      mapped.fullOrder[i] = previous.fullOrder[old]!;
    } else if (previous.openOrder[old]) {
      const { partId, carrierId, extent, bounds } = previousModel.regions[old]!;
      mapped.missing.set(partId!, {
        carrierId: carrierId!,
        order: previous.openOrder[old],
        extent,
        bounds: { ...bounds },
      });
    }
  }
  for (const [partId, step] of previous.missing) {
    const i = regionByPart.get(partId);
    if (i === undefined) {
      mapped.missing.set(partId, step);
    } else {
      mapped.held.push(i);
      mapped.openOrder[i] = step.order;
    }
  }
  return { selection: mapped, remap };
}

export const OPEN_PITCH = 6;
const CLOSE_PITCH = 5.1;
const RESERVE_DENOMINATOR = 50;

// Above the ground a region's offer can expose its children in two stages.
const OFFERED = 1;
const RETAINED_CHILDREN = 2;
const ALL_CHILDREN = 3;

function summaryThreshold(retained: number | undefined): number {
  return retained ? CLOSE_PITCH : OPEN_PITCH;
}

export function reaches(pitch: number, threshold: number): boolean {
  return pitch >= threshold - 4 * Number.EPSILON * threshold;
}

export interface RuntimeSummaryRegion extends SummaryRegion {
  /** Stable addresses within one precomputed installation. Local ordinals
   * can change on each arrival. A summary is supplied by its parent. */
  readonly partId?: number;
  readonly carrierId?: number;
  /** True on frontier regions whose children/objects are not loaded in memory. */
  readonly unloaded?: boolean;
}

export interface RuntimeSummaryTree extends SummaryTree, Pick<SummaryModel, 'raisedPortZ'> {
  readonly regions: readonly RuntimeSummaryRegion[];
  /** True when terminals only supply Coarse pages (no Full detail pages). */
  readonly coarseOnly?: boolean;
}

// Walk through technical parts only. A primary contributes its whole footprint,
// even if only one corner intersects. A set of objects contributes one slot pitch.
export function visibleExtent(
  index: TargetIndex,
  model: RuntimeSummaryTree,
  root: number,
  camera: CameraView,
  retained?: Uint32Array,
  includeUnloaded = false,
): number {
  const { regions } = model;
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
      if (
        (includeUnloaded && child.unloaded) ||
        ((!retained || !child.children.length) && contains(camera, child.bounds))
      ) {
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
          if (visibleContent(index, camera, rank, 0, model.raisedPortZ)) {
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

function byKey(a: RuntimeSummaryRegion, b: RuntimeSummaryRegion): number {
  if (a.kind !== b.kind) {
    return a.kind < b.kind ? -1 : 1;
  }
  if (a.id !== b.id) {
    return a.id < b.id ? -1 : 1;
  }
  return (
    a.level - b.level || a.tileV - b.tileV || a.tileU - b.tileU || (a.partId ?? 0) - (b.partId ?? 0)
  );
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
  let i = primary;
  // Keep the user's binding through a budget refusal. Only offer() may
  // decide whether that step can actually open again.
  if (
    old > primary &&
    old < owner.end &&
    reaches(pitch, CLOSE_PITCH) &&
    visibleExtent(index, model, old, camera)
  ) {
    // The last frontier can now have children. Extend the chosen path
    // through this delivery without requiring another focus command.
    i = old;
  } else if (!reaches(pitch, summaryThreshold(previous?.openOrder[primary]))) {
    return primary;
  }
  const retained = reaches(pitch, OPEN_PITCH) ? undefined : previous?.openOrder;
  while (regions[i]!.children.length) {
    let next = -1;
    let nearest = Infinity;
    for (const j of regions[i]!.children) {
      const child = regions[j]!;
      if (!visibleExtent(index, model, j, camera, retained)) {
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
      return i;
    }
    i = next;
  }
  return i;
}

/** At most one available step per region. Retained steps replay in acceptance order. */
function frontier(regions: readonly RuntimeSummaryRegion[]) {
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

/** A cheaper frame and an independent roof can each unblock a different
 * set of evicted probes. Neither changes a negative visibility test. */
export interface ProbeConditions {
  readonly sole: number | null;
  readonly waiting: readonly number[];
  readonly missed: readonly number[];
  readonly cheaper: boolean;
  readonly deferred: readonly number[];
}

export interface Selector {
  readonly coverage: ProbeConditions;
  /** Unopened parts on the visible frontier in the same order as refinements. */
  readonly demand: readonly number[];
  readonly focusDeferred: boolean;
  /** A visible roof exceeded the limit. In the hysteresis band a fresh
   * retry cannot necessarily reopen it, so there may be no retry price. */
  readonly roofRefused: boolean;
  /** Only a successful draw may supply the next frame's previous selection. */
  select(
    this: void,
    camera: ViewportCamera,
    budget: number,
    focus: Focus,
    prices: Prices,
    previous?: Selection,
    surfaceMargin?: number,
    previousRefusal?: Pick<Selection, 'requiredInstances'>,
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
  let deferredAt: Uint32Array | undefined;
  const visible = new Uint8Array(size);
  const localCost = new Float64Array(size);
  const bandCost = new Float64Array(size);
  const delta = new Float64Array(size);
  const extra = new Float64Array(size);
  const volumeDelta = new Int32Array(precomputed ? size : 0);
  const probed = new Uint8Array(precomputed ? size : 0);
  const waiting: number[] = [];
  const coverage = {
    sole: null as number | null,
    waiting,
    missed: [] as number[],
    cheaper: false,
    deferred: [] as number[],
  };
  const prefix = new Uint32Array(precomputed ? size : 0);
  const touched: number[] = [];
  const demand: number[] = [];
  const ancestors: number[] = [];
  let focusDeferred = false;
  let roofRefused = false;

  function select(
    camera: ViewportCamera,
    budget: number,
    focus: Focus,
    prices: Prices,
    previous?: Selection,
    surfaceMargin = 0,
    previousRefusal?: Pick<Selection, 'requiredInstances'>,
  ): Selection {
    const result = previous === a ? b : a;
    const { level, active, held, openOrder, fullOrder } = result;
    for (const i of active.length ? active : held) {
      level[i] = HIDDEN;
      openOrder[i] = fullOrder[i] = 0;
    }
    active.length = held.length = 0;
    if (result.missing.size) {
      result.missing.clear();
    }
    result.cost = result.bandCost = result.deferredExpansions = 0;
    result.requiredInstances = null;
    result.focusRevision = focus.revision;
    result.focusRegion = -1;
    result.visited = 1;
    demand.length = 0;
    waiting.length = 0;
    coverage.sole = null;
    coverage.cheaper = false;
    coverage.missed.length = 0;
    coverage.deferred.length = 0;
    for (const i of touched) {
      prefix[i] = 0;
    }
    touched.length = 0;
    focusDeferred = false;
    roofRefused = false;
    queue.clear();
    if (!intersects(camera, regions[root]!.bounds)) {
      return result;
    }

    const goal = focusRegion(index, model, camera, focus, previous);
    result.focusRegion = goal;
    const focusObject = goal >= 0 && regions[goal]!.id !== focus.id;
    const margin = reserveMargin(camera);
    const minimumReserve = Math.ceil(budget / RESERVE_DENOMINATOR);
    const aboveGround =
      precomputed &&
      camera.mode === 'isometric' &&
      !visibleGround(camera, regions[root]!.bounds, surfaceMargin);
    let order = 0;
    let rejected = 0;
    if (prices.walls) {
      deferredAt ??= new Uint32Array(size);
    }
    let indexed = 0;

    // A hidden probe's nearest active ancestor is its predecessor in preorder.
    // Only a probe crossing an already accepted path needs this index. Append
    // newly active regions to a Fenwick tree of prefix maxima on demand.
    function firstStep(i: number): number {
      if (level[i]) {
        return i;
      }
      if (!order) {
        return root;
      }
      while (indexed < active.length) {
        const part = active[indexed++]!;
        for (let j = part; j < size && prefix[j]! < part; j |= j + 1) {
          if (!prefix[j]) {
            touched.push(j);
          }
          prefix[j] = part;
        }
      }
      for (let j = i; j > 0; j = (j & (j + 1)) - 1) {
        const part = prefix[j];
        if (part) {
          return part;
        }
      }
      return root;
    }

    // A hidden suffix tested together with an expensive ancestor may
    // fit independently as soon as the ancestor opens.
    function behindRefusal(i: number, first = firstStep(i)): boolean {
      return first !== i && probed[first] === RETAINED_CHILDREN;
    }

    let candidate = -1;
    function onPath(i: number): boolean {
      return i >= 0 && i <= candidate && candidate < regions[i]!.end;
    }

    // The proposed cut opens the path and exposes all its visible siblings.
    // Focus and incident shared walls need to read it before admission.
    function levelOf(i: number): number {
      if (i === candidate) {
        return replacement(regions[i]!, level[i]!);
      }
      if (onPath(i)) {
        return OPEN;
      }
      return level[i] || (visible[i] && onPath(regions[i]!.parent) ? SUMMARY : HIDDEN);
    }

    function inBand(i: number): boolean {
      return intersects(camera, regions[i]!.bounds, margin);
    }

    function prioritize(i: number, pitch: number, full: boolean, retained?: number) {
      const part = regions[i]!;
      const focused = i <= goal && goal < part.end && (!full || focusObject);
      queue.priority[i] = focused ? 0 : retained || Infinity;
      queue.measure[i] = pitch;
      queue.proximity[i] = distance(camera, part);
      queue.push(i);
    }

    // A clipped technical group can hide the only visible object. Its
    // aggregate extent permits a probe, never publication without a witness.
    // Stay inside this branch and stop at physical container boundaries.
    function probeGroups(i: number) {
      const end = regions[i]!.end;
      for (let j = i + 1; j < end;) {
        const child = regions[j]!;
        if (child.kind !== 'primary' && intersects(camera, child.bounds)) {
          const pitch = camera.cellPitchCss(child.extent);
          const retained = previous?.openOrder[j];
          if (reaches(pitch, summaryThreshold(retained))) {
            if (child.unloaded) {
              prioritize(j, pitch, false, retained);
            } else {
              // This group was included in the failed visible extent test.
              coverage.missed.push(child.partId!);
              j++;
              continue;
            }
          }
        }
        j = child.end;
      }
    }

    // Seed each region with its summary contribution. Its one offer replaces
    // that value with the net change, reusable on retries and ancestor replay.
    function summaryVolume(i: number): number {
      const count = Number(
        aboveGround &&
          visibleRegionVolume(camera, index.snapshot, regions[i]!, SUMMARY, surfaceMargin),
      );
      // Keep the witness bit even when the offer overwrites its delta.
      visible[i] = 1 + count;
      volumeDelta[i] = count;
      probed[i] = 0;
      return count;
    }

    // Cache the independent deltas across retries. The focus and incident
    // walls are priced against the actual candidate on every attempt.
    function offer(i: number, parent = -1, replay = false): void {
      const part = regions[i]!;
      const full = level[i] === COARSE;
      if (full && model.coarseOnly) {
        return;
      }
      const retained = full ? previous?.fullOrder[i] : previous?.openOrder[i];
      const threshold = full ? (retained ? 8 : 10) : summaryThreshold(retained);
      const upper = camera.cellPitchCss(part.extent);
      if (!full && !reaches(upper, threshold)) {
        return;
      }
      if (part.unloaded) {
        prioritize(i, upper, false, retained);
        return;
      }
      const pitch = camera.cellPitchCss(full ? 1 : visibleExtent(index, model, i, camera));
      if (!reaches(pitch, threshold)) {
        if (precomputed && !replay) {
          coverage.missed.push(part.partId!);
          probeGroups(i);
        }
        return;
      }
      const next = replacement(part, level[i]!);
      const old = localCost[i]!;
      const wide = bandCost[i]!;
      localCost[i] = prices.cost(i, next, false);
      bandCost[i] = prices.cost(i, next, true);
      let change = localCost[i] - old;
      let withBand = bandCost[i] - wide;
      if (aboveGround) {
        const volume = visibleRegionVolume(camera, index.snapshot, part, next, surfaceMargin);
        volumeDelta[i] = Number(volume) - volumeDelta[i]!;
      }
      // One witness opens the whole cut. A sibling's block can bridge a gap
      // or rise above a short member even when no source row is in view.
      for (const j of part.children) {
        result.visited++;
        visible[j] = Number(intersects(camera, regions[j]!.bounds));
        if (visible[j]) {
          localCost[j] = prices.cost(j, SUMMARY, false);
          change += localCost[j];
          if (aboveGround) {
            volumeDelta[i] = volumeDelta[i]! + summaryVolume(j);
          }
        }
        if (visible[j] || inBand(j)) {
          bandCost[j] = prices.cost(j, SUMMARY, true);
          withBand += bandCost[j];
        }
      }
      delta[i] = change;
      extra[i] = withBand - change;
      if (aboveGround) {
        probed[i] = OFFERED;
        // Prefix sums include required siblings and survive a different
        // branch admitting some of these same ancestors first.
        if (parent >= 0) {
          delta[i] = delta[i] + delta[parent]!;
          extra[i] = extra[i] + extra[parent]!;
          volumeDelta[i] = volumeDelta[i]! + volumeDelta[parent]!;
        }
      }
      prioritize(i, pitch, full, retained);
    }

    function offerChildren(i: number, replay = false): void {
      if (aboveGround) {
        const stage = replay ? RETAINED_CHILDREN : ALL_CHILDREN;
        if (probed[i]! >= stage) {
          return;
        }
        probed[i] = stage;
      }
      for (const j of regions[i]!.children) {
        if (
          visible[j] &&
          (!aboveGround || !probed[j]) &&
          (!replay || (previous?.openOrder[j] && !regions[j]!.unloaded))
        ) {
          offer(j, i, replay);
        }
      }
    }

    function hideRoot(required: number | null): Selection {
      result.requiredInstances = required;
      for (const i of active) {
        level[i] = HIDDEN;
        openOrder[i] = fullOrder[i] = 0;
      }
      active.length = 0;
      const blocked = required !== null || roofRefused || demand.length > 0;
      if (!blocked || !precomputed || !previous) {
        return result;
      }

      // Even the root can exceed the budget before any offers. Recheck
      // only admitted steps, parent first. An unloaded frontier supplies
      // an upper bound until its packet can confirm the visible extent.
      for (const i of previous.active.length ? previous.active : previous.held) {
        const prior = previous.openOrder[i];
        if (!prior || (i !== root && !openOrder[regions[i]!.parent])) {
          continue;
        }
        const extent = visibleExtent(index, model, i, camera, undefined, true);
        if (reaches(camera.cellPitchCss(extent), CLOSE_PITCH)) {
          held.push(i);
          openOrder[i] = prior;
        }
      }
      for (const [partId, step] of previous.missing) {
        const parent = index.snapshot.regionByPart.get(step.carrierId);
        const kept = parent === undefined ? result.missing.has(step.carrierId) : openOrder[parent];
        if (
          kept &&
          reaches(camera.cellPitchCss(step.extent), CLOSE_PITCH) &&
          intersects(camera, step.bounds)
        ) {
          result.missing.set(partId, step);
        }
      }
      return result;
    }

    level[root] = SUMMARY;
    active.push(root);
    // Above the ground either cut can be the only one with a visible roof.
    // Price the eligible replacement even if an invisible root exceeds the limit.
    let covered = aboveGround ? summaryVolume(root) : 1;
    localCost[root] = prices.cost(root, SUMMARY, false);
    const initial = prices.focusCost?.(levelOf, root, inBand);
    let outline = initial?.cost ?? 0;
    let focusReserve = initial?.reserve ?? 0;
    let cost = localCost[root] + outline;
    if (cost > budget && covered) {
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
    function showChildren(i: number) {
      for (const j of regions[i]!.children) {
        if (visible[j]) {
          level[j] = SUMMARY;
          active.push(j);
        }
      }
    }

    let required = previousRefusal?.requiredInstances ?? null;
    let refused = previousRefusal !== undefined;
    for (let i = queue.pop(); i >= 0; i = queue.pop()) {
      const region = regions[i]!;
      if (region.unloaded) {
        demand.push(region.partId!);
        continue;
      }
      // Another probe may have already opened this ancestor.
      if (level[i] === OPEN) {
        continue;
      }
      const first = firstStep(i);
      const base = aboveGround && first !== root ? regions[first]!.parent : -1;
      const nextCovered = aboveGround
        ? covered + volumeDelta[i]! - (base < 0 ? 0 : volumeDelta[base]!)
        : covered;
      if (!nextCovered) {
        waiting.push(i);
        offerChildren(i, behindRefusal(i, first));
        continue;
      }

      const change = delta[i]! - (base < 0 ? 0 : delta[base]!);
      const extraBand = extra[i]! - (base < 0 ? 0 : extra[base]!);
      candidate = i;
      const proposed = prices.focusCost?.(levelOf, first, inBand);
      const nextOutline = proposed?.cost ?? 0;
      const nextFocusReserve = proposed?.reserve ?? 0;
      const walls = prices.walls?.change(i, level, levelOf);
      const nextCost = cost + change + nextOutline - outline + (walls?.delta ?? 0);
      const nextReserve =
        reserve + extraBand + nextFocusReserve - focusReserve + (walls?.reserve ?? 0);
      const growing = nextCost > cost || nextReserve > reserve;
      const hold =
        growing && queue.priority[i] === Infinity ? Math.max(minimumReserve, nextReserve) : 0;
      const exceeds = nextCost + hold > budget;
      if (!covered && exceeds) {
        refused = true;
        if (reaches(queue.measure[i]!, OPEN_PITCH)) {
          // A fresh retry opens without retained priority and reserves 2% of its own limit.
          const floor = Math.ceil(nextCost / (RESERVE_DENOMINATOR - 1));
          const minimum = nextCost + (growing ? Math.max(floor, nextReserve) : 0);
          required = Math.min(required ?? Infinity, minimum);
        }
      }
      if (exceeds) {
        if (!covered) {
          waiting.push(i);
          offerChildren(i);
        } else {
          if (deferredAt) {
            deferredAt[i] = rejected;
          }
          deferred[rejected++] = i;
          // A retained path can now fit an earlier summary without a reserve.
          // Reprice its resident suffix before settling for that summary.
          if (aboveGround && previous?.openOrder[i]) {
            offerChildren(i, true);
          }
        }
        continue;
      }

      // Materialize the path only once, after its complete price fits.
      ancestors.length = 0;
      for (let j = i; j !== first;) {
        j = regions[j]!.parent;
        ancestors.push(j);
      }
      for (let k = ancestors.length - 1; k >= 0; k--) {
        const j = ancestors[k]!;
        level[j] = OPEN;
        showChildren(j);
        openOrder[j] = ++order;
        // A successful replay also exposes siblings skipped while the
        // intermediate cut was too expensive.
        offerChildren(j);
      }
      const prior = level[i]!;
      level[i] = replacement(region, prior);
      showChildren(i);
      (prior === COARSE ? fullOrder : openOrder)[i] = ++order;
      prices.accept?.(first);
      // Another roof can make an empty replacement safe. Opening a shared
      // ancestor may also move the only roof into an independent branch.
      if (nextCovered > covered || first !== i || probed[i] === RETAINED_CHILDREN) {
        while (waiting.length) {
          const j = waiting.pop()!;
          if (level[j] !== OPEN) {
            queue.push(j);
          }
        }
      }
      covered = nextCovered;
      // Sharing a newly opened ancestor can lower a sibling's price
      // even when the total cost of the frame increased.
      if (nextCost < cost || nextReserve < reserve || first !== i) {
        while (rejected) {
          const j = deferred[--rejected]!;
          if (level[j] !== OPEN) {
            queue.push(j);
          }
        }
      } else if (walls && deferredAt) {
        // A newly shared wall can lower a neighbor's delta even if the
        // frame grew. Remove only affected offers from the deferred set.
        for (const j of walls.neighbors) {
          const slot = deferredAt[j]!;
          if (slot < rejected && deferred[slot] === j) {
            const last = deferred[--rejected]!;
            deferred[slot] = last;
            deferredAt[last] = slot;
            queue.push(j);
          }
        }
      }
      cost = nextCost;
      reserve = nextReserve;
      outline = nextOutline;
      focusReserve = nextFocusReserve;
      if (level[i] === COARSE) {
        offer(i);
      }
      offerChildren(i);
    }
    if (aboveGround && covered === 1) {
      for (const i of active) {
        if (level[i] === SUMMARY && visible[i] === 2) {
          coverage.sole = regions[i]!.partId!;
          break;
        }
      }
    }
    // With no visible roof these probes stay closed until the first
    // witness changes the view key. A sole roof can also change in place.
    let kept = 0;
    for (const i of waiting) {
      if (!behindRefusal(i)) {
        waiting[kept++] = regions[i]!.partId!;
      }
    }
    waiting.length = kept;
    if (!covered) {
      roofRefused = refused;
      return hideRoot(required);
    }
    for (let j = 0; j < rejected; j++) {
      const i = deferred[j]!;
      if (level[i] !== OPEN && !behindRefusal(i)) {
        focusDeferred ||= queue.priority[i] === 0;
        result.deferredExpansions++;
        if (precomputed) {
          coverage.deferred.push(regions[i]!.partId!);
        }
      }
    }
    result.cost = cost;
    result.bandCost = cost + reserve;
    coverage.cheaper = !!previous && (cost < previous.cost || result.bandCost < previous.bandCost);
    return result;
  }

  return {
    select,
    demand,
    coverage,
    get focusDeferred() {
      return focusDeferred;
    },
    get roofRefused() {
      return roofRefused;
    },
  };
}
