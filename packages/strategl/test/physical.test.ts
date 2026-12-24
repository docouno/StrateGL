import { expect, it, vi } from 'vitest';
import { pick } from '../src/interaction/pick.js';
import {
  buildSpatialIndex,
  getTransferList,
  layoutGraph,
  openSnapshot,
  packScene,
  type PlacedScene,
  type SceneSnapshot,
} from '../src/layout.js';
import { prepareScene } from '../src/runtime/scene.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { coarseSilhouette, compileWorldPack, resolveAssemblyRender } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';

const world = compileWorldPack(Prisms);

function scene(offset = 0): PlacedScene {
  const origin = { u: offset, v: -offset };
  return {
    origin,
    containers: [{ id: 'root', parentId: null }],
    fragments: [
      {
        fragmentId: 'floor',
        logicalContainerId: 'root',
        spatialHostId: 'root',
        role: 'primary',
        ...origin,
        spanU: 32,
        spanV: 4,
      },
    ],
    nodes: [
      {
        id: 'left',
        containerId: 'root',
        footprint: [1.5, 0.75],
        ports: [{ id: 'end', side: 'uMax', u: 1.5, v: 0.375, z: 0 }],
      },
      { id: 'right', containerId: 'root' },
    ],
    landmarks: [],
    placements: [
      {
        entityId: 'left',
        fragmentId: 'floor',
        u: offset + 15.25,
        v: 2 - offset,
        baseZ: 0,
        heightEnvelope: 1,
      },
      {
        entityId: 'right',
        fragmentId: 'floor',
        u: offset + 17,
        v: 2 - offset,
        baseZ: 0,
        heightEnvelope: 1,
      },
    ],
    edges: [
      {
        id: 'path',
        directed: true,
        source: { entityId: 'right' },
        target: { entityId: 'left', portId: 'end' },
      },
    ],
    routes: [
      {
        edgeId: 'path',
        points: [
          { u: offset + 17, v: 2.375 - offset },
          { u: offset + 16.75, v: 2.375 - offset },
        ],
      },
    ],
    corridors: [],
  };
}

function transfer(input: PlacedScene) {
  const snapshot = packScene(input);
  const index = buildSpatialIndex(snapshot);
  const transfer = [...getTransferList(snapshot), ...getTransferList(index)];
  const data = structuredClone({ snapshot, index }, { transfer });
  expect(index.buffer.byteLength).toBe(0);
  expect(snapshot.chunks[0]!.nodes.spanU.byteLength).toBe(0);
  return { ...data, world };
}

it('matches placements to distinct owners across both object tables', () => {
  const input = { ...scene(), edges: [], routes: [] };
  const left = input.nodes[0]!;
  const marker = { ...left, kind: 'fixture' };
  const placement = input.placements[0]!;
  // The totals still agree when two objects claim the same placement.
  expect(() => packScene({ ...input, nodes: [left], landmarks: [marker] })).toThrow(
    'Duplicate entity ID: left',
  );
  expect(() => packScene({ ...input, nodes: [left] })).toThrow('Unexpected placement');
  expect(() =>
    packScene({
      ...input,
      nodes: [{ ...left, id: 'root' }],
      placements: [{ ...placement, entityId: 'root' }],
    }),
  ).toThrow('Duplicate entity ID: root');
});

it('resolves edges to owners with no ports and rejects nonexistent ports and owners', () => {
  const input = scene();
  const edge = input.edges[0]!;
  const pack = (source: typeof edge.source) =>
    packScene({ ...input, edges: [{ ...edge, source }], routes: [] });
  for (const entityId of ['root', 'right']) {
    expect(pack({ entityId }).edges[0]!.source).toEqual({ entityId });
    expect(() => pack({ entityId, portId: 'end' })).toThrow('Unknown edge endpoint');
  }
  expect(() => pack({ entityId: 'floor' })).toThrow('Unknown edge endpoint');
});

it('requires the current scene schema independently of the spatial index schema', () => {
  const data = transfer(scene());
  expect(data.snapshot.schemaVersion).toBe(5);
  expect(data.index.schemaVersion).toBe(1);
  const snapshot = { ...data.snapshot, schemaVersion: 0 } as unknown as SceneSnapshot;
  expect(() => getTransferList(snapshot)).toThrow(RangeError);
  expect(() => openSnapshot(snapshot)).toThrow(/schemaVersion/);
  expect(() => buildSpatialIndex(snapshot)).toThrow(RangeError);
  const camera = createViewportCamera({ mode: 'plan', widthCss: 100, heightCss: 100 });
  expect(() => pick({ ...data, snapshot, camera, xCss: 50, yCss: 50 })).toThrow(RangeError);
});

it.each([0, 1_000_000, -1_000_000])(
  'picks a transferred fractional overhang and its gap from origin %i',
  (offset) => {
    const data = transfer(scene(offset));
    const { snapshot } = data;
    const owner = snapshot.chunks[0]!;
    expect(owner.cellU).toBe(0);
    expect(owner.nodes.spanU).toEqual(new Float64Array([1.5]));
    expect(owner.nodes.spanV).toEqual(new Float64Array([0.75]));
    expect(owner.bounds.maxU).toBe(offset + 16.75);
    const port = snapshot.nodes[0]!.ports[0]!;
    const end = [
      owner.origin[0]! + owner.nodes.u[0]! + port.u,
      owner.origin[1]! + owner.nodes.v[0]! + port.v,
    ];
    expect(end).toEqual([offset + 16.75, 2.375 - offset]);
    expect([snapshot.edgeSpans.endU[0], snapshot.edgeSpans.endV[0]]).toEqual(end);
    const camera = createViewportCamera({
      mode: 'plan',
      centerU: offset + 16.875,
      centerV: 2.375 - offset,
      zoom: 80,
      widthCss: 80,
      heightCss: 80,
    });
    for (const [xCss, id] of [
      [10, 'left'],
      [40, 'root'],
      [60, 'right'],
    ] as const) {
      expect(pick({ ...data, camera, xCss, yCss: 40 })).toMatchObject({ id });
    }
    camera.setViewMode('isometric');
    camera.resize(80, 160);
    const point = camera.project(offset + 16.5, 2.375 - offset, Math.fround(0.36), { x: 0, y: 0 });
    expect(pick({ ...data, camera, xCss: point.x, yCss: point.y, detail: 'coarse' })).toMatchObject(
      {
        kind: 'node',
        id: 'left',
        face: 'top',
        address: { kind: 'nodes', chunk: 0, row: 0 },
      },
    );
  },
);

it('keeps a sub-Float32 tail of a fractional span inside the transferred search bounds', () => {
  const input = scene();
  const width = 1.5 + 2 ** -24;
  const data = transfer({
    ...input,
    edges: [],
    routes: [],
    nodes: [{ id: 'left', containerId: 'root', footprint: [width, 0.75] }, input.nodes[1]!],
  });
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 16.75,
    centerV: 2.375,
    zoom: 128,
    widthCss: 64,
    heightCss: 64,
  });
  expect(data.snapshot.chunks[0]!.nodes.spanU[0]).toBe(width);
  expect(pick({ ...data, camera, xCss: 32 + 2 ** -17, yCss: 32 })).toMatchObject({ id: 'left' });
  expect(pick({ ...data, camera, xCss: 32 + 2 ** -16, yCss: 32 })).toMatchObject({ id: 'root' });
});

it('rejects a fractional grid footprint even when its iterator yields integers', () => {
  const footprint = [3.5, 1] as const;
  Object.defineProperty(footprint, Symbol.iterator, { value: () => [1, 1].values() });
  const node = { id: 'left', containerId: 'root', footprint };
  expect(() => layoutGraph({ ...scene(), nodes: [node], edges: [] })).toThrow(
    /integer grid footprint/,
  );
});

it.each(['layout', 'pack'] as const)(
  'captures the indexed footprint only once during %s',
  (step) => {
    const input = scene();
    const width = step === 'layout' ? 2 : 1.5;
    const depth = step === 'layout' ? 3 : 0.75;
    const reads = { pair: 0, u: 0, v: 0 };
    const pair: [number, number] = [width, depth];
    Object.defineProperties(pair, {
      0: { get: () => (++reads.u === 1 ? width : 1) },
      1: { get: () => (++reads.v === 1 ? depth : 1) },
      [Symbol.iterator]: { value: () => [1, 1].values() },
    });
    const node = {
      ...input.nodes[0]!,
      ports: [{ ...input.nodes[0]!.ports![0]!, u: width }],
      get footprint() {
        reads.pair++;
        return pair;
      },
    };
    const source = { ...input, nodes: [node, input.nodes[1]!] };
    const placed = step === 'layout' ? layoutGraph(source).scene : source;
    const { snapshot } = transfer(placed);
    const nodes = snapshot.chunks[0]!.nodes;
    expect([nodes.spanU[0], nodes.spanV[0]]).toEqual([width, depth]);
    expect(reads).toEqual({ pair: 1, u: 1, v: 1 });
  },
);

it('keeps the packed port at the checked route end when a footprint getter moves the input', () => {
  const input = scene();
  const left = input.nodes[0]!;
  const port = { ...left.ports![0]! };
  const node = {
    ...left,
    ports: [port],
    get footprint() {
      port.v = 0.75;
      return left.footprint!;
    },
  };
  const { snapshot } = transfer({ ...input, nodes: [node, input.nodes[1]!] });
  const end = snapshot.nodes[0]!.ports[0]!;
  expect(port.v).toBe(0.75);
  expect(end).toEqual(left.ports![0]);
  expect(snapshot.edgeSpans.endV[0]).toBe(input.placements[0]!.v + end.v);
});

it.each([1.5, 2])('keeps the checked identity and position when reading a width of %f', (width) => {
  const input = scene();
  const placement = { ...input.placements[0]!, u: 1, v: 1 };
  const node = {
    id: 'left',
    containerId: 'root',
    ports: [{ id: 'end', side: 'uMax', u: width, v: 0.5, z: 0 } as const],
    get footprint() {
      placement.v = 2;
      this.id = 'moved';
      this.containerId = 'other';
      return [width, 1] as const;
    },
  };
  const { snapshot } = transfer({
    ...input,
    nodes: [node, input.nodes[1]!],
    placements: [placement, input.placements[1]!],
    routes: [
      {
        edgeId: 'path',
        points: [
          { u: 17, v: 1.5 },
          { u: 1 + width, v: 1.5 },
        ],
      },
    ],
  });
  expect(placement.v).toBe(2);
  const packed = snapshot.nodes[0]!;
  expect(packed).toMatchObject({ id: 'left', containerId: 'root' });
  const port = packed.ports[0]!;
  const rows = snapshot.chunks[0]!.nodes;
  expect([rows.u[0]! + port.u, rows.v[0]! + port.v]).toEqual([
    snapshot.edgeSpans.endU[0],
    snapshot.edgeSpans.endV[0],
  ]);
});

it.each(['nodes', 'landmarks'] as const)(
  'reads each %s table once for identity and dimensions',
  (kind) => {
    const input = scene();
    const first = { ...input.nodes[0]!, kind: 'first' };
    const last = { ...input.nodes[1]!, kind: 'last', footprint: [0.5, 1] as const };
    const table = vi.fn(() => [last, first]).mockReturnValueOnce([first, last]);
    const source = { ...input, nodes: [], landmarks: [] };
    Object.defineProperty(source, kind, { get: table });
    const { snapshot } = transfer(source);
    expect(table).toHaveBeenCalledTimes(1);
    expect(snapshot[kind].map((row) => row.id)).toEqual(['left', 'right']);
    expect(snapshot.chunks.map((chunk) => chunk[kind].spanU[0])).toEqual([1.5, 0.5]);

    const swapped = vi
      .fn(() => [first, last])
      .mockReturnValueOnce([{ ...first, footprint: last.footprint }, last]);
    const invalid = { ...input, nodes: [], landmarks: [] };
    Object.defineProperty(invalid, kind, { get: swapped });
    expect(() => packScene(invalid)).toThrow('Invalid coordinates or side of port');
  },
);

it.each(['nodes', 'landmarks'] as const)(
  'rejects a reused %s record with different dimensions',
  (kind) => {
    const input = scene();
    for (const identity of ['stored', 'getter', 'cached', 'reset']) {
      const stored = identity === 'stored' || identity === 'reset';
      const rows = input.nodes.slice();
      let active = 0;
      const id = () => input.nodes[active]!.id;
      const shared = {
        kind: 'fixture',
        containerId: 'root',
        get ports() {
          return input.nodes[active]!.ports;
        },
        get attributes() {
          if (identity === 'reset') {
            Object.assign(this, { id: input.nodes[0]!.id });
          }
          return {};
        },
        get footprint() {
          if (identity === 'reset') {
            Object.assign(this, { id: id() });
          }
          // A lazy row can cache its ID when it materializes its dimensions.
          if (identity === 'cached') {
            Object.defineProperty(this, 'id', { value: id() });
          }
          return active ? [1.5, 0.75] : [0.5, 1];
        },
      };
      if (!stored) {
        Object.defineProperty(shared, 'id', { configurable: true, get: id });
      }
      for (let i = 0; i < rows.length; i++) {
        Object.defineProperty(rows, i, {
          get() {
            active = i;
            if (stored) {
              Object.assign(shared, { id: id() });
            }
            return shared;
          },
        });
      }
      const source = { ...input, nodes: [], landmarks: [] };
      Object.defineProperty(source, kind, { value: rows });
      // Reusing the final width would incorrectly accept the first port.
      expect(() => packScene(source)).toThrow('Changed source identity for left');
    }
  },
);

it('retains the checked owners and metadata when an earlier footprint edits another row', () => {
  const input = scene();
  const child = { id: 'child', parentId: 'root' };
  const floor = {
    ...input.fragments[0]!,
    fragmentId: 'nested',
    logicalContainerId: 'child',
    u: 16,
    spanU: 16,
  };
  const right = { id: 'right', containerId: 'child', attributes: { metric: 1 } };
  const marker = { id: 'marker', containerId: 'child', kind: 'fixture' };
  const placement = { ...input.placements[1]!, fragmentId: 'nested' };
  const corridor = { id: 'lane', points: input.routes[0]!.points };
  const left = {
    ...input.nodes[0]!,
    get footprint() {
      right.containerId = 'root';
      right.attributes.metric = 2;
      marker.containerId = 'root';
      marker.kind = 'edited';
      child.id = 'changed';
      corridor.id = 'changed';
      return [1.5, 0.75] as const;
    },
  };
  const { snapshot } = transfer({
    ...input,
    containers: [input.containers[0]!, child],
    fragments: [input.fragments[0]!, floor],
    nodes: [left, right],
    landmarks: [marker],
    placements: [input.placements[0]!, placement, { ...placement, entityId: 'marker', u: 19 }],
    corridors: [corridor],
  });
  expect(snapshot.containers[1]!.id).toBe('child');
  expect(snapshot.nodes[1]).toMatchObject({ containerId: 'child', attributes: { metric: 1 } });
  expect(snapshot.landmarks[0]).toMatchObject({ containerId: 'child', kind: 'fixture' });
  expect(snapshot.chunks[1]!.nodes.fragmentIndex[0]).toBe(1);
  expect(snapshot.chunks[1]!.landmarks.fragmentIndex[0]).toBe(1);
  expect(snapshot.corridorIds).toEqual(['lane']);
});

it('uses the original grid for ground and objects if a footprint moves the input origin', () => {
  const input = scene();
  const origin = { u: 0, v: 0 };
  const left = {
    ...input.nodes[0]!,
    get footprint() {
      origin.u = 1;
      return [1.5, 0.75] as const;
    },
  };
  const { snapshot } = transfer({ ...input, origin, nodes: [left, input.nodes[1]!] });
  expect(origin.u).toBe(1);
  expect(snapshot.origin).toEqual({ u: 0, v: 0 });
  expect(snapshot.chunks[0]!.origin[0]).toBe(0);
  expect(snapshot.chunks[0]!.ground.minU[0]).toBe(0);
  expect(snapshot.chunks[1]!.origin[0]).toBe(16);
});

it('checks the exact fractional endpoint written to the prepared route', () => {
  const input = scene();
  const [start, end] = input.routes[0]!.points;
  const reads = { target: 0, points: 0, u: 0, v: 0 };
  const edge = {
    ...input.edges[0]!,
    get target() {
      return ++reads.target === 1 ? input.edges[0]!.target : { entityId: 'right' };
    },
  };
  const target = {
    get u() {
      return ++reads.u === 1 ? end!.u : 12;
    },
    get v() {
      reads.v++;
      return end!.v;
    },
  };
  const route = {
    edgeId: 'path',
    get points() {
      return [start!, ++reads.points === 1 ? target : { u: 15, v: end!.v }];
    },
  };
  const { snapshot } = transfer({ ...input, edges: [edge], routes: [route] });
  expect(reads).toEqual({ target: 1, points: 1, u: 1, v: 1 });
  expect(snapshot.edges[0]!.target).toEqual(input.edges[0]!.target);
  expect([snapshot.edgeSpans.endU[0], snapshot.edgeSpans.endV[0]]).toEqual([16.75, 2.375]);

  const points = [start!, { u: 15, v: end!.v }];
  Object.defineProperty(points, 'at', { value: () => end });
  expect(() => packScene({ ...input, routes: [{ edgeId: 'path', points }] })).toThrow(
    'Route path misses port left/end',
  );
});

it('reads each routed origin once across two routes from a primary fragment to a node', () => {
  const input = scene();
  const read = vi.fn((value: number) => value);
  function trackOrigin<T extends { u: number; v: number }>(item: T) {
    return {
      ...item,
      get u() {
        return read(item.u);
      },
      get v() {
        return read(item.v);
      },
    };
  }
  const fragment = trackOrigin({
    ...input.fragments[0]!,
    spanU: 17,
    ports: [{ id: 'start', side: 'uMax', u: 17, v: 2.375, z: 0 } as const],
  });
  const edge = { ...input.edges[0]!, source: { entityId: 'root', portId: 'start' } };
  const route = input.routes[0]!;
  const { snapshot } = transfer({
    ...input,
    fragments: [fragment],
    placements: [trackOrigin(input.placements[0]!), input.placements[1]!],
    edges: [edge, { ...edge, id: 'other' }],
    routes: [route, { ...route, edgeId: 'other' }],
  });
  expect(read).toHaveBeenCalledTimes(4);
  const ground = snapshot.fragments[0]!;
  expect(ground.u + ground.ports![0]!.u).toBe(snapshot.edgeSpans.startU[0]);
  expect(ground.v + ground.ports![0]!.v).toBe(snapshot.edgeSpans.startV[0]);
});

it.each(['layout', 'pack'] as const)(
  'captures each indexed port and its fields once during %s',
  (step) => {
    const input = scene();
    const reads = { list: 0, row: 0, id: 0, side: 0, u: 0, v: 0, z: 0 };
    const original = { id: 'end', side: 'uMax', u: 1, v: 0.5, z: 1 } as const;
    const port = { ...original };
    for (const key of ['id', 'side', 'u', 'v', 'z'] as const) {
      Object.defineProperty(port, key, {
        get() {
          reads[key]++;
          return key === 'z' && reads.z > 1 ? 2 : original[key];
        },
      });
    }
    const ports = [port];
    Object.defineProperty(ports, 0, {
      get() {
        reads.row++;
        return port;
      },
    });
    const node = {
      id: 'left',
      containerId: 'root',
      get ports() {
        reads.list++;
        return ports;
      },
    };
    const ground = { id: 'corner', side: 'uMin', u: 0, v: 0, z: 0 } as const;
    const primary = { get: vi.fn(() => [ground]) };
    const source = {
      ...input,
      containers: [Object.defineProperty({ ...input.containers[0]! }, 'ports', primary)],
      fragments: [Object.defineProperty({ ...input.fragments[0]! }, 'ports', primary)],
      nodes: [node, input.nodes[1]!],
      routes: [],
    };
    const placed = step === 'layout' ? layoutGraph(source).scene : source;
    const { snapshot } = transfer(placed);
    expect(snapshot.nodes[0]!.ports).toEqual([original]);
    expect(snapshot.fragments[0]!.ports).toEqual([ground]);
    expect(primary.get).toHaveBeenCalledOnce();
    expect(reads).toEqual({ list: 1, row: 1, id: 1, side: 1, u: 1, v: 1, z: 1 });
  },
);

it('checks the height of indexed ports even when the input iterator hides them', () => {
  const input = scene();
  const ports = [{ id: 'end', side: 'uMax', u: 1, v: 0.5, z: 2 } as const];
  Object.defineProperty(ports, Symbol.iterator, { value: () => [].values() });
  const node = { id: 'left', containerId: 'root', ports };
  const source = { ...input, nodes: [node, input.nodes[1]!], routes: [] };
  expect(() => packScene(source)).toThrow(/heightEnvelope/);
  expect(() => layoutGraph(source)).toThrow(/heightEnvelope/);
});

it('rejects an inherited row in the port table', () => {
  const input = scene();
  const left = input.nodes[0]!;
  const ports = [...left.ports!];
  Reflect.deleteProperty(ports, 0);
  Object.setPrototypeOf(ports, left.ports!);
  expect(() => packScene({ ...input, nodes: [{ ...left, ports }, input.nodes[1]!] })).toThrow(
    /ports of left/,
  );
});

it('rejects fractional grid slots, out-of-bounds ports and collapsed physical extents', () => {
  const input = scene();
  expect(() => layoutGraph(input)).toThrow(/integer grid footprint/);
  const left = input.nodes[0]!;
  expect(() =>
    packScene({ ...input, nodes: [{ ...left, footprint: [1.499, 0.75] }, input.nodes[1]!] }),
  ).toThrow(/port/);
  expect(() =>
    world.resolve({
      source: { type: 'node', footprint: [1, Number.MIN_VALUE], heightEnvelope: 1 },
      view: { mode: 'plan' },
    }),
  ).toThrow(/footprint/);
  for (const span of [0, NaN, Infinity, 2 ** 32, 2 ** -23]) {
    expect(() =>
      packScene({
        ...input,
        edges: [],
        routes: [],
        nodes: [{ id: 'left', containerId: 'root', footprint: [span, 0.75] }, input.nodes[1]!],
      }),
    ).toThrow(/footprint/);
    const snapshot = packScene(input);
    snapshot.chunks[0]!.nodes.spanU[0] = span;
    expect(() => buildSpatialIndex(snapshot)).toThrow(/object bounds/);
  }
});

function singleNode(originU: number, u: number, width: number) {
  const input = scene();
  return packScene({
    ...input,
    origin: { u: originU, v: 0 },
    fragments: [{ ...input.fragments[0]!, u: originU, spanU: 0.9 }],
    nodes: [{ id: 'left', containerId: 'root', footprint: [width, 1], attributes: { metric: 1 } }],
    placements: [{ ...input.placements[0]!, u }],
    edges: [],
    routes: [],
  });
}

it('keeps a scaled part at a zero world edge inside its local page on install and stage edits', () => {
  const snapshot = singleNode(-0.9, -0.4, 0.4);
  expect(snapshot.chunks[0]!.bounds.maxU).toBe(0);
  const assembly = Prisms.assemblies[0]!;
  const pack = compileWorldPack({
    ...Prisms,
    landmarkFallback: Prisms.node,
    assemblies: [
      {
        id: assembly.id,
        variants: [
          {
            ...assembly.variants[0]!,
            stages: [
              {
                id: 'base',
                threshold: 0,
                boxes: [{ min: [0, 0, 0], max: [1, 1, 1], material: 'accent' }],
              },
              {
                id: 'inset',
                threshold: 1,
                boxes: [{ min: [0.2, 0, 0], max: [1, 1, 1], material: 'accent' }],
              },
            ],
          },
        ],
      },
    ],
  });
  // The inset offset plus its scaled width rounds up from 0.9 to 0.9000000000000001.
  const binding = prepareScene(snapshot, pack, 'fractional');
  const backend = { patchInstances: vi.fn() };
  expect(binding.patch(backend, 'left', 'metric', 0).patch?.attributeRevision).toBe(1);
  backend.patchInstances.mockClear();
  expect(binding.patch(backend, 'left', 'metric', 1).patch?.attributeRevision).toBe(2);
  expect(backend.patchInstances).toHaveBeenCalled();
});

it('rejects a collapsed Prisms part at render preparation after the footprint survives indexing', () => {
  const snapshot = singleNode(0, 0, 2 ** -149);
  expect(buildSpatialIndex(snapshot).entityCount).toBe(1);
  expect(() => prepareScene(snapshot, world, 'tiny')).toThrow(/Invalid instance scale/);
});

it('measures the visible shell with the same mapped stage and scale as the renderer', () => {
  const request = {
    source: { type: 'node', footprint: [1.5, 0.75], heightEnvelope: 4 },
    view: { mode: 'isometric' },
    detail: 'coarse',
    attributes: { metric: 1 },
  } as const;
  const initial = resolveAssemblyRender(world, request);
  expect(initial.actualHeight).toBeCloseTo(3.98, 6);
  expect(coarseSilhouette(initial)).toEqual(world.resolve(request).silhouette);
  const edited = resolveAssemblyRender(world, request, { key: 'metric', value: 0 });
  expect(edited.actualHeight).toBeCloseTo(1.44, 6);
  expect(coarseSilhouette(edited)).toEqual(
    world.resolve({ ...request, attributes: { metric: 0 } }).silhouette,
  );
  expect(resolveAssemblyRender(world, request, { key: 'height', value: 0 }).actualHeight).toBe(
    initial.actualHeight,
  );
  const flat = resolveAssemblyRender(world, {
    ...request,
    source: { ...request.source, heightEnvelope: 0 },
  });
  expect(flat.actualHeight).toBe(0);
  expect(coarseSilhouette(flat)).toEqual({ type: 'rectangle', footprint: [1.5, 0.75] });
});
