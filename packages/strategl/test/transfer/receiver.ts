import { check } from '../../src/guards.js';
import {
  openPyramidPart,
  type PyramidEntry,
  type PyramidExpectation,
  type PyramidPart,
  type PyramidRef,
} from '../../src/layout.js';
import { overviewViews } from '../../src/layout/overview-index.js';
import {
  DIRECTORY_ROW,
  HEADER,
  keys,
  REF_RECORDS,
  refBytes,
  snapshotPyramidRef,
  tables,
} from '../../src/layout/pyramid-format.js';
import { builds, limits, probe, type Receipt } from './parts.js';

function receive<T>(worker: Worker, request?: PyramidRef | 'receipts'): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Worker timeout')), 10_000);
    worker.onerror = (error) => {
      clearTimeout(timeout);
      reject(new Error(error.message));
    };
    worker.onmessage = ({ data }: MessageEvent<T>) => {
      clearTimeout(timeout);
      resolve(data);
    };
    if (request) {
      worker.postMessage(request);
    }
  });
}

function directory(table: (typeof tables)[number]) {
  return HEADER + DIRECTORY_ROW * tables.indexOf(table);
}

function rejects(buffer: ArrayBuffer, expected: PyramidExpectation, message: string) {
  try {
    openPyramidPart(buffer, expected, limits);
  } catch (error) {
    if (error instanceof RangeError && error.message.includes(message)) {
      return;
    }
    throw error;
  }
  throw new Error('Expected rejection: ' + message);
}

function checkPacket(buffer: ArrayBuffer, expected: PyramidExpectation) {
  const view = new DataView(buffer);
  const ref = expected.kind === 'root' ? expected.ref : expected.entry.ref;
  check(buffer.byteLength === ref.byteLength, 'Unexpected transfer length');
  const indexAt = view.getUint32(directory('index'), true);
  const leaves = view.getUint32(52, true);
  const indexOf = (copy: ArrayBuffer) => overviewViews(copy, indexAt, leaves);
  const invalid = buffer.slice(0);
  indexOf(invalid).indices[0] = 0xffffffff;
  rejects(invalid, expected, 'spatial tree leaf index');
  const invalidRef = buffer.slice(0);
  indexOf(invalidRef).refs[0] = 0xffffffff;
  rejects(invalidRef, expected, 'Overview index does not match');
  // A structurally valid index for a translated copy has the same address,
  // dimensions, counts and byte size. Its leaf correspondence must fail.
  const foreign = buffer.slice(0);
  const { boxes } = indexOf(foreign);
  for (let i = 0; i < boxes.length; i += 6) {
    boxes[i] = boxes[i]! + 16;
    boxes[i + 3] = boxes[i + 3]! + 16;
  }
  rejects(foreign, expected, 'Overview index does not match');
  rejects(buffer.slice(0, -1), expected, 'incorrectly sized');
  if (expected.kind === 'root') {
    for (const key of keys) {
      const version = { ...ref.version, [key]: '0'.repeat(ref.version[key].length) };
      rejects(buffer.slice(0), { kind: 'root', ref: { ...ref, version } }, 'version mismatch');
    }
    rejects(buffer.slice(0), { kind: 'root', ref: { ...ref, partId: ref.partId + 1 } }, 'address');
  } else {
    rejects(buffer.slice(0), { kind: 'root', ref }, 'Expected pyramid root');
    rejects(
      buffer.slice(0),
      { kind: 'child', entry: { ...expected.entry, worldPackId: 'mismatch' } },
      'parent entry',
    );
    const entry = view.getUint32(directory('entries'), true);
    for (const offsets of [[20, 24], [12]]) {
      const shifted = buffer.slice(0);
      const data = new DataView(shifted);
      for (const offset of offsets) {
        data.setUint32(entry + offset, data.getUint32(entry + offset, true) + 1, true);
      }
      rejects(shifted, expected, 'parent entry');
    }
  }
  return view.getUint32(directory('index') + 4, true);
}

function checkOverview(part: PyramidPart) {
  check(
    part.summary.id === 'R' &&
      !part.objects.length &&
      part.children.map((entry) => entry.summary.id).join() === 'B,A' &&
      part.children.map((entry) => entry.summary.peak?.id).join() === 'n12,n0' &&
      part.children.map((entry) => entry.summary.count).join() === '24,12',
    'Incomplete overview or leaked detail',
  );
  for (const { summary } of [part, ...part.children]) {
    let members = 0;
    for (const { runs, count, peakOffset, blockCount } of summary.cells) {
      let copies = 0;
      for (let i = 0; i < runs.length; i += 6) {
        const n = runs[i + 5]!;
        check(
          n > 0 &&
            runs[i + 2] === 1 &&
            runs[i + 3] === 1 &&
            runs[i + 4]! >= (n === 1 ? 0 : 1) &&
            runs[i]! >= 0 &&
            runs[i]! + (n - 1) * runs[i + 4]! < summary.fragment.spanU &&
            runs[i + 1]! >= 0 &&
            runs[i + 1]! < summary.fragment.spanV,
          'Invalid support run',
        );
        copies += n;
      }
      check(
        copies === count &&
          peakOffset >= -1 &&
          peakOffset < count &&
          blockCount === count - Number(peakOffset !== -1),
        'Invalid member count',
      );
      members += count;
    }
    check(members === summary.count, 'Missing coverage');
  }
}

export async function run() {
  const worker = new Worker('/producer.js', { type: 'module' });
  try {
    const root = snapshotPyramidRef(await receive<PyramidRef>(worker), limits, true);
    const reports: {
      partId: number;
      bytes: number;
      records: number;
      indexBytes: number;
      hits: string[];
    }[] = [];
    async function read(entry?: PyramidEntry, repeat?: ArrayBuffer) {
      const ref = entry?.ref ?? root;
      const expected: PyramidExpectation = entry ? { kind: 'child', entry } : { kind: 'root', ref };
      const buffer = await receive<ArrayBuffer>(worker, ref);
      check(buffer instanceof ArrayBuffer, 'Expected one transferable buffer');
      if (repeat) {
        const bytes = new Uint8Array(buffer);
        check(
          new Uint8Array(repeat).every((b, i) => bytes[i] === b),
          'Changed repeated delivery',
        );
      }
      const indexBytes = checkPacket(buffer, expected);
      const original = !repeat && entry?.summary.id === 'B' ? buffer.slice(0) : undefined;
      const bytes = buffer.byteLength;
      const part = openPyramidPart(buffer, expected, limits);
      rejects(buffer, expected, 'detached');
      const hits = probe(part);
      reports.push({ partId: ref.partId, bytes, records: ref.recordCount, indexBytes, hits });
      return { part, original };
    }

    const { part } = await read();
    checkOverview(part);
    const [b, a] = part.children;
    const { part: terminal, original } = await read(b);
    check(
      terminal.objects.length === 24 &&
        terminal.objects.every(({ containerId }) => containerId === 'B') &&
        terminal.summary.parentId === 'R' &&
        terminal.summary.fragment.spatialHostId === 'R',
      'Incomplete terminal or lost owner',
    );
    check(JSON.stringify(probe(part)) === JSON.stringify(reports[0]!.hits), 'Lost the overview');
    const { part: sibling } = await read(a);
    check(sibling.children.length === 2 && sibling.objects.length === 0, 'Invalid sibling');
    check(original !== undefined, 'Missing repeat control');
    await read(b, original);
    check(JSON.stringify(probe(part)) === JSON.stringify(reports[0]!.hits), 'Changed overview');
    check(builds() === 0, 'Receiver rebuilt a tree');

    const receipts = await receive<Receipt[]>(worker, 'receipts');
    check(receipts.length === reports.length, 'Missing producer proof');
    for (const [i, report] of reports.entries()) {
      const receipt = receipts[i]!;
      check(
        receipt.partId === report.partId &&
          receipt.detached &&
          receipt.sentBytes === report.bytes &&
          JSON.stringify(receipt.hits) === JSON.stringify(report.hits),
        'Transfer changed the response or failed to detach the sender',
      );
    }
    return {
      openingBytes: root.byteLength + refBytes(root.version),
      openingRecords: root.recordCount + REF_RECORDS,
      reports,
      detached: receipts.length,
      producerBuilds: receipts[0]!.builds,
      receiverBuilds: builds(),
    };
  } finally {
    worker.terminate();
  }
}
