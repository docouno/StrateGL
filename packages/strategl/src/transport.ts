import { check, errorMessage, isAttachedArrayBuffer } from './guards.js';
import { captureLayout } from './layout/layout-graph.js';
import type { LayoutGraph, LayoutOptions } from './layout/model.js';
import type { ValidatedTargetData } from './layout/validate-snapshot.js';
import { listenForAbort, stopWork, validateAbortSignal } from './progressive/abort.js';
import { attachSource } from './progressive/delivery.js';
import {
  produceGraphFromColumns,
  type CompleteDelivery,
  type GraphDelivery,
  type OverviewDelivery,
  type VerifiedOverviewDelivery,
} from './progressive/produce.js';
import {
  copyVersion,
  sameVersion,
  type AbortSignalLike,
  type GraphVersion,
  type WorkerLike,
  type WorkerMessageEvent,
} from './progressive/source.js';
import { runSteps } from './progressive/steps.js';
import {
  buildTargetDataFromSnapshot,
  maxRootSpans,
  verifyWorkerDelivery,
  type DeliveryHeightsMeta,
} from './progressive/validate-delivery.js';
import { fromWire, type WireDelivery } from './progressive/wire.js';
import { extractGraphColumns, type GraphColumns } from './worker/input.js';
import { inputTransfers, PROTOCOL, type Job, type Response } from './worker/protocol.js';
import { defaultPrismsHeightSpec, extractHeightSpec, type HeightSpec } from './world/heights.js';
import type { WorldPack } from './world/types.js';

export interface WorkerRun {
  readonly input: LayoutGraph;
  readonly version: GraphVersion;
  readonly layout?: LayoutOptions & { readonly placementMode?: never };
  readonly worldPack?: WorldPack;
  readonly signal?: AbortSignalLike;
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

function publicOverview(delivery: VerifiedOverviewDelivery): OverviewDelivery {
  return {
    phase: 'overview',
    root: delivery.root,
    overviewIndex: delivery.overviewIndex,
    peak: delivery.peak,
  };
}

/** A host cleanup failure must not block other releases or the terminal callback. */
function release(cleanup: () => void): void {
  try {
    cleanup();
  } catch {
    // The channel is already inactive. Late events are ignored.
  }
}

/** Bind worker methods once so termination stays callable even on cancellation. */
function bindWorker(candidate: WorkerLike, signal: AbortSignal) {
  const hasStop = typeof candidate?.terminate === 'function';
  const terminate = hasStop ? candidate.terminate.bind(candidate) : () => {};
  try {
    signal.throwIfAborted();
    check(
      hasStop &&
        typeof candidate.postMessage === 'function' &&
        typeof candidate.addEventListener === 'function' &&
        typeof candidate.removeEventListener === 'function',
      'Invalid worker factory result',
    );
    const post = candidate.postMessage.bind(candidate);
    const add = candidate.addEventListener.bind(candidate);
    const remove = candidate.removeEventListener.bind(candidate);
    signal.throwIfAborted();
    return {
      terminate,
      postMessage(job: Job, transfers: ArrayBuffer[]) {
        post(job, transfers);
      },
      addEventListener(
        type: 'message' | 'error' | 'messageerror',
        listener: (event: WorkerMessageEvent) => void,
      ) {
        if (type === 'message') {
          add('message', listener);
        } else {
          add(type, listener as (event: object) => void);
        }
      },
      removeEventListener(
        type: 'message' | 'error' | 'messageerror',
        listener: (event: WorkerMessageEvent) => void,
      ) {
        if (type === 'message') {
          remove('message', listener);
        } else {
          remove(type, listener as (event: object) => void);
        }
      },
    };
  } catch (error) {
    release(terminate);
    throw error;
  }
}

/** Each run owns its dedicated worker, timeout, cancellation and pending tasks. */
export function createWorkerTransport(workerFactory?: () => WorkerLike): WorkerTransport {
  check(
    workerFactory === undefined || typeof workerFactory === 'function',
    'Invalid worker factory',
  );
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
      let cancellation: AbortSignalLike | undefined;
      let heightSpec: HeightSpec;
      try {
        const rawSignal = validateAbortSignal(request.signal);
        cancellation = rawSignal
          ? listenForAbort(rawSignal, dispose, controller.signal)?.signal
          : undefined;
        if (controller.signal.aborted) {
          return;
        }
        const rawPack = request.worldPack;
        heightSpec = rawPack === undefined ? defaultPrismsHeightSpec() : extractHeightSpec(rawPack);
      } catch (error) {
        if (!controller.signal.aborted) {
          const reason = errorMessage(error, 'Graph layout failed');
          stopWork(controller);
          request.onError(reason);
        }
        return;
      }
      runTransport(request, {
        workerFactory: factory,
        controller,
        ...(cancellation ? { cancellation } : {}),
        heightSpec,
        onComplete: (result) => request.onComplete(result),
      });
    },
    dispose,
  };
}

export interface TransportOwner {
  readonly controller: AbortController;
  readonly cancellation?: AbortSignalLike;
  readonly workerFactory: (() => WorkerLike) | undefined;
  readonly heightSpec: HeightSpec;
  readonly onComplete: (result: CompleteDelivery, targets: ValidatedTargetData) => void;
}

/** Internal transport runner shared by createWorkerTransport and progressive Opening. */
export function runTransport(
  request: Omit<WorkerRun, 'worldPack' | 'onComplete' | 'signal'>,
  owner: TransportOwner,
): void {
  const { controller, cancellation, heightSpec } = owner;
  const { signal } = controller;
  let targets: ValidatedTargetData | undefined;
  let rawInput: LayoutGraph;
  let layout: LayoutOptions;
  let version: GraphVersion;
  const attempt = ++sequence;
  let worker: ReturnType<typeof bindWorker> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let phase: 'main' | 'starting' | 'encoding' | 'sending' | 'overview' | 'complete' | 'checking' =
    'starting';
  let prepared: GraphColumns | undefined;
  let heightsMeta: DeliveryHeightsMeta | undefined;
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

  function listen(
    type: 'message' | 'error' | 'messageerror',
    listener: (event: WorkerMessageEvent) => void,
  ): void {
    const active = worker;
    if (!active) {
      return;
    }
    try {
      active.addEventListener(type, listener);
    } finally {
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
    const reason = errorMessage(error, 'Graph layout failed');
    const notify = request.onError;
    stopWork(controller);
    notify.call(request, reason);
  }

  function accept(result: GraphDelivery): void {
    if (result.phase === 'complete') {
      closeWorker();
      if (!signal.aborted) {
        const complete = owner.onComplete;
        stopWork(controller);
        complete(result, targets!);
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
      verify(queued, 'complete');
      queued = undefined;
    } else if (phase === 'complete') {
      waitForResult();
    }
  }

  function verify(delivery: WireDelivery, expectedPhase: 'overview' | 'complete'): void {
    function* read(): Generator<void, GraphDelivery> {
      const result = yield* fromWire(delivery, rawInput);
      check(result.phase === expectedPhase, 'Unexpected layout response');
      targets = yield* verifyWorkerDelivery(result, rawInput, layout, heightsMeta!, overview);
      if (result.phase === 'overview') {
        return publicOverview(result);
      }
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
    if (phase === 'sending') {
      sendFailed = true;
      return false;
    }
    return true;
  }

  function receive(event: WorkerMessageEvent): void {
    if (!acceptEvent()) {
      return;
    }
    try {
      const message = event.data as Response | undefined;
      const format = message?.format;
      if (phase === 'starting') {
        if (format !== PROTOCOL || !message || !('type' in message) || message.type !== 'ready') {
          fallback('Invalid worker handshake');
          return;
        }
        clearTimer();
        phase = 'encoding';
        if (prepared) {
          queueMicrotask(send);
        }
        return;
      }
      check(
        format === PROTOCOL &&
          message !== undefined &&
          'attempt' in message &&
          message.attempt === attempt &&
          sameVersion(version, copyVersion(message.version)),
        'Mismatched layout response',
      );
      if ('error' in message) {
        throw new Error(message.error);
      }
      const delivery = message.delivery;
      check(
        (phase === 'overview' || phase === 'complete') && phase === delivery?.phase,
        'Unexpected layout response',
      );
      const expectedPhase = phase;
      clearTimer();
      phase = phase === 'overview' ? 'complete' : 'checking';
      if (phase === 'checking' && !overview) {
        queued = delivery;
      } else {
        verify(delivery, expectedPhase);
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

  function local(columns: GraphColumns): void {
    const steps = produceGraphFromColumns(columns, layout);
    function* next(): Generator<void, GraphDelivery> {
      for (;;) {
        const { done, value } = steps.next();
        if (done) {
          throw new Error('Missing layout result');
        }
        if (value) {
          const delivery = yield* attachSource(value, rawInput);
          if (delivery.phase === 'complete') {
            targets = yield* buildTargetDataFromSnapshot(delivery.snapshot, false);
            return delivery;
          }
          return publicOverview(delivery);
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
      if (execution === 'main' || worker) {
        request.onStart(execution, reason);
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
        const columns = prepared;
        prepared = undefined;
        local(columns);
      }
    }
  }

  function send(): void {
    if (!worker || !prepared || phase !== 'encoding' || signal.aborted) {
      return;
    }
    const columns = prepared;
    const job: Job = {
      format: PROTOCOL,
      attempt,
      version,
      input: columns,
      layout,
    };
    const transfers = inputTransfers(columns);
    phase = 'sending';
    try {
      worker.postMessage(job, transfers.slice());
    } catch {
      if (transfers.every(isAttachedArrayBuffer)) {
        fallback('Worker did not accept layout input');
      } else {
        prepared = undefined;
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

  if (signal.aborted) {
    return;
  }
  signal.addEventListener('abort', closeWorker, { once: true });
  try {
    version = copyVersion(request.version);
    if (signal.aborted) {
      return;
    }
    layout = captureLayout(request.layout);
  } catch (error) {
    fail(error);
    return;
  }
  if (signal.aborted) {
    return;
  }

  try {
    const createWorker = owner.workerFactory;
    const candidate: WorkerLike =
      createWorker !== undefined
        ? createWorker()
        : new Worker(new URL('./layout-worker.mjs', import.meta.url), {
            type: 'module',
          });
    worker = bindWorker(candidate, signal);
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
  if (signal.aborted) {
    return;
  }
  try {
    rawInput = request.input;
  } catch (error) {
    fail(error);
    return;
  }
  if (signal.aborted) {
    return;
  }
  runSteps(
    extractGraphColumns(rawInput, heightSpec),
    (extracted) => {
      const { maxSpanU, maxSpanV } = maxRootSpans(
        extracted.columns.containers.length,
        extracted.unitCount,
        extracted.siteSumU,
        extracted.siteSumV,
        layout,
      );
      heightsMeta = {
        count: extracted.columns.nodeCount + extracted.columns.landmarkCount,
        peakRank: extracted.columns.peakRank,
        peakHeight: extracted.peakHeight,
        maximum: extracted.columns.maximum,
        maxSpanU,
        maxSpanV,
      };
      if (!worker) {
        local(extracted.columns);
      } else {
        prepared = extracted.columns;
        send();
      }
    },
    fail,
    signal,
  );
}
