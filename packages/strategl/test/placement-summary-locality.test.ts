import { expect, it, vi } from 'vitest';
import { layoutGraph, packScene } from '../src/layout.js';
import { SPATIAL_NODE_SIZE } from '../src/layout/packed-tree.js';
import type { PlacementDraft, PlacementReason } from '../src/layout/placement.js';
import * as fields from '../src/layout/summary-field.js';
import { MAX_ROWS } from '../src/layout/summary-partition.js';
import * as tree from '../src/layout/summary-tree.js';
import type { SummaryModel, SummaryMove } from '../src/layout/summary.js';
import { prepareScene } from '../src/runtime/scene.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { watchSummaryPages } from './placement-overview-probe.js';

function setup(count: number) {
  const layout = layoutGraph(
    {
      containers: [{ id: 'R', parentId: null }],
      nodes: Array.from({ length: count }, (_, i) => ({ id: 'n' + i, containerId: 'R' })),
      landmarks: [],
      edges: [],
    },
    { minFreeSlots: 512 },
  );
  // Only three IDs occupy the two edited chunks at every size.
  const { columns } = layout.leaves[0]!.grid!;
  const placements = layout.scene.placements.map((row, i) => {
    if (i < 3) {
      return { ...row, u: [1, 3, 19][i]!, v: 1 };
    }
    const offset = i - 3;
    return { ...row, u: 1 + 2 * (offset % columns), v: 17 + 2 * Math.floor(offset / columns) };
  });
  const scene = packScene({ ...layout, scene: { ...layout.scene, placements } });
  return prepareScene(scene, compileWorldPack(Prisms), 'test', {
    placement: { baseKey: 'fixture', canMove: () => true },
    lod: { maxInstances: 32_000 },
  });
}

function track(model: SummaryModel) {
  const read = new Set<number>();
  const before = model.regions.map(({ cells }) => cells);
  for (const [i, region] of model.regions.entries()) {
    Object.defineProperty(model.regions, i, {
      get() {
        read.add(i);
        return region;
      },
    });
  }
  let lookups = 0;
  let writes = 0;
  let levels = 0;
  function guarded<V>(source: Map<number, V>) {
    return new Proxy(source, {
      get(target, key) {
        if (key === 'get' || key === 'has') {
          return (i: number) => {
            lookups++;
            return target[key](i);
          };
        }
        if (key === 'set' || key === 'delete') {
          return (i: number, value: V) => {
            writes++;
            return key === 'set' ? target.set(i, value) : target.delete(i);
          };
        }
        throw new Error('Unbounded far grid traversal');
      },
    });
  }
  // The actual reduction must use addressed reads, even if a full scan would
  // happen to produce the same number of changed cells.
  expect(() => [...guarded(new Map([[0, 0]]))]).toThrow('Unbounded far grid traversal');
  const original = fields.editFieldGrid;
  vi.spyOn(fields, 'editFieldGrid').mockImplementation((grid, ...args) => {
    levels += grid.levels.length;
    const wrapped = {
      ...grid,
      members: guarded(grid.members),
      levels: grid.levels.map(guarded),
    };
    const edit = original(wrapped, ...args);
    return { ...edit, grid: { ...grid, cells: edit.grid.cells } };
  });
  const buildTree = vi.spyOn(tree, 'buildSummaryTreeSteps');
  const buildGrid = vi.spyOn(fields, 'buildFieldGrid');
  const moves = vi.spyOn(model, 'prepareMove');
  return {
    reset() {
      read.clear();
      lookups = writes = levels = 0;
    },
    verify() {
      const move = moves.mock.results.at(-1)!.value as SummaryMove;
      const touched = move.regions.size;
      expect(buildTree).not.toHaveBeenCalled();
      expect(buildGrid).not.toHaveBeenCalled();
      // Binary partitions visit a terminal path and at most one sibling per level.
      expect(read.size).toBeLessThanOrEqual(2 * touched);
      expect(lookups).toBeLessThanOrEqual(2 * levels * (SPATIAL_NODE_SIZE + 1));
      expect(writes).toBeLessThanOrEqual(4 * levels);
      expect(move.visited).toBeLessThanOrEqual(
        3 * MAX_ROWS * touched + 2 * SPATIAL_NODE_SIZE * levels,
      );
      let changedCells = 0;
      for (const [i, region] of move.regions) {
        const prior = new Set(before[i]);
        changedCells += region.cells.filter((cell) => !prior.has(cell)).length;
        before[i] = region.cells;
      }
      // The leader keeps its ID. Only the two supports can have changed.
      expect(changedCells).toBeGreaterThan(0);
      expect(changedCells).toBeLessThanOrEqual(2 * touched);
      return move;
    },
    checkTraversal() {
      model.regions.slice();
      expect(read.size).toBe(model.regions.length);
    },
  };
}

it.each([100, 10_000, 100_000])(
  'keeps moves, swaps and undos local in the adaptive hierarchy of %i nodes',
  { timeout: 40_000 },
  (count) => {
    const binding = setup(count);
    const placement = binding.placement!;
    const model = binding.overview!.model;
    const pages = watchSummaryPages(binding);
    const reads = track(model);
    function apply(draft: PlacementDraft | PlacementReason) {
      if (typeof draft === 'string') {
        throw new Error(draft);
      }
      reads.reset();
      binding.prepareMove(draft).commit(pages);
      draft.commit();
      const change = reads.verify();
      expect(change.regions.size).toBeLessThanOrEqual(
        2 * Math.ceil(Math.log2(model.regions.length)) + 1,
      );
      const { sections, installed, released } = pages.verify(change);
      // The peak and at most two changed blocks in both projections.
      expect(installed).toBeLessThanOrEqual(6 * sections);
      expect(released).toBe(installed);
      return draft.transaction;
    }
    for (const localU of [5, 17]) {
      const transaction = apply(
        placement.move('n0', { explicitContainerId: 'R', localU, localV: 1 }),
      );
      apply(placement.undo(transaction));
    }
    for (const other of ['n1', 'n2']) {
      const pair = apply(placement.swap('n0', other, placement.revision));
      apply(placement.undo(pair));
    }
    reads.checkTraversal();
  },
);
