import { getEventListeners } from 'node:events';
import { Prisms } from '../src/world/prisms.js';
import { Opening } from '../src/progressive/open.js';
import type { GraphState } from '../src/progressive/source.js';
import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { isAttachedArrayBuffer } from '../src/guards.js';
import { layoutGraph, packScene } from '../src/layout.js';
import { listenForAbort } from '../src/progressive/abort.js';
import type { GraphDelivery } from '../src/progressive/produce.js';
import { produceGraphFromColumns } from '../src/progressive/produce.js';
import { runSteps } from '../src/progressive/steps.js';
import { toWire, wireTransfers } from '../src/progressive/wire.js';
import { createWorkerTransport, installLayoutWorker, type WorkerRun } from '../src/worker.js';
import { inputTransfers, PROTOCOL, type Job } from '../src/worker/protocol.js';

const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
const input = {
  containers: [
    { id: 'leaf', parentId: 'root' },
    { id: 'root', parentId: null },
  ],
  nodes: [
    { id: 'a', containerId: 'leaf', heightEnvelope: 3, attributes: { metric: 1 } },
    { id: 'b', containerId: 'leaf', heightEnvelope: 2 },
    { id: 'c', containerId: 'root' },
  ],
  landmarks: [
    {
      id: 'd',
      containerId: 'root',
      kind: 'test',
      footprint: [3, 2],
      ports: [{ id: 'entry', side: 'vMin', u: 1, v: 0, z: 0 }],
    },
  ],
  edges: [
    { id: 'e', source: { entityId: 'a' }, target: { entityId: 'b' }, directed: true, weight: 3 },
    {
      id: 'f',
      source: { entityId: 'root' },
      target: { entityId: 'd', portId: 'entry' },
      directed: false,
      metadata: { valid: true },
    },
  ],
} as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

class Channel extends EventTarget {
  readonly sent = deferred<Job>();
  readonly terminate = vi.fn();
  readonly factory = (): Worker => this as unknown as Worker;
  detached: ArrayBuffer[] = [];
  failPost?: 'before' | 'after';

  postMessage(job: Job, transfer: ArrayBuffer[]): void {
    if (this.failPost === 'before') {
      throw new Error('Rejected');
    }
    const copy = structuredClone(job, { transfer });
    this.detached.push(...transfer);
    this.sent.resolve(copy);
    if (this.failPost === 'after') {
      throw new Error('Lost');
    }
  }

  emit(data: unknown = { format: PROTOCOL, type: 'ready' }): void {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}

function open(factory?: () => Worker, overrides?: Partial<WorkerRun>) {
  const events: string[] = [];
  const received = deferred<void>();
  const done = deferred<string>();
  const results: GraphDelivery[] = [];
  const request: WorkerRun = {
    input,
    version,
    onStart: (path) => events.push(path),
    onOverview(value) {
      events.push(value.phase);
      results.push(value);
      received.resolve();
    },
    onComplete(value) {
      events.push(value.phase);
      results.push(value);
      done.resolve('ok');
    },
    onError(reason) {
      events.push('failed');
      done.resolve(reason);
    },
  };
  Object.defineProperties(request, Object.getOwnPropertyDescriptors(overrides ?? {}));
  const transport = createWorkerTransport(factory);
  transport.run(request);
  return { events, results, transport, request, first: received.promise, done: done.promise };
}

function responses({ input, layout, format, attempt, version }: Job) {
  const deliveries = [];
  for (const result of produceGraphFromColumns(input, layout)) {
    if (result) {
      const delivery = toWire(result);
      deliveries.push(
        structuredClone(
          { format, attempt, version, delivery },
          { transfer: wireTransfers(delivery) },
        ),
      );
    }
  }
  return { first: deliveries[0]!, last: deliveries[1]! };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('ships the same graph through the installed handler and the local runner', async () => {
  const channel = new Channel();
  const worker = new EventTarget();
  const replies: ArrayBuffer[] = [];
  const stages: string[] = [];
  vi.stubGlobal('addEventListener', worker.addEventListener.bind(worker));
  vi.stubGlobal('postMessage', (data: unknown, transfer: ArrayBuffer[] = []) => {
    const message = structuredClone(data, { transfer });
    replies.push(...transfer);
    channel.emit(message);
  });
  const result = open(channel.factory);
  installLayoutWorker();
  expect(() => installLayoutWorker()).toThrow();
  const job = await channel.sent.promise;
  expect(job.format).toBe('strategl.layout.2');
  expect(job.input.edges.from).toEqual(new Uint32Array([0, 5]));
  expect(job.input.edges.to).toEqual(new Uint32Array([1, 3]));
  expect(job.input.edges.weights).toEqual(new Float64Array([3, 1]));
  expect(job.input.heights.length).toBe(4);
  expect(job.input.peakRank).toBe(0);
  expect(job.input.containerPorts).toBeUndefined();
  expect(job.input.raisedPorts).toBeUndefined();
  expect(channel.detached).toHaveLength(inputTransfers(job.input).length);
  expect(channel.detached.some(isAttachedArrayBuffer)).toBe(false);
  worker.dispatchEvent(new MessageEvent('message', { data: job }));
  expect(await result.done).toBe('ok');
  expect(result.events).toEqual(['worker', 'overview', 'complete']);
  expect(channel.terminate).toHaveBeenCalledOnce();
  expect(replies.length).toBeGreaterThan(0);
  expect(replies.some(isAttachedArrayBuffer)).toBe(false);
  const local = open(undefined, {
    onStart(execution) {
      stages.push(execution);
    },
  });
  expect(await local.done).toBe('ok');
  expect(stages).toEqual(['main']);
  expect(local.results).toEqual(result.results);
  expect(local.results[1]).toMatchObject({ snapshot: packScene(layoutGraph(input).scene) });
  expect(() => result.transport.run(result.request)).toThrow(/closed/);
  channel.dispatchEvent(new Event('error'));
  result.transport.dispose();
  result.transport.dispose();
  expect(result.events.at(-1)).toBe('complete');
  expect(channel.terminate).toHaveBeenCalledOnce();
});

it('deduplicates pooled backing buffers in wireTransfers and inputTransfers', async () => {
  const channel = new Channel();
  const result = open(channel.factory);
  channel.emit();
  const job = await channel.sent.promise;
  const inBuffers = inputTransfers(job.input);
  expect(new Set(inBuffers).size).toBe(inBuffers.length);
  const { first, last } = responses(job);
  const firstBuffers = wireTransfers(first.delivery);
  const lastBuffers = wireTransfers(last.delivery);
  expect(new Set(firstBuffers).size).toBe(firstBuffers.length);
  expect(new Set(lastBuffers).size).toBe(lastBuffers.length);
  expect(lastBuffers.length).toBeLessThanOrEqual(16);
  channel.emit(first);
  channel.emit(last);
  expect(await result.done).toBe('ok');
});

it.each(['error', 'duplicate'] as const)(
  'falls back to main thread if worker emits %s while still encoding input',
  async (failure) => {
    // Give enough nodes so extractGraphColumns yields across tasks while worker is in 'encoding'.
    const big = {
      containers: [{ id: 'root', parentId: null }],
      nodes: Array.from({ length: 12_000 }, (_, i) => ({ id: 'n' + i, containerId: 'root' })),
      landmarks: [],
      edges: [],
    };
    const channel = new Channel();
    const result = open(channel.factory, { input: big });
    // Handshake succeeds synchronously -> transport enters 'encoding' while extraction yields.
    channel.emit();
    if (failure === 'error') {
      channel.dispatchEvent(new Event('error'));
    } else {
      // Duplicate handshake / unexpected message during 'encoding' triggers fallback.
      channel.emit();
    }
    expect(await result.done).toBe('ok');
    expect(result.events).toEqual(['worker', 'main', 'overview', 'complete']);
    expect(channel.terminate).toHaveBeenCalledOnce();
  },
);

it('transfers container ports and restores node and landmark ports from their ranks', async () => {
  const gate = { id: 'exit', side: 'uMin', u: 0, v: 0.1, z: 0.2 } as const;
  const graph = {
    ...input,
    containers: [
      { ...input.containers[0], ports: [{ ...gate, z: 4.1 }] },
      { id: 'empty', parentId: 'root', ports: [] },
      { id: 'omitted', parentId: 'root' },
      { ...input.containers[1], ports: [gate, { ...gate, id: 'high', z: 5.2 }] },
    ],
    nodes: [{ ...input.nodes[0], ports: [gate] }, ...input.nodes.slice(1)],
    edges: [
      { ...input.edges[0], source: { entityId: 'a', portId: 'exit' } },
      { ...input.edges[1], source: { entityId: 'root', portId: 'high' } },
    ],
  };
  const channel = new Channel();
  const result = open(channel.factory, { input: graph });
  channel.emit();
  const job = await channel.sent.promise;
  expect(channel.detached).toHaveLength(inputTransfers(job.input).length);
  expect(channel.detached.some(isAttachedArrayBuffer)).toBe(false);
  expect(job.input.containerPorts?.owners).toEqual(new Uint32Array([0, 3, 3]));
  expect(job.input.containerPorts?.coordinates).toEqual(
    new Float64Array([0, 0.1, 4.1, 0, 0.1, 0.2, 0, 0.1, 5.2]),
  );
  expect(job.input.raisedPorts).toBeUndefined();
  const { first, last } = responses(job);
  channel.emit(first);
  channel.emit(last);
  expect(await result.done).toBe('ok');
  expect(result.results[0]).toMatchObject({
    peak: { id: 'a', ports: [gate] },
    root: { bounds: { maxHeightZ: 5.2 } },
  });
  expect(result.results[1]).toMatchObject({ snapshot: packScene(layoutGraph(graph).scene) });
  const local = open(undefined, { input: graph });
  expect(await local.done).toBe('ok');
  expect(result.results).toEqual(local.results);
});

it('keeps exact direct group bounds for a port above the rounded envelope', async () => {
  const height = 1 + 2 ** -25;
  const top = { id: 'high', side: 'vMin', u: 0.1, v: 0, z: height } as const;
  const ports = [{ ...top, id: 'low', z: 1 }, top, { ...top, id: 'middle', z: 1 + 2 ** -26 }];
  const graph = {
    containers: input.containers,
    nodes: [{ id: 'a', containerId: 'root', heightEnvelope: height, ports }],
    landmarks: [{ ...input.landmarks[0], heightEnvelope: height, ports }],
    edges: [],
  };
  const channel = new Channel();
  const result = open(channel.factory, { input: graph });
  channel.emit();
  const job = await channel.sent.promise;
  const { first, last } = responses(job);
  channel.emit(first);
  channel.emit(last);
  expect(await result.done).toBe('ok');
  const complete = result.results[1];
  if (complete?.phase !== 'complete') {
    throw new Error('Expected detail');
  }
  const direct = complete.model.regions.find((region) => region.kind === 'direct');
  expect(direct?.bounds.maxHeightZ).toBe(height);
  expect(job.input.raisedPorts?.ranks).toEqual(new Uint32Array([0, 1]));
  expect(job.input.raisedPorts?.maxZ).toEqual(new Float64Array([height, height]));
  const local = open(undefined, { input: graph });
  expect(await local.done).toBe('ok');
  expect(result.results).toEqual(local.results);
});

it.each([
  ['height', { z: 1 + Number.EPSILON }, /heightEnvelope/],
  ['coordinates', { u: 3 + 1e-10 }, /coordinates/],
  ['side', { side: 'uMax' }, /coordinates/],
  ['name', { id: '' }, /port.id/],
  ['reference', { id: 'other' }, /Unknown edge endpoint/],
] as const)(
  'rejects invalid object port %s before posting any buffers',
  async (_, change, error) => {
    const mark = input.landmarks[0];
    const graph = { ...input, landmarks: [{ ...mark, ports: [{ ...mark.ports[0], ...change }] }] };
    const channel = new Channel();
    channel.failPost = 'after';
    const result = open(channel.factory, { input: graph });
    channel.emit();
    expect(await result.done).toMatch(error);
    expect(result.events).toEqual(['worker', 'failed']);
    expect(channel.detached).toHaveLength(0);
  },
);

it.each([{ u: '0' }, { v: null }, { z: true }, { side: 'invalid' }])(
  'rejects malformed container port fields before coercion (%j)',
  async (change) => {
    const port = Object.assign({ ...input.landmarks[0].ports[0] }, change);
    const graph = {
      ...input,
      containers: [input.containers[0], { ...input.containers[1], ports: [port] }],
    };
    const channel = new Channel();
    channel.failPost = 'after';
    const result = open(channel.factory, { input: graph });
    channel.emit();
    expect(await result.done).toMatch(/coordinates or side/);
    expect(channel.detached).toHaveLength(0);
  },
);

it('treats a detached heights buffer alone as lost input after a failed post', async () => {
  const channel = new Channel();
  vi.spyOn(channel, 'postMessage').mockImplementation(({ input }) => {
    const column = input.heights;
    structuredClone(column, { transfer: [column.buffer] });
    throw new Error('Rejected');
  });
  const result = open(channel.factory);
  channel.emit();
  expect(await result.done).toMatch(/lost input/);
  expect(result.events).toEqual(['worker', 'failed']);
});

it.each(['main', 'fallback'])('attaches the input edge table cleanly on %s', async (path) => {
  const graph = structuredClone(input);
  const channel = new Channel();
  channel.failPost = 'before';
  const job = open(path === 'fallback' ? channel.factory : undefined, { input: graph });
  channel.emit();
  expect(await job.done).toBe('ok');
  const result = job.results[1];
  expect(result?.phase).toBe('complete');
  if (result?.phase === 'complete') {
    expect(result.snapshot.edges).toEqual(input.edges);
    expect(result.snapshot).toEqual(packScene(layoutGraph(input).scene));
  }
});

it('rejects local placement before starting a worker or main-thread layout', async () => {
  const factory = vi.fn(new Channel().factory);
  const select = vi.fn(() => 'separated');
  for (const create of [factory, undefined]) {
    for (const value of [select, 'continuous', null]) {
      const read = vi.fn(() => value);
      const layout = Object.defineProperty({ gap: 1 }, 'placementMode', { get: read });
      const result = open(create, { layout });
      expect(result.events).toEqual(['failed']);
      expect(await result.done).toMatch(/placementMode/);
      expect(read).toHaveBeenCalledOnce();
    }
  }
  expect(select).not.toHaveBeenCalled();
  expect(factory).not.toHaveBeenCalled();
});

it('preserves inherited layout options and ignores unrelated fields during transfer', async () => {
  class Options {
    get minFreeSlots() {
      return 100;
    }
    readonly origin = {
      get u() {
        return 12;
      },
      v: -4,
    };
    readonly extra = () => 'unused';
  }
  const channel = new Channel();
  const result = open(channel.factory, { layout: new Options() });
  channel.emit();
  const job = await channel.sent.promise;
  expect(job.layout).toMatchObject({ minFreeSlots: 100, origin: { u: 12, v: -4 } });
  const { first, last } = responses(job);
  channel.emit(first);
  channel.emit(last);
  expect(await result.done).toBe('ok');
  expect(result.events).toEqual(['worker', 'overview', 'complete']);
  expect(result.results[1]).toMatchObject({
    snapshot: packScene(layoutGraph(input, new Options()).scene),
  });
});

it('rejects invalid indexed ports before overview even if the iterator hides them', async () => {
  const ports = [{ ...input.landmarks[0].ports[0], z: 2 }];
  Object.defineProperty(ports, Symbol.iterator, { value: () => [][Symbol.iterator]() });
  const graph = { ...input, landmarks: [{ ...input.landmarks[0], ports }] };
  const result = open(undefined, { input: graph });
  expect(await result.done).toMatch(/heightEnvelope/);
  expect(result.events).toEqual(['main', 'failed']);
});

it('routes errors from input getters to the failure callback', async () => {
  const graph = {
    ...input,
    get nodes(): never {
      throw new Error('Unreadable nodes');
    },
  };
  const result = open(undefined, { input: graph });
  expect(await result.done).toBe('Unreadable nodes');
  expect(result.events).toEqual(['main', 'failed']);
});

it.each([
  { snapshot: false, reason: 'Graph layout failed' },
  { snapshot: true, reason: 'Graph layout failed' },
])(
  'ends the opening even if reading the error message throws (snapshot: $snapshot)',
  async ({ snapshot, reason }) => {
    const cause = Object.defineProperty(new Error(), 'message', {
      get() {
        throw new Error('Cannot format the error');
      },
    });
    const graph = {
      ...input,
      get nodes(): never {
        throw cause;
      },
    };
    const failed = deferred<GraphState>();
    const receive = vi.fn();
    const opening = new Opening(
      { version, input: graph, ...(snapshot && { onSnapshot: vi.fn() }) },
      {
        pack: Prisms,
        prepare: vi.fn(),
        state: (event) => {
          if (event.stage === 'failed') {
            failed.resolve(event);
          }
        },
        receive,
        discard: vi.fn(),
        mutate: (update) => update(),
      },
    );
    opening.start();
    expect(await failed.promise).toMatchObject({ reason });
    expect(opening.work.signal.aborted).toBe(true);
    expect(receive).not.toHaveBeenCalled();
  },
);

it.each(['fallback', 'complete', 'error'])(
  'isolates throwing worker cleanup during %s',
  async (mode) => {
    const channel = new Channel();
    function broken(): never {
      throw new Error('Cleanup failed');
    }
    const remove = vi.spyOn(channel, 'removeEventListener').mockImplementation(broken);
    channel.terminate.mockImplementation(broken);
    const result = open(channel.factory);
    if (mode === 'fallback') {
      channel.dispatchEvent(new Event('error'));
    } else {
      channel.emit();
      const { first, last } = responses(await channel.sent.promise);
      channel.emit(first);
      await result.first;
      if (mode === 'error') {
        channel.dispatchEvent(new Event('error'));
      } else {
        channel.emit(last);
      }
    }
    const reason = await result.done;
    channel.emit();
    channel.dispatchEvent(new Event('error'));
    result.transport.dispose();
    expect(remove).toHaveBeenCalledTimes(3);
    expect(channel.terminate).toHaveBeenCalledOnce();
    expect(reason).toBe(mode === 'error' ? 'Layout worker lost after transfer' : 'ok');
    expect(result.events).toEqual([
      'worker',
      ...(mode === 'fallback' ? ['main'] : []),
      'overview',
      mode === 'error' ? 'failed' : 'complete',
    ]);
  },
);

it.each(['factory', 'missing', 'error', 'messageerror', 'protocol', 'timeout', 'post'])(
  'falls back exactly once on startup failure (%s)',
  async (mode) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const channel = new Channel();
    const result = open(() => {
      if (mode === 'factory') {
        throw new Error('Unavailable');
      }
      return mode === 'missing' ? ({} as Worker) : channel.factory();
    });
    if (mode === 'post') {
      channel.failPost = 'before';
      channel.emit();
    } else if (mode === 'timeout') {
      vi.advanceTimersByTime(999);
      expect(result.events).toEqual(['worker']);
      vi.advanceTimersByTime(1);
    } else if (mode === 'protocol') {
      channel.emit({ type: 'ready', format: 'strategl.layout.1' });
    } else {
      channel.dispatchEvent(new Event(mode));
    }
    channel.emit();
    channel.dispatchEvent(new Event('error'));
    expect(await result.done).toBe('ok');
    expect(result.events.slice(-3)).toEqual(['main', 'overview', 'complete']);
    expect(result.events.filter((s) => s === 'main')).toHaveLength(1);
    expect(channel.detached).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(['rejected', 'partial', 'transferred', 'returned', 'copied'])(
  'resolves a synchronous channel failure after postMessage exits (%s)',
  async (mode) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const channel = new Channel();
    const order: string[] = [];
    channel.terminate.mockImplementation(() => order.push('terminate'));
    vi.spyOn(channel, 'postMessage').mockImplementation((job, transfer) => {
      channel.dispatchEvent(new Event('error'));
      channel.dispatchEvent(new Event('messageerror'));
      if (mode === 'copied') {
        structuredClone(job);
      } else if (mode !== 'rejected') {
        structuredClone(job, { transfer: mode === 'partial' ? transfer.slice(0, 1) : transfer });
      }
      order.push('exit');
      if (mode !== 'returned' && mode !== 'copied') {
        throw new Error('Rejected');
      }
    });
    const result = open(channel.factory);
    channel.emit();
    const reason = await result.done;
    channel.dispatchEvent(new Event('error'));
    result.transport.dispose();
    expect(order).toEqual(['exit', 'terminate']);
    if (mode === 'rejected') {
      expect(reason).toBe('ok');
      expect(result.events).toEqual(['worker', 'main', 'overview', 'complete']);
    } else {
      expect(reason).toMatch(/lost/);
      expect(result.events).toEqual(['worker', 'failed']);
    }
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(['partial', 'error', 'messageerror', 'overview', 'complete'])(
  'never retries a transferred input after %s loss or silence',
  async (mode) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const channel = new Channel();
    if (mode === 'partial') {
      channel.failPost = 'after';
    }
    const result = open(channel.factory);
    channel.emit();
    const job = await channel.sent.promise;
    if (mode === 'error' || mode === 'messageerror') {
      channel.dispatchEvent(new Event(mode));
    } else if (mode === 'overview' || mode === 'complete') {
      if (mode === 'complete') {
        vi.advanceTimersByTime(29_999);
        channel.emit(responses(job).first);
        await result.first;
      }
      vi.advanceTimersByTime(29_999);
      expect(result.events).not.toContain('failed');
      vi.advanceTimersByTime(1);
    }
    expect(await result.done).toMatch(/lost|timed out/);
    const { first, last } = responses(job);
    channel.emit(first);
    channel.emit(last);
    channel.dispatchEvent(new Event('error'));
    expect(result.events).toEqual(
      mode === 'complete' ? ['worker', 'overview', 'failed'] : ['worker', 'failed'],
    );
    expect(vi.getTimerCount()).toBe(0);
    expect(channel.terminate).toHaveBeenCalledOnce();
  },
);

it.each(['attempt', 'version', 'format', 'order', 'duplicate', 'index'])(
  'rejects a mismatched %s on a live channel before publication',
  async (mode) => {
    const channel = new Channel();
    const result = open(channel.factory);
    channel.emit();
    const { first, last } = responses(await channel.sent.promise);
    switch (mode) {
      case 'attempt':
        channel.emit({ ...first, attempt: first.attempt - 1 });
        break;
      case 'version':
        channel.emit({ ...first, version: { ...version, access: 'other' } });
        break;
      case 'format':
        channel.emit({ ...first, format: 'unknown' });
        break;
      case 'order':
        channel.emit(last);
        break;
      case 'duplicate':
        channel.emit(first);
        channel.emit(first);
        break;
      case 'index':
        first.delivery.overviewIndex.refs.fill(0xffffffff);
        channel.emit(first);
        break;
    }
    expect(await result.done).not.toBe('ok');
    expect(result.events).toEqual(['worker', 'failed']);
    expect(channel.terminate).toHaveBeenCalledOnce();
  },
);

it.each(['before', 'startup', 'input', 'validation', 'overview', 'dispose'])(
  'tears down a pending job during %s without a late result',
  async (mode) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const channel = new Channel();
    const abort = new AbortController();
    if (mode === 'before') {
      abort.abort();
    }
    const result = open(channel.factory, { signal: abort.signal });
    if (mode !== 'before' && mode !== 'startup') {
      channel.emit();
      const { first, last } = responses(await channel.sent.promise);
      if (mode === 'validation' || mode === 'overview') {
        channel.emit(first);
      }
      if (mode === 'overview') {
        await result.first;
      }
      if (mode === 'dispose') {
        result.transport.dispose();
      } else {
        abort.abort();
      }
      channel.emit(first);
      channel.emit(last);
    } else {
      abort.abort();
    }
    channel.emit();
    vi.advanceTimersByTime(60_000);
    await setImmediate();
    expect(result.events).toEqual(
      mode === 'before' ? [] : mode === 'overview' ? ['worker', 'overview'] : ['worker'],
    );
    expect(channel.terminate).toHaveBeenCalledTimes(mode === 'before' ? 0 : 1);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('honors reentrant cancellation between overview and local placement', async () => {
  const abort = new AbortController();
  const ready = deferred<void>();
  const result = open(undefined, {
    signal: abort.signal,
    onOverview() {
      abort.abort();
      ready.resolve();
    },
  });
  await ready.promise;
  await setImmediate();
  expect(result.events).toEqual(['main']);
});

it('unwinds the current slice after a reentrant abort', async () => {
  const abort = new AbortController();
  const released = deferred<void>();
  const notify = vi.fn();
  function* steps() {
    try {
      abort.abort();
      yield;
      notify();
    } finally {
      released.resolve();
    }
  }
  runSteps(steps(), notify, notify, abort.signal);
  await released.promise;
  expect(notify).not.toHaveBeenCalled();
});

it('compares complete IDs even after many colliding probes', () => {
  // IDs differ only in high character bits, forcing one FNV bucket in both tables.
  const nodes = Array.from({ length: 40 }, (_, i) => ({
    id: 'key' + String.fromCharCode((i + 1) << 8),
    containerId: 'root',
  }));
  const edges = nodes.map(({ id }, i) => ({
    id,
    directed: true,
    source: { entityId: id },
    target: { entityId: nodes[nodes.length - i - 1]!.id },
  }));
  const graph = { containers: [{ id: 'root', parentId: null }], nodes, landmarks: [], edges };
  expect(layoutGraph(graph).scene.edges).toEqual(edges);
  expect(() => layoutGraph({ ...graph, nodes: [...nodes, nodes.at(-1)!] })).toThrow(/entity ID/);
  expect(() => layoutGraph({ ...graph, edges: [...edges, edges.at(-1)!] })).toThrow(/edge.id/);
});

it.each(['source', 'view', 'data', 'access', 'layout'])(
  'checks the %s key again when the final message arrives',
  async (field) => {
    const channel = new Channel();
    const result = open(channel.factory);
    channel.emit();
    const { first, last } = responses(await channel.sent.promise);
    channel.emit(first);
    await result.first;
    channel.emit({ ...last, version: { ...version, [field]: 'changed' } });
    channel.emit(last);
    expect(await result.done).toMatch(/Mismatched/);
    expect(result.events).toEqual(['worker', 'overview', 'failed']);
  },
);

it('closes the old channel before a new attempt with the same version', async () => {
  const previous = new Channel();
  const old = open(previous.factory);
  previous.emit();
  const prior = responses(await previous.sent.promise);
  old.transport.dispose();
  const channel = new Channel();
  const next = open(channel.factory);
  channel.emit();
  const current = responses(await channel.sent.promise);
  previous.emit(prior.first);
  previous.emit(prior.last);
  channel.emit(current.first);
  await next.first;
  channel.emit(prior.last);
  expect(await next.done).toMatch(/Mismatched/);
  expect(old.events).toEqual(['worker']);
  expect(next.events).toEqual(['worker', 'overview', 'failed']);
});

it('terminates without subscribing when reading a worker method cancels the run', () => {
  const channel = new Channel();
  const controller = new AbortController();
  const add = vi.spyOn(channel, 'addEventListener');
  const remove = channel.removeEventListener.bind(channel);
  Object.defineProperty(channel, 'removeEventListener', {
    get() {
      controller.abort();
      return remove;
    },
  });
  const job = open(channel.factory, { signal: controller.signal });
  expect(job.events).toEqual([]);
  expect(add).not.toHaveBeenCalled();
  expect(channel.terminate).toHaveBeenCalledOnce();
});

it('closes a worker cancelled inside the factory before sending data', () => {
  const channel = new Channel();
  const controller = new AbortController();
  const job = open(
    () => {
      controller.abort();
      return channel.factory();
    },
    { signal: controller.signal },
  );
  channel.emit();
  expect(job.events).toEqual([]);
  expect(channel.terminate).toHaveBeenCalledOnce();
});

it.each([1, 2, 3].flatMap((index) => [true, false].map((before) => ({ index, before }))))(
  'clears timer and listeners on reentrant abort at listener $index (before add: $before)',
  ({ index, before }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const controller = new AbortController();
    const channel = new Channel();
    const register = channel.addEventListener.bind(channel);
    let count = 0;
    const add = vi.spyOn(channel, 'addEventListener').mockImplementation((...args) => {
      if (++count === index && before) {
        controller.abort();
      }
      register(...args);
      if (count === index && !before) {
        controller.abort();
      }
    });
    const result = open(channel.factory, { signal: controller.signal });
    expect(result.events).toEqual([]);
    expect(add).toHaveBeenCalledTimes(index);
    for (const name of ['message', 'error', 'messageerror']) {
      expect(getEventListeners(channel, name)).toHaveLength(0);
    }
    expect(channel.terminate).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('keeps subscriptions private and releases them on completion', async () => {
  const controller = new AbortController();
  const add = vi.spyOn(controller.signal, 'addEventListener');
  const remove = vi.spyOn(controller.signal, 'removeEventListener');
  const result = open(undefined, { signal: controller.signal });
  expect(await result.done).toBe('ok');
  expect(add).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  controller.abort();
  expect(result.events).toEqual(['main', 'overview', 'complete']);
});

it('stops a queued final when the overview callback fails', async () => {
  const channel = new Channel();
  const result = open(channel.factory, {
    onOverview() {
      throw new Error('Rejected overview');
    },
  });
  channel.emit();
  const { first, last } = responses(await channel.sent.promise);
  channel.emit(first);
  channel.emit(last);
  expect(await result.done).toBe('Rejected overview');
  expect(result.events).toEqual(['worker', 'failed']);
  expect(channel.terminate).toHaveBeenCalledOnce();
});

it('captures the same declared channels before computing or posting a pack', async () => {
  const pack = Object.assign(structuredClone(Prisms), { debug: () => 'host only' });
  Object.defineProperty(pack.assemblies[0]!.variants[0]!, 'channels', { enumerable: false });
  const graph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [
      { id: 'a', containerId: 'root', heightEnvelope: 2, attributes: { metric: 0 } },
      { id: 'b', containerId: 'root', heightEnvelope: 1, attributes: { metric: 1 } },
    ],
    landmarks: [],
    edges: [],
  };
  const channel = new Channel();
  const options = { input: graph, worldPack: pack };
  const local = open(undefined, options);
  const remote = open(channel.factory, options);
  channel.emit();
  const { first, last } = responses(await channel.sent.promise);
  channel.emit(first);
  channel.emit(last);
  expect(await remote.done).toBe('ok');
  expect(await local.done).toBe('ok');
  expect(remote.events).toEqual(['worker', 'overview', 'complete']);
  expect(remote.results[0]).toMatchObject({ root: { peak: { id: 'b' } } });
  expect(remote.results).toEqual(local.results);
});

it.each(['missing', 'throwing', 'handshake'])(
  'releases an unusable worker and falls back once on %s startup behavior',
  async (kind) => {
    const channel = new Channel();
    if (kind === 'handshake') {
      const add = channel.addEventListener.bind(channel);
      vi.spyOn(channel, 'addEventListener').mockImplementation((...args) => {
        add(...args);
        channel.emit({});
        throw new Error('Already rejected');
      });
    } else {
      Object.defineProperty(channel, 'postMessage', {
        get() {
          if (kind === 'throwing') {
            throw new Error('Unavailable');
          }
          return undefined;
        },
      });
    }
    const job = open(channel.factory);
    expect(await job.done).toBe('ok');
    expect(job.events).toEqual(['main', 'overview', 'complete']);
    job.transport.dispose();
    expect(channel.terminate).toHaveBeenCalledOnce();
    expect(getEventListeners(channel, 'message')).toHaveLength(0);
  },
);

it.each(['release', 'abort'])(
  'detaches cancellation when the operation ends through %s',
  (kind) => {
    const host = new AbortController();
    const lifetime = new AbortController();
    const cancel = vi.fn();
    const subscription = listenForAbort(host.signal, cancel, lifetime.signal);
    if (kind === 'release') {
      subscription?.release();
    } else {
      lifetime.abort();
    }
    host.abort();
    expect(cancel).not.toHaveBeenCalled();
    expect(getEventListeners(lifetime.signal, 'abort')).toHaveLength(0);
    expect(getEventListeners(host.signal, 'abort')).toHaveLength(0);
  },
);

it('cancels a loading opening even if a host listener suppresses the abort event', () => {
  const host = new AbortController();
  host.signal.addEventListener('abort', (event) => event.stopImmediatePropagation(), {
    once: true,
  });
  const events: GraphState['stage'][] = [];
  const channel = new Channel();
  const receive = vi.fn();
  const opening = new Opening(
    { input, version, signal: host.signal, workerFactory: channel.factory },
    {
      pack: Prisms,
      prepare: vi.fn(),
      state: ({ stage }) => {
        events.push(stage);
        if (stage === 'loading') {
          host.abort();
        }
      },
      receive,
      discard: vi.fn(),
      mutate: (update) => update(),
    },
  );
  opening.start();
  channel.emit();
  expect(events).toEqual(['loading', 'cancelled']);
  expect(channel.terminate).toHaveBeenCalledOnce();
  expect(receive).not.toHaveBeenCalled();
  expect(getEventListeners(host.signal, 'abort')).toHaveLength(0);
  expect(getEventListeners(opening.work.signal, 'abort')).toHaveLength(0);
});

it('stops local work despite an earlier listener suppressing the abort event', async () => {
  const host = new AbortController();
  host.signal.addEventListener('abort', (event) => event.stopImmediatePropagation());
  const read = vi.fn(() => input);
  const result = open(undefined, {
    signal: host.signal,
    get input() {
      return read();
    },
    onStart: () => host.abort(),
  });
  await setImmediate();
  expect(read).not.toHaveBeenCalled();
  expect(result.events).toEqual([]);
});

it.each(['startup', 'sent'])('ignores channel events after host abort during %s', async (stage) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const host = new AbortController();
  const standalone = new Channel();
  const mounted = new Channel();
  host.signal.addEventListener('abort', () => {
    for (const channel of [standalone, mounted]) {
      channel.dispatchEvent(new Event('error'));
      channel.dispatchEvent(new Event('messageerror'));
    }
  });
  const job = open(standalone.factory, { signal: host.signal });
  const stages: string[] = [];
  const receive = vi.fn();
  const opening = new Opening(
    { input, version, signal: host.signal, workerFactory: mounted.factory },
    {
      pack: Prisms,
      prepare: vi.fn(),
      state: (state) => stages.push(state.stage),
      receive,
      discard: vi.fn(),
      mutate: (update) => update(),
    },
  );
  opening.start();
  if (stage === 'sent') {
    standalone.emit();
    mounted.emit();
    await Promise.all([standalone.sent.promise, mounted.sent.promise]);
  }
  const reason = new Error('Stopped by the host');
  host.abort(reason);
  await setImmediate();
  expect(host.signal.reason).toBe(reason);
  expect(job.events).toEqual(['worker']);
  expect(stages).toEqual(['loading', 'cancelled']);
  expect(receive).not.toHaveBeenCalled();
  expect(standalone.terminate).toHaveBeenCalledOnce();
  expect(mounted.terminate).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('calls the standalone worker factory without a receiver', () => {
  const channel = new Channel();
  const factory = vi.fn(channel.factory);
  const { transport } = open(factory);
  transport.dispose();
  expect(factory.mock.contexts).toStrictEqual([undefined]);
});

it('calls the opening worker factory and snapshot callback without a receiver', async () => {
  const channel = new Channel();
  const workerFactory = vi.fn(channel.factory);
  const onSnapshot = vi.fn();
  const opening = new Opening(
    { input, version, workerFactory, onSnapshot },
    {
      pack: Prisms,
      prepare: vi.fn(),
      state: vi.fn(),
      receive(delivery) {
        if (delivery.phase === 'complete') {
          opening.published(delivery)();
        }
      },
      discard: vi.fn(),
      mutate: (update) => update(),
    },
  );
  try {
    opening.start();
    expect(workerFactory.mock.contexts).toStrictEqual([undefined]);
    channel.emit();
    const { first, last } = responses(await channel.sent.promise);
    channel.emit(first);
    channel.emit(last);
    await vi.waitFor(() => expect(onSnapshot).toHaveBeenCalledOnce());
    expect(onSnapshot.mock.contexts).toStrictEqual([undefined]);
  } finally {
    opening.stop();
  }
});

it.each(['throw', 'rejection'])(
  'reports a snapshot callback %s without failing the published graph',
  async (failure) => {
    const state = vi.fn();
    const onSnapshot = vi.fn<() => unknown>(() => {
      if (failure === 'rejection') {
        return Promise.reject(new Error('Storage unavailable'));
      }
      throw new Error('Storage unavailable');
    });
    const opening = new Opening(
      { input, version, onSnapshot },
      {
        pack: Prisms,
        prepare: vi.fn(),
        state,
        receive(delivery) {
          if (delivery.phase === 'complete') {
            opening.published(delivery)();
          }
        },
        discard: vi.fn(),
        mutate: (update) => update(),
      },
    );
    try {
      opening.start();
      await vi.waitFor(() =>
        expect(state).toHaveBeenLastCalledWith(
          expect.objectContaining({ stage: 'ready', reason: 'Could not save graph snapshot' }),
        ),
      );
      expect(onSnapshot).toHaveBeenCalledOnce();
    } finally {
      opening.stop();
    }
  },
);

it('rejects a non-function workerFactory synchronously in createWorkerTransport', () => {
  expect(() => createWorkerTransport('bad' as never)).toThrow(RangeError);
  expect(() => createWorkerTransport('bad' as never)).toThrow('Invalid worker factory');
});

it('validates AbortSignalLike and reads signal/worldPack once in createWorkerTransport().run', () => {
  for (const badSignal of [null, { aborted: false, addEventListener() {} }]) {
    const errors: string[] = [];
    const transport = createWorkerTransport(() => {
      throw new Error('should not spawn worker');
    });
    transport.run({
      input,
      version,
      signal: badSignal as never,
      onStart: () => {},
      onOverview: () => {},
      onComplete: () => {},
      onError: (reason) => errors.push(reason),
    });
    expect(errors).toEqual(['Invalid graph abort signal']);
  }

  let signalReads = 0;
  let packReads = 0;
  const controller = new AbortController();
  controller.abort();
  const transport = createWorkerTransport(() => {
    throw new Error('should not spawn worker');
  });
  transport.run({
    input,
    version,
    get signal() {
      signalReads++;
      return controller.signal;
    },
    get worldPack() {
      packReads++;
      return Prisms;
    },
    onStart: () => {},
    onOverview: () => {},
    onComplete: () => {},
    onError: () => {},
  });
  expect(signalReads).toBe(1);
  expect(packReads).toBe(0);

  // Live non-aborted run reads both signal and worldPack exactly once.
  let liveSignalReads = 0;
  let livePackReads = 0;
  const liveController = new AbortController();
  const liveErrors: string[] = [];
  const liveTransport = createWorkerTransport(() => {
    throw new Error('use main thread');
  });
  let completed = false;
  liveTransport.run({
    input,
    version,
    get signal() {
      liveSignalReads++;
      return liveController.signal;
    },
    get worldPack() {
      livePackReads++;
      if (livePackReads > 1) {
        throw new Error('worldPack read twice');
      }
      return Prisms;
    },
    onStart: () => {},
    onOverview: () => {},
    onComplete: () => {
      completed = true;
    },
    onError: (reason) => liveErrors.push(reason),
  });
  expect(liveSignalReads).toBe(1);
  expect(livePackReads).toBe(1);
  liveController.abort();
  expect(liveErrors).toEqual([]);
  expect(completed).toBe(false);
});

it.each([
  { failure: 'add', cancel: 'none' },
  { failure: 'add', cancel: 'before' },
  { failure: 'add', cancel: 'after' },
  { failure: 'read', cancel: 'none' },
])(
  'cleans up when the host throws during registration ($failure, cancellation: $cancel)',
  ({ failure, cancel }) => {
    const lifetime = new AbortController();
    const listeners = new Set<() => void>();
    const abort = vi.fn();
    const observed: number[] = [];
    const signal = {
      get aborted() {
        if (failure === 'read' && listeners.size) {
          throw new Error('Registration failed');
        }
        return false;
      },
      addEventListener: vi.fn((_type: 'abort', listener: () => void) => {
        if (cancel === 'before') {
          lifetime.abort();
        }
        listeners.add(listener);
        if (cancel === 'after') {
          lifetime.abort();
          observed.push(listeners.size);
        }
        if (failure === 'add') {
          throw new Error('Registration failed');
        }
      }),
      removeEventListener: vi.fn((_type: 'abort', listener: () => void) => {
        listeners.delete(listener);
      }),
    };
    expect(() => listenForAbort(signal, abort, lifetime.signal)).toThrow('Registration failed');
    expect(abort).not.toHaveBeenCalled();
    expect(observed).toEqual(cancel === 'after' ? [0] : []);
    expect(signal.removeEventListener).toHaveBeenCalledTimes(cancel === 'none' ? 1 : 2);
    expect(signal.removeEventListener).toHaveBeenCalledWith(
      'abort',
      signal.addEventListener.mock.calls[0]![1],
    );
    expect(listeners.size).toBe(0);
    expect(getEventListeners(lifetime.signal, 'abort')).toHaveLength(0);
  },
);

it.each([1, 2])('stops when the host ends the lifetime on signal read %i', (at) => {
  const lifetime = new AbortController();
  let reads = 0;
  const signal = {
    get aborted() {
      if (++reads === at) {
        lifetime.abort();
      }
      return false;
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  const abort = vi.fn();
  expect(listenForAbort(signal, abort, lifetime.signal)).toBeUndefined();
  expect(signal.addEventListener).toHaveBeenCalledTimes(at - 1);
  expect(signal.removeEventListener).toHaveBeenCalledTimes(at - 1);
  expect(abort).not.toHaveBeenCalled();
});

it('catches a silent abort just before the adapter registers its listener', () => {
  const lifetime = new AbortController();
  const abort = vi.fn();
  const adapter = {
    aborted: false,
    addEventListener: vi.fn<(type: 'abort', listener: () => void) => void>(() => {
      adapter.aborted = true;
    }),
    removeEventListener: vi.fn(),
  };
  expect(listenForAbort(adapter, abort, lifetime.signal)).toBeUndefined();
  expect(abort).toHaveBeenCalledOnce();
  expect(adapter.removeEventListener).toHaveBeenCalledWith(
    'abort',
    adapter.addEventListener.mock.calls[0]![1],
  );
  expect(getEventListeners(lifetime.signal, 'abort')).toHaveLength(0);
});

it('keeps listenForAbort idempotent, resilient to throwing removeEventListener, and safe on sync abort', () => {
  const lifetime1 = new AbortController();
  let removals = 0;
  let onAbort: (() => void) | undefined;
  const throwingSignal = {
    aborted: false,
    addEventListener(_type: 'abort', listener: () => void) {
      onAbort = listener;
    },
    removeEventListener() {
      removals++;
      throw new Error('host remove failed');
    },
  };
  let abortCalls = 0;
  const bound = listenForAbort(throwingSignal, () => abortCalls++, lifetime1.signal);
  expect(bound).toBeDefined();
  expect(onAbort).toBeDefined();
  // Both explicit release and lifetime abort must be idempotent and never throw.
  expect(() => bound!.release()).not.toThrow();
  expect(() => bound!.release()).not.toThrow();
  expect(() => lifetime1.abort()).not.toThrow();
  expect(removals).toBe(1);
  // The host can still invoke its saved listener after a failed removal.
  onAbort!();
  expect(abortCalls).toBe(0);

  // Synchronous abort during dependent.addEventListener cleans up without returning a stale binding.
  const lifetime2 = new AbortController();
  let syncRemovals = 0;
  const syncSignal = {
    aborted: false,
    addEventListener(_type: 'abort', listener: () => void) {
      listener();
    },
    removeEventListener() {
      syncRemovals++;
    },
  };
  const syncBound = listenForAbort(syncSignal, () => lifetime2.abort(), lifetime2.signal);
  expect(syncBound).toBeUndefined();
  expect(lifetime2.signal.aborted).toBe(true);
  // The host can attach the listener on either side of the nested cancellation.
  expect(syncRemovals).toBe(2);
});

it('rejects container ports above MAX_VOLUME_EXTENT consistently before overview on worker and main paths', async () => {
  const badPortGraph = {
    containers: [
      {
        id: 'root',
        parentId: null,
        ports: [{ id: 'high', side: 'uMin' as const, u: 0, v: 0, z: 2 ** 32 + 1 }],
      },
    ],
    nodes: [{ id: 'n0', containerId: 'root' }],
    landmarks: [],
    edges: [],
  };
  expect(() => layoutGraph(badPortGraph)).toThrow(/Invalid coordinates or side of port/);

  const mainEvents: string[] = [];
  await new Promise<void>((resolve) => {
    const t = createWorkerTransport(() => {
      throw new Error('main fallback');
    });
    t.run({
      input: badPortGraph,
      version,
      onStart: () => mainEvents.push('start'),
      onOverview: () => mainEvents.push('overview'),
      onComplete: () => {
        mainEvents.push('complete');
        resolve();
      },
      onError: (reason) => {
        mainEvents.push('error:' + reason);
        resolve();
      },
    });
  });
  expect(mainEvents.some((e) => e === 'overview' || e === 'complete')).toBe(false);
  expect(mainEvents.some((e) => e.startsWith('error:'))).toBe(true);
});

it('rejects delivery.phase getter TOCTOU and strips internal wire fields from public OverviewDelivery', async () => {
  // 1. Live overview delivered via onOverview must not expose internal wire members or coverageChecksum.
  const okChannel = new Channel();
  const okRun = open(okChannel.factory);
  okChannel.emit();
  const okResp = responses(await okChannel.sent.promise);
  okChannel.emit(okResp.first);
  await okRun.first;
  const seenOverview = okRun.results[0] as unknown as Record<string, unknown>;
  expect(seenOverview).toBeDefined();
  expect('members' in seenOverview).toBe(false);
  expect('coverageChecksum' in seenOverview).toBe(false);
  okChannel.emit(okResp.last);
  expect(await okRun.done).toBe('ok');

  // Main-thread fallback also strips internal overview wire fields.
  const mainRun = open(() => {
    throw new Error('main');
  });
  await mainRun.first;
  const mainOverview = mainRun.results[0] as unknown as Record<string, unknown>;
  expect(mainOverview).toBeDefined();
  expect('members' in mainOverview).toBe(false);
  expect('coverageChecksum' in mainOverview).toBe(false);
  expect(await mainRun.done).toBe('ok');

  // 2. delivery.phase getter returning 'overview' to receive() and 'complete' to fromWire() fails with Unexpected layout response.
  const toctouChannel = new Channel();
  const toctouRun = open(toctouChannel.factory);
  toctouChannel.emit();
  const { last } = responses(await toctouChannel.sent.promise);
  let phaseReads = 0;
  const spoofedDelivery = { ...last.delivery };
  Object.defineProperty(spoofedDelivery, 'phase', {
    enumerable: true,
    get() {
      phaseReads++;
      return phaseReads === 1 ? 'overview' : 'complete';
    },
  });
  toctouChannel.emit({ ...last, delivery: spoofedDelivery });
  expect(await toctouRun.done).toMatch(/Unexpected layout response/);
  expect(phaseReads).toBe(2);
});

it.each(['version', 'layout'] as const)(
  'skips creating a worker when reading %s aborts the transport',
  (field) => {
    const factory = vi.fn(() => {
      throw new Error('should not spawn worker');
    });
    const onError = vi.fn();
    const transport = createWorkerTransport(factory);
    let layoutReads = 0;
    const request: Parameters<typeof transport.run>[0] = {
      input,
      get version() {
        if (field === 'version') {
          transport.dispose();
        }
        return version;
      },
      get layout() {
        layoutReads++;
        if (field === 'layout') {
          transport.dispose();
        }
        return {};
      },
      onStart: () => {},
      onOverview: () => {},
      onComplete: () => {},
      onError,
    };
    transport.run(request);
    expect(factory).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(layoutReads).toBe(field === 'version' ? 0 : 1);
  },
);
