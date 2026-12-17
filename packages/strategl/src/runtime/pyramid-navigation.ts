import { check, own } from '../guards.js';
import { snapshotPyramidVersion } from '../layout/pyramid-format.js';
import { checkId, uint32 } from '../layout/validation.js';
import type { PyramidEdge, PyramidLocation } from '../layout/pyramid.js';
import { listenForAbort } from '../progressive/abort.js';
import { fitBoundsPose, type ViewportCamera } from '../viewport/camera.js';
import type { PyramidCache, PyramidDestination } from './pyramid-cache.js';
import { sourceError, type PyramidNavigation, type PyramidRevealResult } from './pyramid-source.js';
import {
  commandError,
  commandKeys,
  commandSignal,
  createEdgeAccess,
} from './pyramid-edge-access.js';
import { OPEN_PITCH } from './selector.js';
import { SLOT_PITCH } from '../layout/summary-partition.js';

interface Host {
  live(): boolean;
  selectEdge(this: void, edge: PyramidEdge | null): void;
  available(phase: 'start' | 'continue'): boolean;
  publishing(): boolean;
  begin(): void;
  focus(id: string | null): void;
  afterAccessibility(release: () => void): void;
  invalidate(): void;
}

interface Intent {
  readonly id: string;
  readonly work: AbortController;
  readonly complete: (result: PyramidRevealResult) => void;
  unsubscribe?: () => void;
  target?: PyramidDestination;
  positioned?: boolean;
}

// Keep the public capability in a separate scope. Even retaining its methods
// after revocation must not retain the installation, supplier or engine.
function capability(receiver: PyramidNavigation | null) {
  const installation: PyramidNavigation = Object.freeze({
    loadEntityEdges(input, options) {
      return (
        receiver?.loadEntityEdges(input, options) ??
        Promise.resolve({ status: 'cancelled' } as const)
      );
    },
    setEdgeHighlight(edge) {
      receiver?.setEdgeHighlight(edge);
    },
    reveal(id, options) {
      return receiver?.reveal(id, options) ?? Promise.resolve('cancelled' as const);
    },
    retry() {
      receiver?.retry();
    },
  } satisfies PyramidNavigation);
  return {
    installation,
    detach() {
      receiver = null;
    },
  };
}

function copyHint(location: PyramidLocation): PyramidLocation {
  const keys = commandKeys(location);
  check(
    keys.length === 3 &&
      keys.includes('id') &&
      keys.includes('terminal') &&
      keys.includes('version'),
    'Expected a pyramid location',
  );
  const id = own(location, 'id')!;
  const terminal = own(location, 'terminal')!;
  const version = own(location, 'version')!;
  checkId(id, 'location.id');
  uint32(terminal, 'location.terminal');
  return { id, terminal, version: snapshotPyramidVersion(version) };
}

function position(camera: ViewportCamera, { entry, object }: PyramidDestination) {
  const { mode, widthCss, heightCss } = camera;
  const { fragment } = entry.summary;
  const row = object ?? fragment;
  const { u, v, spanU, spanV } = row;
  const bounds = {
    minU: u,
    minV: v,
    minZ: 0,
    maxU: u + spanU,
    maxV: v + spanV,
    maxHeightZ: object?.height ?? 0,
  };
  const pose = fitBoundsPose(mode, widthCss, heightCss, bounds);
  if (!pose?.planZoom || !pose.pitchCss) {
    throw new Error('Cannot fit pyramid target');
  }
  // An extremely tall object may fit below the opening threshold. Increase
  // scale about the fitted center, leaving the projected midpoint fixed.
  const extent = object ? SLOT_PITCH : Math.max(spanU, spanV);
  const factor = Math.max(1, OPEN_PITCH / (pose.pitchCss * extent));
  camera.flyTo(
    {
      centerU: pose.centerU,
      centerV: pose.centerV,
      zoom: pose.planZoom * factor * (mode === 'plan' ? 1 : 2),
    },
    0,
  );
}

interface NavigationFrame {
  readonly focusedReveal: boolean;
  readonly revealDeferred: boolean;
  readonly transitioning: boolean;
}

export interface NavigationSession {
  readonly installation: PyramidNavigation;
  cancel(this: void, activation?: string | null): void;
  prepare(camera: ViewportCamera): void;
  commit(frame: NavigationFrame): void;
  revoke(): void;
  abort(releasePublished?: () => void): void;
}

export function createPyramidNavigation(cache: PyramidCache, host: Host): NavigationSession {
  let intent: Intent | undefined;
  let revision = 0;
  let revoked = false;

  function complete(command: Intent, result: PyramidRevealResult, error?: Error) {
    // The outcome is final before a label formatter can reenter. Only the
    // observable cleanup waits for the corresponding active descendant.
    command.complete(result);
    if (error) {
      const owner = revision;
      host.afterAccessibility(() => {
        if (!revoked && owner === revision) {
          cache.failNavigation(error);
        }
      });
    }
    // A custom signal can move focus in removeEventListener. Give that
    // change its own publication before aborting the supplier's request.
    if (command.unsubscribe) {
      host.afterAccessibility(command.unsubscribe);
    }
    host.afterAccessibility(() => command.work.abort('Pyramid navigation ended'));
  }

  function finish(command: Intent, result: PyramidRevealResult, error?: Error) {
    if (command !== intent) {
      return;
    }
    intent = undefined;
    if (!revoked) {
      host.focus(null);
    }
    complete(command, result, error);
  }

  function cancel(activation?: string | null) {
    revision++;
    if (intent && activation !== intent.id) {
      finish(intent, 'cancelled');
    }
  }

  function fail(command: Intent, error: unknown) {
    // Reading a host error can start another command. Check ownership last.
    finish(command, 'error', sourceError(error, 'Cannot reveal target'));
  }

  function active(command: Intent) {
    if (intent === command && !host.available('continue')) {
      finish(command, 'cancelled');
    }
    return intent === command;
  }

  function retry() {
    if (!revoked && host.available('start')) {
      cache.retry();
    }
  }

  const edges = createEdgeAccess(
    cache.source,
    cache.root,
    () => !revoked && host.live(),
    host.selectEdge,
  );
  const handle = capability({
    loadEntityEdges: edges.loadEntityEdges,
    setEdgeHighlight: edges.setEdgeHighlight,
    async reveal(target, options = {}) {
      const before = revision;
      let hint: PyramidLocation | undefined;
      let signal: ReturnType<typeof commandSignal>;
      let id: string;
      try {
        if (typeof target === 'string') {
          checkId(target, 'target');
          id = target;
        } else {
          hint = edges.owns(target)
            ? { id: target.entityId, terminal: target.terminal, version: cache.source.ref.version }
            : copyHint(target);
          id = hint.id;
        }
        signal = commandSignal(options);
        if (signal?.aborted) {
          return 'cancelled';
        }
      } catch {
        throw commandError('Invalid pyramid target, location or abort signal');
      }
      if (revoked || !host.available('start') || before !== revision) {
        return 'cancelled';
      }
      let resolve!: Intent['complete'];
      const promise = new Promise<PyramidRevealResult>((settle) => {
        resolve = settle;
      });
      const command: Intent = { id, work: new AbortController(), complete: resolve };
      const previous = intent;
      intent = command;
      revision++;
      host.begin();
      if (previous) {
        complete(previous, 'cancelled');
      }
      const owned = command.work.signal;
      try {
        const listener = listenForAbort(signal, () => finish(command, 'cancelled'), owned);
        if (listener) {
          command.unsubscribe = listener.release;
        }
        // A reentrant lookup can evict a frame's packets or abort the old
        // route while its new active descendant is still being described.
        if (host.publishing()) {
          await Promise.resolve();
        }
        if (active(command) && !owned.aborted) {
          const value = await cache.resolve(id, hint, owned);
          if (active(command)) {
            if (typeof value === 'string') {
              finish(command, value);
            } else {
              command.target = value;
              host.focus(id);
              host.invalidate();
            }
          }
        }
      } catch (error) {
        if (active(command)) {
          fail(command, error);
        }
      }
      return promise;
    },
    retry() {
      if (host.publishing()) {
        queueMicrotask(retry);
      } else {
        retry();
      }
    },
  });

  return {
    installation: handle.installation,
    cancel,
    prepare(camera: ViewportCamera) {
      const current = intent;
      if (!current?.target || current.positioned) {
        return;
      }
      try {
        position(camera, current.target);
        current.positioned = true;
      } catch (error) {
        fail(current, error);
      }
    },
    commit(frame) {
      if (!intent?.positioned) {
        return;
      }
      if (frame.focusedReveal) {
        finish(intent, 'focused');
      } else if (!frame.transitioning) {
        if (frame.revealDeferred) {
          finish(intent, 'budget');
        } else {
          fail(intent, new Error('Target is outside the reachable pyramid view'));
        }
      }
    },
    revoke() {
      revoked = true;
      handle.detach();
      edges.revoke();
    },
    abort(releasePublished) {
      try {
        cache.dispose(() => {
          cancel();
          // Revocation can interrupt an active descendant's description.
          // Its ARIA tree is gone, so also finish any queued cancellations.
          releasePublished?.();
        });
      } finally {
        edges.drain();
      }
    },
  };
}
