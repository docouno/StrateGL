/** A host listener can stop dispatch of the original abort event. Observe
 * cancellation on a private dependent signal for this operation instead. */
export function listenForAbort(
  source: AbortSignal | undefined,
  abort: () => void,
  lifetime: AbortSignal,
): (() => void) | undefined {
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
  return release;
}
