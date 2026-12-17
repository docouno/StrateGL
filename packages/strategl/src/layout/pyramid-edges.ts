import { check, isArrayObject } from '../guards.js';
import { keys } from './pyramid-format.js';
import type {
  PyramidEdge,
  PyramidEdgeCost,
  PyramidEdgeEnd,
  PyramidEdgeHeader,
  PyramidEdgeQuery,
  PyramidEdgeReply,
  PyramidEntry,
  PyramidVersion,
} from './pyramid.js';
import { checkId, uint32 } from './validation.js';

const HEADER_RECORDS = 7;
const ROW_RECORDS = 3;
// Three one-code-unit IDs, two terminal numbers and the two edge words.
const MIN_ROW_BYTES = 34;

function cost(bytes: number, records: number): PyramidEdgeCost {
  check(Number.isSafeInteger(bytes) && Number.isSafeInteger(records), 'Invalid edge cost');
  return { bytes, records };
}

function size(value: string): number {
  checkId(value, 'edge key');
  return 4 + 2 * value.length;
}

/** Logical UTF-16 charge. Include nextCursor only when pricing a partial page. */
export function pyramidEdgeHeaderCost(
  header: PyramidEdgeHeader,
  nextCursor: string | null = null,
): PyramidEdgeCost {
  return headerCost(copyHeader(header), nextCursor);
}

function headerCost(header: PyramidEdgeHeader, nextCursor: string | null): PyramidEdgeCost {
  let bytes = 16;
  for (const key of keys) {
    bytes += size(header.version[key]);
  }
  if (header.kind === 'edge') {
    check(nextCursor === null, 'Unexpected edge cursor');
    bytes += size(header.edgeId);
  } else {
    bytes += size(header.entityId);
    if (header.cursor !== null) {
      bytes += size(header.cursor);
    }
    if (nextCursor !== null) {
      check(nextCursor !== header.cursor, 'Repeated edge cursor');
      bytes += size(nextCursor);
    }
  }
  return cost(bytes, HEADER_RECORDS);
}

function endBytes(end: PyramidEdgeEnd): number {
  check(!!end && !Object.is(end.terminal, -0), 'Invalid edge end');
  uint32(end.terminal, 'terminal');
  return 4 + size(end.entityId) + (Object.hasOwn(end, 'portId') ? size(end.portId!) : 0);
}

export function pyramidEdgeRowCost(edge: PyramidEdge): PyramidEdgeCost {
  return rowCost(copyRow(edge));
}

function rowCost(edge: PyramidEdge): PyramidEdgeCost {
  check(typeof edge.directed === 'boolean', 'Invalid edge');
  check(
    edge.source.entityId !== edge.target.entityId || edge.source.terminal === edge.target.terminal,
    'Inconsistent edge address',
  );
  return cost(8 + size(edge.id) + endBytes(edge.source) + endBytes(edge.target), ROW_RECORDS);
}

function record(value: object): void {
  check(
    typeof value === 'object' && value !== null && !Array.isArray(value),
    'Invalid edge record',
  );
  const proto: unknown = Object.getPrototypeOf(value);
  check(proto === null || proto === Object.prototype, 'Invalid edge prototype');
}

// Read each required field once. Counting all keys then excludes any other
// property, including symbols, without invoking accessors or toStringTag.
function field<T extends object, K extends keyof T>(row: T, key: K): T[K] {
  const descriptor = Object.getOwnPropertyDescriptor(row, key);
  check(!!descriptor?.enumerable && Object.hasOwn(descriptor, 'value'), 'Invalid edge field');
  return descriptor.value as T[K];
}

function count(row: object, expected: number): void {
  check(Reflect.ownKeys(row).length === expected, 'Unexpected edge fields');
}

function copyEnd(end: PyramidEdgeEnd): PyramidEdgeEnd {
  record(end);
  const entityId = field(end, 'entityId');
  const terminal = field(end, 'terminal');
  const fields = Reflect.ownKeys(end);
  if (fields.includes('portId')) {
    check(fields.length === 3, 'Unexpected endpoint fields');
    return Object.freeze({ entityId, terminal, portId: field(end, 'portId')! });
  }
  check(fields.length === 2, 'Unexpected endpoint fields');
  return Object.freeze({ entityId, terminal });
}

function copyRow(value: PyramidEdge): PyramidEdge {
  record(value);
  count(value, 4);
  return Object.freeze({
    id: field(value, 'id'),
    directed: field(value, 'directed'),
    source: copyEnd(field(value, 'source')),
    target: copyEnd(field(value, 'target')),
  });
}

function copyHeader(reply: PyramidEdgeHeader, expected?: PyramidEdgeHeader): PyramidEdgeHeader {
  record(reply);
  const version = field(reply, 'version');
  record(version);
  count(version, keys.length);
  const edition = {} as Record<keyof PyramidVersion, string>;
  for (const key of keys) {
    const value = field(version, key);
    check(!expected || value === expected.version[key], 'Mismatched edge version');
    edition[key] = value;
  }
  const kind = field(reply, 'kind');
  if (kind === 'edge') {
    const edgeId = field(reply as PyramidEdgeHeader & { kind: 'edge' }, 'edgeId');
    check(
      !expected || (expected.kind === kind && edgeId === expected.edgeId),
      'Mismatched edge ID',
    );
    return { kind, version: edition, edgeId };
  }
  check(kind === 'adjacent', 'Invalid edge reply');
  const page = reply as PyramidEdgeHeader & { kind: 'adjacent' };
  const entityId = field(page, 'entityId');
  const cursor = field(page, 'cursor');
  check(
    !expected ||
      (expected.kind === kind && entityId === expected.entityId && cursor === expected.cursor),
    'Mismatched adjacency',
  );
  return { kind, version: edition, entityId, cursor };
}

interface Receipt {
  readonly reply: PyramidEdgeReply;
  readonly cost: PyramidEdgeCost;
}

/** The reply and the root interval are immutable. Checking the resident
 * path here would make the outcome of an identical read depend on eviction. */
export function readEdgeReply(
  input: PyramidEdgeReply,
  query?: PyramidEdgeQuery,
  root?: Pick<PyramidEntry, 'firstTerminal' | 'endTerminal'>,
): Receipt {
  const header = copyHeader(input, query);
  const status = field(input, 'status');
  const fields = header.kind === 'edge' ? 4 : 5;
  const maxBytes = query?.limits.maxBytes ?? Number.MAX_SAFE_INTEGER;
  const maxRecords = query?.limits.maxRecords ?? Number.MAX_SAFE_INTEGER;
  let nextCursor: string | null = null;
  let complete = true;
  if (status === 'page') {
    check(header.kind === 'adjacent', 'Unexpected adjacency page');
    count(input, fields + 3);
    const page = input as PyramidEdgeReply & { status: 'page' };
    complete = field(page, 'complete');
    nextCursor = field(page, 'nextCursor');
    check(
      (complete === true && nextCursor === null) ||
        (complete === false && typeof nextCursor === 'string'),
      'Invalid page continuation',
    );
  } else {
    count(input, fields + Number(status === 'found'));
  }
  const base = headerCost(header, nextCursor);
  check(base.bytes <= maxBytes && base.records <= maxRecords, 'Oversized edge header');
  if (status === 'budget') {
    return { reply: { ...header, status }, cost: base };
  }
  if (status === 'missing' && header.kind === 'edge') {
    return { reply: { ...header, status }, cost: base };
  }

  let { bytes, records } = base;
  const maxRows = Math.min(
    Math.floor((maxRecords - records) / ROW_RECORDS),
    Math.floor((maxBytes - bytes) / MIN_ROW_BYTES),
  );
  const terminals = new Map<string, number>();
  const ids = new Set<string>();
  function address({ entityId, terminal }: PyramidEdgeEnd): void {
    check(
      (!root || (terminal >= root.firstTerminal && terminal < root.endTerminal)) &&
        (terminals.get(entityId) ?? terminal) === terminal,
      'Inconsistent edge address',
    );
    terminals.set(entityId, terminal);
  }
  function row(value: PyramidEdge): PyramidEdge {
    const edge = copyRow(value);
    const extra = rowCost(edge);
    bytes += extra.bytes;
    records += extra.records;
    check(bytes <= maxBytes && records <= maxRecords, 'Oversized edge reply');
    check(!ids.has(edge.id), 'Duplicate edge ID');
    ids.add(edge.id);
    address(edge.source);
    address(edge.target);
    return edge;
  }

  if (status === 'found' && header.kind === 'edge') {
    check(maxRows >= 1, 'Oversized edge reply');
    const edge = row(field(input as PyramidEdgeReply & { status: 'found' }, 'edge'));
    check(edge.id === header.edgeId, 'Unexpected edge ID');
    return { reply: { ...header, status, edge }, cost: cost(bytes, records) };
  }
  check(status === 'page' && header.kind === 'adjacent', 'Invalid edge status');
  const values = field(input as PyramidEdgeReply & { status: 'page' }, 'edges');
  check(isArrayObject(values), 'Expected edge list');
  const length: unknown = Object.getOwnPropertyDescriptor(values, 'length')?.value;
  check(
    typeof length === 'number' &&
      Number.isSafeInteger(length) &&
      length >= 0 &&
      length <= maxRows &&
      (length > 0 || (header.cursor === null && complete)),
    'Invalid edge page length',
  );
  count(values, length + 1);
  const edges: PyramidEdge[] = [];
  for (let i = 0; i < length; i++) {
    const edge = row(field(values, i));
    check(
      edge.source.entityId === header.entityId || edge.target.entityId === header.entityId,
      'Unrelated edge',
    );
    edges.push(edge);
  }
  Object.freeze(edges);
  return {
    reply: complete
      ? { ...header, status, edges, complete, nextCursor: null }
      : { ...header, status, edges, complete, nextCursor: nextCursor! },
    cost: cost(bytes, records),
  };
}

export function pyramidEdgeReplyCost(reply: PyramidEdgeReply): PyramidEdgeCost {
  return readEdgeReply(reply).cost;
}
