import { expect, it } from 'vitest';
import {
  buildLayoutPyramid,
  openPyramidPart,
  type LayoutGraph,
  type LayoutOptions,
  type PyramidPart,
} from '../src/layout.js';
import { encodePyramidPart } from '../src/layout/pyramid-codec.js';
import type { StoredPart } from '../src/layout/pyramid-format.js';
import { decodePyramidPart } from '../src/layout/pyramid-read.js';
import { portalLink } from '../src/layout/layout-graph.js';
import { summaryGraph } from './summary-fixture.js';

const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };

/** Re-encode the modified records with a consistent byte directory and fresh index.
 * A rejection must come from the reader, even for an otherwise valid wire image. */
function probe(graph: LayoutGraph, layout: LayoutOptions = {}, keys = version) {
  const packets = new Map<number, ArrayBuffer>();
  const root = buildLayoutPyramid(graph, { limits, version: keys, layout }, (ref, bytes) => {
    packets.set(ref.partId, bytes);
  });
  const packet = packets.get(root.partId)!;
  openPyramidPart(packet.slice(0), { kind: 'root', ref: root }, limits);
  const result = decodePyramidPart(packet, root, limits);
  return (edit: (part: StoredPart) => void, expected: RegExp) => {
    const input = structuredClone(result);
    edit(input);
    const { ref, buffer } = encodePyramidPart(input, keys, root.partId, limits);
    expect(() => openPyramidPart(buffer, { kind: 'root', ref }, limits)).toThrow(expected);
  };
}

it('checks terminal coverage, part IDs, physical parent anchors and portal coordinates', () => {
  const reject = probe(summaryGraph());
  reject(({ children }) => {
    Object.assign(children[1]!, { firstTerminal: 0 });
  }, /coverage/);
  reject(({ children }) => {
    Object.assign(children[1]!.ref, { partId: children[0]!.ref.partId });
  }, /address/);
  reject(({ children }) => {
    Object.assign(children[0]!, { parentPartId: 12 });
  }, /address/);
  reject(({ children }) => {
    Object.assign(children[1]!.summary.portalLink!.points[1]!, { u: 0 });
  }, /portal/);
  reject(({ children }) => {
    Object.assign(children[0]!.summary.parentOrigin!, { v: 1 });
  }, /portal/);
  reject(({ children }) => {
    Object.assign(children[0]!.summary.leaf!.grid!, { occupied: 0xffffffff });
  }, /grid/);
  reject(({ children }) => {
    Object.assign(children[1]!.summary, { parentId: 'B' });
  }, /primary/);
});

it('counts empty primaries as terminals even though they contribute no objects or cells', () => {
  const graph = summaryGraph();
  const reject = probe({
    ...graph,
    containers: [...graph.containers, { id: 'empty', parentId: 'R' }],
  });
  reject((root) => {
    const children = root.children.filter((c) => c.summary.id !== 'empty');
    expect(children).toHaveLength(2);
    Object.assign(root, { children, childCount: children.length });
  }, /address|coverage/);
});

it('requires a physical lane even when two empty primaries only touch', () => {
  const reject = probe({
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'B', parentId: 'R' },
    ],
    nodes: [],
    landmarks: [],
    edges: [],
  });
  reject(({ children }) => {
    const a = children[0]!.summary.fragment;
    const b = children[1]!.summary;
    const { fragment, parentOrigin, leaf } = b;
    const u = fragment.v === a.v ? a.u + a.spanU : a.u;
    const v = fragment.v === a.v ? a.v : a.v + a.spanV;
    const bounds = { minU: u, minV: v, maxU: u + fragment.spanU, maxV: v + fragment.spanV };
    Object.assign(fragment, { u, v });
    Object.assign(leaf!, { u, v });
    Object.assign(leaf!.grid!, { u: u + 1, v: v + 1 });
    Object.assign(fragment.bounds, bounds);
    Object.assign(b.bounds, bounds);
    Object.assign(
      b.portalLink!,
      portalLink(fragment.fragmentId, 'p:R', u - parentOrigin!.u, v - parentOrigin!.v),
    );
  }, /shelf passage/);
});

it('checks peaks and cell statistics separately from the conservative index', () => {
  const reject = probe(summaryGraph());
  reject(({ summary }) => {
    Object.assign(summary, { meanHeight: summary.meanHeight + 0.1 });
  }, /summary totals/);
  reject(({ summary }) => {
    Object.assign(summary.cells[0]!, { density: 0 });
  }, /density/);
  reject(({ summary }) => {
    const c = summary.cells.find((cell) => cell.blockCount > 0)!;
    Object.assign(c, { blockHeight: c.blockHeight / 2 });
  }, /block mean/);
  reject(({ summary }) => {
    const c = summary.cells.find((cell) => cell.peakOffset !== -1)!;
    Object.assign(c, { peakOffset: -1 });
  }, /peak offset/);
  reject(({ children }) => {
    const summary = children[0]!.summary;
    Object.assign(summary.bounds, { maxHeightZ: 1 });
    Object.assign(summary.fragment.bounds, { maxHeightZ: 1 });
  }, /geometry/);
  reject(({ children }) => {
    Object.assign(children[1]!.summary.peak!.attributes, { metric: 0 });
  }, /summary does not match/);
  reject(({ children }) => {
    Object.assign(children[1]!.summary.peak!, { rank: children[0]!.summary.peak!.rank });
  }, /Duplicate pyramid object/);
});

it('validates exact rows, grid occupancy and the full promoted record', () => {
  const reject = probe({
    containers: [{ id: 'R', parentId: null }],
    nodes: Array.from({ length: 5 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'R',
      attributes: { metric: i ? 0 : 1 },
      ports: [{ id: 'p', u: 0, v: 0, z: 1, side: 'uMin' }],
    })),
    landmarks: [],
    edges: [],
  });
  reject(({ objects }) => {
    Object.assign(objects[1]!, { id: 'R' });
  }, /conflicts with a container/);
  reject(({ objects }) => {
    Object.assign(objects[1]!, { id: objects[2]!.id });
  }, /Duplicate pyramid object/);
  reject(({ objects }) => {
    Object.assign(objects[0]!.ports[0]!, { z: 2 });
  }, /excludes a port/);
  reject(({ objects }) => {
    Object.assign(objects[0]!, { u: 2 });
  }, /occupied grid/);
  reject(({ objects }) => {
    Object.assign(objects[0]!, { height: 0.1 });
  }, /grid does not match/);
  reject(({ summary }) => {
    Object.assign(summary.peak!, { rank: 0xffffffff });
  }, /summary does not match/);
});

it('matches near supports to the exposed leaf grid and the complete child cut', () => {
  const graph = {
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
    ],
    nodes: ['a', 'b'].map((id) => ({ id, containerId: 'A' })),
    landmarks: [],
    edges: [],
  };
  const unary = probe(graph);
  unary(({ summary }) => {
    // Both footprints remain disjoint, inside the cell and equal in area.
    expect([...summary.cells[0]!.runs]).toEqual([1, 1, 1, 1, 2, 2]);
    summary.cells[0]!.runs[4] = 1;
  }, /grid differs/);
  unary(({ children }) => {
    children[0]!.summary.cells[0]!.runs[4] = 1;
  }, /occupied grid/);
  const siblings = probe({
    ...graph,
    containers: [...graph.containers, { id: 'B', parentId: 'R' }],
  });
  siblings(({ summary }) => {
    const cell = summary.cells.find((c) => c.count === 2)!;
    cell.runs[4] = 1;
  }, /supports differ/);
});

it('rejects far supports outside the cell or inconsistent with the exposed children', () => {
  const reject = probe({
    containers: [{ id: 'R', parentId: null }],
    nodes: Array.from({ length: 270 }, (_, i) => ({ id: 'n' + i, containerId: 'R' })),
    landmarks: [],
    edges: [],
  });
  reject(({ summary }) => {
    const cell = summary.cells.find((c) => c.runs.length)!;
    expect(cell.far).toBe(true);
    cell.runs[2] = cell.spanU + 1;
  }, /outside/);
  reject(({ summary }) => {
    const cell = summary.cells.find((c) => c.runs.length)!;
    Object.assign(cell, { runs: new Float64Array() });
  }, /residual coverage/);
  reject(({ children }) => {
    Object.assign(children[0]!.summary, { tileU: 0xffffffff });
  }, /tile address/);
  for (const width of [4, 8]) {
    reject(({ summary }) => {
      const { runs } = summary.cells[1]!;
      expect([...runs]).toEqual([9, 1, 7, 7, 0, 1]);
      if (width === 8) {
        runs[0] = 8;
      }
      runs[2] = width;
    }, /blocks contradict/);
  }
  reject(({ children }) => {
    // This technical branch has no grid of its own. Its parent owns the slots.
    children[0]!.summary.cells[0]!.runs[4] = 1;
  }, /occupied grid/);
});

it('retains the known child footprint next to a far sibling with hidden members', () => {
  const reject = probe({
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'B', parentId: 'R' },
    ],
    nodes: Array.from({ length: 271 }, (_, i) => ({
      id: 'n' + i,
      containerId: i < 270 ? 'A' : 'B',
    })),
    landmarks: [],
    edges: [],
  });
  reject(({ summary, children }) => {
    expect(children[0]!.summary.cells[0]!.far).toBe(true);
    const { u, v } = children[1]!.summary.peak!;
    const cell = summary.cells.find((c) => c.runs[0] === u && c.runs[1] === v)!;
    expect(cell.occupiedArea).toBe(1);
    cell.runs[0] = u + 1;
  }, /blocks contradict/);
});

const farSiblings = {
  containers: [
    { id: 'R', parentId: null },
    { id: 'A', parentId: 'R' },
    { id: 'B', parentId: 'R' },
  ],
  nodes: Array.from({ length: 270 }, (_, i) => ({
    id: 'n' + i,
    containerId: 'A',
    attributes: { metric: i === 0 ? 1 : i < 136 ? 0 : 0.5 },
  })),
  landmarks: [],
  edges: [],
};

it.each([4, 190])('retains the full extent of nested far blocks at gap %d', (gap) => {
  const reject = probe(farSiblings, { gap, padding: 8, minFreeSlots: 0, reserveRatio: 0 });
  reject(({ summary }) => {
    const cell = summary.cells.find((c) => c.u === 16 && c.v === (gap === 4 ? 8 : 0))!;
    expect(cell.blockCount).toBe(gap === 4 ? 16 : 32);
    cell.runs[2] = gap === 4 ? 6 : 8;
  }, /blocks contradict/);
  reject(({ children }) => {
    const cell = children[0]!.summary.cells[1]!;
    expect([...cell.runs]).toEqual([9, 1, 7, 7, 0, 1]);
    cell.runs[2] = 6;
  }, /occupied grid/);
});

it('keeps far votes local even where both grids straddle cell boundaries', () => {
  const reject = probe(farSiblings, { gap: 4, padding: 2, minFreeSlots: 0, reserveRatio: 0 });
  reject(({ summary }) => {
    const cell = summary.cells[7]!;
    expect([...cell.runs]).toEqual([17, 9, 7, 7, 0, 1]);
    cell.runs[2] = 6;
  }, /blocks contradict/);
  reject(({ summary }) => {
    const values = (i: number) => {
      const { count, blockHeight, heightSum, meanHeight, maxHeight } = summary.cells[i]!;
      expect(count).toBe(16);
      return { blockHeight, heightSum, meanHeight, maxHeight };
    };
    const low = values(7);
    const high = values(17);
    expect(low.blockHeight).toBeLessThan(high.blockHeight);
    Object.assign(summary.cells[7]!, high);
    Object.assign(summary.cells[17]!, low);
  }, /contradict child votes/);
});

it('bounds multiple clipped contacts by their own child even across grid lines', () => {
  const reject = probe(
    {
      ...farSiblings,
      nodes: [
        { id: 'a0', containerId: 'A', footprint: [250, 1] },
        { id: 'a1', containerId: 'A', footprint: [250, 1], attributes: { metric: 0.75 } },
        { id: 'a2', containerId: 'A', attributes: { metric: 1 } },
        { id: 'b', containerId: 'B', attributes: { metric: 0.5 } },
      ],
    },
    { gap: 140, padding: 2 },
  );
  reject(({ summary, children }) => {
    const cell = summary.cells[2]!;
    expect(cell).toMatchObject({ u: 52, count: 0, blockCount: 2 });
    Object.assign(cell, { blockHeight: children[1]!.summary.peak!.height });
  }, /contradict child votes/);
});

it('keeps global node ranks before landmark ranks in compact entity tables', () => {
  const reject = probe({
    containers: [{ id: 'R', parentId: null }],
    nodes: [{ id: 'n', containerId: 'R' }],
    landmarks: [{ id: 'm', containerId: 'R', kind: 'site' }],
    edges: [],
  });
  reject(({ objects, summary }) => {
    for (const row of [...objects, summary.peak!]) {
      Object.assign(row, { rank: 1 - row.rank });
    }
  }, /nodes before landmarks/);
});

it('opens each level of mixed shelves with a split direct branch and empty unary leaves', () => {
  const root = { id: 'R', parentId: null };
  const containers = Array.from({ length: 15 }, (_, i) => ({ id: 'C' + i, parentId: 'R' }));
  const graph: LayoutGraph = {
    containers: [root, ...containers, { id: 'empty', parentId: 'C0' }],
    nodes: Array.from({ length: 260 }, (_, i) => ({ id: 'n' + i, containerId: 'R' })),
    landmarks: containers.slice(1).map(({ id }, i) => ({
      id: 'p:' + id,
      containerId: id,
      kind: 'site',
      footprint: [i + 2, i + 1],
      heightEnvelope: 3.01,
      ports: [{ id: 'p', u: 0, v: 0, z: 3.01, side: 'uMin' }],
    })),
    edges: [],
  };
  const packets = new Map<number, ArrayBuffer>();
  const layout = { origin: { u: -1_000_000, v: 1_000_000 }, gap: 1, padding: 1, minFreeSlots: 0 };
  const ref = buildLayoutPyramid(graph, { limits, version, layout }, (r, bytes) => {
    packets.set(r.partId, bytes);
  });
  const queue = [openPyramidPart(packets.get(ref.partId)!, { kind: 'root', ref }, limits)];
  const direct = queue[0]!.children.at(-1)!;
  expect(direct.childCount).toBeGreaterThan(1);
  expect(direct.summary.leaf!.id).toBe('b:R');
  const ids = new Set<string>();
  for (const part of queue) {
    for (const entry of part.children) {
      queue.push(openPyramidPart(packets.get(entry.ref.partId)!, { kind: 'child', entry }, limits));
    }
    for (const obj of part.objects) {
      ids.add(obj.id);
    }
  }
  expect(queue.length).toBe(packets.size);
  expect(ids.size).toBe(graph.nodes.length + graph.landmarks.length);
});

it.each(['leaf', 'grid'])('requires the terminal %s before the next sibling', (table) => {
  const grid = table === 'grid';
  const reject = probe(
    {
      containers: [
        { id: 'R', parentId: null },
        { id: 'A', parentId: 'R' },
        { id: 'C', parentId: 'A' },
        { id: 'B', parentId: 'R' },
      ],
      nodes: grid ? [{ id: 'n', containerId: 'C' }] : [],
      landmarks: [],
      edges: [],
    },
    { minFreeSlots: 0 },
  );
  reject(({ children }) => {
    const { ref, size } = children[0]!;
    expect(children.map((child) => child.ref.partId)).toEqual([1, 3]);
    const key = grid ? 'grids' : 'leaves';
    expect(size[key]).toBe(1);
    size[key]--;
    Object.assign(ref, {
      byteLength: ref.byteLength - (grid ? 32 : 40),
      recordCount: ref.recordCount - 1,
    });
  }, /reference size/);
});

it('budgets supports for the remaining objects below a far summary', () => {
  const branches = Array.from({ length: 8 }, (_, i) => ({ id: 'C' + i, parentId: 'A' }));
  const reject = probe({
    containers: [{ id: 'R', parentId: null }, { id: 'A', parentId: 'R' }, ...branches],
    nodes: Array.from({ length: 264 }, (_, i) => ({ id: 'n' + i, containerId: 'C' + (i % 8) })),
    landmarks: [],
    edges: [],
  });
  reject(({ children }) => {
    const { summary, childCount, size, ref } = children[0]!;
    expect(childCount).toBe(8);
    expect(summary.cells[0]!.far).toBe(true);
    // Keep only the runs and copies already visible on A. The eight peaks
    // cannot cover 264 objects without a single support in their summaries.
    const own = summary.cells.reduce((sum, cell) => sum + cell.runs.length / 6, 0);
    const runs = size.runs - own;
    const copies = size.copies - own;
    size.runs = own;
    size.copies = own;
    Object.assign(ref, {
      byteLength: ref.byteLength - 48 * runs,
      recordCount: ref.recordCount - runs - copies,
    });
  }, /reference size/);
});

it.each([
  {
    ids: ['1', 'AA', 'B', 'C'],
    keys: { source: 'dem', view: 'prisms', data: '1', access: 'public', layout: 'grid' },
    bytes: 106,
    padding: 8,
  },
  { ids: ['R', 'A', 'B'], keys: version, bytes: 94, padding: 0 },
])(
  'requires both logical and physical names in a $bytes-byte dictionary',
  ({ ids, keys, bytes, padding }) => {
    const reject = probe(
      {
        containers: ids.map((id, i) => ({ id, parentId: ids[i - 1] ?? null })),
        nodes: [],
        landmarks: [],
        edges: [],
      },
      {},
      keys,
    );
    reject(({ children }) => {
      const { ref, size } = children[0]!;
      expect(size.stringBytes).toBe(bytes);
      // B and p:B require 16 bytes even if alignment hides the missing code unit.
      size.stringBytes -= 2;
      Object.assign(ref, { byteLength: ref.byteLength - padding });
    }, /reference size/);
  },
);

it('matches a single new physical name to an existing logical name', () => {
  const reject = probe({
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: version.source, parentId: 'A' },
    ],
    nodes: [],
    landmarks: [],
    edges: [],
  });
  reject(({ children }) => {
    const { ref, size } = children[0]!;
    // The logical ID is already in the dictionary. No known base
    // can produce a fragment 32 code units longer.
    size.stringBytes += 64;
    Object.assign(ref, { byteLength: ref.byteLength + 64 });
  }, /reference size/);
});

it('cannot reuse the same shortest logical ID for two physical names', () => {
  const reject = probe(
    {
      containers: [
        { id: '1', parentId: null },
        { id: 'AA', parentId: '1' },
        { id: 'p:1', parentId: 'AA' },
        { id: 'grid', parentId: 'AA' },
      ],
      nodes: [],
      landmarks: [],
      edges: [],
    },
    {},
    { source: 'demo', view: 'prisms', data: '1', access: 'public', layout: 'grid' },
  );
  reject(({ children }) => {
    const { ref, size } = children[0]!;
    // Both names already exist in the dictionary. The two shortest
    // available fragments need 14 and 16 bytes, respectively.
    expect(size.stringBytes).toBe(122);
    size.stringBytes -= 2;
    Object.assign(ref, { byteLength: ref.byteLength - 8 });
  }, /reference size/);
});

it('counts only the new portals when a nested shelf branches again', () => {
  const reject = probe({
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'B', parentId: 'R' },
      { id: 'C', parentId: 'A' },
      { id: 'D', parentId: 'A' },
    ],
    nodes: [],
    landmarks: [],
    edges: [],
  });
  reject(({ children }) => {
    const branch = children.find((c) => c.summary.id === 'A')!;
    expect(branch.childCount).toBe(2);
    // Drop both four-point links while leaving the incoming portal intact.
    Object.assign(branch.ref, { byteLength: branch.ref.byteLength - 2 * (32 + 4 * 16) });
  }, /reference size/);
});

it('rejects references inconsistent with known terminal records and wrapper portals', () => {
  const containers = [
    { id: 'R', parentId: null },
    { id: 'A', parentId: 'R' },
    { id: 'B', parentId: 'R' },
  ];
  const reject = probe({
    containers,
    nodes: [{ id: 'A0', containerId: 'A' }],
    landmarks: [],
    edges: [],
  });
  for (const index of [0, 1]) {
    for (const key of ['byteLength', 'recordCount'] as const) {
      reject(({ children }) => {
        const { ref } = children[index]!;
        Object.assign(ref, { [key]: ref[key] + (key === 'byteLength' ? 8 : 1) });
      }, /reference size/);
    }
  }
  const chain = probe({
    containers: [...containers.slice(0, 2), { id: 'B', parentId: 'A' }],
    nodes: [],
    landmarks: [],
    edges: [],
  });
  for (const size of [
    { byteLength: 956 },
    { recordCount: 45 },
    // The existing dictionary has no free pair X, p:X for the child.
    { byteLength: 1004, recordCount: 47 },
  ]) {
    chain(({ children }) => {
      Object.assign(children[0]!.ref, size);
    }, /reference size/);
  }
});

it('counts the complete owner repeated by every technical child', () => {
  const ports = Array.from({ length: 512 }, (_, i) => ({
    id: 'p' + i,
    side: 'uMin' as const,
    u: 0,
    v: i / 513,
    z: 0,
  }));
  const reject = probe({
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R', ports },
    ],
    nodes: Array.from({ length: 257 }, (_, i) => ({ id: 'n' + i, containerId: 'A' })),
    landmarks: [],
    edges: [],
  });
  for (const size of [{ byteLength: 32_000 }, { recordCount: 1400 }]) {
    reject(({ children }) => {
      const child = children[0]!;
      expect(child.childCount).toBe(2);
      // The three copies of the ports alone take 49,152 bytes and 1,536 rows.
      Object.assign(child.ref, size);
    }, /reference size/);
  }
});

it('budgets both dimensions for a complete choice of child kinds', () => {
  const root = [
    { id: 'R', parentId: null },
    { id: 'A', parentId: 'R' },
  ];
  const containers = [...root, { id: 'C', parentId: 'A' }, { id: 'D', parentId: 'A' }];
  const empty = { edges: [], landmarks: [] };
  const checkSize = (
    graph: LayoutGraph,
    byteLength: number,
    recordCount: number,
    layout?: LayoutOptions,
  ) => {
    probe(graph, layout)(({ children }) => {
      Object.assign(children[0]!.ref, { byteLength, recordCount });
    }, /reference size/);
  };
  // An 8x8 grid cell can cover at most 64 units of area, even with one member.
  checkSize(
    { ...empty, containers, nodes: [{ id: 'a', containerId: 'C', footprint: [64, 64] }] },
    16_000,
    160,
    { minFreeSlots: 0 },
  );
  // An alternative to a second primary must include the direct leaf.
  checkSize(
    { ...empty, containers, nodes: ['n0', 'n1'].map((id) => ({ id, containerId: 'C' })) },
    2136,
    77,
  );
  // Every branch needs either the physical crossing or the owner's ports.
  const ports = Array.from({ length: 6 }, (_, i) => ({
    id: 'q' + i,
    side: 'uMin' as const,
    u: 0,
    v: i / 7,
    z: 0,
  }));
  checkSize(
    {
      ...empty,
      nodes: [],
      containers: [
        root[0]!,
        { ...root[1]!, ports },
        ...Array.from({ length: 9 }, (_, i) => ({ id: 'c' + i, parentId: 'A' })),
      ],
    },
    2000,
    72,
  );
});

it('accounts for the length of a reused logical name when a wrapper has one spare word', () => {
  const keys = { source: 'demo', view: 'prisms', data: '1', access: 'public', layout: 'grid' };
  const chain = (ids: string[]) =>
    probe(
      {
        containers: ids.map((id, i) => ({ id, parentId: ids[i - 1] ?? null })),
        edges: [],
        nodes: [],
        landmarks: [],
      },
      {},
      keys,
    );
  // The shortest available base is p:1. One new word must fit p:p:1.
  chain(['1', 'AA', 'p:1', 'B']);
  chain(['1', 'AA', 'B'])(({ children }) => {
    Object.assign(children[0]!.ref, { byteLength: 1060, recordCount: 46 });
  }, /reference size/);
});

it('preserves the physical owner and extent of a coincident wrapper', () => {
  const reject = probe({
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'B', parentId: 'A' },
    ],
    nodes: [{ id: 'n', containerId: 'B' }],
    landmarks: [],
    edges: [],
  });
  reject(({ summary, children }) => {
    for (const s of [summary, children[0]!.summary]) {
      Object.assign(s.peak!, { containerId: 'A', fragmentId: 'p:A' });
    }
  }, /wrapper/);
  reject(({ children }) => {
    Object.assign(children[0]!.summary, { extent: 3 });
  }, /wrapper/);
});

it('distinguishes a direct owner from an inset descendant at a mixed shelf', () => {
  const reject = probe({
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'B', parentId: 'A' },
    ],
    nodes: [{ id: 'a', containerId: 'A' }],
    landmarks: [],
    edges: [],
  });
  reject(({ summary, children }) => {
    for (const s of [summary, children[0]!.summary]) {
      expect(s.peak!.origin).toEqual({ u: 0, v: 0 });
      Object.assign(s.peak!, { containerId: 'C', fragmentId: 'p:C' });
    }
  }, /peak owner/);
});

it('accounts for distinct terminal IDs and the supports of a near expansion', () => {
  const containers = [
    { id: 'R', parentId: null },
    { id: 'A', parentId: 'R' },
    { id: 'B', parentId: 'R' },
  ];
  const terminal = probe({
    containers,
    nodes: Array.from({ length: 24 }, (_, i) => ({
      id: String.fromCharCode(97 + i),
      containerId: 'A',
    })),
    landmarks: [],
    edges: [],
  });
  terminal(({ children }) => {
    // Some IDs already occur in the version. The 24 names cannot fit
    // into the 12 remaining dictionary slots.
    Object.assign(children[0]!.ref, { recordCount: 161 });
  }, /reference size/);
  const split = probe(
    {
      containers: [...containers, { id: 'C', parentId: 'A' }, { id: 'D', parentId: 'A' }],
      nodes: [{ id: 'a', containerId: 'C' }],
      landmarks: [],
      edges: [],
    },
    { minFreeSlots: 0 },
  );
  for (const limit of [{ byteLength: 2152 }, { recordCount: 76 }]) {
    split(({ children }) => {
      expect(children[0]!.summary.cells[0]!.far).toBe(false);
      Object.assign(children[0]!.ref, limit);
    }, /reference size/);
  }
});

it('requires a lane between exact objects even with matching support and index', () => {
  const reject = probe({
    containers: [{ id: 'R', parentId: null }],
    nodes: ['a', 'b'].map((id) => ({ id, containerId: 'R', footprint: [2, 1] as const })),
    landmarks: [],
    edges: [],
  });
  reject(({ objects, summary }) => {
    Object.assign(objects[1]!, { v: 2 });
    summary.cells[0]!.runs[7] = 2;
  }, /object passage/);
});

it('checks centered and intersecting height votes exposed by the child cut', () => {
  const containers = [
    { id: 'R', parentId: null },
    { id: 'A', parentId: 'R' },
    { id: 'B', parentId: 'R' },
  ];
  const far = probe({
    containers,
    nodes: [
      { id: 'a', containerId: 'A', footprint: [250, 1] },
      { id: 'b', containerId: 'B', attributes: { metric: 1 } },
    ],
    landmarks: [],
    edges: [],
  });
  far(({ summary }) => {
    const cell = summary.cells[1]!;
    expect(cell).toMatchObject({ far: true, count: 0, blockCount: 1 });
    expect(cell.blockHeight).toBeGreaterThan(0);
    Object.assign(cell, { blockHeight: 0 });
  }, /contact heights/);

  const near = probe({
    containers: [...containers, { id: 'C', parentId: 'R' }],
    nodes: ['A', 'B', 'C'].map((containerId, i) => ({
      id: 'n' + i,
      containerId,
      attributes: { metric: [1, 0, 0.5][i]! },
    })),
    landmarks: [],
    edges: [],
  });
  function swap({ summary }: PyramidPart) {
    const a = summary.cells[1]!;
    const b = summary.cells[2]!;
    expect(a.blockHeight).not.toBe(b.blockHeight);
    for (const key of ['heightSum', 'meanHeight', 'maxHeight', 'blockHeight'] as const) {
      const value = a[key];
      Object.assign(a, { [key]: b[key] });
      Object.assign(b, { [key]: value });
    }
  }
  near(swap, /contradict child votes/);
  for (const gap of [3, 140]) {
    const paired = probe(
      {
        containers: [...containers, { id: 'C', parentId: 'R' }],
        nodes: [1, 0, 1, 0.75, 1, 0].map((metric, i) => ({
          id: 'n' + i,
          containerId: 'ABC'[i >> 1]!,
          attributes: { metric },
        })),
        landmarks: [],
        edges: [],
      },
      { gap },
    );
    paired(swap, /contradict child votes/);
  }
});

for (const [width, gap] of [
  [80, 140],
  [250, 140],
  [250, 3],
] as const) {
  it('checks contact heights across a child of width ' + width + ' with gap ' + gap, () => {
    const contact = probe(
      {
        containers: [
          { id: 'R', parentId: null },
          { id: 'A', parentId: 'R' },
          { id: 'B', parentId: 'R' },
        ],
        nodes: [
          { id: 'a0', containerId: 'A', footprint: [width, 1] },
          { id: 'a1', containerId: 'A', attributes: { metric: 0.5 } },
          { id: 'b', containerId: 'B', attributes: { metric: 1 } },
        ],
        landmarks: [],
        edges: [],
      },
      { gap },
    );
    contact(({ summary, children }) => {
      const cell = summary.cells[1]!;
      expect(cell).toMatchObject({ far: true, count: 0, blockCount: 1 });
      expect(cell.blockHeight).toBeGreaterThan(0);
      // A real height in this cut, but not on this continuous contact.
      Object.assign(cell, { blockHeight: children[0]!.summary.peak!.height });
    }, /contact edges|contradict child votes/);
    if (width === 250) {
      contact(({ summary }) => {
        const cell = summary.cells[1]!;
        expect(cell.runs[3]).toBe(1);
        cell.runs[3] = 2;
      }, /coverage/);
      contact(({ summary }) => {
        const runs = summary.cells[1]!.runs;
        runs[1] = runs[1]! + 1;
      }, /contradict child footprints/);
      contact(({ children }) => {
        const cell = children[0]!.summary.cells[2]!;
        expect(cell).toMatchObject({ far: true, count: 0, blockCount: 1 });
        Object.assign(cell, { blockHeight: 0 });
      }, /contact/);
    }
  });
}

it('bounds contacts by the heights of the remaining centers', () => {
  for (const [first, last, padding] of [
    [250, 1, 2],
    [80, 78, 13],
  ] as const) {
    const reject = probe(
      {
        containers: [
          { id: 'R', parentId: null },
          { id: 'A', parentId: 'R' },
          { id: 'B', parentId: 'R' },
        ],
        nodes: [first, 1, last].map((width, i) => ({
          id: 'a' + i,
          containerId: 'A',
          footprint: [width, 1] as const,
          attributes: { metric: Number(i === 1) },
        })),
        edges: [],
        landmarks: [],
      },
      { gap: 140, padding },
    );
    reject(({ summary, children }) => {
      const cell = first === 250 ? children[0]!.summary.cells[8]! : summary.cells[1]!;
      expect(cell).toMatchObject({ far: true, count: 0, blockCount: 1 });
      Object.assign(cell, { blockHeight: 0 });
    }, /contact/);
  }
});

it.each([0, 0.75])('checks a near group split across parent cells with metric %d', (metric) => {
  const reject = probe(
    {
      containers: [
        { id: 'R', parentId: null },
        { id: 'A', parentId: 'R' },
        { id: 'B', parentId: 'R' },
      ],
      nodes: [
        { id: 'a0', containerId: 'A', footprint: [80, 1] },
        { id: 'a1', containerId: 'A', attributes: { metric: 1 } },
        { id: 'a2', containerId: 'A', footprint: [78, 1], attributes: { metric } },
        { id: 'b', containerId: 'B', attributes: { metric: 0.5 } },
      ],
      edges: [],
      landmarks: [],
    },
    { gap: 140, padding: 13 },
  );
  reject(({ summary, children }) => {
    // The distant member of B has a height that neither member of A can supply.
    const cell = summary.cells[1]!;
    expect(cell).toMatchObject({ far: true, count: 0, blockCount: 1 });
    Object.assign(cell, { blockHeight: children[1]!.summary.peak!.height });
  }, /contact edges|contradict child votes/);
});

it.each([
  { name: 'distant centers', gap: 20, widths: [1, 1], missing: [352, 10] },
  { name: 'a far peak', gap: 1, widths: [250], missing: [1008, 28] },
])('checks both sizes against the child tables for $name', ({ gap, widths, missing }) => {
  const reject = probe(
    {
      containers: [
        { id: 'R', parentId: null },
        { id: 'A', parentId: 'R' },
        { id: 'C', parentId: 'A' },
        { id: 'D', parentId: 'A' },
      ],
      nodes: widths.map((w, i) => ({
        id: widths.length === 1 ? 'a' : i ? 'y' : 'x',
        containerId: i ? 'D' : 'C',
        footprint: [w, 1],
      })),
      edges: [],
      landmarks: [],
    },
    { gap, padding: gap === 1 ? 1 : 2, minFreeSlots: 0 },
  );
  reject(({ children }) => {
    const { ref } = children[0]!;
    Object.assign(ref, {
      byteLength: ref.byteLength - missing[0]!,
      recordCount: ref.recordCount - missing[1]!,
    });
  }, /reference size/);
});

it.each(['names', 'leaf', 'extra records'])(
  'checks the actual child layout including $0',
  (detail) => {
    const names = detail === 'names';
    const reject = probe(
      {
        containers: names
          ? ['1', 'AA', 'B', 'C'].map((id, i, ids) => ({ id, parentId: ids[i - 1] ?? null }))
          : [
              { id: 'R', parentId: null },
              { id: 'A', parentId: 'R' },
              ...(detail === 'leaf' ? [{ id: 'C', parentId: 'A' }] : []),
              { id: 'B', parentId: 'R' },
            ],
        nodes: detail === 'extra records' ? ['s', 'v'].map((id) => ({ id, containerId: 'A' })) : [],
        landmarks: [],
        edges: [],
      },
      detail === 'leaf' ? { minFreeSlots: 0 } : {},
      names
        ? { source: 'dem', view: 'prisms', data: '1', access: 'public', layout: 'grid' }
        : version,
    );
    reject(({ children }) => {
      const ref = children.find((c) => c.summary.id === (names ? 'AA' : 'A'))!.ref;
      const [bytes, records] = names
        ? ([-8, 0] as const)
        : detail === 'leaf'
          ? ([-40, -1] as const)
          : ([400, 100] as const);
      Object.assign(ref, {
        byteLength: ref.byteLength + bytes,
        recordCount: ref.recordCount + records,
      });
    }, /reference size/);
  },
);

for (const far of [false, true]) {
  const widths = far ? [250, 1, 1] : [80, 1, 78];
  const changedContact = () =>
    probe(
      {
        containers: [
          { id: 'R', parentId: null },
          { id: 'A', parentId: 'R' },
          { id: 'B', parentId: 'R' },
        ],
        nodes: widths.map((width, i) => ({
          id: 'a' + i,
          containerId: 'A',
          footprint: [width, 1],
          attributes: { metric: [0, 1, 0.5][i]! },
        })),
        edges: [],
        landmarks: [],
      },
      { gap: 140, padding: far ? 2 : 13 },
    );
  it(
    'keeps one height along a continuous footprint across a ' + (far ? 'far' : 'near') + ' child',
    () => {
      changedContact()(({ summary, children }) => {
        const cells = far ? children[0]!.summary.cells : summary.cells;
        const source = cells[far ? 0 : 9]!;
        const dest = cells[far ? 8 : 1]!;
        expect(dest.blockHeight).not.toBe(source.blockHeight);
        Object.assign(dest, { blockHeight: source.blockHeight });
      }, /contact|votes/);
    },
  );
  if (far) {
    it('checks a single clipped footprint with a center among multiple residual objects', () => {
      changedContact()(({ summary }) => {
        const c = summary.cells[5]!;
        expect(c).toMatchObject({ count: 1, occupiedArea: 25 });
        c.runs[3] = 2;
      }, /coverage|footprint/);
    });
  }
}

it('checks the exact area of a single contact with its center in the cell', () => {
  const reject = probe(
    {
      containers: [
        { id: 'R', parentId: null },
        { id: 'A', parentId: 'R' },
        { id: 'B', parentId: 'R' },
      ],
      nodes: [
        { id: 'a0', containerId: 'A', footprint: [250, 1], attributes: { metric: 1 } },
        { id: 'a1', containerId: 'A' },
        { id: 'a2', containerId: 'A', footprint: [1, 28] },
      ],
      edges: [],
      landmarks: [],
    },
    { gap: 140 },
  );
  reject(({ children }) => {
    const cell = children[0]!.summary.cells[17]!;
    expect(cell).toMatchObject({ occupiedArea: 1, count: 1, blockCount: 1 });
    cell.runs[2] = 2;
  }, /coverage/);
});
