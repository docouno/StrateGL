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
  editError: string | null;
  notificationError: string | null;
}

export function planStatus(
  { plan, draft, editError, shown }: PlanState,
  backend: RenderBackendState,
) {
  const change = draft === null ? '' : editError ? 'Draft rejected. ' : 'Unapplied draft. ';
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
  const { interaction } = engine;
  const target = interaction.getTarget(id);
  if (interaction.installation || target?.storage !== 'snapshot') {
    return false;
  }
  return plan.preset === 'mermaid-flowchart'
    ? target.kind === 'container'
    : target.kind === 'node' && target.containerId === plan.diagram.containerId;
}

export function readPlan(engine: Engine, host: HTMLElement, { diagram }: Plan, id?: string) {
  const { interaction } = engine;
  // History can request a reset while setScene is publishing another sheet.
  const root = interaction.getTarget(diagram.containerId)?.bounds;
  if (!root) {
    return;
  }
  const zoom = diagramReadingZoom;
  let bounds = root;
  // A fractional label bound can put an exact fit just over an integer CSS pixel.
  const tolerance = 1e-9;
  if (
    (root.maxU - root.minU) * zoom > host.clientWidth + tolerance ||
    // Keep the centered sheet clear of the top bar and bottom HUD.
    (root.maxV - root.minV) * zoom > host.clientHeight - 2 * 56 + tolerance
  ) {
    const focus = interaction.focusedId;
    const step =
      diagram.steps.find((s) => s.id === (id ?? focus)) ??
      diagram.steps.find((s) => interaction.selection.includes(s.id)) ??
      diagram.steps[0]!;
    const target = interaction.getTarget(step.id);
    if (!target) {
      return;
    }
    bounds = target.bounds;
  }
  engine.flyTo(
    { centerU: (bounds.minU + bounds.maxU) / 2, centerV: (bounds.minV + bounds.maxV) / 2, zoom },
    0,
  );
  return (bounds.maxU - bounds.minU) * zoom;
}
