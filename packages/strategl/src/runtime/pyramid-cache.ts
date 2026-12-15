import { check } from '../guards.js';
import { openPyramidPart } from '../layout/pyramid-codec.js';
import { keys, samePyramidVersion } from '../layout/pyramid-format.js';
import type {
  PyramidEntry,
  PyramidLocation,
  PyramidObject,
  PyramidPart,
} from '../layout/pyramid.js';
import { PyramidResidency } from './pyramid-residency.js';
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
  validate?(part: PyramidPart): void;
  changed(): void;
  error(): void;
  evict(partId: number): void;
}

export interface PyramidCache {
  readonly parts: ReadonlyMap<number, PyramidPart>;
  readonly revision: number;
  detail(): PyramidDetail;
  commit(
    used: Iterable<number>,
    demand: Iterable<number>,
    selection: Iterable<string>,
    demandKey: string | number,
  ): void;
  select(ids: Iterable<string>): void;
  resolve(
    id: string,
    location: PyramidLocation | undefined,
    signal: AbortSignal,
  ): Promise<Resolution>;
  failNavigation(error: Error): void;
  retry(): void;
  pause(): void;
  dispose(): void;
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

export function createPyramidCache(
  source: CapturedSource,
  root: PyramidPart,
  hooks: Hooks,
): PyramidCache {
  const store = new PyramidResidency(root);
  const pending = new Map<number, Attempt>();
  const failed = new Set<number>();
  const blocked = new Set<number>();
  const rejected = new Set<number>();
  const used = new Set<number>();
  const demand = new Set<number>();
  const selected = new Set<string>();
  let route: Route | undefined;
  let disposed = false;
  let lastKey: string | number | undefined;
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
      hooks.error();
    }
  }

  function* protect(entry: PyramidEntry) {
    yield root.ref.partId;
    yield* used;
    yield entry.parentPartId!;
    for (const attempt of pending.values()) {
      yield attempt.entry.parentPartId!;
    }
    if (route) {
      yield route.carrier;
    }
  }

  function evict(part: PyramidPart): void {
    const id = part.ref.partId;
    // An untried descendant can still supply the only visible roof. Never
    // turn interruption of that probe into a negative visibility result.
    const unfinished = part.children.some(
      ({ ref: { partId } }) =>
        demand.has(partId) && !rejected.has(partId) && !failed.has(partId) && !blocked.has(partId),
    );
    if (!unfinished) {
      rejected.add(id);
    }
    for (const { ref } of part.children) {
      rejected.delete(ref.partId);
      demand.delete(ref.partId);
      blocked.delete(ref.partId);
      forgetFailure(ref.partId);
    }
    hooks.evict(id);
    hooks.changed();
  }

  function forgetFailure(id: number): void {
    failed.delete(id);
    if (lastError?.partId === id) {
      lastError = null;
    }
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
    if (!current(attempt)) {
      return;
    }
    const id = part.ref.partId;
    store.insert(part);
    release(attempt);
    // Keep an arriving visible packet until one full frame has evaluated it.
    if (demand.has(id)) {
      used.add(id);
    }
    if (route?.waiting === id) {
      advance(route);
    }
    if (!disposed) {
      hooks.changed();
    }
  }

  function fail(attempt: Attempt, reason: unknown): void {
    const error = sourceError(reason, 'Pyramid part failed');
    if (!current(attempt)) {
      return;
    }
    const partId = attempt.entry.ref.partId;
    release(attempt);
    if (demand.has(partId)) {
      failed.add(partId);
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

  function admit(entry: PyramidEntry, path?: Route): boolean {
    const { ref } = entry;
    const id = ref.partId;
    // A provider can publish a bounded root whose descendants exceed the
    // consumer's independent per-packet budget. Never request such a packet.
    if (ref.byteLength > source.limits.maxBytes || ref.recordCount > source.limits.maxRecords) {
      return false;
    }
    if (pending.has(id)) {
      return true;
    }
    while (
      !store.makeRoom(
        ref,
        source.cache,
        reservedBytes,
        reservedRecords,
        protect(entry),
        selected,
        evict,
      )
    ) {
      if (!path || !pending.size) {
        return false;
      }
      // A stalled, lower-priority visible read may be holding the capacity
      // needed by a route. Do not let it immediately reclaim this space.
      const lowest = lowestVisible();
      if (!lowest) {
        return false;
      }
      blocked.add(lowest.entry.ref.partId);
      abort(lowest);
      if (route !== path) {
        return false;
      }
    }
    if (disposed || store.entries.get(id) !== entry || (path ? route !== path : !demand.has(id))) {
      return false;
    }
    const controller = new AbortController();
    const attempt = { entry, controller };
    pending.set(id, attempt);
    reservedBytes += ref.byteLength;
    reservedRecords += ref.recordCount;
    blocked.delete(id);
    rejected.delete(id);
    forgetFailure(id);
    const { signal } = controller;
    request(() => source.read(ref, signal), signal, {
      install: (buffer) => accept(attempt, buffer),
      fail: (reason) => fail(attempt, reason),
    });
    return true;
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
    // First offer one request per parent, then fill remaining slots in LOD order.
    const parents = new Set<number>();
    for (const { entry } of pending.values()) {
      parents.add(entry.parentPartId!);
    }
    for (const first of [true, false]) {
      for (const id of demand) {
        const command = route?.waiting;
        const extra = command !== undefined && command !== null && pending.has(command) ? 1 : 0;
        if (disposed || pending.size >= VISIBLE_READS + extra) {
          return;
        }
        if (
          store.parts.has(id) ||
          pending.has(id) ||
          failed.has(id) ||
          rejected.has(id) ||
          blocked.has(id)
        ) {
          continue;
        }
        const entry = store.entries.get(id);
        if (!entry || (first && parents.has(entry.parentPartId!))) {
          continue;
        }
        if (!admit(entry)) {
          if (demand.has(id)) {
            blocked.add(id);
          }
        } else {
          parents.add(entry.parentPartId!);
        }
      }
    }
  }

  function select(ids: Iterable<string>): void {
    if (!disposed) {
      selected.clear();
      for (const id of ids) {
        selected.add(id);
      }
    }
  }

  function setDemand(ids: Iterable<number>): void {
    demand.clear();
    // Finish tentative branches before an unrelated request can evict
    // their unpresented parent. Keep LOD order inside both groups.
    let ordinary: number[] | undefined;
    for (const id of ids) {
      const parent = store.entries.get(id)?.parentPartId;
      if (parent === undefined || parent === null) {
        continue;
      }
      if (parent !== root.ref.partId && !used.has(parent)) {
        demand.add(id);
      } else {
        (ordinary ??= []).push(id);
      }
    }
    if (ordinary) {
      for (const id of ordinary) {
        demand.add(id);
      }
    }
    for (const id of failed) {
      if (!demand.has(id)) {
        forgetFailure(id);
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

  function commit(
    presented: Iterable<number>,
    wanted: Iterable<number>,
    selection: Iterable<string>,
    key: string | number,
  ): void {
    if (disposed) {
      return;
    }
    if (key !== lastKey) {
      lastKey = key;
      rejected.clear();
    }
    used.clear();
    for (const id of presented) {
      used.add(id);
    }
    store.touch(used);
    select(selection);
    setDemand(wanted);
  }

  function retry(): void {
    if (!disposed && failed.size) {
      for (const id of failed) {
        forgetFailure(id);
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
    const resume = blocked.size > 0;
    const id = path.waiting;
    if (id !== null && !demand.has(id)) {
      const attempt = pending.get(id);
      if (attempt) {
        abort(attempt);
      }
    } else if (pending.size > VISIBLE_READS) {
      // The command shared its fourth slot with the view. Hand the slot
      // back to the next command without exceeding the visibility cap.
      const lowest = lowestVisible();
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
    if (disposed || (path && route !== path)) {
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
    path.waiting = null;
    let entry = store.entries.get(path.carrier)!;
    for (;;) {
      if (entry.summary.kind === 'primary' && entry.summary.id === id) {
        if (terminal !== entry.firstTerminal) {
          failNavigation(new Error('Invalid primary terminal'), path);
          return;
        }
        store.touch([path.carrier]);
        path.finish({ entry });
        return;
      }
      const part = store.parts.get(entry.ref.partId);
      if (!part) {
        path.waiting = entry.ref.partId;
        if (!admit(entry, path)) {
          end(path, 'budget');
        }
        notify();
        return;
      }
      path.carrier = part.ref.partId;
      if (!part.childCount) {
        const object = part.objects.find((row) => row.id === id);
        if (!object) {
          failNavigation(new Error('Pyramid location does not contain target'), path);
          return;
        }
        store.touch([path.carrier]);
        path.finish({ entry, object });
        return;
      }
      entry = part.children.find(
        (child) => child.firstTerminal <= terminal && terminal < child.endTerminal,
      )!;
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
    const local = store.terminals.get(id);
    const acceptAddress = (address: PyramidLocation) => {
      const terminal = address.terminal;
      check(
        address.id === id &&
          Number.isInteger(terminal) &&
          root.firstTerminal <= terminal &&
          terminal < root.endTerminal &&
          (local === undefined || local === terminal),
        'Invalid pyramid location',
      );
      if (route === path) {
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
      if (local !== undefined) {
        path.terminal = local;
        advance(path);
        return;
      }
      const lookup = new AbortController();
      path.lookup = lookup;
      const { signal } = lookup;
      request(() => source.locate(id, signal), signal, {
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
            fits && samePyramidVersion(result.version, version),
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

  function dispose(): void {
    disposed = true;
    used.clear();
    demand.clear();
    blocked.clear();
    failed.clear();
    rejected.clear();
    selected.clear();
    lastError = null;
    reported = null;
    store.clear();
    const attempts = [...pending.values()];
    pending.clear();
    reservedBytes = 0;
    reservedRecords = 0;
    route?.cancel();
    for (const attempt of attempts) {
      attempt.controller.abort('Pyramid installation disposed');
    }
  }

  return {
    parts: store.parts,
    get revision() {
      return store.revision;
    },
    detail,
    commit,
    select,
    resolve,
    failNavigation,
    retry,
    pause: () => setDemand([]),
    dispose,
  };
}
