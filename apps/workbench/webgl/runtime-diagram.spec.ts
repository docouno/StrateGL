import { expect, test } from '@playwright/test';
import type { PlanDiagram } from 'strategl';
import { layoutDiagram, type Footprint } from 'strategl/layout';
import { draw, fork, openDiagram, step } from './diagram-fixture.js';
import { version } from './pyramid-fixture.js';
import { runtimePage, startFrames } from './runtime-fixture.js';

test('mounts a validated plan, keeps the old frame on rejection and returns to a map', async ({
  page,
}) => {
  const diagram = draw(fork());
  await runtimePage(page, { manual: true });
  const refused = await page.evaluate((diagram) => {
    const { mount } = window.runtimeLab;
    return [
      { viewMode: 'isometric' },
      { routing: false },
      { labels: [] },
      { lod: { maxInstances: 52 } },
      { containerAccents: new Map() },
      { placement: { baseKey: 'sheet', canMove: () => true } },
    ].map((extra) => {
      try {
        mount(Object.assign({ scene: diagram }, extra) as Parameters<typeof mount>[0]).dispose();
        return false;
      } catch (e) {
        return e instanceof RangeError;
      }
    });
  }, diagram);
  expect(refused).toEqual(Array(6).fill(true));
  await page.evaluate(() => {
    const { mount, layout, scene } = window.runtimeLab;
    mount({ scene: layout.packScene(scene()), viewMode: 'isometric' });
  });
  await startFrames(page);
  const result = await page.evaluate((diagram) => {
    const { engine, step, layout, scene, pixel } = window.runtimeLab;
    engine.setScene(diagram);
    engine.interaction.select('one');
    engine.interaction.setFocus('one');
    engine.flyTo({ centerU: 0, centerV: 4, zoom: 48 }, 0);
    const before = step();
    const color = pixel(320, 210);
    const bad = structuredClone(diagram);
    Object.assign(bad.segments[0]!.from, { u: 100 });
    const rejected = [
      () => engine.setScene(bad),
      () => engine.setScene({ ...diagram, source: {} } as PlanDiagram),
      // @ts-expect-error Non-TypeScript callers must receive a synchronous rejection too.
      () => engine.setScene(diagram, { labels: [] }),
      // @ts-expect-error The strategy owns the position of every step.
      () => engine.setScene(diagram, { placement: { baseKey: 'sheet', canMove: () => true } }),
      () => engine.setLabels([]),
      () => engine.patchAttribute('one', 'value', 7),
      () => engine.setEdgeHighlight('one-join'),
      () => engine.setEdgeHighlight(null),
      () => engine.setViewMode('isometric'),
    ].map((fn) => {
      try {
        fn();
        return false;
      } catch (error) {
        return error instanceof RangeError;
      }
    });
    const unchanged = step();
    const state = {
      selection: engine.interaction.selection,
      focus: engine.interaction.focusedId,
      color: pixel(320, 210),
      point: engine.project(0, 4, 0, { x: 0, y: 0 }),
    };
    engine.setScene(layout.packScene(scene()));
    const map = step().viewMode;
    engine.setViewMode('isometric');
    const back = step().viewMode;
    engine.dispose();
    return { before, color, rejected, unchanged, state, map, back };
  }, diagram);
  expect(result.before.viewMode).toBe('plan');
  expect(result.rejected).toEqual(Array(9).fill(true));
  expect(result.unchanged.frameId).toBe(result.before.frameId);
  expect(result.state).toEqual({
    selection: ['one'],
    focus: 'one',
    color: result.color,
    point: { x: 320, y: 210 },
  });
  expect(result.map).toBe('plan');
  expect(result.back).toBe('isometric');
});

test('renders the mixed-script title and both Cyrillic exits @snapshot', async ({ page }) => {
  await openDiagram(page);
  await expect(page).toHaveScreenshot('routed-plan-cyrillic.png', {
    clip: { x: 148, y: 48, width: 240, height: 148 },
  });
});

for (const dpr of [1, 2]) {
  test.describe('plan at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    test('follows all four slopes on hover, selection and dashed focus', async ({ page }) => {
      await openDiagram(page);
      const contours = await page.evaluate(() => {
        const { engine, step, pixel } = window.runtimeLab;
        function sample() {
          const slopes = [];
          const corners = [];
          for (const sx of [-1, 1]) {
            for (const sy of [-1, 1]) {
              const line = [];
              for (let x = 16; x < 56; x++) {
                line.push(pixel(224 + sx * x, 96 + sy * (36 - x / 2)));
              }
              slopes.push(line);
              corners.push(pixel(224 + sx * 71, 96 + sy * 24), pixel(224 + sx * 48, 96 + sy * 35));
            }
          }
          return { slopes, corners };
        }
        const base = sample();
        engine.interaction.setHover('check');
        step();
        const hover = sample();
        engine.interaction.setHover(null);
        engine.interaction.select('check');
        step();
        const selection = sample();
        engine.interaction.setFocus('check');
        step();
        return { base, hover, selection, focus: sample() };
      });
      const { base, hover, selection, focus } = contours;
      for (const contour of [hover, selection, focus]) {
        expect(contour.corners).toEqual(base.corners);
        for (const [i, slope] of contour.slopes.entries()) {
          const changed = slope.filter((p, x) => p[0] !== base.slopes[i]![x]![0]).length;
          expect(changed).toBeGreaterThan(15);
          if (contour === focus) {
            expect(slope).not.toEqual(selection.slopes[i]);
          }
        }
      }
    });
    test('includes the exact diamond edge and resolves subpixel offsets', async ({ page }) => {
      // Use an exactly representable chunk anchor. Exit labels on the
      // full fork shift its anchor and hence the packed lower corner.
      const sheet = draw({
        containerId: 'sheet',
        steps: [{ ...step('check', 0, 0), shape: 'diamond', footprint: [3, 1.5], text: 'I' }],
        segments: [],
        connections: [],
      });
      await openDiagram(page, sheet);
      // Pan by a subpixel under a stationary pointer. Native mouse
      // coordinates can be quantized to whole pixels by the browser.
      for (const [x, y, centerU, centerV, zoom] of [
        [186, 79, 2, 4.75, 48],
        [18, 4, 25, 23.75, 12],
        [298, 288, -1.5 + 22 / 48, 0.75, 48],
      ] as const) {
        await page.mouse.move(x, y);
        const near = await page.evaluate(
          ({ centerU, centerV, zoom }) => {
            const { engine, step } = window.runtimeLab;
            step();
            return [0, -0.001, 0, 0.001].map((delta) => {
              engine.flyTo({ centerU: centerU + delta / zoom, centerV, zoom }, 0);
              step();
              return engine.interaction.hoveredId;
            });
          },
          { centerU, centerV, zoom },
        );
        expect(near).toEqual(['check', 'sheet', 'check', 'check']);
      }
    });

    test('draws the actual outline and text, and picks the diamond through its label', async ({
      page,
    }) => {
      await openDiagram(page);
      const sample = await page.evaluate(() => {
        const { engine, trace, step, pixel, area, submissions } = window.runtimeLab;
        const stats = engine.getStats();
        const labels = trace.labelDraws.at(-1)!;
        const ink = area(200, 86, 48, 20);
        const field = pixel(170, 70);
        const outside = pixel(159, 69);
        const inside = pixel(192, 96);
        const stroke = pixel(188, 78);
        const actual = submissions.at(-1)!.instances;
        engine.interaction.setFocus('check');
        const focused = step();
        const pattern = area(151, 59, 146, 74);
        engine.setDebug({ footprint: true, ports: true, origin: true });
        const debug = step();
        const same = area(151, 59, 146, 74).every((v, i) => pattern[i] === v);
        return {
          field,
          outside,
          inside,
          stroke,
          stats,
          actual,
          focused,
          debug,
          same,
          labels: labels.instances,
          ink: ink.some((v, i) => v !== field[i % 4]),
          uploads: trace.labelUploads,
        };
      });
      expect(sample.stats).toMatchObject({
        viewMode: 'plan',
        visibleInstances: 5,
        edgeHighlight: null,
      });
      expect(sample.stats.submittedInstances).toBe(sample.actual);
      expect(sample.labels).toBe(22);
      expect(sample.stats.submittedInstances).toBe(1 + 20 + 8 + 8 + 22);
      expect(sample.focused.submittedInstances).toBe(sample.actual + 4);
      expect(sample.debug.submittedInstances).toBe(sample.focused.submittedInstances);
      expect(sample.same).toBe(true);
      expect(sample.outside).toEqual(sample.field);
      expect(sample.inside).toEqual(sample.field);
      expect(sample.stroke).not.toEqual(sample.field);
      expect(sample.ink).toBe(true);
      expect(sample.uploads).toBe(1);
      for (const [x, y, hit] of [
        [224, 96, true],

        [162, 66, false],
        [286, 66, false],
        [162, 126, false],
        [286, 126, false],
        [224, 63, true],
        [290, 96, true],
      ] as const) {
        await page.mouse.move(x, y);
        const { hover, presented } = await page.evaluate(
          ({ x, y }) => {
            window.runtimeLab.step();
            const engine = window.runtimeLab.engine;
            const view = engine.getPresentedCamera()!;
            const picked = engine.pickPresented(view.frameId, x, y);
            return {
              hover: engine.interaction.hoveredId,
              presented: picked && 'id' in picked ? picked.id : null,
            };
          },
          { x, y },
        );
        expect(hover).toBe(hit ? 'check' : 'sheet');
        expect(presented).toBe(hit ? 'check' : 'sheet');
        await page.mouse.click(x, y);
        const selection = await page.evaluate(() => {
          window.runtimeLab.step();
          return window.runtimeLab.engine.interaction.selection;
        });
        expect(selection).toEqual([hit ? 'check' : 'sheet']);
      }
      const finish = await page.evaluate(() => {
        const { engine, trace, step } = window.runtimeLab;
        engine.setTheme('light', true);
        engine.setWorldPack(window.runtimeLab.api.Prisms);
        engine.flyTo({ centerU: 1.5, centerV: 0.75, zoom: 240 }, 0);
        const stats = step();
        return {
          stats,
          reads: trace.reads,
          frames: window.runtimeLab.frames.length,
          uploads: trace.labelUploads,
          rasters: trace.canvas2d,
        };
      });
      expect(finish.stats.idle).toBe(true);
      // The fixture reads one image per frame. Picking must add no readbacks.
      expect(finish.reads).toBe(finish.frames);
      expect(finish.uploads).toBe(1);
      expect(finish.rasters).toBe(0);
      await page.mouse.move(260, 288);
      expect(
        await page.evaluate(() => {
          window.runtimeLab.step();
          return window.runtimeLab.engine.interaction.hoveredId;
        }),
      ).toBe('check');
      await page.mouse.move(260, 218);
      expect(
        await page.evaluate(() => {
          window.runtimeLab.step();
          return window.runtimeLab.engine.interaction.hoveredId;
        }),
      ).toBe('sheet');
    });
  });
}

test('reconciles by step identity and discards a press spanning a replacement', async ({
  page,
}) => {
  const original = draw(fork());
  await openDiagram(page, original);
  const moved = draw({
    containerId: 'sheet',
    steps: [step('new', 4, 3.5), step('one', -1, 3.5)],
    connections: [],
    segments: [],
  });
  await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    engine.interaction.select('one');
    engine.interaction.setFocus('one');
    engine.interaction.setHover('two');
    step();
  });
  await page.mouse.move(416, 252);
  await page.mouse.down();
  const after = await page.evaluate((moved) => {
    const { engine, step } = window.runtimeLab;
    const { interaction } = engine;
    engine.setScene(moved);
    const hover = interaction.hoveredId;
    step();
    return {
      selected: interaction.selection,
      focused: interaction.focusedId,
      hover,
      bounds: interaction.getTarget('one')!.bounds,
      removed: interaction.getTarget('two'),
    };
  }, moved);
  expect(after).toMatchObject({
    selected: ['one'],
    focused: 'one',
    hover: null,
    removed: null,
    bounds: { minU: -2.5 },
  });
  await page.mouse.up();
  const removed = await page.evaluate(
    ({ original, moved }) => {
      const { engine, step } = window.runtimeLab;
      const { interaction } = engine;
      step();
      const before = interaction.selection;
      interaction.select('new');
      interaction.setFocus('new');
      const off = interaction.subscribe(() => {
        throw new Error('test observer');
      });
      let message = '';
      try {
        engine.setScene(original);
      } catch (e) {
        message = (e as Error).message;
      }
      off();
      const stats = step();
      const result = {
        message,
        before,
        selected: interaction.selection,
        focused: interaction.focusedId,
        removed: interaction.getTarget('new'),
        rows: stats.visibleInstances,
      };
      engine.setScene(moved);
      step();
      return { ...result, after: interaction.selection };
    },
    { original, moved },
  );
  expect(removed).toEqual({
    message: 'test observer',
    before: ['one'],
    selected: [],
    focused: null,
    removed: null,
    rows: 5,
    after: [],
  });
});

for (const control of ['selection', 'hover', 'both'] as const) {
  test(
    'synchronizes host-owned ' + control + ' after installation and ignores late replies',
    async ({ page }) => {
      await runtimePage(page, { manual: true });
      const result = await page.evaluate(
        ({ a, b, control }) => {
          const { mount } = window.runtimeLab;
          const selection = control !== 'hover';
          const hover = control !== 'selection';
          let active = {};
          const deferred: (() => void)[] = [];
          const engine = mount({
            scene: a,
            interaction: {
              ...(selection ? { selection: ['two'] } : { defaultSelection: ['two'] }),
              ...(hover ? { hover: 'two' } : { defaultHover: 'two' }),
              onSelectionChange(event) {
                if (!selection) {
                  return;
                }
                const owner = active;
                deferred.push(() => {
                  if (active === owner) {
                    engine.interaction.sync({ selection: event.next });
                  }
                });
              },
              onHoverChange(event) {
                if (!hover) {
                  return;
                }
                const owner = active;
                deferred.push(() => {
                  if (active === owner) {
                    engine.interaction.sync({ hover: event.next?.id ?? null });
                  }
                });
              },
            },
          });
          const { interaction } = engine;
          if (selection) {
            interaction.select('one');
          }
          if (hover) {
            interaction.setHover('one');
          }
          const read = () => [...interaction.selection, interaction.hoveredId];
          const states = [read()];
          for (const doc of [b, a]) {
            engine.setScene(doc);
            active = {};
            states.push(read());
            interaction.sync({
              ...(selection && {
                selection: interaction.selection.filter((id) => interaction.getTarget(id)),
              }),
              ...(hover && {
                hover:
                  (interaction.hoveredId && interaction.getTarget(interaction.hoveredId)?.id) ||
                  null,
              }),
            });
          }
          for (const confirm of deferred) {
            confirm();
          }
          states.push(read());
          return { states, proposals: deferred.length };
        },
        {
          a: draw(fork()),
          b: draw({
            containerId: 'sheet',
            steps: [step('one', 0, 0)],
            segments: [],
            connections: [],
          }),
          control,
        },
      );
      expect(result.proposals).toBe(control === 'both' ? 2 : 1);
      expect(result.states).toEqual([
        ['two', 'two'],
        control === 'both' ? ['two', 'two'] : control === 'hover' ? ['two'] : ['two', null],
        [null],
        [null],
      ]);
      await startFrames(page);
    },
  );
}

test('validates every supplied scene and allows unrelated map metadata', async ({ page }) => {
  await runtimePage(page);
  const proof = await page.evaluate(async (diagram) => {
    const { mountAsync } = await import('strategl/start');
    const { api, host, layout, scene } = window.runtimeLab;
    const map = { ...layout.packScene(scene()), kind: 'map' };
    const rejected = [];
    for (const create of [api.mount, mountAsync]) {
      for (const value of [false, 0, NaN, '', { ...diagram, schemaVersion: 1 }]) {
        try {
          (await create(host, { scene: value as PlanDiagram })).dispose();
          rejected.push(false);
        } catch (error) {
          rejected.push(error instanceof RangeError && !host.querySelector('canvas'));
        }
      }
      const engine = await create(host, { scene: map });
      engine.setScene(diagram);
      engine.setScene(map);
      engine.dispose();
    }
    return rejected;
  }, draw(fork()));
  expect(proof).toEqual(Array(10).fill(true));
});

for (const hook of ['capture', 'frame', 'reinstall'] as const) {
  test('allows a new scene during ' + hook + ' callbacks', async ({ page }) => {
    await runtimePage(page, { manual: true });
    await page.evaluate(() => {
      const { mount, layout, scene } = window.runtimeLab;
      mount({ scene: layout.packScene(scene()), viewMode: 'isometric' });
    });
    await startFrames(page);
    if (hook === 'capture') {
      await page.mouse.move(320, 210);
      await page.mouse.down();
      await page.mouse.move(321, 210);
    }
    const proof = await page.evaluate(
      ({ hook, diagram, next }) => {
        const { engine, step, canvas, trace } = window.runtimeLab;
        step();
        if (hook === 'reinstall') {
          engine.setScene(null);
        }
        let left: number | undefined;
        const swap = () => {
          left = engine.interaction.getTarget('two')?.bounds.minU;
          engine.setScene(next);
        };
        if (hook === 'capture') {
          const surface = canvas.parentElement!;
          const release = surface.releasePointerCapture.bind(surface);
          surface.releasePointerCapture = (id) => {
            surface.releasePointerCapture = release;
            release(id);
            swap();
          };
        } else {
          const request = window.requestAnimationFrame.bind(window);
          window.requestAnimationFrame = (callback) => {
            window.requestAnimationFrame = request;
            const id = request(callback);
            swap();
            return id;
          };
        }
        const before = trace.requests;
        engine.setScene(diagram);
        const requests = trace.requests - before;
        engine.flyToEntity('last', { durationMs: 0 });
        const frame = step();
        return {
          left,
          requests,
          visible: frame.visibleInstances,
          old: engine.interaction.getTarget('two'),
        };
      },
      {
        hook,
        diagram: draw(fork()),
        next: draw({
          containerId: 'sheet',
          steps: [step('last', 100, 4)],
          segments: [],
          connections: [],
        }),
      },
    );
    if (hook === 'capture') {
      await page.mouse.up();
    }
    expect(proof).toEqual({ left: 2.5, requests: 1, visible: 1, old: null });
  });
}

for (const source of ['graph', 'sheet'] as const) {
  test('keeps new pages when leaving a ' + source + ' triggers a replacement', async ({ page }) => {
    await runtimePage(page, { manual: true });
    const diagram = draw(fork());
    await page.evaluate(
      ({ source, diagram, version }) => {
        const { mount } = window.runtimeLab;
        if (source === 'sheet') {
          mount({ scene: diagram });
          return;
        }
        const input = {
          containers: [{ id: 'map', parentId: null }],
          nodes: [{ id: 'a', containerId: 'map' }],
          landmarks: [],
          edges: [],
        };
        mount({ graph: { input, version }, lod: { maxInstances: 32000 } });
      },
      { source, diagram, version },
    );
    await startFrames(page);
    if (source === 'graph') {
      await page.mouse.move(320, 210);
      await page.mouse.down();
      await page.mouse.move(321, 210);
    }
    const result = await page.evaluate(
      ({ source, diagram }) => {
        const { engine, canvas, step } = window.runtimeLab;
        let installed = false;
        const install = () => {
          engine.setScene(diagram);
          engine.setDiagramHighlight(['join-end']);
          engine.flyTo({ centerU: 2, centerV: 4.75, zoom: 36 }, 0);
          installed = true;
        };
        if (source === 'graph') {
          const surface = canvas.parentElement!;
          const release = surface.releasePointerCapture.bind(surface);
          surface.releasePointerCapture = (id) => {
            surface.releasePointerCapture = release;
            release(id);
            install();
          };
          engine.setScene({ ...diagram, geometryRevision: 2 });
        } else {
          engine.setDiagramHighlight(['check-one']);
          const cancel = window.cancelAnimationFrame.bind(window);
          window.cancelAnimationFrame = (id) => {
            window.cancelAnimationFrame = cancel;
            cancel(id);
            install();
          };
          engine.setScene(null);
        }
        const frame = step();
        engine.setDiagramHighlight([]);
        return {
          installed,
          target: engine.interaction.getTarget('check')?.id,
          visible: frame.visibleInstances,
          highlighted: frame.submittedInstances - step().submittedInstances,
        };
      },
      { source, diagram },
    );
    if (source === 'graph') {
      await page.mouse.up();
    }
    expect(result).toEqual({ installed: true, target: 'check', visible: 5, highlighted: 3 });
  });
}

test('delivers scene removals once across a nested LOD change', async ({ page }) => {
  await runtimePage(page, { manual: true });
  const observed = await page.evaluateHandle((scene) => {
    const events: string[] = [];
    window.runtimeLab.mount({
      scene,
      interaction: {
        onFocusChange: ({ source }) => events.push('focus-' + source),
        onSelectionChange: ({ source }) => events.push('selection-' + source),
        onHoverChange: ({ source }) => events.push('hover-' + source),
      },
    });
    return events;
  }, draw(fork()));
  await startFrames(page);
  const result = await observed.evaluate((events) => {
    const lab = window.runtimeLab;
    const { engine } = lab;
    engine.interaction.select('two');
    engine.interaction.setFocus('two');
    engine.interaction.setHover('two');
    lab.step();
    events.length = 0;
    const map = lab.layout.packScene(lab.scene());
    let nested = false;
    lab.afterUpload = () => {
      delete lab.afterUpload;
      nested = true;
      engine.setScene(map, { lod: { maxInstances: 32000 } });
    };
    engine.setScene(map);
    lab.step();
    return { nested, events: events.sort(), target: engine.interaction.getTarget('two') };
  });
  expect(result).toEqual({
    nested: true,
    events: ['focus-scene', 'hover-scene', 'selection-scene'],
    target: null,
  });
});

test('publishes the new targets and names together when an upload triggers focus', async ({
  page,
}) => {
  const moved = draw({
    containerId: 'sheet',
    steps: [{ ...step('one', 100, 4), text: 'Moved' }],
    segments: [],
    connections: [],
  });
  await runtimePage(page, { manual: true });
  await page.evaluate((scene) => {
    const lab = window.runtimeLab;
    lab.mount({
      scene,
      interaction: {
        onFocusChange({ next }) {
          if (next) {
            lab.engine.flyToEntity(next.id, { durationMs: 0 });
          }
        },
      },
    });
  }, draw(fork()));
  await startFrames(page);
  const proof = await page.evaluate((moved) => {
    const lab = window.runtimeLab;
    const { engine, host, step } = lab;
    const { interaction } = engine;
    const name = () =>
      host.querySelector('[role="treeitem"][aria-label]')?.getAttribute('aria-label');
    interaction.select('two');
    step();
    let during;
    lab.afterUpload = () => {
      delete lab.afterUpload;
      interaction.setFocus('one');
      during = {
        left: interaction.getTarget('one')!.bounds.minU,
        removed: interaction.getTarget('two'),
        selection: interaction.selection,
        name: name(),
      };
    };
    engine.setScene(moved);
    const frame = step();
    const point = engine.project(100, 4.5, 0, { x: 0, y: 0 });
    const renamed = structuredClone(moved);
    Object.assign(renamed.steps[0]!, { text: 'Renamed' });
    let changed = false;
    lab.afterUpload = () => {
      delete lab.afterUpload;
      changed = true;
      engine.setWorldPack(lab.api.Prisms);
    };
    engine.setScene(renamed);
    return { during, visible: frame.visibleInstances, point, changed, renamed: name() };
  }, moved);
  expect(proof.during).toEqual({ left: 98.5, removed: null, selection: [], name: 'Moved' });
  expect(proof.visible).toBe(1);
  expect(proof.point.x).toBeCloseTo(320);
  expect(proof.changed).toBe(true);
  expect(proof.renamed).toBe('Renamed');
});

test('names steps from the installed sheet unless the host supplies a name', async ({ page }) => {
  const diagram = draw(fork());
  await runtimePage(page, { manual: true });
  const names = await page.evaluate((diagram) => {
    const { mount, host } = window.runtimeLab;
    const name = () =>
      host.querySelector('[role="treeitem"][aria-label]')?.getAttribute('aria-label');
    const engine = mount({ scene: diagram });
    engine.interaction.setFocus('check');
    const initial = name();
    const next = structuredClone(diagram);
    Object.assign(next.steps[0]!, { text: 'Ready' });
    engine.setScene(next);
    const replaced = name();
    engine.dispose();
    let fail = false;
    const custom = mount({
      scene: diagram,
      accessibility: {
        describeTarget() {
          if (fail) {
            throw new Error('Description failed');
          }
          return 'Question';
        },
      },
    });
    custom.interaction.setFocus('check');
    const override = name();
    fail = true;
    let failure;
    try {
      custom.setScene(next);
    } catch (error) {
      failure = (error as Error).message;
    }
    const fallback = name();
    custom.dispose();
    return { initial, replaced, override, failure, fallback };
  }, diagram);
  expect(names).toEqual({
    initial: 'AV Йё',
    replaced: 'Ready',
    override: 'Question',
    failure: 'Description failed',
    fallback: 'Ready',
  });
});

test('loads a plan asynchronously through the public start entry point', async ({ page }) => {
  await runtimePage(page);
  const result = await page.evaluate(async (scene) => {
    const { mountAsync } = await import('strategl/start');
    const engine = await mountAsync(window.runtimeLab.host, { scene });
    const view = engine.getStats().viewMode;
    const target = engine.interaction.getTarget('join');
    engine.dispose();
    return { view, id: target?.id };
  }, draw(fork()));
  expect(result).toEqual({ view: 'plan', id: 'join' });
});

test('remembers map name visibility independently of diagram text', async ({ page }) => {
  const diagram = draw(fork());
  await openDiagram(page, diagram);
  const proof = await page.evaluate((diagram) => {
    const { engine, trace, step, layout, scene } = window.runtimeLab;
    function frame() {
      const start = trace.labelDraws.length;
      step();
      return trace.labelDraws.slice(start).map((draw) => draw.instances);
    }
    function map() {
      engine.setScene(layout.packScene(scene(0, 1)), {
        labels: [{ kind: 'node', id: 'test-0', text: 'Map', priority: 1 }],
      });
      engine.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 64 }, 0);
      return frame();
    }
    // openDiagram mounted the sheet with map names hidden.
    const before = engine.getStats().frameId;
    engine.setLabelsVisible(true);
    const extra = step().frameId - before;
    const visible = map();
    engine.setScene(diagram);
    engine.setLabelsVisible(false);
    engine.flyTo({ centerU: 2, centerV: 4.75, zoom: 48 }, 0);
    const required = frame();
    return { extra, visible, required, hidden: map() };
  }, diagram);
  // The three map glyphs also have a plaque and pointer. The sheet uses glyphs alone.
  expect(proof).toEqual({ extra: 0, visible: [3 + 2], required: [22], hidden: [] });
});

test('measures the same protected text boxes in Node and in a browser', async ({ page }) => {
  const texts = ['AV', ' Йё ', 'Left  Right', 'Внесите changes в конфигурацию'];
  const sizes: Footprint[] = [];
  const input = fork();
  layoutDiagram(input, (sheet, { measure }) => {
    sizes.push(...texts.map(measure));
    return sheet;
  });
  await runtimePage(page);
  const measured = await page.evaluate(
    ({ input, texts }) => {
      const sizes: Footprint[] = [];
      window.runtimeLab.layout.layoutDiagram(input, (sheet, { measure }) => {
        sizes.push(...texts.map(measure));
        return sheet;
      });
      return sizes;
    },
    { input, texts },
  );
  expect(measured).toEqual(sizes);
});

test('keeps partially visible glyphs and uses the same CSS em above the reading zoom', async ({
  page,
}) => {
  await openDiagram(page);
  const proof = await page.evaluate(() => {
    const { engine, step, trace, resetTrace } = window.runtimeLab;
    function inspect(zoom: number, centerU = 0) {
      resetTrace();
      engine.flyTo({ centerU, centerV: 0.75, zoom }, 0);
      step();
      const labels = trace.labelDraws.at(-1)!;
      return {
        x: labels.rows[0]!,
        width: labels.rows[2]!,
        count: labels.instances,
        uploads: trace.labelUploads,
      };
    }
    const half = inspect(24);
    const read = inspect(48);
    const close = inspect(96);
    const clipped = inspect(96, 300 / 96);
    return { half, read, close, clipped };
  });
  expect(proof.half.width * 2).toBeCloseTo(proof.read.width);
  expect(proof.close.width).toBe(proof.read.width);
  expect(proof.clipped.width).toBe(proof.read.width);
  expect(proof.clipped.x).toBeLessThan(0);
  expect(proof.clipped.x + proof.clipped.width).toBeGreaterThan(0);
  expect(proof.clipped.count).toBeGreaterThanOrEqual(4);
  expect(proof.clipped.uploads).toBe(0);
});
