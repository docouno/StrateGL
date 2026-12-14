import { check, isAttachedArrayBuffer, isDetachedArrayBuffer } from '../../src/guards.js';
import { buildLayoutPyramid, openPyramidPart, type PyramidRef } from '../../src/layout.js';
import { samePyramidValue } from '../../src/layout/pyramid-format.js';
import { summaryGraph } from '../summary-fixture.js';
import { builds, limits, probe, version, type Receipt } from './parts.js';

const store = new Map<number, ArrayBuffer>();
const root = buildLayoutPyramid(summaryGraph(), { version, limits }, (ref, buffer) => {
  check(!store.has(ref.partId), 'Duplicate address');
  store.set(ref.partId, buffer);
});
const treeBuilds = builds();
check(treeBuilds > 0, 'Missing tree build instrumentation');
const opened = openPyramidPart(
  store.get(root.partId)!.slice(0),
  { kind: 'root', ref: root },
  limits,
);
const [b, a] = opened.children;
const sequence = [root, b!.ref, a!.ref, b!.ref];
const receipts: Receipt[] = [];

self.onmessage = ({ data }: MessageEvent<PyramidRef | 'receipts'>) => {
  if (data === 'receipts') {
    // Diagnostic traffic is requested separately after all picks have finished.
    check(receipts.length === sequence.length, 'Incomplete request sequence');
    self.postMessage(receipts);
    return;
  }
  check(samePyramidValue(data, sequence[receipts.length]), 'Unexpected request');
  const source = store.get(data.partId)!;
  const entry = opened.children.find((child) => child.ref.partId === data.partId);
  const part = entry ? openPyramidPart(source.slice(0), { kind: 'child', entry }, limits) : opened;
  const hits = probe(part);
  check(builds() === treeBuilds, 'Producer rebuilt a tree after precomputation');
  const buffer = source.slice(0);
  const sentBytes = buffer.byteLength;
  self.postMessage(buffer, { transfer: [buffer] });
  check([...store.values()].every(isAttachedArrayBuffer), 'Detached a stored original');
  receipts.push({
    partId: data.partId,
    sentBytes,
    detached: isDetachedArrayBuffer(buffer),
    builds: builds(),
    hits,
  });
};

self.postMessage(root);
