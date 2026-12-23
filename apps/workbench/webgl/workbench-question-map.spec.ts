import type { Page } from '@playwright/test';
import type { SceneOptions, ScreenPoint } from 'strategl';
import {
  createEdgeRouter,
  layoutGraph,
  type PlacedScene,
  type SceneSnapshot,
} from 'strategl/layout';
import { expect, frame, openApp, pixelDiff, projection, test, waitIdle } from './app-fixture.js';

function routes(scene: PlacedScene) {
  const layout = layoutGraph(
    {
      ...scene,
      nodes: scene.nodes.map((node, i) => ({
        ...node,
        heightEnvelope: scene.placements[i]!.heightEnvelope,
      })),
    },
    { minFreeSlots: 0, reserveRatio: 0 },
  );
  expect(layout.scene).toEqual(scene);
  const router = createEdgeRouter(layout);
  return ['A', 'B', 'Blocked'].map((id) => router.route(id));
}

// Observe the real input once, before the engine borrows it. Compare it with
// the same live buffers and public targets throughout this installation.
async function install(page: Page, mode: string) {
  await openApp(page, 'scene=prisms-100&motion=reduce&drawer=controls&mode=' + mode);
  const watch = await page.evaluateHandle(() => {
    const trace = window.appTrace;
    const engine = trace.engine!;
    const setScene = engine.setScene.bind(engine);
    let count = 0;
    let input: SceneSnapshot;
    let original: string;
    Object.defineProperty(engine, 'setScene', {
      value(snapshot: SceneSnapshot, options: SceneOptions) {
        count++;
        input = snapshot;
        original = JSON.stringify(snapshot);
        setScene(snapshot, options);
      },
    });
    return () => {
      const ids = [...input.nodes, ...input.containers].map((row) => row.id);
      const { frameId, visibleInstances, submittedInstances, detail, edgeHighlight } =
        engine.getStats();
      return {
        count,
        sameInput: original === JSON.stringify(input),
        scene: trace.scene!,
        targets: ids.map(engine.interaction.getTarget),
        frameId,
        visibleInstances,
        submittedInstances,
        detail,
        edgeHighlight,
        camera: engine.getPresentedCamera(),
        selection: engine.interaction.selection,
        highlight: engine.highlightedEdgeId,
        writes: trace.writes,
      };
    };
  });
  await page.getByLabel('Scene preset').selectOption('shared-corridors');
  await waitIdle(page);
  return () => watch.evaluate((read) => read());
}

async function probe(page: Page, points: ScreenPoint[]) {
  const results = [];
  for (const { x, y } of points) {
    await page.mouse.move(x, y);
    await page.mouse.click(x, y);
    await waitIdle(page);
    const { hoveredId, selection, stats } = await frame(page);
    results.push({
      hoveredId,
      selection,
      edge: stats.edgeHighlight,
      hit: await page.evaluate(() => window.appTrace.lastHit),
    });
  }
  return results;
}

for (const dpr of [1, 2]) {
  test.describe('Application lines at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    for (const mode of ['plan', 'isometric']) {
      test('keeps ' + mode + ' map input, targets, routes and hits intact', async ({ page }) => {
        const current = await install(page, mode);
        const { project } = projection(await frame(page));
        const hall = project(4, 26, 0.36);
        await page.mouse.click(hall.x, hall.y);
        await page
          .getByRole('group', { name: 'Highlight edge' })
          .getByRole('button', { name: 'A', exact: true })
          .click();
        await waitIdle(page);
        const before = await current();
        expect(before).toMatchObject({
          scene: { nodes: 7, edges: 3 },
          count: 1,
          sameInput: true,
          selection: ['hall'],
          detail: 'full',
          edgeHighlight: { edgeId: 'A', status: 'shown' },
          highlight: 'A',
        });
        expect(before.targets).toHaveLength(10);
        expect(before.targets.every(Boolean)).toBe(true);
        expect(before.visibleInstances).toBeGreaterThan(0);
        const paths = routes(before.scene.nested!);
        expect(paths.map((p) => p.status)).toEqual(['routed', 'routed', 'blocked']);
        const show = page.getByRole('checkbox', { name: 'Show question' });
        const lines = page.getByRole('checkbox', { name: 'Show lines' });
        await show.check();
        expect(await current()).toEqual(before);
        await page.getByRole('button', { name: '+ hall' }).click();
        await lines.check();
        const line = page.locator('.question-lines line[data-target="hall"]');
        await expect(line).toBeVisible();
        await page.getByRole('button', { name: 'Place', exact: true }).click();
        const tower = project(10, 9.5, 3.98);
        await page.mouse.click(tower.x, tower.y);
        await waitIdle(page);
        const after = await current();
        expect(after).toEqual(before);
        expect(routes(after.scene.nested!)).toEqual(paths);
        await page.getByRole('button', { name: 'Auto', exact: true }).click();

        // Take an actual painted dash away from the marker and prove the
        // sampled patch changes when only the application lines disappear.
        const dash = await line.evaluate((el: SVGLineElement) => {
          const at = el.getPointAtLength(Math.floor(el.getTotalLength() / 20) * 10 + 3);
          const { x, y } = at.matrixTransform(el.getScreenCTM()!);
          return { x, y };
        });
        const clip = { x: Math.floor(dash.x) - 1, y: Math.floor(dash.y) - 1, width: 3, height: 3 };
        const ink = await page.screenshot({ clip });
        await lines.uncheck();
        expect(await pixelDiff(page, ink, await page.screenshot({ clip }))).toBeGreaterThan(0);
        await lines.check();
        await waitIdle(page);
        expect(await current()).toEqual(before);
        const idle = await page.evaluate(async () => {
          const read = () => {
            const { requests, writes, frames } = window.appTrace;
            return { requests, writes, frames: frames.length };
          };
          const start = read();
          await new Promise((resolve) => setTimeout(resolve, 300));
          return [start, read()];
        });
        expect(idle[0]).toEqual(idle[1]);
        const points = [dash, { x: 340, y: 660 }, project(0.5, 16), hall];
        const withLines = await probe(page, points);
        expect(withLines.slice(1)).toMatchObject([
          { hoveredId: null, selection: [] },
          { hoveredId: 'root', selection: ['root'] },
          { hoveredId: 'hall', selection: ['hall'] },
        ]);
        await show.uncheck();
        await waitIdle(page);
        const clean = await current();
        expect(clean).toEqual({
          ...before,
          frameId: clean.frameId,
          camera: clean.camera,
          writes: clean.writes,
        });
        expect(clean.camera).toEqual({ ...before.camera, frameId: clean.frameId });
        expect(await probe(page, points)).toEqual(withLines);
      });
    }
  });
}
