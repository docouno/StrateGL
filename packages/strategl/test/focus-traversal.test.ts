import { describe, expect, it } from 'vitest';
import { buildFocusTraversal, type FocusCamera } from '../src/interaction/focus-traversal.js';
import {
  buildFlatScene,
  getTransferList,
  packScene,
  type Container,
  type PlacedScene,
  type Point,
} from '../src/layout.js';

const origin: Point = { u: 1_000_000, v: -1_000_000 };

function place(entityId: string, fragmentId: string, u: number, v: number, heightEnvelope = 1) {
  return { entityId, fragmentId, u, v, baseZ: 0, heightEnvelope };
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
  const branchB = { id: 'branchB', parentId: 'root' };
  const other = { id: 'other', parentId: null };
  return packScene({
    ...scene([other, branchB, root, branchA]),
    fragments: [
      fragment(other, 24, 24),
      fragment(branchB, 8, 8),
      fragment(root, 0, 0),
      fragment(branchA, 4, 8),
    ],
    nodes: [
      { id: 'r2', containerId: 'root' },
      { id: 'b1', containerId: 'branchB' },
      { id: 'r1', containerId: 'root' },
    ],
    landmarks: [{ id: 'a1', kind: 'marker', containerId: 'branchA' }],
    placements: [
      place('r2', 'ground-root', 8, 4),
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
  it('orders direct entities before child containers and includes exact sibling metadata', () => {
    const table = buildFocusTraversal(hierarchy());
    const expected = [
      ['root', 1, 1, 2, 4],
      ['r1', 2, 1, 4, 0],
      ['r2', 2, 2, 4, 0],
      ['branchA', 2, 3, 4, 1],
      ['a1', 3, 1, 1, 0],
      ['branchB', 2, 4, 4, 1],
      ['b1', 3, 1, 1, 0],
      ['other', 1, 2, 2, 0],
    ] as const;
    let current: string | null = null;
    for (const [id, level, posInSet, setSize, childCount] of expected) {
      current = table.byOrder(current, ']');
      expect(current).toBe(id);
      expect(table.info(id, false)).toMatchObject({ level, posInSet, setSize, childCount });
    }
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
      posInSet: 1,
      setSize: 1,
      childCount: 0,
    });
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
    const table = buildFocusTraversal(snapshot);
    expect(table.byOrder(null, 'End')).toBe('c14999');
    expect(table.byOrder('c14998', ']')).toBe('c14999');
    expect(table.byOrder('c14999', '[')).toBe('c14998');
    expect(table.info('c14999', false)).toMatchObject({ level: 15_000, childCount: 0 });
  });

  it.each([
    [1, 1],
    [5, 4],
  ])('has symmetric projected neighbors on a %d × %d uniform grid', (uPitch, vPitch) => {
    const table = buildFocusTraversal(grid(uPitch, vPitch));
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
    const table = buildFocusTraversal(packScene(buildFlatScene({ nodeCount: 100, origin })));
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

  it('uses the live camera center and descends into a lone container', () => {
    const table = buildFocusTraversal(packScene(buildFlatScene({ nodeCount: 100, origin })));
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

    const nested = buildFocusTraversal(hierarchy());
    expect(nested.byDirection('root', 'ArrowRight', plan)).toBe('branchB');
    expect(nested.byDirection('branchA', 'ArrowLeft', plan)).toBe('root');
    expect(nested.byDirection('a1', 'ArrowRight', plan)).toBe('b1');
  });

  it('returns no focus in an empty scene and rejects detached inputs', () => {
    const table = buildFocusTraversal(packScene(scene([])));
    expect(table.byOrder(null, ']')).toBeNull();
    expect(table.byOrder(null, '[')).toBeNull();
    expect(table.byOrder(null, 'Home')).toBeNull();
    expect(table.byOrder(null, 'End')).toBeNull();
    expect(table.byDirection(null, 'ArrowLeft', plan)).toBeNull();
    const snapshot = hierarchy();
    structuredClone(snapshot, { transfer: getTransferList(snapshot) });
    expect(() => buildFocusTraversal(snapshot)).toThrow(RangeError);
  });

  it('measures a one-time 10,000-node build separately from directional steps', () => {
    const snapshot = packScene(buildFlatScene({ nodeCount: 10_000, origin }));
    const start = performance.now();
    const table = buildFocusTraversal(snapshot);
    const buildMs = performance.now() - start;
    const steps: number[] = [];
    let current: string | null = 'node-4040';
    for (let i = 0; i < 250; i++) {
      const step = performance.now();
      current = table.byDirection(current, i % 2 === 0 ? 'ArrowRight' : 'ArrowLeft', plan);
      steps.push(performance.now() - step);
    }
    expect(current).toBe('node-4040');
    const p95 = steps.sort((a, b) => a - b)[Math.ceil(steps.length * 0.95) - 1]!;
    console.info(
      `Focus traversal (10,000 nodes): build ${buildMs.toFixed(2)} ms, direction p95 ${p95.toFixed(3)} ms`,
    );
  });
});
