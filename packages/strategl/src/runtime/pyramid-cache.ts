import { check } from '../guards.js';
import { PyramidTrace, usesPart } from './pyramid-route.js';
import type { ProbeConditions } from './selector.js';
import { openPyramidPart } from '../layout/pyramid-codec.js';
import { keys, samePyramidVersion, snapshotPyramidVersion } from '../layout/pyramid-format.js';
import type {
  PyramidEntry,
  PyramidLocation,
  PyramidObject,
  PyramidPart,
} from '../layout/pyramid.js';
import {
  childAt,
  PyramidResidency,
  type Admission,
  type Charge,
  type Protection,
} from './pyramid-residency.js';
import {
  request,
  sourceError,
  type CapturedSource,
  type PyramidDetail,
  type PyramidRevealResult,
} from './pyramid-source.js';

export interface PyramidDestination {
  readonly entry: PyramidEntry;
  readonly object?: PyramidObject;
}

type Resolution = PyramidDestination | Exclude<PyramidRevealResult, 'focused'>;

interface Hooks {
  available?(this: void): boolean;
  validate?(part: PyramidPart): void;
  changed(): void;
  error(): void;
  evict(partIds: readonly number[]): void;
}

// Demand and the results that ruled out its neighbors belong to one draw.
interface CacheFrame {
  readonly used: readonly number[];
  readonly demand: readonly number[];
  readonly demandKey: number;
  readonly coverage: ProbeConditions;
}

export interface PyramidCache {
  readonly source: CapturedSource;
  readonly root: PyramidPart;
  readonly trace: PyramidTrace;
  readonly parts: ReadonlyMap<number, PyramidPart>;
  readonly revision: number;
  detail(): PyramidDetail;
  awaitingCoverage(this: void, ids: readonly number[], key: number): boolean;
  commit(frame: CacheFrame): void;
  select(ids: ReadonlySet<string>): void;
  resolve(
    id: string,
    location: PyramidLocation | undefined,
    signal: AbortSignal,
  ): Promise<Resolution>;
  failNavigation(error: Error): void;
  retry(): void;
  pause(): void;
  dispose(beforeAbort?: () => void): void;
}

interface Attempt {
  readonly entry: PyramidEntry;
  readonly controller: AbortController;
}

interface Route {
  readonly id: string;
  readonly signal: AbortSignal;
  readonly cancel: () => void;
  readonly finish: (result: Resolution) => void;
  lookup?: AbortController;
  terminal: number;
  carrier: number;
  waiting: number | null;
}

const VISIBLE_READS = 3;

/** Prices from an evicted part to its unfinished probes. Failed paths
 * become eligible separately so retry preserves already rejected siblings. */
interface ProbeStep {
  readonly needs: readonly Charge[];
  readonly roof?: number;
  readonly priceRevision?: number;
  readonly retry?: readonly Charge[];
  readonly children?: ReadonlyMap<number, ProbeStep>;
}

// Keep each useful byte/record tradeoff once. Two siblings may be
// cheapest on different axes and neither may fit both limits.
function addNeed(needs: Charge[], bytes: number, records: number): void {
  for (let i = needs.length - 1; i >= 0; i--) {
    const cost = needs[i]!;
    if (cost.bytes <= bytes && cost.records <= records) {
      return;
    }
    if (bytes <= cost.bytes && records <= cost.records) {
      needs.splice(i, 1);
    }
  }
  needs.push({ bytes, records });
}

export function createPyramidCache(
  source: CapturedSource,
  root: PyramidPart,
  hooks: Hooks,
): PyramidCache {
  const available = hooks.available ?? (() => true);
  const store = new PyramidResidency(root);
  const trace = new PyramidTrace(store, root);
  const pending = new Map<number, Attempt>();
  // A failure identifies a read, not the whole branch that carries it.
  // Its terminal lets us find the next edge when that branch opens again.
  const failed = new Map<number, number>();
  const collapsed = new Map<number, number[]>();
  const blocked = new Set<number>();
  const frontier = new Map<number, ProbeStep>();
  const refusals = new Map<number, 'visibility' | 'roof' | 'price'>();
  let priceRevision = 0;
  let soleRoof: number | null = null;
  const used = new Set<number>();
  const arrivals = new Set<number>();
  const demand = new Set<number>();
  const ordered: number[] = [];
  let route: Route | undefined;
  let disposed = false;
  let lastKey: number | undefined;
  let reservedBytes = 0;
  let reservedRecords = 0;
  let lastError: PyramidDetail['lastError'] = null;
  let reported: PyramidDetail['lastError'] = null;
  let reportedFailures = 0;

  function detail(): PyramidDetail {
    return Object.freeze({
      residentBytes: store.residentBytes,
      residentRecords: store.residentRecords,
      reservedBytes,
      reservedRecords,
      pending: pending.size,
      evictions: store.evictions,
      budgetBlocked: blocked.size,
      failed: failed.size,
      lastError,
    });
  }

  function notify(): void {
    if (!disposed && (reported !== lastError || reportedFailures !== failed.size)) {
      reported = lastError;
      reportedFailures = failed.size;
      try {
        hooks.error();
      } catch (error) {
        // Report a host exception outside the supplier's Promise chain.
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  }

  function protect(forView: boolean): Protection {
    const charge = store.protect(root, used);
    // Give visible replies one frame to compete for coverage. An explicit
    // route can reclaim them until that frame actually uses them.
    if (forView) {
      for (const id of arrivals) {
        store.retain(charge, id, true);
      }
    }
    charge.total.bytes += reservedBytes;
    charge.total.records += reservedRecords;
    for (const { entry } of pending.values()) {
      store.retain(charge, entry.parentPartId!);
    }
    if (route) {
      store.retain(charge, route.carrier);
    }
    return charge;
  }

  function suspend(edge: number, id: number): void {
    const ids = collapsed.get(edge);
    if (ids) {
      ids.push(id);
    } else {
      collapsed.set(edge, [id]);
    }
  }

  function suspendProbes(part: PyramidPart): void {
    const id = part.ref.partId;
    arrivals.delete(id);
    const needs: Charge[] = [];
    const retry: Charge[] = [];
    let children: Map<number, ProbeStep> | undefined;
    const refusal = refusals.get(id);
    let priced = refusal === 'price';
    for (const entry of part.children) {
      const { ref } = entry;
      const child = ref.partId;
      const failedRead = failed.has(child);
      if (failedRead) {
        suspend(id, child);
      }
      const failures = collapsed.get(child);
      if (failures) {
        for (const failure of failures) {
          suspend(id, failure);
        }
        collapsed.delete(child);
      }
      const probe = frontier.get(child);
      if (probe) {
        (children ??= new Map()).set(child, probe);
        priced ||= probe.priceRevision !== undefined;
        frontier.delete(child);
        for (const need of probe.needs) {
          addNeed(
            failedRead ? retry : needs,
            ref.byteLength + need.bytes,
            ref.recordCount + need.records,
          );
        }
        if (probe.retry) {
          for (const need of probe.retry) {
            addNeed(retry, ref.byteLength + need.bytes, ref.recordCount + need.records);
          }
        }
      } else if (failedRead) {
        addNeed(retry, ref.byteLength, ref.recordCount);
      } else if (demand.has(child)) {
        if (fitsPacket(entry)) {
          addNeed(needs, ref.byteLength, ref.recordCount);
        } else {
          addNeed(needs, Infinity, Infinity);
        }
      }
      demand.delete(child);
      blocked.delete(child);
    }
    // A closed ancestor can hide a warm packet from this view's selector.
    // Eviction alone is no evidence that the packet failed a probe.
    if (!refusal && !needs.length && !retry.length) {
      if (children) {
        frontier.set(id, { needs: [{ bytes: 0, records: 0 }], children });
      }
      return;
    }
    // A settled subtree costs one negative result. While a price, retry
    // or sole roof can still reopen it, keep its completed siblings too.
    const roof = soleRoof !== null && refusal === 'roof' ? soleRoof : undefined;
    frontier.set(id, {
      needs,
      ...(roof !== undefined && { roof }),
      ...(priced && { priceRevision }),
      ...(retry.length && { retry }),
      ...(children &&
        (needs.length || retry.length || priced || roof !== undefined) && { children }),
    });
  }

  // Activate one edge at a time as its parent comes back. Deeper probes
  // can stay collapsed until a request reaches them.
  function restoreProbe(id: number, probe: ProbeStep): void {
    if (
      (probe.roof !== undefined && probe.roof !== soleRoof) ||
      (probe.priceRevision !== undefined && probe.priceRevision !== priceRevision)
    ) {
      // The packet itself is eligible now. Keep any unrelated results
      // below it until it reopens, including siblings of a failed read.
      if (probe.children) {
        frontier.set(id, { needs: [{ bytes: 0, records: 0 }], children: probe.children });
      } else {
        frontier.delete(id);
      }
    } else if (probe.retry && !collapsed.has(id)) {
      const needs = probe.needs.slice();
      for (const { bytes, records } of probe.retry) {
        addNeed(needs, bytes, records);
      }
      frontier.set(id, {
        needs,
        ...(probe.children && { children: probe.children }),
        ...(probe.roof !== undefined && { roof: probe.roof }),
        ...(probe.priceRevision !== undefined && { priceRevision: probe.priceRevision }),
      });
    } else {
      frontier.set(id, probe);
    }
  }

  function resume(part: PyramidPart): void {
    const { partId } = part.ref;
    const probe = frontier.get(partId);
    frontier.delete(partId);
    const failures = collapsed.get(partId);
    if (failures) {
      for (const id of failures) {
        const terminal = failed.get(id)!;
        const edge = childAt(part, terminal).ref.partId;
        if (edge !== id) {
          suspend(edge, id);
        }
      }
      collapsed.delete(partId);
    }
    if (probe?.children) {
      for (const [id, child] of probe.children) {
        restoreProbe(id, child);
      }
    }
  }

  function forgetFailure(id: number): void {
    failed.delete(id);
    if (lastError?.partId === id) {
      lastError = null;
    }
  }

  function awaitingCoverage(ids: readonly number[], key: number): boolean {
    for (const id of ids) {
      if (lastKey !== key || frontier.get(id)?.needs.length !== 0 || collapsed.has(id)) {
        return true;
      }
    }
    return false;
  }

  function release(attempt: Attempt): void {
    const { ref } = attempt.entry;
    pending.delete(ref.partId);
    reservedBytes -= ref.byteLength;
    reservedRecords -= ref.recordCount;
  }

  function abort(attempt: Attempt): void {
    release(attempt);
    attempt.controller.abort('Pyramid read no longer needed');
  }

  function current(attempt: Attempt): boolean {
    const { entry } = attempt;
    const id = entry.ref.partId;
    return (
      pending.get(id) === attempt &&
      store.entries.get(id) === entry &&
      (route?.waiting === id || demand.has(id))
    );
  }

  function accept(attempt: Attempt, buffer: ArrayBuffer): void {
    if (!current(attempt)) {
      return;
    }
    const { entry } = attempt;
    const part = openPyramidPart(buffer, { kind: 'child', entry }, source.limits);
    if (!current(attempt)) {
      return;
    }
    hooks.validate?.(part);
    if (!available() || !current(attempt)) {
      return;
    }
    const id = part.ref.partId;
    store.insert(part);
    trace.check();
    resume(part);
    release(attempt);
    if (demand.has(id)) {
      arrivals.add(id);
    }
    if (route && route.waiting !== null) {
      advance(route);
    }
    if (!disposed) {
      hooks.changed();
    }
  }

  function fail(attempt: Attempt, reason: unknown): void {
    const error = sourceError(reason, 'Pyramid part failed');
    if (!available() || !current(attempt)) {
      return;
    }
    const partId = attempt.entry.ref.partId;
    release(attempt);
    if (demand.has(partId)) {
      failed.set(partId, attempt.entry.firstTerminal);
    }
    lastError = Object.freeze({ operation: 'part', partId, error });
    if (route?.waiting === partId) {
      end(route, 'error');
    }
    if (!disposed) {
      hooks.changed();
      notify();
    }
  }

  function lowestVisible(): Attempt | undefined {
    let lowest: Attempt | undefined;
    for (const id of demand) {
      if (id !== route?.waiting) {
        lowest = pending.get(id) ?? lowest;
      }
    }
    return lowest;
  }

  // At most three reservations can be cancelled. Enumerate only sets
  // that keep every visible parent served. A shared command counts as
  // service, but its own reservation cannot be taken by another view.
  function replacements(): Attempt[][] {
    const visible: Attempt[] = [];
    for (const id of demand) {
      const read = pending.get(id);
      if (read) {
        visible.push(read);
      }
    }
    const sets: Attempt[][] = [[]];
    for (const read of visible.reverse()) {
      if (read.entry.ref.partId === route?.waiting) {
        continue;
      }
      const siblings = visible.filter(
        (other) => other !== read && other.entry.parentPartId === read.entry.parentPartId,
      );
      const count = sets.length;
      for (let i = 0; i < count; i++) {
        const prior = sets[i]!;
        if (siblings.some((other) => !prior.includes(other))) {
          sets.push([...prior, read]);
        }
      }
    }
    return sets.slice(1).sort((a, b) => a.length - b.length);
  }

  function fitsAfterRelease(
    entry: PyramidEntry,
    protection: Protection,
    reads: Attempt[],
  ): boolean {
    const total = { ...protection.total };
    for (const {
      entry: { ref },
    } of reads) {
      total.bytes -= ref.byteLength;
      total.records -= ref.recordCount;
    }
    return canContinue(entry, { ...protection, total });
  }

  function fitsPacket({ ref }: PyramidEntry): boolean {
    return ref.byteLength <= source.limits.maxBytes && ref.recordCount <= source.limits.maxRecords;
  }

  // Reprice a suspended path with today's pins and reservations. The same
  // byte total can be shared with a sibling, or tied up in a distant path.
  function canContinue(entry: PyramidEntry, charge: Protection): boolean {
    const probe = frontier.get(entry.ref.partId);
    if (!probe) {
      return store.admission(entry, source.cache, charge) === 'ready';
    }
    return probe.needs.some(
      ({ bytes, records }) =>
        store.admission(
          entry,
          {
            maxBytes: source.cache.maxBytes - bytes,
            maxRecords: source.cache.maxRecords - records,
          },
          charge,
        ) === 'ready',
    );
  }

  function admit(entry: PyramidEntry, path?: Route, shared?: () => Protection): Admission {
    const { ref } = entry;
    const id = ref.partId;
    // A provider can publish a bounded root whose descendants exceed the
    // consumer's independent per-packet budget. Never request such a packet.
    if (path && !fitsPacket(entry)) {
      return 'budget';
    }
    if (pending.has(id)) {
      // The command is sharing a visible read. Its previous slot can
      // now go to the next visible packet without waiting for a reply.
      if (path && demand.size > pending.size) {
        hooks.changed();
      }
      return 'ready';
    }
    if (shared && frontier.has(id) && !canContinue(entry, shared())) {
      blocked.add(id);
      return 'budget';
    }
    while (
      store.residentBytes + reservedBytes + ref.byteLength > source.cache.maxBytes ||
      store.residentRecords + reservedRecords + ref.recordCount > source.cache.maxRecords
    ) {
      const charge = shared ? shared() : protect(false);
      const evicted: number[] = [];
      const result = store.makeRoom(
        entry,
        source.cache,
        reservedBytes,
        reservedRecords,
        charge,
        (part) => {
          suspendProbes(part);
          if (usesPart(trace, part.ref.partId)) {
            trace.resetAnchors();
          }
          evicted.push(part.ref.partId);
        },
      );
      if (result === 'ready') {
        // Release all pages and check the GPU once before entering the supplier.
        hooks.evict(evicted);
        if (!disposed) {
          hooks.changed();
        }
        break;
      }
      if (shared) {
        blocked.add(id);
        return result;
      }
      // Only a competing reservation can be preempted by a route.
      const lowest = result === 'wait' && lowestVisible();
      if (!lowest) {
        return 'budget';
      }
      blocked.add(lowest.entry.ref.partId);
      abort(lowest);
      // A smaller command reservation can leave room for a different
      // visible packet, even if the command itself never gets a reply.
      if (!disposed) {
        hooks.changed();
      }
      if (route !== path) {
        return 'budget';
      }
    }
    if (disposed || store.entries.get(id) !== entry || (path ? route !== path : !demand.has(id))) {
      return 'budget';
    }
    const controller = new AbortController();
    const attempt = { entry, controller };
    pending.set(id, attempt);
    reservedBytes += ref.byteLength;
    reservedRecords += ref.recordCount;
    blocked.delete(id);
    forgetFailure(id);
    const { signal } = controller;
    request(() => source.read(ref, signal), signal, {
      available,
      install: (buffer) => accept(attempt, buffer),
      fail: (reason) => fail(attempt, reason),
    });
    return 'ready';
  }

  function schedule(): void {
    // An abort listener may retry synchronously while a route is reclaiming
    // space. Finish reserving that step before any view can take its slot.
    if (route && route.waiting !== null && !pending.has(route.waiting)) {
      hooks.changed();
      return;
    }
    blocked.clear();
    if (!demand.size) {
      return;
    }
    // Reuse the common protection cost across refusals. An accepted read
    // can reenter the host, so the next candidate needs a fresh snapshot.
    let charge: Protection | undefined;
    const shared = () => (charge ??= protect(true));
    // First offer one request per parent, then fill remaining slots in LOD order.
    const parents = new Set<number>();
    for (const [id, { entry }] of pending) {
      if (demand.has(id)) {
        parents.add(entry.parentPartId!);
      }
    }
    let options: Attempt[][] | undefined;
    function resetCharges(): void {
      charge = undefined;
      options = undefined;
    }

    for (const first of [true, false]) {
      for (const id of demand) {
        const command = route?.waiting;
        const extra = command !== undefined && command !== null && pending.has(command) ? 1 : 0;
        const full = pending.size >= VISIBLE_READS + extra;
        if (disposed) {
          return;
        }
        if (
          store.parts.has(id) ||
          pending.has(id) ||
          failed.has(id) ||
          frontier.get(id)?.needs.length === 0 ||
          blocked.has(id)
        ) {
          continue;
        }
        const entry = store.entries.get(id);
        if (!entry) {
          continue;
        }
        // Per-packet limits are known even when no slot is free.
        if (!fitsPacket(entry)) {
          blocked.add(id);
          continue;
        }
        if (first && parents.has(entry.parentPartId!)) {
          continue;
        }
        let result = full ? undefined : admit(entry, undefined, shared);
        if (first && result !== 'ready' && pending.size > parents.size) {
          // A pan can introduce another parent after siblings have taken
          // the slots or the remaining bytes/records. Cancel the smallest
          // sufficient set, preferring lower LOD priority on ties.
          const victims = (options ??= replacements()).find((reads) =>
            fitsAfterRelease(entry, shared(), reads),
          );
          if (victims) {
            const currentRoute = route;
            for (const read of victims) {
              const count = pending.size;
              abort(read);
              // A host listener may take the released slot, end the
              // command, or change the view. Resume from fresh demand.
              if (
                disposed ||
                route !== currentRoute ||
                route?.waiting !== command ||
                !demand.has(id) ||
                pending.size !== count - 1
              ) {
                if (!disposed) {
                  hooks.changed();
                }
                return;
              }
            }
            resetCharges();
            result = admit(entry, undefined, shared);
          }
        }
        if (result === 'ready') {
          resetCharges();
          parents.add(entry.parentPartId!);
        } else if (full && !first && !canContinue(entry, shared())) {
          blocked.add(id);
        }
      }
    }
  }

  function select(ids: ReadonlySet<string>): void {
    if (!disposed) {
      store.select(ids);
    }
  }

  function setDemand(ids: Iterable<number>): void {
    demand.clear();
    ordered.length = 0;
    let bytes = store.residentBytes + reservedBytes;
    let records = store.residentRecords + reservedRecords;
    let tentative = false;
    for (const id of ids) {
      const entry = store.entries.get(id);
      if (!entry || entry.parentPartId === null) {
        continue;
      }
      ordered.push(id);
      if (!pending.has(id) && !failed.has(id) && frontier.get(id)?.needs.length !== 0) {
        bytes += entry.ref.byteLength;
        records += entry.ref.recordCount;
        tentative ||= entry.parentPartId !== root.ref.partId && !used.has(entry.parentPartId);
      }
    }
    // Under pressure, try an untested child before reopening a prefix.
    // Otherwise deeper neighbors can keep evicting each other's parents
    // before a single terminal gets a chance to supply the first roof.
    if (tentative && (bytes > source.cache.maxBytes || records > source.cache.maxRecords)) {
      const depth = (id: number) => {
        const parent = store.entries.get(id)!.parentPartId!;
        return used.has(parent) ? 0 : store.depth(parent);
      };
      ordered.sort(
        (a, b) => Number(frontier.has(a)) - Number(frontier.has(b)) || depth(b) - depth(a),
      );
    }
    for (const id of ordered) {
      demand.add(id);
    }
    for (const id of failed.keys()) {
      if (store.entries.has(id) && !demand.has(id)) {
        forgetFailure(id);
      }
    }
    for (const [edge, failures] of collapsed) {
      if (!demand.has(edge)) {
        for (const id of failures) {
          forgetFailure(id);
        }
        collapsed.delete(edge);
        frontier.delete(edge);
      }
    }
    for (const [id, attempt] of pending) {
      if (!demand.has(id) && route?.waiting !== id) {
        abort(attempt);
      }
    }
    schedule();
    notify();
  }

  function commit(frame: CacheFrame): void {
    if (disposed) {
      return;
    }
    const { used: presented, demand: wanted, demandKey, coverage } = frame;
    const previousRoof = soleRoof;
    soleRoof = coverage.sole;
    if (demandKey !== lastKey) {
      lastKey = demandKey;
      frontier.clear();
    } else if (coverage.cheaper || (previousRoof !== null && previousRoof !== soleRoof)) {
      // Restore only the edges whose refusal no longer holds. The revision
      // also reaches deferred descendants when a collapsed parent reopens.
      if (coverage.cheaper) {
        priceRevision++;
      }
      for (const [id, probe] of frontier) {
        if (probe.roof !== undefined || probe.priceRevision !== undefined) {
          restoreProbe(id, probe);
        }
      }
    }
    refusals.clear();
    for (const id of coverage.missed) {
      refusals.set(id, 'visibility');
    }
    for (const id of coverage.waiting) {
      refusals.set(id, 'roof');
    }
    for (const id of coverage.deferred) {
      refusals.set(id, 'price');
    }
    arrivals.clear();
    used.clear();
    for (const id of presented) {
      used.add(id);
    }
    store.touch(used);
    setDemand(wanted);
  }

  function retry(): void {
    if (!disposed && failed.size) {
      for (const id of failed.keys()) {
        forgetFailure(id);
      }
      for (const edge of collapsed.keys()) {
        collapsed.delete(edge);
        const probe = frontier.get(edge);
        if (probe) {
          restoreProbe(edge, probe);
        }
      }
      schedule();
      notify();
    }
  }

  function end(path: Route, result: Resolution): void {
    if (route !== path) {
      return;
    }
    route = undefined;
    path.signal.removeEventListener('abort', path.cancel);
    path.finish(result);
    const id = path.waiting;
    const resume = demand.size > 0 && (id !== null || blocked.size > 0);
    if (id !== null && !demand.has(id)) {
      const attempt = pending.get(id);
      if (attempt) {
        abort(attempt);
      }
    } else if (pending.size > VISIBLE_READS) {
      // The command shared its fourth slot with the view. Hand the slot
      // back without cutting off a neighbor when siblings share a parent.
      const lowest = replacements()[0]?.[0] ?? lowestVisible();
      if (lowest) {
        abort(lowest);
      }
    }
    path.lookup?.abort('Pyramid lookup ended');
    if (!disposed && resume) {
      hooks.changed();
    }
  }

  function failNavigation(reason: unknown, path?: Route): void {
    const error = sourceError(reason, 'Invalid pyramid location');
    if (disposed || !available() || (path && route !== path)) {
      return;
    }
    lastError = Object.freeze({ operation: 'locate', partId: null, error });
    if (path) {
      end(path, 'error');
    }
    notify();
  }

  /** Continue through resident intervals, stopping at the first missing packet.
   * The command's pin advances to its deepest confirmed carrier. */
  function advance(path: Route): void {
    const { terminal, id } = path;
    let entry = store.entries.get(path.waiting ?? path.carrier)!;
    for (;;) {
      // A concurrent view read can rule out an address while its packet is pending.
      if (!store.allowsTerminal(id, terminal, entry)) {
        failNavigation(new Error('Invalid pyramid location'), path);
        return;
      }
      if (entry.summary.kind === 'primary' && entry.summary.id === id) {
        store.touch([path.carrier]);
        path.finish({ entry });
        return;
      }
      const part = store.parts.get(entry.ref.partId);
      if (!part) {
        if (path.waiting !== null) {
          return;
        }
        path.waiting = entry.ref.partId;
        if (admit(entry, path) !== 'ready') {
          end(path, 'budget');
        }
        notify();
        return;
      }
      path.waiting = null;
      path.carrier = part.ref.partId;
      if (!part.childCount) {
        const object = store.objects.get(id);
        if (!object) {
          failNavigation(new Error('Pyramid location does not contain target'), path);
          return;
        }
        store.touch([path.carrier]);
        path.finish({ entry, object });
        return;
      }
      entry = childAt(part, terminal);
    }
  }

  function locate(path: Route, hint: PyramidLocation | undefined): void {
    const { id } = path;
    const { limits } = source;
    const { version } = root.ref;
    const idBytes = 4 + 2 * id.length;
    if (idBytes > limits.maxBytes) {
      end(path, 'budget');
      return;
    }
    const fits =
      limits.maxRecords >= 7 &&
      idBytes + 4 + keys.reduce((sum, key) => sum + 4 + 2 * version[key].length, 0) <=
        limits.maxBytes;
    const acceptAddress = (address: PyramidLocation) => {
      const terminal = address.terminal;
      check(
        address.id === id &&
          Number.isInteger(terminal) &&
          root.firstTerminal <= terminal &&
          terminal < root.endTerminal,
        'Invalid pyramid location',
      );
      if (available() && route === path) {
        path.terminal = terminal;
        advance(path);
      }
    };
    if (hint !== undefined && samePyramidVersion(hint.version, version)) {
      if (!fits) {
        end(path, 'budget');
      } else {
        acceptAddress(hint);
      }
    } else if (route === path) {
      const local = store.terminals.get(id);
      if (local !== undefined) {
        path.terminal = local;
        advance(path);
        return;
      }
      const lookup = new AbortController();
      path.lookup = lookup;
      const { signal } = lookup;
      request(() => source.locate(id, signal), signal, {
        available,
        install(result) {
          if (route !== path) {
            return;
          }
          delete path.lookup;
          if (result === null) {
            end(path, 'missing');
            return;
          }
          check(
            fits && samePyramidVersion(snapshotPyramidVersion(result.version), version),
            'Invalid pyramid location version or size',
          );
          acceptAddress(result);
        },
        fail(reason) {
          delete path.lookup;
          failNavigation(reason, path);
        },
      });
    }
  }

  function resolve(
    id: string,
    location: PyramidLocation | undefined,
    signal: AbortSignal,
  ): Promise<Resolution> {
    if (disposed || signal.aborted) {
      return Promise.resolve('cancelled');
    }
    route?.cancel();
    if (disposed || signal.aborted || route) {
      return Promise.resolve('cancelled');
    }
    if (lastError && (lastError.partId === null || !failed.has(lastError.partId))) {
      lastError = null;
    }
    return new Promise<Resolution>((finish) => {
      const path: Route = {
        id,
        signal,
        cancel: () => end(path, 'cancelled'),
        finish,
        terminal: 0,
        carrier: root.ref.partId,
        waiting: null,
      };
      route = path;
      signal.addEventListener('abort', path.cancel, { once: true });
      try {
        locate(path, location);
      } catch (reason) {
        failNavigation(reason, path);
      }
      notify();
    });
  }

  // A supplier's abort callback can reenter disposal. It must be able to
  // finish the remaining signals after all reservations have been released.
  let aborting: AbortController[] | undefined;
  function dispose(beforeAbort?: () => void): void {
    disposed = true;
    arrivals.clear();
    used.clear();
    demand.clear();
    ordered.length = 0;
    blocked.clear();
    failed.clear();
    collapsed.clear();
    frontier.clear();
    refusals.clear();
    lastError = null;
    reported = null;
    store.clear();
    aborting ??= Array.from(pending.values(), (attempt) => attempt.controller);
    pending.clear();
    reservedBytes = 0;
    reservedRecords = 0;
    // A lookup is another supplier call. Detach the route now but notify
    // all suppliers only after the command has released its host listeners.
    if (route?.lookup) {
      aborting.unshift(route.lookup);
      delete route.lookup;
    }
    route?.cancel();
    try {
      beforeAbort?.();
    } finally {
      while (aborting.length) {
        aborting.shift()!.abort('Pyramid installation disposed');
      }
    }
  }

  return {
    source,
    root,
    trace,
    parts: store.parts,
    get revision() {
      return store.revision;
    },
    detail,
    awaitingCoverage,
    commit,
    select,
    resolve,
    failNavigation,
    retry,
    pause: () => setDemand([]),
    dispose,
  };
}
