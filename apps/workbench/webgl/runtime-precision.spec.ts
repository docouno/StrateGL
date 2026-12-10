import { expect, test } from '@playwright/test';
import { rendered, runtimePage } from './runtime-fixture.js';

test('renders a scene at the volume coordinate limit and rejects an out-of-range replacement', async ({
  page,
}) => {
  await runtimePage(page);
  const top = await page.evaluate(() => {
    const lab = window.runtimeLab;
    const input = lab.scene(0, 1);
    const scene = lab.layout.packScene({
      ...input,
      placements: [{ ...input.placements[0]!, baseZ: 2 ** 32, heightEnvelope: 2 ** 32 }],
    });
    lab.mount({ scene });
    return scene.chunks[0]!.bounds.maxHeightZ;
  });
  expect(top).toBe(2 ** 33);
  await rendered(page);

  const updated = await page.evaluate(() => {
    const { engine, trace, resetTrace, gl } = window.runtimeLab;
    const before = engine.getStats().frameId;
    resetTrace();
    const patch = engine.patchAttribute('test-0', 'metric', 1);
    const wroteRange = trace.writes.some(({ method }) => method === 'bufferSubData');
    engine.setViewMode('plan');
    engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 64 }, 0);
    return { before, patch, wroteRange, error: gl.getError() };
  });
  expect(updated.patch).toMatchObject({ key: 'metric', attributeRevision: 1 });
  expect(updated.wroteRange).toBe(true);
  expect(updated.error).toBe(0);
  await rendered(page, updated.before);

  const proof = await page.evaluate(async () => {
    const { engine, layout, pixel, scene, ticks } = window.runtimeLab;
    const input = scene(0, 1);
    const invalid = layout.packScene({
      ...input,
      placements: [{ ...input.placements[0]!, baseZ: 2 ** 32 + 1024, heightEnvelope: 2 ** 32 }],
    });
    const before = engine.getStats().frameId;
    const color = pixel(320, 210);
    let rejected = false;
    try {
      engine.setScene(invalid);
    } catch (error) {
      rejected = error instanceof RangeError;
    }
    await ticks(2);
    return {
      rejected,
      color,
      field: pixel(240, 210),
      preserved: pixel(320, 210),
      sameFrame: engine.getStats().frameId === before,
      stats: engine.getStats(),
    };
  });
  expect(proof.color).not.toEqual(proof.field);
  expect(proof.preserved).toEqual(proof.color);
  expect(proof.rejected).toBe(true);
  expect(proof.sameFrame).toBe(true);
  expect(proof.stats).toMatchObject({ state: 'ready', viewMode: 'plan', visibleInstances: 1 });
});

test('uses the first surface at equal depth across pages and chunk origins', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    const input = lab.scene(1_000_000, 65);
    const { u, v } = input.origin;
    const pack = lab.pack();
    const assembly = pack.assemblies[0]!;
    const variant = assembly.variants[0]!;
    lab.mount({
      worldPack: {
        ...pack,
        assemblies: [
          {
            ...assembly,
            variants: [
              {
                ...variant,
                sizes: [{ footprint: [4, 4], heightEnvelope: 1 }],
                stages: [
                  {
                    id: 'box',
                    threshold: 0,
                    boxes: [{ min: [0, 0, 0], max: [1, 1, 1], material: 'paint' }],
                  },
                ],
              },
            ],
          },
        ],
      },
      scene: lab.layout.packScene({
        ...input,
        fragments: [{ ...input.fragments[0]!, spanU: 32 }],
        nodes: input.nodes.map((node, row) =>
          row === 64 ? { ...node, footprint: [4, 4], attributes: { color: '#ff0000' } } : node,
        ),
        landmarks: [
          {
            id: 'second',
            containerId: 'root',
            kind: 'marker',
            footprint: [4, 4],
            attributes: { color: '#00ff00' },
          },
        ],
        placements: [
          ...input.placements.map((row, i) =>
            i === 64
              ? { ...row, u: u + 14, v: v + 5, heightEnvelope: 1 }
              : { ...row, u: u + 2, v: v + 2, heightEnvelope: 0 },
          ),
          {
            entityId: 'second',
            fragmentId: 'floor',
            u: u + 16,
            v: v + 5,
            baseZ: 0,
            heightEnvelope: 1,
          },
        ],
      }),
    });
  });
  await rendered(page);

  for (const [zoom, detail] of [
    [30, 'full'],
    [12, 'coarse'],
  ] as const) {
    const previous = await page.evaluate((zoom) => {
      const { engine } = window.runtimeLab;
      engine.flyTo({ centerU: 1_000_011, centerV: -999_993, zoom }, 0);
      return engine.getStats().frameId;
    }, zoom);
    await rendered(page, previous);
    const samples = await page.evaluate(() => {
      const { engine, pixel } = window.runtimeLab;
      return [
        engine.project(1_000_017, -999_993, 1, { x: 0, y: 0 }),
        engine.project(1_000_017, -999_991, 0.5, { x: 0, y: 0 }),
      ].map(({ x, y }) => {
        const center = { x: Math.floor(x) + 0.5, y: Math.floor(y) + 0.5 };
        const colors = [-1, 0, 1].map((dy) => pixel(center.x, center.y + dy));
        return { center, colors, detail: engine.getStats().detail };
      });
    });
    for (const sample of samples) {
      expect(sample.detail).toBe(detail);
      expect(sample.colors.every(([red, green]) => red! > 100 && green === 0)).toBe(true);
      await page.mouse.click(sample.center.x, sample.center.y);
      expect(await page.evaluate(() => window.runtimeLab.engine.interaction.selection)).toEqual([
        'test-64',
      ]);
    }
  }
});
