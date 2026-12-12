import { expect, test } from '@playwright/test';
import { rendered, runtimePage } from './runtime-fixture.js';
import { showPitch, summaryPage } from './runtime-summaries-fixture.js';
import { summaryGraph } from './summary-graph.js';

test('resolves peaks after a temporary owner edits the scene during mount', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(async (graph) => {
    const { layout, api, mount, ticks } = window.runtimeLab;
    const scene = layout.packScene(layout.layoutGraph(graph).scene);
    const other = document.createElement('div');
    document.body.append(other);
    const engine = mount({
      scene,
      summaryRegions: ['A', 'B'],
      viewMode: 'plan',
      interaction: {
        get defaultSelection() {
          const owner = api.mount(other, { scene });
          owner.patchAttribute('n0', 'metric', 0);
          owner.dispose();
          other.remove();
          return [];
        },
      },
    });
    const { minU, maxU, minV, maxV } = engine.interaction.getTarget('n0')!.bounds;
    engine.flyTo({ centerU: (minU + maxU) / 2, centerV: (minV + maxV) / 2, zoom: 5 }, 0);
    await ticks(4);
  }, summaryGraph());
  await page.mouse.move(320, 210);
  expect(await page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId)).toBe('A');
});

for (const mode of ['plan', 'isometric'] as const) {
  test(`keeps both sides of the region hysteresis band resident in ${mode}`, async ({ page }) => {
    await summaryPage(page, { mode });
    await page.evaluate(() => window.runtimeLab.resetTrace());
    for (const [extent, visible] of [
      [68.99, 2],
      [69, 13],
      [58.65, 13],
      [58.64, 2],
      [108, 13],
      [45, 2],
    ] as const) {
      await showPitch(page, extent / 9);
      const { stats, submitted } = await page.evaluate(() => {
        const { engine, trace } = window.runtimeLab;
        return {
          stats: engine.getStats(),
          submitted: trace.indexed.splice(0).reduce((sum, draw) => sum + draw.instances, 0),
        };
      });
      // One base under each promoted object in plan. In isometric mode,
      // inactive slots vanish from the draw and full nodes use three boxes.
      const expected = mode === 'plan' ? (visible === 2 ? 38 : 37) : extent === 108 ? 60 : 36;
      expect(submitted).toBe(expected);
      expect(stats, 'child extent ' + extent).toMatchObject({
        visibleInstances: visible,
        detail: extent === 108 ? 'full' : 'coarse',
        chunkUploads: 0,
      });
    }
    const proof = await page.evaluate(async () => {
      const { ticks, trace, engine } = window.runtimeLab;
      const before = engine.getStats().frameId;
      await ticks(3);
      return {
        stable: before === engine.getStats().frameId,
        idle: engine.getStats().idle,
        writes: trace.writes.length,
        reads: trace.reads,
        draws: trace.resolves,
      };
    });
    expect(proof).toEqual({ stable: true, idle: true, writes: 0, reads: 6, draws: 6 });
  });
}

test('replaces the promoted node, hover, focus and pixels in the same frame', async ({ page }) => {
  await summaryPage(page);
  await page.getByRole('application').focus();
  const point = await page.evaluate(() => {
    window.runtimeLab.engine.interaction.setFocus('n0');
    return window.summaryLab.point('n0');
  });
  await page.mouse.move(point.x, point.y);
  await expect
    .poll(() => page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId))
    .toBe('n0');
  const proof = await page.evaluate(async () => {
    const { engine, area, pixel, host, ticks, trace, resetTrace } = window.runtimeLab;
    const { interaction } = engine;
    const lab = window.summaryLab;
    function sample(id: string) {
      const { x, y } = lab.point(id);
      return pixel(x, y);
    }
    function read() {
      const activeId = host
        .querySelector('[role="application"]')!
        .getAttribute('aria-activedescendant')!;
      return {
        frameId: engine.getStats().frameId,
        active: document.getElementById(activeId)!.getAttribute('aria-label'),
        focus: interaction.focusedId,
        hover: interaction.hoveredId,
        former: sample('n0'),
        alternate: sample('n9'),
        block: sample('n3'),
        boundary: area(273, 235, 4, 10),
      };
    }
    function patch(metric: number) {
      return new Promise<ReturnType<typeof read>>((done) => {
        lab.observe = () => {
          delete lab.observe;
          done(read());
        };
        engine.patchAttribute('n0', 'metric', metric);
      });
    }
    await ticks(2);
    const before = read();
    // B occupies (2,2) to (15,13), relative to R's center (11,14) at pitch 5.
    const neighbor = area(275, 150, 65, 55);
    resetTrace();
    const demoted = await patch(0);
    const untouched = area(275, 150, 65, 55).every((byte, i) => byte === neighbor[i]);
    const promoted = await patch(1);
    await ticks(3);
    return {
      before,
      demoted,
      promoted,
      untouched,
      focus: lab.events.focus.map((event) => [event.source, event.next?.id]),
      hover: lab.events.hover.map((event) => event.next?.id),
      stats: engine.getStats(),
      draws: trace.resolves,
      reads: trace.reads,
    };
  });
  const { before, demoted, promoted } = proof;
  expect(proof).toMatchObject({
    untouched: true,
    focus: [
      ['programmatic', 'n0'],
      ['scene', 'A'],
      ['scene', 'n0'],
    ],
    hover: ['n0', 'A', 'n0'],
    stats: { idle: true, visibleInstances: 2, frameId: before.frameId + 2 },
    draws: 2,
    reads: 2,
  });
  expect(demoted).toMatchObject({
    frameId: before.frameId + 1,
    active: 'Container A, 1 item',
    focus: 'A',
    hover: 'A',
    alternate: before.former,
  });
  expect(demoted.former).not.toEqual(before.former);
  expect(demoted.alternate).not.toEqual(before.alternate);
  expect(demoted.boundary).not.toEqual(before.boundary);
  expect(promoted).toEqual({ ...before, frameId: before.frameId + 2 });
  await page.mouse.click(point.x, point.y);
  expect(await page.evaluate(() => window.summaryLab.events.selection.at(-1))).toMatchObject({
    next: ['n0'],
    hit: { kind: 'node', id: 'n0', containerId: 'A1', fragmentId: 'p:A1' },
  });
});

test('withholds hidden controlled overlays and proposes the stationary pointer target', async ({
  page,
}) => {
  await summaryPage(page, { center: 'n3', controlled: true, format: true });
  const pixels = () => page.evaluate(() => window.runtimeLab.area(287, 198, 76, 24));
  const overview = await pixels();
  await showPitch(page, 12, 'n3');
  const detail = await pixels();
  await page.mouse.move(320, 210);
  await rendered(
    page,
    await page.evaluate(() => {
      const { engine } = window.runtimeLab;
      const { frameId } = engine.getStats();
      engine.interaction.sync({ hover: 'n3', selection: ['n2'] });
      return frameId;
    }),
  );
  expect(await pixels()).not.toEqual(detail);
  await showPitch(page, 5, 'n3');
  expect(await pixels()).toEqual(overview);
  expect(
    await page.evaluate(() => {
      const { interaction } = window.runtimeLab.engine;
      return {
        hover: interaction.hoveredId,
        selection: interaction.selection,
        proposal: window.summaryLab.events.hover.at(-1),
      };
    }),
  ).toMatchObject({
    hover: 'n3',
    selection: ['n2'],
    proposal: {
      previousId: 'n3',
      next: { id: 'A' },
      hit: { kind: 'container', id: 'A', fragmentId: 'p:A' },
    },
  });
  await page.getByRole('application').focus();
  await page.evaluate(() => window.runtimeLab.engine.interaction.sync({ selection: ['n1'] }));
  expect(await page.evaluate(() => window.summaryLab.events.announcements.at(-1))).toEqual({
    type: 'selection-updated',
    selectionCount: 1,
  });
});

test('recovers the last successful region choice and latest height after a rejected draw', async ({
  page,
}) => {
  await summaryPage(page, { pitch: 12 });
  await showPitch(page, 7);
  const failed = await page.evaluate(async () => {
    const { gl, canvas, engine, ticks } = window.runtimeLab;
    const { interaction } = engine;
    interaction.setFocus('n3');
    interaction.select('n2');
    await ticks(2);
    const before = engine.getStats().frameId;
    const { x, y } = window.summaryLab.point('n3');
    const outline = window.runtimeLab.area(x - 5, y - 5, 10, 10);
    const ext = gl.getExtension('WEBGL_lose_context')!;
    const lost = new Promise((done) =>
      canvas.addEventListener('webglcontextlost', done, { once: true }),
    );
    const draw = Object.getOwnPropertyDescriptor(gl, 'drawElementsInstanced')!;
    Object.defineProperty(gl, 'drawElementsInstanced', {
      configurable: true,
      value() {
        Object.defineProperty(gl, 'drawElementsInstanced', draw);
        ext.loseContext();
      },
    });
    window.summaryLab.pose(5);
    await lost;
    engine.patchAttribute('n0', 'metric', 0);
    window.summaryLab.pose(7);
    await ticks(2);
    const result = {
      before,
      outline,
      stats: engine.getStats(),
      focus: interaction.focusedId,
      changes: window.summaryLab.events.focus.length,
    };
    ext.restoreContext();
    return result;
  });
  expect(failed).toMatchObject({
    stats: { state: 'lost', frameId: failed.before, visibleInstances: 13 },
    focus: 'n3',
    changes: 1,
  });
  await rendered(page, failed.before);
  expect(await page.evaluate(() => window.runtimeLab.engine.getStats())).toMatchObject({
    frameId: failed.before + 1,
    state: 'ready',
    visibleInstances: 13,
  });
  expect(
    await page.evaluate(() => {
      const { x, y } = window.summaryLab.point('n3');
      return window.runtimeLab.area(x - 5, y - 5, 10, 10);
    }),
  ).toEqual(failed.outline);
  await showPitch(page, 5);
  const { x, y } = await page.evaluate(() => window.summaryLab.point('n9'));
  await page.mouse.click(x, y);
  expect(await page.evaluate(() => window.summaryLab.events.selection.at(-1))).toMatchObject({
    previous: ['n2'],
    next: ['n9'],
    hit: { kind: 'node', id: 'n9', containerId: 'A2' },
  });
});

test('picks the exposed top and side of a block above a culled source chunk', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await runtimePage(page);
  // One group crosses u=16. The short node's envelope ends at z=1, but its
  // block top follows the average height of the two non-promoted nodes.
  const mean = (0.995 + 24 * 0.995) / 2;
  await page.evaluate((mean) => {
    const { scene, layout, mount, host } = window.runtimeLab;
    const input = scene(0, 3);
    const snapshot = layout.packScene({
      ...input,
      fragments: [{ ...input.fragments[0]!, u: 14, spanU: 8 }],
      nodes: input.nodes.map((node) => ({ ...node, attributes: { metric: 1 } })),
      placements: input.placements.map((p, i) => ({
        ...p,
        u: [15, 21, 16][i]!,
        v: 2,
        heightEnvelope: [1, 24, 30][i]!,
      })),
    });
    const engine = mount({
      scene: snapshot,
      summaryRegions: ['root'],
      viewMode: 'isometric',
      interaction: {
        onSelectionChange: ({ hit }) => {
          host.dataset.hit = JSON.stringify(hit);
        },
      },
    });
    const offset = Math.sqrt(1.5) * mean;
    engine.flyTo({ centerU: 15.3 - offset, centerV: 2.5 - offset, zoom: 80 }, 0);
  }, mean);
  await rendered(page);
  for (const top of [mean, (0.995 + 24 * 0.868) / 2]) {
    if (top !== mean) {
      await rendered(
        page,
        await page.evaluate(() => {
          const { engine } = window.runtimeLab;
          engine.patchAttribute('test-1', 'metric', 0.8);
          return engine.getStats().frameId;
        }),
      );
    }
    for (const [v, z] of [
      [2.5, top],
      [3, top - 1],
    ] as const) {
      const point = await page.evaluate(
        ({ v, z }) => {
          const { engine, pixel } = window.runtimeLab;
          const { x, y } = engine.project(15.3, v, z, { x: 0, y: 0 });
          const ground = engine.project(15.3, v, 1, { x: 0, y: 0 });
          return { x, y, color: pixel(x, y), background: pixel(1, 1), groundY: ground.y };
        },
        { v, z },
      );
      expect(point.groundY).toBeGreaterThan(420);
      expect(point.color).not.toEqual(point.background);
      await page.mouse.click(point.x, point.y);
      const hit = JSON.parse((await page.locator('#host').getAttribute('data-hit'))!) as {
        worldPoint: { u: number; v: number; z: number };
      };
      expect(hit).toMatchObject({ kind: 'container', id: 'root', fragmentId: 'floor' });
      expect(hit.worldPoint.u).toBeCloseTo(15.3, 1);
      expect(hit.worldPoint.v).toBeCloseTo(v, 1);
      expect(hit.worldPoint.z).toBeCloseTo(z, 1);
      await page.evaluate(() => window.runtimeLab.engine.interaction.clearSelection());
    }
  }
  // The peak starts at the closed edge of the short node in the other chunk.
  // Sample the painted interiors and pick exactly on the common boundary.
  for (const [theme, monochrome] of [
    ['dark', false],
    ['light', false],
    ['light', true],
    ['dark', true],
  ] as const) {
    await rendered(
      page,
      await page.evaluate(
        ({ theme, monochrome }) => {
          const { engine } = window.runtimeLab;
          engine.setViewMode('plan');
          engine.flyTo({ centerU: 16, centerV: 2.5, zoom: 30 }, 0);
          engine.setTheme(theme, monochrome);
          return engine.getStats().frameId;
        },
        { theme, monochrome },
      ),
    );
    const [block, peak] = await page.evaluate(() => {
      const { pixel } = window.runtimeLab;
      return [pixel(305, 210), pixel(335, 210)];
    });
    expect(peak).not.toEqual(block);
  }
  await page.mouse.click(320, 210);
  expect(errors).toEqual([]);
  expect(
    await page.evaluate(() => {
      const { engine } = window.runtimeLab;
      return {
        hover: engine.interaction.hoveredId,
        selection: engine.interaction.selection,
        mode: engine.getStats().viewMode,
      };
    }),
  ).toEqual({ hover: 'test-2', selection: ['test-2'], mode: 'plan' });
  expect(JSON.parse((await page.locator('#host').getAttribute('data-hit'))!)).toMatchObject({
    kind: 'node',
    id: 'test-2',
  });
});

test('captures region IDs once before resolving the replacement recipes', async ({ page }) => {
  await summaryPage(page, { center: 'n0' });
  const proof = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const { scene, point } = window.summaryLab;
    const summaryRegions = ['A', 'B'];
    let reads = 0;
    Object.defineProperty(summaryRegions, 0, {
      get() {
        reads++;
        engine.patchAttribute('n0', 'metric', 0);
        return 'A';
      },
    });
    const { frameId } = engine.getStats();
    engine.setScene(scene, { summaryRegions });
    return { reads, frameId, next: point('n9'), repeat: engine.patchAttribute('n0', 'metric', 0) };
  });
  expect(proof).toMatchObject({ reads: 1, repeat: null });
  await rendered(page, proof.frameId);
  const hover = () => page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId);
  await page.mouse.move(320, 210);
  await expect.poll(hover).toBe('A');
  await page.mouse.move(proof.next.x, proof.next.y);
  await expect.poll(hover).toBe('n9');
});

for (const option of ['summaryRegions', 'containerAccents'] as const) {
  test(`keeps the active scene if ${option} detaches the replacement`, async ({ page }) => {
    await summaryPage(page, { center: 'n9' });
    const proof = await page.evaluate((option) => {
      const { engine } = window.runtimeLab;
      const { scene } = window.summaryLab;
      const next = structuredClone(scene);
      const summaryRegions = ['A', 'B'];
      function detach() {
        const { buffer } = next.edgeSpans.offsets;
        structuredClone(buffer, { transfer: [buffer] });
      }
      if (option === 'summaryRegions') {
        Object.defineProperty(summaryRegions, 0, {
          get() {
            detach();
            return 'A';
          },
        });
      }
      class Accents extends Map<string, string> {
        override [Symbol.iterator]() {
          if (option === 'containerAccents') {
            detach();
          }
          return super[Symbol.iterator]();
        }
      }
      let rejected = false;
      try {
        engine.setScene(next, { summaryRegions, containerAccents: new Accents() });
      } catch (error) {
        rejected = error instanceof RangeError;
      }
      const { frameId } = engine.getStats();
      engine.patchAttribute('n0', 'metric', 0);
      return {
        frameId,
        rejected,
        active: scene.nodes[0]!.attributes['metric'],
        candidate: next.nodes[0]!.attributes['metric'],
      };
    }, option);
    expect(proof).toMatchObject({ rejected: true, active: 0, candidate: 1 });
    await rendered(page, proof.frameId);
    await page.mouse.click(320, 210);
    expect(await page.evaluate(() => window.runtimeLab.engine.interaction.selection)).toEqual([
      'n9',
    ]);
  });
}

test('validates replacement options atomically and reuses a copied list across pack changes', async ({
  page,
}) => {
  await summaryPage(page, { pitch: 12 });
  await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus('n3'));
  await showPitch(page, 5);
  const proof = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const { scene } = window.summaryLab;
    const inherited = new Array<string>(1);
    Object.setPrototypeOf(inherited, ['A']);
    const invalid = [
      null,
      new Array<string>(2),
      inherited,
      ['A', 'A'],
      ['A', 'A2'],
      ['n0'],
      ['unknown'],
    ];
    return invalid.map((list) => {
      try {
        engine.setScene(scene, { summaryRegions: list as string[] });
        return false;
      } catch {
        return true;
      }
    });
  });
  expect(proof).toEqual([true, true, true, true, true, true, true]);
  await rendered(
    page,
    await page.evaluate(() => {
      const { engine, api } = window.runtimeLab;
      const { frameId } = engine.getStats();
      const summaryRegions = ['B', 'A'];
      engine.setScene(window.summaryLab.scene, {
        summaryRegions,
        containerAccents: new Map([['A1', '#00ff00']]),
      });
      summaryRegions.length = 0;
      engine.setWorldPack(api.Prisms);
      engine.setTheme('light', true);
      return frameId;
    }),
  );
  expect(await page.evaluate(() => window.runtimeLab.engine.getStats().visibleInstances)).toBe(2);
  await showPitch(page, 12);
  expect(await page.evaluate(() => window.runtimeLab.engine.interaction.focusedId)).toBe('n3');
  await showPitch(page, 5);
  await rendered(
    page,
    await page.evaluate(() => {
      const { engine } = window.runtimeLab;
      engine.setScene(window.summaryLab.scene);
      return engine.getStats().frameId;
    }),
  );
  expect(await page.evaluate(() => window.runtimeLab.engine.getStats().visibleInstances)).toBe(36);
  expect(await page.evaluate(() => window.runtimeLab.engine.interaction.focusedId)).toBe('A');
});
