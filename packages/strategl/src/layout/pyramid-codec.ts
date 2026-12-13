import { arrayBufferByteLength, check, isAttachedArrayBuffer } from '../guards.js';
import { overviewViews } from './overview-index.js';
import type {
  PyramidEntry,
  PyramidExpectation,
  PyramidLimits,
  PyramidPart,
  PyramidSummary,
} from './pyramid.js';
import {
  samePyramidValue,
  snapshotPyramidLimits,
  snapshotPyramidRef,
  type StoredEntry,
  type StoredPart,
} from './pyramid-format.js';
import { decodePyramidPart } from './pyramid-read.js';
import { validatePyramidPart } from './pyramid-validation.js';
import type { SummaryCell } from './summary-grid.js';

export { snapshotPyramidLimits, snapshotPyramidRef } from './pyramid-format.js';
export { encodePyramidPart } from './pyramid-write.js';

const opened = /* @__PURE__ */ new WeakMap<PyramidPart, PyramidPart>();
const verified = /* @__PURE__ */ new WeakMap<
  PyramidEntry,
  { entry: StoredEntry; worldPackId: string; rootCount: number }
>();

/** Runtime and picking use the exact checked slices without rebuilding or copying the tree. */
export function readPyramidPart(value: PyramidPart): PyramidPart {
  const part = opened.get(value);
  check(!!part && isAttachedArrayBuffer(part.index.boxes.buffer), 'Expected an open pyramid part');
  return part;
}

// Freezing an object does not protect the backing buffer of a typed array.
// Public inspection copies only the arrays requested by the caller.
function publicSummary(summary: PyramidSummary): PyramidSummary {
  let cells: readonly SummaryCell[] | undefined;
  return Object.freeze({
    ...summary,
    get cells() {
      return (cells ??= Object.freeze(
        summary.cells.map((cell) =>
          Object.freeze({
            ...cell,
            get runs() {
              return cell.runs.slice();
            },
          }),
        ),
      ));
    },
  });
}

// Table counts stay behind the public reference and travel with verified entries.
function publicEntry({
  ref,
  parentPartId,
  firstTerminal,
  endTerminal,
  childCount,
  summary,
}: PyramidEntry): PyramidEntry {
  return {
    ref,
    parentPartId,
    firstTerminal,
    endTerminal,
    childCount,
    summary: publicSummary(summary),
  };
}

function expose(part: StoredPart, rootCount: number): PyramidPart {
  const { worldPackId, index } = part;
  const children = part.children.map((entry) => {
    const child = Object.freeze(publicEntry(entry));
    verified.set(child, { entry, worldPackId, rootCount });
    return child;
  });
  const result = Object.freeze({
    ...publicEntry(part),
    worldPackId,
    objects: part.objects,
    children: Object.freeze(children),
    get index() {
      const start = index.boxes.byteOffset;
      const end = index.refs.byteOffset + index.refs.byteLength;
      return {
        ...overviewViews(index.boxes.buffer.slice(start, end), 0, index.refs.length / 2),
        version: index.version,
        partId: index.partId,
      };
    },
  });
  opened.set(result, part);
  opened.set(part, part);
  return result;
}

/** Consume an independently transferable packet. A child must match a verified
 * entry returned by a previous open, including its entire advertised summary. */
export function openPyramidPart(
  buffer: ArrayBuffer,
  expected: PyramidExpectation,
  limits: PyramidLimits,
): PyramidPart {
  const budget = snapshotPyramidLimits(limits);
  const kind = expected.kind;
  check(kind === 'root' || kind === 'child', 'Invalid pyramid expectation');
  const child = kind === 'child' ? verified.get(expected.entry) : undefined;
  check(kind === 'root' || !!child, 'Expected a verified pyramid child entry');
  const ref = snapshotPyramidRef(
    kind === 'root' ? expected.ref : child!.entry.ref,
    budget,
    kind === 'root',
  );
  check(
    isAttachedArrayBuffer(buffer) &&
      arrayBufferByteLength(buffer, 'Invalid pyramid buffer') === ref.byteLength,
    'Invalid, detached or incorrectly sized pyramid buffer',
  );
  const owned = structuredClone(buffer, { transfer: [buffer] });
  const part = decodePyramidPart(owned, ref, budget);
  if (child) {
    const { entry } = child;
    check(
      part.worldPackId === child.worldPackId &&
        part.parentPartId === entry.parentPartId &&
        part.firstTerminal === entry.firstTerminal &&
        part.endTerminal === entry.endTerminal &&
        part.childCount === entry.childCount &&
        samePyramidValue(part.size, entry.size) &&
        samePyramidValue(part.summary, entry.summary),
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
