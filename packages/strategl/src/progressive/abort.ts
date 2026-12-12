/** A host signal can cancel or replace its operation during registration. */
export function listenForAbort(
  source: AbortSignal | undefined,
  abort: () => void,
  lifetime: AbortSignal,
): void {
  if (!source || lifetime.aborted) {
    return;
  }
  if (source.aborted) {
    abort();
    return;
  }
  if (lifetime.aborted) {
    return;
  }
  try {
    source.addEventListener('abort', abort, { once: true });
  } finally {
    if (lifetime.aborted) {
      // The old owner's cleanup may have run before the actual registration.
      source.removeEventListener('abort', abort);
    }
  }
  if (!lifetime.aborted && source.aborted) {
    abort();
  }
}
