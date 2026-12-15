/** Complete a resumable calculation synchronously for a headless caller. */
export function drain<T>(steps: Generator<void, T>): T {
  for (;;) {
    const result = steps.next();
    if (result.done) {
      return result.value;
    }
  }
}
