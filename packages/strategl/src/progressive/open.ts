import { check } from '../guards.js';
import { captureGraph } from '../layout/graph.js';
import { captureLayout } from '../layout/layout-graph.js';
import { afterRead } from '../layout/validation.js';
import type { ValidatedTargetData } from '../layout/validate-snapshot.js';
import { runTransport } from '../transport.js';
import { listenForAbort } from './abort.js';
import type { WorldPack } from '../world/types.js';
import { fingerprint, saveSnapshot, verifySnapshot } from './cache.js';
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

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'Invalid graph delivery';
}

/** Each operation, including a retry with identical keys, gets a new owner. */
export class Opening {
  readonly installation = Object.freeze({}) as GraphInstallation;
  readonly version: GraphVersion;
  readonly work: AbortController = new AbortController();
  private readonly transport = new AbortController();
  private unsubscribe: (() => void) | undefined;
  private execution: Update['execution'];
  private completed = false;
  private source: GraphSource | undefined;
  private key: string | undefined;
  private snapshot: GraphSnapshot | undefined;
  private cacheError: string | undefined;

  constructor(
    { input, signal }: { input: GraphSource['input']; signal: GraphSource['signal'] },
    value: GraphSource,
    private readonly pack: WorldPack,
    private readonly state: (event: GraphState) => void,
    private readonly receive: (delivery: GraphDelivery, targets?: ValidatedTargetData) => void,
    private readonly discard: () => void,
    assertCurrent: () => void,
  ) {
    check(!!input && typeof input === 'object', 'Missing graph input');
    check(
      signal === undefined ||
        (typeof signal?.aborted === 'boolean' && typeof signal.throwIfAborted === 'function'),
      'Invalid graph abort signal',
    );
    assertCurrent();
    // Even an already cancelled installation reports its own version.
    const owner = { throwIfAborted: assertCurrent };
    this.version = copyVersion(afterRead(value.version, owner), owner);
    this.source = { input, version: this.version, ...(signal && { signal }) };
    this.execution = 'worker';
    const guard = {
      throwIfAborted() {
        assertCurrent();
        signal?.throwIfAborted();
      },
    };
    try {
      guard.throwIfAborted();
      const layout = afterRead(value.layout, guard);
      const onSnapshot = afterRead(value.onSnapshot, guard);
      const workerFactory = afterRead(value.workerFactory, guard);
      check(
        onSnapshot === undefined || typeof onSnapshot === 'function',
        'Invalid snapshot callback',
      );
      this.source = {
        ...this.source,
        ...(layout === undefined ? {} : { layout: captureLayout(layout, guard) }),
        ...(onSnapshot === undefined ? {} : { onSnapshot }),
        ...(workerFactory === undefined ? {} : { workerFactory }),
      };
      const cache = afterRead(value.initialSnapshot, guard);
      if (cache !== undefined) {
        this.execution = 'snapshot';
        try {
          // Read the envelope before cloning the data. A host getter can
          // replace the installation and release the remaining fields.
          this.snapshot = structuredClone({
            format: afterRead(cache.format, guard),
            version: afterRead(cache.version, guard),
            fingerprint: afterRead(cache.fingerprint, guard),
            result: afterRead(cache.result, guard),
            checksum: afterRead(cache.checksum, guard),
          });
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
    }
  }

  private notify(stage: Update['stage'], reason?: string): void {
    this.state({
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
      return;
    }
    try {
      this.unsubscribe = listenForAbort(source.signal, this.cancel, this.work.signal);
      if (this.work.signal.aborted) {
        return;
      }
      if (this.execution === 'snapshot') {
        this.notify('loading');
      }
    } catch (error) {
      this.fail(message(error));
      return;
    }
    if (!source.onSnapshot && this.execution !== 'snapshot') {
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
      (error) => this.fail(message(error)),
      this.work.signal,
    );
  }

  private load(source: GraphSource): void {
    const cached = this.snapshot;
    this.snapshot = undefined;
    if (this.execution === 'snapshot') {
      if (!cached) {
        this.compute(this.cacheError ?? 'Invalid graph snapshot');
        return;
      }
      const retry = (error: unknown) => this.compute(message(error));
      void verifySnapshot(cached, source, this.pack, this.work.signal).then(() => {
        runSteps(
          validateDelivery(cached.result, source.input, source.layout ?? {}, this.pack),
          (targets) => {
            this.key = cached.fingerprint;
            this.receive(cached.result, targets);
          },
          retry,
          this.work.signal,
        );
      }, retry);
    } else {
      this.compute();
    }
  }

  private compute(rejection?: string): void {
    const source = this.source;
    if (!source || this.work.signal.aborted) {
      return;
    }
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
        onOverview: this.receive,
        onError: (reason) => this.fail(reason),
      },
      {
        controller: this.transport,
        workerFactory: source.workerFactory,
        worldPack: this.pack,
        onComplete: (delivery, targets) => {
          if (!source.onSnapshot) {
            this.receive(delivery, targets);
            return;
          }
          // Finish reading the borrowed input before the host observes ready.
          void fingerprint(source, this.pack, this.work.signal).then(
            (key) => {
              if (!this.work.signal.aborted) {
                this.key = key;
                this.receive(delivery, targets);
              }
            },
            () => {
              if (!this.work.signal.aborted) {
                this.cacheError = 'Graph snapshot hashing unavailable';
                this.receive(delivery, targets);
              }
            },
          );
        },
      },
    );
  }

  private release(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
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
    this.completed = true;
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

  private readonly cancel = (): void => {
    if (this.completed || this.work.signal.aborted) {
      return;
    }
    this.stop();
    this.notify('cancelled');
  };

  fail(reason: string, terminal = false): void {
    if (!terminal && (this.completed || this.work.signal.aborted)) {
      return;
    }
    this.stop();
    this.notify('failed', reason);
  }

  stop(): void {
    if (this.work.signal.aborted) {
      return;
    }
    // Unwind staged uploads and the pending binding before terminate() can
    // install another scene with a different set of templates.
    this.work.abort();
    this.release();
    try {
      this.discard();
    } finally {
      this.transport.abort();
    }
  }
}
