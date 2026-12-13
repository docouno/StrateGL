import { expect, it } from 'vitest';
import { layoutGraph, type LayoutGraph } from '../src/layout.js';
import { encodeEdges } from '../src/layout/edges.js';
import { finishLayout, planLayout } from '../src/layout/layout-graph.js';
import { drain } from '../src/layout/steps.js';

function flat(n: number): LayoutGraph {
  return {
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: n }, (_, i) => ({ id: String(i), containerId: 'root' })),
    landmarks: [],
    edges: [],
  };
}

it('leaves unpaired members and slots in the edgeless case, then solves a local snake', () => {
  const input = flat(64);
  const graph = { ...input, edges: drain(encodeEdges(input)) };
  const plan = drain(planLayout(graph, {}, 0));
  const peak = plan.groups.find((group) => group.members.includes(0))!;
  expect(peak).toMatchObject({ members: [0], slots: [{ u: 1, v: 1 }] });
  const pending = plan.groups.find((group) => group.members.includes(16))!;
  expect(pending.members).toHaveLength(16);
  expect(pending.slots).toHaveLength(16);
  expect(plan).not.toHaveProperty('placements');
  expect(pending.members[4]).toBe(20);
  expect(pending.slots[4]).toMatchObject({ u: 9, v: 3 });
  const result = drain(finishLayout(plan));
  expect(result.scene.placements[20]).toMatchObject({ u: 15, v: 3 });
  expect(result).toEqual(layoutGraph(input));
});

it('uses weighted internal links to settle a group after choosing its members', () => {
  const base = flat(64);
  const input: LayoutGraph = {
    ...base,
    edges: [1, 2, 3].map((id, i) => ({
      id: 'e' + i,
      source: { entityId: '7' },
      target: { entityId: String(id) },
      directed: true,
      weight: id,
    })),
  };
  const graph = { ...input, edges: drain(encodeEdges(input)) };
  const plan = drain(planLayout(graph, {}, 33));
  const group = plan.groups[0]!;
  expect(group.members[0]).toBe(0);
  expect(group.members).toContain(7);
  const result = drain(finishLayout(plan));
  expect(result.scene.placements[7]).toMatchObject({ u: 1, v: 1 });
  expect(result.scene.placements[3]).toMatchObject({ u: 3, v: 1 });
  expect(result).toEqual(layoutGraph(input));
});

it('reuses the primary ID in promoted, pending and multi-slot groups', () => {
  const input = {
    ...flat(64),
    landmarks: [{ id: 'm', kind: 'marker', containerId: 'root', footprint: [3, 2] as const }],
  };
  const plan = drain(planLayout({ ...input, edges: drain(encodeEdges(input)) }, {}, 0));
  const primary = plan.fragments[0]!;
  expect(plan.groups.every((group) => group.fragmentId === primary.fragmentId)).toBe(true);

  // Give the plan an opaque ID so re-deriving it from each container would be observable.
  const fragmentId = 'shared';
  const { scene } = drain(
    finishLayout({
      ...plan,
      fragments: [{ ...primary, fragmentId }],
      groups: plan.groups.map((group) => ({ ...group, fragmentId })),
    }),
  );
  expect(scene.placements).toHaveLength(65);
  expect(scene.placements.every((p) => p.fragmentId === fragmentId)).toBe(true);
});

it('fixes sites and solves just the winning group without changing the final layout', () => {
  const tree = flat(128);
  const input: LayoutGraph = {
    ...tree,
    containers: [...tree.containers, { id: 'child', parentId: 'root' }],
    nodes: tree.nodes.map((row, i) => (i < 64 ? row : { ...row, containerId: 'child' })),
    landmarks: [
      { id: 'a', kind: 'marker', containerId: 'root', footprint: [3, 2] },
      { id: 'b', kind: 'marker', containerId: 'child', footprint: [3, 1] },
    ],
  };
  const graph = { ...input, edges: drain(encodeEdges(input)) };
  const options = { origin: { u: 2 ** 52, v: -(2 ** 52) }, padding: 3 };
  const expected = layoutGraph(input, options);
  const rows = [...input.nodes, ...input.landmarks];
  for (const winner of [0, 65, 128, 129]) {
    const plan = drain(planLayout(graph, options, winner));
    const { u, v } = plan.fragments[0]!;
    expect(plan.fragments).toEqual(expected.scene.fragments);
    expect(plan.leaves).toEqual(expected.leaves);
    expect(plan.groups.some((group) => group.members.length > 1)).toBe(true);
    for (const group of plan.groups) {
      const { slots, members } = group;
      expect(slots).toHaveLength(members.length);
      expect(new Set(members.map((i) => rows[i]!.containerId)).size).toBe(1);
      const placements = members.map((i) => expected.scene.placements[i]!);
      const position = (p: { u: number; v: number }) => [p.u, p.v];
      expect(placements.map(position).sort()).toEqual(slots.map(position).sort());
      if (members.includes(winner) || members.includes(128) || members.includes(129)) {
        expect(members).toHaveLength(1);
      }
      if (members.length > 1) {
        expect(new Set(slots.map((p) => Math.floor((p.u - u) / 8))).size).toBe(1);
        expect(new Set(slots.map((p) => Math.floor((p.v - v) / 8))).size).toBe(1);
        expect(slots.every((p) => p.spanU === 1 && p.spanV === 1)).toBe(true);
      }
    }
    expect(drain(finishLayout(plan))).toEqual(expected);
  }
});

it('supports an empty root and no pending assignment', () => {
  const input = flat(0);
  const plan = drain(planLayout({ ...input, edges: drain(encodeEdges(input)) }));
  expect(plan.groups).toEqual([]);
  expect(drain(finishLayout(plan))).toEqual(layoutGraph(input));
});
