import type { GraphOptions } from './engine.js';
import { check, errorMessage } from '../guards.js';
import {
  buildGraphTargets,
  buildOverviewTargets,
  type TargetIndex,
} from '../interaction/target-index.js';
import type { Bounds } from '../layout/snapshot.js';
import type { ValidatedTargetData } from '../layout/validate-snapshot.js';
import { readRow } from '../layout/validation.js';
import type { CompleteDelivery, GraphDelivery } from '../progressive/produce.js';
import { Opening } from '../progressive/open.js';
import type {
  GraphInstallation,
  GraphSource,
  GraphState,
  WorkerLike,
} from '../progressive/source.js';
import { runSteps } from '../progressive/steps.js';
import type { OwnedWebGL2Backend } from '../render/webgl2.js';
import type { ViewMode } from '../viewport/geometry.js';
import { getHeightSpec } from '../world/compile.js';
import type { CompiledWorldPack, WorldPack } from '../world/types.js';
import { prepareGraphScene, type PrewarmView } from './graph-scene.js';
import { createHighlights, type RuntimeHighlights } from './highlights.js';
import type { DebugFlags } from './previews.js';
import {
  checkLodBudget,
  copyContainerAccents,
  validateContainerAccents,
  type SceneBinding,
} from './scene.js';

interface GraphSettings {
  readonly lod: { maxInstances: number };
  readonly accents: Map<string, string>;
}

export interface PendingGraphDelivery {
  readonly binding: SceneBinding;
  readonly targets: TargetIndex;
  readonly highlights: RuntimeHighlights;
  readonly result: CompleteDelivery | undefined;
}

export interface GraphHostOptions {
  defaultWorkerFactory: (() => WorkerLike) | undefined;
  onGraphState: ((state: GraphState) => void) | undefined;
  readonly isDisposed: () => boolean;
  readonly getBackend: () => OwnedWebGL2Backend | null;
  readonly requireBackend: () => OwnedWebGL2Backend;
  readonly getWorld: () => { readonly pack: WorldPack; readonly world: CompiledWorldPack };
  readonly getRevision: () => number;
  readonly getViewMode: () => ViewMode;
  readonly getPrewarmView: (bounds: Bounds) => PrewarmView | undefined;
  readonly getDebug: () => DebugFlags;
  readonly getHighlightedTargetIds: () => readonly string[];
  readonly hasCompleteScene: () => boolean;
  readonly hasMountedScene: () => boolean;
  readonly needsModeSwitch: () => boolean;
  readonly nextSceneId: () => number;
  readonly discardPresentation: () => void;
  readonly clearGraph: (previous: Opening | undefined, next?: Opening, fit?: boolean) => boolean;
  readonly applyAutoFit: (bounds: Bounds) => void;
  readonly invalidate: () => void;
  readonly flushPresentation: () => void;
  readonly mutate: <T>(fn: () => T) => T;
}

function readGraphOptions(options: GraphOptions, input: GraphSource['input']): GraphSettings {
  const maxInstances = options?.lod?.maxInstances;
  checkLodBudget(maxInstances);
  const accents = copyContainerAccents(options.containerAccents);
  validateContainerAccents(accents, input.containers, undefined, (i) =>
    readRow(input.containers, i, 'containers'),
  );
  return { lod: { maxInstances }, accents };
}

export interface GraphHost {
  readonly opening: Opening | undefined;
  readonly pending: PendingGraphDelivery | undefined;
  readonly active: boolean;
  install(source: GraphSource, options: GraphOptions, deferStart?: boolean): GraphInstallation;
  revoke(): void;
  emitRevoked(installation: GraphInstallation): void;
  takeForExplicitScene(): Opening | undefined;
  dropPending(): void;
  clearTransient(): void;
  onBackendReady(): void;
  onBackendFailed(releaseScene: (failed: Opening) => boolean): void;
  flushFailure(): void;
  markPublished(owner: Opening, result: CompleteDelivery | undefined): void;
  flushPublished(owner: Opening, canAnnounce: () => boolean): void;
  consumePending(): void;
  failPending(owner: Opening, replacement: PendingGraphDelivery, error: unknown): boolean;
  setDebug(flags: DebugFlags): void;
  dispose(): { opening: Opening | undefined; pendingHighlights: RuntimeHighlights | undefined };
}

/** Coordinates progressive graph opening, staged WebGL upload, and revocation lifecycle. */
export function createGraphHost(host: GraphHostOptions): GraphHost {
  let opening: Opening | undefined;
  let starting: Opening | undefined;
  let failing: Opening | undefined;
  let pending: PendingGraphDelivery | undefined;
  let waitingUploads: Partial<Record<GraphDelivery['phase'], () => void>> | undefined;
  let graphNotification: (() => void) | undefined;
  let graphFailure: (() => void) | undefined;

  function notify(event: GraphState): void {
    const observer = host.onGraphState;
    observer?.(event);
  }

  function detach(): Opening | undefined {
    const previous = opening ?? starting;
    opening = undefined;
    starting = undefined;
    return previous;
  }

  function dropPending(): void {
    const next = pending;
    pending = undefined;
    const renderer = host.getBackend();
    if (next && renderer) {
      host.discardPresentation();
      renderer.batchSceneChunks(() => {
        next.highlights.dispose();
        next.binding.release(renderer);
      });
    }
  }

  function stageDelivery(
    job: Opening,
    delivery: GraphDelivery,
    { accents, lod }: GraphSettings,
    validated?: ValidatedTargetData,
  ): void {
    const renderer = host.getBackend();
    if (!renderer) {
      return;
    }
    const id = host.nextSceneId();
    const { signal } = job.work;
    const fail = (error: unknown) => job.fail(errorMessage(error, 'Graph preparation failed'));
    // Prepare descriptors concurrently with shader compilation. Registering
    // them early would make backend startup replay every page in one task.
    const wait = (resume: () => void) => {
      (waitingUploads ??= {})[delivery.phase] = resume;
    };
    runSteps(
      prepareGraphScene(
        delivery,
        host.getWorld().world,
        'scene:' + id,
        accents,
        lod,
        renderer,
        () => {
          const { state } = renderer;
          return state === 'pending' ||
            state === 'lost' ||
            (state === 'ready' && (renderer.contextLost || renderer.state !== 'ready'))
            ? wait
            : undefined;
        },
        host.getViewMode(),
        validated,
        delivery.phase === 'complete'
          ? host.getPrewarmView(delivery.model.regions[delivery.model.root]!.bounds)
          : undefined,
        host.isDisposed,
        signal,
      ),
      (binding) => {
        // A tiny final delivery may overtake an overview that is still uploading.
        if (opening !== job || signal.aborted || pending?.result || host.hasCompleteScene()) {
          renderer.batchSceneChunks(() => binding.release(renderer));
          return;
        }
        try {
          const targets =
            delivery.phase === 'complete'
              ? buildGraphTargets(delivery.snapshot, validated)
              : buildOverviewTargets(delivery);
          const overlay = createHighlights(
            renderer,
            targets.snapshot,
            binding.world,
            'highlight:' + id,
            { debug: host.getDebug(), lod: true, index: targets },
          );
          overlay.syncTargetHighlights(host.getHighlightedTargetIds());
          dropPending();
          if (signal.aborted || opening !== job) {
            renderer.batchSceneChunks(() => {
              overlay.dispose();
              binding.release(renderer);
            });
            return;
          }
          pending = {
            binding,
            targets,
            highlights: overlay,
            result: delivery.phase === 'complete' ? delivery : undefined,
          };
          if (binding.bounds) {
            host.applyAutoFit(binding.bounds);
          }
          host.invalidate();
        } catch (error) {
          if (pending?.binding !== binding) {
            renderer.batchSceneChunks(() => binding.release(renderer));
          }
          fail(error);
        }
      },
      fail,
      signal,
    );
  }

  return {
    get opening() {
      return opening;
    },
    get pending() {
      return pending;
    },
    get active() {
      return opening !== undefined;
    },
    install(source, options, deferStart = false) {
      host.requireBackend();
      let settings: GraphSettings | undefined;
      const rev = host.getRevision();
      check(options?.labels === undefined, 'Progressive graphs do not accept the labels option');
      const { pack, world } = host.getWorld();
      // A pre-aborted graph skips input preparation but still replaces the scene.
      check(options?.routing === undefined, 'Routing requires a packed layout snapshot');
      check(options?.placement === undefined, 'Placement requires a packed grid snapshot');
      const job = new Opening(source, {
        pack,
        heightSpec: getHeightSpec(world),
        ...(host.defaultWorkerFactory ? { defaultWorkerFactory: host.defaultWorkerFactory } : {}),
        prepare: (input) => {
          settings = readGraphOptions(options, input);
        },
        state: (event) => {
          if ((opening === job || failing === job) && !host.isDisposed()) {
            notify(event);
          }
        },
        receive: (delivery, validated) => {
          if (opening === job && !job.work.signal.aborted) {
            stageDelivery(job, delivery, settings!, validated);
          }
        },
        discard: () => {
          if (opening === job) {
            waitingUploads = undefined;
            dropPending();
          }
        },
        mutate: host.mutate,
      });
      if (
        host.isDisposed() ||
        host.getBackend()?.state === 'failed' ||
        host.getRevision() !== rev ||
        host.getWorld().world !== world
      ) {
        job.stop();
        return job.installation;
      }
      const previous = opening;
      const switchingMode = host.needsModeSwitch();
      failing = undefined;
      if (switchingMode) {
        starting = job;
      } else {
        opening = job;
      }
      let cleared = false;
      try {
        cleared = host.clearGraph(previous, job, true);
      } finally {
        if (switchingMode) {
          if (starting !== job) {
            cleared = false;
          } else {
            starting = undefined;
          }
        }
        if (!cleared) {
          if (opening === job) {
            opening = undefined;
          }
          job.stop();
        }
      }
      if (!cleared) {
        return job.installation;
      }
      if (switchingMode) {
        if (host.isDisposed() || host.getBackend()?.state === 'failed' || opening !== undefined) {
          job.stop();
          return job.installation;
        }
        opening = job;
      }
      // The async entry must resolve before invoking host callbacks or workerFactory.
      const start = () => {
        if (opening === job && !host.isDisposed()) {
          job.start();
        }
      };
      if (deferStart) {
        setTimeout(start, 0);
      } else {
        queueMicrotask(start);
      }
      host.flushPresentation();
      return job.installation;
    },
    revoke() {
      const previous = detach();
      if (!previous) {
        return;
      }
      host.mutate(() => {
        try {
          const cleared = host.clearGraph(previous, undefined, false);
          if (cleared || (!host.isDisposed() && !opening && !host.hasMountedScene())) {
            notify({ stage: 'revoked', installation: previous.installation });
          }
        } finally {
          if (!opening) {
            host.flushPresentation();
          }
        }
      });
    },
    emitRevoked(installation) {
      if (!host.isDisposed()) {
        notify({ stage: 'revoked', installation });
      }
    },
    takeForExplicitScene: detach,
    dropPending,
    clearTransient() {
      graphNotification = undefined;
      waitingUploads = undefined;
    },
    onBackendReady() {
      const uploads = waitingUploads;
      waitingUploads = undefined;
      uploads?.overview?.();
      uploads?.complete?.();
    },
    onBackendFailed(releaseScene) {
      const mounted = opening !== undefined;
      const failed = detach();
      if (!failed) {
        return;
      }
      failing = failed;
      try {
        if (mounted) {
          releaseScene(failed);
        } else {
          failed.stop();
        }
      } finally {
        if (!host.isDisposed()) {
          graphFailure = failed.ended('failed', 'Render backend failed');
        }
        if (!graphFailure) {
          failing = undefined;
        }
      }
    },
    flushFailure() {
      const announce = graphFailure;
      graphFailure = undefined;
      try {
        announce?.();
      } finally {
        failing = undefined;
      }
    },
    markPublished(owner, result) {
      const announce = owner.published(result);
      if (owner === opening && !host.isDisposed()) {
        graphNotification = announce;
      }
    },
    flushPublished(owner, canAnnounce) {
      if (graphNotification && owner === opening && canAnnounce()) {
        const announce = graphNotification;
        graphNotification = undefined;
        announce();
      }
    },
    consumePending() {
      pending = undefined;
    },
    failPending(owner, replacement, error) {
      if (pending !== replacement || opening !== owner) {
        return false;
      }
      owner.fail(errorMessage(error, 'Frame preparation failed'));
      return true;
    },
    setDebug(flags) {
      pending?.highlights.setDebug(flags);
    },
    dispose() {
      failing = undefined;
      host.onGraphState = undefined;
      host.defaultWorkerFactory = undefined;
      graphNotification = undefined;
      graphFailure = undefined;
      waitingUploads = undefined;
      const pendingHighlights = pending?.highlights;
      pending = undefined;
      return { opening: detach(), pendingHighlights };
    },
  };
}
