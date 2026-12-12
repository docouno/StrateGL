import { writeFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import type { LayoutGraph } from 'strategl/layout';
import { rendered, runtimePage } from './runtime-fixture.js';
import { summaryPage } from './runtime-summaries-fixture.js';

async function read(page: Page) {
  return page.evaluate(() => {
    const { engine, host, submissions, pixel } = window.runtimeLab;
    const {
      detail,
      submittedInstances,
      requiredInstances,
      deferredExpansions,
      visibleInstances,
      idle,
      state,
    } = engine.getStats();
    return {
      detail,
      submittedInstances,
      requiredInstances,
      deferredExpansions,
      visibleInstances,
      idle,
      state,
      actual: submissions.at(-1)!.instances,
      cleared: pixel(320, 210).every((value, i) => value === pixel(10, 10)[i]),
      focus: engine.interaction.focusedId,
      selection: engine.interaction.selection,
      active: host.querySelector('[role="application"]')!.getAttribute('aria-activedescendant'),
    };
  });
}

async function budget(page: Page, maxInstances: number) {
  const prior = await page.evaluate((maxInstances) => {
    const { engine } = window.runtimeLab;
    const { frameId } = engine.getStats();
    engine.setScene(window.summaryLab.scene, { lod: { maxInstances } });
    return frameId;
  }, maxInstances);
  await rendered(page, prior);
  return read(page);
}

async function focus(page: Page, command: 'Home' | 'Escape' | 'clear') {
  const prior = await page.evaluate(() => window.runtimeLab.engine.getStats().frameId);
  if (command === 'clear') {
    await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus(null));
  } else {
    await page.keyboard.press(command);
  }
  await rendered(page, prior);
  return read(page);
}

const single: LayoutGraph = {
  containers: [{ id: 'R', parentId: null }],
  nodes: [{ id: 'n0', containerId: 'R' }],
  edges: [],
  landmarks: [],
};

for (const selected of [false, true]) {
  test(`recovers the exact root budget with a pending focus and ${selected ? 'one selection' : 'no selection'}`, async ({
    page,
  }) => {
    await summaryPage(page, { graph: single, pitch: 2 });
    await page.getByRole('application').focus();
    if (selected) {
      const prior = await page.evaluate(() => {
        const { engine } = window.runtimeLab;
        engine.interaction.select('n0');
        return engine.getStats().frameId;
      });
      await rendered(page, prior);
    }
    // A ground quad, its four sides, one promoted node and at most one selection frame.
    const minimum = 6 + (selected ? 4 : 0);
    const selection = selected ? ['n0'] : [];
    const shown = {
      detail: 'summary',
      cleared: false,
      submittedInstances: minimum,
      actual: minimum,
      visibleInstances: 1,
      selection,
      focus: null,
      requiredInstances: null,
      deferredExpansions: 0,
      idle: true,
    };
    const empty = {
      detail: 'empty',
      cleared: true,
      submittedInstances: 0,
      actual: 0,
      visibleInstances: 0,
      selection,
      focus: null,
      active: null,
      deferredExpansions: 0,
      idle: true,
      state: 'ready',
    };
    expect(await read(page)).toMatchObject(shown);
    expect(await budget(page, minimum - 1)).toMatchObject({ ...empty, requiredInstances: minimum });
    await page.keyboard.press('Enter');
    await page.mouse.click(10, 10);
    await page.mouse.click(320, 210);
    expect(
      await page.evaluate(() => {
        const { selection, background, hover } = window.summaryLab.events;
        return [selection.length, background.length, hover.length];
      }),
    ).toEqual([Number(selected), 0, 0]);
    await page.mouse.move(10, 10);
    expect(await budget(page, minimum + 1)).toMatchObject(shown);
    expect(await budget(page, minimum)).toMatchObject(shown);
    for (const cancel of ['Escape', 'clear', null] as const) {
      expect(await focus(page, 'Home')).toMatchObject({ ...empty, requiredInstances: minimum + 4 });
      const stable = await page.evaluate(async () => {
        const { engine, ticks } = window.runtimeLab;
        const { frameId } = engine.getStats();
        await ticks(3);
        return frameId === engine.getStats().frameId;
      });
      expect(stable).toBe(true);
      if (cancel) {
        expect(await focus(page, cancel)).toMatchObject(shown);
      } else {
        expect(await budget(page, minimum + 3)).toMatchObject({
          ...empty,
          requiredInstances: minimum + 4,
        });
        expect(await budget(page, minimum + 4)).toMatchObject({
          ...shown,
          focus: 'R',
          submittedInstances: minimum + 4,
          actual: minimum + 4,
        });
      }
    }
    expect(
      await page.evaluate(() => window.summaryLab.events.focus.map((e) => e.next?.id ?? null)),
    ).toEqual(['R', null, 'R', null, 'R', null, 'R']);
    const frames = await page.evaluate(() =>
      window.runtimeLab.frames.map(
        ({ frameId, cpuFramePrepMs, submittedInstances, requiredInstances }) => ({
          frameId,
          cpuFramePrepMs,
          submittedInstances,
          requiredInstances,
        }),
      ),
    );
    await writeFile(test.info().outputPath('recovery.json'), JSON.stringify(frames, null, 2));
  });
}

test('charges only active rows across stage edits, decorations and specimen previews', async ({
  page,
}) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const { layout, mount, pack, scene } = window.runtimeLab;
    const engine = mount({
      scene: layout.packScene(scene()),
      worldPack: pack(),
      viewMode: 'isometric',
      lod: { maxInstances: 1_000 },
    });
    engine.flyTo({ centerU: 8, centerV: 8, zoom: 36 }, 0);
  });
  await rendered(page);
  const series = await page.evaluate(async () => {
    const { engine, submissions, ticks } = window.runtimeLab;
    function sample() {
      const { frameId, submittedInstances, visibleInstances, detail } = engine.getStats();
      return {
        frameId,
        submittedInstances,
        actual: submissions.at(-1)!.instances,
        visibleInstances,
        detail,
      };
    }
    const rows = [sample()];
    for (const change of [
      () => engine.patchAttribute('test-0', 'metric', 1),
      () => engine.patchAttribute('test-0', 'metric', 0),
      () => engine.interaction.select('test-0'),
      () => engine.setDebug({ footprint: true, ports: true, origin: true }),
      () => engine.interaction.setFocus('test-0'),
      () => engine.interaction.setHover('test-1'),
      () => engine.setTheme('light', true),
      () => engine.setViewMode('plan'),
      () =>
        engine.setPreviews([
          {
            key: 'preview',
            specimenId: engine.specimens[0]!.id,
            rectCss: { x: 5, y: 5, width: 96, height: 96 },
            mode: 'isometric',
          },
        ]),
    ]) {
      change();
      await ticks(2);
      rows.push(sample());
    }
    return rows;
  });
  for (const [i, row] of series.entries()) {
    expect(row).toMatchObject({ frameId: i + 1, visibleInstances: 2, detail: 'full' });
    if (i < series.length - 1) {
      expect(row.submittedInstances).toBe(row.actual);
    }
  }
  const costs = series.map(({ submittedInstances }) => submittedInstances);
  expect(costs[1]).toBe(costs[0]! + 1);
  expect(costs[2]).toBe(costs[0]);
  expect(costs[3]).toBeGreaterThan(costs[2]!);
  expect(costs[4]).toBeGreaterThan(costs[3]!);
  expect(costs[5]).toBe(costs[4]);
  expect(costs[6]).toBeGreaterThan(costs[5]!);
  expect(costs[7]).toBe(costs[6]);
  expect(costs[8]).toBeLessThan(costs[7]!);
  expect(costs[9]).toBe(costs[8]);
  expect(series[9]!.actual).toBeGreaterThan(costs[9]!);
});
