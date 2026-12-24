import { check } from './guards.js';
import { canPrepare, PendingSurface } from './render/webgl-surface.js';
import type * as Runtime from './runtime/engine.js';
import { capturePlatform, mounted, mountView, type MountRequest } from './runtime/mount-host.js';
import type { Surface } from './viewport/surface-events.js';

type Signal = typeof globalThis extends { AbortSignal: { prototype: infer S } } ? S : never;

/** Load the engine while initializing WebGL on a private surface. */
export async function mountAsync(
  container: Surface,
  options: Runtime.EngineOptions,
  signal?: Signal,
): Promise<Runtime.Engine> {
  const view = mountView(container);
  const platform = capturePlatform(view);
  const doc = container.ownerDocument;
  const cancellation = signal && view.AbortSignal.any([signal]);
  cancellation?.throwIfAborted();
  const request: MountRequest = {
    platform,
    validate() {
      cancellation?.throwIfAborted();
      check(container.ownerDocument === doc, 'Mount container changed documents during startup');
    },
  };
  let abort: (() => void) | undefined;
  mounted.set(container, request);
  try {
    const runtime = await new Promise<typeof Runtime | undefined>((resolve, reject) => {
      // Attach both handlers before allocating resources. A failed import
      // or cancellation must release the canvas even if the other task stalls.
      void import('./runtime/engine.js').then(resolve, reject);
      if (cancellation) {
        abort = () => resolve(undefined);
        cancellation.addEventListener('abort', abort, { once: true });
      }
      // The host can keep its own box while the browser skips its
      // children. Only speculate when the entire subtree participates.
      if (
        !container.isConnected ||
        !container.checkVisibility({
          visibilityProperty: true,
          contentVisibilityAuto: true,
          opacityProperty: true,
        }) ||
        view.getComputedStyle(container).contentVisibility !== 'visible'
      ) {
        return;
      }
      const ratio = view.devicePixelRatio || 1;
      const box = container.getBoundingClientRect();
      const size = { width: box.width * ratio, height: box.height * ratio };
      if (
        box.width === container.clientWidth &&
        box.height === container.clientHeight &&
        canPrepare(size)
      ) {
        request.surface = new PendingSurface(doc.createElement('canvas'), size);
      }
    });
    request.validate();
    check(runtime !== undefined, 'Missing engine module');
    request.surface?.assertLive();
    return runtime.installEngine(container, options, request);
  } finally {
    if (mounted.get(container) === request) {
      mounted.delete(container);
    }
    if (abort) {
      cancellation?.removeEventListener('abort', abort);
    }
    request.surface?.dispose();
  }
}
