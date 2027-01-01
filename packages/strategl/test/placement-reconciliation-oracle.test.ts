import { expect, it } from 'vitest';
import {
  layoutGraph,
  packScene,
  reconcilePlacement,
  type NodePlace,
  type NodePosition,
  type NodeSlot,
  type PlacementClaim,
  type PlacementConflict,
  type PlacementMode,
  type PlacementState,
} from '../src/layout.js';
import { createPlacement } from '../src/layout/placement.js';
import { validateSceneSnapshot } from '../src/layout/validate-snapshot.js';

function board(mode: PlacementMode, minFreeSlots: number) {
  const layout = layoutGraph(
    {
      containers: [
        { id: 'mixed', parentId: null },
        { id: 'child', parentId: 'mixed' },
      ],
      nodes: [
        ...['d', 'A', 'c', 'b'].map((id) => ({ id, containerId: 'mixed' })),
        ...['u', 'v', 'a', 'Y', 'Z'].map((id) => ({ id, containerId: 'child' })),
      ],
      landmarks: [{ id: 'rock', containerId: 'child', kind: 'fixture' }],
      edges: [],
    },
    { placementMode: () => mode, minFreeSlots, reserveRatio: 0, origin: { u: 400, v: -400 } },
  );
  const { scene, leaves } = layout;
  // Give every physical cell its own identity in serpentine order, including holes.
  const cells: NodeSlot[] = [];
  const base = new Map<string, NodeSlot>();
  for (const { logicalContainerId, grid } of leaves) {
    const { u, v, fragmentId } = scene.fragments.find(
      (f) => f.logicalContainerId === logicalContainerId,
    )!;
    const { columns, rows, occupied, u: left, v: top } = grid!;
    expect(columns * rows > occupied).toBe(minFreeSlots > 0);
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < columns; x++) {
        const cu = left + 2 * (y % 2 ? columns - 1 - x : x);
        const cv = top + 2 * y;
        const cell = { explicitContainerId: logicalContainerId, localU: cu - u, localV: cv - v };
        cells.push(cell);
        const item = scene.placements.find(
          (p) => p.fragmentId === fragmentId && p.u === cu && p.v === cv,
        );
        if (item) {
          base.set(item.entityId, cell);
        }
      }
    }
  }
  expect(base.size).toBe(scene.placements.length);
  const snapshot = packScene(layout);
  const validated = validateSceneSnapshot(snapshot, { collectTargets: true });
  return { snapshot, validated, cells, base };
}

type Board = ReturnType<typeof board>;

// Exhaust every subset. An automatic request may take a used cell only if its
// occupant has also secured a destination. Pins alone may displace a bystander.
function largestSubset(base: Board['base'], pins: PlacementClaim[], automatic: PlacementClaim[]) {
  let best: PlacementClaim[] = [];
  for (let mask = 1; mask < 2 ** automatic.length; mask++) {
    const subset = automatic.filter((_, i) => (mask & (1 << i)) !== 0);
    const moving = [...pins, ...subset].map((c) => c.nodeId);
    const valid = [...base].every(
      ([id, slot]) => moving.includes(id) || !subset.some((c) => c.place.slot === slot),
    );
    if (valid && subset.length > best.length) {
      best = subset;
    }
  }
  return best;
}

function expected({ cells, base }: Board, state: PlacementState, fixedNodeIds: string[]) {
  const requests = new Map<string, NodePlace>();
  function add({ nodeId, ...slot }: NodePosition, pinned: boolean) {
    const target = cells.find(
      (s) =>
        s.explicitContainerId === slot.explicitContainerId &&
        s.localU === slot.localU &&
        s.localV === slot.localV,
    );
    requests.set(nodeId, { slot: target ?? slot, pinned });
  }
  state.patch.nodePins.forEach((row) => add(row, true));
  state.automaticSlots.forEach((row) => add(row, false));
  const claims = [...requests.keys()]
    .sort()
    .map((nodeId) => ({ nodeId, place: requests.get(nodeId)! }));
  const pruned = claims.filter((c) => !cells.includes(c.place.slot));
  const fixed = ['rock', ...fixedNodeIds];
  const conflicts = new Map<string, 'fixed' | 'contested'>();
  const eligible = claims.filter((c) => {
    if (pruned.includes(c)) {
      return false;
    }
    if (fixed.includes(c.nodeId) || fixed.some((id) => base.get(id) === c.place.slot)) {
      conflicts.set(c.nodeId, 'fixed');
      return false;
    }
    return true;
  });
  const unique = (rows: PlacementClaim[]) =>
    rows.filter((c) => {
      if (rows.some((other) => c !== other && c.place.slot === other.place.slot)) {
        conflicts.set(c.nodeId, 'contested');
        return false;
      }
      return true;
    });
  const pins = unique(eligible.filter((c) => c.place.pinned));
  const targets = pins.map((c) => c.place.slot);
  const automatic = unique(
    eligible.filter((c) => !c.place.pinned && !targets.includes(c.place.slot)),
  );

  const best = largestSubset(base, pins, automatic);
  const applied = claims.filter((c) => pins.includes(c) || best.includes(c));
  const final = new Map(applied.map((c) => [c.nodeId, c.place.slot]));
  const released = applied.map((c) => base.get(c.nodeId)!);
  const taken = applied.map((c) => c.place.slot);
  const free = cells.filter((s) => released.includes(s) && !taken.includes(s));
  const displaced = [];
  for (const nodeId of [...base.keys()].sort()) {
    const slot = base.get(nodeId)!;
    if (!final.has(nodeId) && targets.includes(slot)) {
      const index = free.findIndex((s) => s.explicitContainerId === slot.explicitContainerId);
      expect(index).toBeGreaterThanOrEqual(0);
      final.set(nodeId, free.splice(index, 1)[0]!);
    }
    const to = final.get(nodeId);
    if (to && to !== slot && !targets.includes(to)) {
      displaced.push({ nodeId, from: { slot, pinned: false }, to: { slot: to, pinned: false } });
    }
  }
  const finalBySlot = new Map<NodeSlot, string>();
  for (const [nodeId, slot] of base) {
    finalBySlot.set(final.get(nodeId) ?? slot, nodeId);
  }
  return {
    applied,
    pruned: pruned.map((c) => ({ ...c, reason: 'outside' })),
    conflicts: claims
      .filter((c) => !pruned.includes(c) && !applied.includes(c))
      .map((c): PlacementConflict => {
        const reason = conflicts.get(c.nodeId) ?? 'occupied';
        if (reason === 'contested') {
          return { ...c, reason };
        }
        if (reason === 'fixed') {
          const occupantId = fixed.includes(c.nodeId)
            ? null
            : [...base].find(([, s]) => s === c.place.slot)![0];
          return { ...c, reason, occupantId };
        }
        return { ...c, reason, occupantId: finalBySlot.get(c.place.slot)! };
      }),
    displaced,
    state: {
      revision: state.revision,
      patch: { nodePins: pins.map(({ nodeId, place }) => ({ nodeId, ...place.slot })) },
      automaticSlots: displaced.map(({ nodeId, to }) => ({ nodeId, ...to.slot })),
      undoOf: null,
    },
    transaction: null,
    undoFailure: null,
  };
}

function verify(board: Board, state: PlacementState, baseKey: string, fixedNodeIds: string[]) {
  const options = { baseKey, state, transaction: null, fixedNodeIds };
  const before = structuredClone(options);
  const wanted = expected(board, state, fixedNodeIds);
  const result = reconcilePlacement(board.snapshot, options);
  expect(result).toStrictEqual({ ...wanted, state: { baseKey, ...wanted.state } });
  expect(options).toStrictEqual(before);
  const json = JSON.stringify(result);
  expect(JSON.stringify(reconcilePlacement(board.snapshot, options))).toBe(json);
  const reversed = {
    ...state,
    patch: { nodePins: state.patch.nodePins.toReversed() },
    automaticSlots: state.automaticSlots.toReversed(),
  };
  const replay = reconcilePlacement(board.snapshot, { ...options, state: reversed });
  expect(JSON.stringify(replay)).toBe(json);
  const { state: initial } = JSON.parse(json) as typeof result;
  const reopened = createPlacement(board.validated, baseKey, initial);
  const saved = reopened.save();
  expect(saved).toStrictEqual(result.state);
  const positions = new Map(board.base);
  const { patch, automaticSlots } = wanted.state;
  for (const { nodeId, ...slot } of [...patch.nodePins, ...automaticSlots]) {
    positions.set(nodeId, slot);
  }
  const occupied = new Set<string>();
  for (const [id, slot] of positions) {
    expect(reopened.slotFor(id)).toStrictEqual(slot);
    occupied.add(JSON.stringify([slot.explicitContainerId, slot.localU, slot.localV]));
  }
  expect(occupied.size).toBe(board.base.size);
  return saved;
}

it('matches exhaustive automatic subsets across full and spare grids and a second layout', () => {
  const modes: PlacementMode[] = ['separated', 'continuous', 'docked'];
  const boards = modes.flatMap((mode) => [board(mode, 0), board(mode, 2)]);
  const originals = boards.map((b) => structuredClone(b.snapshot));
  let seed = 0x9ca11;
  function pick(length: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * length);
  }
  for (const [i, first] of boards.entries()) {
    const next = boards[(i + 3) % boards.length]!;
    for (let trial = 0; trial < 24; trial++) {
      const nodePins: NodePosition[] = [];
      const automaticSlots: NodePosition[] = [];
      for (const [nodeId, from] of first.base) {
        if (nodeId === 'rock' || pick(5) === 0) {
          continue;
        }
        const cells = first.cells.filter((s) => s.explicitContainerId === from.explicitContainerId);
        const section = pick(3) ? automaticSlots : nodePins;
        section.push({ nodeId, ...cells[pick(cells.length)]! });
      }
      const state = {
        baseKey: 'old',
        revision: 12,
        patch: { nodePins },
        automaticSlots,
        undoOf: null,
      };
      const saved = verify(first, state, 'first', trial % 3 === 0 ? ['Y'] : []);
      verify(next, saved, 'next', trial % 4 === 0 ? ['b'] : []);
    }
  }
  expect(boards.map((b) => b.snapshot)).toStrictEqual(originals);
});
