import { getEventListeners } from 'node:events';
import { Prisms } from '../src/world/prisms.js';
import { Opening } from '../src/progressive/open.js';
import type { GraphState } from '../src/progressive/source.js';
import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { isAttachedArrayBuffer } from '../src/guards.js';
import { layoutGraph, packScene } from '../src/layout.js';
import { captureGraph } from '../src/layout/graph.js';
import { drain } from '../src/layout/steps.js';
import { listenForAbort } from '../src/progressive/abort.js';
import { produceGraph, type GraphDelivery } from '../src/progressive/delivery.js';
import { heightResolver } from '../src/progressive/heights.js';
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
  };
  Object.defineProperties(request, Object.getOwnPropertyDescriptors(overrides ?? {}));
  const transport = createWorkerTransport(factory);
  transport.run(request);
  return { events, results, transport, request, first: received.promise, done: done.promise };
}

function responses({ input, layout, worldPack, format, attempt, version }: Job) {
  const deliveries = [];
  for (const result of produceGraph(decodeInput(input, worldPack), layout, worldPack)) {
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
  expect(job.input.channels).toEqual({ stage: new Float64Array([1, NaN, NaN, NaN]) });
  expect(job.input.ports).toBeUndefined();
  expect(channel.detached).toHaveLength(transferList(job.input).length);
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

it('visits shared fragments once and includes buffers from distinct regions', () => {
  const shared = new Uint32Array(2);
  const extra = new Float32Array(3);
  const read = vi.fn(() => shared.subarray(1));
  const fragment = {
    ports: [Object.defineProperty({}, 'values', { enumerable: true, get: read })],
  };
  const buffers = transferList({
    fragments: [fragment],
    regions: [
      { fragment, data: shared },
      { fragment, data: extra },
    ],
  });
  expect(read).toHaveBeenCalledOnce();
  expect(buffers).toEqual([shared.buffer, extra.buffer]);
});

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
  expect(channel.detached).toHaveLength(transferList(job.input).length);
  expect(channel.detached.some(isAttachedArrayBuffer)).toBe(false);
  expect(job.input.names).toEqual(['test', 'exit', 'high']);
  expect(job.input.ports?.ids).toEqual(new Uint32Array([1, 1, 2]));
  expect(job.input.ports?.owners).toEqual(new Uint32Array([4, 7, 7]));
  const decoded = decodeInput(job.input, job.worldPack);
  expect(decoded.nodes[0]).not.toHaveProperty('ports');
  expect(decoded.landmarks[0]).not.toHaveProperty('ports');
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
  const decoded = decodeInput(job.input, job.worldPack);
  expect(decoded.nodes[0]!.ports).toEqual([top]);
  expect(decoded.landmarks[0]!.ports).toEqual([top]);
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

it('treats a detached channel alone as lost input after a failed post', async () => {
  const channel = new Channel();
  vi.spyOn(channel, 'postMessage').mockImplementation(({ input }) => {
    const column = input.channels.stage!;
    structuredClone(column, { transfer: [column.buffer] });
    throw new Error('Rejected');
  });
  const result = open(channel.factory);
  channel.emit();
  expect(await result.done).toMatch(/lost input/);
  expect(result.events).toEqual(['worker', 'failed']);
});

it.each(['main', 'fallback'])('attaches the captured edge table once on %s', async (path) => {
  const graph = drain(captureGraph(input, new AbortController().signal));
  const channel = new Channel();
  channel.failPost = 'before';
  const job = open(path === 'fallback' ? channel.factory : undefined, { input: graph });
  channel.emit();
  expect(await job.done).toBe('ok');
  const result = job.results[1];
  expect(result?.phase).toBe('complete');
  if (result?.phase === 'complete') {
    expect(result.snapshot.edges).toBe(graph.edges);
    expect(result.snapshot.edges).not.toBe(input.edges);
    expect(result.snapshot).toEqual(packScene(layoutGraph(input).scene));
  }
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

it.each([
  { snapshot: false, reason: 'Graph layout failed' },
  { snapshot: true, reason: 'Invalid graph delivery' },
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
        silhouette: heightResolver(Prisms),
        assertCurrent: vi.fn(),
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

it('skips the error message if checking the exception type cancels the run', () => {
  const host = new AbortController();
  const read = vi.fn();
  const cause = new Proxy<Error>(new Error(), {
    getPrototypeOf(target) {
      host.abort();
      return Reflect.getPrototypeOf(target);
    },
    get: read,
  });
  const result = open(undefined, {
    signal: host.signal,
    get version(): never {
      throw cause;
    },
  });
  expect(host.signal.aborted).toBe(true);
  expect(read).not.toHaveBeenCalled();
  expect(result.events).toEqual([]);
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
      silhouette: heightResolver(Prisms),
      assertCurrent: vi.fn(),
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

it.each(['startup', 'sent'])(
  'ignores channel events from an earlier abort listener during %s',
  async (stage) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const host = new AbortController();
    const standalone = new Channel();
    const mounted = new Channel();
    const read = vi.fn();
    host.signal.addEventListener('abort', () => {
      for (const channel of [standalone, mounted]) {
        channel.dispatchEvent(new Event('error'));
        channel.dispatchEvent(new Event('messageerror'));
        channel.emit({
          get format() {
            read();
            return PROTOCOL;
          },
        });
      }
    });
    const job = open(standalone.factory, { signal: host.signal });
    const stages: string[] = [];
    const receive = vi.fn();
    const opening = new Opening(
      { input, version, signal: host.signal, workerFactory: mounted.factory },
      {
        pack: Prisms,
        silhouette: heightResolver(Prisms),
        assertCurrent: vi.fn(),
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
    expect(read).not.toHaveBeenCalled();
    expect(receive).not.toHaveBeenCalled();
    expect(standalone.terminate).toHaveBeenCalledOnce();
    expect(mounted.terminate).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('rejects a handshake dispatched by an earlier host abort listener', async () => {
  const host = new AbortController();
  const channel = new Channel();
  const post = vi.spyOn(channel, 'postMessage');
  const stopped = deferred<void>();
  host.signal.addEventListener('abort', () => channel.emit());
  const job = open(channel.factory, {
    signal: host.signal,
    get input() {
      queueMicrotask(() => {
        host.abort();
        stopped.resolve();
      });
      return input;
    },
  });
  await stopped.promise;
  expect(channel.terminate).toHaveBeenCalledOnce();
  expect(post.mock.calls.length).toBe(0);
  expect(job.events).toEqual(['worker']);
});

it.each(['error', 'duplicate'])('cancels the queued send after a startup %s', async (failure) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const channel = new Channel();
  const job = open(channel.factory, {
    get input() {
      queueMicrotask(() => {
        channel.emit();
        if (failure === 'error') {
          channel.dispatchEvent(new Event('error'));
        } else {
          channel.emit();
        }
      });
      return input;
    },
  });
  expect(await job.done).toBe('ok');
  expect(channel.detached).toHaveLength(0);
  expect(channel.terminate).toHaveBeenCalledOnce();
  expect(job.events).toEqual(['worker', 'main', 'overview', 'complete']);
  expect(vi.getTimerCount()).toBe(0);
});

it('abandons a worker response when its echoed version cancels the operation', async () => {
  const channel = new Channel();
  const host = new AbortController();
  const job = open(channel.factory, { signal: host.signal });
  channel.emit();
  const { format, attempt } = await channel.sent.promise;
  const late = vi.fn();
  channel.emit({
    format,
    attempt,
    version: {
      ...version,
      get source() {
        host.abort();
        return version.source;
      },
      get view() {
        late();
        return version.view;
      },
    },
    get delivery() {
      late();
      return undefined;
    },
  });
  expect(channel.terminate).toHaveBeenCalledOnce();
  expect(late).not.toHaveBeenCalled();
  expect(job.events).toEqual(['worker']);
});

it.each([1, 2])('reads postMessage once and honors cancellation on access %i', async (at) => {
  const host = new AbortController();
  const channel = new Channel();
  const post = vi.spyOn(channel, 'postMessage');
  const read = vi.fn(() => {
    if (read.mock.calls.length === at) {
      host.abort();
    }
    return post;
  });
  Object.defineProperty(channel, 'postMessage', { get: read });
  const result = open(channel.factory, { signal: host.signal });
  channel.emit();
  if (at === 2) {
    const { first, last } = responses(await channel.sent.promise);
    channel.emit(first);
    channel.emit(last);
    expect(await result.done).toBe('ok');
  }
  expect(read).toHaveBeenCalledOnce();
  expect(post).toHaveBeenCalledTimes(at === 1 ? 0 : 1);
  expect(channel.terminate).toHaveBeenCalledOnce();
  expect(result.events).toEqual(at === 1 ? [] : ['worker', 'overview', 'complete']);
});

it.each(['signal', 'version', 'layout', 'worldPack'])('reports unreadable %s', async (key) => {
  const request = Object.defineProperty({}, key, {
    get() {
      throw new Error('Unreadable ' + key);
    },
  });
  const factory = vi.fn(new Channel().factory);
  const job = open(factory, request);
  expect(await job.done).toBe('Unreadable ' + key);
  expect(factory).not.toHaveBeenCalled();
});

it.each([
  'request.version',
  'version.source',
  'request.layout',
  'layout.origin',
  'origin.u',
  'request.worldPack',
  'pack.id',
  'color.0',
  'assemblies.0',
  'landmarks.first',
  'reference.assembly',
])('stops capturing the request on cancellation in %s', (stop) => {
  const host = new AbortController();
  const late: string[] = [];
  function watch<T extends object>(name: string, value: T): T {
    for (const [key, item] of Object.entries(value)) {
      const field = name + '.' + key;
      Object.defineProperty(value, key, {
        get(): unknown {
          if (host.signal.aborted) {
            late.push(field);
          }
          if (field === stop) {
            host.abort();
          }
          return item;
        },
      });
    }
    return value;
  }
  const pack = structuredClone(Prisms);
  watch('color', pack.palettes.dark.background);
  watch('assemblies', pack.assemblies);
  const landmarks = watch('landmarks', {
    first: watch('reference', { ...pack.node }),
    second: pack.node,
  });
  const factory = vi.fn(new Channel().factory);
  const job = open(
    factory,
    watch('request', {
      signal: host.signal,
      version: watch('version', { ...version }),
      layout: watch('layout', { origin: watch('origin', { u: 1, v: 2 }), gap: 3 }),
      worldPack: watch('pack', { ...pack, landmarks }),
    }),
  );
  expect(host.signal.aborted).toBe(true);
  expect(late).toEqual([]);
  expect(factory).not.toHaveBeenCalled();
  expect(job.events).toEqual([]);
});

function trackReads<T extends object>(value: T, reads: PropertyKey[]): T {
  return new Proxy(value, {
    get(target, key): unknown {
      reads.push(key);
      return Reflect.get(target, key);
    },
  });
}

it.each(['terminate', 'postMessage', 'addEventListener', 'removeEventListener'])(
  'only terminates the worker when the %s getter cancels startup',
  (field) => {
    const channel = new Channel();
    const host = new AbortController();
    const terminate = channel.terminate;
    const method = field === 'terminate' ? terminate : vi.fn();
    const reads: PropertyKey[] = [];
    const get = vi.fn(() => {
      host.abort();
      return trackReads(method, reads);
    });
    Object.defineProperty(channel, field, { get });
    const job = open(channel.factory, { signal: host.signal });
    expect(get).toHaveBeenCalledOnce();
    expect(reads).toEqual([]);
    expect(method).toHaveBeenCalledTimes(field === 'terminate' ? 1 : 0);
    expect(terminate).toHaveBeenCalledOnce();
    expect(terminate.mock.contexts[0]).toBe(channel);
    expect(job.events).toEqual([]);
  },
);

it('preserves host receivers and delivers only the public result to completion', async () => {
  const channel = new Channel();
  const reads: PropertyKey[] = [];
  for (const key of ['postMessage', 'addEventListener', 'removeEventListener'] as const) {
    Object.defineProperty(channel, key, { value: trackReads(Reflect.get(channel, key), reads) });
  }
  const done = deferred<void>();
  const start = vi.fn();
  const overview = vi.fn();
  const complete = vi.fn(() => done.resolve());
  const job = open(channel.factory, {
    onStart: trackReads(start, reads),
    onOverview: trackReads(overview, reads),
    onComplete: trackReads(complete, reads),
  });
  channel.emit();
  const { first, last } = responses(await channel.sent.promise);
  channel.emit(first);
  channel.emit(last);
  await done.promise;
  expect(reads).toEqual([]);
  for (const callback of [start, overview, complete]) {
    expect(callback.mock.contexts[0]).toBe(job.request);
  }
  expect(complete.mock.calls[0]).toHaveLength(1);
  expect(getEventListeners(channel, 'message')).toHaveLength(0);
});

it.each(['onStart', 'onOverview', 'onComplete', 'onError'])(
  'skips %s when its getter cancels the run',
  async (field) => {
    const host = new AbortController();
    const stopped = deferred<void>();
    const notify = vi.fn();
    const reads: PropertyKey[] = [];
    const request = Object.defineProperty(
      { signal: host.signal, version: field === 'onError' ? { ...version, view: '' } : version },
      field,
      {
        get() {
          host.abort();
          stopped.resolve();
          return trackReads(notify, reads);
        },
      },
    );
    const job = open(undefined, request);
    await stopped.promise;
    await setImmediate();
    expect(reads).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
    expect(job.events).not.toContain('complete');
    expect(job.events).not.toContain('failed');
  },
);

it('allows the error getter to dispose the transport and release its callback', () => {
  const transport = createWorkerTransport();
  const dispose = vi.spyOn(transport, 'dispose');
  const { proxy, revoke } = Proxy.revocable(vi.fn(), {});
  transport.run({
    input,
    version: { ...version, view: '' },
    onStart: vi.fn(),
    onOverview: vi.fn(),
    onComplete: vi.fn(),
    get onError() {
      transport.dispose();
      revoke();
      return proxy;
    },
  });
  expect(dispose).toHaveBeenCalledOnce();
});

it.each(['pack', 'landmarks', 'assemblies'])(
  'stops between checking the %s structure and reading its first record',
  (target) => {
    const host = new AbortController();
    const late: PropertyKey[] = [];
    function watch<T extends object>(row: T): T {
      return new Proxy(row, {
        getOwnPropertyDescriptor(source, key) {
          if (host.signal.aborted) {
            late.push(key);
          }
          host.abort();
          return Reflect.getOwnPropertyDescriptor(source, key);
        },
        get(source, key) {
          if (host.signal.aborted) {
            late.push(key);
          }
          if (key === 'length') {
            host.abort();
          }
          return Reflect.get(source, key);
        },
      });
    }
    const pack = structuredClone(Prisms);
    const landmarks = { first: pack.node, second: pack.node };
    const worldPack =
      target === 'pack'
        ? watch(pack)
        : {
            ...pack,
            landmarks: target === 'landmarks' ? watch(landmarks) : landmarks,
            assemblies: target === 'assemblies' ? watch(pack.assemblies) : pack.assemblies,
          };
    const factory = vi.fn(new Channel().factory);
    const job = open(factory, { worldPack, signal: host.signal });
    expect(host.signal.aborted).toBe(true);
    expect(late).toEqual([]);
    expect(factory).not.toHaveBeenCalled();
    expect(job.events).toEqual([]);
  },
);
