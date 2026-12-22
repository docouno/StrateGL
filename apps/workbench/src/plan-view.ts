import type { Engine, InteractionTarget } from 'strategl';
import { diagramReadingZoom } from 'strategl/layout';
import type { RoutedPlan } from './routed-plan.js';
import type { DrakonPlan, Trace } from './drakon/review.js';

export type Plan = RoutedPlan | DrakonPlan;

interface View {
  kind: 'diagram';
  overview: boolean;
  error: string | null;
}

export type ForkView = View & { plan: RoutedPlan; branch: 0 | 1 | null };
export type ReviewView = View & { plan: DrakonPlan; trace: Trace | null };
export type PlanState = ForkView | ReviewView;

// Leave room for the visible drawer on desktop, the top controls and the HUD.
// On narrow screens the drawer covers the surface until the reader closes it.
export function fitPlan(engine: Engine, host: HTMLElement, plan: Plan, readingAnchor?: string) {
  const b = engine.interaction.getTarget(plan.diagram.containerId)!.bounds;
  const panel = host.parentElement?.querySelector('.panel.open')?.getBoundingClientRect();
  const reserved = panel && panel.left >= 480 ? host.clientWidth - panel.left : 0;
  // The Follow command shares the header. Leave room for Overview below it.
  const top = 110;
  const bottom = 64;
  const height = b.maxV - b.minV;
  const zoom = Math.min(
    diagramReadingZoom,
    Math.max(1, host.clientWidth - reserved - 32) / (b.maxU - b.minU),
    Math.max(1, host.clientHeight - top - bottom) / height,
  );
  if (readingAnchor && zoom < diagramReadingZoom) {
    return readPlan(engine, host, plan, readingAnchor);
  }
  const offset = Math.max(0, top - (host.clientHeight - height * zoom) / 2);
  engine.flyTo(
    {
      centerU: (b.minU + b.maxU + reserved / zoom) / 2,
      centerV: (b.minV + b.maxV) / 2 - offset / zoom,
      zoom,
    },
    0,
  );
  // The drawer check is relative to the center of the whole viewport.
  return Math.max(1, (b.maxU - b.minU) * zoom - reserved);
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
  // At reading size only the header remains above the sheet.
  const margin = 56;
  if (
    id ||
    (root.maxU - root.minU) * zoom > host.clientWidth ||
    (root.maxV - root.minV) * zoom > host.clientHeight - 2 * margin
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
  const right = (area.maxU - centerU) * zoom;
  return 2 * (right + focusPad);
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
