import assert from 'node:assert/strict';
import { pyramidEdgeHeaderCost, pyramidEdgeRowCost } from 'strategl/layout';

// These two generated inputs use dense numeric suffixes and no ports.
// One immutable body is addressed by ID and by a source-order adjacency slot.
export const words = 6;
export const pageSize = 64;

function suffix(id, prefix) {
  const number = Number(id.slice(1));
  assert(Number.isSafeInteger(number) && number >= 0 && id === prefix + number);
  return number;
}

export function buildIndex(edges, terminals) {
  const direct = new Uint32Array(edges.length + 1);
  const offsets = new Uint32Array(terminals.length + 1);
  const rows = new Uint32Array(edges.length * words);
  for (const [i, edge] of edges.entries()) {
    const id = suffix(edge.id, 'e');
    const a = suffix(edge.source.entityId, 'n');
    const b = suffix(edge.target.entityId, 'n');
    assert.equal(direct[id], 0);
    assert(a < terminals.length && b < terminals.length);
    assert(!edge.source.portId && !edge.target.portId);
    direct[id] = i + 1;
    rows.set([id, Number(edge.directed), a, terminals[a], b, terminals[b]], i * words);
    offsets[a + 1]++;
    if (a !== b) {
      offsets[b + 1]++;
    }
  }
  for (let i = 1; i < offsets.length; i++) {
    offsets[i] += offsets[i - 1];
  }
  const slots = new Uint32Array(offsets.at(-1));
  const next = offsets.slice();
  for (let i = 0; i < edges.length; i++) {
    const a = rows[i * words + 2],
      b = rows[i * words + 4];
    slots[next[a]++] = i;
    if (a !== b) {
      slots[next[b]++] = i;
    }
  }
  return { direct, offsets, slots, rows };
}

export function decodeRow([id, directed, a, source, b, target]) {
  return {
    id: 'e' + id,
    directed: !!directed,
    source: { entityId: 'n' + a, terminal: source },
    target: { entityId: 'n' + b, terminal: target },
  };
}

export function readEdges(index, read, query, counters) {
  const { limits, ...header } = query;
  const fits = ({ bytes, records }) => bytes <= limits.maxBytes && records <= limits.maxRecords;
  const base = pyramidEdgeHeaderCost(header);
  assert(fits(base));
  const budget = { ...header, status: 'budget' };
  let bytes = 0,
    records = 0;
  function take(row, nextCursor) {
    counters.bodies++;
    const edge = read(row);
    const cost = pyramidEdgeRowCost(edge);
    const price = nextCursor === null ? base : pyramidEdgeHeaderCost(header, nextCursor);
    bytes += cost.bytes;
    records += cost.records;
    return fits({ bytes: bytes + price.bytes, records: records + price.records }) ? edge : null;
  }
  if (header.kind === 'edge') {
    const id = suffix(header.edgeId, 'e');
    counters.byId++;
    const position = index.direct[id];
    if (!position) {
      return { ...header, status: 'missing' };
    }
    const edge = take(position - 1, null);
    return edge ? { ...header, status: 'found', edge } : budget;
  }
  const id = suffix(header.entityId, 'n');
  counters.ranges += 2;
  const begin = index.offsets[id] ?? 0,
    end = index.offsets[id + 1] ?? 0;
  const { cursor } = header;
  let i = cursor === null ? begin : suffix(cursor, 'p');
  assert(cursor === null || (i > begin && i < end));
  const edges = [];
  while (i < end && edges.length < pageSize) {
    counters.slots++;
    const row = take(index.slots[i], i + 1 < end ? 'p' + (i + 1) : null);
    if (!row) {
      if (!edges.length) {
        return budget;
      }
      break;
    }
    edges.push(row);
    i++;
  }
  return {
    ...header,
    status: 'page',
    edges,
    complete: i === end,
    nextCursor: i === end ? null : 'p' + i,
  };
}
