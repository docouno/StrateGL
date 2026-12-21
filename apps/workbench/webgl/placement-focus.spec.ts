import { expect, test, type Page } from '@playwright/test';
import { checkErrors, placementPage, slot, step } from './placement-fixture.js';
import { runtimePage, startFrames } from './runtime-fixture.js';

test.afterEach(checkErrors);

async function move(page: Page, u: number, v: number) {
  return page.evaluate(
    (to) => {
      const result = window.runtimeLab.engine.placement!.move('n0', to);
      if (!result.ok) {
        throw new Error(result.reason);
      }
      return result.transaction;
    },
    slot(u, v),
  );
}

async function active(page: Page) {
  return page.evaluate(() => {
    const { host, engine } = window.runtimeLab;
    const surface = host.querySelector('[role="application"]')!;
    const item = document.getElementById(surface.getAttribute('aria-activedescendant')!);
    return {
      id: engine.interaction.focusedId,
      selection: engine.interaction.selection,
      selected: item?.getAttribute('aria-selected'),
      position: Number(item?.getAttribute('aria-posinset')),
      size: Number(item?.getAttribute('aria-setsize')),
      label: item?.getAttribute('aria-label'),
    };
  });
}

for (const adaptive of [false, true]) {
  test(`updates the active position and keyboard neighbors on the first frame, adaptive=${adaptive}`, async ({
    page,
  }) => {
    await runtimePage(page, { manual: true });
    await page.evaluate((adaptive) => {
      const { layout, mount } = window.runtimeLab;
      const graph = layout.layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: Array.from({ length: 64 }, (_, i) => ({ id: 'n' + i, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 64 },
      );
      // The final slot (23, 21) lies beyond the last populated chunk.
      const scene = layout.packScene(graph);
      if (scene.chunks.at(-1)!.nodes.u.length) {
        throw new Error('Expected an empty destination chunk');
      }
      const engine = mount({
        scene,
        viewMode: 'plan',
        ...(adaptive && { lod: { maxInstances: 48_000 } }),
        placement: { baseKey: 'focus', canMove: () => true },
        interaction: {
          defaultSelection: ['n1'],
          onSelectionChange() {
            throw new Error('Moving a node changed selection');
          },
        },
        accessibility: { describeTarget: ({ id, posInSet }) => id + ' at ' + posInSet },
      });
      engine.flyTo({ centerU: 12.5, centerV: 11.5, zoom: 16 }, 0);
    }, adaptive);
    await startFrames(page);
    await page.getByRole('application').focus();

    // Exercise both the cold programmatic path and the warmed traversal.
    for (const id of ['n0', 'n1']) {
      const source = id === 'n0';
      const original = source ? 1 : 2;
      const moved = source ? 64 : 1;
      await page.evaluate((id) => window.runtimeLab.engine.interaction.setFocus(id), id);
      await step(page);
      const before = await active(page);
      expect(before).toMatchObject({
        id,
        selection: ['n1'],
        selected: String(!source),
        position: original,
        size: 64,
        label: id + ' at ' + original,
      });
      const transaction = await move(page, 23, 21);
      // Neither a cold lookup nor a cached traversal can combine the old
      // frame with the accepted geometry while waiting for presentation.
      await page.keyboard.press('[');
      expect(await active(page)).toEqual(before);
      await step(page);
      const displayed = { ...before, position: moved, label: id + ' at ' + moved };
      expect(await active(page)).toEqual(displayed);

      await page.keyboard.press('Home');
      await page.keyboard.press(']');
      expect((await active(page)).id).toBe('n1');
      await page.keyboard.press('End');
      expect((await active(page)).id).toBe('n0');
      await page.keyboard.press('Shift+ArrowUp');
      const above = await page.evaluate(() => {
        const { interaction } = window.runtimeLab.engine;
        return interaction.getTarget(interaction.focusedId!)?.bounds;
      });
      expect(above).toMatchObject({ minU: 23, minV: 11 });

      await page.evaluate((id) => window.runtimeLab.engine.interaction.setFocus(id), id);
      expect(
        await page.evaluate((tx) => window.runtimeLab.engine.placement!.undo(tx), transaction),
      ).toMatchObject({ ok: true, kind: 'undo' });
      await page.keyboard.press('Home');
      expect((await active(page)).id).toBe(id);
      // Explicit host commands remain usable during this interval.
      await page.evaluate((id) => {
        const { interaction } = window.runtimeLab.engine;
        interaction.setFocus(id === 'n0' ? 'n1' : 'n0');
        interaction.setFocus(id);
      }, id);
      expect(await active(page)).toEqual(displayed);
      await step(page);
      expect(await active(page)).toEqual(before);
      await page.keyboard.press('Home');
      await page.keyboard.press(']');
      expect((await active(page)).id).toBe('n0');
      await page.keyboard.press('Shift+ArrowRight');
      expect((await active(page)).id).toBe('n1');
    }
  });
}

test('holding Escape after cancellation preserves the current active item and selection', async ({
  page,
}) => {
  await placementPage(page, { controlled: true });
  await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus('n1'));
  const before = await active(page);
  expect(await page.evaluate(() => window.runtimeLab.engine.placement!.begin('n0'))).toBeNull();
  await page.keyboard.down('Escape');
  await page.keyboard.down('Escape');
  await page.keyboard.up('Escape');
  await step(page);
  expect(await active(page)).toEqual(before);
  expect(await page.evaluate(() => window.runtimeLab.engine.placement!.cancel())).toBe(false);
  await page.keyboard.press('Escape');
  expect(await active(page)).toMatchObject({ id: null, selection: ['n1'] });
});

test('restores a hidden focus on undo until the user moves focus elsewhere', async ({ page }) => {
  await placementPage(page, { adaptive: true, mode: 'isometric' });
  await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    engine.flyTo({ centerU: 2.5, centerV: 1.5, zoom: 80 }, 0);
    engine.interaction.select('n0');
    engine.interaction.setFocus('n0');
  });
  await step(page);
  await page.getByRole('application').focus();
  for (const redirect of [false, true]) {
    const displayed = await active(page);
    expect(displayed).toMatchObject({ id: 'n0', position: 1 });
    const transaction = await move(page, 1, 19);
    await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus('n1'));
    expect(await active(page)).toMatchObject({ id: 'n1', position: 2, size: displayed.size });
    await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus('n0'));
    expect(await active(page)).toEqual(displayed);
    await step(page);
    expect(await active(page)).toMatchObject({ id: 'root', selection: ['n0'], selected: 'false' });
    if (redirect) {
      await page.keyboard.press(']');
      expect((await active(page)).id).toBe('n1');
    }
    expect(
      await page.evaluate((tx) => window.runtimeLab.engine.placement!.undo(tx), transaction),
    ).toMatchObject({ ok: true, kind: 'undo' });
    await step(page);
    expect(await active(page)).toMatchObject({
      id: redirect ? 'n1' : 'n0',
      selection: ['n0'],
      selected: String(!redirect),
    });
  }
});
