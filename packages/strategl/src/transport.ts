import { afterRead, check, errorMessage, isAttachedArrayBuffer } from './guards.js';
import { decodeEdges } from './layout/edges.js';
import { readGraph, type GraphInput } from './layout/graph.js';
import { captureLayout } from './layout/layout-graph.js';
import type { LayoutGraph, LayoutOptions } from './layout/model.js';
import type { ValidatedTargetData } from './layout/validate-snapshot.js';
import { listenForAbort, stopWork } from './progressive/abort.js';
import {
  produceGraph,
  validateDelivery,
  type CompleteDelivery,
  type GraphDelivery,
  type OverviewDelivery,
} from './progressive/delivery.js';
import { heightResolver } from './progressive/heights.js';
import {
  copyVersion,
  sameVersion,
  type GraphVersion,
  type GraphSource,
} from './progressive/source.js';
import { runSteps } from './progressive/steps.js';
import { edgeTables, fromWire, type WireDelivery } from './progressive/wire.js';
import { encodeInput, type GraphColumns } from './worker/input.js';
import { PROTOCOL, inputTransfers, type Job, type Response } from './worker/protocol.js';
import { captureWorldPack } from './world/capture.js';
import type { SilhouetteResolver } from './world/compile.js';
import { Prisms } from './world/prisms.js';
import type { WorldPack } from './world/types.js';

export interface WorkerRun {
  readonly input: LayoutGraph;
  readonly version: GraphVersion;
  readonly layout?: LayoutOptions;
  readonly worldPack?: WorldPack;
  readonly signal?: GraphSource['signal'];
  onStart(execution: 'worker' | 'main', reason?: string): void;
  onOverview(delivery: OverviewDelivery): void;
  onComplete(delivery: CompleteDelivery): void;
  onError(reason: string): void;
}

export interface WorkerTransport {
  /** Start one authorized graph. A startup failure switches to the main thread once. */
  run(request: WorkerRun): void;
  dispose(): void;
}

let sequence = 0;

/** A host cleanup failure must not block other releases or the terminal callback. */
function release(cleanup: () => void): void {
  try {
    cleanup();
  } catch {
    // The channel is already inactive. Late events are ignored.
  }
}

/** A getter can cancel the run and revoke the returned function. Even binding
 * the function would read host properties before cancellation is checked. */
function readMethod<T, K extends keyof T>(host: T, key: K, signal: AbortSignal): T[K] {
  const method = afterRead(host[key], signal);
  check(typeof method === 'function', 'Invalid method ' + String(key));
  return method;
}

/** Capture all methods before registration so no host code runs between
 * the ownership check and send. Termination is needed even on cancellation. */
function bindWorker(candidate: Worker, signal: AbortSignal) {
  const stop = Reflect.get(candidate, 'terminate');
  const terminate = () => Reflect.apply(stop, candidate, []);

  function listenerMethod(key: 'addEventListener' | 'removeEventListener') {
    const method = readMethod(candidate, key, signal);
    return <K extends keyof WorkerEventMap>(
      type: K,
      listener: (event: WorkerEventMap[K]) => void,
    ) => Reflect.apply<Worker, [K, typeof listener], void>(method, candidate, [type, listener]);
  }

  try {
    signal.throwIfAborted();
    check(typeof stop === 'function', 'Invalid worker factory result');
    const post = readMethod(candidate, 'postMessage', signal);
    return {
      terminate,
      postMessage(job: Job, transfers: ArrayBuffer[]) {
        Reflect.apply<Worker, [Job, ArrayBuffer[]], void>(post, candidate, [job, transfers]);
      },
      addEventListener: listenerMethod('addEventListener'),
      removeEventListener: listenerMethod('removeEventListener'),
    };
  } catch (error) {
    release(terminate);
    throw error;
  }
}

/** Each run owns its dedicated worker, timeout, cancellation and pending tasks. */
export function createWorkerTransport(
  workerFactory?: GraphSource['workerFactory'],
): WorkerTransport {
  let started = false;
  const controller = new AbortController();
  function dispose(): void {
    workerFactory = undefined;
    stopWork(controller);
  }
  return {
    run(request) {
      check(!started && !controller.signal.aborted, 'Layout transport is closed');
      started = true;
      const factory = workerFactory;
      workerFactory = undefined;
      runTransport(request, {
        workerFactory: factory,
        controller,
        get cancellation() {
          return listenForAbort(request.signal, dispose, controller.signal)?.signal;
        },
        get worldPack() {
          return captureWorldPack(request.worldPack ?? Prisms, controller.signal);
        },
        get onComplete() {
          const complete = readMethod(request, 'onComplete', controller.signal);
          return (result: CompleteDelivery) => Reflect.apply(complete, request, [result]);
        },
      });
    },
    dispose,
  };
}

/** Only the engine receives the validated target table. The public callback
 * gets a snapshot it can transfer or mutate without leaving a stale index. */
export function runTransport(
  request: Omit<WorkerRun, 'worldPack' | 'onComplete' | 'signal'>,
  owner: {
    readonly controller: AbortController;
    readonly cancellation: AbortSignal | undefined;
    readonly workerFactory: GraphSource['workerFactory'];
    readonly worldPack: WorldPack;
    readonly silhouette?: SilhouetteResolver;
    readonly onComplete: (result: CompleteDelivery, targets: ValidatedTargetData) => void;
  },
): void {
  const { controller } = owner;
  const { signal } = controller;
  let cancellation: AbortSignal | undefined;
  let workerFactory: GraphSource['workerFactory'];
  let worldPack: WorldPack;
  let silhouette: SilhouetteResolver;
  let targets: ValidatedTargetData | undefined;
  let input: GraphInput;
  let layout: LayoutOptions;
  let version: GraphVersion;
  const attempt = ++sequence;
  let worker: ReturnType<typeof bindWorker> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let phase: 'main' | 'starting' | 'encoding' | 'sending' | 'overview' | 'complete' | 'checking' =
    'starting';
  let prepared: GraphColumns | undefined;
  let overview: OverviewDelivery | undefined;
  let queued: WireDelivery | undefined;
  let sendFailed = false;

  function clearTimer(): void {
    clearTimeout(timer);
    timer = undefined;
  }

  function closeWorker(): void {
    clearTimer();
    const active = worker;
    worker = undefined;
    if (active) {
      release(() => active.removeEventListener('message', receive));
      release(() => active.removeEventListener('error', lost));
      release(() => active.removeEventListener('messageerror', lost));
      release(() => active.terminate());
    }
  }

  function listen<K extends keyof WorkerEventMap>(
    type: K,
    listener: (event: WorkerEventMap[K]) => void,
  ): void {
    const active = worker;
    if (!active) {
      return;
    }
    try {
      active.addEventListener(type, listener);
    } finally {
      // A custom channel may abort or reject the handshake before it
      // actually attaches the listener. Clean up that late registration.
      if (worker !== active) {
        release(() => active.removeEventListener(type, listener));
      }
    }
  }

  function fail(error: unknown): void {
    if (signal.aborted) {
      return;
    }
    closeWorker();
    if (signal.aborted) {
      return;
    }
    let notify: WorkerRun['onError'];
    let reason: string;
    try {
      reason = errorMessage(error, 'Graph layout failed', signal);
      if (signal.aborted) {
        return;
      }
      notify = Reflect.get(request, 'onError');
      if (signal.aborted) {
        return;
      }
    } finally {
      stopWork(controller);
    }
    Reflect.apply(notify, request, [reason]);
  }

  function accept(result: GraphDelivery): void {
    if (result.phase === 'complete') {
      closeWorker();
      if (!signal.aborted) {
        let complete: typeof owner.onComplete;
        try {
          complete = afterRead(owner.onComplete, signal);
        } catch (error) {
          fail(error);
          return;
        }
        stopWork(controller);
        complete(result, targets!);
      }
      return;
    }
    overview = result;
    try {
      const notify = readMethod(request, 'onOverview', signal);
      Reflect.apply(notify, request, [result]);
    } catch (error) {
      fail(error);
      return;
    }
    if (!worker || signal.aborted) {
      return;
    }
    if (queued) {
      verify(queued);
      queued = undefined;
    } else if (phase === 'complete') {
      waitForResult();
    }
  }

  // Only the final delivery consumes individual edge records.
  function* source(phase: GraphDelivery['phase']): Generator<void, LayoutGraph> {
    const edges = phase === 'complete' ? yield* decodeEdges(input.edges, input) : [];
    return { ...input, edges };
  }

  function verify(delivery: WireDelivery): void {
    function* read(): Generator<void, GraphDelivery> {
      const graph = yield* source(delivery.phase);
      const result = yield* fromWire(delivery, graph);
      targets = yield* validateDelivery(result, graph, layout, silhouette, overview);
      return result;
    }
    runSteps(read(), accept, fail, signal);
  }

  function waitForResult(): void {
    timer = setTimeout(() => fail(new Error('Layout worker timed out before ' + phase)), 30_000);
  }

  function acceptEvent(): boolean {
    if (!worker || signal.aborted || cancellation?.aborted) {
      return false;
    }
    // A wrapper can report failure before postMessage throws or detaches
    // buffers. Resolve ownership only once the call has finished.
    if (phase === 'sending') {
      sendFailed = true;
      return false;
    }
    return true;
  }

  function receive(event: MessageEvent<Response>): void {
    if (!acceptEvent()) {
      return;
    }
    try {
      const message = afterRead(event.data, signal);
      const format = afterRead(message?.format, signal);
      if (phase === 'starting') {
        if (
          format !== PROTOCOL ||
          !('type' in message) ||
          afterRead(message.type, signal) !== 'ready'
        ) {
          fallback('Invalid worker handshake');
          return;
        }
        clearTimer();
        phase = 'encoding';
        if (prepared) {
          // A wrapper can announce readiness inside a host abort listener.
          // Let that dispatch finish before checking ownership for transfer.
          queueMicrotask(send);
        }
        return;
      }
      check(
        format === PROTOCOL &&
          'attempt' in message &&
          afterRead(message.attempt, signal) === attempt &&
          sameVersion(version, copyVersion(message.version, signal)),
        'Mismatched layout response',
      );
      if ('error' in message) {
        throw new Error(message.error);
      }
      const delivery = afterRead(message.delivery, signal);
      check(
        (phase === 'overview' || phase === 'complete') &&
          phase === afterRead(delivery?.phase, signal),
        'Unexpected layout response',
      );
      clearTimer();
      phase = phase === 'overview' ? 'complete' : 'checking';
      if (phase === 'checking' && !overview) {
        // Validation of the previous message can span several browser tasks.
        queued = delivery;
      } else {
        verify(delivery);
      }
    } catch (error) {
      if (!worker || signal.aborted) {
        return;
      }
      if (phase === 'starting' || phase === 'encoding') {
        fallback('Invalid worker startup');
      } else {
        fail(error);
      }
    }
  }

  function lost(): void {
    if (!acceptEvent()) {
      return;
    }
    if (phase === 'starting' || phase === 'encoding') {
      fallback('Layout worker failed to start');
    } else {
      fail(new Error('Layout worker lost after transfer'));
    }
  }

  function local(): void {
    // As in the worker, placement only consumes ranks and weights. Reuse
    // the receiver's checked edge records once detail becomes available.
    const { from, to, weights } = input.edges;
    const steps = produceGraph({ ...input, edges: { from, to, weights } }, layout, silhouette);
    function* next(): Generator<void, GraphDelivery> {
      for (;;) {
        const { done, value } = steps.next();
        if (done) {
          throw new Error('Missing layout result');
        }
        if (value) {
          const graph = yield* source(value.phase);
          let delivery = value;
          if (value.phase === 'complete') {
            delivery = {
              ...value,
              snapshot: { ...value.snapshot, ...edgeTables(graph.edges) },
            };
          }
          targets = yield* validateDelivery(delivery, graph, layout, silhouette, overview);
          return delivery;
        }
        yield;
      }
    }
    function publish(result: GraphDelivery): void {
      accept(result);
      if (result.phase === 'overview' && !signal.aborted) {
        runSteps(next(), publish, fail, signal);
      }
    }
    runSteps(next(), publish, fail, signal);
  }

  function announce(execution: 'worker' | 'main', reason?: string): void {
    try {
      const notify = readMethod(request, 'onStart', signal);
      if (execution === 'main' || worker) {
        Reflect.apply(notify, request, [execution, reason]);
      }
    } catch (error) {
      fail(error);
    }
  }

  function fallback(reason: string): void {
    if (phase === 'main' || signal.aborted) {
      return;
    }
    phase = 'main';
    closeWorker();
    if (!signal.aborted) {
      announce('main', reason);
      if (prepared && !signal.aborted) {
        prepared = undefined;
        local();
      }
    }
  }

  function send(): void {
    if (!worker || !prepared || phase !== 'encoding' || signal.aborted) {
      return;
    }
    const job: Job = {
      format: PROTOCOL,
      attempt,
      version,
      input: prepared,
      layout,
      worldPack,
    };
    const transfers = inputTransfers(prepared);
    phase = 'sending';
    try {
      worker.postMessage(job, transfers.slice());
    } catch {
      if (transfers.every(isAttachedArrayBuffer)) {
        fallback('Worker did not accept layout input');
      } else {
        fail(new Error('Layout worker lost input during transfer'));
      }
      return;
    }
    prepared = undefined;
    if (signal.aborted) {
      return;
    }
    phase = 'overview';
    if (sendFailed) {
      lost();
    } else {
      waitForResult();
    }
  }

  function* prepare(): Generator<void, GraphColumns | undefined> {
    input = yield* readGraph(request.input, signal);
    silhouette = owner.silhouette ?? heightResolver(worldPack);
    return worker ? yield* encodeInput(input, worldPack) : undefined;
  }

  if (signal.aborted) {
    return;
  }
  signal.addEventListener('abort', closeWorker, { once: true });
  try {
    cancellation = owner.cancellation;
    if (signal.aborted) {
      return;
    }
    version = copyVersion(request.version, signal);
    layout = captureLayout(request.layout, signal);
    worldPack = afterRead(owner.worldPack, signal);
    workerFactory = afterRead(owner.workerFactory, signal);
  } catch (error) {
    fail(error);
    return;
  }
  try {
    const candidate =
      workerFactory !== undefined
        ? workerFactory()
        : new Worker(new URL('./layout-worker.mjs', import.meta.url), { type: 'module' });
    worker = bindWorker(candidate, signal);
    // A custom worker can synchronously abort or report readiness during registration.
    timer = setTimeout(() => fallback('Layout worker startup timed out'), 1_000);
    listen('message', receive);
    listen('error', lost);
    listen('messageerror', lost);
  } catch {
    if (signal.aborted) {
      closeWorker();
      return;
    }
    fallback('Layout worker unavailable');
  }
  if (worker && !signal.aborted) {
    announce('worker');
  }
  runSteps(
    prepare(),
    (result) => {
      if (!worker) {
        local();
      } else {
        prepared = result;
        send();
      }
    },
    fail,
    signal,
  );
}
