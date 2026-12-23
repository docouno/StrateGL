import type { Page } from '@playwright/test';
import type { GraphLayout, LayoutGraph, ViewMode } from 'strategl';
import { expect, openApp, pixelDiff, test, waitIdle } from './app-fixture.js';

// This input is evaluated in Node. The browser only sees the preset URL.
async function headless(): Promise<GraphLayout> {
  const { layoutGraph } = await import('strategl/layout');
  expect(typeof layoutGraph).toBe('function');
  expect('layoutGraph' in (await import('strategl'))).toBe(false);
  const input: LayoutGraph = {
    containers: [
      { id: 'root', parentId: null },
      { id: 'wrap', parentId: 'root' },
      { id: 'other', parentId: 'root' },
      { id: 'inner', parentId: 'wrap' },
    ],
    nodes: [
      { id: 'direct', containerId: 'root', footprint: [1, 1] as const },
      { id: 'inside', containerId: 'inner', footprint: [3, 1] as const },
      { id: 'peer', containerId: 'other', footprint: [1, 1] as const },
    ].map((n) => ({
      ...n,
      attributes: { metric: 0 },
      ports: [{ id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 }],
    })),
    landmarks: [{ id: 'marker', containerId: 'root', kind: 'fixture', footprint: [3, 2] }],
    edges: [
      {
        id: 'cross',
        source: { entityId: 'direct', portId: 'entry' },
        target: { entityId: 'peer', portId: 'entry' },
        weight: 2.5,
        directed: true,
        metadata: { label: 'sample' },
      },
    ],
  };
  return layoutGraph(input);
}

async function frame(page: Page) {
  return page.evaluate(() => window.appTrace.frames.at(-1)!);
}

async function afterAction(page: Page, previous: number) {
  await expect.poll(async () => (await frame(page)).stats.frameId).toBeGreaterThan(previous);
  await waitIdle(page);
  return frame(page);
}

// Recover the camera basis in CSS pixels from the observed origin and unit step.
async function projection(page: Page) {
  const canvas = (await page.locator('canvas').boundingBox())!;
  const { origin, unit, stats } = await frame(page);
  const scale = unit.x - origin.x;
  expect(stats.detail).toBe('full');
  return (u: number, v: number, z: number) => {
    const iso = stats.viewMode === 'isometric';
    return {
      x: canvas.x + origin.x + scale * (iso ? u - v : u),
      y: canvas.y + origin.y + scale * (iso ? (u + v) / 2 - Math.sqrt(1.5) * z : v),
    };
  };
}

async function assertScene(page: Page, expected: GraphLayout, changes: number) {
  const trace = await page.evaluate(() => {
    const { contexts, scene, sceneChanges } = window.appTrace;
    return { contexts: contexts.size, scene: scene?.nested, sceneChanges };
  });
  expect(trace).toEqual({ contexts: 1, scene: expected.scene, sceneChanges: changes });
}

async function clickObject(page: Page, layout: GraphLayout, id: 'direct' | 'marker') {
  const marker = id === 'marker';
  const placed = layout.scene.placements.find((p) => p.entityId === id)!;
  const owner = (marker ? layout.scene.landmarks : layout.scene.nodes).find(
    (n) => n.id === id,
  )!.containerId;
  const project = await projection(page);
  // Centers of the visible top faces of the first Prisms stage and the landmark.
  const target = project(
    placed.u + (marker ? 1.5 : 0.5),
    placed.v + (marker ? 1 : 0.5),
    marker ? 0.61 : 0.36,
  );
  if (!marker) {
    const grid = layout.leaves.find((l) => l.logicalContainerId === owner)!.grid!;
    const empty = project(grid.u + 2.5, grid.v + 0.5, 0);
    const patch = ({ x, y }: { x: number; y: number }) =>
      page.screenshot({
        clip: { x: Math.round(x) - 3, y: Math.round(y) - 3, width: 6, height: 6 },
      });
    expect(await pixelDiff(page, await patch(target), await patch(empty))).toBeGreaterThan(30);
  }
  const before = await frame(page);
  await page.mouse.click(target.x, target.y);
  const clicked = await afterAction(page, before.stats.frameId);
  expect(clicked.selection).toEqual([id]);
  expect(await page.evaluate(() => window.appTrace.lastHit)).toEqual({
    source: 'pointer',
    kind: marker ? 'landmark' : 'node',
    id,
    containerId: owner,
    fragmentId: placed.fragmentId,
  });
  return target;
}

async function changeMode(page: Page, mode: ViewMode) {
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  const before = await frame(page);
  await page
    .getByRole('button', { name: mode === 'plan' ? 'Plan' : 'Isometric', exact: true })
    .click();
  await page.getByRole('button', { name: 'Close panel' }).click();
  const current = await afterAction(page, before.stats.frameId);
  expect(current.stats.viewMode).toBe(mode);
  expect(current.selection).toEqual(['direct']);
}

for (const mode of ['plan', 'isometric'] as const) {
  test(`picks the Node layout through zoom and projection changes from ${mode}`, async ({
    page,
  }) => {
    const expected = await headless();
    await openApp(page, 'scene=nested-graph&mode=' + mode + '&motion=reduce');
    expect((await frame(page)).stats).toMatchObject({ viewMode: mode, visibleInstances: 4 });
    await assertScene(page, expected, 1);
    const target = await clickObject(page, expected, 'direct');
    for (const delta of [-120, 120]) {
      const before = await frame(page);
      await page.mouse.move(target.x, target.y);
      await page.mouse.wheel(0, delta);
      await expect
        .poll(async () => {
          const f = await frame(page);
          return (f.unit.x - f.origin.x - (before.unit.x - before.origin.x)) * delta;
        })
        .toBeLessThan(0);
      const current = await afterAction(page, before.stats.frameId);
      expect(current.selection).toEqual(['direct']);
    }
    await changeMode(page, mode === 'plan' ? 'isometric' : 'plan');
    await clickObject(page, expected, 'marker');
    await clickObject(page, expected, 'direct');
    await assertScene(page, expected, 1);
  });
}

test('accepts a snapshot chosen from inside a selection notification', async ({ page }) => {
  await openApp(page, 'scene=nested-graph&drawer=controls');
  await page.evaluate(() => {
    const interaction = window.appTrace.engine!.interaction;
    const stop = interaction.subscribe(() => {
      stop();
      history.replaceState(null, '', '?scene=shared-corridors&drawer=controls');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    interaction.select('inside');
  });
  const edges = page.getByRole('group', { name: 'Highlight edge' });
  await expect(page.getByLabel('Scene preset')).toHaveValue('shared-corridors');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await edges.getByRole('button', { name: 'A', exact: true }).click();
  await expect(edges.getByRole('status')).toContainText('shown');
});

test('round trips the nested preset through Controls and Assets', async ({ page }) => {
  const expected = await headless();
  await openApp(page, 'scene=prisms-100');
  for (const name of ['nested-graph', 'multi-footprint', 'nested-graph']) {
    await page.getByRole('button', { name: 'Controls', exact: true }).click();
    await page.getByLabel('Scene preset').selectOption(name);
    await expect.poll(() => page.evaluate(() => window.appTrace.scene?.preset)).toBe(name);
    await page.getByRole('button', { name: 'Close panel' }).click();
    await waitIdle(page);
    expect(new URL(page.url()).searchParams.get('scene')).toBe(name);
  }
  await page.getByRole('button', { name: 'Assets', exact: true }).click();
  await expect(
    page.locator('article[data-stage="stage-1"][data-footprint="1x1"]').getByRole('button'),
  ).toBeEnabled();
  await page.getByRole('button', { name: 'Close panel' }).click();
  await waitIdle(page);
  await assertScene(page, expected, 4);
});
