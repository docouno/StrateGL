import { hardwareViewport } from '../src/benchmark-report.ts';
import process from 'node:process';
import { monitorDisplay } from './driver.ts';

export function measurementDpr(operator, backgroundDpr) {
  if (operator) {
    return operator.dpr ?? hardwareViewport.dpr;
  }
  const dpr = Number(backgroundDpr ?? hardwareViewport.dpr);
  if (dpr !== 1 && dpr !== 2) {
    throw new Error('Expected DPR 1 or 2.');
  }
  return dpr;
}

export function measurementContext(browser, operator, dpr) {
  const { width, height } = hardwareViewport;
  return browser.newContext({
    serviceWorkers: 'block',
    ...(operator ? { viewport: null } : { viewport: { width, height }, deviceScaleFactor: dpr }),
  });
}

// A hidden page can stop receiving animation frames. Closing that one
// target rejects pending evaluations even when its own timers are frozen.
export async function guardDisplay(page, timeout = 240000) {
  const stop = (reason) => {
    void page.close({ reason }).catch(() => {});
  };
  const timer = setTimeout(() => stop('Measurement deadline exceeded'), timeout);
  page.once('close', () => clearTimeout(timer));
  await page.exposeFunction('__stopMeasurement', stop);
  await page.evaluate(() => {
    const abort = ({ type }) => window.__stopMeasurement('Display interrupted: ' + type);
    // Disposing a focused canvas blurs that element while the window
    // still has focus. Do not capture descendant blur events.
    window.addEventListener('blur', abort, { once: true });
    for (const type of ['visibilitychange', 'webglcontextlost']) {
      window.addEventListener(type, abort, { capture: true, once: true });
    }
    if (window.displayInterrupted) {
      abort({ type: 'focus' });
    }
  });
}

// Only an installed, still pending monitor can request tab selection.
function activated() {
  const interrupted = window.displayInterrupted;
  if (interrupted === null) {
    return false;
  }
  if (interrupted !== false) {
    throw new Error('Display interrupted during activation.');
  }
  return true;
}

export async function preparePage(page, url, operator, dpr) {
  const session = await page.context().newCDPSession(page);
  if (operator) {
    // Only the initial blank tab can request activation. Never bring a
    // measurement document back to the front, even while it loads.
    await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
    if (!(await page.evaluate(monitorDisplay, true))) {
      await page.bringToFront();
      await page.waitForFunction(activated, undefined, { polling: 25, timeout: 5000 });
    }
    await page.addInitScript(monitorDisplay);
    await page.evaluate(activated);
  }
  await page.goto(url);
  if (operator) {
    // A renderer change can restore Playwright's default focus override.
    await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
    await page.evaluate(activated);
  } else {
    await page.evaluate(monitorDisplay);
  }
  // Keep a blur during initial placement, even if focus returns before
  // the surface settles. Fullscreen itself can legitimately resize it.
  await guardDisplay(page, operator || process.env.M1_BACKGROUND === '1' ? 240000 : 1800000);
  if (operator) {
    const { windowId } = await session.send('Browser.getWindowForTarget');
    const setBounds = (bounds) => session.send('Browser.setWindowBounds', { windowId, bounds });
    if (operator.displayPoint) {
      // Position in normal state first. Fullscreen and coordinates cannot be
      // requested together. Verify the actual output even if the WM ignores us.
      const [x, y] = operator.displayPoint;
      const { width, height } = hardwareViewport;
      await setBounds({ windowState: 'normal' });
      await setBounds({ left: x - width / 2, top: y - height / 2, width, height });
    }
    await setBounds({ windowState: 'fullscreen' }).catch(() => {});
  }
  await page.waitForFunction(
    ({ width, height, dpr, point, settleMs }) => {
      const ok =
        !document.hidden &&
        document.hasFocus() &&
        innerWidth >= width &&
        innerHeight >= height &&
        screen.width >= width &&
        screen.height >= height &&
        devicePixelRatio === dpr &&
        (!point ||
          (point[0] >= screenX &&
            point[0] < screenX + innerWidth &&
            point[1] >= screenY &&
            point[1] < screenY + innerHeight));
      if (!ok) {
        window.__openingStable = undefined;
        return false;
      }
      if (!settleMs) {
        return true;
      }
      const key = [screenX, screenY, innerWidth, innerHeight, dpr].join('/');
      const now = performance.now();
      if (window.__openingStable?.key !== key) {
        window.__openingStable = { key, since: now };
      }
      return now - window.__openingStable.since >= settleMs;
    },
    { ...hardwareViewport, dpr, point: operator?.displayPoint, settleMs: operator ? 500 : 0 },
    { timeout: 15000 },
  );
  await page.evaluate((point) => {
    if (window.displayInterrupted) {
      throw new Error('Display interrupted during placement.');
    }
    if (point) {
      // The window manager may move a focused window without resizing it.
      // Pin the observed origin after fullscreen animation has settled.
      if (
        point[0] < screenX ||
        point[0] >= screenX + innerWidth ||
        point[1] < screenY ||
        point[1] >= screenY + innerHeight
      ) {
        throw new Error('The requested monitor changed during placement.');
      }
      window.__m1WindowOrigin = [screenX, screenY];
    }
    window.addEventListener(
      'resize',
      () => window.__stopMeasurement('Display interrupted: resize'),
      { once: true },
    );
  }, operator?.displayPoint);
  return session;
}

// Chromium acknowledges Tracing.end before the trace is ready. A renderer
// failure or a closed browser can prevent the final event from ever arriving.
export async function finishTrace(session, timeout = 30000) {
  const complete = Promise.withResolvers();
  const interrupted = Promise.withResolvers();
  const close = () =>
    interrupted.reject(new Error('Browser disconnected while finishing the trace'));
  const timer = setTimeout(
    () => interrupted.reject(new Error('Timed out waiting for the trace')),
    timeout,
  );
  session.once('Tracing.tracingComplete', complete.resolve);
  session.once('close', close);
  try {
    const [result] = await Promise.race([
      Promise.all([complete.promise, session.send('Tracing.end')]),
      interrupted.promise,
    ]);
    return result;
  } finally {
    clearTimeout(timer);
    session.off('Tracing.tracingComplete', complete.resolve);
    session.off('close', close);
  }
}
