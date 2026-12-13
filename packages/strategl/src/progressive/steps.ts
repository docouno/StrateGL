/** Suspend between slices until the producer can make progress again. */
export type WaitForStep = (resume: () => void) => void;

/** Schedule real browser tasks. Keep cancellation synchronous even between slices. */
export function runSteps<T>(
  steps: Generator<void | WaitForStep, T>,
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
      const current: Generator<void | WaitForStep, unknown> = steps;
      current.return(undefined);
    }
  }
  function stop(): void {
    signal.removeEventListener('abort', cancel);
    port1.onmessage = null;
    port2.onmessage = null;
    port1.close();
    port2.close();
  }
  signal.addEventListener('abort', cancel);
  function run(this: MessagePort): void {
    const until = performance.now() + 5;
    do {
      if (signal.aborted) {
        return;
      }
      let result: IteratorResult<void | WaitForStep, T>;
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
      if (result.value) {
        result.value(() => this.postMessage(null));
        return;
      }
    } while (performance.now() < until);
    // Alternate receivers. Some hosts drain a single port's pending messages
    // before servicing another port or a timer that can cancel this work.
    this.postMessage(null);
  }
  port1.onmessage = run;
  port2.onmessage = run;
  port2.postMessage(null);
}
