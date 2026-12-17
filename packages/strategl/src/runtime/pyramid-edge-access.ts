import { check, own } from '../guards.js';
import { pyramidEdgeHeaderCost, readEdgeReply } from '../layout/pyramid-edges.js';
import type {
  PyramidEdge,
  PyramidEdgeEnd,
  PyramidEdgeHeader,
  PyramidEdgeQuery,
  PyramidEdgeReply,
  PyramidPart,
} from '../layout/pyramid.js';
import { checkId } from '../layout/validation.js';
import { listenForAbort, validateAbortSignal } from '../progressive/abort.js';
import type { AbortSignalLike } from '../progressive/source.js';
import {
  request,
  sourceError,
  type CapturedSource,
  type PyramidEdgeContinuation,
  type PyramidEdgeRequest,
  type PyramidEdgeResult,
  type PyramidNavigation,
} from './pyramid-source.js';

interface Read {
  work: AbortController;
  complete: (result: PyramidEdgeResult) => void;
  unsubscribe?: () => void;
}

export function commandKeys(value: object): PropertyKey[] {
  check(typeof value === 'object' && value !== null && !Array.isArray(value), 'Expected command');
  const proto: unknown = Object.getPrototypeOf(value);
  check(proto === Object.prototype || proto === null, 'Expected command object');
  return Reflect.ownKeys(value);
}

export function commandSignal(options: {
  readonly signal?: AbortSignalLike;
}): AbortSignalLike | undefined {
  const keys = commandKeys(options);
  const present = Object.hasOwn(options, 'signal');
  check(
    present ? keys.length === 1 && keys[0] === 'signal' : keys.length === 0,
    'Invalid command options',
  );
  return validateAbortSignal(present ? options.signal : undefined);
}

export function commandError(message: string): TypeError {
  const error = new TypeError(message);
  error.stack = error.toString();
  return error;
}

interface EdgeAccess extends Pick<PyramidNavigation, 'loadEntityEdges' | 'setEdgeHighlight'> {
  owns(target: object): target is PyramidEdgeEnd;
  revoke(): void;
  drain(): void;
}

/** One read slot per installation. Neither the camera nor the part cache
 * owns this slot, and only the application retains pages and continuations. */
export function createEdgeAccess(
  source: CapturedSource,
  root: PyramidPart,
  live: () => boolean,
  select: (edge: PyramidEdge | null) => void,
): EdgeAccess {
  const { version } = source.ref;
  const { limits } = source;
  let continuations = new WeakMap<PyramidEdgeContinuation, { entityId: string; cursor: string }>();
  let rows = new WeakSet<PyramidEdge>();
  let ends = new WeakSet<PyramidEdgeEnd>();
  let active: Read | undefined;
  let revision = 0;
  const pendingAborts: (() => void)[] = [];

  function header(input: PyramidEdgeRequest): PyramidEdgeHeader | undefined {
    const keys = commandKeys(input);
    check(keys.length === 2 && keys.includes('kind'), 'Invalid edge request');
    const kind = own(input, 'kind');
    if (kind === 'edge') {
      const edgeId = own(input, 'edgeId') as string;
      check(keys.includes('edgeId'), 'Expected edge ID');
      checkId(edgeId, 'edgeId');
      return { kind, edgeId, version };
    }
    if (kind === 'adjacent') {
      const entityId = own(input, 'entityId') as string;
      check(keys.includes('entityId'), 'Expected entity ID');
      checkId(entityId, 'entityId');
      return { kind, entityId, version, cursor: null };
    }
    check(kind === 'continue' && keys.includes('continuation'), 'Expected continuation');
    const token = own(input, 'continuation');
    check(typeof token === 'object' && token !== null, 'Invalid continuation');
    const next = continuations.get(token as PyramidEdgeContinuation);
    return next && { kind: 'adjacent', ...next, version };
  }

  function accept(edge: PyramidEdge): void {
    rows.add(edge);
    ends.add(edge.source);
    ends.add(edge.target);
  }

  function publish(reply: PyramidEdgeReply): PyramidEdgeResult {
    const { status } = reply;
    if (status === 'found') {
      accept(reply.edge);
      return { status, edge: reply.edge };
    }
    if (status !== 'page') {
      return { status };
    }
    const { edges } = reply;
    for (const edge of edges) {
      accept(edge);
    }
    if (reply.complete) {
      return { status, edges, complete: true, continuation: null };
    }
    const continuation = Object.freeze({}) as PyramidEdgeContinuation;
    continuations.set(continuation, { entityId: reply.entityId, cursor: reply.nextCursor });
    return { status, edges, complete: false, continuation };
  }

  // A listener can dispose the engine or start another read during
  // unsubscribe. Put both operations on the queue before invoking either.
  function detach(): void {
    const previous = active;
    active = undefined;
    if (previous) {
      previous.complete({ status: 'cancelled' });
      if (previous.unsubscribe) {
        pendingAborts.push(previous.unsubscribe);
      }
      pendingAborts.push(() => previous.work.abort('Edge read cancelled'));
    }
  }

  function drain(): void {
    while (pendingAborts.length) {
      pendingAborts.shift()!();
    }
  }

  function current(read: Read): boolean {
    if (read === active && !live()) {
      detach();
      drain();
    }
    return read === active;
  }

  function finish(read: Read, result: PyramidEdgeResult): void {
    if (!current(read)) {
      return;
    }
    const owner = revision;
    active = undefined;
    read.unsubscribe?.();
    read.complete(live() && owner === revision ? result : { status: 'cancelled' });
  }

  return {
    owns(target): target is PyramidEdgeEnd {
      return ends.has(target as PyramidEdgeEnd);
    },
    setEdgeHighlight(edge) {
      if (!live()) {
        return;
      }
      if (edge !== null && !rows.has(edge)) {
        // A retained error must not keep the source via this closure's stack.
        const error = new RangeError('Expected an edge from this map');
        error.stack = error.toString();
        throw error;
      }
      select(edge);
    },
    async loadEntityEdges(input, options = {}) {
      if (!live()) {
        return { status: 'cancelled' };
      }
      const before = revision;
      let signal: AbortSignalLike | undefined;
      let key: PyramidEdgeHeader | undefined;
      try {
        key = header(input);
        signal = commandSignal(options);
        if (!key || signal?.aborted) {
          return { status: 'cancelled' };
        }
      } catch {
        if (!live() || revision !== before) {
          return { status: 'cancelled' };
        }
        throw commandError('Invalid edge request or abort signal');
      }
      if (!live() || revision !== before) {
        return { status: 'cancelled' };
      }
      const owner = ++revision;
      detach();
      drain();
      if (!live() || owner !== revision) {
        return { status: 'cancelled' };
      }
      const query: PyramidEdgeQuery = Object.freeze({ ...key, limits });
      const { bytes, records } = pyramidEdgeHeaderCost(query);
      let complete!: Read['complete'];
      const result = new Promise<PyramidEdgeResult>((resolve) => {
        complete = resolve;
      });
      const read: Read = { complete, work: new AbortController() };
      active = read;
      const owned = read.work.signal;
      function fail(error: unknown) {
        if (current(read)) {
          finish(read, { status: 'error', error: sourceError(error, 'Cannot read map edges') });
        }
      }
      try {
        const listener = listenForAbort(
          signal,
          () => {
            if (read === active) {
              detach();
              drain();
            }
          },
          owned,
        );
        if (listener) {
          read.unsubscribe = listener.release;
        }
        // Draining the previous supplier's abort can change this caller's
        // signal. Apply the same cancellation checks even for a local refusal.
        if (bytes > limits.maxBytes || records > limits.maxRecords) {
          finish(read, { status: 'budget' });
          return result;
        }
        request(() => source.loadEntityEdges(query, owned), owned, {
          available: () => current(read),
          install(value) {
            const { reply } = readEdgeReply(value, query, root);
            if (current(read)) {
              finish(read, publish(reply));
            }
          },
          fail,
        });
      } catch (error) {
        fail(error);
      }
      return result;
    },
    revoke() {
      revision++;
      continuations = new WeakMap();
      rows = new WeakSet();
      ends = new WeakSet();
      detach();
    },
    drain,
  };
}
