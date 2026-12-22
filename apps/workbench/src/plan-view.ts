import type { Engine, RenderBackendState } from 'strategl';
import { diagramReadingZoom } from 'strategl/layout';
import type { MermaidPlan } from './mermaid-plan.js';
import type { RoutedPlan } from './routed-plan.js';

export type Plan = RoutedPlan | MermaidPlan;

export interface PlanState {
  kind: 'diagram';
  plan: Plan;
  shown: boolean;
  draft: string | null;
  branch: 0 | 1 | null;
  overview: boolean;
  error: string | null;
}

export function planStatus({ plan, draft, error, shown }: PlanState, backend: RenderBackendState) {
  const change = draft === null ? '' : error ? 'Draft rejected. ' : 'Unapplied draft. ';
  const id = 'revision ' + plan.revision;
  if (backend !== 'ready') {
    return change + 'Image unavailable for ' + id + '.';
  }
  return change + (shown ? 'Showing ' + id + '.' : 'Installed ' + id + '. Waiting for a frame.');
}

// A listener can throw after publication. Only the live targets identify
// the installed document, even when an edit preserved every step ID.
export function hasPlan(engine: Engine, plan: Plan) {
  const id = plan.preset === 'mermaid-flowchart' ? plan.diagram.containerId : plan.branches[1].step;
  return engine.interaction.getTarget(id) !== null;
}

export function readPlan(engine: Engine, host: HTMLElement, { diagram }: Plan, id?: string) {
  const { interaction } = engine;
  const root = interaction.getTarget(diagram.containerId)!.bounds;
  const zoom = diagramReadingZoom;
  let bounds = root;
  if (
    id ||
    (root.maxU - root.minU) * zoom > host.clientWidth ||
    // Keep the centered sheet clear of the top bar and bottom HUD.
    (root.maxV - root.minV) * zoom > host.clientHeight - 2 * 56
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
