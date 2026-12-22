import type { Bounds, Engine } from 'strategl';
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
  // Include the overview shortcut and, on narrow screens, the separate
  // row for a selected address. Keep the sheet centered when it fits.
  const top = host.clientWidth <= 800 ? 144 : 110;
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

export function readPlan(engine: Engine, host: HTMLElement, plan: Plan, id?: string) {
  const { interaction } = engine;
  const { diagram } = plan;
  const root = interaction.getTarget(diagram.containerId)!.bounds;
  const zoom = diagramReadingZoom;
  let bounds = root;
  if (
    id ||
    (root.maxU - root.minU) * zoom > host.clientWidth ||
    (root.maxV - root.minV) * zoom > host.clientHeight - 2 * 56
  ) {
    const focus = interaction.focusedId;
    const step =
      diagram.steps.find((s) => s.id === (id ?? focus)) ??
      diagram.steps.find((s) => interaction.selection.includes(s.id)) ??
      (plan.preset === 'drakon' ? plan.algorithm.branches[0]! : diagram.steps[0]!);
    bounds = interaction.getTarget(step.id)!.bounds;
  }
  engine.flyTo(
    { centerU: (bounds.minU + bounds.maxU) / 2, centerV: (bounds.minV + bounds.maxV) / 2, zoom },
    0,
  );
  return (bounds.maxU - bounds.minU) * zoom;
}

// Keyboard traversal includes the whole sheet. Check the focus outline
// against the viewport and overlays only when moving to a different step.
export function stepVisible(engine: Engine, host: HTMLElement, bounds: Bounds) {
  const { minU, minV, maxU, maxV } = bounds;
  const a = engine.project(minU, minV, 0, { x: 0, y: 0 });
  const b = engine.project(maxU, maxV, 0, { x: 0, y: 0 });
  const pad = 4;
  if (a.x < pad || a.y < pad || b.x > host.clientWidth - pad || b.y > host.clientHeight - pad) {
    return false;
  }
  const overlays = host.parentElement?.querySelectorAll(
    '.panel, .brand, .follow-address button, .plan-overview, .perf-hud',
  );
  for (const node of overlays ?? []) {
    const rect = node.getBoundingClientRect();
    if (
      a.x < rect.right + pad &&
      b.x > rect.left - pad &&
      a.y < rect.bottom + pad &&
      b.y > rect.top - pad
    ) {
      return false;
    }
  }
  return true;
}
