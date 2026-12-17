import { check, errorMessage } from '../guards.js';
import {
  openPyramidPart,
  snapshotPyramidLimits,
  snapshotPyramidRef,
} from '../layout/pyramid-codec.js';
import { checkBudget } from '../layout/pyramid-format.js';
import type {
  PyramidEdge,
  PyramidEdgeEnd,
  PyramidLimits,
  PyramidLocation,
  PyramidPart,
  PyramidRef,
  PyramidSource,
} from '../layout/pyramid.js';
import type { SceneSnapshot } from '../layout/snapshot.js';
import type { AbortSignalLike } from '../progressive/source.js';

export interface PyramidScene {
  readonly source: PyramidSource;
  /** Bounds a single packet (including the descriptor for the root) or a single location or edge message. */
  readonly limits: PyramidLimits;
  /** Bounds all resident packets plus reservations for in-flight reads. */
  readonly cache: PyramidLimits;
}

export type PyramidRevealResult = 'focused' | 'missing' | 'cancelled' | 'budget' | 'error';

declare const continuation: unique symbol;

export interface PyramidEdgeContinuation {
  readonly [continuation]: 'pyramid-edge-continuation';
}

export type PyramidEdgeRequest =
  | { readonly kind: 'edge'; readonly edgeId: string }
  | { readonly kind: 'adjacent'; readonly entityId: string }
  | { readonly kind: 'continue'; readonly continuation: PyramidEdgeContinuation };

export type PyramidEdgeResult =
  | { readonly status: 'found'; readonly edge: PyramidEdge }
  | { readonly status: 'missing' }
  | ({ readonly status: 'page'; readonly edges: readonly PyramidEdge[] } & (
      | { readonly complete: false; readonly continuation: PyramidEdgeContinuation }
      | { readonly complete: true; readonly continuation: null }
    ))
  | { readonly status: 'cancelled' }
  | { readonly status: 'budget' }
  | { readonly status: 'error'; readonly error: Error };

export interface PyramidNavigation {
  /** A new request supersedes a pending edge read, independently of camera navigation. */
  loadEntityEdges(
    this: void,
    request: PyramidEdgeRequest,
    options?: { readonly signal?: AbortSignalLike },
  ): Promise<PyramidEdgeResult>;
  /** Only rows returned by this installation can be selected. */
  setEdgeHighlight(this: void, edge: PyramidEdge | null): void;
  /** Move the camera and focus to the confirmed target without changing selection. */
  reveal(
    this: void,
    target: string | PyramidLocation | PyramidEdgeEnd,
    options?: { readonly signal?: AbortSignalLike },
  ): Promise<PyramidRevealResult>;
  /** Retry failed requests that are still needed by the current view. */
  retry(this: void): void;
}

export interface PyramidDetail {
  readonly residentBytes: number;
  readonly residentRecords: number;
  readonly reservedBytes: number;
  readonly reservedRecords: number;
  readonly pending: number;
  readonly evictions: number;
  readonly budgetBlocked: number;
  readonly failed: number;
  readonly lastError: {
    readonly operation: 'locate' | 'part';
    readonly partId: number | null;
    readonly error: Error;
  } | null;
}

export type PyramidState =
  | { readonly state: 'loading'; readonly error: null }
  | { readonly state: 'ready'; readonly error: null; readonly detail: PyramidDetail }
  | { readonly state: 'error'; readonly error: Error };

export function isSource(scene: SceneSnapshot | PyramidScene): scene is PyramidScene {
  check(typeof scene === 'object' && scene !== null, 'Expected a scene or map source');
  return !('schemaVersion' in scene) && 'source' in scene;
}

/** A published diagnostic can outlive the installation. Keep neither a
 * supplier's attached objects nor the lazy stack of the receiving call. */
export function sourceError(error: unknown, fallback = 'Pyramid source failed'): Error {
  let message: string;
  try {
    const text = error instanceof Error ? errorMessage(error, fallback) : String(error);
    message = error === null || error === undefined ? fallback : text;
  } catch {
    message = fallback;
  }
  const reason = new Error(message);
  reason.stack = reason.toString();
  return reason;
}

interface Receiver<T> {
  available?(): boolean;
  install(value: T): void;
  fail(error: unknown): void;
}

export interface CapturedSource {
  readonly ref: PyramidRef;
  readonly limits: PyramidLimits;
  readonly cache: PyramidLimits;
  readonly read: PyramidSource['loadPart'];
  readonly loadEntityEdges: PyramidSource['loadEntityEdges'];
  readonly locate: PyramidSource['locate'];
}

/** Take a value snapshot before notifying the outgoing or incoming host. */
export function captureSource(input: PyramidScene): CapturedSource {
  const limits = snapshotPyramidLimits(input.limits);
  const cache = snapshotPyramidLimits(input.cache);
  const source = input.source;
  const ref = snapshotPyramidRef(source.root, limits, true);
  checkBudget(ref, cache, true);
  const read: unknown = Reflect.get(source, 'loadPart');
  const locate: unknown = Reflect.get(source, 'locate');
  const edges: unknown = Reflect.get(source, 'loadEntityEdges');
  check(
    typeof edges === 'function' && typeof read === 'function' && typeof locate === 'function',
    'Missing pyramid supplier',
  );
  return {
    limits,
    cache,
    ref,
    read: (read as PyramidSource['loadPart']).bind(source),
    loadEntityEdges: (edges as PyramidSource['loadEntityEdges']).bind(source),
    locate: (locate as PyramidSource['locate']).bind(source),
  };
}

// Own the chain even if starting or adopting the supplier's promise throws.
// Keep the executor's reference to start out of the pending callbacks' scope.
function invoke<T>(start: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve) => resolve(start()));
}

/** A supplier may ignore cancellation forever. Its Promise must keep neither
 * the consuming engine nor the packet that described the expected result. */
export function request<T>(
  start: () => Promise<T>,
  signal: AbortSignal,
  receiver: Receiver<T> | undefined,
): void {
  // Checking the view may itself cancel a request. Read the receiver
  // again after that check and retain no separate reference to the host.
  const current = () => (receiver?.available?.() === false ? undefined : receiver);
  if (!current() || signal.aborted) {
    return;
  }
  // The pending chain must also release the signal. A supplier's own
  // abort listener can otherwise keep its entire source reachable.
  let listening: AbortSignal | undefined = signal;
  const detach = () => {
    receiver = undefined;
    listening = undefined;
  };
  signal.addEventListener('abort', detach, { once: true });
  void invoke(start)
    .then((value) => current()?.install(value))
    .catch((error) => current()?.fail(error))
    .finally(() => listening?.removeEventListener('abort', detach));
}

export function requestRoot(
  { limits, ref, read }: CapturedSource,
  signal: AbortSignal,
  receiver: Receiver<PyramidPart>,
): void {
  request(() => read(ref, signal), signal, {
    install(buffer) {
      const part = openPyramidPart(buffer, { kind: 'root', ref }, limits);
      if (!signal.aborted) {
        receiver.install(part);
      }
    },
    fail: (error) => receiver.fail(error),
  });
}
