import type { Engine, InteractionTarget, RenderBackendState } from 'strategl';
import { diagramReadingZoom } from 'strategl/layout';
import type { DrakonPlan, Trace } from './drakon/review.js';
import type { MermaidPlan } from './mermaid-plan.js';
import type { RoutedPlan } from './routed-plan.js';

export type Plan = RoutedPlan | MermaidPlan | DrakonPlan;

interface View {
  kind: 'diagram';
  shown: boolean;
  overview: boolean;
  error: string | null;
}

export type ForkView = View & {
  plan: RoutedPlan | MermaidPlan;
  branch: 0 | 1 | null;
  draft: string | null;
  editError: string | null;
};
export type ReviewView = View & { plan: DrakonPlan; trace: Trace | null; address: string | null };
export type PlanState = ForkView | ReviewView;

export function planStatus(
  { plan, draft, editError, shown }: ForkView,
  backend: RenderBackendState,
) {
  const change = draft === null ? '' : editError ? 'Draft rejected. ' : 'Unapplied draft. ';
  const id = 'revision ' + plan.revision;
  if (backend !== 'ready') {
    return change + 'Image unavailable for ' + id + '.';
  }
  return change + (shown ? 'Showing ' + id + '.' : 'Installed ' + id + '. Waiting for a frame.');
}

// Each installation has its own container, even if the step IDs are identical.
export function hasPlan(engine: Engine, { diagram }: Plan) {
  const { interaction } = engine;
  const target = interaction.getTarget(diagram.containerId);
  return (
    !interaction.installation &&
    !engine.placement &&
    target?.storage === 'snapshot' &&
    target.kind === 'container'
  );
}

// Try the space below the shortcuts and the space alongside them.
// A short window can still show the full sheet between the corner controls.
export function fitPlan(engine: Engine, host: HTMLElement, plan: Plan, readingAnchor?: string) {
  const b = engine.interaction.getTarget(plan.diagram.containerId)!.bounds;
  const panel = host.parentElement?.querySelector('.panel.open')?.getBoundingClientRect();
  const besideDrawer = panel && panel.left >= 480;
  const width = besideDrawer ? panel.left : host.clientWidth;
  const height = host.clientHeight;
  const spanU = b.maxU - b.minU;
  const spanV = b.maxV - b.minV;
  let zoom = 0;
  let x = 0;
  let y = 0;
  function fit(left: number, top: number, right: number, bottom: number) {
    const scale = Math.min(
      diagramReadingZoom,
      Math.max(1, width - left - right) / spanU,
      Math.max(1, height - top - bottom) / spanV,
    );
    if (scale > zoom) {
      zoom = scale;
      // Keep the sheet centered unless the larger top or left margin needs room.
      x = Math.max(left, (width - spanU * zoom) / 2);
      y = Math.max(top, (height - spanV * zoom) / 2);
    }
  }
  fit(16, 110, 16, 64); // Below Follow and Overview, above the HUD.
  fit(216, 64, 16, 16); // Right of those controls, below the toolbar.
  fit(216, 16, besideDrawer ? 16 : 176, 16); // Beside the toolbar or the open drawer.
  if (readingAnchor && zoom < diagramReadingZoom) {
    return readPlan(engine, host, plan, readingAnchor);
  }
  engine.flyTo(
    {
      centerU: b.minU + (host.clientWidth / 2 - x) / zoom,
      centerV: b.minV + (height / 2 - y) / zoom,
      zoom,
    },
    0,
  );
  return x + spanU * zoom;
}

// Allow for the focus outline on both explicit and keyboard moves.
const focusPad = 4;

// At reading size a 48 × 24 CSS pixel box covers either short caption.
function readingArea(plan: Plan, { id, bounds }: InteractionTarget) {
  if (plan.preset !== 'drakon' || !plan.algorithm.questions.has(id)) {
    return bounds;
  }
  let { minU, maxU, minV, maxV } = bounds;
  for (const { source, exit } of plan.diagram.connections) {
    if (exit && source.entityId === id) {
      minU = Math.min(minU, exit.u - 0.5);
      maxU = Math.max(maxU, exit.u + 0.5);
      minV = Math.min(minV, exit.v - 0.25);
      maxV = Math.max(maxV, exit.v + 0.25);
    }
  }
  return { minU, maxU, minV, maxV };
}

export function readPlan(engine: Engine, host: HTMLElement, plan: Plan, id?: string) {
  const { interaction } = engine;
  const { diagram } = plan;
  let target = interaction.getTarget(diagram.containerId)!;
  const root = target.bounds;
  const zoom = diagramReadingZoom;
  // Keep the entire fork in view when it fits. A numbered visit on a
  // silhouette goes straight to the requested step, even on a large display.
  const tolerance = 1e-9;
  const margin = 56;
  if (
    (id && plan.preset === 'drakon') ||
    (root.maxU - root.minU) * zoom > host.clientWidth + tolerance ||
    (root.maxV - root.minV) * zoom > host.clientHeight - 2 * margin + tolerance
  ) {
    const focus = interaction.focusedId;
    const step =
      diagram.steps.find((s) => s.id === (id ?? focus)) ??
      diagram.steps.find((s) => interaction.selection.includes(s.id)) ??
      (plan.preset === 'drakon' ? plan.algorithm.branches[0]! : diagram.steps[0]!);
    target = interaction.getTarget(step.id)!;
  }
  const { minU, minV, maxU, maxV } = target.bounds;
  const centerU = (minU + maxU) / 2;
  const area = readingArea(plan, target);
  // Lift a question just enough to see the downward answer. If the
  // combined area is taller than the viewport, center the whole area.
  const halfHeight = Math.max(host.clientHeight / zoom, area.maxV - area.minV) / 2;
  const centerV = Math.max((minV + maxV) / 2, area.maxV - halfHeight);
  engine.flyTo({ centerU, centerV, zoom }, 0);
  return host.clientWidth / 2 + (area.maxU - centerU) * zoom + focusPad;
}

// Keyboard traversal includes the whole sheet. Check the focus outline
// against the viewport and overlays only when moving to a different step.
export function stepVisible(
  engine: Engine,
  host: HTMLElement,
  plan: Plan,
  target: InteractionTarget,
) {
  const { minU, minV, maxU, maxV } = readingArea(plan, target);
  const a = engine.project(minU, minV, 0, { x: 0, y: 0 });
  const b = engine.project(maxU, maxV, 0, { x: 0, y: 0 });
  if (
    a.x < focusPad ||
    a.y < focusPad ||
    b.x > host.clientWidth - focusPad ||
    b.y > host.clientHeight - focusPad
  ) {
    return false;
  }
  const overlays = host.parentElement?.querySelectorAll(
    '.panel, .brand, .plan-overview, .perf-hud',
  );
  for (const node of overlays ?? []) {
    const rect = node.getBoundingClientRect();
    if (
      a.x < rect.right + focusPad &&
      b.x > rect.left - focusPad &&
      a.y < rect.bottom + focusPad &&
      b.y > rect.top - focusPad
    ) {
      return false;
    }
  }
  return true;
}
