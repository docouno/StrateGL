/** Schedule real browser tasks. Keep cancellation synchronous even between slices. */
export function runSteps<T>(
  steps: Generator<void, T>,
  success: (value: T) => void,
  failure: (error: unknown) => void,
  signal: AbortSignal,
): void {
  if (signal.aborted) {
    return;
  }
  const { port1, port2 } = new MessageChannel();
  let executing = false;
  function cancel(): void {
    stop();
    if (!executing) {
      // The cancelled return value is ignored. Unwind any acquired resources.
      const current: Generator<void, unknown> = steps;
      current.return(undefined);
    }
  }
  function stop(): void {
    signal.removeEventListener('abort', cancel);
    port1.onmessage = null;
    port1.close();
    port2.close();
  }
  signal.addEventListener('abort', cancel);
  port1.onmessage = () => {
    const until = performance.now() + 5;
    do {
      if (signal.aborted) {
        return;
      }
      let result: IteratorResult<void, T>;
      try {
        executing = true;
        result = steps.next();
      } catch (error) {
        stop();
        if (!signal.aborted) {
          failure(error);
        }
        return;
      } finally {
        executing = false;
      }
      if (signal.aborted) {
        cancel();
        return;
      }
      if (result.done) {
        stop();
        success(result.value);
        return;
      }
    } while (performance.now() < until);
    port2.postMessage(null);
  };
  port2.postMessage(null);
}
