import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import type { Readable, Writable } from 'node:stream';
import type { Locator } from '@playwright/test';

export function buildDigest(files: ReadonlyMap<string, string>): string {
  const hash = createHash('sha256');
  for (const name of [...files.keys()].sort()) {
    hash.update(name).update('\0').update(files.get(name)!).update('\n');
  }
  return hash.digest('hex');
}

// The in-page watchdog handles stalled frames. Leave time for slow software
// rendering and keep an outer deadline if the browser-side promise never settles.
export async function waitForReport(
  download: Pick<Locator, 'waitFor'>,
  cancel: Pick<Locator, 'click'>,
  onFailure: (message: string) => void,
): Promise<void> {
  try {
    await download.waitFor({ timeout: 90 * 60_000 });
  } catch (error) {
    onFailure(`Benchmark report was unavailable: ${String(error)}`);
    await cancel.click({ timeout: 15_000 }).catch(() => undefined);
    await download.waitFor({ timeout: 30_000 });
  }
}

export type DisplayConfirmation = 'unchanged' | 'changed' | 'unconfirmed';

export async function confirmDisplay(
  input: Readable,
  output: Writable,
  mode: string,
  hz: number,
): Promise<DisplayConfirmation> {
  const reader = createInterface({ input, output });
  const closed = new AbortController();
  const abort = () => closed.abort();
  reader.once('close', abort);
  reader.once('SIGINT', abort);
  try {
    const answer = await reader.question(
      `Did the display remain in "${mode}" at ${hz} Hz throughout this run? [yes/no] `,
      { signal: AbortSignal.any([closed.signal, AbortSignal.timeout(120_000)]) },
    );
    switch (answer.trim().toLowerCase()) {
      case 'yes':
        return 'unchanged';
      case 'no':
        return 'changed';
      default:
        return 'unconfirmed';
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      return 'unconfirmed';
    }
    throw error;
  } finally {
    reader.close();
  }
}

export function displayVerdict(
  measured: 'pass' | 'fail',
  reasons: readonly string[],
  confirmation: DisplayConfirmation,
) {
  switch (confirmation) {
    case 'unchanged':
      return { displayConfirmation: confirmation, status: measured, reasons };
    case 'changed':
      return {
        displayConfirmation: confirmation,
        status: 'invalid',
        reasons: [...reasons, 'The operator reported a display mode or refresh rate change.'],
      };
    case 'unconfirmed':
      return {
        displayConfirmation: confirmation,
        status: 'unverified',
        reasons: [
          ...reasons,
          'The physical display mode and refresh rate need post-run confirmation.',
        ],
      };
  }
}
