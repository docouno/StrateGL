import { expect, it, vi } from 'vitest';
import { layoutGraph, packScene, type LayoutGraph } from '../src/layout.js';
import { drain } from '../src/layout/steps.js';
import { buildTargetDataFromSnapshot } from '../src/progressive/validate-delivery.js';
import { decodeContainerPorts, extractGraphColumns } from '../src/worker/input.js';
import { extractHeightSpec } from '../src/world/heights.js';
import { Prisms } from '../src/world/prisms.js';

function measure<T>(steps: Generator<void, T>, reads: () => number) {
  const start = reads();
  let maximum = 0;
  for (;;) {
    const before = reads();
    const result = steps.next();
    maximum = Math.max(maximum, reads() - before);
    if (result.done) {
      return { total: reads() - start, maximum, value: result.value };
    }
  }
}

it.each([
  { table: 'nodes', rows: 64, width: 128 },
  { table: 'edges', rows: 64, width: 128 },
  { table: 'wide-node', rows: 1, width: 8192 },
  { table: 'wide-edge', rows: 1, width: 8192 },
])(
  'pauses within and across records while validating $table attributes/metadata',
  ({ table, rows, width }) => {
    const isEdge = table === 'edges' || table === 'wide-edge';
    const fields: Record<string, number> = {};
    let reads = 0;
    for (let i = 0; i < width; i++) {
      Object.defineProperty(fields, 'field' + i, {
        enumerable: true,
        get() {
          reads++;
          return i;
        },
      });
    }
    const graph: LayoutGraph = {
      containers: [{ id: 'root', parentId: null }],
      nodes: Array.from({ length: rows }, (_, i) => ({
        id: 'n' + i,
        containerId: 'root',
        attributes: isEdge ? {} : fields,
      })),
      landmarks: [],
      edges: isEdge
        ? Array.from({ length: rows }, (_, i) => ({
            id: 'e' + i,
            source: { entityId: 'root' },
            target: { entityId: 'n' + i },
            directed: true,
            metadata: fields,
          }))
        : [],
    };
    const spec = extractHeightSpec(Prisms);
    const result = measure(extractGraphColumns(graph, spec), () => reads);
    expect(result.total).toBe(rows * width);
    // Batched inline check + per-batch deferred drain keeps reads per step bounded.
    expect(result.maximum).toBeLessThanOrEqual(2048);

    const badGraph: LayoutGraph = {
      ...graph,
      ...(isEdge
        ? {
            edges: [
              {
                id: 'e-bad',
                source: { entityId: 'root' },
                target: { entityId: 'n0' },
                directed: true,
                metadata: { bad: Number.NaN },
              },
            ],
          }
        : {
            nodes: [{ id: 'n0', containerId: 'root', attributes: { bad: Number.NaN } }],
          }),
    };
    expect(() => drain(extractGraphColumns(badGraph, spec))).toThrow(/Invalid scalar/);
  },
);

it('pauses inside port lists on containers and objects during extraction', () => {
  let reads = 0;
  const ports = Array.from({ length: 4096 }, (_, i) => ({
    get id() {
      reads++;
      return 'port' + i;
    },
    side: 'uMin' as const,
    u: 0,
    v: 0.5,
    z: 0.5,
  }));
  const graph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null, ports }],
    nodes: [{ id: 'n', containerId: 'root', ports }],
    landmarks: [],
    edges: [],
  };
  const result = measure(extractGraphColumns(graph, extractHeightSpec(Prisms)), () => reads);
  expect(result.total).toBe(ports.length * 2);
  expect(result.maximum).toBeLessThanOrEqual(2048);
});

it('pauses after 2048 ports while decoding a single container', () => {
  const ports = Array.from({ length: 2049 }, (_, i) => ({
    id: 'p' + i,
    side: 'uMin' as const,
    u: 0,
    v: 0,
    z: i,
  }));
  const graph = {
    containers: [{ id: 'root', parentId: null, ports }],
    nodes: [],
    landmarks: [],
    edges: [],
  };
  const { columns } = drain(extractGraphColumns(graph, extractHeightSpec(Prisms)));
  let reads = 0;
  const portNames = new Proxy(columns.portNames, {
    get(names, key): unknown {
      reads++;
      return Reflect.get(names, key);
    },
  });
  const steps = decodeContainerPorts({ ...columns, portNames });
  expect(steps.next().done).toBe(false);
  expect(reads).toBe(2048);
  expect(steps.next()).toEqual({ done: true, value: [ports] });
  expect(reads).toBe(ports.length);
});

it('encodes only object IDs into an exact UTF-16 buffer in bounded steps', () => {
  const spec = extractHeightSpec(Prisms);
  const empty = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [],
    landmarks: [],
    edges: [],
  };
  const { columns } = drain(extractGraphColumns(empty, spec));
  expect(columns.idOffsets).toEqual(new Uint32Array([0]));
  expect(columns.idUnits).toHaveLength(0);

  const long = '😀'.repeat(5000);
  const graph = {
    ...empty,
    nodes: [{ id: 'a', containerId: 'root' }],
    landmarks: [{ id: long, kind: 'marker', containerId: 'root' }],
  };
  const steps = extractGraphColumns(graph, spec);
  const scans = vi.spyOn(String.prototype, 'charCodeAt');
  let result;
  try {
    result = measure(steps, () => scans.mock.calls.length);
  } finally {
    scans.mockRestore();
  }
  expect(result.maximum).toBe(8192);
  const { idOffsets, idUnits } = result.value.columns;
  expect(idOffsets).toEqual(new Uint32Array([0, 1, 10001]));
  expect(idUnits.buffer.byteLength).toBe(10001 * 2);
  expect(String.fromCharCode(...idUnits)).toBe('a' + long);
});

it.each(['source', 'fragment'])('checks the exact %s height despite a taller neighbor', (limit) => {
  const graph = {
    containers: [
      { id: 'root', parentId: null },
      { id: 'child', parentId: 'root' },
    ],
    nodes: [
      { id: 'short', containerId: limit === 'source' ? 'root' : 'child' },
      { id: 'tall', containerId: 'root', heightEnvelope: 3 },
    ],
    landmarks: [],
    edges: [],
  };
  const snapshot = packScene(layoutGraph(graph, { gap: 1, padding: 1 }).scene);
  expect(snapshot.chunks).toHaveLength(1);
  const port = { id: 'p', side: 'uMin' as const, u: 0, v: 0, z: 1 + 2 ** -25 };
  const nodes = [{ ...snapshot.nodes[0]!, ports: [port] }, snapshot.nodes[1]!];
  const input = limit === 'source' ? graph : undefined;
  expect(() => drain(buildTargetDataFromSnapshot({ ...snapshot, nodes }, true, input))).toThrow(
    /Port above heightEnvelope/,
  );
});

it('yields between nodes and edges and skips empty ports arrays during extraction', () => {
  const fields: Record<string, number> = {};
  let reads = 0;
  for (let i = 0; i < 2048; i++) {
    Object.defineProperty(fields, 'k' + i, {
      enumerable: true,
      get() {
        reads++;
        return i;
      },
    });
  }
  const mixedGraph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null, ports: [] }],
    nodes: [{ id: 'n0', containerId: 'root', attributes: fields, ports: [] }],
    landmarks: [],
    edges: [
      {
        id: 'e0',
        source: { entityId: 'root' },
        target: { entityId: 'n0' },
        directed: true,
        metadata: fields,
      },
    ],
  };
  const spec = extractHeightSpec(Prisms);
  const mixed = measure(extractGraphColumns(mixedGraph, spec), () => reads);
  expect(mixed.total).toBe(4096);
  // Boundary yield between objects and edges keeps a single slice <= 2048 field reads.
  expect(mixed.maximum).toBeLessThanOrEqual(2048);

  // Mass empty ports arrays must bypass rowsWithPorts/portNameSteps (exact single read per row)
  // and take the same number of cooperative yields as a graph with omitted ports.
  let portReads = 0;
  const makeEmptyPorts = () => ({
    get ports() {
      portReads++;
      return [] as const;
    },
  });
  const emptyPortsGraph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null, ...makeEmptyPorts() }],
    nodes: Array.from({ length: 10_000 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'root',
      ...makeEmptyPorts(),
    })),
    landmarks: [],
    edges: [],
  };
  const omittedPortsGraph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: 10_000 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'root',
    })),
    landmarks: [],
    edges: [],
  };
  const countYields = (graph: LayoutGraph) => {
    const steps = extractGraphColumns(graph, spec);
    let yields = 0;
    while (!steps.next().done) {
      yields++;
    }
    return yields;
  };
  const baselineYields = countYields(omittedPortsGraph);
  const emptyYields = countYields(emptyPortsGraph);
  expect(portReads).toBe(1 + 10_000);
  expect(emptyYields).toBe(baselineYields);

  // Many objects each carrying one port must still slice cooperatively with single port reads.
  let massPortZReads = 0;
  const massPortsGraph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: 5_000 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'root',
      heightEnvelope: 1 + 2 ** -25,
      ports: [
        {
          id: 'p0',
          side: 'uMin' as const,
          u: 0,
          v: 0.5,
          get z() {
            massPortZReads++;
            return 1 + 2 ** -25;
          },
        },
      ],
    })),
    landmarks: [],
    edges: [],
  };
  const mass = measure(extractGraphColumns(massPortsGraph, spec), () => massPortZReads);
  expect(mass.total).toBe(5_000);
  expect(mass.maximum).toBeLessThanOrEqual(2048);
});

it('captures container ports and attributes in a single read across cooperative yields', () => {
  const spec = extractHeightSpec(Prisms);
  let containerPortListReads = 0;
  let containerPortZReads = 0;
  let attrValueReads = 0;
  const graph: LayoutGraph = {
    containers: [
      {
        id: 'root',
        parentId: null,
        get ports() {
          containerPortListReads++;
          if (containerPortListReads > 1) {
            return [];
          }
          return [
            {
              id: 'p0',
              side: 'uMin' as const,
              u: 0,
              v: 0.5,
              get z() {
                containerPortZReads++;
                return containerPortZReads === 1 ? 3 : Number.POSITIVE_INFINITY;
              },
            },
          ];
        },
      },
    ],
    nodes: [
      {
        id: 'n0',
        containerId: 'root',
        attributes: {
          get stage() {
            attrValueReads++;
            return attrValueReads === 1 ? 2 : 99;
          },
        },
      },
    ],
    landmarks: [],
    edges: [],
  };
  const extracted = drain(extractGraphColumns(graph, spec));
  expect(containerPortListReads).toBe(1);
  expect(containerPortZReads).toBe(1);
  expect(attrValueReads).toBe(1);
  expect(extracted.columns.containerPorts?.owners).toEqual(new Uint32Array([0]));
  expect(extracted.columns.containerPorts?.coordinates[2]).toBe(3);
  expect(extracted.columns.maximum).toBe(3);

  // An invalid container port z (Infinity) must reject before updating maximum.
  expect(() =>
    drain(
      extractGraphColumns(
        {
          containers: [
            {
              id: 'root',
              parentId: null,
              ports: [{ id: 'bad', side: 'uMin', u: 0, v: 0.5, z: Number.POSITIVE_INFINITY }],
            },
          ],
          nodes: [],
          landmarks: [],
          edges: [],
        },
        spec,
      ),
    ),
  ).toThrow(/Invalid coordinates or side of port/);
});
