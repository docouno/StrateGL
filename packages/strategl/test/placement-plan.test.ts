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
  const graph = { ...input, edges: encodeEdges(input) };
  const plan = planLayout(graph, {}, 0);
  const peak = plan.groups.find((group) => group.members.includes(0))!;
  expect(peak.members).toEqual([0]);
  expect(slotPairs(peak.slots)).toEqual([[1, 1]]);
  const pending = plan.groups.find((group) => group.members.includes(16))!;
  expect(pending.members).toHaveLength(16);
  expect(pending.slots).toHaveLength(32);
  expect(plan).not.toHaveProperty('placements');
  expect(pending.members[4]).toBe(20);
  expect([pending.slots[8], pending.slots[9]]).toEqual([9, 3]);
  const result = finishLayout(plan);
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
  const graph = { ...input, edges: encodeEdges(input) };
  const plan = planLayout(graph, {}, 33);
  const group = plan.groups[0]!;
  expect(group.members[0]).toBe(0);
  expect(group.members).toContain(7);
  const result = finishLayout(plan);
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
  const graph = { ...input, edges: encodeEdges(input) };
  const plan = planLayout(graph, {}, 5);
  const peakGroup = plan.groups.find((group) => group.members.includes(5))!;
  expect(peakGroup.members).toEqual([5]);
  expect(plan.groups.some((group) => group.members.length > 1)).toBe(true);
  const result = finishLayout(plan);
  expect(result).toEqual(layoutGraph(input));
  const peakPlacement = result.scene.placements[5]!;
  expect([peakPlacement.u, peakPlacement.v]).toEqual([peakGroup.slots[0], peakGroup.slots[1]]);
});

it('yields every 8192 adjacency visits across short, unaligned slot assignments', () => {
  const group: SlotGroup = {
    fragmentId: 'p:root',
    fragmentIndex: 0,
    members: [1],
    slots: new Float64Array([0, 0]),
    spanU: 1,
    spanV: 1,
  };
  const links = {
    offsets: new Uint32Array([0, 7, 8]),
    peers: new Uint32Array(8),
    weights: new Float64Array(8).fill(1),
  };
  const scratch = createAssignScratch();
  const yields: number[] = [];
  for (let call = 1; call <= 16_385; call++) {
    const steps = assignSlots(group, links, scratch);
    while (!steps.next().done) {
      yields.push(call);
    }
  }
  expect(yields).toEqual([8192, 16_384]);
});

it('assigns Stage 2 slots by strongest internal degree, inverse distance, odd snake row, and rank tie-break', () => {
  // 1. Inverse-distance weighting on a 2x2 cell (visit order: 0 -> 1 -> 3 -> 2):
  // n3 (deg 15) takes (0,0), n2 (10/2) takes (2,0). At (2,2), n1 has weight 3 at dist 2 (1.5)
  // vs n0 weight 5 at dist 4 (1.25), so n1 wins (2,2) and n0 takes (0,2).
  const distGraph: LayoutGraph = {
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
        source: { entityId: 'n0' },
        target: { entityId: 'n3' },
        directed: true,
        weight: 5,
      },
      {
        id: 'e2',
        source: { entityId: 'n1' },
        target: { entityId: 'n2' },
        directed: true,
        weight: 3,
      },
    ],
  };
  const distEdges = encodeEdges(distGraph);
  const distLinks = drain(localLinks(new Uint32Array(4), distEdges, true));
  const distGroup: SlotGroup = {
    fragmentId: 'p:root',
    fragmentIndex: 0,
    members: [0, 1, 2, 3],
    slots: new Float64Array([0, 0, 2, 0, 0, 2, 2, 2]),
    spanU: 1,
    spanV: 1,
  };
  const scratch = createAssignScratch();
  const first = drain(assignSlots(distGroup, distLinks, scratch));
  expect(first).toEqual([3, 2, 0, 1]);
  expect(drain(assignSlots(distGroup, distLinks, scratch))).toEqual(first);

  // 2. Odd snake row indexing on a 4x2 cell (visit order: 0,1,2,3, 7,6,5,4):
  // Chain 0-1-2-3-4 fills slots 0,1,2,3,7. At placed=5 (slot 6 = (4,2)), member 5 links to
  // member 4 at visit[4]=slot 7 (6,2) with weight 3 (dist 2 -> score 1.5), while member 6 links
  // to member 0 at (0,0) with weight 5 (dist 6 -> score 0.833). Using slots[j] instead of
  // slots[visit[j]] would misplace member 4 at slot 4 (0,2) (dist 4 -> 0.75 < 0.833).
  // (With snake order, slot 4 is at (0,2), slot 5 at (2,2), slot 6 at (4,2), slot 7 at (6,2).)
  const snakeGraph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: 8 }, (_, i) => ({ id: 's' + i, containerId: 'root' })),
    landmarks: [],
    edges: [
      {
        id: 's01',
        source: { entityId: 's0' },
        target: { entityId: 's1' },
        directed: true,
        weight: 100,
      },
      {
        id: 's12',
        source: { entityId: 's1' },
        target: { entityId: 's2' },
        directed: true,
        weight: 90,
      },
      {
        id: 's23',
        source: { entityId: 's2' },
        target: { entityId: 's3' },
        directed: true,
        weight: 80,
      },
      {
        id: 's34',
        source: { entityId: 's3' },
        target: { entityId: 's4' },
        directed: true,
        weight: 70,
      },
      {
        id: 's45',
        source: { entityId: 's4' },
        target: { entityId: 's5' },
        directed: true,
        weight: 3,
      },
      {
        id: 's06',
        source: { entityId: 's0' },
        target: { entityId: 's6' },
        directed: true,
        weight: 5,
      },
      {
        id: 's07',
        source: { entityId: 's0' },
        target: { entityId: 's7' },
        directed: true,
        weight: 1,
      },
    ],
  };
  const snakeEdges = encodeEdges(snakeGraph);
  const snakeLinks = drain(localLinks(new Uint32Array(8), snakeEdges, true));
  const snakeGroup: SlotGroup = {
    fragmentId: 'p:root',
    fragmentIndex: 0,
    members: [0, 1, 2, 3, 4, 5, 6, 7],
    slots: new Float64Array([0, 0, 2, 0, 4, 0, 6, 0, 0, 2, 2, 2, 4, 2, 6, 2]),
    spanU: 1,
    spanV: 1,
  };
  const snakeAssigned = drain(assignSlots(snakeGroup, snakeLinks, scratch));
  // Slot 0 gets highest degree s1 (190), slot 1 gets s0 (100/2=50), slot 2 gets s2 (90/2=45),
  // slot 3 gets s3 (80/2=40), slot 7 (visit[4]) gets s4 (70/2=35), slot 6 (visit[5]) gets s5
  // (3/2=1.5 > s6 5/4=1.25), slot 5 (visit[6]) gets s6, slot 4 (visit[7]) gets s7.
  expect(snakeAssigned).toEqual([1, 0, 2, 3, 7, 6, 5, 4]);

  // 3. Positive-score tie-break with non-monotonic members order ([10, 5, 2, 8]):
  // n2 has highest degree (9) and takes slot 0. At slot 1, n10 (first in members) and n5
  // tie with positive score 4/2 = 2; lower rank n5 must win over n10.
  const tieGraph: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: 12 }, (_, i) => ({ id: 't' + i, containerId: 'root' })),
    landmarks: [],
    edges: [
      {
        id: 't0',
        source: { entityId: 't2' },
        target: { entityId: 't10' },
        directed: true,
        weight: 4,
      },
      {
        id: 't1',
        source: { entityId: 't2' },
        target: { entityId: 't5' },
        directed: true,
        weight: 4,
      },
      {
        id: 't2',
        source: { entityId: 't2' },
        target: { entityId: 't8' },
        directed: true,
        weight: 1,
      },
    ],
  };
  const tieEdges = encodeEdges(tieGraph);
  const tieLinks = drain(localLinks(new Uint32Array(12), tieEdges, true));
  const tieGroup: SlotGroup = {
    fragmentId: 'p:root',
    fragmentIndex: 0,
    members: [10, 5, 2, 8],
    slots: new Float64Array([0, 0, 2, 0, 0, 2, 2, 2]),
    spanU: 1,
    spanV: 1,
  };
  expect(drain(assignSlots(tieGroup, tieLinks, scratch))).toEqual([2, 5, 8, 10]);
});

it('groups many tiny leaves beside a huge landmark without allocating root-sized cell tables', () => {
  const leafCount = 128;
  const graph: LayoutGraph = {
    containers: [
      { id: 'root', parentId: null },
      ...Array.from({ length: leafCount }, (_, i) => ({ id: 'c' + i, parentId: 'root' })),
    ],
    nodes: Array.from({ length: leafCount * 2 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'c' + (i % leafCount),
    })),
    landmarks: [{ id: 'mega', kind: 'hub', containerId: 'root', footprint: [4096, 4096] as const }],
    edges: [],
  };
  const expected = layoutGraph(graph);
  const plan = planLayout({ ...graph, edges: encodeEdges(graph) }, {}, 0);
  expect(finishLayout(plan)).toEqual(expected);
});

it('reuses the primary ID in promoted, pending and multi-slot groups', () => {
  const input = {
    ...flat(64),
    landmarks: [{ id: 'm', kind: 'marker', containerId: 'root', footprint: [3, 2] as const }],
  };
  const plan = planLayout({ ...input, edges: encodeEdges(input) }, {}, 0);
  const primary = plan.fragments[0]!;
  expect(plan.groups.every((group) => group.fragmentId === primary.fragmentId)).toBe(true);

  // Give the plan an opaque ID so re-deriving it from each container would be observable.
  const fragmentId = 'shared';
  const { scene } = finishLayout({
    ...plan,
    fragments: [{ ...primary, fragmentId }],
    groups: plan.groups.map((group) => ({ ...group, fragmentId })),
  });
  expect(scene.placements).toHaveLength(65);
  expect(scene.placements.every((p) => p.fragmentId === fragmentId)).toBe(true);
});

it('fixes sites and solves the winning and crossing groups without changing the final layout', () => {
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
  const graph = { ...input, edges: encodeEdges(input) };
  const options = { origin: { u: 2 ** 52, v: -(2 ** 52) }, padding: 3 };
  const expected = layoutGraph(input, options);
  const rows = [...input.nodes, ...input.landmarks];
  for (const winner of [0, 65, 128, 129]) {
    const plan = planLayout(graph, options, winner);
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
    expect(finishLayout(plan)).toEqual(expected);
  }
});

it('supports an empty root and no pending assignment', () => {
  const input = flat(0);
  const plan = planLayout({ ...input, edges: encodeEdges(input) });
  expect(plan.groups).toEqual([]);
  expect(finishLayout(plan)).toEqual(layoutGraph(input));
});

it('keeps leaf-local places when the root grid moves across them', () => {
  const input = {
    containers: [
      { id: 'r', parentId: null },
      { id: 'a', parentId: 'r' },
      { id: 'b', parentId: 'r' },
    ],
    nodes: Array.from({ length: 18 }, (_, i) => ({
      id: String(i),
      containerId: i < 9 ? 'a' : 'b',
    })),
    landmarks: [],
    edges: [],
  };
  const graph = { ...input, edges: encodeEdges(input) };
  for (const padding of [1, 2, 8, 19, 71]) {
    const plan = planLayout(graph, { padding }, 0);
    const result = finishLayout(plan);
    expect(result).toEqual(layoutGraph(input, { padding }));
    for (const [rank, placement] of result.scene.placements.entries()) {
      const leaf = result.leaves[rank < 9 ? 0 : 1]!;
      const column = [0, 1, 2, 3, 3, 2, 1, 0, 0][rank % 9]!;
      expect([placement.u - leaf.u, placement.v - leaf.v]).toEqual([
        1 + 2 * column,
        1 + 2 * Math.floor((rank % 9) / 4),
      ]);
    }
  }
});

it('starts a new cell band at the occupied end of a partial odd row', () => {
  const input = {
    ...flat(19),
    landmarks: [{ id: 'shelf', kind: 'fixture', containerId: 'root', footprint: [2, 5] as const }],
  };
  // Sixteen columns. The shelf pushes the lower row into its own band.
  const plan = planLayout(
    { ...input, edges: encodeEdges(input) },
    { minFreeSlots: 237, reserveRatio: 0 },
  );
  expect(plan.leaves[0]!.grid).toMatchObject({ columns: 16, v: 7 });
  expect(plan.groups.at(-1)!.members).toEqual([16, 17, 18]);
  expect(slotPairs(plan.groups.at(-1)!.slots)).toEqual([
    [27, 9],
    [29, 9],
    [31, 9],
  ]);
});

it('solves a whole local group when it crosses a far cell and defers the others', () => {
  const input = flat(5000);
  const graph = { ...input, edges: encodeEdges(input) };
  const local = planLayout(graph);
  const plan = planLayout(graph, {}, 0);
  const root = plan.fragments[0]!;
  const step = Math.ceil(Math.max(root.spanU, root.spanV) / 16);
  expect(step).toBeGreaterThan(8);
  expect(step % 8).not.toBe(0);
  const scheduled = new Map<number, SlotGroup>();
  for (const group of plan.groups) {
    for (const rank of group.members) {
      scheduled.set(rank, group);
    }
  }
  let crossing = 0;
  let deferred = 0;
  for (const group of local.groups) {
    const pairs = slotPairs(group.slots);
    const cells = (width: number) =>
      new Set(pairs.map(([u, v]) => Math.floor(u / width) + ':' + Math.floor(v / width)));
    expect(cells(8).size).toBe(1);
    expect(group.members.length).toBeLessThanOrEqual(16);
    if (cells(step).size > 1 || group.members.includes(0)) {
      if (!group.members.includes(0)) {
        crossing++;
      }
      for (const rank of group.members) {
        expect(scheduled.get(rank)!.members).toEqual([rank]);
      }
    } else {
      if (group.members.length > 1) {
        deferred++;
      }
      expect(scheduled.get(group.members[0]!)).toEqual(group);
    }
  }
  expect(crossing).toBeGreaterThan(0);
  expect(deferred).toBeGreaterThan(0);
  expect(finishLayout(plan)).toEqual(finishLayout(local));
});
