import { expect, test, type Page } from '@playwright/test';
import { runtimePage, startFrames } from './runtime-fixture.js';
import { summaryPage } from './runtime-summaries-fixture.js';
import { neighbors } from './summary-graph.js';

async function step(page: Page, ms: number, pitch?: number, center = 'n3') {
  return page.evaluate(
    ({ ms, pitch, center }) => {
      const { step, engine, submissions, host } = window.runtimeLab;
      if (pitch !== undefined) {
        window.summaryLab.pose(pitch, center);
      }
      const { frameId } = engine.getStats();
      const stats = step(ms);
      const surface = host.querySelector('[role="application"]')!;
      const active = document.getElementById(surface.getAttribute('aria-activedescendant')!);
      return {
        ...stats,
        advanced: stats.frameId - frameId,
        rows: submissions.at(-1)!.instances,
        focusedId: engine.interaction.focusedId,
        selection: engine.interaction.selection,
        hoveredId: engine.interaction.hoveredId,
        label: active?.getAttribute('aria-label'),
        selected: active?.getAttribute('aria-selected'),
        domFocus: surface === document.activeElement,
      };
    },
    { ms, pitch, center },
  );
}

async function expectIdle(page: Page) {
  const rest = await page.evaluate(async () => {
    const { trace, step, engine, ticks } = window.runtimeLab;
    const { frameId, idle } = engine.getStats();
    const { requests, draws } = trace;
    for (let i = 0; i < 3; i++) {
      await ticks(1);
      step(17);
    }
    return {
      idle,
      frames: engine.getStats().frameId - frameId,
      requests: trace.requests - requests,
      draws: trace.draws - draws,
    };
  });
  expect(rest).toEqual({ idle: true, frames: 0, requests: 0, draws: 0 });
}

const regions = {
  manual: true,
  fullWindow: true,
  format: true,
  graph: neighbors(['L', 'R']),
  maxInstances: 154,
  pitch: 2,
  center: 'l1',
};

for (const mode of ['plan', 'isometric'] as const) {
  test(`reverses from the published ${mode} weight and keeps one pointer target`, async ({
    page,
  }) => {
    await summaryPage(page, { ...regions, mode, controlled: true });
    await page.mouse.move(640, 360);
    await page.evaluate(() => {
      const { interaction } = window.runtimeLab.engine;
      interaction.sync({ hover: 'L' });
      interaction.setFocus('L');
    });
    const closed = { detail: 'summary', visibleInstances: 2, label: 'L children 1' };
    const open = { detail: 'mixed', visibleInstances: 65, label: 'L children 64' };
    for (const ms of [45, 90, 135]) {
      const active = ms > 90 ? 'b' : 'a';
      const side = active === 'a' ? closed : open;
      const weight = { weightB: ms / 180, active };
      expect(await step(page, 0, 4, 'l1')).toMatchObject({
        ...closed,
        detailTransition: null,
        idle: false,
      });
      const forward = await step(page, ms);
      expect(forward).toMatchObject({ ...side, advanced: 1, detailTransition: weight });
      const { submittedA, submittedB } = forward.detailTransition!;
      expect(Math.max(submittedA, submittedB)).toBeLessThanOrEqual(regions.maxInstances);
      expect(forward.rows).toBe(submittedA + submittedB);
      expect(forward.rows).toBe(forward.submittedInstances);
      expect(forward.rows).toBeGreaterThan(regions.maxInstances);

      const hit = await page.evaluate(
        (id) => window.runtimeLab.engine.pickPresented(id, 640, 360),
        forward.frameId,
      );
      expect(hit).toMatchObject(
        active === 'a' ? { kind: 'container', id: 'L' } : { kind: 'node', id: 'l1' },
      );
      await page.mouse.click(640, 360);
      if (active === 'b') {
        // The host can confirm hover while declining the selection proposal.
        await page.evaluate(() => window.runtimeLab.engine.interaction.sync({ hover: 'l1' }));
      }
      // Even after a long delivery gap, the reversal starts at the displayed weight.
      expect(await step(page, 250, 2, 'l1')).toMatchObject({
        ...side,
        advanced: 1,
        detailTransition: weight,
        selection: [],
      });
      if (ms > 45) {
        expect(await step(page, 45)).toMatchObject({
          ...side,
          detailTransition: { weightB: (ms - 45) / 180, active },
        });
        if (ms === 135) {
          await page.mouse.click(640, 360);
          expect(await step(page, 1)).toMatchObject({
            ...closed,
            detailTransition: { active: 'a' },
            hoveredId: 'l1',
          });
        }
      }
      expect(await step(page, ms === 135 ? 89 : 45)).toMatchObject({
        ...closed,
        detailTransition: null,
      });
    }
    expect(
      await page.evaluate(() => {
        const { hover, selection } = window.summaryLab.events;
        return {
          hover: hover.map(({ next }) => next?.id),
          clicks: selection.map(({ hit }) => hit && hit.kind !== 'background' && hit.id),
        };
      }),
    ).toEqual({ hover: ['L', 'l1', 'L'], clicks: ['L', 'L', 'l1', 'l1'] });
    await expectIdle(page);
  });
}

test('keyboard order and ARIA positions follow the active cut in both directions', async ({
  page,
}) => {
  await summaryPage(page, regions);
  await page.getByRole('application').focus();
  await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus('L'));
  const order = await page.evaluate(() => {
    // All rows fit the viewport. Read their logical coordinates independently of traversal.
    const { interaction } = window.runtimeLab.engine;
    return window.summaryLab.scene.nodes
      .filter(({ containerId }) => containerId === 'L')
      .map(({ id }) => interaction.getTarget(id)!)
      .sort((a, b) => a.bounds.minV - b.bounds.minV || a.bounds.minU - b.bounds.minU)
      .map(({ id }) => id);
  });
  await step(page, 0, 4, 'l1');
  for (const [ms, pitch, left] of [
    [90, undefined, ['l0']],
    [45, undefined, order],
    [0, 2, order],
    [45, undefined, order],
    [1, undefined, ['l0']],
  ] as const) {
    await step(page, ms, pitch, 'l1');
    const actual = await page.evaluate(() => {
      const { host, engine } = window.runtimeLab;
      const surface = host.querySelector('[role="application"]')!;
      const entries = [];
      const { nodes, containers } = window.summaryLab.scene;
      for (let i = 0; i <= nodes.length + containers.length; i++) {
        const last = engine.interaction.focusedId;
        surface.dispatchEvent(new KeyboardEvent('keydown', { key: i ? ']' : 'Home' }));
        const id = engine.interaction.focusedId;
        if (i && id === last) {
          break;
        }
        const item = document.getElementById(surface.getAttribute('aria-activedescendant')!)!;
        entries.push([
          id,
          item.getAttribute('aria-label'),
          Number(item.getAttribute('aria-level')),
          Number(item.getAttribute('aria-posinset')),
          Number(item.getAttribute('aria-setsize')),
        ]);
      }
      engine.interaction.setFocus('L');
      return entries;
    });
    expect(actual).toEqual([
      ['P', 'P children 2', 1, 1, 1],
      ['L', 'L children ' + left.length, 2, 1, 2],
      ...left.map((id, i) => [id, id + ' in L', 3, i + 1, left.length]),
      ['R', 'R children 1', 2, 2, 2],
      ['r0', 'r0 in R', 3, 1, 1],
    ]);
  }
});

for (const center of ['n3', 'n0']) {
  test(`a held press on ${center} survives only a continuously matching hit`, async ({ page }) => {
    await summaryPage(page, { manual: true, center });
    await page.mouse.move(320, 210);
    await step(page, 0, 12, center);
    const original = center === 'n0' ? center : 'A';
    expect((await step(page, 45)).hoveredId).toBe(original);
    await page.mouse.down();
    expect((await step(page, 90)).hoveredId).toBe(center);
    await step(page, 0, 0.5, center);
    expect((await step(page, 45)).hoveredId).toBe(center);
    expect((await step(page, 45)).hoveredId).toBe(original);
    await page.mouse.up();
    expect(
      await page.evaluate(() => {
        const { selection, background } = window.summaryLab.events;
        return { targets: selection.map(({ target }) => target?.id), background };
      }),
    ).toEqual({ targets: center === 'n0' ? ['n0'] : [], background: [] });
  });
}

test('a deferred release loses its peak even when the detailed side later reveals it', async ({
  page,
}) => {
  await summaryPage(page, { manual: true, center: 'n0' });
  await page.mouse.move(320, 210);
  await step(page, 0, 12, 'n0');
  await step(page, 45);
  await page.mouse.down();
  await page.evaluate(() => window.runtimeLab.engine.patchAttribute('n0', 'metric', 0));
  await page.mouse.up();
  expect(await step(page, 45)).toMatchObject({
    hoveredId: 'A',
    detailTransition: { weightB: 0.5, active: 'a' },
  });
  expect(await step(page, 45)).toMatchObject({
    hoveredId: 'n0',
    detailTransition: { weightB: 0.75, active: 'b' },
  });
  expect(await page.evaluate(() => window.summaryLab.events)).toMatchObject({
    selection: [],
    background: [],
  });
});

for (const activate of [false, true]) {
  const action = activate
    ? 'cancels focus restoration after a declined activation'
    : 'restores focus';
  test(`${action} without redirecting the selection`, async ({ page }) => {
    await summaryPage(page, {
      manual: true,
      controlled: true,
      pitch: 12,
      center: 'n3',
      format: true,
    });
    await page.getByRole('application').focus();
    await page.evaluate(() => {
      const { interaction } = window.runtimeLab.engine;
      interaction.sync({ selection: ['n3'] });
      interaction.setFocus('n3');
    });
    const object = { focusedId: 'n3', label: 'n3 in A1', selected: 'true', domFocus: true };
    const ancestor = { focusedId: 'A', label: 'A children 1', selected: 'false', domFocus: true };
    await step(page, 0, 0.5);
    expect(await step(page, 90)).toMatchObject(object);
    expect(await step(page, 45)).toMatchObject(ancestor);
    if (activate) {
      await page.keyboard.press('Enter');
    }
    await step(page, 0, 12);
    expect(await step(page, 45)).toMatchObject(ancestor);
    expect(await step(page, 1)).toMatchObject(
      activate ? { ...ancestor, label: 'A children 2' } : object,
    );
    expect(await step(page, 89)).toMatchObject({ selection: ['n3'], idle: true });
    const events = await page.evaluate(() => {
      const { focus, selection } = window.summaryLab.events;
      return {
        changes: focus.map(({ next, source }) => [source, next?.id]),
        proposals: selection.map(({ next, source }) => [source, next]),
      };
    });
    expect(events).toEqual({
      changes: [['programmatic', 'n3'], ['scene', 'A'], ...(activate ? [] : [['scene', 'n3']])],
      proposals: activate ? [['keyboard', ['A']]] : [],
    });
  });
}

test('a focus observer sees the published side and can replace it before hover delivery', async ({
  page,
}) => {
  await summaryPage(page, { manual: true, controlled: true, pitch: 12, center: 'n3' });
  await page.mouse.move(320, 210);
  const result = await page.evaluate(() => {
    const { host, engine, step, layout, scene } = window.runtimeLab;
    const lab = window.summaryLab;
    engine.interaction.sync({ hover: 'n3' });
    engine.interaction.setFocus('n3');
    lab.events.hover.length = 0;
    const seen: unknown[] = [];
    lab.observeFocus = () => {
      delete lab.observeFocus;
      const surface = host.querySelector('[role="application"]')!;
      const active = document.getElementById(surface.getAttribute('aria-activedescendant')!)!;
      seen.push({
        label: active.getAttribute('aria-label'),
        focus: engine.interaction.focusedId,
        transition: engine.getStats().detailTransition,
      });
      engine.setScene(layout.packScene(scene()));
    };
    lab.pose(0.5, 'n3');
    step();
    step(135);
    const next = step();
    return { seen, next, proposals: lab.events.hover.map(({ next }) => next?.id) };
  });
  expect(result.seen).toMatchObject([
    { focus: 'A', label: 'Container A, 1 item', transition: { active: 'b', weightB: 0.75 } },
  ]);
  expect(result.next).toMatchObject({ detailTransition: null, visibleInstances: 2 });
  expect(result.proposals).not.toContain('A');
});

test('a media change settles immediately and a motion override takes precedence', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await summaryPage(page, { manual: true, center: 'n3' });
  await page.evaluate(() => window.runtimeLab.engine.setReducedMotion('system'));
  await step(page, 0, 12);
  expect((await step(page, 45)).detailTransition?.weightB).toBe(0.25);

  async function preference(reduce: boolean) {
    const changed = await page.evaluateHandle(() => {
      const query = matchMedia('(prefers-reduced-motion: reduce)');
      const done = new Promise<void>((resolve) =>
        query.addEventListener('change', () => resolve(), { once: true }),
      );
      return { done };
    });
    await page.emulateMedia({ reducedMotion: reduce ? 'reduce' : 'no-preference' });
    await changed.evaluate(({ done }) => done);
    await changed.dispose();
  }

  await preference(true);
  expect(await step(page, 1)).toMatchObject({ detail: 'full', detailTransition: null, idle: true });
  expect(await step(page, 0, 0.5)).toMatchObject({ detail: 'summary', detailTransition: null });
  await expectIdle(page);
  await preference(false);
  expect(await step(page, 45)).toMatchObject({
    detail: 'summary',
    detailTransition: null,
    idle: true,
  });
  await step(page, 0, 12);
  expect((await step(page, 45)).detailTransition?.weightB).toBe(0.25);
  await page.evaluate(() => window.runtimeLab.engine.setReducedMotion(false));
  await preference(true);
  expect((await step(page, 45)).detailTransition?.weightB).toBe(0.5);
  await page.evaluate(() => window.runtimeLab.engine.setReducedMotion(true));
  expect(await step(page, 1)).toMatchObject({ detail: 'full', detailTransition: null });
  await expectIdle(page);
});

test('a brief motion restriction cancels only a started transition', async ({ page }) => {
  await summaryPage(page, { manual: true, center: 'n3' });
  function toggle() {
    return page.evaluate(() => {
      const { engine } = window.runtimeLab;
      engine.setReducedMotion(true);
      engine.setReducedMotion(false);
      return engine.getStats().idle;
    });
  }

  // No animation is running. A new request before the next RAF still animates.
  const idle = await toggle();
  await step(page, 0, 12);
  expect((await step(page, 45)).detailTransition?.weightB).toBe(0.25);
  expect(idle).toBe(true);
  await toggle();
  expect(await step(page, 45)).toMatchObject({
    detail: 'full',
    detailTransition: null,
    idle: true,
  });
  await expectIdle(page);

  // The return has started, even though its first weight is still zero.
  expect(await step(page, 0, 0.5)).toMatchObject({ detailTransition: null, idle: false });
  await toggle();
  expect(await step(page, 45)).toMatchObject({
    detail: 'summary',
    detailTransition: null,
    idle: true,
  });
  await expectIdle(page);
});

test('rechecks a stationary pointer when the same object changes silhouette', async ({ page }) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const { layout, scene, mount } = window.runtimeLab;
    const engine = mount({
      scene: layout.packScene(scene(0, 1)),
      viewMode: 'isometric',
      lod: { maxInstances: 100 },
      reducedMotion: false,
    });
    engine.flyTo({ centerU: -0.2, centerV: -0.2, zoom: 10 }, 0);
  });
  await startFrames(page);
  await page.evaluate(() => {
    window.runtimeLab.engine.flyTo({ centerU: -0.2, centerV: -0.2, zoom: 24 }, 0);
  });
  await step(page, 0);
  // Only the coarse shell covers the center at this fixed camera position.
  await page.mouse.move(320, 210);
  expect(await step(page, 90)).toMatchObject({
    detail: 'coarse',
    detailTransition: { weightB: 0.5, active: 'a' },
    visibleInstances: 1,
    hoveredId: 'test-0',
  });
  expect(await step(page, 1)).toMatchObject({
    detail: 'full',
    detailTransition: { active: 'b' },
    visibleInstances: 1,
    hoveredId: null,
  });
});
