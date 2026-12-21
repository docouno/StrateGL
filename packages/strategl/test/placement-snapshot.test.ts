import { expect, it, vi } from 'vitest';
import {
  compileWorldPack,
  createInteractionController,
  createViewportCamera,
  pick,
  Prisms,
} from '../src/index.js';
import {
  buildSpatialIndex,
  createEdgeRouter,
  getTransferList,
  layoutGraph,
  openSnapshot,
  packScene,
  type GraphLayout,
  type LayoutBranch,
  type PlacementMode,
  type Point,
  type SceneSnapshot,
} from '../src/layout.js';
import { routeEdgePath } from '../src/layout/edge-router.js';
import * as validation from '../src/layout/validate-snapshot.js';
import {
  assertSnapshotUnchanged,
  prepareExplicit,
  prepareScene,
  readSceneOptions,
} from '../src/runtime/scene.js';

const world = compileWorldPack(Prisms);

// One wide direct block above two narrower primaries. The first is a unary wrapper.
function junction(mode: PlacementMode = 'docked') {
  return layoutGraph(
    {
      containers: [
        { id: 'a', parentId: 'wrapper' },
        { id: 'wrapper', parentId: 'root' },
        { id: 'b', parentId: 'root' },
        { id: 'root', parentId: null },
      ],
      nodes: [
        { id: 'left', containerId: 'a' },
        { id: 'right', containerId: 'b' },
      ],
      landmarks: [{ id: 'wide', kind: 'fixture', containerId: 'root', footprint: [4, 1] }],
      edges: [
        {
          id: 'across',
          source: { entityId: 'left' },
          target: { entityId: 'right' },
          directed: true,
        },
      ],
    },
    { placementMode: () => mode, minFreeSlots: 0, reserveRatio: 0 },
  );
}

function rejectSnapshot(snapshot: SceneSnapshot) {
  expect(() => openSnapshot(snapshot)).toThrow(RangeError);
  expect(() => buildSpatialIndex(snapshot)).toThrow(RangeError);
  expect(() => createInteractionController({ snapshot })).toThrow(RangeError);
  for (const options of [{}, { routing: true }, { lod: { maxInstances: 200 } }]) {
    expect(() => prepareScene(snapshot, world, 'invalid', options)).toThrow(RangeError);
  }
}

it.each(['separated', 'continuous', 'docked'] as const)(
  'transfers %s placement through the full snapshot only',
  (mode) => {
    const layout = junction(mode);
    const snapshot = packScene(layout);
    const manual = packScene(layout.scene);
    expect(manual.branches).toEqual([]);
    expect(manual.leaves).toEqual([]);
    expect(prepareScene(manual, world, 'manual').routing).toBeUndefined();
    expect(snapshot.branches).toEqual(layout.branches);
    expect(snapshot.branches).not.toBe(layout.branches);
    const buffers = getTransferList(snapshot);
    expect(buffers).toHaveLength(getTransferList(manual).length);
    const copy = structuredClone(snapshot, { transfer: buffers });
    expect(buffers.every((b) => b.byteLength === 0)).toBe(true);
    expect(copy.branches).toEqual(layout.branches);
    expect(copy.leaves).toEqual(layout.leaves);
    expect(openSnapshot(copy).patchAttribute('right', 'metric', 1)?.attributeRevision).toBe(1);
    expect(buildSpatialIndex(copy).fragmentCount).toBe(4);
    expect(prepareScene(copy, world, 'copy', { routing: true }).routing?.edges.has('across')).toBe(
      true,
    );
  },
);

it('checks every shared interval and portal before accepting geometry', () => {
  const layout = junction();
  const snapshot = packScene(layout);
  const branch = layout.branches[0]!;
  const [upright, left, right] = branch.contacts;
  expect(branch.contacts).toEqual([
    {
      beforeId: 'p:wrapper',
      afterId: 'p:b',
      axis: 'u',
      at: 5,
      start: 5,
      end: 8,
      portal: { u: 5, v: 6.5 },
    },
    {
      beforeId: 'b:root',
      afterId: 'p:wrapper',
      axis: 'v',
      at: 5,
      start: 2,
      end: 5,
      portal: { u: 3.5, v: 5 },
    },
    {
      beforeId: 'b:root',
      afterId: 'p:b',
      axis: 'v',
      at: 5,
      start: 5,
      end: 8,
      portal: { u: 6.5, v: 5 },
    },
  ]);
  const invalid: LayoutBranch[][] = [
    [],
    [branch, branch],
    [{ ...branch, mode: 'continuous' }],
    [{ ...branch, mode: 'separated', contacts: [] }],
    [{ ...branch, parentId: 'root' }],
    [{ ...branch, contacts: [] }],
    [{ ...branch, contacts: [upright!, left!] }],
    [{ ...branch, contacts: [upright!, right!, left!] }],
    [{ ...branch, contacts: [upright!, { ...left!, portal: { u: 3, v: 5 } }, right!] }],
  ];
  for (const patch of [
    { beforeId: 'p:a' },
    { afterId: 'b' },
    { axis: 'v' as const },
    { at: 6 },
    { start: 6 },
    { end: 9 },
    { portal: null },
    { portal: { u: 5, v: 6 } },
  ]) {
    invalid.push([{ ...branch, contacts: [{ ...upright!, ...patch }, left!, right!] }]);
  }
  for (const branches of invalid) {
    const candidate = { ...layout, branches };
    expect(() => createEdgeRouter(candidate)).toThrow(RangeError);
    expect(() => packScene(candidate)).toThrow(RangeError);
    rejectSnapshot({ ...snapshot, branches });
  }
  rejectSnapshot({ ...snapshot, leaves: [] });
  const alteredLeaf = structuredClone(snapshot);
  Object.assign(alteredLeaf.leaves[0]!, { u: 1 });
  rejectSnapshot(alteredLeaf);
  const moved = structuredClone(snapshot);
  moved.chunks[0]!.nodes.u[0]! += 1;
  rejectSnapshot(moved);
});

it('counts occupied slots per leaf across nodes and landmarks', () => {
  const layout = layoutGraph(
    {
      containers: [
        { id: 'root', parentId: null },
        { id: 'child', parentId: 'root' },
      ],
      nodes: [
        { id: 'a', containerId: 'child' },
        { id: 'b', containerId: 'root' },
        { id: 'site', containerId: 'root', footprint: [2, 1] },
      ],
      landmarks: [{ id: 'marker', kind: 'fixture', containerId: 'child' }],
      edges: [],
    },
    { placementMode: () => 'docked', minFreeSlots: 2 },
  );
  const snapshot = packScene(layout);
  expect(openSnapshot(snapshot)).toBeDefined();

  const missing = structuredClone(snapshot);
  const child = missing.leaves.find((leaf) => leaf.logicalContainerId === 'child')!;
  Object.assign(child.grid!, { occupied: 3 });
  rejectSnapshot(missing);

  const { nodes, landmarks } = snapshot.chunks[0]!;
  landmarks.u[0] = nodes.u[0]!;
  landmarks.v[0] = nodes.v[0]!;
  rejectSnapshot(snapshot);
});

it('requires the complete snapshot schema even for an empty tree', () => {
  const layout = layoutGraph({
    containers: [{ id: 'root', parentId: null }],
    nodes: [],
    landmarks: [],
    edges: [],
  });
  const snapshot = packScene(layout);
  expect(snapshot.branches).toEqual([]);
  expect(prepareScene(snapshot, world, 'leaf', { routing: true }).routing).toBeDefined();
  const index = buildSpatialIndex(snapshot);
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 1,
    centerV: 1,
    zoom: 10,
    widthCss: 100,
    heightCss: 100,
  });
  for (const patch of [{ branches: undefined }, { leaves: undefined }, { schemaVersion: 4 }]) {
    const invalid = { ...snapshot, ...patch } as unknown as SceneSnapshot;
    rejectSnapshot(invalid);
    expect(() => getTransferList(invalid)).toThrow(RangeError);
    expect(() => pick({ snapshot: invalid, index, world, camera, xCss: 50, yCss: 50 })).toThrow(
      RangeError,
    );
  }
  const missing = { ...layout, branches: undefined } as unknown as typeof layout;
  expect(() => packScene(missing)).toThrow(RangeError);
  expect(() => createEdgeRouter(missing)).toThrow(RangeError);
});

function readOnce<T extends object>(row: T, key: keyof T) {
  const value = row[key];
  let read = false;
  Object.defineProperty(row, key, {
    get() {
      if (read) {
        throw new Error('Second read of ' + String(key));
      }
      read = true;
      return value;
    },
  });
}

it('edits the original records after discarding temporary validation geometry', () => {
  const snapshot = packScene(junction());
  const { nodes, landmarks, chunks } = snapshot;
  for (const key of ['nodes', 'landmarks', 'chunks'] as const) {
    readOnce(snapshot, key);
  }
  const validate = vi.spyOn(validation, 'validateSceneSnapshot');
  const editor = openSnapshot(snapshot);
  expect(validate).toHaveBeenCalledTimes(1);
  const checked: unknown = validate.mock.results[0]!.value;
  expect(checked).not.toHaveProperty('captured');
  const node = editor.patchAttribute('right', 'value', 2)!;
  const marker = editor.patchAttribute('wide', 'value', 3)!;
  expect(chunks[node.chunk]!.nodes.entityIndex[node.row]).toBe(1);
  expect(chunks[marker.chunk]!.landmarks.entityIndex[marker.row]).toBe(0);
  expect(chunks[marker.chunk]!.attributeRevision).toBe(marker.attributeRevision);
  expect(nodes[1]!.attributes.value).toBe(2);
  expect(landmarks[0]!.attributes.value).toBe(3);
  expect(() => editor.patchAttribute('root', 'value', 4)).toThrow(/Unknown patch target/);
});

it.each(['nodes', 'landmarks'] as const)(
  'rejects container IDs reused by %s in an editor',
  (kind) => {
    const snapshot = packScene(junction());
    Object.assign(snapshot[kind][0]!, { id: 'root' });
    expect(() => openSnapshot(snapshot)).toThrow(/Duplicate snapshot ID/);
  },
);

it('keeps installed chunk revisions current when reusing geometry for detail changes', () => {
  const snapshot = packScene(junction());
  const direct = prepareScene(snapshot, world, 'direct');
  const backend = { patchInstances() {} };
  direct.patch(backend, 'wide', 'value', 1);
  assertSnapshotUnchanged(direct);
  const options = readSceneOptions({ routing: true, lod: { maxInstances: 200 } });
  const detail = prepareExplicit(snapshot, world, 'detail', options, direct);
  expect(detail.snapshot).toBe(direct.snapshot);
  const { patch } = detail.patch(backend, 'right', 'value', 2);
  expect(detail.snapshot.chunks[patch!.chunk]!.attributeRevision).toBe(patch!.attributeRevision);
  assertSnapshotUnchanged(detail);
});

it('captures a single value for each object ID during packing', () => {
  const layout = junction();
  readOnce(layout.scene.nodes[0]!, 'id');
  readOnce(layout.scene.landmarks[0]!, 'id');
  const snapshot = packScene(layout);
  expect(snapshot.nodes[0]!.id).toBe('left');
  expect(snapshot.landmarks[0]!.id).toBe('wide');
});

it('finishes reading a landmark field before requesting another view of the same pair', () => {
  const layout = junction();
  const marker = layout.scene.landmarks[0]!;
  const pair: [number, number] = [4, 1];
  const port = {
    id: 'bottom',
    side: 'vMax',
    get u() {
      return pair[0];
    },
    v: 1,
    z: 0,
  } as const;
  const landmark = {
    ...marker,
    get footprint() {
      pair[0] = 4;
      return pair;
    },
    get ports() {
      pair[0] = 2;
      return [port];
    },
    get attributes() {
      pair[0] = 1;
      return { size: pair[0] };
    },
  };
  const edge = { ...layout.scene.edges[0]!, source: { entityId: marker.id } };
  const scene = { ...layout.scene, landmarks: [landmark], edges: [edge] };
  const input = { ...layout, scene };
  const copy = structuredClone(input);
  const route = createEdgeRouter(copy).route(edge.id);
  expect(route.status).toBe('routed');
  expect.soft(layoutGraph(scene)).toEqual(layoutGraph(copy.scene));
  expect.soft(createEdgeRouter(input).route(edge.id)).toEqual(route);
  expect(packScene(input)).toEqual(packScene(copy));
});

it.each(['nodes', 'landmarks', 'mixed tables'] as const)(
  'captures dimensions in %s before advancing to the next record',
  (kind) => {
    const source = [
      { id: 'x', containerId: 'a', kind: 'fixture', footprint: [3, 2] },
      { id: 'y', containerId: 'b', kind: 'fixture', footprint: [2, 2] },
    ] as const;
    const graph = {
      containers: [
        { id: 'root', parentId: null },
        { id: 'a', parentId: 'root' },
        { id: 'b', parentId: 'root' },
      ],
      nodes: kind === 'nodes' ? source : kind === 'mixed tables' ? [source[0]] : [],
      landmarks: kind === 'landmarks' ? source : kind === 'mixed tables' ? [source[1]] : [],
      edges: [{ id: 'e', source: { entityId: 'x' }, target: { entityId: 'y' }, directed: true }],
    };
    const layout = layoutGraph(graph, {
      placementMode: () => 'docked',
      minFreeSlots: 0,
      reserveRatio: 0,
    });
    const pair = [0, 0];
    const records = source.map((row) => Object.freeze({ ...row, footprint: pair }));
    function current(i: number) {
      pair[0] = source[i]!.footprint[0];
      pair[1] = source[i]!.footprint[1];
      return records[i]!;
    }
    if (kind === 'mixed tables') {
      Object.defineProperty(layout.scene, 'nodes', { get: () => [current(0)] });
      Object.defineProperty(layout.scene, 'landmarks', { get: () => [current(1)] });
    } else {
      for (const i of source.keys()) {
        Object.defineProperty(layout.scene[kind], i, { get: () => current(i) });
      }
    }
    function widths(snapshot: SceneSnapshot) {
      const { nodes, landmarks } = snapshot.chunks[0]!;
      return [...nodes.spanU, ...landmarks.spanU];
    }
    const route = createEdgeRouter(layout).route('e');
    const snapshot = packScene(layout);
    expect(widths(snapshot)).toEqual([3, 2]);
    expect(widths(packScene(layout.scene))).toEqual([3, 2]);
    const scene = prepareScene(snapshot, world, 'view', {
      routing: true,
      lod: { maxInstances: 200 },
    });
    const installed = routeEdgePath(scene.routing!, 'e').route;
    expect(installed?.points[0]).toEqual({ u: 4.5, v: 3 });
    expect(route).toMatchObject({ status: 'routed', route: installed });
  },
);

it.each(['table', 'row'])('measures a manual %s that caches its first result', (kind) => {
  const source = junction().scene;
  let width = 0;
  const left = {
    ...source.nodes[0]!,
    get footprint() {
      return [width, 1] as const;
    },
  };
  const nodes = [left, source.nodes[1]!];
  const scene = {
    ...source,
    nodes,
    get landmarks() {
      width = 4;
      return source.landmarks;
    },
  };
  const [owner, key, value] =
    kind === 'table' ? ([scene, 'nodes', nodes] as const) : ([nodes, 0, left] as const);
  Object.defineProperty(owner, key, {
    configurable: true,
    get() {
      width = 1;
      Object.defineProperty(owner, key, { value });
      return value;
    },
  });
  const snapshot = packScene(scene);
  expect([...snapshot.chunks[0]!.nodes.spanU]).toEqual([1, 1]);
  expect([...snapshot.chunks[0]!.landmarks.spanU]).toEqual([4]);
});

it('rejects a primary bound that would fail on a later switch to adaptive detail', () => {
  for (const change of [{ maxU: 2 }, { minZ: 1 }, { maxHeightZ: 0 }]) {
    const snapshot = packScene(junction());
    const wrapper = snapshot.fragments.find((f) => f.logicalContainerId === 'wrapper')!;
    Object.assign(wrapper.bounds, change);
    rejectSnapshot(snapshot);
  }
  const leaf = packScene(junction());
  Object.assign(leaf.fragments.find((f) => f.logicalContainerId === 'b')!.bounds, {
    maxHeightZ: 0,
  });
  rejectSnapshot(leaf);
});

it('reuses the checked endpoints when routing is disabled and re-enabled', () => {
  const snapshot = packScene(junction());
  const e = snapshot.edges[0]!;
  for (const key of ['id', 'source', 'target', 'directed'] as const) {
    readOnce(e, key);
  }
  const enabled = readSceneOptions({ routing: true });
  const first = prepareScene(snapshot, world, 'off');
  const second = prepareExplicit(snapshot, world, 'on', enabled, first);
  const third = prepareExplicit(snapshot, world, 'off-again', readSceneOptions(), second);
  const last = prepareExplicit(snapshot, world, 'on-again', enabled, third);
  expect(first.routing).toBeUndefined();
  expect(second.routing?.edges.has('across')).toBe(true);
  expect(third.routingEnabled).toBe(false);
  expect(last.routingEnabled).toBe(true);
  expect(last.routing).toBe(second.routing);
});

it('captures physical topology before building pages and reuses it when routing is enabled', () => {
  const expected = junction();
  const layout = junction();
  const contact = layout.branches[0]!.contacts[0]!;
  readOnce(contact.portal!, 'v');
  readOnce(contact, 'at');
  readOnce(layout.branches[0]!, 'contacts');
  readOnce(layout, 'branches');
  const snapshot = packScene(layout);
  Object.assign(contact, { start: 0 });
  expect(snapshot.branches).toEqual(expected.branches);
  const hostContact = snapshot.branches[0]!.contacts[0]!;
  const hostLeaf = snapshot.leaves[0]!;
  readOnce(hostContact.portal!, 'u');
  readOnce(hostContact, 'axis');
  readOnce(snapshot.branches[0]!, 'mode');
  readOnce(snapshot, 'branches');
  readOnce(hostLeaf, 'u');
  readOnce(snapshot, 'leaves');
  const first = prepareScene(snapshot, world, 'current');
  expect(first.routing).toBeUndefined();
  Object.assign(hostContact, { start: 0 });
  Object.assign(hostLeaf, { v: 0 });
  const options = readSceneOptions({ routing: true, lod: { maxInstances: 200 } });
  const second = prepareExplicit(snapshot, world, 'next', options, first);
  expect(second.snapshot.branches).toEqual(expected.branches);
  expect(second.snapshot.leaves).toEqual(expected.leaves);
  expect(second.routing?.edges.has('across')).toBe(true);
  const candidate = packScene(expected);
  Object.assign(candidate.branches[0]!.contacts[0]!, { end: 7 });
  expect(() => prepareExplicit(candidate, world, 'bad', options, second)).toThrow(RangeError);
  expect(second.snapshot.branches).toEqual(expected.branches);
});

it('captures the source before the target advances a shared edge cursor', () => {
  const layout = junction();
  const original = layout.scene.edges[0]!;
  let current = original.source;
  const endpoint = () =>
    Object.freeze({
      get entityId() {
        return current.entityId;
      },
    });
  const source = endpoint();
  const target = endpoint();
  const edge = {
    ...original,
    get source() {
      current = original.source;
      return source;
    },
    get target() {
      current = original.target;
      return target;
    },
  };
  const scene = { ...layout.scene, edges: [edge] };
  const view = { ...layout, scene };
  expect(layoutGraph(scene).scene.edges).toEqual([original]);
  expect(packScene(view).edges).toEqual([original]);
  const actual = createEdgeRouter(view).route(original.id);
  expect(actual.status).toBe('routed');
  expect(actual).toEqual({ ...createEdgeRouter(layout).route(original.id), edge });
});

function temporaryPoints(layout: GraphLayout): GraphLayout {
  const buffer: Point[] = [];
  const portalLinks = layout.portalLinks.map(({ childId, parentId, points }) => ({
    childId,
    parentId,
    get points() {
      buffer.splice(0, buffer.length, ...points);
      return buffer;
    },
  }));
  return { ...layout, portalLinks };
}

it.each(['separated', 'continuous', 'docked'] as const)(
  'checks each %s exit before the next link reuses the point buffer',
  (mode) => {
    const layout = junction(mode);
    const view = temporaryPoints(layout);
    expect(packScene(view)).toEqual(packScene(layout));
    expect(createEdgeRouter(view).route('across')).toEqual(
      createEdgeRouter(layout).route('across'),
    );
  },
);

it('rejects a shifted exit even if the next link restores the original point', () => {
  const layout = layoutGraph({
    containers: [
      { id: 'root', parentId: null },
      { id: 'a', parentId: 'root' },
      { id: 'b', parentId: 'a' },
    ],
    nodes: [],
    landmarks: [],
    edges: [],
  });
  expect(layout.portalLinks[0]!.points).toEqual(layout.portalLinks[1]!.points);
  Object.assign(layout.portalLinks[0]!.points[0]!, { u: 1 });
  const view = temporaryPoints(layout);
  expect(() => packScene(view)).toThrow(/portal/);
  expect(() => createEdgeRouter(view)).toThrow(/portal/);
});

it('rejects a shifted shelf and a forged contact exit before a route is requested', () => {
  for (const shift of [-1, 1]) {
    const layout = junction();
    const child = layout.scene.fragments.find((f) => f.fragmentId === 'p:b')!;
    const leaf = layout.leaves.find((l) => l.id === 'p:b')!;
    const item = layout.scene.placements.find((p) => p.entityId === 'right')!;
    for (const box of [child, leaf, leaf.grid!, item]) {
      Object.assign(box, { u: box.u + shift });
    }
    expect(() => packScene(layout)).toThrow(/contact shelf/);
    expect(() => createEdgeRouter(layout)).toThrow(/contact shelf/);
  }
  const layout = junction();
  const exit = layout.portalLinks.find((link) => link.childId === 'p:b')!;
  expect(exit.points[0]).toEqual({ u: 6.5, v: 5 });
  Object.assign(exit.points[0]!, { u: 5.5 });
  expect(() => packScene(layout)).toThrow(/portal/);
  expect(() => createEdgeRouter(layout)).toThrow(/portal/);
});

it('checks branch preorder from the source table even if parents follow their children', () => {
  const layout = layoutGraph(
    {
      containers: [
        { id: 'inner-b', parentId: 'b' },
        { id: 'a', parentId: 'r' },
        { id: 'b', parentId: 'r' },
        { id: 'inner-a', parentId: 'a' },
        { id: 'r', parentId: null },
      ],
      nodes: [
        { id: 'one', containerId: 'a' },
        { id: 'two', containerId: 'b' },
      ],
      edges: [],
      landmarks: [],
    },
    {
      placementMode: ({ id }) => (id === 'r' ? 'separated' : id === 'a' ? 'docked' : 'continuous'),
    },
  );
  const snapshot = packScene(layout);
  expect(snapshot.branches.map((b) => b.parentId)).toEqual(['p:r', 'p:a', 'p:b']);
  expect(prepareScene(snapshot, world, 'mixed').snapshot.branches).toEqual(layout.branches);
  const [root, a, b] = snapshot.branches;
  const branches = [root!, b!, a!];
  expect(() => packScene({ ...layout, branches })).toThrow(RangeError);
  expect(() => createEdgeRouter({ ...layout, branches })).toThrow(RangeError);
  rejectSnapshot({ ...snapshot, branches });
});
