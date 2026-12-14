import { expect, it } from 'vitest';
import { layoutGraph, type LayoutGraph } from '../src/layout.js';
import { encodeEdges } from '../src/layout/edges.js';
import { finishLayout, planLayout } from '../src/layout/layout-graph.js';
import { drain } from '../src/layout/steps.js';
import {
  assignSlots,
  createAssignScratch,
  localLinks,
  type SlotGroup,
} from '../src/layout/weighted-order.js';

function flat(n: number): LayoutGraph {
  return {
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: n }, (_, i) => ({ id: String(i), containerId: 'root' })),
    landmarks: [],
    edges: [],
  };
}

function slotPairs(slots: Float64Array): [number, number][] {
  const pairs: [number, number][] = [];
  for (let i = 0; i < slots.length; i += 2) {
    pairs.push([slots[i]!, slots[i + 1]!]);
  }
  return pairs;
}

it('leaves unpaired members and slots in the edgeless case, then solves a local snake', () => {
  const input = flat(64);
  const graph = { ...input, edges: drain(encodeEdges(input)) };
  const plan = drain(planLayout(graph, {}, 0));
  const peak = plan.groups.find((group) => group.members.includes(0))!;
  expect(peak.members).toEqual([0]);
  expect(slotPairs(peak.slots)).toEqual([[1, 1]]);
  const pending = plan.groups.find((group) => group.members.includes(16))!;
  expect(pending.members).toHaveLength(16);
  expect(pending.slots).toHaveLength(32);
  expect(plan).not.toHaveProperty('placements');
  expect(pending.members[4]).toBe(20);
  expect([pending.slots[8], pending.slots[9]]).toEqual([9, 3]);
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

it('solves a weighted peak group early without disturbing deferred sibling groups', () => {
  const base = flat(64);
  const input: LayoutGraph = {
    ...base,
    edges: [
      { id: 'e0', source: { entityId: '5' }, target: { entityId: '2' }, directed: true, weight: 8 },
      { id: 'e1', source: { entityId: '5' }, target: { entityId: '3' }, directed: true, weight: 4 },
      {
        id: 'e2',
        source: { entityId: '25' },
        target: { entityId: '26' },
        directed: true,
        weight: 6,
      },
    ],
  };
  const graph = { ...input, edges: drain(encodeEdges(input)) };
  const plan = drain(planLayout(graph, {}, 5));
  const peakGroup = plan.groups.find((group) => group.members.includes(5))!;
  expect(peakGroup.members).toEqual([5]);
  expect(plan.groups.some((group) => group.members.length > 1)).toBe(true);
  const result = drain(finishLayout(plan));
  expect(result).toEqual(layoutGraph(input));
  const peakPlacement = result.scene.placements[5]!;
  expect([peakPlacement.u, peakPlacement.v]).toEqual([peakGroup.slots[0], peakGroup.slots[1]]);
});

it('assigns Stage 2 slots by strongest internal degree and nearest assigned neighbor', () => {
  const input: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [0, 1, 2, 3].map((i) => ({ id: 'n' + i, containerId: 'root' })),
    landmarks: [],
    edges: [
      {
        id: 'e0',
        source: { entityId: 'n2' },
        target: { entityId: 'n3' },
        directed: true,
        weight: 10,
      },
      {
        id: 'e1',
        source: { entityId: 'n2' },
        target: { entityId: 'n0' },
        directed: true,
        weight: 2,
      },
      {
        id: 'e2',
        source: { entityId: 'n3' },
        target: { entityId: 'n1' },
        directed: true,
        weight: 5,
      },
    ],
  };
  const edges = drain(encodeEdges(input));
  const links = drain(localLinks([], edges, new Uint32Array(4), true));
  const group: SlotGroup = {
    fragmentId: 'p:root',
    fragmentIndex: 0,
    members: [0, 1, 2, 3],
    slots: new Float64Array([0, 0, 2, 0, 0, 2, 2, 2]),
    spanU: 1,
    spanV: 1,
  };
  const withoutScratch = drain(assignSlots(group, links));
  const withScratch = drain(assignSlots(group, links, createAssignScratch()));
  expect(withScratch).toEqual(withoutScratch);
  // n3 has the highest internal degree (15) and takes slot 0; n2 (weight 10) takes an adjacent slot.
  expect(withoutScratch[0]).toBe(3);
  expect([withoutScratch[1], withoutScratch[2]]).toContain(2);
  expect(new Set(withoutScratch)).toEqual(new Set([0, 1, 2, 3]));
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
      const pairs = slotPairs(slots);
      expect(pairs).toHaveLength(members.length);
      expect(new Set(members.map((i) => rows[i]!.containerId)).size).toBe(1);
      const placements = members.map((i) => expected.scene.placements[i]!);
      expect(placements.map((p) => [p.u, p.v]).sort()).toEqual([...pairs].sort());
      if (members.includes(winner) || members.includes(128) || members.includes(129)) {
        expect(members).toHaveLength(1);
      }
      if (members.length > 1) {
        expect(new Set(pairs.map(([su]) => Math.floor((su - u) / 8))).size).toBe(1);
        expect(new Set(pairs.map(([, sv]) => Math.floor((sv - v) / 8))).size).toBe(1);
        expect(group.spanU).toBe(1);
        expect(group.spanV).toBe(1);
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
