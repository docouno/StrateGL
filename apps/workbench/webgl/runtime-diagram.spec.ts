import { expect, test, type Page } from '@playwright/test';
import type { DiagramLayout, DiagramStep, PlanDiagram, Port } from 'strategl';
import { layoutDiagram } from 'strategl/layout';
import { runtimePage, startFrames } from './runtime-fixture.js';

function step(id: string, u: number, v: number, ports: Port[] = []): DiagramStep {
  return { id, u: u - 1.5, v, footprint: [3, 1], shape: 'rectangle', text: id, ports };
}
function top(): Port {
  return { id: 'in', u: 1.5, v: 0, side: 'vMin', z: 0 };
}
function down(v = 1): Port {
  return { id: 'down', u: 1.5, v, side: 'vMax', z: 0 };
}
function connection(a: string, b: string, ...segments: string[]) {
  return {
    id: a + '-' + b,
    source: { entityId: a, portId: 'down' },
    target: { entityId: b, portId: 'in' },
    segments,
    directed: true,
  };
}
function segment(id: string, x: number, y: number, u: number, v: number) {
  return { id, from: { u: x, v: y }, to: { u, v } };
}

function fork(): DiagramLayout {
  return {
    containerId: 'sheet',
    steps: [
      {
        ...step('check', 0, 0, [down(1.5), { id: 'right', u: 3, v: 0.75, z: 0, side: 'uMax' }]),
        shape: 'diamond',
        text: 'AV Йё',
        footprint: [3, 1.5],
      },
      step('one', 0, 3.5, [top(), down()]),
      step('two', 4, 3.5, [top(), down()]),
      step('join', 0, 6.5, [top(), down()]),
      step('end', 0, 8.5, [top()]),
    ],
    segments: [
      segment('a', 0, 1.5, 0, 3.5),
      segment('b', 1.5, 0.75, 4, 0.75),
      segment('c', 4, 0.75, 4, 3.5),
      segment('d', 0, 4.5, 0, 5.5),
      segment('e', 4, 4.5, 4, 5.5),
      segment('f', 4, 5.5, 0, 5.5),
      segment('g', 0, 5.5, 0, 6.5),
      segment('h', 0, 7.5, 0, 8.5),
    ],
    connections: [
      { ...connection('check', 'one', 'a'), exit: { u: -0.75, v: 2.5, text: 'Да' } },
      {
        ...connection('check', 'two', 'b', 'c'),
        source: { entityId: 'check', portId: 'right' },
        exit: { u: 2.75, v: 0.125, text: 'Нет' },
      },
      connection('one', 'join', 'd', 'g'),
      connection('two', 'join', 'e', 'f', 'g'),
      connection('join', 'end', 'h'),
    ],
  };
}

function draw(layout: DiagramLayout): PlanDiagram {
  return layoutDiagram(layout, (d) => d);
}

async function open(page: Page, diagram = draw(fork()), centerU = 2, centerV = 4.75) {
  await runtimePage(page, { manual: true });
  await page.evaluate(
    ({ diagram, centerU, centerV }) => {
      const { host, mount } = window.runtimeLab;
      host.style.height = '576px';
      const engine = mount({ scene: diagram, labelsVisible: false });
      engine.flyTo({ centerU, centerV, zoom: 48 }, 0);
    },
    { diagram, centerU, centerV },
  );
  await startFrames(page);
}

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
    ].map((extra) => {
      try {
        mount(Object.assign({ scene: diagram }, extra) as Parameters<typeof mount>[0]).dispose();
        return false;
      } catch (e) {
        return e instanceof RangeError;
      }
    });
  }, diagram);
  expect(refused).toEqual([true, true, true, true, true]);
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
      () => engine.setLabels([]),
      () => engine.patchAttribute('one', 'value', 7),
      () => engine.setEdgeHighlight('one-join'),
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
  expect(result.rejected).toEqual(Array(7).fill(true));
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

for (const dpr of [1, 2]) {
  test.describe('plan at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    test('draws the actual outline and text, and picks the diamond through its label', async ({
      page,
    }) => {
      await open(page);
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
        const hover = await page.evaluate(() => {
          window.runtimeLab.step();
          return window.runtimeLab.engine.interaction.hoveredId;
        });
        expect(hover).toBe(hit ? 'check' : 'sheet');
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
        return { stats, reads: trace.reads };
      });
      expect(finish.stats.idle).toBe(true);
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
  await open(page, original);
  const moved = draw({
    containerId: 'sheet',
    steps: [step('one', 4, 3.5), step('new', 0, 3.5)],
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
    bounds: { minU: 2.5 },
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

test('keeps partially visible glyphs and uses the same CSS em above the reading zoom', async ({
  page,
}) => {
  await open(page);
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
    const clipped = inspect(96, 320 / 96);
    return { half, read, close, clipped };
  });
  expect(proof.half.width * 2).toBeCloseTo(proof.read.width);
  expect(proof.close.width).toBe(proof.read.width);
  expect(proof.clipped.width).toBe(proof.read.width);
  expect(proof.clipped.x).toBeLessThan(0);
  expect(proof.clipped.count).toBeGreaterThanOrEqual(4);
  expect(proof.clipped.uploads).toBe(0);
});
