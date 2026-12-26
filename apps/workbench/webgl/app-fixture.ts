import { readFile } from 'node:fs/promises';
import { expect, test as base, type Page } from '@playwright/test';
import type {
  Engine,
  EngineStats,
  PlanDiagram,
  RenderBackendState,
  SpecimenPreview,
} from 'strategl';
import type { WorkbenchObservation } from '../src/observations.js';

type Frame = Extract<WorkbenchObservation, { type: 'frame' }>;
type Scene = Extract<WorkbenchObservation, { type: 'scene' }>;

interface AppTrace {
  engine?: Engine;
  readStats?: () => EngineStats;
  flyTo?: Engine['flyTo'];
  readTarget?: Engine['interaction']['getTarget'];
  readPlace?: (id: string) => ReturnType<NonNullable<Engine['placement']>['get']> | undefined;
  graph: Extract<WorkbenchObservation, { type: 'graph' }>[];
  frames: Frame[];
  states: RenderBackendState[];
  scene: Scene | null;
  sceneChanges: number;
  selectionChanges: number;
  lastHit: {
    source: string;
    kind: string;
    id: string;
    containerId?: string;
    z?: number;
    fragmentId: string;
  } | null;
  previews: readonly SpecimenPreview[];
  contexts: Set<WebGL2RenderingContext>;
  losses: number;
  errors: number[];
  writes: number;
  requests: number;
  wheelDelta?: number;
}

declare global {
  interface Window {
    appTrace: AppTrace;
  }
}

// Installed before any application code. All counters belong to this page.
function observeApp(observe: boolean): void {
  const trace: AppTrace = {
    graph: [],
    frames: [],
    states: [],
    scene: null,
    sceneChanges: 0,
    selectionChanges: 0,
    lastHit: null,
    previews: [],
    contexts: new Set(),
    losses: 0,
    errors: [],
    writes: 0,
    requests: 0,
  };
  window.appTrace = trace;
  window.addEventListener(
    'wheel',
    (event) => {
      trace.wheelDelta = event.deltaY;
    },
    { capture: true, passive: true },
  );
  const record = (event: WorkbenchObservation) => {
    switch (event.type) {
      case 'mount':
        trace.engine = event.engine;
        trace.readStats = () => event.engine.getStats();
        trace.flyTo = (pose, ms) => event.engine.flyTo(pose, ms);
        trace.readTarget = (id) => event.engine.interaction.getTarget(id);
        trace.readPlace = (id) => event.engine.placement?.get(id);
        break;
      case 'graph':
        if (event.stage === 'loading' || event.stage === 'revoked') {
          trace.lastHit = null;
          trace.scene = null;
        }
        trace.graph.push(event);
        break;
      case 'frame':
        trace.frames.push(event);
        break;
      case 'previews':
        trace.previews = event.views;
        break;
      case 'selection': {
        trace.selectionChanges++;
        const { source, hit } = event.event;
        trace.lastHit =
          hit && hit.kind !== 'background'
            ? {
                source,
                kind: hit.kind,
                id: hit.id,
                fragmentId: hit.fragmentId,
                ...(hit.kind === 'container'
                  ? { z: hit.worldPoint.z }
                  : { containerId: hit.containerId }),
              }
            : null;
        break;
      }
      case 'scene':
        trace.sceneChanges++;
        trace.scene = event;
        break;
      case 'state':
        trace.states.push(event.state);
        break;
    }
  };

  if (observe) {
    window.__observeWorkbench = record;
  }

  const request = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (callback) => {
    trace.requests++;
    return request(callback);
  };

  // Include offscreen canvases so creating a second preview context cannot
  // pass a test that only counts visible <canvas> elements.
  for (const proto of [HTMLCanvasElement.prototype, OffscreenCanvas.prototype]) {
    const native: unknown = Reflect.get(proto, 'getContext');
    if (typeof native !== 'function') {
      throw new Error('Canvas context factory missing');
    }
    Object.defineProperty(proto, 'getContext', {
      configurable: true,
      writable: true,
      value(this: HTMLCanvasElement | OffscreenCanvas, ...args: unknown[]) {
        const gl: unknown = Reflect.apply(native, this, args);
        if (gl instanceof WebGL2RenderingContext && !trace.contexts.has(gl)) {
          trace.contexts.add(gl);
          this.addEventListener('webglcontextlost', () => trace.losses++);
          const getError = gl.getError.bind(gl);
          gl.getError = () => {
            const error = getError();
            if (error !== gl.NO_ERROR) {
              trace.errors.push(error);
              if (error !== gl.CONTEXT_LOST_WEBGL) {
                // Keep failures visible across document reloads.
                console.error('Workbench WebGL error', error);
              }
            }
            return error;
          };
          for (const method of ['bufferData', 'bufferSubData'] as const) {
            const write: unknown = Reflect.get(gl, method);
            if (typeof write !== 'function') {
              throw new Error('WebGL buffer method missing');
            }
            Object.defineProperty(gl, method, {
              configurable: true,
              value: (...params: unknown[]) => {
                trace.writes++;
                Reflect.apply(write, gl, params);
              },
            });
          }
        }
        return gl;
      },
    });
  }
}

const abortedOverlayAllowed = new WeakSet<Page>();

export function allowAbortedOverlayRequests(page: Page): void {
  abortedOverlayAllowed.add(page);
}

/** Attach production routes and check every document, including a fresh tab
 * opened in the same context to verify persisted host data. */
export async function connectApp(page: Page, observe = true) {
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') {
      failures.push(message.text());
    }
  });
  page.on('requestfailed', (request) => {
    const errorText = request.failure()?.errorText;
    if (
      errorText === 'net::ERR_ABORTED' &&
      abortedOverlayAllowed.has(page) &&
      new URL(request.url()).pathname.startsWith('/assets/overlay-regions/')
    ) {
      return;
    }
    failures.push(`${request.method()} ${request.url()} ${errorText}`);
  });
  page.on('response', (response) => {
    if (!response.ok()) {
      failures.push(`${response.status()} ${response.url()}`);
    }
  });
  await page.addInitScript(observeApp, observe);
  await page.route('https://workbench.test/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const mime =
      path === '/' ? 'text/html' : path.endsWith('.css') ? 'text/css' : 'text/javascript';
    if (
      /^\/assets\/precomputed\/(?:\d+\.bin|(?:location\/\w+|edges\/(?:by-id\/\w+|adjacent\/e_\w+\/(?:first|c_\w+)))\.json)$/.test(
        path,
      ) ||
      /^\/assets\/overlay-regions\/(?:v1|v2)-(?:all|restricted)\/(?:\d+\.bin|(?:location\/[A-Za-z0-9_-]+|host\/(?:meta|fixed-index|groups\/[A-Za-z0-9_-]+))\.json)$/.test(
        path,
      )
    ) {
      try {
        await route.fulfill({
          contentType: path.endsWith('.json') ? 'application/json' : 'application/octet-stream',
          body: await readFile('dist' + path),
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
        await route.fulfill({ status: 404, body: 'Unknown map asset' });
      }
      return;
    }
    if (path !== '/' && !/^\/assets\/[\w.-]+\.(m?js|css)$/.test(path)) {
      await route.fulfill({ status: 404, body: 'Unknown asset' });
      return;
    }
    await route.fulfill({
      contentType: mime,
      body: await readFile(path === '/' ? 'dist/index.html' : 'dist' + path),
    });
  });
  return async () => {
    if (!page.isClosed()) {
      await checkGL(page);
    }
    expect(failures).toEqual([]);
  };
}

export { expect };
export const test = base.extend({
  reducedMotion: 'reduce',
  page: async ({ page }, use) => {
    const verify = await connectApp(page);
    await use(page);
    await verify();
  },
});

async function checkGL(page: Page): Promise<void> {
  const errors = await page.evaluate(() => {
    const trace = window.appTrace;
    for (const gl of trace.contexts) {
      gl.getError();
    }
    return { errors: trace.errors, losses: trace.losses };
  });
  expect(errors).toEqual({ errors: [], losses: 0 });
}

export async function openApp(page: Page, query = ''): Promise<void> {
  await page.goto('https://workbench.test/' + (query ? '?' + query.replace(/^\?/, '') : ''));
  await waitIdle(page);
}

// Idle frames can still have outstanding reads. Before a move or replacement,
// wait for one target per leaf (A1, A2, B) except any deliberately held branch.
export async function waitForMapDetails(page: Page, targets = ['n1', 'n10', 'n13']): Promise<void> {
  await page.waitForFunction(
    (ids) => ids.every((id) => !!window.appTrace.readTarget?.(id)),
    targets,
  );
}

export async function waitIdle(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const hud = page.getByRole('button', { name: 'Performance and state' });
  // The HUD can still show the previous idle frame after a camera command.
  await expect
    .poll(() =>
      hud.evaluate((button) => {
        const stats = window.appTrace.readStats?.();
        return stats?.idle && stats.frameId > 0 && button.textContent?.trim() === 'IDLE 0 FPS';
      }),
    )
    .toBe(true);
  await checkGL(page);
}

export async function snapshot(page: Page, name: string): Promise<void> {
  await waitIdle(page);
  await expect(page).toHaveScreenshot(name);
}

// Decode Playwright's compositor image. Reading the live GL backbuffer after
// presentation is unreliable with preserveDrawingBuffer disabled.
async function imageStats(page: Page, first: Buffer, second?: Buffer): Promise<number> {
  return page.evaluate(
    async ([before, after]) => {
      async function decode(encoded: string) {
        const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
        return ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height);
      }
      const a = await decode(before!);
      const colors = new Uint32Array(a.data.buffer);
      if (!after) {
        return new Set(colors).size;
      }
      const b = await decode(after);
      if (a.width !== b.width || a.height !== b.height) {
        throw new Error('Image dimensions differ');
      }
      const other = new Uint32Array(b.data.buffer);
      let difference = 0;
      for (let i = 0; i < colors.length; i++) {
        if (colors[i] !== other[i]) {
          difference++;
        }
      }
      return difference;
    },
    [first.toString('base64'), second?.toString('base64')],
  );
}

// Observe the actual host document without extending its lifetime. Restore
// the original method before the engine publishes to any listeners.
export async function applyMermaid(page: Page, text: string) {
  await page.getByRole('textbox', { name: 'Mermaid source' }).fill(text);
  const sheet = await page
    .getByRole('button', { name: 'Apply', exact: true })
    .evaluateHandle((apply: HTMLButtonElement) => {
      const engine = window.appTrace.engine!;
      const original = Object.getOwnPropertyDescriptor(engine, 'setScene')!;
      let diagram: PlanDiagram | undefined;
      Object.defineProperty(engine, 'setScene', {
        value(next: PlanDiagram) {
          Object.defineProperty(engine, 'setScene', original);
          diagram = next;
          engine.setScene(next);
        },
      });
      apply.click();
      return new WeakRef(diagram!);
    });
  await waitIdle(page);
  return sheet;
}

export function pixelDiff(page: Page, first: Buffer, second: Buffer): Promise<number> {
  return imageStats(page, first, second);
}

export function imageColors(page: Page, image: Buffer): Promise<number> {
  return imageStats(page, image);
}

export function frame(page: Page) {
  return page.evaluate(() => window.appTrace.frames.at(-1)!);
}

// Recover the camera basis from two CSS samples and project layout points independently.
export function projection({ stats, unit, origin }: Frame) {
  const scale = unit.x - origin.x;
  const iso = stats.viewMode === 'isometric';
  return {
    pitch: Math.hypot(scale, unit.y - origin.y),
    project(this: void, u: number, v: number, z = 0) {
      return {
        x: origin.x + scale * (iso ? u - v : u),
        y: origin.y + scale * (iso ? (u + v) / 2 - Math.sqrt(1.5) * z : v),
      };
    },
  };
}

export async function zoomTo(page: Page, pitch: number) {
  const previous = await frame(page);
  const before = projection(previous);
  const { width, height } = page.viewportSize()!;
  const delta = Math.round(500 * Math.log(before.pitch / pitch));
  await page.mouse.move(width / 2, height / 2);
  // Chromium converts the synthetic wheel delta from device to CSS pixels.
  await page.mouse.wheel(0, delta * previous.stats.dpr);
  await expect.poll(() => page.evaluate(() => window.appTrace.wheelDelta)).toBe(delta);
  const ratio = Math.exp(-delta * 0.002);
  await expect
    .poll(async () => projection(await frame(page)).pitch)
    .toBeCloseTo(before.pitch * ratio, 3);
  await waitIdle(page);
  const next = await frame(page);
  expect(next.origin.x - width / 2).toBeCloseTo((previous.origin.x - width / 2) * ratio);
  expect(next.origin.y - height / 2).toBeCloseTo((previous.origin.y - height / 2) * ratio);
  return next;
}
