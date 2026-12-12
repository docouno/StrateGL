import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { isAttachedArrayBuffer } from '../src/guards.js';
import { layoutGraph, packScene } from '../src/layout.js';
import { produceGraph, type GraphDelivery } from '../src/progressive/delivery.js';
import { runSteps } from '../src/progressive/steps.js';
import { toWire } from '../src/progressive/wire.js';
import { createWorkerTransport, installLayoutWorker, type WorkerRun } from '../src/worker.js';
import { decodeInput } from '../src/worker/input.js';
import { PROTOCOL, transferList, type Job } from '../src/worker/protocol.js';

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
    ...overrides,
  };
  const transport = createWorkerTransport(factory);
  transport.run(request);
  return { events, results, transport, request, first: received.promise, done: done.promise };
}

function responses({ input, layout, worldPack, format, attempt, version }: Job) {
  const deliveries = [];
  for (const result of produceGraph(decodeInput(input), layout, worldPack)) {
    if (result) {
      const delivery = toWire(result);
      deliveries.push(
        structuredClone(
          { format, attempt, version, delivery },
          { transfer: transferList(delivery) },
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
  expect(job.input.edges.from).toEqual(new Uint32Array([0, 5]));
  expect(job.input.edges.to).toEqual(new Uint32Array([1, 3]));
  expect(job.input.edges.weights).toEqual(new Float64Array([3, 1]));
  expect(channel.detached.length).toBeGreaterThan(0);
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

it('deduplicates backing buffers across subarrays and sections', () => {
  const bytes = new Uint32Array(16);
  expect(
    transferList([bytes.subarray(0, 5), { index: bytes.buffer, data: bytes.subarray(5) }]),
  ).toEqual([bytes.buffer]);
});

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
      channel.emit({ type: 'ready', format: 'wrong' });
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
