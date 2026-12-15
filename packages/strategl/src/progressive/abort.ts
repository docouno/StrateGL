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

/** Observe external cancellation via a private dependent AbortSignal when possible. */
export function listenForAbort(
  source: AbortSignalLike | undefined,
  abort: () => void,
  lifetime: AbortSignal,
): { signal: AbortSignalLike; release: () => void } | undefined {
  if (source === undefined || lifetime.aborted) {
    return;
  }
  const dependent: AbortSignalLike =
    typeof AbortSignal !== 'undefined' && source instanceof AbortSignal
      ? AbortSignal.any([source])
      : source;
  const aborted = dependent.aborted;
  if (lifetime.aborted) {
    return;
  }
  if (aborted) {
    abort();
    return;
  }
  let released = false;
  function release(): void {
    if (released) {
      return;
    }
    released = true;
    lifetime.removeEventListener('abort', release);
    detach();
  }
  function detach(): void {
    try {
      dependent.removeEventListener('abort', abort);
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
      dependent.addEventListener('abort', abort, { once: true });
    } finally {
      if (released) {
        detach();
      }
    }
    cancelled = !released && dependent.aborted;
  } catch (error) {
    // Registration owns both listeners until the last host read succeeds.
    release();
    throw error;
  }
  if (released) {
    return;
  }
  if (cancelled) {
    release();
    abort();
    return;
  }
  return { signal: dependent, release };
}
