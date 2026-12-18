import { arrayBufferByteLength, check, isAttachedArrayBuffer, isPlainObject } from '../guards.js';
import type {
  PyramidCell,
  PyramidEntry,
  PyramidExpectation,
  PyramidIndexInfo,
  PyramidLimits,
  PyramidPart,
  PyramidSummary,
} from './pyramid.js';
import {
  samePyramidValue,
  snapshotPyramidLimits,
  snapshotPyramidRef,
  type InternalPyramidEntry,
  type InternalPyramidPart,
  type InternalPyramidSummary,
} from './pyramid-format.js';
import { decodePyramidPart } from './pyramid-read.js';
import { validatePyramidPart } from './pyramid-validation.js';
import { MAX_PRIMARY_CHILDREN } from './summary-partition.js';
import { checkId, uint32 } from './validation.js';

export { snapshotPyramidLimits, snapshotPyramidRef } from './pyramid-format.js';
export { encodePyramidPart } from './pyramid-write.js';

const opened = /* @__PURE__ */ new WeakMap<PyramidPart, InternalPyramidPart>();

/** Runtime and picking use the exact checked slices without rebuilding or copying the tree. */
export function readPyramidPart(value: PyramidPart): InternalPyramidPart {
  const part = opened.get(value);
  check(!!part && isAttachedArrayBuffer(part.index.boxes.buffer), 'Expected an open pyramid part');
  return part;
}

// Convert zero-copy Float64Array runs to frozen plain number arrays lazily once per
// inspected cell so external readers stay immutable without O(N^2) per-access copies.
function publicSummary(summary: InternalPyramidSummary): PyramidSummary {
  let cells: readonly PyramidCell[] | undefined;
  return Object.freeze({
    ...summary,
    get cells() {
      return (cells ??= Object.freeze(
        summary.cells.map((cell) => {
          let runs: readonly number[] | undefined;
          return Object.freeze({
            ...cell,
            get runs() {
              return (runs ??= Object.freeze(Array.from(cell.runs)));
            },
          });
        }),
      ));
    },
  });
}

function publicEntry(
  entry: InternalPyramidEntry,
  worldPackId: string,
  rootCount: number,
): PyramidEntry {
  return Object.freeze({
    ref: entry.ref,
    worldPackId,
    parentPartId: entry.parentPartId,
    firstTerminal: entry.firstTerminal,
    endTerminal: entry.endTerminal,
    childCount: entry.childCount,
    rootCount,
    summary: publicSummary(entry.summary),
  });
}

function expose(part: InternalPyramidPart, rootCount: number): PyramidPart {
  const { worldPackId, index } = part;
  const children = Object.freeze(
    part.children.map((entry) => publicEntry(entry, worldPackId, rootCount)),
  );
  const indexInfo: PyramidIndexInfo = Object.freeze({
    version: index.version,
    partId: index.partId,
    leafCount: index.refs.length / 2,
    nodeCount: index.indices.length,
    levelCount: index.levels.length,
    byteLength: index.refs.byteOffset + index.refs.byteLength - index.boxes.byteOffset,
  });
  const result: PyramidPart = Object.freeze({
    ...publicEntry(part, worldPackId, rootCount),
    objects: part.objects,
    labels: part.labels,
    children,
    index: indexInfo,
  });
  opened.set(result, part);
  return result;
}

function snapshotChildExpectation(raw: PyramidEntry, budget: PyramidLimits) {
  check(isPlainObject(raw), 'Invalid pyramid child entry');
  const {
    ref: rawRef,
    worldPackId,
    parentPartId,
    firstTerminal,
    endTerminal,
    childCount,
    rootCount,
    summary,
  } = raw;
  checkId(worldPackId, 'worldPackId');
  const ref = snapshotPyramidRef(rawRef, budget, false);
  check(
    parentPartId !== null &&
      uint32(parentPartId, 'parentPartId') < ref.partId &&
      uint32(firstTerminal, 'firstTerminal') < uint32(endTerminal, 'endTerminal') &&
      uint32(childCount, 'childCount') <= MAX_PRIMARY_CHILDREN + 1 &&
      isPlainObject(summary) &&
      typeof summary.count === 'number' &&
      uint32(rootCount, 'rootCount') >= summary.count,
    'Invalid pyramid child expectation',
  );
  return {
    ref,
    worldPackId,
    parentPartId,
    firstTerminal,
    endTerminal,
    childCount,
    rootCount,
    summary,
  };
}

/** Consume an independently transferable packet. A child expectation carries the
 * parent entry (serializable across Worker boundaries) and is matched verbatim. */
export function openPyramidPart(
  buffer: ArrayBuffer,
  expected: PyramidExpectation,
  limits: PyramidLimits,
): PyramidPart {
  const budget = snapshotPyramidLimits(limits);
  check(isPlainObject(expected), 'Invalid pyramid expectation');
  const kind = expected.kind;
  check(kind === 'root' || kind === 'child', 'Invalid pyramid expectation');
  const child = kind === 'child' ? snapshotChildExpectation(expected.entry, budget) : undefined;
  const ref = kind === 'child' ? child!.ref : snapshotPyramidRef(expected.ref, budget, true);
  check(
    isAttachedArrayBuffer(buffer) &&
      arrayBufferByteLength(buffer, 'Invalid pyramid buffer') === ref.byteLength,
    'Invalid, detached or incorrectly sized pyramid buffer',
  );
  const owned = structuredClone(buffer, { transfer: [buffer] });
  const part = decodePyramidPart(owned, ref);
  if (child) {
    check(
      part.worldPackId === child.worldPackId &&
        part.parentPartId === child.parentPartId &&
        part.firstTerminal === child.firstTerminal &&
        part.endTerminal === child.endTerminal &&
        part.childCount === child.childCount &&
        child.rootCount >= part.summary.count &&
        samePyramidValue(part.summary, child.summary),
      'Pyramid part differs from its parent entry',
    );
  } else {
    check(
      part.parentPartId === null && part.firstTerminal === 0 && part.summary.kind === 'primary',
      'Expected pyramid root',
    );
  }
  const rootCount = child?.rootCount ?? part.summary.count;
  validatePyramidPart(part, rootCount);
  return expose(part, rootCount);
}
