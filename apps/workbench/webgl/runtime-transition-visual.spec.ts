import { expect, test, type Page } from '@playwright/test';
import type { ViewMode } from 'strategl';
import { mountRenderer } from './renderer-fixture.js';
import { rendered, runtimePage, startFrames } from './runtime-fixture.js';

type Format = 'normal' | 'no-float';

// ADR 04's full-viewport composite. Put a green solid behind the entire
// foreground in both views and sample a top face well away from its edges.
async function reference(page: Page, mode: ViewMode, format: Format) {
  await mountRenderer(page, format);
  return page.evaluate(async (mode) => {
    const lab = window.renderLab;
    await lab.ready;
    lab.backend.dispose();
    const backend = lab.api.createExperimentalLodBackend(lab.canvas);
    while (backend.state === 'pending') {
      await new Promise<number>((resolve) => requestAnimationFrame(resolve));
    }
    backend.setTemplate('box', lab.box());
    backend.setMaterialAtlas(lab.atlas());
    const lift = mode === 'plan' ? 0 : 2 * Math.sqrt(1.5);
    for (const id of ['red', 'blue']) {
      const tint = id === 'red' ? [1, 0, 0] : [0, 0, 1];
      const rear = -1 - lift;
      backend.setChunk(
        id,
        lab.chunk([
          lab.volume([-1, -1, 2, 2, 2, 1, rear, rear, 0, 2, 2, 1], [...tint, 0, 0, 1, 0, 0]),
        ]),
      );
    }
    const camera = lab.camera(mode, 32, -1.5 * lift, -1.5 * lift);
    const frame = lab.frame(camera, ['red'], [0, 0, 0, 0]);
    const samples = [0.25, 0.5, 0.75].map((progress) => {
      if (!backend.drawTransition(frame, { method: 'composite', next: ['blue'], progress })) {
        throw backend.error ?? new Error('Reference draw failed');
      }
      return lab.pixel(64, 64);
    });
    backend.dispose();
    return samples;
  }, mode);
}

// The field, the promoted peak and all sampled faces are opaque.
function linearMix(a: number, b: number, weight: number) {
  const decode = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const c = (1 - weight) * decode(a / 255) + weight * decode(b / 255);
  return Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055));
}

async function mountColors(page: Page, mode: ViewMode, format: Format) {
  await runtimePage(page, { manual: true });
  const pose = await page.evaluate(
    ({ mode, format }) => {
      const lab = window.runtimeLab;
      if (format === 'no-float') {
        const proto = WebGL2RenderingContext.prototype;
        const get: unknown = Reflect.get(proto, 'getExtension');
        if (typeof get !== 'function') {
          throw new Error('Missing extension query');
        }
        Object.defineProperty(proto, 'getExtension', {
          configurable: true,
          value(this: WebGL2RenderingContext, name: string) {
            return name === 'EXT_color_buffer_float'
              ? null
              : (Reflect.apply(get, this, [name]) as unknown);
          },
        });
      }
      const base = lab.pack();
      const assembly = base.assemblies[0]!;
      const variant = assembly.variants[0]!;
      const offset = 2 ** 32;
      const scene = lab.scene(offset, 5);
      // The green peak sits behind the blue object and in front of a second
      // changing object in isometric. Their heights match the block average.
      // The other pair shares a three-unit block that splits into heights 1 and 5.
      const positions = [
        [6, 6, 5],
        [4, 4, 6],
        [8, 5, 1],
        [10, 5, 5],
        [2, 2, 5],
      ] as const;
      const engine = lab.mount({
        scene: lab.layout.packScene({
          ...scene,
          nodes: scene.nodes.map((node, i) => ({
            ...node,
            attributes: { color: i === 1 ? '#00ff00' : '#0000ff' },
          })),
          placements: scene.placements.map((row, i) => {
            const [u, v, heightEnvelope] = positions[i]!;
            return { ...row, u: offset + u, v: v - offset, heightEnvelope };
          }),
        }),
        reducedMotion: false,
        viewMode: mode,
        lod: { maxInstances: 1_000 },
        worldPack: {
          ...base,
          palettes: {
            ...base.palettes,
            dark: { ...base.palettes.dark, field: [0, 1, 0, 1], outline: [1, 1, 1, 1] },
          },
          field: { ...base.field, hairline: { ...base.field.hairline, modes: [] } },
          materials: {
            ...base.materials,
            tiles: [
              { id: 'block', albedo: Uint8Array.of(255, 0, 0, 255), masks: Uint8Array.of(0, 0) },
              ...base.materials.tiles,
            ],
          },
          assemblies: [
            {
              ...assembly,
              variants: [
                {
                  ...variant,
                  planMaterial: 'paint',
                  stages: [
                    {
                      id: 'solid',
                      threshold: 0,
                      boxes: [{ min: [0, 0, 0], max: [1, 1, 1], material: 'paint' }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
      const center = 6.5 - (mode === 'plan' ? 0 : Math.sqrt(1.5) * 5);
      const pose = { centerU: offset + center, centerV: center - offset, zoom: 1 };
      engine.flyTo(pose, 0);
      return { ...pose, zoom: mode === 'plan' ? 32 : 64 };
    },
    { mode, format },
  );
  await startFrames(page);
  return pose;
}

for (const mode of ['plan', 'isometric'] as const) {
  for (const format of ['normal', 'no-float'] as const) {
    test(`matches full linear composition and keeps one selection in ${mode} (${format})`, async ({
      page,
    }) => {
      const adr = await reference(page, mode, format);
      const pose = await mountColors(page, mode, format);
      const result = await page.evaluate(
        ({ mode, pose }) => {
          const { engine, gl, pixel, step, area } = window.runtimeLab;
          const offset = 2 ** 32;
          function read(ms: number) {
            const { detail, detailTransition } = step(ms);
            function point(u: number, v: number, z: number) {
              const p = engine.project(offset + u, v - offset, z, { x: 0, y: 0 });
              return pixel(p.x, p.y);
            }
            return {
              detail,
              weight: detailTransition?.weightB,
              center: area(316, 206, 8, 8),
              peak: point(4.5, 4.5, 6),
              field: point(8.5, 1.5, 0),
              split: point(8.5, 5.5, 2),
              decor: point(7, 6.5, 0),
              contour: mode === 'plan' ? pixel(320, 194) : pixel(328, 198),
            };
          }
          // Both outer samples are single draws at exactly the same camera as the blend.
          engine.flyTo(pose, 0);
          const frames = [0, 45, 45, 45, 45].map(read);
          engine.interaction.select('test-0');
          engine.flyTo({ ...pose, zoom: 1 }, 0);
          step();
          step(180);
          engine.flyTo(pose, 0);
          const selected = [0, 45, 45, 45, 45].map((dt) => read(dt).contour);
          return {
            frames,
            selected,
            float: !!gl.getExtension('EXT_color_buffer_float'),
            error: gl.getError(),
          };
        },
        { mode, pose },
      );
      expect(result.error).toBe(0);
      expect(result.float).toBe(format === 'normal');
      const { frames, selected } = result;
      const a = frames[0]!;
      const b = frames[4]!;
      expect(frames.map((f) => f.weight)).toEqual([undefined, 0.25, 0.5, 0.75, undefined]);
      expect(a.detail).toBe('summary');
      expect(b.detail).toBe('full');
      expect(a.center[0]).toBeGreaterThan(230);
      expect(b.center[2]).toBeGreaterThan(230);
      expect(a.decor).not.toEqual(b.decor);
      expect(a.split).not.toEqual(b.split);
      expect(a.peak[1]).toBeGreaterThan(230);
      for (const [i, frame] of frames.entries()) {
        expect(frame.peak).toEqual(a.peak);
        expect(frame.field).toEqual([0, 255, 0, 255]);
        expect(selected[i]).toEqual(i <= 2 ? frame.contour : [255, 255, 255, 255]);
        expect(frame.contour).not.toEqual([255, 255, 255, 255]);
        const rgb = frame.center.slice(0, 3);
        expect(rgb[1]).toBe(0);
        expect(frame.center).toEqual(
          Array(64)
            .fill([...rgb, 255])
            .flat(),
        );
        if (!frame.weight) {
          continue;
        }
        const weight = frame.weight;
        const reference = adr[i - 1]!;
        expect(reference[1]).toBe(0);
        expect(reference[3]).toBe(255);
        for (const channel of [0, 1, 2]) {
          expect(Math.abs(rgb[channel]! - reference[channel]!)).toBeLessThanOrEqual(2);
          for (const sample of ['center', 'decor', 'split'] as const) {
            const expected = linearMix(a[sample][channel]!, b[sample][channel]!, weight);
            expect(Math.abs(frame[sample][channel]! - expected), sample).toBeLessThanOrEqual(2);
          }
        }
      }
    });
  }
}

test('keeps overlapping clipped cards above the blend and blocks input underneath', async ({
  page,
}) => {
  const pose = await mountColors(page, 'plan', 'normal');
  const cards = await page.evaluate((pose) => {
    const { engine, pixel, step } = window.runtimeLab;
    const rectCss = { x: 250, y: 140, width: 140, height: 140 };
    const specimenId = engine.specimens[0]!.id;
    const shared = { rectCss, specimenId, mode: 'plan' as const };
    engine.setPreviews([
      { ...shared, key: 'first', theme: 'dark' },
      { ...shared, key: 'second', theme: 'light', clipCss: { ...rectCss, x: 320, width: 70 } },
    ]);
    engine.flyTo(pose, 0);
    return [0, 45, 45, 45].map((dt) => {
      const { detailTransition } = step(dt);
      return {
        weight: detailTransition?.weightB,
        colors: [pixel(319, 142), pixel(320, 142), pixel(319, 210), pixel(320, 210)],
      };
    });
  }, pose);
  expect(cards.at(-1)!.weight).toBe(0.75);
  const control = cards[0]!.colors;
  expect(new Set(control.map((color) => color.join())).size).toBe(4);
  for (const card of cards) {
    expect(card.colors).toEqual(control);
  }
  for (const x of [319, 320]) {
    await page.mouse.click(x, 210);
  }
  const covered = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const { interaction } = engine;
    step();
    const covered = { hover: interaction.hoveredId, selection: interaction.selection };
    engine.setPreviews([]);
    step();
    return covered;
  });
  expect(covered).toEqual({ hover: null, selection: [] });
  await page.mouse.click(320, 210);
  expect(await page.evaluate(() => window.runtimeLab.engine.interaction.selection)).toEqual([
    'test-0',
  ]);
});

test('excludes a high port from the depth range at both ends of a local blend', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.host.style.width = '1280px';
    lab.host.style.height = '720px';
    function fragment(id: string, u: number, v: number, spanU: number, spanV: number) {
      return {
        logicalContainerId: id,
        spatialHostId: 'P',
        fragmentId: 'p:' + id,
        role: 'primary' as const,
        u,
        v,
        spanU,
        spanV,
      };
    }
    const nodes = [
      { id: 'left', containerId: 'L' },
      ...Array.from({ length: 48 }, (_, i) => ({ id: 'r' + i, containerId: 'R' })),
    ];
    const engine = lab.mount({
      scene: lab.layout.packScene({
        origin: { u: 0, v: 0 },
        containers: [
          { id: 'P', parentId: null },
          { id: 'L', parentId: 'P' },
          { id: 'R', parentId: 'P' },
        ],
        fragments: [
          fragment('P', 0, 0, 90, 24),
          fragment('L', 1, 1, 20, 20),
          {
            ...fragment('R', 24, 1, 64, 20),
            ports: [{ id: 'high', side: 'uMax', u: 64, v: 2, z: 2 ** 30 }],
          },
        ],
        nodes,
        placements: nodes.map(({ id, containerId }, i) => ({
          entityId: id,
          fragmentId: 'p:' + containerId,
          u: i ? 34 + 2 * ((i - 1) % 8) : 8,
          v: i ? 4 + 2 * Math.floor((i - 1) / 8) : 8,
          baseZ: 0,
          heightEnvelope: 1,
        })),
        corridors: [],
        landmarks: [],
        edges: [],
        routes: [],
      }),
      lod: { maxInstances: 99 },
      reducedMotion: false,
      viewMode: 'isometric',
    });
    engine.interaction.select('P');
    engine.flyTo({ centerU: 17, centerV: 8, zoom: 40 }, 0);
  });
  await startFrames(page);
  const frames = await page.evaluate(() => {
    const { engine, area, pixel, step } = window.runtimeLab;
    function sample() {
      const { detailTransition, detail, visibleInstances, frameId } = engine.getStats();
      return {
        detail,
        visibleInstances,
        frameId,
        weight: detailTransition?.weightB,
        top: pixel(460.5, 273.5),
        faces: area(453, 267, 14, 9),
      };
    }
    const before = sample();
    engine.interaction.clearSelection();
    const result = [before];
    for (const dt of [0, 45, 45, 45, 45]) {
      step(dt);
      result.push(sample());
    }
    engine.setDebug({});
    step();
    result.push(sample());
    return result;
  });
  expect(frames.map((f) => f.weight ?? 0)).toEqual([0, 0, 0.25, 0.5, 0.75, 0, 0]);
  const start = frames[0]!;
  // L remains Full. R goes from its single promoted object to Coarse.
  expect(start).toMatchObject({ detail: 'mixed', visibleInstances: 2 });
  expect(frames[5]!.visibleInstances).toBeGreaterThan(2);
  expect(frames[5]!.detail).toBe('mixed');
  expect(frames[6]!.frameId).toBe(frames[5]!.frameId + 1);
  expect(start.top[1]!).toBeGreaterThan(start.top[0]! + 50);
  for (const frame of frames) {
    expect(frame.top).toEqual(start.top);
    expect(frame.faces).toEqual(start.faces);
  }
});

test('keeps the first submitted face at a D24 tie but picks the closer physical face', async ({
  page,
}) => {
  // Adjacent Float32 heights in a unit envelope map to a single depth code.
  const low = 0.125;
  const high = low + 2 ** -26;
  function code(z: number) {
    const depth = Math.fround(0.5 - Math.fround(Math.fround(0.99) * Math.fround(z - 0.5)));
    return Math.round(depth * (2 ** 24 - 1));
  }
  expect(code(low)).toBe(code(high));
  await runtimePage(page);
  await page.evaluate(
    ({ low, high }) => {
      const lab = window.runtimeLab;
      const base = lab.pack();
      const assembly = base.assemblies[0]!;
      const variant = assembly.variants[0]!;
      const scene = lab.scene(0, 1);
      const engine = lab.mount({
        scene: lab.layout.packScene({
          ...scene,
          placements: [{ ...scene.placements[0]!, heightEnvelope: 1 }],
          nodes: [{ ...scene.nodes[0]!, attributes: { color: '#ff0000' } }],
        }),
        lod: { maxInstances: 1_000 },
        viewMode: 'isometric',
        worldPack: {
          ...base,
          materials: {
            ...base.materials,
            tiles: [
              ...base.materials.tiles,
              { id: 'top', albedo: Uint8Array.of(0, 0, 255, 255), masks: Uint8Array.of(0, 0) },
            ],
          },
          assemblies: [
            {
              ...assembly,
              variants: [
                {
                  ...variant,
                  stages: [
                    {
                      id: 'tie',
                      threshold: 0,
                      boxes: [
                        { min: [0, 0, 0], max: [1, 1, low], material: 'paint' },
                        { min: [0, 0, low], max: [1, 1, high], material: 'top' },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
        interaction: {
          onSelectionChange({ hit }) {
            if (hit?.kind === 'node') {
              lab.host.dataset.picked = String(hit.worldPoint.z);
            }
          },
        },
      });
      engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 100 }, 0);
    },
    { low, high },
  );
  await rendered(page);
  const rgba = await page.evaluate(() => window.runtimeLab.pixel(320, 210));
  expect(rgba[0]).toBeGreaterThan(230);
  expect(rgba.slice(1)).toEqual([0, 0, 255]);
  await page.mouse.click(320.5, 210.5);
  expect(await page.evaluate(() => Number(window.runtimeLab.host.dataset.picked))).toEqual(high);
});
