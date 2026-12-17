import assert from 'node:assert/strict';
import { pyramidEdgeHeaderCost, pyramidEdgeRowCost } from 'strategl/layout';

// These two generated inputs use dense numeric suffixes and no ports.
// One immutable body is addressed by ID and by a source-order adjacency slot.
export const words = 6;
export const pageSize = 64;
const recordsPerEdge = 3;

function suffix(id, prefix) {
  const number = Number(id.slice(1));
  return Number.isSafeInteger(number) && number >= 0 && id === prefix + number ? number : -1;
}

export function buildIndex(edges, terminals) {
  const direct = new Uint32Array(edges.length + 1);
  const offsets = new Uint32Array(terminals.length + 1);
  const prices = new Uint8Array(edges.length);
  const rows = new Uint32Array(edges.length * words);
  for (const [i, edge] of edges.entries()) {
    const id = suffix(edge.id, 'e');
    const a = suffix(edge.source.entityId, 'n');
    const b = suffix(edge.target.entityId, 'n');
    assert.equal(direct[id], 0);
    assert(a >= 0 && a < terminals.length && b >= 0 && b < terminals.length);
    assert(!edge.source.portId && !edge.target.portId);
    direct[id] = i + 1;
    rows.set([id, Number(edge.directed), a, terminals[a], b, terminals[b]], i * words);
    // The logical price depends on ID lengths even for a fixed-size body.
    const cost = pyramidEdgeRowCost(decodeRow(rows.subarray(i * words, (i + 1) * words)));
    assert(cost.bytes <= 255 && cost.records === recordsPerEdge);
    prices[i] = cost.bytes;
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
  return { direct, offsets, slots, prices, rows };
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
  const base = pyramidEdgeHeaderCost(header);
  assert(base.bytes <= limits.maxBytes && base.records <= limits.maxRecords);
  const budget = { ...header, status: 'budget' };
  let bytes = 0,
    records = 0;
  function take(row, nextCursor) {
    if (base.records + records + recordsPerEdge > limits.maxRecords) {
      return null;
    }
    counters.prices++;
    const rowBytes = index.prices[row];
    const prefix = nextCursor === null ? base : pyramidEdgeHeaderCost(header, nextCursor);
    if (prefix.bytes + bytes + rowBytes > limits.maxBytes) {
      return null;
    }
    bytes += rowBytes;
    records += recordsPerEdge;
    counters.bodies++;
    return read(row);
  }
  if (header.kind === 'edge') {
    const id = suffix(header.edgeId, 'e');
    let position = 0;
    if (id >= 0 && id < index.direct.length) {
      counters.byId++;
      position = index.direct[id];
    }
    if (!position) {
      return { ...header, status: 'missing' };
    }
    const edge = take(position - 1, null);
    return edge ? { ...header, status: 'found', edge } : budget;
  }
  const id = suffix(header.entityId, 'n');
  let begin = 0,
    end = 0;
  if (id >= 0 && id + 1 < index.offsets.length) {
    counters.ranges += 2;
    begin = index.offsets[id];
    end = index.offsets[id + 1];
  }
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
