import { expect, it } from 'vitest';
import {
  buildLayoutPyramid,
  openPyramidPart,
  type LayoutGraph,
  type LayoutOptions,
} from '../src/layout.js';
import { encodePyramidPart } from '../src/layout/pyramid-codec.js';
import type { InternalPyramidPart } from '../src/layout/pyramid-format.js';
import { decodePyramidPart } from '../src/layout/pyramid-read.js';
import { broad, summaryGraph } from './summary-fixture.js';

const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };

/** Re-encode modified records with a consistent byte directory and fresh index.
 * A rejection must come from the reader/validator, even for an otherwise valid wire image. */
function probe(graph: LayoutGraph, layout: LayoutOptions = {}, keys = version) {
  const packets = new Map<number, ArrayBuffer>();
  const root = buildLayoutPyramid(graph, { limits, version: keys, layout }, (ref, bytes) => {
    packets.set(ref.partId, bytes);
  });
  const packet = packets.get(root.partId)!;
  openPyramidPart(packet.slice(0), { kind: 'root', ref: root }, limits);
  const result = decodePyramidPart(packet, root);
  return {
    accept: (edit: (part: InternalPyramidPart) => void) => {
      const input = structuredClone(result);
      edit(input);
      const { ref, buffer } = encodePyramidPart(input, keys, root.partId, limits);
      return openPyramidPart(buffer, { kind: 'root', ref }, limits);
    },
    reject: (edit: (part: InternalPyramidPart) => void, expected: RegExp) => {
      const input = structuredClone(result);
      edit(input);
      const { ref, buffer } = encodePyramidPart(input, keys, root.partId, limits);
      expect(() => openPyramidPart(buffer, { kind: 'root', ref }, limits)).toThrow(expected);
    },
  };
}

it('checks terminal coverage, part IDs, physical parent anchors and portal ownership', () => {
  const { reject } = probe(summaryGraph());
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
    Object.assign(children[1]!.summary.portalLink!, { points: [] });
  }, /portal/);
  reject(({ children }) => {
    Object.assign(children[1]!.summary.portalLink!, { parentId: 'other' });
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
  const { reject } = probe({
    ...graph,
    containers: [...graph.containers, { id: 'empty', parentId: 'R' }],
  });
  reject((root) => {
    const children = root.children.filter((c) => c.summary.id !== 'empty');
    expect(children).toHaveLength(2);
    Object.assign(root, { children, childCount: children.length });
  }, /address|coverage/);
});

it('rejects overlapping sibling primaries while allowing layout-neutral touching primaries and portals', () => {
  const { accept, reject } = probe({
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'B', parentId: 'R' },
    ],
    nodes: [],
    landmarks: [],
    edges: [],
  });
  // Layout-neutral wire contract: touching primaries, arbitrary non-empty portals,
  // and custom fragment IDs are valid so future PlacementMode strategies work cleanly.
  const touching = accept(({ summary, children }) => {
    const a = children[0]!.summary.fragment;
    const b = children[1]!.summary;
    const u = a.u + a.spanU;
    const v = a.v;
    const bounds = { minU: u, minV: v, maxU: u + b.fragment.spanU, maxV: v + b.fragment.spanV };
    const needMaxU = Math.max(summary.fragment.u + summary.fragment.spanU, bounds.maxU);
    Object.assign(summary.fragment, { spanU: needMaxU - summary.fragment.u });
    Object.assign(summary.fragment.bounds, { maxU: needMaxU });
    Object.assign(summary.bounds, { maxU: needMaxU });
    Object.assign(b.fragment, { u, v, fragmentId: 'custom:B' });
    Object.assign(b.leaf!, { id: 'custom:B', u, v });
    Object.assign(b.leaf!.grid!, { u: u + 1, v: v + 1 });
    Object.assign(b.fragment.bounds, bounds);
    Object.assign(b.bounds, bounds);
    Object.assign(b.portalLink!, {
      childId: 'custom:B',
      parentId: summary.fragment.fragmentId,
      points: [{ u: u - summary.fragment.u, v: v - summary.fragment.v }],
    });
  });
  expect(touching.children[1]!.summary.fragment.fragmentId).toBe('custom:B');

  reject(({ children }) => {
    const a = children[0]!.summary.fragment;
    const b = children[1]!.summary;
    const u = a.u + a.spanU - 1;
    const v = a.v;
    const bounds = { minU: u, minV: v, maxU: u + b.fragment.spanU, maxV: v + b.fragment.spanV };
    Object.assign(b.fragment, { u, v });
    Object.assign(b.leaf!, { u, v });
    Object.assign(b.leaf!.grid!, { u: u + 1, v: v + 1 });
    Object.assign(b.fragment.bounds, bounds);
    Object.assign(b.bounds, bounds);
  }, /Overlapping/);
});

it('checks peaks and cell statistics separately from the conservative index', () => {
  const { reject } = probe(summaryGraph());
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

it('validates exact rows, disjointness, ports, heights and promoted record on terminals', () => {
  const { reject } = probe({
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
    Object.assign(objects[0]!, { height: 0.1 });
  }, /grid does not match/);
  reject(({ objects }) => {
    Object.assign(objects[1]!, { u: objects[0]!.u, v: objects[0]!.v });
  }, /object order|Overlapping/);
  reject(({ summary }) => {
    Object.assign(summary.peak!, { rank: 0xffffffff });
  }, /summary does not match/);
});

it('matches near supports and votes to the complete child cut', () => {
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
  unary.reject(({ summary }) => {
    expect([...summary.cells[0]!.runs]).toEqual([1, 1, 1, 1, 2, 2]);
    summary.cells[0]!.runs[4] = 1;
  }, /grid differs/);

  const siblings = probe({
    ...graph,
    containers: [...graph.containers, { id: 'B', parentId: 'R' }],
  });
  siblings.reject(({ summary }) => {
    const cell = summary.cells.find((c) => c.count === 2)!;
    cell.runs[4] = 1;
  }, /supports differ/);

  const near = probe({
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'B', parentId: 'R' },
      { id: 'C', parentId: 'R' },
    ],
    nodes: ['A', 'B', 'C'].map((containerId, i) => ({
      id: 'n' + i,
      containerId,
      attributes: { metric: [1, 0, 0.5][i]! },
    })),
    landmarks: [],
    edges: [],
  });
  near.reject(({ summary }) => {
    const a = summary.cells[1]!;
    const b = summary.cells[2]!;
    expect(a.blockHeight).not.toBe(b.blockHeight);
    for (const key of ['heightSum', 'meanHeight', 'maxHeight', 'blockHeight'] as const) {
      const value = a[key];
      Object.assign(a, { [key]: b[key] });
      Object.assign(b, { [key]: value });
    }
  }, /contradict child votes/);
});

it('rejects far supports outside the cell, empty residual coverage and invalid tile addresses', () => {
  const { reject } = probe({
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
});

it('enforces render coordinate and height bounds at decode time', () => {
  const { reject } = probe({
    containers: [{ id: 'R', parentId: null }],
    nodes: [{ id: 'n0', containerId: 'R' }],
    landmarks: [],
    edges: [],
  });
  // Exceeding 2^36 ground axis range violates primaryGround Float32 precision.
  reject(({ summary }) => {
    const huge = 2 ** 37;
    Object.assign(summary.fragment, { spanU: huge });
    Object.assign(summary.fragment.bounds, { maxU: summary.fragment.u + huge });
    Object.assign(summary.bounds, { maxU: summary.fragment.u + huge });
    Object.assign(summary.leaf!, { spanU: huge });
  }, /chunk count/);
  // Exceeding MAX_VOLUME_EXTENT (2^32) for heightEnvelope violates render volume limits.
  reject(({ summary, objects }) => {
    const tall = 2 ** 33;
    Object.assign(objects[0]!, { heightEnvelope: tall });
    Object.assign(summary.peak!, { heightEnvelope: tall });
    Object.assign(summary.fragment.bounds, { maxHeightZ: tall });
    Object.assign(summary.bounds, { maxHeightZ: tall });
    Object.assign(summary.cells[0]!.bounds, { maxHeightZ: tall });
  }, /geometry or owner/);
});

it('keeps global node ranks before landmark ranks in compact entity tables', () => {
  const { reject } = probe({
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

it('rejects a single-child wrapper carrying a direct leaf or direct peak', () => {
  const { reject } = probe({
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

it('rejects cell maxHeightZ above volume extent and blockHeight above page-envelope padding', () => {
  // Nonterminal root with cell.bounds.maxHeightZ = 2^34 would crash runtime checkEnvelope.
  const { reject: rejectComposite } = probe(summaryGraph());
  rejectComposite(({ summary }) => {
    const tall = 2 ** 34;
    Object.assign(summary.fragment.bounds, { maxHeightZ: tall });
    Object.assign(summary.bounds, { maxHeightZ: tall });
    for (const cell of summary.cells) {
      Object.assign(cell.bounds, { maxHeightZ: tall });
    }
  }, /heights/);

  // Far cell with blockHeight = z + 5e-15 (passes maxHeight/peak/sameSum(count >= 16) but exceeds pageHeightCap).
  const { reject: rejectFar } = probe({
    containers: [{ id: 'R', parentId: null }],
    nodes: Array.from({ length: 300 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'R',
      heightEnvelope: i === 0 ? 2 : 1,
      attributes: { metric: 1 },
    })),
    landmarks: [],
    edges: [],
  });
  rejectFar(({ summary }) => {
    const peak = summary.peak!;
    const cell = summary.cells.find(
      (c) =>
        c.count >= 16 &&
        !(
          peak.u + peak.spanU / 2 >= summary.fragment.u + c.u &&
          peak.u + peak.spanU / 2 < summary.fragment.u + c.u + c.spanU &&
          peak.v + peak.spanV / 2 >= summary.fragment.v + c.v &&
          peak.v + peak.spanV / 2 < summary.fragment.v + c.v + c.spanV
        ),
    )!;
    expect(cell).toBeDefined();
    const z = cell.maxHeight;
    const bumped = z + 5e-15;
    const newSum = cell.count * bumped;
    Object.assign(cell, {
      bounds: { ...cell.bounds, maxHeightZ: z },
      blockHeight: bumped,
      heightSum: newSum,
      meanHeight: newSum / cell.count,
    });
  }, /heights/);
});

it('rejects overlapping near supports inside a near child of a far parent', () => {
  const { reject } = probe({
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'B', parentId: 'R' },
    ],
    nodes: [
      { id: 'a0', containerId: 'A', attributes: { metric: 1 } },
      { id: 'a1', containerId: 'A', attributes: { metric: 0 } },
      ...Array.from({ length: 260 }, (_, i) => ({ id: 'b' + i, containerId: 'B' })),
    ],
    landmarks: [],
    edges: [],
  });
  reject(({ summary, children }) => {
    expect(summary.cells[0]!.far).toBe(true);
    const a = children.find((child) => child.summary.id === 'A')!.summary;
    expect(a.cells[0]!.far).toBe(false);
    const peak = a.peak!;
    const relU = peak.u - a.fragment.u;
    const relV = peak.v - a.fragment.v;
    // Duplicate peak footprint twice so total area and count match, but both squares overlap.
    Object.assign(a.cells[0]!, {
      runs: new Float64Array([
        relU,
        relV,
        peak.spanU,
        peak.spanV,
        0,
        1,
        relU,
        relV,
        peak.spanU,
        peak.spanV,
        0,
        1,
      ]),
      peakOffset: 0,
    });
  }, /overlap/i);
});

it('validates near supports and cell votes on a unary parent with padding', () => {
  const { accept, reject } = probe({
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
    ],
    nodes: [
      { id: 'n0', containerId: 'A', attributes: { metric: 1 } },
      { id: 'n1', containerId: 'A', attributes: { metric: 0 } },
    ],
    landmarks: [],
    edges: [],
  });
  // Expanding R with extra padding while keeping supports consistent is valid in layout-neutral D1.
  const padded = accept(({ summary }) => {
    const nextSpanU = summary.fragment.spanU + 5;
    const nextMaxU = summary.fragment.u + nextSpanU;
    Object.assign(summary.fragment, {
      spanU: nextSpanU,
      bounds: { ...summary.fragment.bounds, maxU: nextMaxU },
    });
    Object.assign(summary, {
      bounds: { ...summary.bounds, maxU: nextMaxU },
      density: summary.occupiedArea / (nextSpanU * summary.fragment.spanV),
    });
    const cell = summary.cells[0]!;
    const cellSpanU = Math.min(8, nextSpanU - cell.u);
    Object.assign(cell, {
      spanU: cellSpanU,
      density: cell.occupiedArea / (cellSpanU * cell.spanV),
      bounds: {
        ...cell.bounds,
        maxU: Math.max(cell.bounds.maxU, summary.fragment.u + cell.u + cellSpanU),
      },
    });
  });
  expect(padded.summary.fragment.spanU).toBeGreaterThan(padded.children[0]!.summary.fragment.spanU);

  // Moving a non-peak support into the empty padding outside child A must be rejected.
  reject(({ summary }) => {
    const nextSpanU = summary.fragment.spanU + 5;
    const nextMaxU = summary.fragment.u + nextSpanU;
    Object.assign(summary.fragment, {
      spanU: nextSpanU,
      bounds: { ...summary.fragment.bounds, maxU: nextMaxU },
    });
    Object.assign(summary, {
      bounds: { ...summary.bounds, maxU: nextMaxU },
      density: summary.occupiedArea / (nextSpanU * summary.fragment.spanV),
    });
    const cell = summary.cells[0]!;
    const cellSpanU = Math.min(8, nextSpanU - cell.u);
    const runs = Array.from(cell.runs);
    const nonPeakRun = cell.peakOffset === 0 ? 6 : 0;
    if (runs.length >= 12) {
      runs[nonPeakRun] = cellSpanU - 1;
    } else {
      // Split single 2-copy run so non-peak shifts outside A's bounds.
      const [u, v, spanU, spanV, step] = runs as [number, number, number, number, number];
      const peakU = u + cell.peakOffset * step;
      runs.length = 0;
      runs.push(peakU, v, spanU, spanV, 0, 1, cellSpanU - 1, v, spanU, spanV, 0, 1);
      Object.assign(cell, { peakOffset: 0 });
    }
    const cellMaxU = Math.max(
      summary.fragment.u + cell.u + cellSpanU,
      summary.fragment.u + Math.max(runs[0]!, runs[6]!) + 1,
    );
    Object.assign(cell, {
      spanU: cellSpanU,
      density: cell.occupiedArea / (cellSpanU * cell.spanV),
      runs: new Float64Array(runs),
      bounds: { ...cell.bounds, maxU: cellMaxU },
    });
  }, /supports differ/);
});

it('rejects duplicate fragment IDs across containers and self-referential portals', () => {
  const { reject } = probe(summaryGraph());
  // Self-portal / parent-child fragment collision.
  reject(({ summary, children }) => {
    const child = children[0]!.summary;
    const parentFragId = summary.fragment.fragmentId;
    Object.assign(child.fragment, { fragmentId: parentFragId });
    Object.assign(child.portalLink!, { childId: parentFragId });
    if (child.leaf) {
      Object.assign(child.leaf, { id: parentFragId });
    }
    if (child.peak?.containerId === child.id) {
      Object.assign(child.peak, { fragmentId: parentFragId });
    }
  }, /Invalid pyramid portal link/);
  // Sibling primary fragment collision.
  reject(({ children }) => {
    const firstId = children[0]!.summary.fragment.fragmentId;
    const second = children[1]!.summary;
    Object.assign(second.fragment, { fragmentId: firstId });
    Object.assign(second.portalLink!, { childId: firstId });
    if (second.leaf) {
      Object.assign(second.leaf, { id: firstId });
    }
    if (second.peak?.containerId === second.id) {
      Object.assign(second.peak, { fragmentId: firstId });
    }
  }, /Duplicate pyramid fragment ID/);
  // Deep descendant peak reusing parent fragment ID.
  reject(({ summary, children }) => {
    const a = children.find((c) => c.summary.id === 'A')!.summary;
    expect(a.peak!.containerId).not.toBe(a.id);
    Object.assign(a.peak!, { fragmentId: summary.fragment.fragmentId });
    Object.assign(summary.peak!, { fragmentId: summary.fragment.fragmentId });
  }, /Duplicate pyramid fragment ID/);

  // Child primary packet: child primary or deep peak reusing ancestor portalLink.parentId.
  const nested: LayoutGraph = {
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'A1', parentId: 'A' },
      { id: 'A2', parentId: 'A' },
      { id: 'A2a', parentId: 'A2' },
    ],
    nodes: [
      { id: 'n0', containerId: 'A1', heightEnvelope: 4 },
      { id: 'n1', containerId: 'A2a', heightEnvelope: 2 },
    ],
    landmarks: [],
    edges: [],
  };
  const nestedPackets = new Map<number, ArrayBuffer>();
  const nestedRootRef = buildLayoutPyramid(nested, { limits, version }, (ref, bytes) => {
    nestedPackets.set(ref.partId, bytes);
  });
  const nestedRoot = openPyramidPart(
    nestedPackets.get(nestedRootRef.partId)!.slice(0),
    { kind: 'root', ref: nestedRootRef },
    limits,
  );
  const entryA = nestedRoot.children.find((c) => c.summary.id === 'A')!;
  const decodedA = decodePyramidPart(nestedPackets.get(entryA.ref.partId)!, entryA.ref);
  openPyramidPart(
    nestedPackets.get(entryA.ref.partId)!.slice(0),
    { kind: 'child', entry: entryA },
    limits,
  );
  for (const mutate of [
    (part: InternalPyramidPart) => {
      const ancestorFragId = part.summary.portalLink!.parentId;
      const a2 = part.children.find((c) => c.summary.id === 'A2')!.summary;
      Object.assign(a2.fragment, { fragmentId: ancestorFragId });
      Object.assign(a2.portalLink!, { childId: ancestorFragId });
    },
    (part: InternalPyramidPart) => {
      const ancestorFragId = part.summary.portalLink!.parentId;
      const a2 = part.children.find((c) => c.summary.id === 'A2')!.summary;
      expect(a2.peak!.containerId).toBe('A2a');
      Object.assign(a2.peak!, { fragmentId: ancestorFragId });
    },
  ]) {
    const input = structuredClone(decodedA);
    mutate(input);
    const { ref, buffer } = encodePyramidPart(input, version, entryA.ref.partId, limits);
    expect(() =>
      openPyramidPart(buffer, { kind: 'child', entry: { ...entryA, ref } }, limits),
    ).toThrow(/Duplicate pyramid fragment ID/);
  }

  // Mixed container: direct branch leaf.id colliding with sibling primary fragmentId.
  const mixed = probe(broad(2));
  mixed.reject(({ children }) => {
    const primary = children.find((c) => c.summary.kind === 'primary')!.summary;
    const direct = children.find((c) => c.summary.kind === 'direct')!.summary;
    expect(direct.leaf).not.toBeNull();
    Object.assign(direct.leaf!, { id: primary.fragment.fragmentId });
    Object.assign(direct.portalLink!, { childId: primary.fragment.fragmentId });
  }, /Duplicate pyramid fragment ID/);

  // Mixed container: deep descendant peak colliding with sibling direct branch leaf.id.
  const mixedDeep = probe({
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'B', parentId: 'R' },
      { id: 'B1', parentId: 'B' },
    ],
    nodes: [
      { id: 'r0', containerId: 'R', heightEnvelope: 1 },
      { id: 'a0', containerId: 'A', heightEnvelope: 8 },
      { id: 'b0', containerId: 'B1', heightEnvelope: 4 },
    ],
    landmarks: [],
    edges: [],
  });
  mixedDeep.reject(({ children }) => {
    const direct = children.find((c) => c.summary.kind === 'direct')!.summary;
    const b = children.find((c) => c.summary.id === 'B')!.summary;
    expect(direct.leaf).not.toBeNull();
    expect(b.peak!.containerId).toBe('B1');
    Object.assign(b.peak!, { fragmentId: direct.leaf!.id });
  }, /Duplicate pyramid fragment ID/);
});
