import { getEventListeners } from 'node:events';
import { Prisms } from '../src/world/prisms.js';
import { Opening } from '../src/progressive/open.js';
import type { GraphState } from '../src/progressive/source.js';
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

it.each(['main', 'worker'])('captures input fields once on %s', async (path) => {
  const channel = new Channel();
  const names = { table: 0, id: 0, port: 0 };
  class First {
    get id() {
      names.id++;
      return 'a';
    }
    get containerId() {
      return 'leaf';
    }
    readonly heightEnvelope = 3;
    readonly attributes = Object.defineProperty({}, 'metric', { value: 1 });
  }
  const nodes = [new First(), input.nodes[1], input.nodes[2]];
  const graph = {
    ...input,
    get nodes() {
      names.table++;
      return nodes;
    },
    edges: [
      input.edges[0],
      {
        ...input.edges[1],
        target: {
          entityId: 'd',
          get portId() {
            names.port++;
            return 'entry';
          },
        },
      },
    ],
  };
  const result = open(path === 'worker' ? channel.factory : undefined, { input: graph });
  if (path === 'worker') {
    channel.emit();
    const { first, last } = responses(await channel.sent.promise);
    channel.emit(first);
    channel.emit(last);
  }
  expect(await result.done).toBe('ok');
  expect(names).toEqual({ table: 1, id: 1, port: 1 });
  expect(result.results[1]).toMatchObject({ snapshot: packScene(layoutGraph(graph).scene) });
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

it.each(['nodes', 'edges', 'ports'])(
  'stops reading %s at the row that aborts the run',
  async (key) => {
    const controller = new AbortController();
    const stopped = deferred<void>();
    const channel = new Channel();
    let reads = 0;
    function rows<T extends object>(row: T) {
      return Array.from({ length: 5000 }, (_, i) => ({
        ...row,
        get id() {
          reads++;
          if (i === 0) {
            controller.abort();
            stopped.resolve();
          }
          return 'row' + i;
        },
      }));
    }
    const graph = {
      ...input,
      nodes: key === 'nodes' ? rows(input.nodes[0]) : input.nodes,
      edges: key === 'edges' ? rows(input.edges[0]) : input.edges,
      landmarks:
        key === 'ports'
          ? [{ ...input.landmarks[0], ports: rows(input.landmarks[0].ports[0]) }]
          : input.landmarks,
    };
    const result = open(channel.factory, { input: graph, signal: controller.signal });
    channel.emit();
    await stopped.promise;
    await setImmediate();
    expect(reads).toBe(1);
    expect(result.events).toEqual(['worker']);
    expect(channel.terminate).toHaveBeenCalledOnce();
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

it('finishes after an external signal fails to remove its listener', async () => {
  const controller = new AbortController();
  const remove = vi.spyOn(controller.signal, 'removeEventListener').mockImplementation(() => {
    throw new Error('Unsubscribe failed');
  });
  const result = open(undefined, { signal: controller.signal });
  expect(await result.done).toBe('ok');
  expect(remove).toHaveBeenCalledOnce();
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

it('stops when the host aborts before the listener is attached', () => {
  const host = new AbortController();
  const add = host.signal.addEventListener.bind(host.signal);
  vi.spyOn(host.signal, 'addEventListener').mockImplementation((...args) => {
    host.abort();
    add(...args);
  });
  const factory = vi.fn(new Channel().factory);
  const result = open(factory, { signal: host.signal });
  expect(factory).not.toHaveBeenCalled();
  expect(result.events).toEqual([]);
  expect(getEventListeners(host.signal, 'abort')).toHaveLength(0);
});

it.each(['stop', 'abort', 'throw'])(
  'does not launch or leak an opening interrupted during signal registration (%s)',
  (kind) => {
    const host = new AbortController();
    const events: GraphState[] = [];
    const workerFactory = vi.fn(new Channel().factory);
    const opening = new Opening(
      { input, signal: host.signal },
      { input, version, signal: host.signal, workerFactory },
      Prisms,
      (event) => events.push(event),
      vi.fn(),
      vi.fn(),
      vi.fn(),
    );
    const add = host.signal.addEventListener.bind(host.signal);
    if (kind === 'throw') {
      Object.defineProperty(host.signal, 'aborted', {
        get() {
          throw new Error('Unreadable signal');
        },
      });
    } else {
      vi.spyOn(host.signal, 'addEventListener').mockImplementation((...args) => {
        if (kind === 'stop') {
          opening.stop();
        } else {
          host.abort();
        }
        add(...args);
      });
    }
    opening.start();
    expect(workerFactory).not.toHaveBeenCalled();
    expect(opening.work.signal.aborted).toBe(true);
    expect(getEventListeners(host.signal, 'abort')).toHaveLength(0);
    expect(events.map((event) => event.stage)).toEqual(
      kind === 'stop' ? [] : [kind === 'throw' ? 'failed' : 'cancelled'],
    );
  },
);
