import { check } from '../guards.js';
import { captureGraph } from '../layout/graph.js';
import { captureLayout } from '../layout/layout-graph.js';
import { createWorkerTransport, type WorkerTransport } from '../worker.js';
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
  private execution: Update['execution'];
  private completed = false;
  private source: GraphSource | undefined;
  private transport: WorkerTransport | undefined;
  private key: string | undefined;
  private snapshot: GraphSnapshot | undefined;
  private cacheError: string | undefined;

  constructor(
    input: GraphSource['input'],
    value: GraphSource,
    private readonly pack: WorldPack,
    private readonly state: (event: GraphState) => void,
    private readonly receive: (delivery: GraphDelivery) => void,
    private readonly discard: () => void,
  ) {
    const { version, layout, initialSnapshot, onSnapshot, workerFactory, signal } = value;
    check(!!input && typeof input === 'object', 'Missing graph input');
    check(
      onSnapshot === undefined || typeof onSnapshot === 'function',
      'Invalid snapshot callback',
    );
    check(
      signal === undefined ||
        (typeof signal?.aborted === 'boolean' &&
          typeof signal.addEventListener === 'function' &&
          typeof signal.removeEventListener === 'function'),
      'Invalid graph abort signal',
    );
    this.version = copyVersion(version);
    this.execution = initialSnapshot === undefined ? 'worker' : 'snapshot';
    this.source = {
      version: this.version,
      input,
      ...(layout === undefined ? {} : { layout: captureLayout(layout) }),
      ...(onSnapshot === undefined ? {} : { onSnapshot }),
      ...(workerFactory === undefined ? {} : { workerFactory }),
      ...(signal === undefined ? {} : { signal }),
    };
    if (initialSnapshot !== undefined && !signal?.aborted) {
      try {
        this.snapshot = structuredClone(initialSnapshot);
      } catch {
        this.cacheError = 'Unreadable graph snapshot';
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
    if (source.signal?.aborted) {
      this.cancel();
      return;
    }
    try {
      source.signal?.addEventListener('abort', this.cancel, { once: true });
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
          () => {
            this.key = cached.fingerprint;
            this.receive(cached.result);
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
    const transport = createWorkerTransport(source.workerFactory);
    this.transport = transport;
    transport.run({
      input: source.input,
      version: this.version,
      worldPack: this.pack,
      signal: this.work.signal,
      ...(source.layout === undefined ? {} : { layout: source.layout }),
      onStart: (execution, reason) => {
        this.execution = execution;
        this.notify('loading', rejection ?? reason);
        rejection = undefined;
      },
      onOverview: this.receive,
      onComplete: (delivery) => {
        if (!source.onSnapshot) {
          this.receive(delivery);
          return;
        }
        // Finish reading the borrowed input before the host observes ready.
        void fingerprint(source, this.pack, this.work.signal).then(
          (key) => {
            if (!this.work.signal.aborted) {
              this.key = key;
              this.receive(delivery);
            }
          },
          () => {
            if (!this.work.signal.aborted) {
              this.cacheError = 'Graph snapshot hashing unavailable';
              this.receive(delivery);
            }
          },
        );
      },
      onError: (reason) => this.fail(reason),
    });
  }

  private release(): void {
    const signal = this.source?.signal;
    const transport = this.transport;
    this.source = undefined;
    this.snapshot = undefined;
    this.transport = undefined;
    try {
      signal?.removeEventListener('abort', this.cancel);
    } catch {
      // A broken external signal cannot prevent cancellation of owned work.
    }
    transport?.dispose();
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
    this.discard();
    this.notify('cancelled');
  };

  fail(reason: string, terminal = false): void {
    if (!terminal && (this.completed || this.work.signal.aborted)) {
      return;
    }
    this.stop();
    this.discard();
    this.notify('failed', reason);
  }

  stop(): void {
    this.work.abort();
    this.release();
  }
}
