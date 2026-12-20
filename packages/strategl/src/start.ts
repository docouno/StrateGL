import { check } from './guards.js';
import { canPrepare, PendingSurface } from './render/webgl-surface.js';
import type * as Runtime from './runtime/engine.js';
import { mounted, mountView } from './runtime/mount-host.js';
import type { Surface } from './viewport/surface-events.js';

type Signal = typeof globalThis extends { AbortSignal: { prototype: infer S } } ? S : never;

/** Load the engine while initializing WebGL on a private surface. */
export async function mountAsync(
  container: Surface,
  options: Runtime.EngineOptions,
  signal?: Signal,
): Promise<Runtime.Engine> {
  const view = mountView(container);
  const doc = container.ownerDocument;
  const cancellation = signal && view.AbortSignal.any([signal]);
  cancellation?.throwIfAborted();
  let pending: PendingSurface | undefined;
  let abort: (() => void) | undefined;
  let reserved = true;
  mounted.add(container);
  try {
    const runtime = await new Promise<typeof Runtime | undefined>((resolve, reject) => {
      // Attach both handlers before allocating resources. A failed import
      // or cancellation must release the canvas even if the other task stalls.
      void import('./runtime/engine.js').then(resolve, reject);
      if (cancellation) {
        abort = () => resolve(undefined);
        cancellation.addEventListener('abort', abort, { once: true });
      }
      const ratio = view.devicePixelRatio || 1;
      const box = container.getBoundingClientRect();
      const size = { width: box.width * ratio, height: box.height * ratio };
      if (
        container.isConnected &&
        container.checkVisibility({ visibilityProperty: true }) &&
        box.width === container.clientWidth &&
        box.height === container.clientHeight &&
        canPrepare(size)
      ) {
        pending = new PendingSurface(doc.createElement('canvas'), size);
      }
    });
    cancellation?.throwIfAborted();
    check(runtime !== undefined, 'Missing engine module');
    check(container.ownerDocument === doc, 'Mount container changed documents during startup');
    pending?.assertLive();
    // Installation rechecks the host and takes its own lifetime lease.
    mounted.delete(container);
    reserved = false;
    const engine = runtime.installEngine(container, options, pending);
    if (cancellation?.aborted) {
      engine.dispose();
      cancellation.throwIfAborted();
    }
    return engine;
  } finally {
    if (reserved) {
      mounted.delete(container);
    }
    if (abort) {
      cancellation?.removeEventListener('abort', abort);
    }
    pending?.dispose();
  }
}
