import { expect, it, vi } from 'vitest';
import { compileWorldPack, Prisms } from '../src/index.js';
import { createEdgeRouter, layoutGraph, packScene, type GraphLayout } from '../src/layout.js';
import { routeEdgePath } from '../src/layout/edge-router.js';
import { prepareScene } from '../src/runtime/scene.js';
import {
  moveRouteEnd,
  prepareHighlight,
  prepareMovedHighlight,
  type RequestedEdge,
} from '../src/runtime/routing.js';

const world = compileWorldPack(Prisms);
const a = { entityId: 'n0', portId: 'corner' };
const b = { entityId: 'n1', portId: 'entry' };
const c = { entityId: 'n2' };
const edge = { id: 'out', source: a, target: b, directed: true };
const placement = { baseKey: 'layout', canMove: () => true };
const destination = { explicitContainerId: 'root', localU: 1, localV: 19 };

function makeLayout(extra: number, u = 0): GraphLayout {
  return layoutGraph(
    {
      containers: [{ id: 'root', parentId: null }],
      nodes: Array.from({ length: 100 }, (_, i) => ({
        id: 'n' + i,
        containerId: 'root',
        ports: [
          { id: 'corner', side: 'uMin', u: 0, v: 0, z: 1 },
          { id: 'entry', side: 'uMax', u: 1, v: 0.5, z: 0.5 },
        ],
      })),
      landmarks: [],
      edges: [
        edge,
        { ...edge, id: 'in', source: b, target: a },
        { ...edge, id: 'loop', target: { entityId: 'n0', portId: 'entry' } },
        { ...edge, id: 'other', source: c },
        ...Array.from({ length: extra }, (_, i) => ({ ...edge, id: 'extra' + i, target: c })),
      ],
    },
    { origin: { u, v: 0 } },
  );
}

function sections(edge: RequestedEdge) {
  const pages = new Map<string, unknown>();
  edge.install(
    {
      setChunk(id, chunk) {
        pages.set(id, chunk);
      },
      setOverlay(id, overlay) {
        pages.set(id, [pages.get(id), overlay]);
      },
    },
    () => true,
  );
  return pages;
}

it.each([0, 2 ** 40])(
  'stages only the selected path and retains port offsets at origin %i',
  (u) => {
    const layout = makeLayout(0, u);
    const binding = prepareScene(packScene(layout), world, 'base', { routing: true, placement });
    const { targets } = binding;
    const routing = binding.routing!;
    const step = binding.placement!.move('n0', destination);
    if (typeof step === 'string') {
      throw new Error(step);
    }
    const { scene } = layout;
    const moved = {
      ...layout,
      scene: {
        ...scene,
        placements: scene.placements.map((row) =>
          row.entityId === 'n0' ? { ...row, u: u + 1, v: 19 } : row,
        ),
      },
    };
    const independent = createEdgeRouter(moved);
    const reference = prepareScene(packScene(moved), world, 'moved', { routing: true });
    for (const { id } of scene.edges) {
      const active = prepareHighlight(routing, targets, id, Infinity);
      const next = prepareMovedHighlight(routing, targets, active, step.positions, Infinity);
      expect(next === active).toBe(id === 'other');
      const oracle = prepareHighlight(reference.routing!, reference.targets, id, Infinity);
      expect(next.cost).toBe(oracle.cost);
      expect(sections(next)).toEqual(sections(oracle));
    }
    expect(routing.ends.get('n0')!.v).not.toBe(19);
    moveRouteEnd(routing, 'n0', step.positions.get('n0')!);
    step.commit();
    const restored = prepareScene(packScene(layout), world, 'restored', {
      placement: { ...placement, initial: binding.placement!.save() },
      routing: true,
    });
    for (const { id } of scene.edges) {
      const expected = independent.route(id);
      const route = expected.status === 'routed' ? expected.route : undefined;
      expect(routeEdgePath(routing, id).route).toEqual(route);
      expect(routeEdgePath(restored.routing!, id).route).toEqual(route);
    }
    const undo = restored.placement!.undo(step.transaction);
    if (typeof undo === 'string') {
      throw new Error(undo);
    }
    moveRouteEnd(restored.routing!, 'n0', undo.positions.get('n0')!);
    undo.commit();
    const base = createEdgeRouter(layout);
    for (const { id } of scene.edges) {
      const original = base.route(id);
      expect(routeEdgePath(restored.routing!, id).route).toEqual(
        original.status === 'routed' ? original.route : undefined,
      );
    }
  },
);

it.each([100, 10_000])(
  'never enumerates %i other routes while moving a shared endpoint',
  (extra) => {
    const binding = prepareScene(packScene(makeLayout(extra)), world, 'test', {
      routing: true,
      placement,
    });
    const routing = binding.routing!;
    const { targets } = binding;
    const edge = prepareHighlight(routing, targets, 'out', Infinity);
    const step = binding.placement!.move('n0', destination);
    if (typeof step === 'string') {
      throw new Error(step);
    }
    const lookup = vi.spyOn(routing.edges, 'get');
    const end = vi.spyOn(routing.ends, 'get');
    const scan = () => {
      throw new Error('Global scan');
    };
    for (const map of [routing.ends, routing.edges]) {
      for (const key of [Symbol.iterator, 'entries', 'keys', 'values', 'forEach']) {
        Object.defineProperty(map, key, { value: scan });
      }
    }
    expect(() => new Map(routing.edges)).toThrow('Global scan');
    const next = prepareMovedHighlight(routing, targets, edge, step.positions, Infinity);
    moveRouteEnd(routing, 'n0', step.positions.get('n0')!);
    expect(next).not.toBe(edge);
    expect(lookup.mock.calls).toEqual([['out'], ['out']]);
    expect(end.mock.calls).toEqual([['n0'], ['n1'], ['n0']]);
    lookup.mockClear();
    end.mockClear();
    const pair = binding.placement!.swap('n0', 'n1', 0);
    if (typeof pair === 'string') {
      throw new Error(pair);
    }
    prepareMovedHighlight(routing, targets, edge, pair.positions, Infinity);
    expect(lookup.mock.calls).toEqual([['out'], ['out']]);
    expect(end.mock.calls).toEqual([['n0'], ['n1']]);
  },
);

it.each(['continuous', 'docked'] as const)(
  'moves, routes through contacts, and restores in %s placement mode',
  (mode) => {
    const layout = layoutGraph(
      {
        containers: [
          { id: 'root', parentId: null },
          { id: 'left', parentId: 'root' },
          { id: 'right', parentId: 'root' },
        ],
        nodes: [
          { id: 'a0', containerId: 'left', attributes: { metric: 0 } },
          {
            id: 'a1',
            containerId: 'left',
            attributes: { metric: 1 },
            ports: [{ id: 'south', side: 'vMax', u: 0.5, v: 1, z: 0 }],
          },
          { id: 'a2', containerId: 'left', attributes: { metric: 0 } },
          { id: 'b0', containerId: 'right', attributes: { metric: 0 } },
          {
            id: 'b1',
            containerId: 'right',
            attributes: { metric: 1 },
            ports: [{ id: 'north', side: 'vMin', u: 0.5, v: 0, z: 0 }],
          },
          { id: 'b2', containerId: 'right', attributes: { metric: 0 } },
        ],
        landmarks: [],
        edges: [
          {
            id: 'cross',
            source: { entityId: 'a1', portId: 'south' },
            target: { entityId: 'b1', portId: 'north' },
            directed: true,
          },
        ],
      },
      { placementMode: () => mode, minFreeSlots: 4 },
    );
    const snapshot = packScene(layout);
    const binding = prepareScene(snapshot, world, 'mode-' + mode, {
      routing: true,
      placement: { baseKey: 'mode-' + mode, canMove: () => true },
      lod: { maxInstances: 2_048 },
    });
    const routing = binding.routing!;
    const contact = binding.snapshot.branches[0]?.contacts[0];
    const before = prepareHighlight(routing, binding.targets, 'cross', Infinity);
    expect(before.doors?.size ?? 0).toBe(mode === 'docked' ? 1 : 0);
    if (mode === 'docked') {
      expect(contact).toBeDefined();
      expect(before.doors?.has(contact!)).toBe(true);
    }
    const leftLeaf = layout.leaves.find((leaf) => leaf.logicalContainerId === 'left')!;
    const leftOrigin = routing.ends.get('left')!;
    const targetSlot = {
      explicitContainerId: 'left',
      localU: leftLeaf.grid!.u - leftOrigin.u + 2,
      localV: leftLeaf.grid!.v - leftOrigin.v + 2,
    };
    const draft = binding.placement!.move('a1', targetSlot);
    if (typeof draft === 'string') {
      throw new Error(draft);
    }
    const movedEdge = prepareMovedHighlight(
      routing,
      binding.targets,
      before,
      draft.positions,
      Infinity,
    );
    moveRouteEnd(routing, 'a1', draft.positions.get('a1')!);
    draft.commit();
    const movedRoute = routeEdgePath(routing, 'cross');
    expect(movedRoute.route).toBeDefined();
    const freshMoved = prepareHighlight(routing, binding.targets, 'cross', Infinity);
    const movedSections = sections(movedEdge);
    expect(movedSections).toEqual(sections(freshMoved));
    expect(movedEdge.doors?.size ?? 0).toBe(mode === 'docked' ? 1 : 0);
    if (mode === 'docked') {
      expect(movedEdge.doors?.has(contact!)).toBe(true);
    }
    const saved = binding.placement!.save();
    expect(saved.revision).toBe(1);
    expect(saved.patch.nodePins).toEqual([{ nodeId: 'a1', ...targetSlot }]);

    const reopened = prepareScene(packScene(layout), world, 'reopen-' + mode, {
      routing: true,
      placement: { baseKey: 'mode-' + mode, initial: saved, canMove: () => true },
      lod: { maxInstances: 2_048 },
    });
    expect(routeEdgePath(reopened.routing!, 'cross').route).toEqual(movedRoute.route);
    const reopenedEdge = prepareHighlight(reopened.routing!, reopened.targets, 'cross', Infinity);
    expect(sections(reopenedEdge)).toEqual(movedSections);
    expect(reopenedEdge.doors?.size ?? 0).toBe(mode === 'docked' ? 1 : 0);
    if (mode === 'docked') {
      const reopenedContact = reopened.snapshot.branches[0]?.contacts[0];
      expect(reopenedContact).toBeDefined();
      expect(reopenedEdge.doors?.has(reopenedContact!)).toBe(true);
    }
    expect(reopened.docked?.size ?? 0).toBe(binding.docked?.size ?? 0);
    expect(reopened.docked?.size ?? 0).toBeGreaterThanOrEqual(mode === 'docked' ? 2 : 0);
    const undo = reopened.placement!.undo(draft.transaction);
    if (typeof undo === 'string') {
      throw new Error(undo);
    }
    moveRouteEnd(reopened.routing!, 'a1', undo.positions.get('a1')!);
    undo.commit();
    const baseRoute = createEdgeRouter(layout).route('cross');
    expect(routeEdgePath(reopened.routing!, 'cross').route).toEqual(
      baseRoute.status === 'routed' ? baseRoute.route : undefined,
    );
  },
);

it('reroutes once using both final ends, including loops, reverse edges and a stationary source', () => {
  const layout = makeLayout(0, 2 ** 40);
  const { scene } = layout;
  const binding = prepareScene(packScene(layout), world, 'current', { routing: true, placement });
  const routing = binding.routing!;
  const move = binding.placement!.swap('n0', 'n1', 0);
  if (typeof move === 'string') {
    throw new Error(move);
  }
  const swapped = {
    ...layout,
    scene: {
      ...scene,
      placements: scene.placements.map((row, i) => {
        if (i > 1) {
          return row;
        }
        const { u, v } = scene.placements[1 - i]!;
        return { ...row, u, v };
      }),
    },
  };
  const reference = prepareScene(packScene(swapped), world, 'reference', { routing: true });
  for (const { id } of scene.edges) {
    const active = prepareHighlight(routing, binding.targets, id, Infinity);
    const next = prepareMovedHighlight(routing, binding.targets, active, move.positions, Infinity);
    expect(sections(next)).toEqual(
      sections(prepareHighlight(reference.routing!, reference.targets, id, Infinity)),
    );
  }
  for (const [id, p] of move.positions) {
    moveRouteEnd(routing, id, p);
  }
  move.commit();
  const restored = prepareScene(packScene(layout), world, 'restore', {
    routing: true,
    placement: { ...placement, initial: binding.placement!.save() },
  });
  const router = createEdgeRouter(swapped);
  for (const { id } of scene.edges) {
    const expected = router.route(id);
    for (const index of [routing, restored.routing!]) {
      expect(routeEdgePath(index, id).route).toEqual(
        expected.status === 'routed' ? expected.route : undefined,
      );
    }
  }
});
