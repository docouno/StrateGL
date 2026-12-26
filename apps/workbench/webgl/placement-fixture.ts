import { expect, type Page } from '@playwright/test';
import type {
  HoverChangeEvent,
  PlacementChange,
  PlacementOptions,
  PlacementPreview,
  ScreenPoint,
  SelectionChangeEvent,
  ViewMode,
} from 'strategl';
import type { GraphLayout, NodeSlot, SceneSnapshot } from 'strategl/layout';
import { runtimePage, startFrames } from './runtime-fixture.js';

interface PlacementLab {
  readonly graph: GraphLayout;
  readonly scene: SceneSnapshot;
  readonly options: PlacementOptions;
  readonly changes: PlacementChange[];
  readonly previews: (PlacementPreview | null)[];
  readonly selections: SelectionChangeEvent[];
  readonly hovers: HoverChangeEvent[];
  allowed: boolean;
}

declare global {
  interface Window {
    placementLab: PlacementLab;
  }
}

export function slot(localU: number, localV: number): NodeSlot {
  return { explicitContainerId: 'root', localU, localV };
}

export async function placementPage(
  page: Page,
  options: {
    mode?: ViewMode;
    adaptive?: boolean;
    count?: number;
    controlled?: boolean;
    controlledHover?: boolean;
    enabled?: boolean;
    swap?: boolean;
  } = {},
): Promise<void> {
  await runtimePage(page, { manual: true });
  await page.evaluate((params) => {
    const {
      mode = 'plan',
      adaptive,
      count = 100,
      controlled,
      controlledHover,
      enabled = true,
    } = params;
    const { layout, mount } = window.runtimeLab;
    const source = { entityId: 'n0', portId: 'exit' };
    const target = { entityId: 'n1' };
    const graph = layout.layoutGraph({
      containers: [{ id: 'root', parentId: null }],
      nodes: Array.from({ length: count }, (_, i) => ({
        id: 'n' + i,
        containerId: 'root',
        heightEnvelope: i === 0 ? 1.65 : 1,
        attributes: { metric: i === 0 ? 1 : 0 },
        ports: i === 0 ? [{ id: 'exit', side: 'vMin' as const, u: 0.25, v: 0, z: 0 }] : [],
      })),
      landmarks: [],
      edges: [
        { id: 'out', source, target, directed: true },
        { id: 'in', source: target, target: source, directed: true },
      ],
    });
    const scene = layout.packScene(graph, { geometryRevision: 17 });
    const placement: PlacementOptions = {
      baseKey: 'fixture-' + count,
      ...(params.swap && { canSwap: () => true }),
      canMove: (id) => window.placementLab.allowed && id !== 'n2',
      onPreview: (value) => window.placementLab.previews.push(value),
      onChange: (value) => window.placementLab.changes.push(value),
    };
    window.placementLab = {
      graph,
      scene,
      options: placement,
      allowed: true,
      changes: [],
      previews: [],
      selections: [],
      hovers: [],
    };
    const engine = mount({
      scene,
      viewMode: mode,
      routing: true,
      ...(enabled && { placement }),
      ...(adaptive && { lod: { maxInstances: 48_000 } }),
      interaction: {
        ...(controlled && { selection: ['n1'] }),
        ...(controlledHover && { hover: null }),
        onSelectionChange: (event) => window.placementLab.selections.push(event),
        onHoverChange: (event) => window.placementLab.hovers.push(event),
      },
    });
    const root = scene.fragments[0]!;
    const near = count === 4;
    const zoom = mode === 'plan' ? (near ? 48 : 18) : near ? 76 : 28;
    engine.flyTo({ centerU: root.spanU / 2, centerV: root.spanV / 2, zoom }, 0);
  }, options);
  await startFrames(page);
}

/** Convert the engine's CSS coordinates to mouse coordinates after host transforms. */
export async function point(page: Page, u: number, v: number, z = 0): Promise<ScreenPoint> {
  return page.evaluate(
    ({ u, v, z }) => {
      const { engine, canvas } = window.runtimeLab;
      const { x, y } = engine.project(u, v, z, { x: 0, y: 0 });
      const rect = canvas.getBoundingClientRect();
      return {
        x: rect.left + (x * rect.width) / canvas.clientWidth,
        y: rect.top + (y * rect.height) / canvas.clientHeight,
      };
    },
    { u, v, z },
  );
}

export async function drag(page: Page, from: ScreenPoint, to: ScreenPoint): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y);
}

export async function step(page: Page) {
  return page.evaluate(() => window.runtimeLab.step(16));
}

export async function checkErrors({ page }: { page: Page }): Promise<void> {
  expect(await page.pageErrors()).toEqual([]);
}
