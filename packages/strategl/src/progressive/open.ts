import { afterRead, check, errorMessage, type ReadSignal } from '../guards.js';
import { captureGraph } from '../layout/graph.js';
import { captureLayout } from '../layout/layout-graph.js';
import type { ValidatedTargetData } from '../layout/validate-snapshot.js';
import { runTransport } from '../transport.js';
import type { SilhouetteResolver } from '../world/compile.js';
import { listenForAbort, stopWork } from './abort.js';
import type { WorldPack } from '../world/types.js';
import { captureSnapshot, fingerprint, saveSnapshot, verifySnapshot } from './cache.js';
import { validateDelivery, type GraphDelivery, type CompleteDelivery } from './delivery.js';
import {
  copyVersion,
  type GraphInstallation,
  type GraphSnapshot,
  type GraphSource,
  type GraphState,
  type GraphVersion,
} from './source.js';
import { runSteps } from './steps.js';

type Update = Exclude<GraphState, { stage: 'revoked' }>;

interface OpeningHost {
  readonly pack: WorldPack;
  readonly silhouette: SilhouetteResolver;
  readonly state: (event: GraphState) => void;
  readonly receive: (delivery: GraphDelivery, targets?: ValidatedTargetData) => void;
  readonly discard: () => void;
  readonly mutate: (update: () => void) => void;
}

interface OpeningOptions extends OpeningHost {
  readonly prepare: (input: GraphSource['input'], guard: ReadSignal) => void;
  readonly assertCurrent: () => void;
}

/** Each operation, including a retry with identical keys, gets a new owner. */
export class Opening {
  readonly installation = Object.freeze({}) as GraphInstallation;
  readonly version: GraphVersion;
  readonly work: AbortController = new AbortController();
  private readonly transport = new AbortController();
  private cancellation: ReturnType<typeof listenForAbort>;
  private execution: Update['execution'];
  private status: 'active' | 'published' | 'ended' = 'active';
  private source: GraphSource | undefined;
  private key: string | undefined;
  private snapshot: GraphSnapshot | undefined;
  private cacheError: string | undefined;

  private readonly host: OpeningHost;

  constructor(value: GraphSource, { prepare, assertCurrent, ...host }: OpeningOptions) {
    // The setup callbacks borrow the caller's display options only during capture.
    this.host = host;
    const owner = { throwIfAborted: assertCurrent };
    const signal = afterRead(value.signal, owner);
    check(
      signal === undefined ||
        (typeof afterRead(signal?.aborted, owner) === 'boolean' &&
          typeof signal.throwIfAborted === 'function'),
      'Invalid graph abort signal',
    );
    assertCurrent();
    // Even an already cancelled installation reports its own version.
    this.version = copyVersion(afterRead(value.version, owner), owner);
    this.execution = 'worker';
    const guard = {
      throwIfAborted() {
        assertCurrent();
        signal?.throwIfAborted();
        assertCurrent();
      },
    };
    try {
      guard.throwIfAborted();
      const input = afterRead(value.input, guard);
      check(!!input && typeof input === 'object', 'Missing graph input');
      prepare(input, guard);
      guard.throwIfAborted();
      const layout = afterRead(value.layout, guard);
      const onSnapshot = afterRead(value.onSnapshot, guard);
      const workerFactory = afterRead(value.workerFactory, guard);
      check(
        onSnapshot === undefined || typeof onSnapshot === 'function',
        'Invalid snapshot callback',
      );
      this.source = {
        input,
        version: this.version,
        ...(signal && { signal }),
        ...(layout === undefined ? {} : { layout: captureLayout(layout, guard) }),
        ...(onSnapshot === undefined ? {} : { onSnapshot }),
        ...(workerFactory === undefined ? {} : { workerFactory }),
      };
      const cache = afterRead(value.initialSnapshot, guard);
      if (cache !== undefined) {
        this.execution = 'snapshot';
        try {
          const captured = captureSnapshot(cache, this.version, guard);
          if (typeof captured === 'string') {
            this.cacheError = captured;
          } else {
            this.snapshot = captured;
          }
        } catch {
          guard.throwIfAborted();
          this.cacheError = 'Unreadable graph snapshot';
        }
      }
    } catch (error) {
      assertCurrent();
      if (!signal?.aborted) {
        throw error;
      }
      this.source = undefined;
    }
  }

  private message(error: unknown): string {
    return errorMessage(error, 'Invalid graph delivery', this.work.signal);
  }

  private notify(stage: Update['stage'], reason?: string): void {
    this.host.state({
      stage,
      version: this.version,
      installation: this.installation,
      execution: this.execution,
      ...(reason === undefined ? {} : { reason }),
    });
  }

  start(): void {
    const source = this.source;
    if (!source) {
      // Preparation was cancelled. Report it only after installation.
      this.cancel();
      return;
    }
    try {
      this.cancellation = listenForAbort(source.signal, this.cancel, this.work.signal);
      if (this.work.signal.aborted) {
        return;
      }
      if (this.execution === 'snapshot') {
        this.notify('loading');
      }
    } catch (error) {
      this.fail(this.message(error));
      return;
    }
    if (!source.onSnapshot && !this.snapshot) {
      this.compute();
      return;
    }
    // Hash and validate exactly the rows used to compute this delivery.
    runSteps(
      captureGraph(source.input, this.work.signal),
      (input) => {
        this.source = { ...source, input };
        this.load(this.source);
      },
      (error) => this.fail(this.message(error)),
      this.work.signal,
    );
  }

  private load(source: GraphSource): void {
    const cached = this.snapshot;
    this.snapshot = undefined;
    if (cached) {
      const retry = (error: unknown) => this.compute(this.message(error));
      void verifySnapshot(cached, source, this.host.pack, this.work.signal).then(() => {
        runSteps(
          validateDelivery(cached.result, source.input, source.layout ?? {}, this.host.silhouette),
          (targets) => {
            this.key = cached.fingerprint;
            this.host.receive(cached.result, targets);
          },
          retry,
          this.work.signal,
        );
      }, retry);
    } else {
      this.compute();
    }
  }

  private compute(rejection = this.cacheError): void {
    const source = this.source;
    if (!source || this.work.signal.aborted) {
      return;
    }
    this.cacheError = undefined;
    runTransport(
      {
        input: source.input,
        version: this.version,
        ...(source.layout === undefined ? {} : { layout: source.layout }),
        onStart: (execution, reason) => {
          this.execution = execution;
          this.notify('loading', rejection ?? reason);
          rejection = undefined;
        },
        onOverview: this.host.receive,
        onError: (reason) => this.fail(reason),
      },
      {
        controller: this.transport,
        cancellation: this.cancellation?.signal,
        workerFactory: source.workerFactory,
        worldPack: this.host.pack,
        silhouette: this.host.silhouette,
        onComplete: (delivery, targets) => {
          if (!source.onSnapshot) {
            this.host.receive(delivery, targets);
            return;
          }
          // Finish reading the borrowed input before the host observes ready.
          void fingerprint(source, this.host.pack, this.work.signal).then(
            (key) => {
              if (!this.work.signal.aborted) {
                this.key = key;
                this.host.receive(delivery, targets);
              }
            },
            () => {
              if (!this.work.signal.aborted) {
                this.cacheError = 'Graph snapshot hashing unavailable';
                this.host.receive(delivery, targets);
              }
            },
          );
        },
      },
    );
  }

  private release(): void {
    this.cancellation?.release();
    this.cancellation = undefined;
    this.source = undefined;
    this.snapshot = undefined;
  }

  /** Seal the completed delivery before external frame subscribers run. */
  published(result: CompleteDelivery | undefined): () => void {
    if (!result) {
      return () => {
        if (!this.work.signal.aborted) {
          this.notify('overview');
        }
      };
    }
    this.status = 'published';
    const save = this.source?.onSnapshot;
    this.release();
    return () => {
      const { signal } = this.work;
      if (signal.aborted) {
        return;
      }
      try {
        this.notify('ready', this.key ? undefined : this.cacheError);
      } finally {
        if (save && this.key && !signal.aborted) {
          void saveSnapshot(this.version, this.key, result, signal).then(
            (snapshot) => {
              if (!signal.aborted) {
                save(snapshot);
              }
            },
            () => {
              if (!signal.aborted) {
                this.notify('ready', 'Could not save graph snapshot');
              }
            },
          );
        }
      }
    };
  }

  private readonly cancel = (): void => this.finish('cancelled');

  fail(reason: string): void {
    this.finish('failed', reason);
  }

  private finish(stage: 'failed' | 'cancelled', reason?: string): void {
    if (this.status !== 'active' || this.work.signal.aborted) {
      return;
    }
    this.stop();
    this.ended(stage, reason)?.();
  }

  /** Reserve one outcome before calling observers. A backend failure during
   * stop() takes precedence over the cancellation or work error that led here. */
  ended(stage: 'failed' | 'cancelled', reason?: string): (() => void) | undefined {
    if (this.status !== 'ended') {
      this.status = 'ended';
      return () => this.notify(stage, reason);
    }
  }

  stop(): void {
    if (this.work.signal.aborted) {
      return;
    }
    // Unwind staged uploads and the pending binding before terminate() can
    // install another scene with a different set of templates.
    this.host.mutate(() => {
      try {
        stopWork(this.work);
        this.release();
        this.host.discard();
      } finally {
        stopWork(this.transport);
      }
    });
  }
}
