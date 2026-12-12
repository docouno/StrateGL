import { writeFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import type { LayoutGraph, ViewMode } from 'strategl';
import { rendered, runtimePage } from './runtime-fixture.js';
import { showPitch, summaryPage } from './runtime-summaries-fixture.js';

// Same grid inputs as the regions preset. Build them here so the probe can
// also add a third participant without a private runtime inspection hook.
function neighbors(owners: string[]): LayoutGraph {
  return {
    containers: [{ id: 'P', parentId: null }, ...owners.map((id) => ({ id, parentId: 'P' }))],
    nodes: owners.flatMap((containerId) =>
      Array.from({ length: 64 }, (_, i) => ({
        id: containerId.toLowerCase() + i,
        containerId,
        footprint: [i < 61 ? 1 : 3, 1] as const,
        heightEnvelope: i === 0 ? 4 : 1,
        attributes: { metric: Number(i === 0) },
      })),
    ),
    landmarks: [],
    edges: [],
  };
}

async function displayed(page: Page) {
  return page.evaluate(() => {
    const { engine, submissions } = window.runtimeLab;
    const { interaction } = engine;
    const { visibleInstances, deferredExpansions, submittedInstances, detail, dpr } =
      engine.getStats();
    const ids = [];
    // Probe the public acceptance boundary, including every hidden sibling.
    for (const { id } of window.summaryLab.scene.nodes) {
      try {
        interaction.setHover(id);
        ids.push(id);
      } catch (error) {
        if (!(error instanceof RangeError)) {
          throw error;
        }
      }
    }
    interaction.setHover(null);
    return {
      ids,
      visibleInstances,
      deferredExpansions,
      submittedInstances,
      detail,
      dpr,
      actual: submissions.at(-1)!.instances,
      selection: interaction.selection,
      focused: interaction.focusedId,
    };
  });
}

function ids(owner: string) {
  return Array.from({ length: 64 }, (_, i) => owner + i);
}

async function expectBudget(page: Page, limit: number) {
  const actual = await page.evaluate(() => {
    const { frames, submissions } = window.runtimeLab;
    return frames.map((stats, index) => {
      const row = submissions[index]!;
      return [stats.submittedInstances, row.instances];
    });
  });
  for (const [stats, instances] of actual) {
    expect(instances).toBe(stats);
    expect(instances).toBeLessThanOrEqual(limit);
  }
}

async function competition(page: Page, mode: ViewMode, dpr: number) {
  const maxInstances = 154;
  await summaryPage(page, {
    mode,
    pitch: 2,
    center: 'P',
    graph: neighbors(['L', 'R']),
    fullWindow: true,
    maxInstances,
  });
  // All three ground layers cost 40 rows. Each summary adds a single
  // promoted object plus 23 runs in plan, or 25 after splitting the peak run.
  const summary = mode === 'plan' ? 24 : 26;
  const oneOpen = 40 + summary + 64;
  const first = await displayed(page);
  expect(first).toMatchObject({
    ids: ['l0', 'r0'],
    actual: 40 + 2 * summary,
    visibleInstances: 2,
    deferredExpansions: 0,
    detail: 'summary',
    dpr,
  });
  await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus('L'));
  await showPitch(page, 4, 'P');
  const left = {
    ids: [...ids('l'), 'r0'],
    detail: 'mixed',
    visibleInstances: 65,
    deferredExpansions: 1,
  };
  const right = { ...left, ids: ['l0', ...ids('r')] };
  expect(await displayed(page)).toMatchObject({ ...left, focused: 'L' });
  await rendered(
    page,
    await page.evaluate(() => {
      const { engine } = window.runtimeLab;
      engine.interaction.select('l1');
      engine.interaction.setFocus(null);
      return engine.getStats().frameId;
    }),
  );
  const selected = await displayed(page);
  expect(selected).toMatchObject({ ...left, selection: ['l1'], focused: null });
  expect(selected.actual).toBe(oneOpen + (mode === 'plan' ? 4 : 6));
  // Move a fraction of a CSS pixel across the bisector. Verify the signed
  // displacement from projected centers independently of the selector.
  const shift = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const { point } = window.summaryLab;
    const distance = (id: string) => {
      const { x, y } = point(id);
      return Math.hypot(x - innerWidth / 2, y - innerHeight / 2);
    };
    engine.panBy(-0.2, 0);
    return { before: engine.getStats().frameId, left: distance('L'), right: distance('R') };
  });
  expect(shift.right).toBeLessThan(shift.left);
  await rendered(page, shift.before);
  expect(await displayed(page)).toMatchObject({
    ...left,
    selection: ['l1'],
    focused: null,
    actual: selected.actual,
  });
  await rendered(
    page,
    await page.evaluate(() => {
      const { engine } = window.runtimeLab;
      engine.interaction.setFocus('R');
      return engine.getStats().frameId;
    }),
  );
  const moved = await displayed(page);
  expect(moved).toMatchObject({ ...right, selection: ['l1'], focused: 'R' });
  const point = await page.evaluate(() => window.summaryLab.point('l1', 0.36));
  await page.mouse.click(point.x, point.y);
  expect(await page.evaluate(() => window.summaryLab.events.selection.at(-1)?.hit)).toMatchObject({
    id: 'L',
    kind: 'container',
    fragmentId: 'p:L',
  });
  await page.mouse.move(10, 10);
  // A fresh snapshot keeps the logical selection while clearing expansion history.
  await rendered(
    page,
    await page.evaluate((maxInstances) => {
      const { engine } = window.runtimeLab;
      engine.interaction.select('l1');
      engine.interaction.setFocus(null);
      engine.setScene(structuredClone(window.summaryLab.scene), { lod: { maxInstances } });
      return engine.getStats().frameId;
    }, maxInstances),
  );
  const cold = await displayed(page);
  expect(cold).toMatchObject({ ...right, selection: ['l1'], focused: null });
  expect(cold.actual).toBe(oneOpen);
  expect(moved.actual - cold.actual).toBe(8);
  // The right side no longer fits once it must show every selected outline.
  const expensive = ids('r').slice(1);
  await rendered(
    page,
    await page.evaluate((ids) => {
      const { engine } = window.runtimeLab;
      for (const id of ids) {
        engine.interaction.select(id, 'add');
      }
      engine.interaction.setFocus('R');
      return engine.getStats().frameId;
    }, expensive),
  );
  expect(await displayed(page)).toMatchObject({
    ...left,
    selection: ['l1', ...expensive],
    focused: 'R',
    actual: selected.actual + 8,
  });
  await writeFile(
    test.info().outputPath('neighbors.json'),
    JSON.stringify({ first, selected, moved, cold }, null, 2),
  );
  await expectBudget(page, maxInstances);
}

async function threeLevels(page: Page, mode: ViewMode, dpr: number) {
  const maxInstances = mode === 'plan' ? 494 : 634;
  await summaryPage(page, {
    mode,
    pitch: 2,
    center: 'P',
    graph: neighbors(['L', 'R', 'T']),
    fullWindow: true,
    maxInstances,
  });
  await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus('l0'));
  await showPitch(page, 10, 'P');
  const mixed = await displayed(page);
  expect(mixed).toMatchObject({
    detail: 'mixed',
    visibleInstances: 129,
    actual: mode === 'plan' ? 472 : 612,
    deferredExpansions: 2,
    focused: 'l0',
    dpr,
  });
  await writeFile(test.info().outputPath('mixed.json'), JSON.stringify(mixed, null, 2));
  // The center leaf R wins the next step after the focused path to L.
  expect(mixed.ids).toEqual([...ids('l'), ...ids('r'), 't0']);
  // Probe the exposed base of the detailed prism, then the same local
  // coordinates on a coarse box. Only the latter reaches the full height.
  for (const id of ['l61', 'r61']) {
    const point = await page.evaluate((id) => {
      const { engine } = window.runtimeLab;
      const { minU, minV } = engine.interaction.getTarget(id)!.bounds;
      return engine.project(minU + 0.06, minV + 0.18, 0.18, { x: 0, y: 0 });
    }, id);
    await page.mouse.click(point.x, point.y);
    const hit = await page.evaluate(() => window.summaryLab.events.selection.at(-1)?.hit);
    expect(hit).toMatchObject({ kind: 'node', id });
    if (mode === 'isometric' && hit && hit.kind === 'node') {
      expect(hit.worldPoint.z).toBeCloseTo(id === 'l61' ? 0.18 : 0.36, 4);
    }
  }
  await expectBudget(page, maxInstances);
  await rendered(
    page,
    await page.evaluate(() => {
      const { engine } = window.runtimeLab;
      engine.setScene(window.summaryLab.scene, { lod: { maxInstances: 48_000 } });
      return engine.getStats().frameId;
    }),
  );
  expect(await displayed(page)).toMatchObject({
    ids: [...ids('l'), ...ids('r'), ...ids('t')],
    detail: 'full',
    visibleInstances: 192,
    deferredExpansions: 0,
  });
  await expectBudget(page, 48_000);
}

for (const dpr of [1, 2]) {
  test.describe('local detail at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    for (const mode of ['plan', 'isometric'] as const) {
      test(
        'keeps the affordable neighbor until explicit focus moves in ' + mode,
        async ({ page }) => {
          await competition(page, mode, dpr);
        },
      );
      test('draws and picks three simultaneous levels in ' + mode, async ({ page }) => {
        await threeLevels(page, mode, dpr);
      });
    }
  });
}

// A 0.2 CSS px pan can grow the fallback perimeter before the requested
// object enters, including when it stays just outside the other axis.
for (const { focus, owner, maxInstances, centerU, zoom = 8, visible = 1, coarse } of [
  { focus: 'P', owner: 'L', maxInstances: 69, centerU: -5, zoom: 2 },
  { focus: 'n3', owner: 'P', maxInstances: 26, centerU: 7.5, zoom: 4 },
  { focus: 'n0', owner: 'P', maxInstances: 62, centerU: 0, visible: 0 },
  { focus: 'n6', owner: 'P', maxInstances: 62, centerU: 7.5 },
  { focus: 'n6', owner: 'P', maxInstances: 64, centerU: 7.5, visible: 38, coarse: true },
  { focus: 'n6', owner: 'L', maxInstances: 70, centerU: 13.5 },
  { focus: 'n6', owner: 'L', maxInstances: 72, centerU: 13.5, visible: 38, coarse: true },
]) {
  test(`reserves the incoming outline for ${owner}/${focus} at budget ${maxInstances}`, async ({
    page,
  }) => {
    await runtimePage(page);
    await page.evaluate(
      ({ owner, focus, centerU, zoom, maxInstances }) => {
        const { host, layout, mount } = window.runtimeLab;
        host.style.width = host.style.height = '100px';
        const { scene } = layout.layoutGraph({
          containers:
            owner === 'P'
              ? [{ id: 'P', parentId: null }]
              : [
                  { id: 'P', parentId: null },
                  { id: 'L', parentId: 'P' },
                ],
          nodes: Array.from({ length: focus === 'n3' ? 16 : 50 }, (_, i) => ({
            id: 'n' + i,
            containerId: owner,
            heightEnvelope: 1,
          })),
          edges: [],
          landmarks: [],
        });
        const engine = mount({
          scene: layout.packScene(scene),
          viewMode: 'plan',
          lod: { maxInstances },
        });
        engine.flyTo({ centerU, centerV: 5, zoom }, 0);
      },
      { owner, focus, centerU, zoom, maxInstances },
    );
    await rendered(page);
    const previous = await page.evaluate(
      ({ focus, centerU }) => {
        const { engine } = window.runtimeLab;
        if (focus === 'n3') {
          engine.interaction.select('P');
        }
        engine.interaction.setFocus(focus);
        engine.flyTo({ centerU, centerV: 5, zoom: 2 }, 0);
        return engine.getStats().frameId;
      },
      { focus, centerU },
    );
    await rendered(page, previous);
    const start = focus === 'n3' ? -5.525 : 0.35;
    for (const u of [start, start + 0.05, start]) {
      const before = await page.evaluate(
        (pose) => {
          const { engine } = window.runtimeLab;
          engine.flyTo(pose, 0);
          return engine.getStats().frameId;
        },
        { centerU: u, centerV: focus === 'n0' ? 14.525 : 5, zoom: 4 },
      );
      await rendered(page, before);
      const frame = await page.evaluate(() => {
        const { engine, submissions } = window.runtimeLab;
        const { detail, visibleInstances, deferredExpansions, submittedInstances } =
          engine.getStats();
        return {
          detail,
          visibleInstances,
          deferredExpansions,
          submittedInstances,
          focus: engine.interaction.focusedId,
          actual: submissions.at(-1)!.instances,
        };
      });
      expect(frame).toMatchObject({
        detail: coarse ? 'coarse' : 'summary',
        visibleInstances: visible,
        deferredExpansions: coarse ? 0 : 1,
        focus: focus === 'P' ? 'P' : owner,
        submittedInstances: frame.actual,
      });
      expect(frame.actual).toBeLessThanOrEqual(maxInstances);
      if (coarse && u > start) {
        expect(frame.actual).toBe(maxInstances);
      }
    }
  });
}

// When focus leaves the viewport, a longer ancestor outline must not evict
// the fully visible neighbor during a fraction-of-a-pixel pan.
for (const { container, maxInstances, expanded } of [
  { container: false, maxInstances: 127, expanded: false },
  { container: false, maxInstances: 128, expanded: true },
  { container: true, maxInstances: 116, expanded: false },
  { container: true, maxInstances: 128, expanded: true },
]) {
  const focus = container ? 'L' : 'l0';
  test(`reserves the fallback when ${focus} exits at budget ${maxInstances}`, async ({ page }) => {
    await runtimePage(page);
    const centerU = container ? 73 : 28.975;
    const centerV = container ? 1.025 : 9;
    await page.evaluate(
      ({ container, centerU, centerV, maxInstances }) => {
        const { host, layout, mount } = window.runtimeLab;
        host.style.width = container ? '640px' : '200px';
        host.style.height = container ? '200px' : '100px';
        const group = (id: string, count: number) =>
          Array.from({ length: count }, (_, i) => ({
            id: id.toLowerCase() + i,
            containerId: id,
            heightEnvelope: 1,
          }));
        const { scene } = layout.layoutGraph({
          containers: [
            { id: 'P', parentId: null },
            ...(container ? ['L', 'R', 'H'] : ['L', 'R']).map((id) => ({ id, parentId: 'P' })),
          ],
          nodes: [
            ...group('L', container ? 0 : 64),
            ...group('R', 20),
            ...(container
              ? [{ id: 'h', containerId: 'H', footprint: [140, 1] as const, heightEnvelope: 1 }]
              : []),
          ],
          edges: [],
          landmarks: [],
        });
        const engine = mount({
          scene: layout.packScene(scene),
          viewMode: 'plan',
          lod: { maxInstances },
        });
        engine.flyTo({ centerU, centerV, zoom: 2 }, 0);
      },
      { container, centerU, centerV, maxInstances },
    );
    await rendered(page);
    await rendered(
      page,
      await page.evaluate((id) => {
        const { engine } = window.runtimeLab;
        engine.interaction.setFocus(id);
        return engine.getStats().frameId;
      }, focus),
    );
    for (const shift of [0, 0.05, 0]) {
      const previous = await page.evaluate(
        (pose) => {
          const { engine } = window.runtimeLab;
          engine.flyTo(pose, 0);
          return engine.getStats().frameId;
        },
        {
          centerU: centerU + (container ? 0 : shift),
          centerV: centerV - (container ? shift : 0),
          zoom: 4,
        },
      );
      await rendered(page, previous);
      const frame = await page.evaluate(() => {
        const { engine, submissions } = window.runtimeLab;
        const { visibleInstances, submittedInstances, deferredExpansions } = engine.getStats();
        return {
          focus: engine.interaction.focusedId,
          visibleInstances,
          submittedInstances,
          deferredExpansions,
          actual: submissions.at(-1)!.instances,
        };
      });
      const left = container ? 1 : shift ? 57 : 64;
      expect(frame).toMatchObject({
        focus: shift ? (container ? 'P' : 'L') : focus,
        visibleInstances: left + (expanded ? 20 : 1),
        deferredExpansions: expanded ? 0 : 1,
        submittedInstances: frame.actual,
      });
      expect(frame.actual).toBeLessThanOrEqual(maxInstances);
    }
  });
}
