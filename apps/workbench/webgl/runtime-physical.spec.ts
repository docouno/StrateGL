import { expect, test, type Page } from '@playwright/test';
import type { CameraPose, PlacedScene, ViewMode } from 'strategl';
import { rendered, runtimePage } from './runtime-fixture.js';

async function show(page: Page, input: PlacedScene, pose: CameraPose, mode: ViewMode = 'plan') {
  await page.mouse.move(700, 500);
  const previous = await page.evaluate(
    ({ input, pose, mode }) => {
      const { layout, mount, frames } = window.runtimeLab;
      const source = layout.packScene(input);
      const scene = structuredClone(source, { transfer: layout.getTransferList(source) });
      const first = frames.length === 0;
      const engine = first ? mount({ scene, viewMode: mode }) : window.runtimeLab.engine;
      const { frameId } = engine.getStats();
      if (!first) {
        engine.interaction.clearSelection();
        engine.interaction.setFocus(null);
        engine.setScene(scene);
        engine.setViewMode(mode);
      }
      engine.flyTo(pose, 0);
      return frameId;
    },
    { input, pose, mode },
  );
  await rendered(page, previous);
}

async function select(page: Page, x: number, y: number, id: string) {
  await page.mouse.click(x, y);
  await expect
    .poll(() => page.evaluate(() => window.runtimeLab.engine.interaction.selection))
    .toEqual([id]);
}

function base(offset = 0): PlacedScene {
  const origin = { u: offset, v: -offset };
  return {
    origin,
    containers: [{ id: 'root', parentId: null }],
    fragments: [
      {
        fragmentId: 'floor',
        logicalContainerId: 'root',
        spatialHostId: 'root',
        role: 'primary',
        ...origin,
        spanU: 32,
        spanV: 4,
      },
    ],
    nodes: [],
    placements: [],
    landmarks: [],
    edges: [],
    routes: [],
    corridors: [],
  };
}

test('renders and picks a fractional overhang, gap and named port at shifted origins', async ({
  page,
}) => {
  await runtimePage(page);
  for (const offset of [0, 1_000_000, -1_000_000]) {
    const input: PlacedScene = {
      ...base(offset),
      nodes: [
        {
          id: 'left',
          containerId: 'root',
          footprint: [1.5, 0.75],
          ports: [{ id: 'far', side: 'uMax', u: 1.5, v: 0.375, z: 0 }],
        },
        { id: 'right', containerId: 'root' },
      ],
      placements: [
        {
          entityId: 'left',
          fragmentId: 'floor',
          u: offset + 15.25,
          v: 2 - offset,
          baseZ: 0,
          heightEnvelope: 1,
        },
        {
          entityId: 'right',
          fragmentId: 'floor',
          u: offset + 17,
          v: 2 - offset,
          baseZ: 0,
          heightEnvelope: 1,
        },
      ],
      edges: [
        {
          id: 'route',
          source: { entityId: 'right' },
          target: { entityId: 'left', portId: 'far' },
          directed: true,
        },
      ],
      routes: [
        {
          edgeId: 'route',
          points: [
            { u: 17 + offset, v: 2.375 - offset },
            { u: 16.75 + offset, v: 2.375 - offset },
          ],
        },
      ],
    };
    // Only the part beyond the owning 16-unit cell is inside the viewport.
    await show(page, input, { centerU: 16.875 + offset, centerV: 2.375 - offset, zoom: 400 });
    const pixels = await page.evaluate(() => {
      const { pixel, engine } = window.runtimeLab;
      return {
        left: pixel(170, 210),
        gap: pixel(320, 170),
        right: pixel(420, 210),
        ring: pixel(291, 188),
        path: pixel(320, 210),
        visible: engine.getStats().visibleInstances,
      };
    });
    expect(pixels.visible).toBe(2);
    expect(pixels.left).toEqual(pixels.right);
    expect(pixels.left[1]!).toBeGreaterThan(pixels.gap[1]! + 80);
    expect(pixels.ring[1]!).toBeGreaterThan(pixels.gap[1]! + 20);
    expect(pixels.path).not.toEqual(pixels.gap);
    await select(page, 170, 210, 'left');
    await select(page, 320, 210, 'root');
    await select(page, 420, 210, 'right');
  }
});

test('plan uses source rank across chunks while isometric uses the nearer surface', async ({
  page,
}) => {
  await runtimePage(page);
  for (const shift of [0, 1.5]) {
    const input: PlacedScene = {
      ...base(),
      nodes: [
        { id: 'upper', containerId: 'root', attributes: { metric: 1, lit: false } },
        {
          id: 'lower',
          containerId: 'root',
          footprint: [3, 1],
          attributes: { metric: 1, lit: true },
        },
      ],
      placements: [
        {
          entityId: 'upper',
          fragmentId: 'floor',
          u: 14.75 + shift,
          v: 1,
          baseZ: 0,
          heightEnvelope: 1,
        },
        {
          entityId: 'lower',
          fragmentId: 'floor',
          u: 13.75 + shift,
          v: 1,
          baseZ: 0,
          heightEnvelope: 1.05,
        },
      ],
    };
    const pose = { centerU: 15.25 + shift, centerV: 1.5, zoom: 128 };
    for (const mode of ['plan', 'isometric'] as const) {
      const y = mode === 'plan' ? 210 : 210 - Math.round(64 * Math.sqrt(1.5) * 1.05 * 0.995);
      const sample = async (scene: PlacedScene) => {
        await show(page, scene, pose, mode);
        return page.evaluate((y) => window.runtimeLab.pixel(320, y), y);
      };
      const single = (row: number) =>
        sample({
          ...input,
          nodes: [input.nodes[row]!],
          placements: [input.placements[row]!],
        });
      const upper = await single(0);
      const lower = await single(1);
      expect(upper).not.toEqual(lower);
      expect(await sample(input)).toEqual(mode === 'plan' ? upper : lower);
      await select(page, 320, y, mode === 'plan' ? 'upper' : 'lower');
      expect(await sample({ ...input, nodes: [...input.nodes].reverse() })).toEqual(lower);
      await select(page, 320, y, 'lower');
    }
  }
});
