import type { TargetIndex } from '../interaction/target-index.js';
import { HIDDEN, OPEN, SUMMARY } from '../layout/detail.js';
import type { SummaryTree } from '../layout/summary.js';
import type { CameraView } from '../viewport/camera.js';
import { partVisible, visibleExtent, type Selection } from './selector.js';
import { intersects } from './visibility.js';

const DURATION = 180;

export type Cut = Pick<Selection, 'level' | 'active' | 'requiredInstances'>;

function same(a: Cut, b: Cut): boolean {
  if (a.active.length !== b.active.length) {
    return false;
  }
  for (const i of a.active) {
    if (a.level[i] !== b.level[i]) {
      return false;
    }
  }
  return true;
}

interface CutBuffer extends Cut {
  active: number[];
}

function buffer(size: number): CutBuffer {
  return { level: new Uint8Array(size), active: [], requiredInstances: null };
}

// Walk in preorder. Closed and offscreen subtrees take one step. A newly
// visible child follows the selector, or gets a summary under a closed goal.
function refresh(
  index: TargetIndex,
  model: SummaryTree,
  camera: CameraView,
  old: Cut,
  goal: Cut,
  out: CutBuffer,
): Cut {
  // A matching goal is already clipped and priced for the current viewport.
  if (same(old, goal)) {
    return goal;
  }
  const { regions, root } = model;
  const { level, active } = out;
  for (const i of active) {
    level[i] = HIDDEN;
  }
  active.length = 0;
  for (let i = root; i < regions[root]!.end;) {
    const part = regions[i]!;
    const desired = goal.level[i]!;
    let state = old.level[i] || desired || SUMMARY;
    // The selector already proved visibility for every part in its cut.
    // For an open primary the footprint can outlive its last visible child.
    if (!desired && !intersects(camera, part.bounds)) {
      i = part.end;
      continue;
    }
    const primary = part.kind === 'primary';
    if (
      primary &&
      state !== SUMMARY &&
      desired <= SUMMARY &&
      !visibleExtent(index, regions, i, camera)
    ) {
      state = SUMMARY;
    } else if (!primary && !desired && !partVisible(index, regions, i, camera)) {
      i = part.end;
      continue;
    }
    level[i] = state;
    active.push(i);
    i = state === OPEN ? i + 1 : part.end;
  }
  return same(out, goal) ? goal : out;
}

interface Pair {
  left: CutBuffer;
  right: CutBuffer;
  a: Cut;
  b: Cut;
  at: number;
  elapsed: number;
  forward: boolean;
  weightB: number;
  active: 'a' | 'b';
}

function pair(size: number): Pair {
  const left = buffer(size);
  const right = buffer(size);
  return {
    left,
    right,
    a: left,
    b: right,
    at: 0,
    elapsed: 0,
    forward: true,
    weightB: 0,
    active: 'a',
  };
}

interface DetailTransition {
  readonly running: boolean;
  prepare(camera: CameraView, goal: Cut, now: number, reduced: boolean): Pair | undefined;
  commit(goal: Cut, step: Pair | undefined): void;
  reset(): void;
}

/** Only the last submitted pair advances time. The selector owns the goal
 * until the next successful draw, including while a third cut is pending. */
export function createDetailTransition(index: TargetIndex, model: SummaryTree): DetailTransition {
  let buffers: [Pair, Pair] | undefined;
  let shown: Pair | undefined;
  let settled: Cut | undefined;

  function prepare(camera: CameraView, goal: Cut, now: number, reduced: boolean): Pair | undefined {
    if (
      reduced ||
      !goal.active.length ||
      (!shown && (!settled?.active.length || same(settled, goal)))
    ) {
      return;
    }
    buffers ??= [pair(model.regions.length), pair(model.regions.length)];
    const step = shown === buffers[0] ? buffers[1] : buffers[0];
    let a = refresh(index, model, camera, shown?.a ?? settled!, goal, step.left);
    let b = shown ? refresh(index, model, camera, shown.b, goal, step.right) : goal;
    let elapsed = 0;
    let weight = 0;
    let forward = true;
    let active: Pair['active'] = 'a';
    if (shown && !same(a, b) && (shown.elapsed > 0 || b === goal)) {
      active = shown.active;
      // A third destination first finishes the dominant side. A reversal
      // starts at the displayed weight, even after a long delivery delay.
      forward = b === goal || (a !== goal && active === 'b');
      const delta = forward === shown.forward ? Math.max(0, now - shown.at) : 0;
      elapsed = shown.elapsed + (forward ? delta : -delta);
      weight = Math.fround(elapsed / DURATION);
      if (forward ? weight >= 1 : weight <= 0) {
        a = forward ? b : a;
        b = goal;
        elapsed = Math.max(0, forward ? elapsed - DURATION : -elapsed);
        weight = Math.fround(elapsed / DURATION);
        active = 'a';
        forward = true;
      }
    } else {
      b = goal;
    }
    if (a === b || weight >= 1) {
      return;
    }
    step.a = a;
    step.b = b;
    step.at = now;
    step.forward = forward;
    step.elapsed = elapsed;
    // Use the same rounded weight for display and CPU hit decisions.
    step.weightB = weight;
    step.active = weight === 0.5 ? active : weight < 0.5 ? 'a' : 'b';
    return step;
  }

  return {
    prepare,
    get running() {
      // A committed pair at weight zero has started but still draws one view.
      return shown !== undefined;
    },
    commit(goal: Cut, step: Pair | undefined) {
      settled = goal;
      shown = step;
    },
    reset() {
      settled = shown = undefined;
    },
  };
}
