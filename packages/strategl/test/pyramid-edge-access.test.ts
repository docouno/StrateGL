import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import {
  buildLayoutPyramid,
  openPyramidPart,
  type PyramidEdgeQuery,
  type PyramidEdgeReply,
  type PyramidVersion,
} from '../src/layout.js';
import { createPyramidCache } from '../src/runtime/pyramid-cache.js';
import { createPyramidNavigation } from '../src/runtime/pyramid-navigation.js';
import {
  captureSource,
  type PyramidEdgeRequest,
  type PyramidEdgeResult,
  type PyramidNavigation,
} from '../src/runtime/pyramid-source.js';
import { summaryGraph } from './summary-fixture.js';

const limits = { maxBytes: 16_384, maxRecords: 32_768 };
const version = { source: 's', view: 'v', data: '1', access: 'a', layout: 'l' };
const edge = {
  id: 'e',
  directed: true,
  source: { entityId: 'n1', terminal: 0 },
  target: { entityId: 'n13', terminal: 2 },
};
const key = { kind: 'edge', edgeId: 'e' } as const;
const first = { kind: 'adjacent', entityId: 'n1' } as const;
const found = { ...key, status: 'found', edge, version } as const;
const page = {
  ...first,
  version,
  cursor: null,
  status: 'page',
  complete: false,
  edges: [edge],
  nextCursor: 'next',
} as const;
const cancelled = { status: 'cancelled' };

function open(edition: PyramidVersion = version) {
  let bytes!: ArrayBuffer;
  const ref = buildLayoutPyramid(summaryGraph(), { version: edition, limits }, (_, packet) => {
    bytes = packet;
  });
  const root = openPyramidPart(bytes, { kind: 'root', ref }, limits);
  const reads: {
    query: PyramidEdgeQuery;
    signal: AbortSignal;
    resolve(reply: PyramidEdgeReply): void;
    reject(error: unknown): void;
  }[] = [];
  const locate = vi.fn(() => Promise.resolve(null));
  const source = captureSource({
    limits,
    cache: limits,
    source: {
      root: ref,
      locate,
      loadPart: vi.fn(),
      loadEntityEdges(query, signal) {
        expect(
          Object.isFrozen(query) && Object.isFrozen(query.limits) && Object.isFrozen(query.version),
        ).toBe(true);
        return new Promise((resolve, reject) => reads.push({ query, signal, resolve, reject }));
      },
    },
  });
  const hooks = { changed: vi.fn(), error: vi.fn(), evict: vi.fn() };
  const cache = createPyramidCache(source, root, hooks);
  const selectEdge = vi.fn();
  const live = vi.fn(() => true);
  const nav = createPyramidNavigation(cache, {
    available: () => true,
    live,
    selectEdge,
    begin: vi.fn(),
    focus: vi.fn(),
    publishing: () => false,
    afterAccessibility: (fn) => fn(),
    invalidate: vi.fn(),
  });
  const map = nav.installation;
  return { nav, map, reads, cache, hooks, selectEdge, live, locate };
}

async function start(map: PyramidNavigation, reads: ReturnType<typeof open>['reads']) {
  const request = map.loadEntityEdges(first);
  reads.at(-1)!.resolve(page);
  const result = await request;
  if (result.status !== 'page' || result.complete) {
    throw new Error('Expected partial page');
  }
  return result;
}

it('reads without touching detail state, and accepts only its own immutable snapshots', async () => {
  const { map, reads, cache, selectEdge, hooks, locate, nav } = open();
  const initial = cache.detail();
  expect(reads).toHaveLength(0);
  const { edges, continuation } = await start(map, reads);
  expect(reads[0]!.query).toEqual({ ...first, cursor: null, version, limits });
  expect(Object.isFrozen(continuation)).toBe(true);
  expect(Reflect.ownKeys(continuation)).toEqual([]);
  expect(selectEdge).not.toHaveBeenCalled();
  expect(() => map.setEdgeHighlight(edge)).toThrow(RangeError);
  const accepted = edges[0]!;
  expect(() => map.setEdgeHighlight({ ...accepted })).toThrow(RangeError);
  map.setEdgeHighlight(accepted);
  expect(selectEdge).toHaveBeenCalledExactlyOnceWith(accepted);
  for (let i = 0; i < 2; i++) {
    const result = map.loadEntityEdges({ kind: 'continue', continuation });
    expect(reads.at(-1)!.query).toEqual({ ...first, cursor: 'next', version, limits });
    reads.at(-1)!.resolve({
      ...page,
      cursor: 'next',
      complete: true,
      nextCursor: null,
      edges: [{ ...edge, id: 'other' }],
    });
    expect(await result).toEqual({
      status: 'page',
      complete: true,
      continuation: null,
      edges: [{ ...edge, id: 'other' }],
    });
  }
  expect(cache.detail()).toEqual(initial);
  expect(hooks.changed).not.toHaveBeenCalled();
  expect(hooks.error).not.toHaveBeenCalled();
  expect(reads.every((r) => !r.signal.aborted)).toBe(true);
  expect(locate).not.toHaveBeenCalled();
  const hint = vi.spyOn(cache, 'resolve').mockResolvedValue('missing');
  await map.reveal(accepted.target);
  expect(hint).toHaveBeenCalledWith(
    'n13',
    { id: 'n13', terminal: 2, version },
    expect.any(AbortSignal),
  );
  await expect(map.reveal({ ...accepted.target })).rejects.toThrow(TypeError);
  const invalidHint = new Proxy(
    { id: 'n13', terminal: 2, version },
    { ownKeys: () => ['id', 'terminal', Symbol()] },
  );
  await expect(map.reveal(invalidHint)).rejects.toThrow(TypeError);
  await expect(map.reveal('x', new Proxy({}, { ownKeys: () => ['signal'] }))).rejects.toThrow(
    TypeError,
  );
  await expect(map.reveal('x', { location: undefined } as never)).rejects.toThrow(TypeError);
  await expect(
    map.reveal('x', Object.create({ signal: new AbortController().signal }) as object),
  ).rejects.toThrow(TypeError);
  expect(hint).toHaveBeenCalledOnce();
  nav.revoke();
  nav.abort();
});

it('rejects invalid requests and skips pre-aborted or copied handles without superseding work', async () => {
  const { map, reads } = open();
  const { continuation } = await start(map, reads);
  const pending = map.loadEntityEdges(key);
  for (const invalid of [
    null,
    1,
    [],
    {},
    { kind: 'other' },
    { ...key, id: 'extra' },
    { ...key, edgeId: '' },
    { ...first, entityId: null },
    { kind: 'continue', continuation: null },
    { kind: 'continue', continuation: 'next' },
    { ...key, [Symbol()]: true },
    Object.create(key) as object,
  ]) {
    const error: unknown = await map
      .loadEntityEdges(invalid as PyramidEdgeRequest)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).stack).toBe(String(error));
  }
  for (const options of [
    null,
    [],
    { signal: {} },
    { cursor: 1 },
    new Proxy({ signal: AbortSignal.abort() }, { ownKeys: () => [] }),
    Object.create({ signal: null }) as object,
  ]) {
    await expect(map.loadEntityEdges(key, options as never)).rejects.toThrow(TypeError);
  }
  expect(
    await map.loadEntityEdges({ kind: 'continue', continuation: { ...continuation } }),
  ).toEqual(cancelled);
  expect(await map.loadEntityEdges(first, { signal: AbortSignal.abort() })).toEqual(cancelled);
  expect(reads).toHaveLength(2);
  expect(reads[1]!.signal.aborted).toBe(false);
  reads[1]!.resolve(found);
  expect(await pending).toEqual({ status: 'found', edge });
});

it.each(['source', 'view', 'data', 'access', 'layout', 'identical'])(
  'isolates retained commands after %s replacement',
  async (axis) => {
    const { map, nav, reads, selectEdge } = open();
    const { continuation, edges } = await start(map, reads);
    const command = map.loadEntityEdges(key);
    nav.revoke();
    expect(await command).toEqual(cancelled);
    expect(await map.loadEntityEdges(null as never)).toEqual(cancelled);
    expect(await map.reveal('')).toBe('cancelled');
    map.setEdgeHighlight(edges[0]!);
    expect(selectEdge).not.toHaveBeenCalled();
    expect(reads[1]!.signal.aborted).toBe(false);
    nav.abort();
    expect(reads[1]!.signal.aborted).toBe(true);
    reads[1]!.resolve(found);
    const next = open(axis === 'identical' ? version : { ...version, [axis]: 'other' });
    expect(await next.map.loadEntityEdges({ kind: 'continue', continuation })).toEqual(cancelled);
    expect(() => next.map.setEdgeHighlight(edges[0]!)).toThrow(RangeError);
    await expect(next.map.reveal(edges[0]!.target)).rejects.toThrow(TypeError);
    expect(next.reads).toHaveLength(0);
  },
);

it.each([key, first])(
  'detaches cancelled $kind replies, including a retry of the same request',
  async (input) => {
    const { map, reads, hooks, nav } = open();
    const signal = new AbortController();
    const a = map.loadEntityEdges(input, { signal: signal.signal });
    signal.abort();
    expect(await a).toEqual(cancelled);
    const b = map.loadEntityEdges(input);
    const c = map.loadEntityEdges(input);
    nav.cancel();
    expect(await b).toEqual(cancelled);
    reads[2]!.resolve(input.kind === 'edge' ? found : page);
    expect((await c).status).toBe(input.kind === 'edge' ? 'found' : 'page');
    reads[1]!.reject(new Error('late'));
    reads[0]!.resolve(input.kind === 'edge' ? found : page);
    await setImmediate();
    expect(reads.map((r) => r.signal.aborted)).toEqual([true, true, false]);
    expect(hooks.error).not.toHaveBeenCalled();
  },
);

it('returns isolated diagnostics and preserves the map on rejection or a bad reply', async () => {
  const { map, cache, hooks, reads } = open();
  const before = cache.detail();
  const malformed = new Proxy(edge, { ownKeys: () => ['id', 'source', 'target', Symbol()] });
  for (const replyEdge of [null, { ...edge, id: 'wrong' }, malformed]) {
    const result = map.loadEntityEdges(key);
    const read = reads.at(-1)!;
    if (!replyEdge) {
      read.reject(Object.assign(new Error('offline'), { payload: map }));
    } else {
      read.resolve({ ...found, edge: replyEdge });
    }
    const reply = await result;
    if (reply.status !== 'error') {
      throw new Error('Unexpected outcome');
    }
    expect(reply.error.stack).toBe(reply.error.toString());
    expect(reply.error).not.toHaveProperty('payload');
    expect(read.signal.aborted).toBe(false);
  }
  expect(cache.detail()).toEqual(before);
  expect(hooks.error).not.toHaveBeenCalled();
  expect(hooks.changed).not.toHaveBeenCalled();
});

it('drains both cancellation callbacks during reentrant disposal and never starts the replacement', async () => {
  const { map, nav, reads } = open();
  const order: string[] = [];
  const a = map.loadEntityEdges(first, {
    signal: {
      aborted: false,
      addEventListener() {},
      removeEventListener() {
        order.push('remove');
        nav.revoke();
        nav.abort();
        order.push('removed');
      },
    },
  });
  reads[0]!.signal.addEventListener('abort', () => order.push('abort'));
  expect(await map.loadEntityEdges(key)).toEqual(cancelled);
  expect(await a).toEqual(cancelled);
  expect(order).toEqual(['remove', 'abort', 'removed']);
  expect(reads).toHaveLength(1);
});

it('lets a newer read win from an argument getter, abort or local budget refusal', async () => {
  const { map, reads } = open();
  const large = { ...key, edgeId: 'x'.repeat(limits.maxBytes) };
  let inner!: Promise<PyramidEdgeResult>;
  const outer = map.loadEntityEdges({
    kind: 'edge',
    get edgeId() {
      inner = map.loadEntityEdges(first);
      return 'e';
    },
  });
  expect(await outer).toEqual(cancelled);
  const previous = inner;
  reads[0]!.signal.addEventListener('abort', () => {
    inner = map.loadEntityEdges(key);
  });
  expect(await map.loadEntityEdges(large)).toEqual(cancelled);
  expect(await previous).toEqual(cancelled);
  expect(reads).toHaveLength(2);
  expect(await map.loadEntityEdges(large)).toEqual({ status: 'budget' });
  expect(await inner).toEqual(cancelled);
  expect(reads).toHaveLength(2);
  expect(reads[1]!.signal.aborted).toBe(true);
});

it('honors an external cancellation fired by the outgoing supplier before local budget refusal', async () => {
  const { map, reads } = open();
  const controller = new AbortController();
  const original = map.loadEntityEdges(first);
  reads[0]!.signal.addEventListener('abort', () => controller.abort());
  const oversized = { ...key, edgeId: 'x'.repeat(limits.maxBytes) };
  expect(await map.loadEntityEdges(oversized, { signal: controller.signal })).toEqual(cancelled);
  expect(await original).toEqual(cancelled);
  expect(reads).toHaveLength(1);
});

it('isolates a signal that fails after superseding a read, even at the header limit', async () => {
  const { map, reads } = open();
  const original = map.loadEntityEdges(first);
  let broken = false;
  reads[0]!.signal.addEventListener('abort', () => {
    broken = true;
  });
  const oversized = { ...key, edgeId: 'x'.repeat(limits.maxBytes) };
  const result = await map.loadEntityEdges(oversized, {
    signal: {
      get aborted() {
        if (broken) {
          throw Object.assign(new Error('signal expired'), { payload: map });
        }
        return false;
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });
  expect(await original).toEqual(cancelled);
  expect(reads).toHaveLength(1);
  expect(result.status).toBe('error');
  if (result.status === 'error') {
    expect(result.error.message).toBe('signal expired');
    expect(result.error.stack).toBe(result.error.toString());
    expect(result.error).not.toHaveProperty('payload');
  }
});
