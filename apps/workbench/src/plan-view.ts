import type { Engine, FocusTargetInfo } from 'strategl';
import { diagramReadingZoom } from 'strategl/layout';
import { fork, type Revision, type RoutedPlan } from './routed-plan.js';

export interface PlanState {
  kind: 'diagram';
  plan: RoutedPlan;
  branch: 0 | 1 | null;
  overview: boolean;
  error: string | null;
}

// setScene can notify listeners before returning, even when a listener
// throws. The installed targets identify which names and paths are live.
export function installedRevision(engine: Engine): Revision | null {
  const skip = engine.interaction.getTarget('skip');
  const hold = engine.interaction.getTarget('hold');
  if (skip && !hold) {
    return 'A';
  }
  if (hold && !skip) {
    return 'B';
  }
  return null;
}

const names = { A: fork('A').titles, B: fork('B').titles };

export function describePlanTarget(engine: Engine, target: FocusTargetInfo): string {
  if (target.kind === 'container' && target.id === 'review') {
    return 'Routed plan';
  }
  if (target.kind !== 'node' || target.containerId !== 'review') {
    return '';
  }
  const revision = installedRevision(engine);
  return revision ? (names[revision][target.id] ?? '') : '';
}

export function readPlan(engine: Engine, host: HTMLElement, { diagram }: RoutedPlan, id?: string) {
  const { interaction } = engine;
  const root = interaction.getTarget(diagram.containerId)!.bounds;
  const zoom = diagramReadingZoom;
  let bounds = root;
  if (
    id ||
    (root.maxU - root.minU) * zoom > host.clientWidth ||
    (root.maxV - root.minV) * zoom > host.clientHeight
  ) {
    const focus = interaction.focusedId;
    const step =
      diagram.steps.find((s) => s.id === (id ?? focus)) ??
      diagram.steps.find((s) => interaction.selection.includes(s.id)) ??
      diagram.steps[0]!;
    bounds = interaction.getTarget(step.id)!.bounds;
  }
  engine.flyTo(
    { centerU: (bounds.minU + bounds.maxU) / 2, centerV: (bounds.minV + bounds.maxV) / 2, zoom },
    0,
  );
  return (bounds.maxU - bounds.minU) * zoom;
}
