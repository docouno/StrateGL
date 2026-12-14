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
  if (lifetime.aborted) {
    return;
  }
  if (dependent.aborted) {
    abort();
    return;
  }
  function release(): void {
    dependent.removeEventListener('abort', abort);
    lifetime.removeEventListener('abort', release);
  }
  dependent.addEventListener('abort', abort, { once: true });
  lifetime.addEventListener('abort', release, { once: true });
  return { signal: dependent, release };
}
