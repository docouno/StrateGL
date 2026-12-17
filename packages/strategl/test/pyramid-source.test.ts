import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { buildLayoutPyramid, type PyramidSource } from '../src/layout.js';
import { captureSource, requestRoot, sourceError } from '../src/runtime/pyramid-source.js';
import { summaryGraph } from './summary-fixture.js';

it('captures the exact version, method and limits before notifying the outgoing host', async () => {
  const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
  const version = { source: 's', view: 'v', data: '1', layout: 'l', access: 'a' };
  let bytes!: ArrayBuffer;
  const root = buildLayoutPyramid(summaryGraph(), { version, limits }, (_, part) => {
    bytes = part;
  });
  const control = new AbortController();
  const source: PyramidSource = {
    root: { ...root, version },
    loadEntityEdges: vi.fn(),
    locate: () => Promise.resolve(null),
    loadPart(ref, signal) {
      expect(this).toBe(source);
      expect(signal).toBe(control.signal);
      expect(ref).toEqual(root);
      expect(Object.isFrozen(ref.version)).toBe(true);
      return Promise.resolve(bytes);
    },
  };
  const request = captureSource({ limits, source, cache: limits });
  source.loadPart = () => Promise.reject(new Error('New operation'));
  version.data = '2';
  limits.maxBytes = 1;
  await new Promise<void>((resolve, reject) => {
    requestRoot(request, control.signal, {
      install(part) {
        expect(part.ref).toEqual(root);
        resolve();
      },
      fail: reject,
    });
  });
  expect(bytes.byteLength).toBe(0);
});

it('does not consume a late response from a supplier that ignored cancellation', async () => {
  const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
  const version = { source: 's', view: 'v', data: '1', layout: 'l', access: 'a' };
  let bytes!: ArrayBuffer;
  const root = buildLayoutPyramid(summaryGraph(), { version, limits }, (_, part) => {
    bytes = part;
  });
  const control = new AbortController();
  const loadPart = vi.fn(() => Promise.resolve(bytes));
  const result = { install: vi.fn(), fail: vi.fn() };
  const request = captureSource({
    source: { root, loadPart, loadEntityEdges: vi.fn(), locate: () => Promise.resolve(null) },
    limits,
    cache: limits,
  });
  requestRoot(request, control.signal, result);
  control.abort();
  requestRoot(request, control.signal, result);
  await setImmediate();
  expect(loadPart).toHaveBeenCalledTimes(1);
  expect(result.install).not.toHaveBeenCalled();
  expect(result.fail).not.toHaveBeenCalled();
  expect(bytes.byteLength).toBe(root.byteLength);
});

it('reads each supplier getter once and keeps its receiver', async () => {
  const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
  const version = { source: 's', view: 'v', data: '1', layout: 'l', access: 'a' };
  const root = buildLayoutPyramid(summaryGraph(), { version, limits }, () => {});
  let reads = 0;
  let lookups = 0;
  let edges = 0;
  const source: PyramidSource = {
    root,
    get loadEntityEdges() {
      edges++;
      return function (this: PyramidSource) {
        expect(this).toBe(source);
        return Promise.resolve({ kind: 'edge', version, edgeId: 'x', status: 'missing' } as const);
      };
    },
    get locate() {
      lookups++;
      return function (this: PyramidSource) {
        expect(this).toBe(source);
        return Promise.resolve(null);
      };
    },
    get loadPart() {
      reads++;
      return function (this: PyramidSource) {
        expect(this).toBe(source);
        return Promise.resolve(new ArrayBuffer(0));
      };
    },
  };
  const request = captureSource({ limits, source, cache: limits });
  await request.read(root, new AbortController().signal);
  await request.locate('A', new AbortController().signal);
  expect(reads).toBe(1);
  await request.loadEntityEdges(
    { kind: 'edge', version, edgeId: 'x', limits },
    new AbortController().signal,
  );
  expect(lookups).toBe(1);
  expect(edges).toBe(1);
});

it.each(['maxBytes', 'maxRecords'] as const)(
  'checks the root and its descriptor against cache.%s before reading',
  (axis) => {
    const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
    const version = { source: 's', view: 'v', data: '1', layout: 'l', access: 'a' };
    const root = buildLayoutPyramid(summaryGraph(), { version, limits }, () => {});
    const loadPart = vi.fn(() => Promise.reject(new Error('Unexpected root read')));
    const source = {
      root,
      loadPart,
      loadEntityEdges: vi.fn(),
      locate: () => Promise.resolve(null),
    };
    const cache = { maxBytes: root.byteLength + 42, maxRecords: root.recordCount + 6 };
    const captured = captureSource({ limits, cache, source });
    expect(captured.cache).toEqual(cache);
    cache[axis]--;
    expect(() => captureSource({ limits, cache, source })).toThrow(axis);
    expect(captured.cache[axis]).toBe(cache[axis] + 1);
    expect(loadPart).not.toHaveBeenCalled();
  },
);

it('publishes a standalone diagnostic without supplier data or a lazy stack', () => {
  const error = Object.assign(new Error('Invalid source'), { payload: new ArrayBuffer(16) });
  const result = sourceError(error);
  expect(result).not.toBe(error);
  expect(result.message).toBe(error.message);
  expect(result).not.toHaveProperty('payload');
  expect(result.stack).toBe(result.toString());
  expect(sourceError(Object.create(null)).message).toBe('Pyramid source failed');
  expect(sourceError(undefined).message).toBe('Pyramid source failed');
});
