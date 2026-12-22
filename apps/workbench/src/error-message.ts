// Getting details from a thrown value must never interrupt a state check.
export function errorMessage(reason: unknown): string {
  try {
    const message: unknown = reason instanceof Error ? reason.message : reason;
    if (typeof message === 'string' && message.trim()) {
      return message;
    }
  } catch {
    // A listener can throw an object with an unreadable message.
  }
  return 'No details available.';
}
