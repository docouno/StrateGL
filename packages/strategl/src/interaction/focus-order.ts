import { check } from '../guards.js';
import { isResident, type SnapshotTargets } from './target-index.js';

export interface FocusChange {
  readonly entry: number;
  readonly u: number;
  readonly v: number;
}

export interface FocusOrder {
  position(this: void, entry: number): number;
  at(position: number): number;
  move(changes: readonly FocusChange[]): void;
}

/**
 * Preorder entries keep their identity throughout a placement installation.
 * The only permutations are within a container's run of unit objects. Larger
 * objects occupy shelves above that run, and child containers follow it.
 *
 * One AVL tree per run maps entries to positions and back without renumbering
 * siblings. Its node indices are the initial preorder entries (zero is always
 * a container, so it doubles as the null link). Empty slots need no storage.
 */
export function createFocusOrder(
  index: SnapshotTargets,
  orderBySlot: Uint32Array,
  centers: Float64Array,
  parentEntry: (entry: number) => number,
): FocusOrder {
  const count = orderBySlot.length;
  const left = new Uint32Array(count);
  const right = new Uint32Array(count);
  const size = new Uint32Array(count);
  const height = new Uint8Array(count);
  const runs = new Map<number, { first: number; root: number }>();

  check(isResident(index.snapshot), 'Expected a resident grid');
  for (const leaf of index.snapshot.leaves) {
    const units = leaf.grid?.occupied ?? 0;
    if (units > 1) {
      const owner = index.slots.get(leaf.logicalContainerId)!;
      const parent = orderBySlot[owner]!;
      const end = parent + 1 + index.fragmentEntityCounts[index.primaryFragments[owner]!]!;
      runs.set(parent, { first: end - units, root: build(end - units, end) });
    }
  }

  function build(start: number, end: number): number {
    if (start === end) {
      return 0;
    }
    const root = Math.floor((start + end) / 2);
    left[root] = build(start, root);
    right[root] = build(root + 1, end);
    return update(root);
  }

  function update(root: number): number {
    const a = left[root]!;
    const b = right[root]!;
    size[root] = 1 + size[a]! + size[b]!;
    height[root] = 1 + Math.max(height[a]!, height[b]!);
    return root;
  }

  function rotate(root: number, up: Uint32Array, down: Uint32Array): number {
    const next = up[root]!;
    up[root] = down[next]!;
    down[next] = update(root);
    return update(next);
  }

  function balance(root: number): number {
    const a = left[root]!;
    const b = right[root]!;
    if (height[a]! > height[b]! + 1) {
      if (height[right[a]!]! > height[left[a]!]!) {
        left[root] = rotate(a, right, left);
      }
      return rotate(root, left, right);
    }
    if (height[b]! > height[a]! + 1) {
      if (height[left[b]!]! > height[right[b]!]!) {
        right[root] = rotate(b, left, right);
      }
      return rotate(root, right, left);
    }
    return update(root);
  }

  // Distinct unit slots are two world units apart. Their centers have the
  // same (v, u) order as their lower corners, with no possible ID ties.
  function before(a: number, b: number): boolean {
    const v = centers[3 * a + 1]!;
    const otherV = centers[3 * b + 1]!;
    return v === otherV ? centers[3 * a]! < centers[3 * b]! : v < otherV;
  }

  function insert(root: number, entry: number): number {
    if (!root) {
      return update(entry);
    }
    const branch = before(entry, root) ? left : right;
    branch[root] = insert(branch[root]!, entry);
    return balance(root);
  }

  function remove(root: number, entry: number): number {
    if (root !== entry) {
      const branch = before(entry, root) ? left : right;
      branch[root] = remove(branch[root]!, entry);
      return balance(root);
    }
    const a = left[root]!;
    const b = right[root]!;
    left[root] = 0;
    right[root] = 0;
    if (!a || !b) {
      return a || b;
    }
    let next = b;
    while (left[next]) {
      next = left[next]!;
    }
    right[next] = remove(b, next);
    left[next] = a;
    return balance(next);
  }

  function position(entry: number): number {
    if (!size[entry]) {
      return entry;
    }
    let { first, root } = runs.get(parentEntry(entry))!;
    while (root !== entry) {
      if (before(entry, root)) {
        root = left[root]!;
      } else {
        first += size[left[root]!]! + 1;
        root = right[root]!;
      }
    }
    return first + size[left[root]!]!;
  }

  function at(position: number): number {
    if (!size[position]) {
      return position;
    }
    let { first, root } = runs.get(parentEntry(position))!;
    for (;;) {
      const current = first + size[left[root]!]!;
      if (position === current) {
        return root;
      }
      if (position < current) {
        root = left[root]!;
      } else {
        first = current + 1;
        root = right[root]!;
      }
    }
  }

  function move(changes: readonly FocusChange[]): void {
    // All participants share one run. Remove both old keys before assigning
    // either new center so the comparator never sees equal occupied slots.
    const first = changes[0]!.entry;
    const run = size[first] ? runs.get(parentEntry(first)) : undefined;
    if (run) {
      for (const { entry } of changes) {
        run.root = remove(run.root, entry);
      }
    }
    for (const { entry, u, v } of changes) {
      centers[3 * entry] = u;
      centers[3 * entry + 1] = v;
      if (run) {
        run.root = insert(run.root, entry);
      }
    }
  }

  return { position, at, move };
}
