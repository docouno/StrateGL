import type { Page } from '@playwright/test';
import type {
  BackgroundClickEvent,
  FocusAnnouncementEvent,
  FocusChangeEvent,
  FocusTargetInfo,
  HoverChangeEvent,
  LayoutGraph,
  SceneSnapshot,
  ScreenPoint,
  SelectionChangeEvent,
  ViewMode,
} from 'strategl';
import { summaryGraph } from './summary-graph.js';
import { rendered, runtimePage, startFrames } from './runtime-fixture.js';

interface SummaryOptions {
  manual?: boolean;
  mode?: ViewMode;
  maxInstances?: number;
  fullWindow?: boolean;
  pitch?: number;
  center?: string;
  controlled?: boolean;
  format?: boolean;
  graph?: LayoutGraph;
}

interface SummaryLab {
  readonly scene: SceneSnapshot;
  readonly events: {
    selection: SelectionChangeEvent[];
    focus: FocusChangeEvent[];
    hover: HoverChangeEvent[];
    background: BackgroundClickEvent[];
    descriptions: FocusTargetInfo[];
    announcements: FocusAnnouncementEvent[];
  };
  point(this: void, id: string, z?: number): ScreenPoint;
  pose(this: void, pitch: number, center?: string): void;
  observe?: (id: number) => void;
  observeFocus?: (event: FocusChangeEvent) => void;
}

declare global {
  interface Window {
    summaryLab: SummaryLab;
  }
}

export async function summaryPage(page: Page, options: SummaryOptions = {}): Promise<void> {
  await runtimePage(page, options);
  await page.evaluate(
    ({
      manual,
      mode = 'plan',
      pitch = 0.5,
      maxInstances = 48_000,
      center,
      graph,
      controlled,
      format,
      fullWindow,
    }) => {
      const { layout, mount, host } = window.runtimeLab;
      if (fullWindow) {
        host.style.width = '100vw';
        host.style.height = '100vh';
      }
      const scene = layout.packScene(layout.layoutGraph(graph).scene);
      const events: SummaryLab['events'] = {
        selection: [],
        focus: [],
        hover: [],
        background: [],
        descriptions: [],
        announcements: [],
      };
      function label(target: FocusTargetInfo): string {
        return target.kind === 'container'
          ? target.id + ' children ' + target.childCount
          : target.id + ' in ' + target.containerId;
      }
      const engine = mount({
        scene,
        lod: { maxInstances },
        viewMode: mode,
        reducedMotion: !manual,
        interaction: {
          ...(controlled && { selection: [], hover: null }),
          onSelectionChange: (event) => events.selection.push(event),
          onFocusChange: (event) => {
            events.focus.push(event);
            window.summaryLab.observeFocus?.(event);
          },
          onHoverChange: (event) => events.hover.push(event),
          onBackgroundClick: (event) => events.background.push(event),
        },
        accessibility: format
          ? {
              describeTarget(target) {
                events.descriptions.push(target);
                return label(target);
              },
              formatAnnouncement(event) {
                events.announcements.push(event);
                return 'target' in event ? label(event.target) : event.type;
              },
            }
          : {},
        onFrame: (id) => window.summaryLab.observe?.(id),
      });
      function centerOf(id: string) {
        const { minU, maxU, minV, maxV } = engine.interaction.getTarget(id)!.bounds;
        return { centerU: (minU + maxU) / 2, centerV: (minV + maxV) / 2 };
      }
      window.summaryLab = {
        scene,
        events,
        point(id, z = 0) {
          const { centerU, centerV } = centerOf(id);
          return engine.project(centerU, centerV, z, { x: 0, y: 0 });
        },
        pose(step, id = 'R') {
          const zoom = mode === 'plan' ? step : (2 * step) / Math.sqrt(1.25);
          engine.flyTo({ ...centerOf(id), zoom }, 0);
        },
      };
      window.summaryLab.pose(pitch, center);
    },
    { ...options, graph: options.graph ?? summaryGraph() },
  );
  await (options.manual ? startFrames(page) : rendered(page));
}

export async function showPitch(page: Page, pitch: number, center = 'R'): Promise<void> {
  const prior = await page.evaluate(
    ({ pitch, center }) => {
      const { frameId } = window.runtimeLab.engine.getStats();
      window.summaryLab.pose(pitch, center);
      return frameId;
    },
    { pitch, center },
  );
  await rendered(page, prior);
}
