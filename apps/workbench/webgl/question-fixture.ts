import type { Page } from '@playwright/test';
import {
  compileWorldPack,
  createViewportCamera,
  Prisms,
  type CompiledWorldPack,
  type PresentedCamera,
  type ScreenPoint,
} from 'strategl';
import { packScene, type PlacedScene } from 'strategl/layout';
import type { Question } from '../src/question/state.js';
import { expect, openApp } from './app-fixture.js';

export const key = 'strategl.workbench.shared-corridors.question';
export const query = 'scene=shared-corridors&mode=plan&motion=reduce&drawer=controls';
export const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
export const show = (page: Page) => page.getByRole('checkbox', { name: 'Show question' });
export const lines = (page: Page) => page.getByRole('checkbox', { name: 'Show lines' });
export const marker = (page: Page) => page.locator('.question-marker');
export const saved = (page: Page) =>
  page.evaluate((key) => JSON.parse(localStorage.getItem(key)!) as Question, key);
export const links = (page: Page) =>
  page
    .locator('.question-lines line')
    .evaluateAll((elements) => elements.map((line) => line.getAttribute('data-target')).sort());

interface NodeAnchor {
  u: number;
  v: number;
  roofZ: number;
}

let compiledPrisms: CompiledWorldPack | undefined;

function prismsWorld(): CompiledWorldPack {
  return (compiledPrisms ??= compileWorldPack(Prisms));
}

function resolveAnchors(placed: PlacedScene): Map<string, NodeAnchor> {
  const world = prismsWorld();
  const snapshot = packScene(placed);
  const map = new Map<string, NodeAnchor>();
  for (const { origin, nodes } of snapshot.chunks) {
    const originU = origin[0]!;
    const originV = origin[1]!;
    for (let row = 0; row < nodes.entityIndex.length; row++) {
      const node = snapshot.nodes[nodes.entityIndex[row]!]!;
      const spanU = nodes.spanU[row]!;
      const spanV = nodes.spanV[row]!;
      const baseZ = nodes.baseZ[row]!;
      const heightEnvelope = nodes.heightEnvelope[row]!;
      const { silhouette } = world.resolve({
        source: { type: 'node', footprint: [spanU, spanV], heightEnvelope },
        attributes: node.attributes,
        view: { mode: 'isometric' },
        detail: 'full',
      });
      const top =
        silhouette.type === 'rectangle'
          ? 0
          : Math.max(...silhouette.boxes.map((box) => box.max[2]));
      map.set(node.id, {
        u: originU + (nodes.u[row]! + spanU / 2),
        v: originV + (nodes.v[row]! + spanV / 2),
        roofZ: baseZ + top,
      });
    }
  }
  return map;
}

async function presentedGeometry(page: Page): Promise<{
  view: PresentedCamera;
  rect: { left: number; top: number; width: number; height: number };
  innerWidth: number;
  innerHeight: number;
  placed: PlacedScene;
}> {
  return page.evaluate(() => {
    const engine = window.appTrace.engine!;
    const surface = document.querySelector<HTMLElement>('[role="application"]')!;
    const rect = surface.getBoundingClientRect();
    return {
      view: engine.getPresentedCamera()!,
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      placed: window.appTrace.scene!.nested!,
    };
  });
}

function projectClient(
  view: PresentedCamera,
  rect: { left: number; top: number; width: number; height: number },
  anchor: NodeAnchor,
): ScreenPoint {
  const camera = createViewportCamera(view);
  const z = view.mode === 'plan' ? 0 : anchor.roofZ;
  const local = camera.project(anchor.u, anchor.v, z, { x: 0, y: 0 });
  return {
    x: rect.left + (local.x * rect.width) / view.widthCss,
    y: rect.top + (local.y * rect.height) / view.heightCss,
  };
}

export async function center(page: Page) {
  const rect = (await marker(page).boundingBox())!;
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

export async function nodeCenter(page: Page, id: string): Promise<ScreenPoint> {
  const { view, rect, placed } = await presentedGeometry(page);
  const anchor = resolveAnchors(placed).get(id);
  if (!anchor) {
    throw new Error('Unknown scene node: ' + id);
  }
  return projectClient(view, rect, anchor);
}

export async function allNodesBox(
  page: Page,
  ids: readonly string[] = ['annex', 'block', 'court', 'depot', 'gate', 'hall', 'tower'],
  pad = 24,
) {
  const { view, rect, innerWidth, innerHeight, placed } = await presentedGeometry(page);
  const anchors = resolveAnchors(placed);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const id of ids) {
    const anchor = anchors.get(id);
    if (!anchor) {
      throw new Error('Unknown scene node: ' + id);
    }
    const { x, y } = projectClient(view, rect, anchor);
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return {
    from: { x: Math.max(2, minX - pad), y: Math.max(2, minY - pad) },
    to: {
      x: Math.min(innerWidth - 2, maxX + pad),
      y: Math.min(innerHeight - 2, maxY + pad),
    },
  };
}

export async function drag(page: Page, from: ScreenPoint, to: ScreenPoint) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

export async function enable(page: Page) {
  await openApp(page, query);
  await expect(show(page)).not.toBeChecked();
  await show(page).check();
  await expect(marker(page)).toBeVisible();
}

export async function expectContextLoss(page: Page) {
  await page.waitForFunction(() => window.appTrace.losses > 0);
  expect(
    await page.evaluate(() => {
      const trace = window.appTrace;
      const gl = [...trace.contexts][0]!;
      gl.getError();
      const failed = trace.errors.filter((code) => code !== gl.CONTEXT_LOST_WEBGL);
      const losses = trace.losses;
      trace.errors.length = trace.losses = 0;
      return { losses, failed };
    }),
  ).toEqual({ losses: 1, failed: [] });
}
