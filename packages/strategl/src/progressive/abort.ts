import { check } from '../guards.js';
import type { AbortSignalLike } from './source.js';

/** Validate an optional AbortSignalLike consistently across mount/setGraph and WorkerTransport. */
export function validateAbortSignal(signal: unknown): AbortSignalLike | undefined {
  check(
    signal === undefined ||
      (typeof (signal as AbortSignalLike | null)?.aborted === 'boolean' &&
        typeof (signal as AbortSignalLike | null)?.addEventListener === 'function' &&
        typeof (signal as AbortSignalLike | null)?.removeEventListener === 'function'),
    'Invalid graph abort signal',
  );
  return signal as AbortSignalLike | undefined;
}

/** A default AbortError can retain the finished graph through its stack. */
export function stopWork(controller: AbortController): void {
  controller.abort('Graph work ended');
}

function dependentSignal(source: AbortSignalLike): AbortSignalLike {
  // The native brand check accepts signals from other realms. A structural
  // adapter can inherit AbortSignal.prototype without being a native signal.
  try {
    return AbortSignal.any([source as AbortSignal]);
  } catch {
    return source;
  }
}

/** Observe external cancellation via a private dependent AbortSignal when possible. */
export function listenForAbort(
  source: AbortSignalLike | undefined,
  abort: () => void,
  lifetime: AbortSignal,
): { signal: AbortSignalLike; release: () => void } | undefined {
  if (source === undefined || lifetime.aborted) {
    return;
  }
  const dependent = dependentSignal(source);
  const aborted = dependent.aborted;
  if (lifetime.aborted) {
    return;
  }
  if (aborted) {
    abort();
    return;
  }
  // A host can retain or queue its listener even after removal. Disconnect
  // the callback (and the work it owns) before calling back into the host.
  let notify: (() => void) | undefined = abort;
  const listener = () => notify?.();
  function release(): void {
    if (!notify) {
      return;
    }
    notify = undefined;
    lifetime.removeEventListener('abort', release);
    detach();
  }
  function detach(): void {
    try {
      dependent.removeEventListener('abort', listener);
    } catch {
      // A broken host signal must not block teardown or release of owned resources.
    }
  }
  // The host can end the lifetime inside addEventListener, before or
  // after attaching the listener. Detach immediately and cover a late
  // attachment once the call returns, even if it throws.
  lifetime.addEventListener('abort', release, { once: true });
  let cancelled: boolean;
  try {
    try {
      dependent.addEventListener('abort', listener, { once: true });
    } finally {
      if (!notify) {
        detach();
      }
    }
    cancelled = !!notify && dependent.aborted;
  } catch (error) {
    // Registration owns both listeners until the last host read succeeds.
    release();
    throw error;
  }
  if (!notify) {
    return;
  }
  if (cancelled) {
    release();
    abort();
    return;
  }
  return { signal: dependent, release };
}
