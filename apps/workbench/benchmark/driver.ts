import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import type { Readable, Writable } from 'node:stream';
import type { Locator, Page } from '@playwright/test';

// Follow the local static imports emitted by the package build, including
// consecutive minified imports. The graph excludes separate entry points.
export function engineModules(read: (path: string) => string, entry = 'index.mjs'): Set<string> {
  const files = new Set([entry]);
  const imports = /(?:^|;)\s*import\s*(?:[^'"\n;]*\bfrom\s*)?["']\.\/([\w-]+\.mjs)["']/gm;
  for (const file of files) {
    for (const [, dependency] of read(file).matchAll(imports)) {
      files.add(dependency!);
    }
  }
  return files;
}

// Install before the timed import. A visible window on a second monitor
// can lose and regain focus without ever becoming hidden.
export function monitorDisplay(waitForActivation = false) {
  const focused = () => !document.hidden && document.hasFocus();
  let active = focused();
  let interrupted = !waitForActivation && !active;
  // Focus can arrive and leave again before bringToFront resolves. Arm
  // from the native event, independently of the controller's next poll.
  function activate() {
    active ||= focused();
  }
  function interrupt() {
    interrupted ||= active;
  }
  window.addEventListener('focus', activate);
  window.addEventListener('blur', interrupt);
  document.addEventListener('visibilitychange', () => {
    if (active) {
      interrupt();
    } else {
      activate();
    }
  });
  Object.defineProperty(window, 'displayInterrupted', {
    get() {
      activate();
      if (!active && !interrupted) {
        return null;
      }
      const origin = (window as Window & { __m1WindowOrigin?: [number, number] }).__m1WindowOrigin;
      if (origin && (window.screenX !== origin[0] || window.screenY !== origin[1])) {
        interrupt();
      }
      interrupted ||= !focused();
      return interrupted;
    },
  });
  return active;
}

export function buildDigest(files: ReadonlyMap<string, string>): string {
  const hash = createHash('sha256');
  for (const name of [...files.keys()].sort()) {
    hash.update(name).update('\0').update(files.get(name)!).update('\n');
  }
  return hash.digest('hex');
}

export async function openBenchmarkFrame(
  page: Page,
  url: string,
  viewport: { width: number; height: number; dpr: number },
  timeout = 5000,
) {
  const { width, height, dpr } = viewport;
  const hostUrl = new URL('/benchmark-host', url).href;
  await page.route(hostUrl, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><title>StrateGL benchmark</title>
        <style>body{margin:0}iframe{display:block;border:0;max-width:100vw;max-height:100vh}
        p{position:fixed;inset:0 auto auto 0;z-index:1;margin:0;padding:1em;background:white;color:black;font:menu}</style>
        <p>Make this Chromium window fullscreen (F11) if the benchmark does not fit. Measurement starts automatically.</p>
        <iframe title="StrateGL Workbench" width="${width}" height="${height}"></iframe>`,
    }),
  );
  await page.goto(hostUrl);
  await page.bringToFront();
  const screenSize = await page.evaluate(() => ({
    width: screen.width,
    height: screen.height,
    dpr: devicePixelRatio,
  }));
  if (screenSize.width < width || screenSize.height < height || screenSize.dpr !== dpr) {
    throw new Error(
      `The display is ${screenSize.width} × ${screenSize.height} CSS at DPR ${screenSize.dpr}. The benchmark needs ${width} × ${height} CSS at DPR ${dpr}.`,
    );
  }

  await page.locator('iframe').evaluate((frame: HTMLIFrameElement, src) => {
    frame.src = src;
  }, url);
  const app = page.frameLocator('iframe');
  await app.getByText('IDLE 0 FPS', { exact: true }).waitFor({ timeout: 30_000 });

  const session = await page.context().newCDPSession(page);
  try {
    await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
    const { windowId } = await session.send('Browser.getWindowForTarget');
    // A window can have ample room while extending beyond a monitor edge.
    // Ask the compositor to place the dedicated window on its display.
    await session
      .send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'fullscreen' } })
      .catch(() => {});
  } finally {
    await session.detach();
  }
  try {
    await page.waitForFunction(
      ({ width, height, dpr }) => {
        const frame = document.querySelector('iframe')!;
        const canvas = frame.contentDocument?.querySelector('canvas');
        const gl = canvas?.getContext('webgl2');
        const rect = canvas?.getBoundingClientRect();
        if (
          innerWidth < width ||
          innerHeight < height ||
          screen.width < width ||
          screen.height < height ||
          devicePixelRatio !== dpr ||
          rect?.width !== width ||
          rect.height !== height ||
          gl?.drawingBufferWidth !== width * dpr ||
          gl.drawingBufferHeight !== height * dpr
        ) {
          delete frame.dataset.readySince;
          return false;
        }
        // Resizing and navigation can produce a transient correct surface before
        // the compositor reapplies its final bounds. Keep timing outside the run.
        frame.dataset.readySince ??= String(performance.now());
        return performance.now() - Number(frame.dataset.readySince) >= 500;
      },
      viewport,
      { timeout },
    );
  } catch (error) {
    const size = await page.evaluate(
      () => `${innerWidth} × ${innerHeight} CSS at DPR ${devicePixelRatio}`,
    );
    throw new Error(
      `The window is ${size}. A visible ${width} × ${height} CSS canvas and ${width * dpr} × ${height * dpr} drawing buffer are required.`,
      { cause: error },
    );
  }
  await page.locator('p').evaluate((el) => el.remove());
  return app;
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

// The in-page watchdog handles stalled frames. Leave time for slow software
// rendering and keep an outer deadline if the browser-side promise never settles.
export async function waitForReport(
  download: Pick<Locator, 'waitFor'>,
  cancel: Pick<Locator, 'click' | 'waitFor'>,
  onFailure: (message: string) => void,
  readDiagnostic?: () => Promise<string | null>,
): Promise<void> {
  try {
    await cancel.waitFor({ state: 'detached', timeout: 90 * 60_000 });
  } catch (error) {
    if (!isTimeout(error)) {
      throw error;
    }
    onFailure(`Benchmark report was unavailable: ${String(error)}`);
    await cancel.click({ timeout: 15_000 }).catch(() => undefined);
    await download.waitFor({ timeout: 30_000 });
    return;
  }
  try {
    await download.waitFor({ timeout: 1_000 });
  } catch (error) {
    if (!isTimeout(error)) {
      throw error;
    }
    const diagnostic = await readDiagnostic?.();
    throw new Error(diagnostic || 'Benchmark finished without a report.', { cause: error });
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
      `Was the entire Workbench frame visible on the display in "${mode}" at ${hz} Hz throughout this run? [yes/no] `,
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
      return {
        displayConfirmation: confirmation,
        entireFrameConfirmed: true,
        status: measured,
        reasons,
      };
    case 'changed':
      return {
        displayConfirmation: confirmation,
        entireFrameConfirmed: false,
        status: 'invalid',
        reasons: [
          ...reasons,
          'The operator could not confirm the entire frame stayed visible in the recorded display mode and refresh rate.',
        ],
      };
    case 'unconfirmed':
      return {
        displayConfirmation: confirmation,
        entireFrameConfirmed: false,
        status: 'unverified',
        reasons: [
          ...reasons,
          'Full-frame visibility, display mode and refresh rate need post-run confirmation.',
        ],
      };
  }
}
