import { expect, it, vi } from 'vitest';
import { buildLayoutPyramid, type PyramidSource } from '../src/layout.js';
import { captureSource, requestRoot } from '../src/runtime/pyramid-source.js';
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
    loadChildren(ref, signal) {
      expect(this).toBe(source);
      expect(signal).toBe(control.signal);
      expect(ref).toEqual(root);
      expect(Object.isFrozen(ref.version)).toBe(true);
      return Promise.resolve(bytes);
    },
  };
  const request = captureSource({ limits, source });
  source.loadChildren = () => Promise.reject(new Error('New operation'));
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
  const loadChildren = vi.fn(() => Promise.resolve(bytes));
  const result = { install: vi.fn(), fail: vi.fn() };
  const request = captureSource({ source: { root, loadChildren }, limits });
  requestRoot(request, control.signal, result);
  control.abort();
  requestRoot(request, control.signal, result);
  await Promise.resolve();
  expect(loadChildren).toHaveBeenCalledTimes(1);
  expect(result.install).not.toHaveBeenCalled();
  expect(result.fail).not.toHaveBeenCalled();
  expect(bytes.byteLength).toBe(root.byteLength);
});

it('reads a supplier getter once and keeps its receiver', async () => {
  const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
  const version = { source: 's', view: 'v', data: '1', layout: 'l', access: 'a' };
  const root = buildLayoutPyramid(summaryGraph(), { version, limits }, () => {});
  let reads = 0;
  const source: PyramidSource = {
    root,
    get loadChildren() {
      reads++;
      return function (this: PyramidSource) {
        expect(this).toBe(source);
        return Promise.resolve(new ArrayBuffer(0));
      };
    },
  };
  const request = captureSource({ limits, source });
  await request.read(root, new AbortController().signal);
  expect(reads).toBe(1);
});
