import { expect, it, vi } from 'vitest';
import {
  pyramidEdgeHeaderCost,
  pyramidEdgeReplyCost,
  pyramidEdgeRowCost,
  type PyramidEdge,
  type PyramidEdgeQuery,
  type PyramidEdgeReply,
} from '../src/layout.js';
import { readEdgeReply } from '../src/layout/pyramid-edges.js';

const version = { source: 's', view: 'v', data: '1', access: 'a', layout: 'l' };
const edge = {
  id: 'e',
  directed: true,
  source: { entityId: 'a', terminal: 0 },
  target: { entityId: 'b', terminal: 1 },
};
const lookup = { kind: 'edge', version, edgeId: 'e' } as const;
const first = { kind: 'adjacent', version, entityId: 'a', cursor: null } as const;
const partial = {
  ...first,
  status: 'page',
  complete: false,
  edges: [edge],
  nextCursor: '1',
} as const;
const last = { ...partial, cursor: '1', complete: true, nextCursor: null } as const;
const found = { ...lookup, status: 'found', edge } as const;
const root = { firstTerminal: 0, endTerminal: 2 };
const limits = { maxRecords: 100, maxBytes: 2048 };
const query = { ...first, limits };

it('charges UTF-16 code units, every endpoint and each cursor independently', () => {
  expect(pyramidEdgeHeaderCost(first)).toEqual({ bytes: 52, records: 7 });
  expect(pyramidEdgeHeaderCost(last)).toEqual({ bytes: 58, records: 7 });
  expect(pyramidEdgeHeaderCost(first, '1')).toEqual({ bytes: 58, records: 7 });
  expect(pyramidEdgeRowCost(edge)).toEqual({ bytes: 34, records: 3 });
  expect(pyramidEdgeReplyCost(found)).toEqual({ bytes: 86, records: 10 });
  expect(pyramidEdgeReplyCost({ ...lookup, status: 'missing' })).toEqual({ bytes: 52, records: 7 });
  expect(pyramidEdgeReplyCost({ ...last, cursor: null })).toEqual({ bytes: 86, records: 10 });
  expect(pyramidEdgeReplyCost({ ...first, status: 'budget' })).toEqual({ bytes: 52, records: 7 });
  expect(pyramidEdgeReplyCost(partial)).toEqual({ bytes: 92, records: 10 });
  expect(pyramidEdgeReplyCost(last)).toEqual({ bytes: 92, records: 10 });
  const portId = '🚪'.repeat(1000);
  expect(pyramidEdgeRowCost({ ...edge, source: { ...edge.source, portId } }).bytes).toBe(34 + 4004);
  expect(pyramidEdgeHeaderCost({ ...first, cursor: portId }, 'next').bytes).toBe(52 + 4004 + 12);
});

it('rejects invalid rows at indexing time just as it does when pricing a reply', () => {
  const get = vi.fn(() => {
    throw new Error('Invoked accessor');
  });
  for (const target of [
    { ...edge.target, entityId: edge.source.entityId },
    Object.defineProperty({ ...edge.target }, 'terminal', { get }),
    Object.defineProperty({ ...edge.target }, 'portId', { value: 'hidden' }),
    Object.assign(Object.create({ portId: 'inherited' }) as object, edge.target),
  ]) {
    const row = { ...edge, target };
    expect(() => pyramidEdgeRowCost(row)).toThrow(RangeError);
    expect(() => pyramidEdgeReplyCost({ ...found, edge: row })).toThrow(RangeError);
  }
  const header = Object.defineProperty({ ...lookup }, 'version', { get });
  expect(() => pyramidEdgeHeaderCost(header)).toThrow(RangeError);
  expect(get).not.toHaveBeenCalled();
  expect(pyramidEdgeHeaderCost(query)).toEqual(pyramidEdgeHeaderCost(partial));
});

it.each([
  [lookup, found],
  [first, partial],
  [{ ...first, cursor: '1' }, last],
  [first, { ...last, cursor: null }],
  [first, { ...last, cursor: null, edges: [] }],
  [first, { ...partial, edges: [edge, { ...edge, id: 'other', target: edge.source }] }],
] as const)('enforces the exact bound before accepting any rows', (key, reply) => {
  const { bytes, records } = pyramidEdgeReplyCost(reply);
  function accept(maxBytes: number, maxRecords: number) {
    return readEdgeReply(reply, { ...key, limits: { maxBytes, maxRecords } }, root);
  }
  expect(accept(bytes, records).reply).toEqual(reply);
  expect(() => accept(bytes - 1, records)).toThrow(RangeError);
  expect(() => accept(bytes, records - 1)).toThrow(RangeError);
});

it('charges a row before comparing or indexing its unbounded endpoint IDs', () => {
  const loop = {
    ...edge,
    id: 'f',
    source: { entityId: 'aa', terminal: 0 },
    target: { entityId: 'aa', terminal: 1 },
  };
  // Both replies pass the minimum row charge. The actual row costs four bytes more.
  for (const [key, reply, maxBytes] of [
    [{ ...lookup, edgeId: 'f' }, { ...found, edgeId: 'f', edge: loop }, 86],
    [first, { ...last, cursor: null, edges: [edge, loop] }, 120],
  ] as const) {
    const read = (bytes: number) =>
      readEdgeReply(reply, { ...key, limits: { ...limits, maxBytes: bytes } }, root);
    expect(() => read(maxBytes)).toThrow('Oversized edge reply');
    expect(() => read(maxBytes + 4)).toThrow('Inconsistent edge address');
  }
  expect(() => pyramidEdgeRowCost(loop)).toThrow('Inconsistent edge address');
});

it('bounds length by both remaining budgets before enumerating untrusted arrays', () => {
  for (const [maxBytes, maxRecords, length] of [
    [125, 13, 2],
    [126, 12, 2],
    [2048, 100, 0xffffffff],
  ] as const) {
    const ownKeys = vi.fn(() => {
      throw new Error('Enumerated oversized page');
    });
    const edges = new Proxy(new Array<PyramidEdge>(length), { ownKeys });
    expect(() =>
      readEdgeReply({ ...partial, edges }, { ...first, limits: { maxBytes, maxRecords } }),
    ).toThrow(RangeError);
    expect(ownKeys).not.toHaveBeenCalled();
  }
});

it('rejects oversized array keys before parsing them as numbers', () => {
  const key = '0'.repeat(513) + 'x';
  const edges = Object.assign(new Array<PyramidEdge>(1), { [key]: edge });
  const reply = { ...partial, edges };
  const numeric = new Proxy(Number, {
    apply(target, receiver, args) {
      if (args[0] === key) {
        throw new Error('Parsed oversized key');
      }
      return Reflect.apply(target, receiver, args) as number;
    },
  });
  vi.stubGlobal('Number', numeric);
  try {
    expect(() => readEdgeReply(reply, query, root)).toThrow('Invalid edge index');
    expect(() => pyramidEdgeReplyCost(reply)).toThrow('Invalid edge index');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('checks the entire echo, page shape, ownership and addresses atomically', () => {
  const bad: unknown[] = [
    null,
    [],
    {},
    found,
    { ...first, status: 'missing' },
    { ...first, status: 'budget', nextCursor: '1' },
    { ...partial, cursor: 'old' },
    { ...partial, entityId: 'b' },
    { ...partial, version: { ...version, access: 'revoked' } },
    { ...partial, version: { ...version, extra: 1 } },
    { ...partial, complete: 1 },
    { ...partial, nextCursor: '' },
    { ...partial, nextCursor: null },
    { ...partial, complete: true },
    { ...partial, edges: [] },
    { ...partial, edges: [edge, edge] },
    { ...partial, edges: [edge, { ...edge, id: 'p', source: { ...edge.source, terminal: 1 } }] },
    { ...partial, edges: [edge, { ...edge, id: 'p', target: { ...edge.target, terminal: 0 } }] },
    { ...partial, edges: [{ ...edge, source: edge.target }] },
    { ...partial, edges: new Array<unknown>(1) },
    { ...partial, edges: Object.assign([edge], { x: 1 }) },
    { ...partial, edges: [[edge]] },
    { ...partial, edges: [{ ...edge, id: '' }] },
    { ...partial, edges: [{ ...edge, directed: 0 }] },
    { ...partial, edges: [{ ...edge, metadata: {} }] },
    ...[
      ...[-0, -1, 0.5, 2, 2 ** 32, NaN].map((terminal) => ({ ...edge.target, terminal })),
      { ...edge.target, portId: undefined },
      { ...edge.target, portId: '' },
      { ...edge.target, entityId: '' },
      { ...edge.target, entityId: 'a' },
      null,
    ].map((target) => ({ ...partial, edges: [{ ...edge, target }] })),
  ];
  for (const input of bad) {
    expect(() => readEdgeReply(input as PyramidEdgeReply, query, root)).toThrow(RangeError);
  }
  const continued = { ...first, cursor: '1', limits };
  expect(() => readEdgeReply({ ...last, edges: [] }, continued)).toThrow(RangeError);
  expect(() => readEdgeReply({ ...partial, cursor: '1' }, continued)).toThrow(RangeError);
  const direct: PyramidEdgeQuery = { ...lookup, limits };
  expect(() => readEdgeReply({ ...found, edge: { ...edge, id: 'other' } }, direct)).toThrow(
    RangeError,
  );
  expect(() => readEdgeReply({ ...lookup, status: 'missing', edgeId: 'other' }, direct)).toThrow(
    RangeError,
  );
  expect(() =>
    readEdgeReply({ ...lookup, status: 'budget', version: { ...version, view: 'other' } }, direct),
  ).toThrow(RangeError);
});

it('accepts loops with independent ports and parallel incoming undirected rows in source order', () => {
  const loop = {
    ...edge,
    source: { ...edge.source, portId: 'x' },
    target: { ...edge.source, portId: 'y' },
  };
  const incoming = { ...edge, id: 'i', directed: false, source: edge.target, target: edge.source };
  const edges = [loop, incoming, { ...incoming, id: 'p' }];
  const reply = readEdgeReply({ ...partial, edges }, query, root).reply;
  expect(reply).toEqual({ ...partial, edges });
  if (reply.status !== 'page') {
    throw new Error('Missing page');
  }
  expect(reply.edges).not.toBe(edges);
  for (const [i, row] of reply.edges.entries()) {
    expect(row).not.toBe(edges[i]);
    for (const value of [reply.edges, row, row.source, row.target]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
  }
});

it('reads only own enumerable data without invoking accessors', () => {
  const get = vi.fn(() => {
    throw new Error('Invoked accessor');
  });
  const bad = [
    Object.defineProperty({ ...partial }, 'status', { get }),
    Object.defineProperty({ ...partial }, 'hidden', { value: 1 }),
    Object.assign(Object.create({ extra: 1 }) as object, partial),
    { ...partial, version: Object.defineProperty({ ...version }, 'source', { get }) },
    { ...partial, [Symbol.toStringTag]: 'Object' },
    { ...partial, edges: Object.defineProperty([edge], '0', { get }) },
    { ...partial, edges: [Object.defineProperty({ ...edge }, 'target', { get })] },
    {
      ...partial,
      edges: [
        {
          ...edge,
          target: Object.defineProperty({ ...edge.target }, 'entityId', { enumerable: false }),
        },
      ],
    },
  ];
  for (const input of bad) {
    expect(() => readEdgeReply(input as PyramidEdgeReply, query, root)).toThrow(RangeError);
  }
  expect(get).not.toHaveBeenCalled();
  const plain = Object.assign(Object.create(null) as object, found);
  expect(pyramidEdgeReplyCost(plain)).toEqual({ bytes: 86, records: 10 });
});

it('matches key names independently of descriptor lookup and key order', () => {
  function replace<T extends object>(row: T, key: string, extra: string | symbol = Symbol()): T {
    return new Proxy(row, {
      ownKeys: (value) => Reflect.ownKeys(value).map((name) => (name === key ? extra : name)),
    });
  }
  const row = replace(edge, 'directed');
  expect(() => pyramidEdgeRowCost(row)).toThrow(RangeError);
  const masked = new Proxy(
    { ...edge.source, portId: 'west' },
    { ownKeys: () => ['entityId', 'terminal'] },
  );
  expect(() => pyramidEdgeRowCost({ ...edge, source: masked })).toThrow(RangeError);
  for (const reply of [
    replace(found, 'edge'),
    replace(partial, 'complete'),
    replace({ ...lookup, status: 'missing' } as const, 'edgeId'),
    replace({ ...first, status: 'budget' } as const, 'cursor'),
    { ...found, version: replace(version, 'layout', 'other') },
    { ...found, edge: row },
    { ...found, edge: { ...edge, source: masked } },
    { ...found, edge: { ...edge, source: replace(edge.source, 'entityId') } },
    { ...found, edge: { ...edge, target: replace({ ...edge.target, portId: 'p' }, 'terminal') } },
    { ...partial, edges: replace([edge], '0') },
    { ...partial, edges: replace([edge], '0', '00') },
  ]) {
    expect(() => pyramidEdgeReplyCost(reply)).toThrow(RangeError);
  }
  function reverse<T extends object>(value: T) {
    return new Proxy(value, { ownKeys: (target) => Reflect.ownKeys(target).reverse() });
  }
  const unordered = reverse({ ...partial, edges: reverse([reverse(edge)]) });
  expect(readEdgeReply(unordered, query, root).reply).toEqual(partial);
});
