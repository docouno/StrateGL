import { listenForAbort } from './progressive/abort.js';
import { check, isAttachedArrayBuffer } from './guards.js';
import { decodeEdges, type GraphEdges } from './layout/edges.js';
import { readGraph, type GraphInput } from './layout/graph.js';
import { captureLayout } from './layout/layout-graph.js';
import type { LayoutGraph, LayoutOptions } from './layout/model.js';
import {
  produceGraph,
  validateDelivery,
  type CompleteDelivery,
  type GraphDelivery,
  type OverviewDelivery,
} from './progressive/delivery.js';
import {
  copyVersion,
  sameVersion,
  type GraphVersion,
  type GraphSource,
} from './progressive/source.js';
import { runSteps } from './progressive/steps.js';
import { fromWire, type WireDelivery } from './progressive/wire.js';
import { encodeInput, type GraphColumns } from './worker/input.js';
import { PROTOCOL, transferList, type Job, type Response } from './worker/protocol.js';
import { Prisms } from './world/prisms.js';
import type { WorldPack } from './world/types.js';

import { captureWorldPack } from './world/capture.js';
import type { ValidatedTargetData } from './layout/validate-snapshot.js';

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

/** Each run owns its dedicated worker, timeout, cancellation and pending tasks. */
export function createWorkerTransport(
  workerFactory?: GraphSource['workerFactory'],
): WorkerTransport {
  let started = false;
  const controller = new AbortController();
  return {
    run(request) {
      check(!started && !controller.signal.aborted, 'Layout transport is closed');
      started = true;
      runTransport(request, {
        workerFactory,
        controller,
        get worldPack() {
          return captureWorldPack(request.worldPack ?? Prisms);
        },
        onComplete: (result) => request.onComplete(result),
      });
    },
    dispose() {
      controller.abort();
    },
  };
}

/** Only the engine receives the validated target table. The public callback
 * gets a snapshot it can transfer or mutate without leaving a stale index. */
export function runTransport(
  request: Omit<WorkerRun, 'worldPack' | 'onComplete'>,
  owner: {
    readonly controller?: AbortController;
    readonly workerFactory: GraphSource['workerFactory'];
    readonly worldPack: WorldPack;
    onComplete(result: CompleteDelivery, targets: ValidatedTargetData): void;
  },
): void {
  const { controller = new AbortController(), workerFactory } = owner;
  const { signal } = controller;
  const { signal: external } = request;
  let worldPack: WorldPack;
  let targets: ValidatedTargetData | undefined;
  let input: GraphInput;
  let layout: LayoutOptions;
  const version = copyVersion(request.version);
  const attempt = ++sequence;
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let phase: 'main' | 'starting' | 'encoding' | 'sending' | 'overview' | 'complete' | 'checking' =
    'starting';
  let prepared: { columns: GraphColumns | undefined; edges: GraphEdges } | undefined;
  let overview: OverviewDelivery | undefined;
  let queued: WireDelivery | undefined;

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

  function abort(): void {
    controller.abort();
  }
  function stop(): void {
    closeWorker();
    release(() => external?.removeEventListener('abort', abort));
  }

  function fail(error: unknown): void {
    if (!signal.aborted) {
      closeWorker();
      if (!signal.aborted) {
        abort();
        request.onError(error instanceof Error ? error.message : 'Graph layout failed');
      }
    }
  }

  function accept(result: GraphDelivery): void {
    if (result.phase === 'complete') {
      closeWorker();
      if (!signal.aborted) {
        abort();
        owner.onComplete(result, targets!);
      }
      return;
    }
    overview = result;
    try {
      request.onOverview(result);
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
      targets = yield* validateDelivery(result, graph, layout, worldPack, overview);
      return result;
    }
    runSteps(read(), accept, fail, signal);
  }

  function waitForResult(): void {
    timer = setTimeout(() => fail(new Error('Layout worker timed out before ' + phase)), 30_000);
  }

  function receive(event: MessageEvent<Response>): void {
    if (!worker || signal.aborted) {
      return;
    }
    try {
      const message = event.data;
      if (phase === 'starting') {
        if (message?.format !== PROTOCOL || !('type' in message) || message.type !== 'ready') {
          fallback('Invalid worker handshake');
          return;
        }
        clearTimer();
        phase = 'encoding';
        send();
        return;
      }
      check(
        message?.format === PROTOCOL &&
          'attempt' in message &&
          message.attempt === attempt &&
          sameVersion(version, message.version),
        'Mismatched layout response',
      );
      if ('error' in message) {
        throw new Error(message.error);
      }
      check(
        (phase === 'overview' || phase === 'complete') && phase === message.delivery?.phase,
        'Unexpected layout response',
      );
      clearTimer();
      phase = phase === 'overview' ? 'complete' : 'checking';
      if (message.delivery.phase === 'complete' && !overview) {
        // Validation of the previous message can span several browser tasks.
        queued = message.delivery;
      } else {
        verify(message.delivery);
      }
    } catch (error) {
      if (phase === 'starting' || phase === 'encoding') {
        fallback('Invalid worker startup');
      } else {
        fail(error);
      }
    }
  }

  function lost(): void {
    if (!worker || signal.aborted) {
      return;
    }
    if (phase === 'starting' || phase === 'encoding') {
      fallback('Layout worker failed to start');
    } else {
      fail(new Error('Layout worker lost after transfer'));
    }
  }

  function local(edges: GraphEdges): void {
    const { nodes, landmarks, containers } = input;
    const steps = produceGraph({ nodes, landmarks, containers, edges }, layout, worldPack);
    function* next(): Generator<void, GraphDelivery> {
      for (;;) {
        const { done, value } = steps.next();
        if (done) {
          throw new Error('Missing layout result');
        }
        if (value) {
          const graph = yield* source(value.phase);
          targets = yield* validateDelivery(value, graph, layout, worldPack, overview);
          return value;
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
      request.onStart(execution, reason);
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
        local(prepared.edges);
        prepared = undefined;
      }
    }
  }

  function send(): void {
    if (!worker || !prepared?.columns || phase !== 'encoding' || signal.aborted) {
      return;
    }
    const job: Job = {
      format: PROTOCOL,
      attempt,
      version,
      input: prepared.columns,
      layout,
      worldPack,
    };
    const {
      parents,
      spans,
      heights,
      owners,
      edges: { from, to, weights },
    } = prepared.columns;
    const transfers = transferList([parents, spans, heights, owners, from, to, weights]);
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
    if (!signal.aborted) {
      phase = 'overview';
      waitForResult();
    }
  }

  function* prepare(): Generator<void, NonNullable<typeof prepared>> {
    input = yield* readGraph(request.input, signal);
    const columns = worker ? yield* encodeInput(input) : undefined;
    return { edges: input.edges, columns };
  }

  signal.addEventListener('abort', stop, { once: true });
  try {
    listenForAbort(external, abort, signal);
    if (signal.aborted) {
      return;
    }
    layout = captureLayout(request.layout);
    worldPack = owner.worldPack;
  } catch (error) {
    fail(error);
    return;
  }
  if (signal.aborted) {
    return;
  }
  try {
    const candidate =
      workerFactory !== undefined
        ? workerFactory()
        : new Worker(new URL('./layout-worker.mjs', import.meta.url), { type: 'module' });
    worker = candidate;
    check(
      typeof candidate?.addEventListener === 'function' &&
        typeof candidate.removeEventListener === 'function' &&
        typeof candidate.postMessage === 'function' &&
        typeof candidate.terminate === 'function',
      'Invalid worker factory result',
    );
    if (signal.aborted) {
      closeWorker();
      return;
    }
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
        local(result.edges);
      } else {
        prepared = result;
        send();
      }
    },
    fail,
    signal,
  );
}
