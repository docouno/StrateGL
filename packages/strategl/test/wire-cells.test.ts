import { expect, it, vi } from 'vitest';
import type { LayoutGraph } from '../src/layout.js';
import { encodeEdges } from '../src/layout/edges.js';
import { drain } from '../src/layout/steps.js';
import type { SummaryRegion } from '../src/layout/summary.js';
import { cellStats } from '../src/layout/summary-grid.js';
import { fingerprint, saveSnapshot, verifySnapshot } from '../src/progressive/cache.js';
import { produceGraph } from '../src/progressive/delivery.js';
import { fromWire, toWire } from '../src/progressive/wire.js';
import { decodeCells, encodeCells } from '../src/progressive/wire-cells.js';
import { prepareBlocks } from '../src/runtime/summary-blocks.js';
import { transferList } from '../src/worker/protocol.js';
import { Prisms } from '../src/world/prisms.js';

function registrations(regions: readonly SummaryRegion[]) {
  let uploads = 0;
  let bytes = 0;
  const { pages } = drain(
    prepareBlocks(
      regions,
      'material',
      0,
      'graph:',
      (_, chunk) => {
        uploads++;
        for (const volume of chunk.volumes!) {
          bytes += volume.geometry.byteLength + volume.attributes.byteLength;
        }
      },
      false,
    ),
  );
  return { uploads, bytes, pages };
}

function complete(graph: LayoutGraph) {
  const input = { ...graph, edges: drain(encodeEdges(graph)) };
  const result = Array.from(produceGraph(input, {})).at(-1);
  if (!result || result.phase !== 'complete') {
    throw new Error('Missing complete graph');
  }
  return result;
}

it('retains the same block pages and upload budget after a worker transfer', () => {
  const graph: LayoutGraph = {
    containers: [{ id: 'R', parentId: null }],
    nodes: Array.from({ length: 257 }, (_, i) => ({ id: 'n' + i, containerId: 'R' })),
    landmarks: [],
    edges: [],
  };
  const result = complete(graph);
  const direct = registrations(result.model.regions);
  const wire = toWire(result);
  const received = drain(fromWire(structuredClone(wire, { transfer: transferList(wire) }), graph));
  expect(received.phase === 'complete' && registrations(received.model.regions)).toEqual(direct);
});

// X and Y have byte-identical local runs at different world origins.
// The unary wrapper Y and its child Z legitimately share a single view.
const siblings: LayoutGraph = {
  containers: [
    { id: 'R', parentId: null },
    { id: 'X', parentId: 'R' },
    { id: 'Y', parentId: 'R' },
    { id: 'Z', parentId: 'Y' },
  ],
  nodes: Array.from({ length: 8 }, (_, i) => ({ id: 'n' + i, containerId: i < 4 ? 'X' : 'Z' })),
  landmarks: [],
  edges: [],
};

it('keeps block pages at their world origins even when local runs share a view', () => {
  const { regions } = complete(siblings).model;
  const before = registrations(regions);
  expect(before.pages[1]).not.toEqual(before.pages[2]);
  expect(before.pages[2]).toEqual(before.pages[3]);
  const x = regions[1]!.cells[0]!;
  const y = regions[2]!.cells[0]!;
  expect(x.runs).toEqual(y.runs);
  Object.assign(y, { runs: x.runs });
  expect(registrations(regions)).toEqual(before);
});

it('hashes a shared fragment once and binds every technical region to it', async () => {
  const input: LayoutGraph = {
    containers: [
      { id: 'R', parentId: null, ports: [{ id: 'in', side: 'uMin', u: 0, v: 0, z: 0 }] },
    ],
    nodes: Array.from({ length: 257 }, (_, i) => ({ id: 'n' + i, containerId: 'R' })),
    landmarks: [],
    edges: [],
  };
  const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
  const source = { version, input };
  const { signal } = new AbortController();
  const key = await fingerprint(source, Prisms, signal);
  const saved = await saveSnapshot(version, key, complete(input), signal);
  const copy = structuredClone(saved, { transfer: transferList(saved.result) });
  const { snapshot, model } = copy.result;
  const fragment = snapshot.fragments[0]!;
  expect(model.regions.length).toBeGreaterThan(1);
  expect(model.regions.every((region) => region.fragment === fragment)).toBe(true);
  const read = vi.fn(() => 'in');
  Object.defineProperty(fragment.ports![0]!, 'id', { get: read });
  await verifySnapshot(copy, source, Prisms, signal);
  expect(read).toHaveBeenCalledOnce();
  Object.assign(model.regions[1]!, { fragment: structuredClone(fragment) });
  await expect(verifySnapshot(copy, source, Prisms, signal)).rejects.toThrow(/checksum/);
});

it('binds cached run references to their original table across a structured transfer', async () => {
  const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
  const source = { version, input: siblings };
  const { signal } = new AbortController();
  const key = await fingerprint(source, Prisms, signal);
  const saved = await saveSnapshot(version, key, complete(siblings), signal);
  const copy = structuredClone(saved, { transfer: transferList(saved.result) });
  await verifySnapshot(copy, source, Prisms, signal);
  const { regions } = copy.result.model;
  const x = regions[1]!.cells[0]!;
  const y = regions[2]!.cells[0]!;
  const z = regions[3]!.cells[0]!;
  expect(x.runs).not.toBe(y.runs);
  expect(y.runs).toBe(z.runs);
  // Both X and Y occur before Z. The identity of the referenced view matters.
  for (const runs of [x.runs, z.runs.subarray()]) {
    Object.assign(regions[3]!, { cells: [{ ...z, runs }] });
    await expect(verifySnapshot(copy, source, Prisms, signal)).rejects.toThrow(/checksum/);
  }
  Object.assign(regions[3]!, { cells: [z] });
  Object.assign(y, { runs: x.runs });
  await expect(verifySnapshot(copy, source, Prisms, signal)).rejects.toThrow(/checksum/);
});

function cell(origin: number) {
  return cellStats(
    {
      u: 0,
      v: 0,
      spanU: 8,
      spanV: 8,
      bounds: { minU: origin, minV: 0, minZ: 0, maxU: origin + 8, maxV: 8, maxHeightZ: 1 },
      occupiedArea: 1,
      density: 1 / 64,
      runs: new Float64Array([1, 1, 1, 1, 0, 1]),
    },
    [1],
    -1,
  );
}

it('shares only the original run views and rejects invalid or unrelated back references', () => {
  const first = cell(0);
  const promoted = cellStats(first, [1], 0);
  const table = encodeCells([first, cell(8), promoted, promoted]);
  const cells = drain(decodeCells(table));
  expect(table.runs.length).toBe(first.runs.length * 2);
  expect(cells[1]!.runs).not.toBe(cells[0]!.runs);
  expect(cells[2]!.runs).toBe(cells[0]!.runs);
  expect(cells[3]!.runs).toBe(cells[0]!.runs);
  expect(cells[2]!.peakOffset).toBe(0);
  const stride = table.values.length / cells.length;
  for (const ref of [-1.5, -2, -3, -4, -5, Infinity, NaN, table.runs.length]) {
    const invalid = structuredClone(table);
    invalid.values[stride * 3 - 1] = ref;
    expect(() => drain(decodeCells(invalid))).toThrow(/summary run/);
  }
  table.values[table.values.length - 1] = -3;
  expect(() => drain(decodeCells(table))).toThrow(/summary run/);
});

it('rejects truncated or unclaimed run sections', () => {
  const { values, runs } = encodeCells([cell(0), cell(8)]);
  for (const invalid of [
    { values, runs: runs.subarray(0, 6) },
    { values, runs: runs.subarray(1) },
    { values: values.subarray(1), runs },
    { values: values.subarray(0, values.length / 2), runs },
  ]) {
    expect(() => drain(decodeCells(invalid))).toThrow(/summary/);
  }
});
