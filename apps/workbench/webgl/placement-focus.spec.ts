import { expect, test, type Page } from '@playwright/test';
import { draw, step as diagramStep } from './diagram-fixture.js';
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

for (const adaptive of [false, true]) {
  test(`switches both siblings on the accepted swap frame, adaptive=${adaptive}`, async ({
    page,
  }) => {
    await placementPage(page, { adaptive, swap: true });
    await page.getByRole('application').focus();
    const neighbor = await page.evaluate(() => {
      const { interaction } = window.runtimeLab.engine;
      const { entityId } = window.placementLab.graph.scene.placements.find(
        ({ u, v }) => u === 17 && v === 1,
      )!;
      interaction.select('n0');
      interaction.select(entityId, 'add');
      interaction.setFocus(entityId);
      return entityId;
    });
    await step(page);
    const before = await active(page);
    expect(before).toMatchObject({
      id: neighbor,
      selection: ['n0', neighbor],
      position: 9,
      selected: 'true',
    });
    const transaction = await page.evaluate((id) => {
      const result = window.runtimeLab.engine.placement!.swap('n0', id, 0);
      if (!result.ok) {
        throw new Error(result.reason);
      }
      return result.transaction;
    }, neighbor);
    await page.keyboard.press(']');
    expect(await active(page)).toEqual(before);
    await step(page);
    expect(await active(page)).toMatchObject({ ...before, position: 1 });
    await page.keyboard.press('Shift+ArrowRight');
    expect((await active(page)).id).toBe('n1');
    await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus('n0'));
    expect(await active(page)).toMatchObject({ id: 'n0', position: 9, selected: 'true' });
    expect(
      await page.evaluate((tx) => window.runtimeLab.engine.placement!.undo(tx), transaction),
    ).toMatchObject({ ok: true, kind: 'undo' });
    expect((await active(page)).position).toBe(9);
    await step(page);
    expect(await active(page)).toMatchObject({
      id: 'n0',
      position: 1,
      selection: before.selection,
    });
    await page.keyboard.press(']');
    expect((await active(page)).id).toBe('n1');
  });
}

for (const interrupt of ['undo', 'pack'] as const) {
  test('publishes the moved position before a second edit after ' + interrupt, async ({ page }) => {
    await placementPage(page);
    await page.getByRole('application').focus();
    const result = await page.evaluate(
      ({ interrupt, first, second }) => {
        const { engine, host, gl, step, api } = window.runtimeLab;
        const { interaction, placement } = engine;
        interaction.setFocus('n0');
        const before = step().frameId;
        const moved = placement!.move('n0', first);
        if (!moved.ok) {
          throw new Error(moved.reason);
        }
        const positions: number[] = [];
        const stop = interaction.subscribe(() => {
          const active = host.querySelector('[aria-activedescendant]')!;
          const item = document.getElementById(active.getAttribute('aria-activedescendant')!)!;
          positions.push(Number(item.getAttribute('aria-posinset')));
        });
        // Interrupt the first context check after the draw, before subscribers run.
        const check = gl.isContextLost.bind(gl);
        let early;
        gl.isContextLost = () => {
          if (engine.getStats().frameId > before) {
            gl.isContextLost = check;
            if (interrupt === 'pack') {
              engine.setWorldPack(api.Prisms);
            } else {
              early = placement!.undo(moved.transaction);
            }
          }
          return check();
        };
        step();
        if (interrupt === 'pack') {
          early = placement!.move('n1', second);
        }
        step();
        const accepted = placement!.move('n1', second);
        step();
        stop();
        return { positions, early, accepted };
      },
      { interrupt, first: slot(1, 19), second: slot(3, 19) },
    );
    expect(result.early).toEqual({ ok: false, reason: 'unavailable' });
    expect(result.accepted.ok).toBe(true);
    expect(result.positions).toEqual([99, 98]);
    expect(await active(page)).toMatchObject({ id: 'n0', position: 98 });
    await page.keyboard.press('Home');
    await page.keyboard.press(']');
    expect((await active(page)).id).toBe('n2');
  });
}

for (const trigger of ['description', 'announcement'] as const) {
  test(`recomputes the unpublished selection after a scene change in the ${trigger}`, async ({
    page,
  }) => {
    await placementPage(page);
    const run = await page.evaluateHandle((trigger) => {
      const lab = window.runtimeLab;
      const { scene, options, selections } = window.placementLab;
      lab.engine.dispose();
      let armed = false;
      function replace(source: string) {
        if (armed && source === trigger) {
          armed = false;
          engine.setScene(scene, { placement: { ...options, baseKey: 'final' } });
        }
      }
      const engine = lab.mount({
        scene,
        placement: options,
        interaction: { onSelectionChange: (event) => selections.push(event) },
        accessibility: {
          describeTarget(target) {
            replace('description');
            return target.id;
          },
          formatAnnouncement(event) {
            const key = engine.placement!.save().baseKey;
            replace('announcement');
            return event.type === 'select' ? key + ' ' + event.target.id : '';
          },
        },
      });
      return () => {
        const { interaction } = engine;
        interaction.setFocus('n1');
        interaction.select('n2');
        lab.step();
        selections.length = 0;
        const messages: string[] = [];
        interaction.subscribe(() => {
          messages.push(
            Array.from(lab.host.querySelectorAll('[role=status]'), (item) => item.textContent).join(
              '',
            ),
          );
        });
        lab.afterUpload = () => {
          delete lab.afterUpload;
          armed = true;
          interaction.select('n0');
        };
        engine.setScene(scene, { placement: { ...options, baseKey: 'intermediate' } });
        return { messages, selections };
      };
    }, trigger);
    await startFrames(page);
    await page.getByRole('application').focus();
    expect(await run.evaluate((command) => command())).toMatchObject({
      messages: ['final n0'],
      selections: [{ previous: ['n2'], next: ['n0'], source: 'scene', mode: 'replace' }],
    });
  });

  test(`binds the active step during replacement from the ${trigger} without recursive formatting`, async ({
    page,
  }) => {
    const diagram = draw({
      containerId: 'sheet',
      steps: [{ ...diagramStep('n0', 2, 1), text: 'Restored' }],
      segments: [],
      connections: [],
    });
    await runtimePage(page, { manual: true });
    const run = await page.evaluateHandle(
      ({ diagram, trigger }) => {
        const lab = window.runtimeLab;
        const { layout, host } = lab;
        let armed = false;
        let replacing = false;
        let recursive = false;
        const read = () => {
          const item = host.querySelector('[role="treeitem"][aria-label]');
          return [
            item?.getAttribute('aria-label'),
            item?.getAttribute('aria-posinset'),
            item?.getAttribute('aria-selected'),
          ];
        };
        let during: ReturnType<typeof read> | undefined;
        function replace(source: string) {
          recursive ||= replacing;
          if (armed && source === trigger) {
            armed = false;
            replacing = true;
            lab.afterUpload = () => {
              delete lab.afterUpload;
              engine.interaction.setFocus('n0');
              engine.interaction.select('n0');
              during = read();
            };
            engine.setScene(diagram);
            replacing = false;
          }
        }
        const engine = lab.mount({
          scene: layout.packScene(
            layout.layoutGraph({
              containers: [{ id: 'root', parentId: null }],
              nodes: ['n0', 'n1', 'n2'].map((id) => ({ id, containerId: 'root' })),
              landmarks: [],
              edges: [],
            }),
          ),
          viewMode: 'plan',
          placement: { baseKey: 'map', canMove: () => true },
          accessibility: {
            describeTarget(target) {
              replace('description');
              return 'Custom ' + target.id;
            },
            formatAnnouncement() {
              replace('announcement');
              return '';
            },
          },
        });
        return () => {
          engine.interaction.setFocus('n1');
          armed = true;
          engine.interaction.setFocus('n2');
          return { recursive, during, after: read() };
        };
      },
      { diagram, trigger },
    );
    await startFrames(page);
    await page.getByRole('application').focus();
    expect(await run.evaluate((command) => command())).toEqual({
      recursive: false,
      during: ['Restored', '1', 'true'],
      after: ['Custom n0', '1', 'true'],
    });
  });
}

test('announces the final selection when a second installation keeps it off focus', async ({
  page,
}) => {
  await placementPage(page);
  await page.getByRole('application').focus();
  const proof = await page.evaluate(() => {
    const lab = window.runtimeLab;
    const { engine, host, step } = lab;
    const { scene, options, selections } = window.placementLab;
    const { interaction } = engine;
    const live = () =>
      Array.from(host.querySelectorAll('[role="status"]'), (item) => item.textContent).join('');
    interaction.setFocus('n1');
    interaction.select('n2');
    step();
    selections.length = 0;
    const messages: string[] = [];
    interaction.subscribe(() => messages.push(live()));
    let during;
    lab.afterUpload = () => {
      delete lab.afterUpload;
      interaction.select('n0');
      engine.setScene(scene, { placement: { ...options, baseKey: 'final' } });
      during = live();
    };
    engine.setScene(scene, { placement: { ...options, baseKey: 'intermediate' } });
    step();
    return { during, messages, live: live(), selections };
  });
  const selected = 'Selected Node n0, in root. 1 item selected.';
  expect(proof).toMatchObject({
    during: '',
    messages: [selected],
    live: selected,
    selections: [{ previous: ['n2'], next: ['n0'], source: 'scene', mode: 'replace' }],
  });
  expect(await active(page)).toMatchObject({ id: 'n1', selected: 'false', selection: ['n0'] });
});

test('holding Escape after cancellation preserves the current active item and selection', async ({
  page,
}) => {
  await placementPage(page, { controlled: true });
  await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus('n1'));
  const before = await active(page);
  expect(await page.evaluate(() => window.runtimeLab.engine.placement!.begin('n0'))).toEqual({
    ok: true,
  });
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
