/** A default AbortError can retain the finished graph through its stack. */
export function stopWork(controller: AbortController): void {
  controller.abort('Graph work ended');
}

/** A host listener can stop dispatch of the original abort event. Observe
 * cancellation on a private dependent signal. Its flag is set before any
 * listener runs, even if the host reenters the worker channel first. */
export function listenForAbort(
  source: AbortSignal | undefined,
  abort: () => void,
  lifetime: AbortSignal,
): { signal: AbortSignal; release: () => void } | undefined {
  if (source === undefined || lifetime.aborted) {
    return;
  }
  const dependent = AbortSignal.any([source]);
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
