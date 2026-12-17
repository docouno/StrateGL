import { expect, test } from '@playwright/test';
import { pyramidEdgeReplyCost } from 'strategl/layout';
import { verifyScan } from '../benchmark/edge-browser.mjs';
import { hash } from '../benchmark/edge-client.mjs';
import { buildIndex, decodeRow, readEdges, words } from '../benchmark/edge-index.mjs';

const version = { source: 's', view: 'v', data: 'd', layout: 'l', access: 'a' };
const n0 = { entityId: 'n0' },
  n1 = { entityId: 'n1' };
const graph = [
  { id: 'e3', source: n1, target: n0, directed: true },
  { id: 'e2', source: n0, target: n0, directed: false },
  { id: 'e1', source: n1, target: n0, directed: true },
];
const index = buildIndex(graph, [2, 1]);
const row = (i) => decodeRow(index.rows.subarray(words * i, words * (i + 1)));
const first = { kind: 'adjacent', version, cursor: null, entityId: 'n0' };

function load(header, { bytes = 2048, records = 100 } = {}) {
  const counters = { byId: 0, ranges: 0, slots: 0, prices: 0, bodies: 0 };
  const query = { ...header, limits: { maxBytes: bytes, maxRecords: records } };
  const reads = [];
  const reply = readEdges(
    index,
    (i) => {
      const edge = row(i);
      reads.push(edge);
      return edge;
    },
    query,
    counters,
  );
  expect(reads).toEqual(reply.edges ?? (reply.edge ? [reply.edge] : []));
  expect(counters.bodies).toBe(reads.length);
  const cost = pyramidEdgeReplyCost(reply);
  expect(cost.bytes).toBeLessThanOrEqual(bytes);
  expect(cost.records).toBeLessThanOrEqual(records);
  return { reply, counters, cost };
}

test('reads an ID directly past a partial page, preserving incoming, parallel and loop rows', () => {
  const { reply, cost } = load(first, { records: 13 });
  expect(reply).toMatchObject({ complete: false, nextCursor: 'p2', edges: [row(0), row(1)] });
  expect(load(first, cost).reply).toEqual(reply);
  expect(load(first, { bytes: cost.bytes - 1 }).reply).toMatchObject({
    nextCursor: 'p1',
    edges: [row(0)],
  });
  const direct = { kind: 'edge', version, edgeId: 'e1' };
  const { reply: found, counters, cost: price } = load(direct);
  expect(counters).toEqual({ byId: 1, ranges: 0, slots: 0, prices: 1, bodies: 1 });
  expect(found.edge).toEqual(row(2));
  expect(load(direct, price).reply).toEqual(found);
  expect(load(direct, { bytes: price.bytes - 1 }).reply.status).toBe('budget');
  expect(load(direct, { records: price.records - 1 }).reply.status).toBe('budget');
  expect(load({ ...direct, edgeId: 'e8' }).counters.bodies).toBe(0);
  expect(load(first).reply.edges).toEqual([row(0), row(1), row(2)]);
  expect(load({ ...first, entityId: 'n1' }).reply.edges).toEqual([row(0), row(2)]);
});

test('completes absent IDs without interpreting them as a cursor or a different row', () => {
  for (const entityId of ['n2', 'n3', 'n00', 'n-1', 'c0', 'R', 'unknown']) {
    const key = { ...first, entityId };
    const { reply, counters } = load(key);
    expect(reply).toEqual({ ...key, status: 'page', edges: [], complete: true, nextCursor: null });
    expect(counters).toEqual({ byId: 0, ranges: 0, slots: 0, prices: 0, bodies: 0 });
    expect(() => load({ ...key, cursor: 'p1' })).toThrow();
  }
  for (const edgeId of ['e0', 'e4', 'e01', 'e-1', 'other']) {
    const key = { kind: 'edge', version, edgeId };
    const { reply, counters } = load(key);
    expect(reply).toEqual({ ...key, status: 'missing' });
    expect(counters).toEqual({
      byId: edgeId === 'e0' ? 1 : 0,
      ranges: 0,
      slots: 0,
      prices: 0,
      bodies: 0,
    });
  }
});

test('keeps strict ID checks on the publishing side', () => {
  for (const part of [
    { id: 'foreign' },
    { source: { entityId: 'n00' } },
    { target: { entityId: 'n2' } },
  ]) {
    expect(() => buildIndex([{ ...graph[0], id: 'e0', ...part }], [2, 1])).toThrow();
  }
});

test('charges both cursors on the middle page and omits the next one only at the end', () => {
  for (const [i, cursor] of [null, 'p1', 'p2'].entries()) {
    const key = { ...first, cursor };
    const { reply, cost } = load(key, { records: 10 });
    expect(reply).toMatchObject({
      edges: [row(i)],
      complete: i === 2,
      nextCursor: i === 2 ? null : 'p' + (i + 1),
    });
    expect(load(key, cost).reply).toEqual(reply);
    expect(load(key, { bytes: cost.bytes - 1 }).reply.status).toBe('budget');
    expect(load(key, { records: 9 }).reply.status).toBe('budget');
    if (i < 2) {
      const final = pyramidEdgeReplyCost({ ...reply, complete: true, nextCursor: null });
      expect(load(key, final).reply.status).toBe('budget');
    }
  }
  expect(() => load({ ...first, cursor: 'p3' })).toThrow();
});

test('the independent scan check detects a missing, repeated, changed or prematurely final page', async () => {
  async function scan(rows) {
    let digest = '';
    for (const edge of rows) {
      digest = await hash(digest, [edge]);
    }
    return {
      digest,
      count: rows.length,
      pages: rows.length,
      repeats: [0, 1, 2].map((page) => ({ page })),
    };
  }
  const a = row(0),
    b = row(1),
    c = row(2);
  const oracle = await scan([a, b, c]);
  verifyScan(oracle, await scan([a, b, c]));
  for (const rows of [
    [a, c],
    [a, a, c],
    [a, b, b, c],
    [a],
    [a, c, b],
    [a, b, { ...c, directed: false }],
    [a, b, { ...c, target: { ...c.target, portId: 'changed' } }],
  ]) {
    const result = await scan(rows);
    expect(() => verifyScan(oracle, result)).toThrow();
  }
});
