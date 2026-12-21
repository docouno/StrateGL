import { expect, it, vi } from 'vitest';
import {
  buildLayoutPyramid,
  layoutGraph,
  openPyramidPart,
  packScene,
  type LayoutGraph,
  type Point,
} from '../src/layout.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { compileWorldPack } from '../src/world/compile.js';
import {
  defaultPrismsHeightSpec,
  extractHeightSpec,
  resolveSpecHeight,
} from '../src/world/heights.js';
import { Prisms } from '../src/world/prisms.js';
import { pick } from '../src/interaction/pick.js';
import { buildSummaries, RUN_STRIDE, type SummaryRegion } from '../src/layout/summary.js';
import { broad, summaryGraph } from './summary-fixture.js';

const root = { id: 'R', parentId: null };
const limits = { maxRecords: 32_768, maxBytes: 2_097_152 };
const version = { source: 'host', view: 'prisms', data: 'v1', layout: 'grid', access: 'all' };

it('rejects a defined placementMode before reading a graph or emitting a pyramid', () => {
  const select = vi.fn(() => 'separated');
  const read = vi.fn(() => [root]);
  const emit = vi.fn();
  const graph = {
    get containers() {
      return read();
    },
    nodes: [],
    landmarks: [],
    edges: [],
  };
  for (const value of [select, 'continuous', null]) {
    const layout = Object.defineProperty({ gap: 2 }, 'placementMode', { value });
    expect(() => buildLayoutPyramid(graph, { limits, version, layout }, emit)).toThrow(
      /placementMode/,
    );
  }
  expect(read).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  expect(emit).not.toHaveBeenCalled();
});

it('links physical portals through inset lanes, independent of logical names and translation', () => {
  const base = broad(9);
  const graph = {
    ...base,
    containers: [
      ...base.containers,
      { id: 'wrap', parentId: 'c2' },
      { id: 'empty', parentId: 'wrap' },
    ],
    nodes: [...base.nodes, { id: 'b:R', containerId: 'R' }, { id: 'p:empty', containerId: 'c2' }],
  };
  const origin = { u: -1_000_000, v: 1_000_000 };
  const { scene, leaves, portalLinks } = layoutGraph(graph, { origin, gap: 1, padding: 1 });
  expect(layoutGraph(graph, { gap: 1, padding: 1 }).portalLinks).toEqual(portalLinks);
  const fragments = scene.fragments.map((f) => ({ ...f, id: f.fragmentId }));
  const physical = [...fragments, ...leaves.filter((l) => l.id.startsWith('b:'))];
  const byId = new Map(physical.map((f) => [f.id, f]));
  const parents = new Map(portalLinks.map((link) => [link.childId, link.parentId]));
  expect(parents.size).toBe(physical.length - 1);
  expect(portalLinks).toHaveLength(parents.size);
  expect(parents.has('p:R')).toBe(false);
  for (const { childId, parentId, points } of portalLinks) {
    const child = byId.get(childId)!;
    const parent = byId.get(parentId)!;
    const lane = { u: 0.5, v: 0 };
    const first = { u: child.u - parent.u + 0.5, v: child.v - parent.v };
    expect(points[0]).toEqual(first);
    expect(points.at(-1)).toEqual(lane);
    expect(points).toHaveLength(childId === 'p:empty' ? 1 : 4);
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!;
      const b = points[i]!;
      expect(a.u === b.u).not.toBe(a.v === b.v);
      const inside = (p: Point) =>
        p.u >= 0 && p.v >= 0 && p.u <= parent.spanU && p.v <= parent.spanV;
      expect(inside(a) && inside(b)).toBe(true);
      for (const rect of physical) {
        if (parents.get(rect.id) !== parentId) {
          continue;
        }
        const u = rect.u - parent.u;
        const v = rect.v - parent.v;
        expect(
          Math.max(a.u, b.u) <= u ||
            Math.min(a.u, b.u) >= u + rect.spanU ||
            Math.max(a.v, b.v) <= v ||
            Math.min(a.v, b.v) >= v + rect.spanV,
        ).toBe(true);
      }
    }
  }
});

function checkDisjointSiblings(parts: readonly SummaryRegion[]) {
  for (const { children } of parts) {
    for (let i = 0; i < children.length; i++) {
      const a = parts[children[i]!]!.bounds;
      for (let j = 0; j < i; j++) {
        const b = parts[children[j]!]!.bounds;
        if (a.minU < b.maxU && b.minU < a.maxU && a.minV < b.maxV && b.minV < a.maxV) {
          throw new Error('Overlapping sibling bounds ' + children[i] + '/' + children[j]);
        }
      }
    }
  }
}

it.each([8, 9, 1484])(
  'protects the direct peak at every expansion with %i primary children',
  (size) => {
    const graph = broad(size);
    const { scene, leaves } = layoutGraph(graph);
    const snapshot = packScene(scene);
    const { regions } = buildSummaries(
      snapshot,
      ({ chunk, row }) => Math.fround(0.36) * snapshot.chunks[chunk]!.nodes.heightEnvelope[row]!,
    );
    const top = regions[0]!;
    const peak = regions[top.children.at(-1)!]!.peak!;
    expect(top.children.length).toBeLessThanOrEqual(size === 8 ? 9 : 5);
    expect(peak.id).toBe('R-0');
    if (size === 1484) {
      expect(top.fragment).toMatchObject({ spanU: 306, spanV: 308 });
      expect(leaves[0]).toMatchObject({ u: 200, v: 303 });
      expect(peak).toMatchObject({ u: 201, v: 304 });
    }
    const store = new Map<number, ArrayBuffer>();
    const ref = buildLayoutPyramid(graph, { version, limits }, (ref, buffer) => {
      store.set(ref.partId, structuredClone(buffer, { transfer: [buffer] }));
    });
    const part = openPyramidPart(store.get(ref.partId)!, { kind: 'root', ref }, limits);
    expect(part.summary.cells).toEqual(top.cells.map((c) => ({ ...c, runs: [...c.runs] })));
    expect(part.children.map((entry) => entry.ref.partId)).toEqual(top.children);
    for (const entry of part.children) {
      const child = openPyramidPart(store.get(entry.ref.partId)!, { kind: 'child', entry }, limits);
      expect(child.summary.cells).toEqual(
        regions[entry.ref.partId]!.cells.map((c) => ({ ...c, runs: [...c.runs] })),
      );
    }
    const world = compileWorldPack(Prisms);
    for (const mode of ['plan', 'isometric'] as const) {
      const camera = createViewportCamera({
        mode,
        centerU: peak.u,
        centerV: peak.v,
        zoom: 20,
        widthCss: 100,
        heightCss: 100,
      });
      const { x, y } = camera.project(
        peak.u + 0.5,
        peak.v + 0.5,
        mode === 'plan' ? 0 : peak.height,
        { x: 0, y: 0 },
      );
      expect(pick({ part, camera, world, xCss: x, yCss: y })).toMatchObject({
        kind: 'node',
        id: 'R-0',
      });
    }
    checkDisjointSiblings(regions);
    for (const part of regions.slice(1)) {
      if (part.kind !== 'group') {
        continue;
      }
      for (const { runs } of part.cells) {
        for (let i = 0; i < runs.length; i += RUN_STRIDE) {
          for (let j = 0; j < runs[i + 5]!; j++) {
            const u = part.fragment.u + runs[i]! + j * runs[i + 4]!;
            const v = part.fragment.v + runs[i + 1]!;
            if (
              u <= peak.u &&
              u + runs[i + 2]! > peak.u &&
              v <= peak.v &&
              v + runs[i + 3]! > peak.v
            ) {
              throw new Error('Group covers the direct peak');
            }
          }
        }
      }
    }
  },
);

it('keeps four separate groups when the direct leaf has neighbors on all sides', () => {
  const { scene } = layoutGraph(broad(48, 8));
  const { regions } = buildSummaries(packScene(scene), () => 1);
  expect(regions[0]!.children).toHaveLength(5);
  checkDisjointSiblings(regions);
});

it('cuts along free lanes when a summary square crosses a sibling', () => {
  const graph = broad(350);
  const { scene } = layoutGraph(
    {
      ...graph,
      landmarks: Array.from({ length: 280 }, (_, i) => ({
        id: 'm' + i,
        kind: 'site',
        containerId: 'R',
        footprint: [(i % 23) + 1, (i % 12) + 1] as const,
      })),
    },
    { gap: 1, padding: 1 },
  );
  const { regions } = buildSummaries(packScene(scene), () => 1);
  checkDisjointSiblings(regions);
  expect(regions.flatMap((p) => p.rows)).toHaveLength(631);
  for (const p of regions) {
    expect(p.rows.length).toBeLessThanOrEqual(256);
    expect(p.children.length).toBeLessThanOrEqual(p.kind === 'direct' ? 4 : 8);
  }
});

it('retains exact support around an enclosed primary in a hand-placed scene', () => {
  const { scene } = layoutGraph({
    containers: [root, { id: 'child', parentId: 'R' }],
    nodes: Array.from({ length: 300 }, (_, i) => ({ id: 'n' + i, containerId: 'R' })),
    landmarks: [],
    edges: [],
  });
  const result = buildSummaries(
    packScene({
      ...scene,
      fragments: [
        { ...scene.fragments[0]!, spanU: 70, spanV: 70 },
        { ...scene.fragments[1]!, u: 21, v: 24 },
      ],
      placements: scene.placements.map((p, i) => ({
        ...p,
        u: (i % 15) * 4,
        v: Math.floor(i / 15) * 3,
      })),
    }),
    () => 1,
  );
  const direct = result.regions[result.regions[0]!.children.at(-1)!]!;
  expect(direct).toMatchObject({ kind: 'direct', count: 300 });
  expect(direct.cells.every((cell) => !cell.far)).toBe(true);
});

it('resolves stage, mapped height and fallback landmarks before transfer', () => {
  const pack = {
    ...Prisms,
    id: 'scaled',
    assemblies: Prisms.assemblies.map((assembly) => ({
      ...assembly,
      variants: assembly.variants.map((variant) => ({
        ...variant,
        channels: [...(variant.channels ?? []), { attribute: 'ratio', channel: 'height' as const }],
      })),
    })),
  };
  const graph = {
    containers: [{ ...root, ports: [{ id: 'p', u: 0, v: 1, z: 90, side: 'uMin' as const }] }],
    nodes: [
      {
        id: 'n',
        containerId: 'R',
        heightEnvelope: 3.01,
        attributes: { metric: 1, ratio: 0.5 },
        ports: [{ id: 'a', u: 0, v: 0, z: 3.01, side: 'uMin' as const }],
      },
    ],
    landmarks: [
      {
        id: 'unknown',
        kind: 'not-in-catalog',
        containerId: 'R',
        heightEnvelope: 5,
        footprint: [3, 2] as const,
        attributes: { ratio: 0.75 },
      },
    ],
    edges: [],
  };
  const packets: ArrayBuffer[] = [];
  const ref = buildLayoutPyramid(graph, { version, limits, worldPack: pack }, (_, buffer) =>
    packets.push(buffer),
  );
  const part = openPyramidPart(packets[0]!, { kind: 'root', ref }, limits);
  expect(part.worldPackId).toBe('scaled');
  const node = Math.fround(0.995) * Math.fround(Math.fround(3.01) * 0.5);
  const mark = Math.fround(0.61) * 3.75;
  expect(part.summary).toMatchObject({
    count: 2,
    occupiedArea: 7,
    heightSum: node + mark,
    bounds: { maxHeightZ: 90 },
    peak: { id: 'unknown', height: mark, rank: 1, landmarkKind: 'not-in-catalog' },
  });
  expect(part.objects.find((o) => o.id === 'n')).toMatchObject({
    height: node,
    heightEnvelope: Math.fround(3.01),
    ports: graph.nodes[0]!.ports,
  });
});

it('indexes each primary and exact row once through mixed, grouped and empty branches', () => {
  const base = broad(50);
  const graph = {
    ...base,
    containers: [
      ...base.containers,
      { id: 'wrapper', parentId: 'R' },
      { id: 'empty', parentId: 'wrapper' },
    ],
    landmarks: [{ id: 'hub', kind: 'site', footprint: [3, 2] as const, containerId: 'R' }],
  };
  const packets = new Map<number, ArrayBuffer>();
  const locations = new Map<string, number>();
  const ref = buildLayoutPyramid(
    graph,
    {
      limits,
      version,
      onLocation(id, terminal) {
        expect(locations.has(id)).toBe(false);
        locations.set(id, terminal);
      },
    },
    (ref, buffer) => packets.set(ref.partId, buffer),
  );
  const ids = [...graph.containers, ...graph.nodes, ...graph.landmarks].map(({ id }) => id);
  expect(new Set(locations.keys())).toEqual(new Set(ids));
  expect(locations.get('wrapper')).toBe(locations.get('empty'));

  // Number terminals independently in tree order, including empty leaves.
  const top = openPyramidPart(packets.get(ref.partId)!, { kind: 'root', ref }, limits);
  const stack = [top];
  let terminal = 0;
  while (stack.length) {
    const part = stack.pop()!;
    expect(part.firstTerminal).toBe(terminal);
    expect(part.endTerminal).toBeGreaterThan(terminal);
    if (part.summary.kind === 'primary') {
      expect(locations.get(part.summary.id)).toBe(terminal);
    }
    for (const { id } of part.objects) {
      expect(locations.get(id)).toBe(terminal);
    }
    if (!part.children.length) {
      terminal++;
    }
    let end = part.endTerminal;
    for (const entry of part.children.toReversed()) {
      expect(entry.endTerminal).toBe(end);
      end = entry.firstTerminal;
      stack.push(openPyramidPart(packets.get(entry.ref.partId)!, { kind: 'child', entry }, limits));
    }
    expect(end).toBe(terminal);
  }
  expect(terminal).toBe(top.endTerminal);
});

it('aborts publication when the location sink fails after staging child packets', () => {
  const written: number[] = [];
  function onLocation(id: string) {
    if (id === root.id) {
      throw new Error('Index unavailable');
    }
  }
  expect(() =>
    buildLayoutPyramid(broad(9), { limits, version, onLocation }, (ref) => {
      written.push(ref.partId);
    }),
  ).toThrow('Index unavailable');
  expect(written.length).toBeGreaterThan(0);
  expect(written).not.toContain(0);
});

it('stops at a failed write and emits every parent only after its children', () => {
  const graph = broad(9);
  const written: number[] = [];
  expect(() =>
    buildLayoutPyramid(graph, { limits, version }, (ref) => {
      written.push(ref.partId);
      throw new Error('Write failed');
    }),
  ).toThrow('Write failed');
  expect(written).toHaveLength(1);
  expect(written[0]).toBeGreaterThan(0);

  const packets = new Map<number, ArrayBuffer>();
  const input = { limits: { ...limits }, version: { ...version } };
  const ref = buildLayoutPyramid(graph, input, (ref, buffer) => {
    input.limits.maxBytes = 1;
    input.version.access = 'new';
    expect(ref.version).toEqual(version);
    expect(packets.has(ref.partId)).toBe(false);
    packets.set(ref.partId, buffer);
  });
  const emitted = [...packets.keys()];
  const parts = [openPyramidPart(packets.get(ref.partId)!, { kind: 'root', ref }, limits)];
  for (const part of parts) {
    for (const entry of part.children) {
      expect(emitted.indexOf(entry.ref.partId)).toBeLessThan(emitted.indexOf(part.ref.partId));
      parts.push(openPyramidPart(packets.get(entry.ref.partId)!, { kind: 'child', entry }, limits));
    }
  }
  expect(parts).toHaveLength(emitted.length);
});

it('measures every shelf with the same validated options', () => {
  const graph = broad(9);
  const reads = new Set<string>();
  function once(key: string) {
    if (reads.has(key)) {
      throw new Error('Repeated layout read of ' + key);
    }
    reads.add(key);
    return 1;
  }
  const layout = {
    origin: {
      get u() {
        return once('u');
      },
      get v() {
        return once('v');
      },
    },
    get padding() {
      return once('padding');
    },
    get gap() {
      return once('gap');
    },
    get minFreeSlots() {
      return once('minFreeSlots');
    },
    get reserveRatio() {
      return once('reserveRatio');
    },
  };
  let bytes!: ArrayBuffer;
  const ref = buildLayoutPyramid(graph, { limits, version, layout }, (_, buffer) => {
    bytes = buffer;
  });
  const result = openPyramidPart(bytes, { kind: 'root', ref }, limits);
  expect(reads.size).toBe(6);
  reads.clear();
  expect(layoutGraph(graph, layout).scene.fragments[0]).toMatchObject({
    u: result.summary.fragment.u,
    v: result.summary.fragment.v,
    spanU: result.summary.fragment.spanU,
    spanV: result.summary.fragment.spanV,
  });
  expect(reads.size).toBe(6);
});

it('builds and opens a container chain of depth 2000 iteratively without overflowing the stack', () => {
  const depth = 2000;
  const graph = {
    containers: Array.from({ length: depth }, (_, i) => ({
      id: 'c' + i,
      parentId: i ? 'c' + (i - 1) : null,
    })),
    nodes: [{ id: 'leaf', containerId: 'c' + (depth - 1) }],
    landmarks: [],
    edges: [],
  };
  const packets = new Map<number, ArrayBuffer>();
  const ref = buildLayoutPyramid(graph, { limits, version }, (r, bytes) => {
    packets.set(r.partId, bytes);
  });
  expect(packets.size).toBe(depth);
  const top = openPyramidPart(packets.get(ref.partId)!, { kind: 'root', ref }, limits);
  expect(top.summary.count).toBe(1);
  expect(top.summary.peak?.id).toBe('leaf');
  expect(top.children).toHaveLength(1);
});

it('matches lightweight height resolution identically to compileWorldPack across nodes and landmarks', () => {
  const customPack = {
    ...Prisms,
    id: 'height-parity',
    landmarks: {
      hub: Prisms.node,
    },
    assemblies: Prisms.assemblies.map((assembly) => ({
      ...assembly,
      variants: assembly.variants.map((variant) => ({
        ...variant,
        channels: [...(variant.channels ?? []), { attribute: 'scale', channel: 'height' as const }],
      })),
    })),
  };
  for (const [pack, spec] of [
    [Prisms, defaultPrismsHeightSpec()],
    [customPack, extractHeightSpec(customPack)],
  ] as const) {
    const compiled = compileWorldPack(pack);
    const samples = [
      {
        source: { type: 'node' as const, footprint: [1, 1] as const, heightEnvelope: 1 },
        attributes: {},
      },
      ...[0.1, 0.25, 0.4, 0.55, 0.75, 0.9].map((metric) => ({
        source: { type: 'node' as const, footprint: [2, 3] as const, heightEnvelope: 4 },
        attributes: { metric, scale: 0.5 },
      })),
      {
        source: { type: 'node' as const, footprint: [1, 1] as const, heightEnvelope: 3 },
        attributes: { metric: 0.8, scale: -2 },
      },
      {
        source: { type: 'node' as const, footprint: [1, 1] as const, heightEnvelope: 3 },
        attributes: { metric: 0.8, scale: 5 },
      },
      {
        source: { type: 'node' as const, footprint: [1, 1] as const, heightEnvelope: 0 },
        attributes: { metric: 1 },
      },
      {
        source: {
          type: 'landmark' as const,
          kind: 'hub',
          footprint: [3, 2] as const,
          heightEnvelope: 5,
        },
        attributes: { metric: 0.6, scale: 0.75 },
      },
      {
        source: {
          type: 'landmark' as const,
          kind: 'unknown-fallback',
          footprint: [2, 2] as const,
          heightEnvelope: 3.5,
        },
        attributes: {},
      },
    ];
    for (const sample of samples) {
      const { silhouette } = compiled.resolve({
        ...sample,
        detail: 'coarse',
        view: { mode: 'isometric' },
      });
      const expected =
        silhouette.type === 'rectangle'
          ? 0
          : silhouette.boxes.reduce((top, b) => Math.max(top, b.max[2]), -Infinity);
      expect(
        resolveSpecHeight(
          spec,
          sample.source.type === 'landmark' ? sample.source.kind : undefined,
          sample.source.heightEnvelope,
          sample.attributes,
        ),
      ).toBe(expected);
    }
  }
});

it('elects n12 over n9 on tied root peak heights identically between local summaries and pyramid', () => {
  const base = summaryGraph();
  const tied = {
    ...base,
    nodes: base.nodes.map((node) =>
      node.id === 'n0' ? { ...node, attributes: { metric: 0 } } : node,
    ),
  };
  let rootBytes!: ArrayBuffer;
  const ref = buildLayoutPyramid(tied, { limits, version }, (_, bytes) => {
    rootBytes = bytes;
  });
  const part = openPyramidPart(rootBytes, { kind: 'root', ref }, limits);
  const world = compileWorldPack(Prisms);
  const snapshot = packScene(layoutGraph(tied).scene);
  const local = buildSummaries(snapshot, ({ chunk, kind, row }) => {
    const cols = snapshot.chunks[chunk]![kind];
    const entity = snapshot[kind][cols.entityIndex[row]!]!;
    const { silhouette } = world.resolve({
      source:
        kind === 'nodes'
          ? {
              type: 'node',
              footprint: [cols.spanU[row]!, cols.spanV[row]!],
              heightEnvelope: cols.heightEnvelope[row]!,
            }
          : {
              type: 'landmark',
              kind: (entity as { kind: string }).kind,
              footprint: [cols.spanU[row]!, cols.spanV[row]!],
              heightEnvelope: cols.heightEnvelope[row]!,
            },
      attributes: entity.attributes,
      detail: 'coarse',
      view: { mode: 'isometric' },
    });
    return silhouette.type === 'rectangle'
      ? 0
      : silhouette.boxes.reduce((t, b) => Math.max(t, b.max[2]), -Infinity);
  });
  expect(part.summary.peak?.id).toBe('n12');
  expect(local.regions[0]!.peak?.id).toBe('n12');
  expect(part.children.map((c) => c.summary.peak?.id)).toEqual(['n12', 'n9']);
});

it('preserves weighted-edge ordering and rejects invalid edges even when buildLayoutPyramid drops edges', () => {
  // Single container with 16 nodes (> 8 threshold in weightedOrder) and asymmetric intra-container weights.
  const nodes = Array.from({ length: 16 }, (_, i) => ({
    id: 'n' + String(i).padStart(2, '0'),
    containerId: 'R',
  }));
  const weighted: LayoutGraph = {
    containers: [{ id: 'R', parentId: null }],
    nodes,
    landmarks: [],
    edges: [
      {
        id: 'e0',
        source: { entityId: 'n00' },
        target: { entityId: 'n15' },
        directed: true,
        weight: 100,
      },
      {
        id: 'e1',
        source: { entityId: 'n00' },
        target: { entityId: 'n14' },
        directed: true,
        weight: 100,
      },
      {
        id: 'e2',
        source: { entityId: 'n15' },
        target: { entityId: 'n14' },
        directed: true,
        weight: 100,
      },
      {
        id: 'e3',
        source: { entityId: 'n00' },
        target: { entityId: 'n13' },
        directed: true,
        weight: 100,
      },
      {
        id: 'e4',
        source: { entityId: 'n01' },
        target: { entityId: 'n12' },
        directed: true,
        weight: 100,
      },
      {
        id: 'e5',
        source: { entityId: 'n01' },
        target: { entityId: 'n11' },
        directed: true,
        weight: 100,
      },
      {
        id: 'e6',
        source: { entityId: 'n12' },
        target: { entityId: 'n11' },
        directed: true,
        weight: 100,
      },
    ],
  };
  let rootBytes!: ArrayBuffer;
  const ref = buildLayoutPyramid(weighted, { limits, version }, (_, bytes) => {
    rootBytes = bytes;
  });
  const part = openPyramidPart(rootBytes, { kind: 'root', ref }, limits);
  const byId = (items: readonly { id: string; u: number; v: number }[]) =>
    new Map(items.map((item) => [item.id, [item.u, item.v]]));
  const weightedLocal = layoutGraph(weighted).scene.placements.map((p) => ({
    id: p.entityId,
    u: p.u,
    v: p.v,
  }));
  const unweightedLocal = layoutGraph({ ...weighted, edges: [] }).scene.placements.map((p) => ({
    id: p.entityId,
    u: p.u,
    v: p.v,
  }));
  expect(byId(part.objects)).toEqual(byId(weightedLocal));
  // Prove weighted ordering actually changed node positions compared to the edgeless graph.
  expect(byId(part.objects)).not.toEqual(byId(unweightedLocal));
  // Negative edge weights must still be rejected by buildLayoutPyramid even with keepEdges=false.
  const invalidEdge: LayoutGraph = {
    ...weighted,
    edges: [
      {
        id: 'bad',
        source: { entityId: 'n00' },
        target: { entityId: 'n01' },
        directed: true,
        weight: -1,
      },
    ],
  };
  expect(() => buildLayoutPyramid(invalidEdge, { limits, version }, () => {})).toThrow(
    /Negative edge weight/,
  );
});
