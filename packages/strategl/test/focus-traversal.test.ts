import { describe, expect, it } from 'vitest';
import { createInteractionController } from '../src/interaction/controller.js';
import {
  buildFocusTraversal,
  focusTargetInfo,
  type FocusCamera,
  type FocusDirection,
} from '../src/interaction/focus-traversal.js';
import { buildTargetIndex, targetFor } from '../src/interaction/target-index.js';
import {
  buildFlatScene,
  getTransferList,
  packScene,
  type Container,
  type PlacedScene,
  type Point,
} from '../src/layout.js';
import { ISO_HEIGHT } from '../src/viewport/geometry.js';

const origin: Point = { u: 1_000_000, v: -1_000_000 };

function place(
  entityId: string,
  fragmentId: string,
  u: number,
  v: number,
  heightEnvelope = 1,
  baseZ = 0,
) {
  return { entityId, fragmentId, u, v, baseZ, heightEnvelope };
}

function fragment(container: Container, u: number, v: number, spanU = 8, spanV = 8) {
  return {
    fragmentId: 'ground-' + container.id,
    logicalContainerId: container.id,
    spatialHostId: container.parentId ?? container.id,
    role: 'primary' as const,
    u,
    v,
    spanU,
    spanV,
  };
}

function scene(containers: readonly Container[]): PlacedScene {
  return {
    origin,
    containers,
    fragments: [],
    nodes: [],
    landmarks: [],
    placements: [],
    corridors: [],
    edges: [],
    routes: [],
  };
}

function hierarchy() {
  const root = { id: 'root', parentId: null };
  const branchA = { id: 'branchA', parentId: 'root' };
  const leafA = { id: 'leafA', parentId: 'branchA' };
  const branchB = { id: 'branchB', parentId: 'root' };
  const other = { id: 'other', parentId: null };
  return packScene({
    ...scene([other, branchB, root, leafA, branchA]),
    fragments: [
      fragment(other, 24, 24),
      fragment(branchB, 8, 8),
      fragment(root, 0, 0),
      fragment(leafA, 6, 10),
      fragment(branchA, 4, 8),
    ],
    nodes: [
      { id: 'r2', containerId: 'root' },
      { id: 'a0', containerId: 'branchA' },
      { id: 'b1', containerId: 'branchB' },
      { id: 'r1', containerId: 'root' },
    ],
    landmarks: [
      { id: 'rl', kind: 'hub', containerId: 'root' },
      { id: 'a1', kind: 'marker', containerId: 'branchA' },
    ],
    placements: [
      place('r2', 'ground-root', 8, 4),
      place('rl', 'ground-root', 6, 4),
      place('a0', 'ground-branchA', 4, 8),
      place('b1', 'ground-branchB', 8, 8),
      place('a1', 'ground-branchA', 4, 8),
      place('r1', 'ground-root', 4, 4),
    ],
  });
}

function grid(uPitch: number, vPitch: number) {
  const container = { id: 'root', parentId: null };
  const nodes = Array.from({ length: 100 }, (_, i) => ({ id: 'n' + i, containerId: 'root' }));
  return packScene({
    ...scene([container]),
    fragments: [fragment(container, origin.u, origin.v, uPitch * 10, vPitch * 10)],
    nodes,
    placements: nodes.map(({ id }, i) =>
      place(
        id,
        'ground-root',
        origin.u + (i % 10) * uPitch,
        origin.v + Math.floor(i / 10) * vPitch,
      ),
    ),
  });
}

const plan: FocusCamera = { mode: 'plan', centerU: origin.u, centerV: origin.v };
const isometric: FocusCamera = { ...plan, mode: 'isometric' };

describe('focus traversal', () => {
  it('orders direct entities before child containers and matches single-target focusTargetInfo', () => {
    const snap = hierarchy();
    const index = buildTargetIndex(snap);
    const controller = createInteractionController({ snapshot: snap });
    const table = buildFocusTraversal(index);
    const expected = [
      ['root', 1, 1, 2, 5],
      ['r1', 2, 1, 5, 0],
      ['rl', 2, 2, 5, 0],
      ['r2', 2, 3, 5, 0],
      ['branchA', 2, 4, 5, 3],
      ['a0', 3, 1, 3, 0],
      ['a1', 3, 2, 3, 0],
      ['leafA', 3, 3, 3, 0],
      ['branchB', 2, 5, 5, 1],
      ['b1', 3, 1, 1, 0],
      ['other', 1, 2, 2, 0],
    ] as const;
    let current: string | null = null;
    for (const [id, level, posInSet, setSize, childCount] of expected) {
      current = table.byOrder(current, ']');
      expect(current).toBe(id);
      const fromTable = table.info(id, false);
      expect(fromTable).toMatchObject({ level, posInSet, setSize, childCount });
      expect(Object.isFrozen(fromTable)).toBe(true);
      const resolved = controller.getTarget(id)!;
      const directFalse = focusTargetInfo(index, resolved, false);
      const directTrue = focusTargetInfo(index, resolved, true);
      expect(Object.isFrozen(directFalse)).toBe(true);
      expect(Object.isFrozen(directTrue)).toBe(true);
      expect(directFalse).toEqual(fromTable);
      expect(directTrue).toEqual(table.info(id, true));
    }

    // Reversed fragments exercise non-aligned fragmentIndex !== containerIndex in both paths.
    const reordered = structuredClone(snap);
    const lastFrag = reordered.fragments.length - 1;
    (reordered as { fragments: typeof reordered.fragments }).fragments = [
      ...reordered.fragments,
    ].reverse();
    for (const chunk of reordered.chunks) {
      for (let i = 0; i < chunk.nodes.fragmentIndex.length; i++) {
        chunk.nodes.fragmentIndex[i] = lastFrag - chunk.nodes.fragmentIndex[i]!;
      }
      for (let i = 0; i < chunk.landmarks.fragmentIndex.length; i++) {
        chunk.landmarks.fragmentIndex[i] = lastFrag - chunk.landmarks.fragmentIndex[i]!;
      }
      for (let i = 0; i < chunk.ground.fragmentIndex.length; i++) {
        chunk.ground.fragmentIndex[i] = lastFrag - chunk.ground.fragmentIndex[i]!;
      }
    }
    const reorderedIndex = buildTargetIndex(reordered);
    const reorderedTable = buildFocusTraversal(reorderedIndex);
    for (const [id] of expected) {
      expect(focusTargetInfo(reorderedIndex, targetFor(reorderedIndex, id)!, false)).toEqual(
        reorderedTable.info(id, false),
      );
    }
    expect(controller.getTarget('missing')).toBeNull();
    expect(table.byOrder(current, ']')).toBe('other');
    expect(table.byOrder(null, '[')).toBe('other');
    for (const [id] of [...expected].reverse().slice(1)) {
      current = table.byOrder(current, '[');
      expect(current).toBe(id);
    }
    expect(table.byOrder(current, '[')).toBe('root');
    expect(table.byOrder('r1', 'End')).toBe('other');
    expect(table.byOrder('r2', 'Home')).toBe('root');
    expect(table.info('a1', true)).toEqual({
      kind: 'landmark',
      id: 'a1',
      landmarkKind: 'marker',
      selected: true,
      fragmentId: 'ground-branchA',
      containerId: 'branchA',
      level: 3,
      posInSet: 2,
      setSize: 3,
      childCount: 0,
    });
  });

  it('handles d^2 underflow and overflow cleanly via Math.hypot fallback in nearest()', () => {
    // Underflow: container-only scene (Float64 fragment centers 1e-200 and 2e-200).
    // Camera at 2e-200 gives 'far' sx = -1e-200 (sx^2 underflows to 0) and 'near' sx = 0.
    // Without the underflow guard, 'far' would lock in d^2 = 0 and beat 'near'.
    const far = { id: 'far', parentId: null };
    const near = { id: 'near', parentId: null };
    const tinyBase = packScene({
      ...scene([far, near]),
      fragments: [fragment(far, 0, 0, 2, 2), fragment(near, 0, 0, 4, 2)],
    });
    const tinySnap = {
      ...tinyBase,
      fragments: [
        { ...tinyBase.fragments[0]!, u: 0, v: 0, spanU: 2e-200, spanV: 2e-200 },
        { ...tinyBase.fragments[1]!, u: 0, v: 0, spanU: 4e-200, spanV: 2e-200 },
      ],
    };
    // Exercise the distance kernel with coordinates smaller than the ground buffer can represent.
    const tinyTable = buildFocusTraversal({ ...buildTargetIndex(tinyBase), snapshot: tinySnap });
    expect(
      tinyTable.byDirection(null, 'ArrowRight', {
        mode: 'plan',
        centerU: 2e-200,
        centerV: 1e-200,
      }),
    ).toBe('near');

    // Overflow: 'first' has distance 5 (d^2 = 25), 'huge' overflows d^2 to Infinity and forces
    // useHypot = true with bestDistance = Math.sqrt(25) = 5, and 'mid' has distance 10 (< 25, > 5).
    // Without Math.sqrt(bestDistance), 'mid' would wrongly beat 'first'.
    const first = { id: 'first', parentId: null };
    const huge = { id: 'huge', parentId: null };
    const mid = { id: 'mid', parentId: null };
    const bigBase = packScene({
      ...scene([first, huge, mid]),
      fragments: [
        fragment(first, 0, 0, 10, 2), // center (5, 1) -> dist 5 from (10, 1)
        fragment(huge, 0, 1, 2, 2),
        fragment(mid, 19, 2, 2, 2), // center (20, 3) -> dist ~10.2 from (10, 1)
      ],
    });
    const bigSnap = {
      ...bigBase,
      fragments: [
        bigBase.fragments[0]!,
        { ...bigBase.fragments[1]!, u: 1e200, v: 1, spanU: 1e190, spanV: 2 },
        bigBase.fragments[2]!,
      ],
    };
    const bigTable = buildFocusTraversal({ ...buildTargetIndex(bigBase), snapshot: bigSnap });
    expect(
      bigTable.byDirection(null, 'ArrowRight', { mode: 'plan', centerU: 10, centerV: 1 }),
    ).toBe('first');
  });

  it('walks a 15,000-level chain iteratively', () => {
    const containers = Array.from({ length: 15_000 }, (_, i) => ({
      id: 'c' + i,
      parentId: i === 0 ? null : 'c' + (i - 1),
    }));
    const snapshot = packScene({
      ...scene(containers),
      fragments: containers.map((container) => fragment(container, 0, 0, 1, 1)),
    });
    const index = buildTargetIndex(snapshot);
    const table = buildFocusTraversal(index);
    expect(table.byOrder(null, 'End')).toBe('c14999');
    expect(table.byOrder('c14998', ']')).toBe('c14999');
    expect(table.byOrder('c14999', '[')).toBe('c14998');
    expect(table.info('c14999', false)).toMatchObject({ level: 15_000, childCount: 0 });
    expect(focusTargetInfo(index, targetFor(index, 'c5')!, false)).toEqual(table.info('c5', false));
    expect(focusTargetInfo(index, targetFor(index, 'c14999')!, false)).toEqual(
      table.info('c14999', false),
    );
  });

  it.each([
    [1, 1],
    [5, 4],
  ])('has symmetric projected neighbors on a %d × %d uniform grid', (uPitch, vPitch) => {
    const table = buildFocusTraversal(buildTargetIndex(grid(uPitch, vPitch)));
    for (let row = 1; row < 9; row++) {
      for (let col = 1; col < 9; col++) {
        const i = row * 10 + col;
        const id = 'n' + i;
        expect(table.byDirection(id, 'ArrowRight', plan)).toBe('n' + (i + 1));
        expect(table.byDirection(id, 'ArrowLeft', plan)).toBe('n' + (i - 1));
        expect(table.byDirection(id, 'ArrowUp', plan)).toBe('n' + (i - 10));
        expect(table.byDirection(id, 'ArrowDown', plan)).toBe('n' + (i + 10));
        const right = table.byDirection(id, 'ArrowRight', isometric);
        const down = table.byDirection(id, 'ArrowDown', isometric);
        expect(right).toBe('n' + (i - 9));
        expect(down).toBe('n' + (i + 11));
        expect(table.byDirection(right, 'ArrowLeft', isometric)).toBe(id);
        expect(table.byDirection(down, 'ArrowUp', isometric)).toBe(id);
      }
    }
  });

  it('stays on projected rows and columns for mixed footprints at a floating origin', () => {
    const table = buildFocusTraversal(
      buildTargetIndex(packScene(buildFlatScene({ nodeCount: 100, origin }))),
    );
    for (let row = 0; row < 9; row++) {
      for (let col = 0; col < 9; col++) {
        const i = row * 10 + col;
        const id = 'node-' + i;
        const right = table.byDirection(id, 'ArrowRight', plan);
        const down = table.byDirection(id, 'ArrowDown', plan);
        expect(right).toBe('node-' + (i + 1));
        expect(down).toBe('node-' + (i + 10));
        expect(table.byDirection(right, 'ArrowLeft', plan)).toBe(id);
        expect(table.byDirection(down, 'ArrowUp', plan)).toBe(id);
        const isoDown = table.byDirection(id, 'ArrowDown', isometric);
        expect(isoDown).toBe('node-' + (i + 11));
        expect(table.byDirection(isoDown, 'ArrowUp', isometric)).toBe(id);
      }
    }
    expect(table.byDirection('node-55', 'ArrowRight', isometric)).toBe('node-46');
    expect(table.byDirection('node-46', 'ArrowLeft', isometric)).toBe('node-55');
    expect(table.byDirection('node-45', 'ArrowRight', isometric)).toBe('node-35');
    expect(table.byDirection('node-45', 'ArrowLeft', isometric)).toBe('node-54');
    expect(table.byDirection('node-54', 'ArrowRight', isometric)).toBe('node-45');
  });

  it('uses the live camera center, handles container-only/elevation/boundary/out-of-cone cases and descends into containers', () => {
    const table = buildFocusTraversal(
      buildTargetIndex(packScene(buildFlatScene({ nodeCount: 100, origin }))),
    );
    expect(table.byDirection(null, 'ArrowRight', plan)).toBe('node-0');
    expect(
      table.byDirection(null, 'ArrowDown', {
        ...plan,
        centerU: origin.u + 49,
        centerV: origin.v + 39,
      }),
    ).toBe('node-99');
    const root = table.byOrder(null, 'Home');
    const child = table.byDirection(root, 'ArrowRight', plan);
    const next = table.byDirection(child, 'ArrowRight', plan);
    expect(child).toMatch(/^node-/);
    expect(next).toMatch(/^node-/);

    const nested = buildFocusTraversal(buildTargetIndex(hierarchy()));
    expect(nested.byDirection('root', 'ArrowRight', plan)).toBe('branchB');
    expect(nested.byDirection('branchA', 'ArrowLeft', plan)).toBe('root');
    expect(nested.byDirection('a1', 'ArrowRight', plan)).toBe('b1');
    // Boundary hold when no candidate exists in direction.
    expect(nested.byDirection('b1', 'ArrowRight', plan)).toBe('b1');
    // Empty leaf container with no sibling in direction holds focus on itself.
    expect(nested.byDirection('other', 'ArrowRight', plan)).toBe('other');

    // Container-only scene (objectCount === 0) picks nearest container when focusedId is null.
    const c1 = { id: 'c1', parentId: null };
    const c2 = { id: 'c2', parentId: null };
    const containerOnly = buildFocusTraversal(
      buildTargetIndex(
        packScene({
          ...scene([c1, c2]),
          fragments: [fragment(c1, 0, 0, 4, 4), fragment(c2, 20, 0, 4, 4)],
        }),
      ),
    );
    expect(
      containerOnly.byDirection(null, 'ArrowRight', { mode: 'plan', centerU: 19, centerV: 2 }),
    ).toBe('c2');
    expect(
      containerOnly.byDirection('c2', 'ArrowLeft', { mode: 'plan', centerU: 19, centerV: 2 }),
    ).toBe('c1');

    // Elevated entities in isometric projection use z offset for both byDirection and nearest,
    // plus out-of-cone half-plane fallback and nearest fallback when descending from a container.
    const solo = { id: 'solo', parentId: null };
    const elevated = buildFocusTraversal(
      buildTargetIndex(
        packScene({
          ...scene([solo]),
          fragments: [fragment(solo, 0, 0, 20, 20)],
          nodes: [
            { id: 'low', containerId: 'solo' },
            { id: 'high', containerId: 'solo' },
            { id: 'side', containerId: 'solo' },
          ],
          placements: [
            place('low', 'ground-solo', 2, 2, 1, 0),
            place('high', 'ground-solo', 2, 2, 1, 10),
            // Out-of-cone candidate to the right of low (du = 1, dv = 5 -> sx = 1, sy = 5 in plan).
            place('side', 'ground-solo', 3, 7, 1, 0),
          ],
        }),
      ),
    );
    // From 'low' moving Up in isometric reaches 'high' directly above it via -ISO_HEIGHT * dz.
    expect(
      elevated.byDirection('low', 'ArrowUp', { mode: 'isometric', centerU: 2.5, centerV: 2.5 }),
    ).toBe('high');
    // Isometric nearest picks 'low' at ground center (2.5, 2.5, 0) rather than raised 'high'.
    expect(
      elevated.byDirection(null, 'ArrowDown', { mode: 'isometric', centerU: 2.5, centerV: 2.5 }),
    ).toBe('low');
    // Out-of-cone fallback in plan: 'side' is at (+1, +5), outside +-45 deg cone but still along > 0.
    expect(
      elevated.byDirection('low', 'ArrowRight', { mode: 'plan', centerU: 0, centerV: 0 }),
    ).toBe('side');
    // Descending from container center (10, 10) going Right finds no child to the right (all at u <= 3.5),
    // falling back to nearest child ('side' at (3.5, 7.5)).
    expect(
      elevated.byDirection('solo', 'ArrowRight', { mode: 'plan', centerU: 10, centerV: 10 }),
    ).toBe('side');
  });

  it('returns no focus in an empty scene and rejects detached inputs', () => {
    const table = buildFocusTraversal(buildTargetIndex(packScene(scene([]))));
    expect(table.byOrder(null, ']')).toBeNull();
    expect(table.byOrder(null, '[')).toBeNull();
    expect(table.byOrder(null, 'Home')).toBeNull();
    expect(table.byOrder(null, 'End')).toBeNull();
    expect(table.byDirection(null, 'ArrowLeft', plan)).toBeNull();
    const snapshot = hierarchy();
    const targetIndex = buildTargetIndex(snapshot);
    const liveTable = buildFocusTraversal(targetIndex);
    const targetBeforeTransfer = targetFor(targetIndex, 'r1')!;
    const containerBeforeTransfer = targetFor(targetIndex, 'root')!;
    const emptyChildBeforeTransfer = targetFor(targetIndex, 'leafA')!;
    structuredClone(snapshot, { transfer: getTransferList(snapshot) });
    expect(() => buildFocusTraversal(targetIndex)).toThrow(RangeError);
    expect(() => focusTargetInfo(targetIndex, targetBeforeTransfer, false)).toThrow(RangeError);
    expect(() => focusTargetInfo(targetIndex, containerBeforeTransfer, false)).toThrow(RangeError);
    expect(() => focusTargetInfo(targetIndex, emptyChildBeforeTransfer, false)).toThrow(RangeError);
    expect(() => liveTable.info('r1', false)).toThrow(RangeError);
    expect(() => liveTable.info('root', false)).toThrow(RangeError);
    expect(() => liveTable.info('leafA', false)).toThrow(RangeError);
  });

  it('matches a brute-force reference oracle for spatial branch-and-bound and Float64 radix sorting', () => {
    // 1. Float64 radix sort (>= 64 items) on entity tie-runs (< 32 and >= 32) and negative/positive values.
    const root: Container = { id: 'root', parentId: null };
    const radixItems: Array<{ id: string; u: number; v: number }> = [];
    // 40 coincident items at (0, 0) in reverse ID order (tests >= 32 tie run).
    for (let i = 39; i >= 0; i--) {
      radixItems.push({ id: `zero-${String(i).padStart(2, '0')}`, u: 0, v: 0 });
    }
    // 4 coincident items at (-10.5, -10.5) (tests < 32 tie run + negative Float64).
    for (const suffix of ['d', 'b', 'c', 'a']) {
      radixItems.push({ id: `neg-${suffix}`, u: -10.5, v: -10.5 });
    }
    // Spread negative, fractional, and positive coordinates across 40 more items.
    for (let i = 0; i < 40; i++) {
      const u = (i - 20) * 1.375;
      const v = (20 - i) * 2.125;
      radixItems.push({ id: `mix-${String(i).padStart(2, '0')}`, u, v });
    }
    const radixSnap = packScene({
      ...scene([root]),
      fragments: [fragment(root, -64, -64, 128, 128)],
      nodes: radixItems.map(({ id }) => ({ id, containerId: 'root' })),
      placements: radixItems.map(({ id, u, v }) => place(id, 'ground-root', u, v)),
    });
    const radixTable = buildFocusTraversal(buildTargetIndex(radixSnap));
    const expectedRadixOrder = [
      'root',
      ...[...radixItems]
        .sort((a, b) => a.v - b.v || a.u - b.u || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((item) => item.id),
    ];
    const actualRadixOrder: string[] = [];
    let cursor: string | null = radixTable.byOrder(null, 'Home');
    while (cursor !== null) {
      actualRadixOrder.push(cursor);
      const next = radixTable.byOrder(cursor, ']');
      if (next === cursor) {
        break;
      }
      cursor = next;
    }
    expect(actualRadixOrder).toEqual(expectedRadixOrder);

    // 1b. Raw Float64 radix sort on >= 64 sibling containers covering all 4 LO_WORD bytes (both signs),
    //     subnormals (+-Number.MIN_VALUE), unmasked -0/+0 with distinct u, and odd-pass copy-back.
    const f64Specs: Array<{ id: string; u: number; v: number }> = [
      { id: 'neg-zero-hi-u', u: 1, v: -0 },
      { id: 'pos-zero-lo-u', u: -1, v: +0 },
      { id: 'sub-pos', u: 0, v: Number.MIN_VALUE },
      { id: 'sub-neg', u: 0, v: -Number.MIN_VALUE },
      // Same HI_WORD, distinct bytes across all 4 LO_WORD passes (passes 0..3) in both signs,
      // including bit 31 of LO_WORD (1 + 2^-21 = 0x80000000) and unsorted negative runs.
      { id: 'pos-b3-msb', u: 0, v: 1 + 2 ** -21 },
      { id: 'pos-b0', u: 0, v: 1 + 2 ** -52 },
      { id: 'pos-b1', u: 0, v: 1 + 2 ** -44 },
      { id: 'pos-b2', u: 0, v: 1 + 2 ** -36 },
      { id: 'pos-b3', u: 0, v: 1 + 2 ** -28 },
      { id: 'pos-base', u: 0, v: 1 },
      { id: 'neg-base', u: 0, v: -1 },
      { id: 'neg-b0', u: 0, v: -1 - 2 ** -52 },
      { id: 'neg-b1', u: 0, v: -1 - 2 ** -44 },
      { id: 'neg-b2', u: 0, v: -1 - 2 ** -36 },
      { id: 'neg-b3', u: 0, v: -1 - 2 ** -28 },
      { id: 'neg-b3-msb', u: 0, v: -1 - 2 ** -21 },
      { id: 'u-neg-b0', u: -1 - 2 ** -52, v: 2 },
      { id: 'u-neg-b1', u: -1 - 2 ** -44, v: 2 },
      { id: 'u-neg-b2', u: -1 - 2 ** -36, v: 2 },
      { id: 'u-neg-b3', u: -1 - 2 ** -28, v: 2 },
      { id: 'u-pos-b3-msb', u: 1 + 2 ** -21, v: 2 },
      { id: 'u-pos-b3', u: 1 + 2 ** -28, v: 2 },
      { id: 'u-pos-b2', u: 1 + 2 ** -36, v: 2 },
      { id: 'u-pos-b1', u: 1 + 2 ** -44, v: 2 },
      { id: 'u-pos-b0', u: 1 + 2 ** -52, v: 2 },
    ];
    while (f64Specs.length < 68) {
      const idx = f64Specs.length;
      f64Specs.push({ id: `pad-${idx}`, u: (idx - 40) * 0.5, v: 10 - idx * 0.25 });
    }
    const f64Containers = f64Specs.map(({ id }) => ({ id, parentId: null }));
    const f64Snap = packScene({
      ...scene(f64Containers),
      origin: { u: -8, v: -8 },
      fragments: f64Containers.map((c, i) => fragment(c, f64Specs[i]!.u, f64Specs[i]!.v, 2, 2)),
    });
    const f64Table = buildFocusTraversal(buildTargetIndex(f64Snap));
    const expectedF64Order = [...f64Specs]
      .sort((a, b) => a.v - b.v || a.u - b.u || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((item) => item.id);
    const actualF64Order: string[] = [];
    let f64Cur: string | null = f64Table.byOrder(null, 'Home');
    while (f64Cur !== null) {
      actualF64Order.push(f64Cur);
      const next = f64Table.byOrder(f64Cur, ']');
      if (next === f64Cur) {
        break;
      }
      f64Cur = next;
    }
    expect(actualF64Order).toEqual(expectedF64Order);

    // Odd-pass copy-back: only byte pass 6 varies across 64 positive Float64 values (1 swap -> src !== slice).
    const oddContainers = Array.from({ length: 64 }, (_, i) => ({
      id: `odd-${String(i).padStart(2, '0')}`,
      parentId: null,
    }));
    const oddBase = packScene({
      ...scene(oddContainers),
      fragments: oddContainers.map((c, i) => fragment(c, 0, 1 + ((63 - i) % 8) / 8, 2, 2)),
    });
    const oddTable = buildFocusTraversal(buildTargetIndex(oddBase));
    const expectedOddOrder = oddContainers
      .map((c, i) => ({ id: c.id, v: 1 + ((63 - i) % 8) / 8 }))
      .sort((a, b) => a.v - b.v || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((item) => item.id);
    const actualOddOrder: string[] = [];
    let oddCur: string | null = oddTable.byOrder(null, 'Home');
    while (oddCur !== null) {
      actualOddOrder.push(oddCur);
      const next = oddTable.byOrder(oddCur, ']');
      if (next === oddCur) {
        break;
      }
      oddCur = next;
    }
    expect(actualOddOrder).toEqual(expectedOddOrder);

    // 2. Multi-container hierarchy (70 containers >= 64 -> container R-Tree + 140 entities -> entity R-Tree)
    //    verified 100% against an independent brute-force linear scan across both modes and all 4 directions.
    const containers: Container[] = [{ id: 'c-root', parentId: null }];
    const fragmentsList = [fragment(containers[0]!, -10, -10, 200, 200)];
    const nodes: Array<{ id: string; containerId: string }> = [];
    const placements: Array<PlacedScene['placements'][number]> = [];
    for (let ci = 1; ci < 70; ci++) {
      const parentId = ci <= 10 ? 'c-root' : `c-${((ci - 1) % 10) + 1}`;
      const c: Container = { id: `c-${ci}`, parentId };
      containers.push(c);
      const fx = (ci % 9) * 14 + (ci % 3) * 0.5;
      const fy = Math.floor(ci / 9) * 14 + (ci % 5) * 0.25;
      fragmentsList.push(fragment(c, fx, fy, 12, 12));
      for (let k = 0; k < 2; k++) {
        const nid = `n-${ci}-${k}`;
        nodes.push({ id: nid, containerId: c.id });
        // Place c-62's second child strictly right of its center (fx + 8) so ArrowRight descent hits queryDirection.
        const du = ci === 62 && k === 1 ? 8 : k * 4;
        placements.push(
          place(nid, `ground-${c.id}`, fx + du, fy + (ci % 4) * 2, 1 + (ci % 5), k * 3),
        );
      }
    }
    // Competing foreign entities (owned by c-root, outside c-62 / c-69 subtrees) placed closer than
    // own children (c-62 center (119, 90.5) -> foreign at (120, 90.5), along = +1; c-69 center (90, 105) -> (90, 106))
    // so deleting [start, end) subtree isolation filters fails both queryDirection and queryNearest.
    nodes.push({ id: 'foreign-c62-right', containerId: 'c-root' });
    placements.push(place('foreign-c62-right', 'ground-c-root', 119.5, 90, 1, 0));
    nodes.push({ id: 'foreign-c69-down', containerId: 'c-root' });
    placements.push(place('foreign-c69-down', 'ground-c-root', 89.5, 105.5, 1, 0));
    const multiSnap = packScene({
      ...scene(containers),
      fragments: fragmentsList,
      nodes,
      placements,
    });
    const multiIndex = buildTargetIndex(multiSnap);
    const multiTable = buildFocusTraversal(multiIndex);

    // Build brute-force reference from pre-order traversal and exact centers.
    interface RefItem {
      readonly id: string;
      readonly isContainer: boolean;
      readonly u: number;
      readonly v: number;
      readonly z: number;
      readonly order: number;
      subtreeEnd: number;
    }
    const refItems: RefItem[] = [];
    const refById = new Map<string, RefItem>();
    let cur: string | null = multiTable.byOrder(null, 'Home');
    while (cur !== null) {
      const t = targetFor(multiIndex, cur)!;
      const item: RefItem = {
        id: cur,
        isContainer: t.kind === 'container',
        u: (t.bounds.minU + t.bounds.maxU) * 0.5,
        v: (t.bounds.minV + t.bounds.maxV) * 0.5,
        z: t.kind === 'container' ? 0 : (t.bounds.minZ + t.bounds.maxHeightZ) * 0.5,
        order: refItems.length,
        subtreeEnd: 0,
      };
      refItems.push(item);
      refById.set(cur, item);
      const next = multiTable.byOrder(cur, ']');
      if (next === cur) {
        break;
      }
      cur = next;
    }
    // Compute subtreeEnd for each container from info(id).level.
    for (let i = 0; i < refItems.length; i++) {
      const item = refItems[i]!;
      if (!item.isContainer) {
        continue;
      }
      const lvl = multiTable.info(item.id, false)!.level;
      let end = i + 1;
      while (end < refItems.length && multiTable.info(refItems[end]!.id, false)!.level > lvl) {
        end++;
      }
      item.subtreeEnd = end;
    }

    function bruteNearest(
      u: number,
      v: number,
      z: number,
      iso: boolean,
      wantContainers: boolean,
      start: number,
      end: number,
    ): string | null {
      let best: RefItem | null = null;
      let bestDist = Infinity;
      for (let i = start; i < end; i++) {
        const it = refItems[i]!;
        if (it.isContainer !== wantContainers) {
          continue;
        }
        const du = it.u - u;
        const dv = it.v - v;
        const sx = iso ? du - dv : du;
        const sy = iso ? du * 0.5 + dv * 0.5 - ISO_HEIGHT * (it.z - z) : dv;
        const d = Math.hypot(sx, sy);
        if (best === null || d < bestDist) {
          best = it;
          bestDist = d;
        }
      }
      return best?.id ?? null;
    }

    function bruteDir(
      u: number,
      v: number,
      z: number,
      iso: boolean,
      dir: FocusDirection,
      wantContainers: boolean,
      start: number,
      end: number,
    ): string | null {
      const horizontal = dir === 'ArrowLeft' || dir === 'ArrowRight';
      const sign = dir === 'ArrowRight' || dir === 'ArrowDown' ? 1 : -1;
      const weight = iso ? 4 : 2;
      let best: RefItem | null = null;
      let bestCone = false;
      let bestScore = Infinity;
      let bestAcross = Infinity;
      let bestAlong = Infinity;
      for (let i = start; i < end; i++) {
        const it = refItems[i]!;
        if (it.isContainer !== wantContainers) {
          continue;
        }
        const du = it.u - u;
        const dv = it.v - v;
        const sx = iso ? du - dv : du;
        const sy = iso ? du * 0.5 + dv * 0.5 - ISO_HEIGHT * (it.z - z) : dv;
        const along = (horizontal ? sx : sy) * sign;
        if (!(along > 1e-9)) {
          continue;
        }
        const across = Math.abs(horizontal ? sy : sx);
        const inCone = across <= along;
        const score = along + weight * across;
        if (
          best === null ||
          (inCone !== bestCone
            ? inCone
            : score < bestScore ||
              (score === bestScore &&
                (across < bestAcross || (across === bestAcross && along < bestAlong))))
        ) {
          best = it;
          bestCone = inCone;
          bestScore = score;
          bestAcross = across;
          bestAlong = along;
        }
      }
      return best?.id ?? null;
    }

    function bruteByDirection(
      currentId: string | null,
      dir: FocusDirection,
      cam: FocusCamera,
    ): string | null {
      const iso = cam.mode === 'isometric';
      if (currentId === null) {
        return bruteNearest(cam.centerU, cam.centerV, 0, iso, false, 0, refItems.length);
      }
      const curItem = refById.get(currentId)!;
      const hit = bruteDir(
        curItem.u,
        curItem.v,
        curItem.z,
        iso,
        dir,
        curItem.isContainer,
        0,
        refItems.length,
      );
      if (hit !== null) {
        return hit;
      }
      if (!curItem.isContainer) {
        return currentId;
      }
      const child = bruteDir(
        curItem.u,
        curItem.v,
        curItem.z,
        iso,
        dir,
        false,
        curItem.order + 1,
        curItem.subtreeEnd,
      );
      if (child !== null) {
        return child;
      }
      return (
        bruteNearest(
          curItem.u,
          curItem.v,
          curItem.z,
          iso,
          false,
          curItem.order + 1,
          curItem.subtreeEnd,
        ) ?? currentId
      );
    }

    const sampleIds: Array<string | null> = [
      null,
      'c-root',
      'c-1',
      'c-35',
      'c-62',
      'c-69',
      'n-1-0',
      'n-35-1',
      'n-62-1',
      'n-69-1',
    ];
    const dirs: readonly FocusDirection[] = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];
    for (const mode of ['plan', 'isometric'] as const) {
      const cam: FocusCamera = { mode, centerU: 42, centerV: 35 };
      for (const id of sampleIds) {
        for (const dir of dirs) {
          expect(multiTable.byDirection(id, dir, cam)).toBe(bruteByDirection(id, dir, cam));
        }
      }
    }
    // Explicitly assert subtree isolation rejects closer foreign entities for both queryDirection and queryNearest.
    expect(
      multiTable.byDirection('c-62', 'ArrowRight', { mode: 'plan', centerU: 0, centerV: 0 }),
    ).toBe('n-62-1');
    expect(
      multiTable.byDirection('c-69', 'ArrowDown', { mode: 'plan', centerU: 0, centerV: 0 }),
    ).toBe('n-69-1');

    // 3. Exercise spatial R-Tree (>= 64 items) queryNearest under underflow (1e-200),
    //    subnormal d^2 (2.3e-162 vs 2.7e-162 across buckets), and Bucket-0 overflow (1e200).
    const tinyMany = Array.from({ length: 64 }, (_, i) => ({ id: `t-${i}`, parentId: null }));
    const tinyManyBase = packScene({
      ...scene(tinyMany),
      fragments: tinyMany.map((c, i) => fragment(c, i, 0, 2, 2)),
    });
    const tinyManySnap = {
      ...tinyManyBase,
      fragments: tinyManyBase.fragments.map((f, i) => ({
        ...f,
        u: i === 0 ? 0 : i === 1 ? 1e-200 : (i + 2) * 1e-200,
        v: 0,
        spanU: 2e-200,
        spanV: 2e-200,
      })),
    };
    const tinyManyTable = buildFocusTraversal({
      ...buildTargetIndex(tinyManyBase),
      snapshot: tinyManySnap,
    });
    expect(
      tinyManyTable.byDirection(null, 'ArrowRight', {
        mode: 'plan',
        centerU: 2e-200,
        centerV: 1e-200,
      }),
    ).toBe('t-1');

    // Subnormal d^2 (< 2^-1022) cross-bucket pruning:
    // Bucket 0 [0..15] holds s-1..s-14 (Q0), s-63 (-2.7e-162, -1.5e-162, Q0), and s-15 (+1e-160, +1e-160, Q2),
    // so Bucket 0 contains (0, 0) (minDist = 0) and visits s-63 first (d^2 = 2^-1074, sqrt(d^2) ≈ 2.22e-162,
    // true hypot ≈ 3.09e-162). Bucket 1 [16..31] starts with s-0 (+2.3e-162, -0.1e-162, Q3, minDist ≈ 2.302e-162):
    // reverting MIN_NORMAL_D2 to d^2 > 0 shrinks bestRadius to 2.22e-162 and falsely prunes Bucket 1.
    const subMany = Array.from({ length: 64 }, (_, i) => ({ id: `s-${i}`, parentId: null }));
    const subManyBase = packScene({
      ...scene(subMany),
      fragments: subMany.map((c, i) => fragment(c, i, 0, 2, 2)),
    });
    const subManySnap = {
      ...subManyBase,
      fragments: subManyBase.fragments.map((f, i) => {
        if (i === 0) {
          return { ...f, u: 1.3e-162, v: -1.1e-162, spanU: 2e-162, spanV: 2e-162 }; // center (+2.3e-162, -0.1e-162) -> Q3 Bucket 1
        }
        if (i === 63) {
          return { ...f, u: -3.7e-162, v: -2.5e-162, spanU: 2e-162, spanV: 2e-162 }; // center (-2.7e-162, -1.5e-162) -> Q0 Bucket 0
        }
        if (i === 15) {
          return { ...f, u: 0.9e-160, v: 0.9e-160, spanU: 2e-161, spanV: 2e-161 }; // center (+1e-160, +1e-160) -> Q2 Bucket 0
        }
        if (i < 15) {
          return { ...f, u: -1.1e-160, v: -1.1e-160, spanU: 2e-161, spanV: 2e-161 }; // center (-1e-160, -1e-160) -> Q0 Bucket 0
        }
        return { ...f, u: 0.9e-160, v: -1.1e-160, spanU: 2e-161, spanV: 2e-161 }; // center (+1e-160, -1e-160) -> Q3 Buckets 1..3
      }),
    };
    const subManyTable = buildFocusTraversal({
      ...buildTargetIndex(subManyBase),
      snapshot: subManySnap,
    });
    expect(
      subManyTable.byDirection(null, 'ArrowRight', { mode: 'plan', centerU: 0, centerV: 0 }),
    ).toBe('s-0');

    // Extreme +-1e308 isometric ArrowRight: a full 16-item Bucket 3 at (+1e308, -1e308) has
    // du = +Infinity, dv = -Infinity -> sy = NaN, so projectNodeBox returns false and queues
    // Bucket 3 first with (cone = 1, minScore = 0) while best === -1; NaN across must not poison
    // bestScore and block the valid finite out-of-cone candidate x-17.
    const nanMany = Array.from({ length: 64 }, (_, i) => ({ id: `x-${i}`, parentId: null }));
    const nanManyBase = packScene({
      ...scene(nanMany),
      fragments: nanMany.map((c, i) => fragment(c, i * 4, 0, 2, 2)),
    });
    const nanManySnap = {
      ...nanManyBase,
      fragments: nanManyBase.fragments.map((f, i) => {
        if (i === 0) {
          return { ...f, u: -1e308, v: 1e308, spanU: 1e295, spanV: 1e295 }; // source
        }
        if (i >= 1 && i <= 16) {
          return { ...f, u: 1e308, v: -1e308, spanU: 1e295, spanV: 1e295 }; // full Bucket 3 -> projectNodeBox === false
        }
        if (i === 17) {
          return { ...f, u: -1e308 + 3e296, v: 1e308 + 2e296, spanU: 1e295, spanV: 1e295 }; // valid finite out-of-cone
        }
        return { ...f, u: -1e308, v: 1e308 + (i + 1) * 1e296, spanU: 1e295, spanV: 1e295 }; // along < 0
      }),
    };
    const nanManyTable = buildFocusTraversal({
      ...buildTargetIndex(nanManyBase),
      snapshot: nanManySnap,
    });
    expect(
      nanManyTable.byDirection('x-0', 'ArrowRight', { mode: 'isometric', centerU: 0, centerV: 0 }),
    ).toBe('x-17');

    // Overflow in Bucket 0: b-0 (5, 1), b-1 (-1e200, 10), and b-2 (20, 10) share Bucket 0 (containing (10, 1)),
    // forcing d^2 overflow on b-1 and Math.hypot recomputation before evaluating b-2 (dist ~13.45 < 25).
    const bigMany = Array.from({ length: 64 }, (_, i) => ({ id: `b-${i}`, parentId: null }));
    const bigManyBase = packScene({
      ...scene(bigMany),
      fragments: bigMany.map((c, i) => fragment(c, i * 4, 0, 2, 2)),
    });
    const bigManySnap = {
      ...bigManyBase,
      fragments: bigManyBase.fragments.map((f, i) =>
        i === 0
          ? { ...f, u: 0, v: 0, spanU: 10, spanV: 2 } // center (5, 1), dist 5
          : i === 1
            ? { ...f, u: -1e200, v: 9, spanU: 1e190, spanV: 2 } // center (-1e200, 10), overflows d^2 inside Bucket 0
            : i === 2
              ? { ...f, u: 19, v: 9, spanU: 2, spanV: 2 } // center (20, 10), dist ~13.45 inside Bucket 0
              : { ...f, u: 1e200, v: 0, spanU: 1e190, spanV: 2 },
      ),
    };
    const bigManyTable = buildFocusTraversal({
      ...buildTargetIndex(bigManyBase),
      snapshot: bigManySnap,
    });
    expect(
      bigManyTable.byDirection(null, 'ArrowRight', { mode: 'plan', centerU: 10, centerV: 1 }),
    ).toBe('b-0');

    // Empty container subtrees skip entityTree cleanly while populated subtrees propagate
    // subtreeHasEntities = 1 across both loop-closed (mid) and flush-closed (outer) 0-direct-entity ancestors.
    const emptySubtreeSnap = packScene({
      ...scene([
        { id: 'outer', parentId: null },
        { id: 'mid', parentId: 'outer' },
        { id: 'populated', parentId: 'mid' },
        { id: 'empty-parent', parentId: 'outer' },
        { id: 'empty-child', parentId: 'empty-parent' },
      ]),
      fragments: [
        fragment({ id: 'outer', parentId: null }, 9, -1, 2, 2),
        fragment({ id: 'mid', parentId: 'outer' }, 1, -1, 2, 2),
        fragment({ id: 'populated', parentId: 'mid' }, 1, -1, 2, 2),
        fragment({ id: 'empty-parent', parentId: 'outer' }, 17, -1, 2, 2),
        fragment({ id: 'empty-child', parentId: 'empty-parent' }, 17, -1, 2, 2),
      ],
      nodes: [{ id: 'pop-n', containerId: 'populated', footprint: [1, 1] }],
      placements: [place('pop-n', 'ground-populated', 2, 10)],
    });
    const emptySubtreeTable = buildFocusTraversal(buildTargetIndex(emptySubtreeSnap));
    // All containers share center v = 0, so ArrowDown finds no container and must test subtreeHasEntities.
    expect(emptySubtreeTable.byDirection('outer', 'ArrowDown', plan)).toBe('pop-n');
    expect(emptySubtreeTable.byDirection('mid', 'ArrowDown', plan)).toBe('pop-n');
    expect(emptySubtreeTable.byDirection('empty-parent', 'ArrowDown', plan)).toBe('empty-parent');
    expect(emptySubtreeTable.byDirection('empty-child', 'ArrowDown', plan)).toBe('empty-child');

    // Empty nested subtree sitting spatially inside a >= 64-entity Hilbert R-Tree stays put cleanly.
    const populated64Nodes = Array.from({ length: 64 }, (_, i) => ({
      id: `p64-${i}`,
      containerId: 'pop-64',
      footprint: [1, 1] as const,
    }));
    const emptyInHilbertSnap = packScene({
      ...scene([
        { id: 'outer-64', parentId: null },
        { id: 'pop-64', parentId: 'outer-64' },
        { id: 'empty-hilbert', parentId: 'outer-64' },
        { id: 'empty-hilbert-leaf', parentId: 'empty-hilbert' },
      ]),
      fragments: [
        fragment({ id: 'outer-64', parentId: null }, 7, -1, 2, 2),
        fragment({ id: 'pop-64', parentId: 'outer-64' }, 0, -1, 2, 2),
        fragment({ id: 'empty-hilbert', parentId: 'outer-64' }, 8, -1, 2, 2),
        fragment({ id: 'empty-hilbert-leaf', parentId: 'empty-hilbert' }, 8, -1, 2, 2),
      ],
      nodes: populated64Nodes,
      placements: populated64Nodes.map((n, i) =>
        place(n.id, 'ground-pop-64', (i % 8) * 2, 6 + Math.floor(i / 8) * 2),
      ),
    });
    const emptyInHilbertTable = buildFocusTraversal(buildTargetIndex(emptyInHilbertSnap));
    expect(emptyInHilbertTable.byDirection('empty-hilbert', 'ArrowDown', plan)).toBe(
      'empty-hilbert',
    );
    expect(emptyInHilbertTable.byDirection('outer-64', 'ArrowDown', plan)).toMatch(/^p64-/);
  });

  it('measures a one-time 10,000-node build separately from warmed directional steps', () => {
    const snapshot = packScene(buildFlatScene({ nodeCount: 10_000, origin }));
    const index = buildTargetIndex(snapshot);
    const start = performance.now();
    const table = buildFocusTraversal(index);
    const buildMs = performance.now() - start;
    // Warmup JIT before sampling.
    let current: string | null = 'node-4040';
    for (let i = 0; i < 40; i++) {
      current = table.byDirection(current, i % 2 === 0 ? 'ArrowRight' : 'ArrowLeft', plan);
    }
    const planSteps: number[] = [];
    for (let i = 0; i < 200; i++) {
      const step = performance.now();
      current = table.byDirection(current, i % 2 === 0 ? 'ArrowRight' : 'ArrowLeft', plan);
      planSteps.push(performance.now() - step);
    }
    expect(current).toBe('node-4040');
    const isoSteps: number[] = [];
    for (let i = 0; i < 200; i++) {
      const step = performance.now();
      current = table.byDirection(current, i % 2 === 0 ? 'ArrowDown' : 'ArrowUp', isometric);
      isoSteps.push(performance.now() - step);
    }
    expect(current).toBe('node-4040');
    const planP95 = planSteps.sort((a, b) => a - b)[Math.ceil(planSteps.length * 0.95) - 1]!;
    const isoP95 = isoSteps.sort((a, b) => a - b)[Math.ceil(isoSteps.length * 0.95) - 1]!;
    console.info(
      `Focus traversal (10,000 nodes): build ${buildMs.toFixed(2)} ms, plan p95 ${planP95.toFixed(3)} ms, iso p95 ${isoP95.toFixed(3)} ms`,
    );
    expect(buildMs).toBeLessThan(250);
    expect(planP95).toBeLessThan(5);
    expect(isoP95).toBeLessThan(5);
  });
});
