import { afterEach, expect, it, vi } from 'vitest';
import { precomputedScene } from './precomputed.js';

function setup() {
  const descriptor = document.createElement('script');
  descriptor.type = 'application/json';
  descriptor.id = 'precomputed-root';
  descriptor.textContent = JSON.stringify({
    base: '/maps/one',
    root: { partId: 0, byteLength: 3 },
    limits: { maxBytes: 32, maxRecords: 20 },
  });
  document.head.append(descriptor);
  const fetch = vi.fn<typeof window.fetch>();
  vi.stubGlobal('fetch', fetch);
  const onAbort = vi.fn();
  return {
    fetch,
    source: precomputedScene(onAbort).scene.source,
    signal: new AbortController().signal,
    onAbort,
  };
}

afterEach(() => {
  document.getElementById('precomputed-root')?.remove();
  vi.unstubAllGlobals();
});

it('observes cancellation before fetch and stops observing settled requests', async () => {
  const { fetch, source, onAbort } = setup();
  const completed = new AbortController();
  fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await source.locate('a', completed.signal);
  completed.abort();
  expect(onAbort).not.toHaveBeenCalled();
  const pending = new AbortController();
  const seen: number[] = [];
  fetch.mockImplementation(
    () =>
      new Promise((_, reject) => {
        pending.signal.addEventListener('abort', () => {
          seen.push(onAbort.mock.calls.length);
          reject(new Error('Stopped'));
        });
      }),
  );
  const result = source.locate('b', pending.signal);
  pending.abort();
  expect(seen).toEqual([1]);
  await expect(result).rejects.toThrow('Stopped');
});

it('requests only the addressed resource and forwards the live signal', async () => {
  const { fetch, source, signal } = setup();
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockResolvedValueOnce(new Response('abc'));
  const child = { ...source.root, partId: 7 };
  expect(new Uint8Array(await source.loadPart(child, signal))).toEqual(
    new Uint8Array([97, 98, 99]),
  );
  expect(fetch).toHaveBeenLastCalledWith('/maps/one/7.bin', { signal, cache: 'no-store' });
});

it('reports a missing ID instead of parsing the preview server HTML shell', async () => {
  const { fetch, source, signal } = setup();
  fetch.mockImplementationOnce((_, options) => {
    const accept = new Headers(options?.headers).get('accept');
    return Promise.resolve(
      accept === 'application/json'
        ? new Response(null, { status: 404 })
        : new Response('<!doctype html>'),
    );
  });
  expect(await source.locate('a/b', signal)).toBeNull();
  expect(fetch).toHaveBeenLastCalledWith('/maps/one/location/a%2Fb.json', {
    headers: { Accept: 'application/json' },
    signal,
    cache: 'no-store',
  });
});

it.each([404, 503])('cancels unread HTTP %i bodies without masking the status', async (status) => {
  const { fetch, source, signal } = setup();
  const cancel = vi.fn(() => Promise.reject(new Error('Cancellation failed')));
  fetch.mockImplementation(() =>
    Promise.resolve(new Response(new ReadableStream({ cancel }), { status })),
  );

  const lookup = source.locate('a', signal);
  if (status === 404) {
    await expect(lookup).resolves.toBeNull();
  } else {
    await expect(lookup).rejects.toThrow('Map data unavailable (503)');
  }
  expect(cancel).toHaveBeenCalledOnce();
  await expect(source.loadPart(source.root, signal)).rejects.toThrow(
    'Map data unavailable (' + status + ')',
  );
  expect(cancel).toHaveBeenCalledTimes(2);
});

it('reports the original size error even if discarding the stream fails', async () => {
  const { fetch, source, signal } = setup();
  const cancel = vi.fn(() => Promise.reject(new Error('Cancellation failed')));
  function body() {
    return new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(4));
      },
      cancel,
    });
  }

  fetch.mockResolvedValueOnce(new Response(body(), { headers: { 'content-length': '4' } }));
  await expect(source.loadPart(source.root, signal)).rejects.toThrow('Invalid map response length');
  fetch.mockResolvedValueOnce(new Response(body()));
  await expect(source.loadPart(source.root, signal)).rejects.toThrow('Oversized map response');
  expect(cancel).toHaveBeenCalledTimes(2);
});

it.each([
  { length: '2', encoding: undefined },
  { length: '4', encoding: 'IDENTITY' },
  { length: '33', encoding: 'gzip' },
  { length: '3e0', encoding: 'gzip' },
])(
  'rejects a declared part length of $length before reading the body',
  async ({ length, encoding }) => {
    const { fetch, source, signal } = setup();
    const headers = new Headers({ 'content-length': length });
    if (encoding) {
      headers.set('content-encoding', encoding);
    }
    const pull = vi.fn(() => {
      throw new Error('Unexpected body read');
    });
    const cancel = vi.fn();
    const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
    fetch.mockResolvedValueOnce(new Response(body, { headers }));

    await expect(source.loadPart(source.root, signal)).rejects.toThrow(
      'Invalid map response length',
    );
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  },
);

it('distinguishes the wire length from the exact decoded part size', async () => {
  const { fetch, source, signal } = setup();
  for (const length of ['2', '32']) {
    const headers = { 'content-length': length, 'content-encoding': 'gzip' };
    fetch.mockResolvedValueOnce(new Response('abc', { headers }));
    expect((await source.loadPart(source.root, signal)).byteLength).toBe(3);
    fetch.mockResolvedValueOnce(new Response('ab', { headers }));
    await expect(source.loadPart(source.root, signal)).rejects.toThrow('Truncated map part');
  }
  fetch.mockResolvedValueOnce(new Response('null', { headers: { 'content-length': '4' } }));
  await expect(source.locate('a', signal)).resolves.toBeNull();
});

it('rejects oversize headers, decoded bodies and truncated parts', async () => {
  const { fetch, source, signal } = setup();
  const observe = vi.fn();
  vi.stubGlobal('__observeWorkbench', observe);
  fetch.mockResolvedValueOnce(new Response('abc', { headers: { 'content-length': '4' } }));
  await expect(source.loadPart(source.root, signal)).rejects.toThrow('Invalid map response length');
  fetch.mockResolvedValueOnce(new Response('abcd'));
  await expect(source.loadPart(source.root, signal)).rejects.toThrow('Oversized map response');
  fetch.mockResolvedValueOnce(new Response('ab'));
  await expect(source.loadPart(source.root, signal)).rejects.toThrow('Truncated map part');
  fetch.mockResolvedValueOnce(new Response(' '.repeat(30) + 'null'));
  await expect(source.locate('a', signal)).rejects.toThrow('Oversized map response');
  expect(observe).not.toHaveBeenCalled();

  const retry = new AbortController().signal;
  fetch.mockResolvedValueOnce(new Response('abc'));
  await source.loadPart(source.root, retry);
  expect(observe).toHaveBeenCalledExactlyOnceWith({ type: 'part', signal: retry });
});

const version = { source: 'source', view: 'v', access: 'a', layout: 'l', data: 'd' };
const limits = { maxBytes: 32, maxRecords: 20 };
const edge = { kind: 'edge', edgeId: '.', version, limits } as const;
const adjacent = { kind: 'adjacent', entityId: '..', cursor: null, version, limits } as const;

it('rejects compressed JSON over the negotiated limit before pulling the body', async () => {
  const { fetch, source, signal } = setup();
  const pull = vi.fn(() => {
    throw new Error('Unexpected body read');
  });
  const cancel = vi.fn();
  const headers = { 'content-encoding': 'gzip', 'content-length': '32' };
  const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
  fetch.mockResolvedValueOnce(new Response(body, { headers }));
  await expect(
    source.loadEntityEdges({ ...edge, limits: { ...limits, maxBytes: 31 } }, signal),
  ).rejects.toThrow('Invalid map response length');
  expect(pull).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledOnce();
  fetch.mockResolvedValueOnce(new Response('{}', { headers }));
  await expect(source.loadEntityEdges(edge, signal)).resolves.toEqual({});
});

it('separates direct, initial and continuation paths and limits 404 to authoritative misses', async () => {
  const { fetch, source, signal } = setup();
  fetch.mockImplementation(() => Promise.resolve(new Response(null, { status: 404 })));
  await expect(source.loadEntityEdges(edge, signal)).resolves.toEqual({
    kind: 'edge',
    edgeId: '.',
    version,
    status: 'missing',
  });
  await expect(source.loadEntityEdges(adjacent, signal)).resolves.toEqual({
    kind: 'adjacent',
    entityId: '..',
    cursor: null,
    version,
    status: 'page',
    edges: [],
    complete: true,
    nextCursor: null,
  });
  await expect(source.loadEntityEdges({ ...adjacent, cursor: 'a/b' }, signal)).rejects.toThrow(
    'continuation',
  );
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/maps/one/edges/by-id/..json',
    '/maps/one/edges/adjacent/e_../first.json',
    '/maps/one/edges/adjacent/e_../c_a%2Fb.json',
  ]);
  for (const [, init] of fetch.mock.calls) {
    expect(init?.signal).toBe(signal);
  }
});

it('bounds decoded bodies, rejects truncated JSON, transport errors and late successes', async () => {
  const { fetch, source, signal } = setup();
  for (const [body, message] of [
    [new Response('{}', { headers: { 'content-length': '3' } }), 'Truncated'],
    [new Response('{}', { headers: { 'content-length': '1' } }), 'Oversized'],
    [new Response(' '.repeat(31) + '{}', { headers: { 'content-encoding': 'gzip' } }), 'Oversized'],
    [new Response('{}', { status: 206 }), 'unavailable'],
    [new Response(null, { status: 503 }), 'unavailable'],
    [new Response('{'), 'JSON'],
  ] as const) {
    fetch.mockResolvedValueOnce(body);
    await expect(source.loadEntityEdges(edge, signal)).rejects.toThrow(message);
  }
  fetch.mockRejectedValueOnce(new Error('offline'));
  await expect(source.loadEntityEdges(adjacent, signal)).rejects.toThrow('offline');
  const controller = new AbortController();
  fetch.mockResolvedValueOnce(new Response('{}'));
  const late = source.loadEntityEdges(edge, controller.signal);
  controller.abort();
  await expect(late).rejects.toHaveProperty('name', 'AbortError');
});
