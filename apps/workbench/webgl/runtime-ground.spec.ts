import { expect, test } from '@playwright/test';
import { rendered, runtimePage, startFrames } from './runtime-fixture';

for (const viewMode of ['plan', 'isometric'] as const) {
  test(`matches a solid outline joint across whole and split spans in ${viewMode}`, async ({
    page,
  }) => {
    await runtimePage(page);
    const proof = await page.evaluate(async (viewMode) => {
      const { api, layout, mount, scene, area } = window.runtimeLab;
      const offset = 2 ** 40;
      const u = offset + 8;
      const v = -offset + 8;
      const capture = async (length: number) => {
        const snapshot = layout.packScene({
          ...scene(offset, 0),
          containers: [],
          fragments: [],
          corridors: [
            {
              id: 'corner',
              points: [
                { u: u - length, v },
                { u, v },
                { u, v: v + length },
              ],
            },
          ],
        });
        const dashUniforms: boolean[] = [];
        const engine = await new Promise<ReturnType<typeof mount>>((resolve) => {
          const current = mount({
            scene: snapshot,
            viewMode,
            worldPack: { ...api.Prisms, field: { ...api.Prisms.field, outlineWidthCss: 6 } },
            onFrame: () => resolve(current),
          });
          const { gl } = window.runtimeLab;
          const draw = gl.drawArraysInstanced.bind(gl);
          gl.drawArraysInstanced = (...args) => {
            const program = gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram;
            dashUniforms.push(gl.getUniformLocation(program, 'u_dash') !== null);
            draw(...args);
          };
          current.flyTo({ centerU: u, centerV: v, zoom: 64 }, 0);
        });
        const { gl } = window.runtimeLab;
        const sample = area(288, 178, 64, 64);
        const depth = gl.getContextAttributes()?.depth;
        engine.dispose();
        return { sample, depth, dashUniforms };
      };
      const whole = await capture(5);
      // Extend the same corner beyond the chunk. Both visible sections now
      // have a cut and must use the general line program.
      const split = await capture(24);
      const red = whole.sample.filter((_, i) => i % 4 === 0);
      return {
        depth: whole.depth,
        whole: whole.dashUniforms,
        split: split.dashUniforms,
        contrast: Math.max(...red) - Math.min(...red),
        same: whole.sample.every((value, i) => value === split.sample[i]),
      };
    }, viewMode);
    expect(proof.contrast).toBeGreaterThan(100);
    expect(proof.whole).toContain(false);
    expect(proof.split).toContain(true);
    expect(proof.depth).toBe(false);
    expect(proof.same).toBe(true);
  });
}

test('preserves fractional contact rings near the chunk origin limit', async ({ page }) => {
  await runtimePage(page);
  const counts = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    const { Prisms } = lab.api;
    const worldPack = {
      ...Prisms,
      palettes: {
        ...Prisms.palettes,
        dark: { ...Prisms.palettes.dark, contact: [0, 1, 0, 1] as const },
      },
    };
    const counts: number[] = [];
    for (const viewMode of ['plan', 'isometric'] as const) {
      for (const origin of [0, 2 ** 52]) {
        const scene = lab.scene(origin, 1);
        const snapshot = lab.layout.packScene({
          ...scene,
          nodes: [
            {
              ...scene.nodes[0]!,
              footprint: [2, 2],
              ports: [{ id: 'right', side: 'uMax', u: 2, v: 1, z: 0.5 }],
            },
          ],
        });
        const engine = await new Promise<ReturnType<typeof lab.mount>>((finish) => {
          const current = lab.mount({
            scene: snapshot,
            viewMode,
            worldPack,
            onFrame: () => finish(current),
          });
          current.flyTo({ centerU: origin + 2, centerV: -origin + 2, zoom: 150 }, 0);
        });
        const { x, y } = engine.project(origin + 3, -origin + 2, viewMode === 'plan' ? 0 : 0.5, {
          x: 0,
          y: 0,
        });
        const pixels = lab.area(x - 16, y - 16, 32, 32);
        let count = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          const [red, green, blue] = [pixels[i]!, pixels[i + 1]!, pixels[i + 2]!];
          count += Number(green >= 180 && green > red + 30 && green > blue + 30);
        }
        counts.push(count);
        engine.dispose();
      }
    }
    return counts;
  });
  for (const index of [0, 2]) {
    expect(counts[index]).toBeGreaterThan(15);
    expect(counts[index + 1]).toBe(counts[index]);
  }
});

test('omits decoration pages outside the view when their fragment is still visible', async ({
  page,
}) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    const input = lab.scene(0, 10_000);
    const snapshot = lab.layout.packScene({
      ...input,
      nodes: input.nodes.map((node) => ({
        ...node,
        ports: [{ id: 'right', side: 'uMax', u: 1, v: 0.5, z: 0 }],
      })),
      placements: input.placements.map((placement, row) => ({
        ...placement,
        u: row % 2 ? 14 : 0,
        v: 6,
      })),
    });
    const engine = lab.mount({ scene: snapshot, viewMode: 'plan' });
    engine.flyTo({ centerU: 7.5, centerV: 6.5, zoom: 2500 }, 0);
  });
  await rendered(page);
  const proof = await page.evaluate(() => {
    const { engine, trace } = window.runtimeLab;
    return {
      stats: engine.getStats(),
      rows: trace.instancedRows,
      volumeDraws: trace.indexed.length,
    };
  });
  expect(proof.stats).toMatchObject({ visibleInstances: 0, detail: 'full' });
  expect(proof.volumeDraws).toBe(0);
  expect(proof.rows).toBeGreaterThan(0);
  expect(proof.rows).toBeLessThan(32);
});

test('shares immutable decoration pages and releases their meshes with the last owner', async ({
  page,
}) => {
  await runtimePage(page);
  await page.evaluate(() => {
    window.runtimeLab.mount({
      scene: window.runtimeLab.layout.packScene(window.runtimeLab.scene()),
    });
  });
  await rendered(page);
  const proof = await page.evaluate(() => {
    const { engine, layout, scene, resetTrace, trace, gl } = window.runtimeLab;
    function replace(repeated: boolean) {
      const input = scene(0, 2);
      const snapshot = layout.packScene({
        ...input,
        fragments: input.fragments.map((fragment) => ({ ...fragment, spanU: 32 })),
        nodes: input.nodes.map((node, i) => ({
          ...node,
          ports: [{ id: 'entry', side: 'vMin', u: repeated || i === 0 ? 0.25 : 0.75, v: 0, z: 0 }],
        })),
        placements: input.placements.map((placement, i) => ({ ...placement, u: 1 + 16 * i })),
      });
      resetTrace();
      engine.setScene(snapshot);
      return { created: trace.createdBuffers, deleted: trace.deletedBuffers };
    }
    const shared = replace(true);
    const distinct = replace(false);
    const again = replace(true);
    return { shared, distinct, again, error: gl.getError() };
  });
  // Each page contains one outline mesh and one contact mesh.
  expect(proof.distinct.created).toBe(proof.shared.created + 2);
  expect(proof.distinct.deleted).toBe(proof.shared.created);
  expect(proof.again.deleted).toBe(proof.distinct.created);
  expect(proof.again.created).toBe(proof.shared.created);
  expect(proof.error).toBe(0);
});

for (const adaptive of [false, true]) {
  test(`culls contact rings using the authored port height ${adaptive ? 'with LOD' : 'without LOD'}`, async ({
    page,
  }) => {
    await runtimePage(page);
    await page.evaluate((adaptive) => {
      const { api, layout, mount } = window.runtimeLab;
      const { Prisms } = api;
      // The Float32 placement height rounds down to 100_000_000, outside the view.
      const height = 100_000_003;
      const { scene } = layout.layoutGraph({
        containers: [{ id: 'P', parentId: null }],
        nodes: [
          {
            id: 'x',
            containerId: 'P',
            heightEnvelope: height,
            footprint: [2, 2],
            ports: [{ id: 'raised', side: 'uMax', u: 2, v: 1, z: height }],
          },
        ],
        landmarks: [],
        edges: [],
      });
      const snapshot = layout.packScene(scene);
      const engine = mount({
        scene: structuredClone(snapshot, { transfer: layout.getTransferList(snapshot) }),
        ...(adaptive && { lod: { maxInstances: 1_000 } }),
        worldPack: {
          ...Prisms,
          palettes: {
            ...Prisms.palettes,
            dark: { ...Prisms.palettes.dark, contact: [0, 1, 0, 1] },
          },
        },
      });
      const heightShift = Math.sqrt(1.5) * height;
      engine.flyTo({ centerU: 3 - heightShift, centerV: 2 - heightShift, zoom: 400 }, 0);
    }, adaptive);
    await rendered(page);
    const proof = await page.evaluate(() => {
      const { engine, area, submissions } = window.runtimeLab;
      const pixels = area(272, 162, 96, 96);
      let green = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const channel = pixels[i + 1]!;
        green += Number(
          channel >= 180 && channel > pixels[i]! + 30 && channel > pixels[i + 2]! + 30,
        );
      }
      return { stats: engine.getStats(), green, actual: submissions.at(-1)!.instances };
    });
    expect(proof.stats).toMatchObject({ visibleInstances: 0, state: 'ready' });
    expect(proof.green).toBeGreaterThan(30);
    expect(proof.actual).toBe(proof.stats.submittedInstances);
    if (adaptive) {
      for (const action of ['setHover', 'setFocus'] as const) {
        await expect(
          page.evaluate((action) => window.runtimeLab.engine.interaction[action]('x'), action),
        ).rejects.toThrow('Interaction target is not visible');
      }
    } else {
      expect(proof.stats.detail).toBe('full');
    }
  });
}

test('draws mandatory perimeters above optional grid lines', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const { api, layout, mount } = window.runtimeLab;
    const { Prisms } = api;
    const { scene } = layout.layoutGraph({
      containers: [
        { id: 'P', parentId: null },
        { id: 'A', parentId: 'P' },
        { id: 'B', parentId: 'P' },
      ],
      nodes: [{ id: 'x', containerId: 'A' }],
      landmarks: [],
      edges: [],
    });
    const engine = mount({
      scene: layout.packScene(scene),
      viewMode: 'plan',
      lod: { maxInstances: 1_000 },
      worldPack: {
        ...Prisms,
        palettes: {
          ...Prisms.palettes,
          dark: { ...Prisms.palettes.dark, hairline: Prisms.palettes.dark.field },
        },
        field: {
          ...Prisms.field,
          hairline: { widthCss: 4, modes: ['plan'], minCellPitchCss: 10 },
        },
      },
    });
    // The parent's u=2 grid line runs right along the left edge of A from v=2 to v=5.
    engine.flyTo({ centerU: 2, centerV: 3.5, zoom: 20 }, 0);
  });
  await rendered(page);
  const proof = await page.evaluate(async () => {
    const { api, engine, pixel, submissions, ticks } = window.runtimeLab;
    function sample() {
      return {
        perimeter: pixel(320, 210),
        field: pixel(320, 170),
        actual: submissions.at(-1)!.instances,
        reported: engine.getStats().submittedInstances,
      };
    }
    const grid = sample();
    engine.setWorldPack(api.Prisms); // No grid in plan.
    await ticks(2);
    return { grid, reference: sample() };
  });
  const { grid, reference } = proof;
  expect(grid.actual).toBe(grid.reported);
  expect(grid.actual).toBeGreaterThan(reference.actual);
  expect(reference.perimeter[0]!).toBeGreaterThan(reference.field[0]! + 80);
  expect(grid.perimeter).toEqual(reference.perimeter);
});

for (const dpr of [1, 2]) {
  test.describe(`ground and decoration at DPR ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });

    test('submits the edge of a corridor stroke outside the strict frustum', async ({ page }) => {
      await runtimePage(page);
      await page.evaluate(() => {
        const { api, layout, mount } = window.runtimeLab;
        const origin = { u: 1_000_000, v: -1_000_000 };
        const scene = layout.packScene({
          origin,
          containers: [],
          fragments: [],
          nodes: [],
          landmarks: [],
          placements: [],
          edges: [],
          routes: [],
          corridors: [
            {
              id: 'outside',
              points: [
                { u: origin.u - 0.2, v: origin.v + 1 },
                { u: origin.u - 0.2, v: origin.v + 14 },
              ],
            },
          ],
        });
        const worldPack = {
          ...api.Prisms,
          field: { ...api.Prisms.field, outlineWidthCss: 8 },
        };
        const engine = mount({ scene, worldPack, viewMode: 'plan' });
        engine.flyTo({ centerU: origin.u + 32, centerV: origin.v + 8, zoom: 10 }, 0);
      });
      await rendered(page);
      const proof = await page.evaluate(() => {
        const { engine, pixel } = window.runtimeLab;
        const { frameId, visibleInstances } = engine.getStats();
        return { frameId, visibleInstances, stroke: pixel(0.5, 210), bg: pixel(15, 210) };
      });
      expect(proof.visibleInstances).toBe(0);
      expect(proof.stroke[0]!).toBeGreaterThan(proof.bg[0]! + 100);
      await page.evaluate(() => window.runtimeLab.engine.panBy(-12, 0));
      await rendered(page, proof.frameId);
      expect(await page.evaluate(() => window.runtimeLab.pixel(0.5, 210))).toEqual(proof.bg);
    });

    test('retains the edge of an offscreen contact ring at Full detail', async ({ page }) => {
      await runtimePage(page);
      await page.evaluate(() => {
        const { api, layout, mount, scene } = window.runtimeLab;
        const fixture = scene(0, 1, -2.1);
        const snapshot = layout.packScene({
          ...fixture,
          fragments: [{ ...fixture.fragments[0]!, u: -50, spanU: 16 }],
          nodes: [
            {
              ...fixture.nodes[0]!,
              ports: [{ id: 'right', side: 'uMax', u: 1, v: 0.5, z: 0 }],
            },
          ],
        });
        const worldPack = {
          ...api.Prisms,
          field: {
            ...api.Prisms.field,
            contact: { widthCss: 3, radiusWorld: 0.4 },
          },
        };
        const engine = mount({ scene: snapshot, worldPack, viewMode: 'plan' });
        engine.flyTo({ centerU: 32, centerV: 1.5, zoom: 10 }, 0);
      });
      await rendered(page);
      const proof = await page.evaluate(() => {
        const { engine, pixel, trace } = window.runtimeLab;
        const { frameId, visibleInstances, detail } = engine.getStats();
        return {
          frameId,
          visibleInstances,
          detail,
          volumeDraws: trace.indexed.length,
          ring: pixel(3.25, 210),
          bg: pixel(15, 210),
        };
      });
      expect(proof).toMatchObject({ visibleInstances: 0, detail: 'full', volumeDraws: 0 });
      expect(proof.ring[1]!).toBeGreaterThan(proof.bg[1]! + 60);
      await page.evaluate(() => {
        window.runtimeLab.engine.flyTo({ centerU: 320 / 7, centerV: 1.5, zoom: 7 }, 0);
      });
      await rendered(page, proof.frameId);
      expect(
        await page.evaluate(() => {
          const { engine, pixel } = window.runtimeLab;
          const { visibleInstances, detail } = engine.getStats();
          return { visibleInstances, detail, atRing: pixel(2, 210) };
        }),
      ).toEqual({ visibleInstances: 0, detail: 'coarse', atRing: proof.bg });
    });
  });
}

test('rechecks the line program when a selected object changes height or gains focus', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const { mount, layout, scene, pack } = window.runtimeLab;
    const engine = mount({
      scene: layout.packScene(scene()),
      worldPack: pack(),
      viewMode: 'isometric',
      reducedMotion: true,
    });
    engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 64 }, 0);
  });
  await startFrames(page);
  const proof = await page.evaluate(() => {
    const { engine, gl, step, area } = window.runtimeLab;
    const draw = gl.drawArraysInstanced.bind(gl);
    const programs: boolean[] = [];
    const buffers = new Set<WebGLBuffer>();
    gl.drawArraysInstanced = (...args) => {
      // Only mutable contours reserve cut coordinates in this scene.
      if (gl.getVertexAttrib(6, gl.VERTEX_ATTRIB_ARRAY_ENABLED)) {
        const program = gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram;
        programs.push(gl.getUniformLocation(program, 'u_dash') !== null);
        buffers.add(gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING) as WebGLBuffer);
      }
      draw(...args);
    };
    const read = () => {
      programs.length = 0;
      step();
      return { programs: [...programs], pixels: area(256, 146, 128, 128) };
    };
    engine.interaction.select('test-0');
    const raised = read();
    engine.patchAttribute('test-0', 'height', 0);
    const flat = read();
    engine.patchAttribute('test-0', 'height', 1);
    const restored = read();
    const reused = buffers.size;
    engine.patchAttribute('test-0', 'height', 0);
    engine.interaction.setFocus('test-0');
    const focused = read();
    engine.interaction.setFocus(null);
    const selected = read();
    return {
      reused,
      programs: [raised, flat, restored, focused, selected].map((frame) => frame.programs),
      restored: raised.pixels.every((x, i) => x === restored.pixels[i]),
      selected: flat.pixels.every((x, i) => x === selected.pixels[i]),
      distinct: flat.pixels.some((x, i) => x !== focused.pixels[i]),
      error: gl.getError(),
    };
  });
  expect(proof).toEqual({
    reused: 1,
    programs: [[true], [false], [true], [true], [false]],
    restored: true,
    selected: true,
    distinct: true,
    error: 0,
  });
});
