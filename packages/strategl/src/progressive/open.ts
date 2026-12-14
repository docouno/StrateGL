import { check, errorMessage } from '../guards.js';
import { captureLayout } from '../layout/layout-graph.js';
import type { ValidatedTargetData } from '../layout/validate-snapshot.js';
import { runTransport } from '../transport.js';
import { extractHeightSpec, type HeightSpec } from '../world/heights.js';
import type { WorldPack } from '../world/types.js';
import { listenForAbort, stopWork, validateAbortSignal } from './abort.js';
import {
  captureSnapshot,
  fingerprint,
  materializeSnapshot,
  saveSnapshot,
  verifySnapshot,
  type CapturedGraphSnapshot,
} from './cache.js';
import type { CompleteDelivery, GraphDelivery } from './produce.js';
import {
  copyVersion,
  type GraphInstallation,
  type GraphSource,
  type GraphState,
  type GraphVersion,
  type WorkerLike,
} from './source.js';
import { runSteps } from './steps.js';
import { verifyCachedDelivery } from './validate-delivery.js';
import { fromWire } from './wire.js';

type Update = Exclude<GraphState, { stage: 'revoked' }>;

interface OpeningHost {
  readonly pack: WorldPack;
  readonly heightSpec: HeightSpec;
  readonly defaultWorkerFactory?: () => WorkerLike;
  readonly state: (event: GraphState) => void;
  readonly receive: (delivery: GraphDelivery, targets?: ValidatedTargetData) => void;
  readonly discard: () => void;
  readonly mutate: (update: () => void) => void;
}

interface OpeningOptions extends Omit<OpeningHost, 'heightSpec'> {
  readonly heightSpec?: HeightSpec;
  readonly prepare: (input: GraphSource['input']) => void;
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
  private signal: GraphSource['signal'];
  private key: string | undefined;
  private snapshot: CapturedGraphSnapshot | undefined;
  private cacheError: string | undefined;

  private readonly host: OpeningHost;

  constructor(value: GraphSource, { prepare, heightSpec, ...host }: OpeningOptions) {
    this.host = { ...host, heightSpec: heightSpec ?? extractHeightSpec(host.pack) };
    const signal = validateAbortSignal(value.signal);
    // Even an already cancelled installation reports its own version.
    this.version = copyVersion(value.version);
    this.execution = 'worker';
    if (signal?.aborted) {
      this.source = undefined;
      return;
    }
    const { input, layout, onSnapshot, initialSnapshot } = value;
    check(!!input && typeof input === 'object', 'Missing graph input');
    prepare(input);
    check(
      onSnapshot === undefined || typeof onSnapshot === 'function',
      'Invalid snapshot callback',
    );
    const rawFactory = value.workerFactory;
    check(rawFactory === undefined || typeof rawFactory === 'function', 'Invalid worker factory');
    const workerFactory = rawFactory ?? this.host.defaultWorkerFactory;
    this.signal = signal;
    this.source = {
      input,
      version: this.version,
      ...(layout === undefined ? {} : { layout: captureLayout(layout) }),
      ...(onSnapshot === undefined ? {} : { onSnapshot }),
      ...(workerFactory === undefined ? {} : { workerFactory }),
    };
    if (initialSnapshot !== undefined) {
      this.execution = 'snapshot';
      try {
        const captured = captureSnapshot(initialSnapshot, this.version);
        if (typeof captured === 'string') {
          this.cacheError = captured;
        } else {
          this.snapshot = captured;
        }
      } catch {
        this.cacheError = 'Unreadable graph snapshot';
      }
    }
  }

  private message(error: unknown): string {
    return errorMessage(error, 'Invalid graph delivery');
  }

  private notify(stage: 'failed', reason: string): void;
  private notify(stage: Exclude<Update['stage'], 'failed'>, reason?: string): void;
  private notify(stage: Update['stage'], reason?: string): void {
    const base = {
      version: this.version,
      installation: this.installation,
      execution: this.execution,
    };
    this.host.state(
      stage === 'failed'
        ? { ...base, stage, reason: reason ?? 'Invalid graph delivery' }
        : { ...base, stage, ...(reason === undefined ? {} : { reason }) },
    );
  }

  start(): void {
    const source = this.source;
    if (!source) {
      this.cancel();
      return;
    }
    try {
      this.cancellation = listenForAbort(this.signal, this.cancel, this.work.signal);
      this.signal = undefined;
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
    if (this.snapshot) {
      this.load(source);
    } else {
      // Never block cold opening with snapshot hashing or input cloning before starting layout.
      this.compute();
    }
  }

  private load(source: GraphSource): void {
    const captured = this.snapshot!;
    this.snapshot = undefined;
    const retry = (error: unknown) => this.compute(this.message(error));
    void materializeSnapshot(captured, this.work.signal)
      .then(async (cached) => {
        await verifySnapshot(cached, source, this.host.pack, this.work.signal);
        return cached;
      })
      .then((cached) => {
        function* restore(): Generator<
          void,
          { result: CompleteDelivery; targets: ValidatedTargetData }
        > {
          const restored = yield* fromWire(cached.payload, source.input);
          check(restored.phase === 'complete', 'Invalid cached graph phase');
          const targets = yield* verifyCachedDelivery(restored, source.input, source.layout ?? {});
          return { result: restored, targets };
        }
        runSteps(
          restore(),
          ({ result, targets }) => {
            this.key = cached.fingerprint;
            this.host.receive(result, targets);
          },
          retry,
          this.work.signal,
        );
      }, retry);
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
        ...(this.cancellation ? { cancellation: this.cancellation.signal } : {}),
        workerFactory: source.workerFactory,
        heightSpec: this.host.heightSpec,
        onComplete: (delivery, targets) => {
          this.host.receive(delivery, targets);
        },
      },
    );
  }

  private release(): void {
    this.cancellation?.release();
    this.cancellation = undefined;
    this.signal = undefined;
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
    const saveSource = this.source;
    const save = saveSource?.onSnapshot;
    const existingKey = this.key;
    this.release();
    return () => {
      const { signal } = this.work;
      if (signal.aborted) {
        return;
      }
      try {
        this.notify('ready');
      } finally {
        if (save && saveSource && !signal.aborted) {
          const resolveKey = existingKey
            ? Promise.resolve(existingKey)
            : fingerprint(saveSource, this.host.pack, signal);
          void resolveKey
            .then((key) => saveSnapshot(this.version, key, result, signal))
            .then(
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

  private finish(stage: 'failed', reason: string): void;
  private finish(stage: 'cancelled'): void;
  private finish(stage: 'failed' | 'cancelled', reason?: string): void {
    if (this.status !== 'active' || this.work.signal.aborted) {
      return;
    }
    this.stop();
    (stage === 'failed'
      ? this.ended('failed', reason ?? 'Invalid graph delivery')
      : this.ended('cancelled'))?.();
  }

  /** Reserve one outcome before calling observers. A backend failure during
   * stop() takes precedence over the cancellation or work error that led here. */
  ended(stage: 'failed', reason: string): (() => void) | undefined;
  ended(stage: 'cancelled'): (() => void) | undefined;
  ended(stage: 'failed' | 'cancelled', reason?: string): (() => void) | undefined {
    if (this.status !== 'ended') {
      this.status = 'ended';
      return () =>
        stage === 'failed'
          ? this.notify('failed', reason ?? 'Invalid graph delivery')
          : this.notify('cancelled');
    }
  }

  stop(): void {
    if (this.work.signal.aborted) {
      return;
    }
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
