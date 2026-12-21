import { expect, test, type Page } from '@playwright/test';
import type { FocusTargetInfo } from 'strategl';
import { summaryGraph } from './summary-graph.js';
import { rendered, runtimePage } from './runtime-fixture.js';
import { showPitch, summaryPage } from './runtime-summaries-fixture.js';

async function state(page: Page) {
  return page.evaluate(() => {
    const { host, engine } = window.runtimeLab;
    const { focusedId, selection, hoveredId } = engine.interaction;
    const id = host.querySelector('[role="application"]')!.getAttribute('aria-activedescendant');
    const active = id ? document.getElementById(id) : null;
    return {
      focusedId,
      selection,
      hoveredId,
      active: active && {
        label: active.getAttribute('aria-label'),
        level: Number(active.getAttribute('aria-level')),
        pos: Number(active.getAttribute('aria-posinset')),
        size: Number(active.getAttribute('aria-setsize')),
        selected: active.getAttribute('aria-selected'),
      },
      labels: Array.from(host.querySelectorAll('[role="treeitem"]'), (item) =>
        item.getAttribute('aria-label'),
      ),
      live: Array.from(host.querySelectorAll('[role="status"]'), (item) => item.textContent).join(
        '',
      ),
    };
  });
}

async function click(page: Page, id: string): Promise<void> {
  const { x, y } = await page.evaluate((id) => window.summaryLab.point(id), id);
  await page.mouse.click(x, y);
}

test('exposes keyboard targets only at presentation boundaries', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate((graph) => {
    const { mount, layout, holdFrames } = window.runtimeLab;
    holdFrames(true);
    const engine = mount({
      scene: layout.packScene(layout.layoutGraph(graph).scene),
      lod: { maxInstances: 48_000 },
      viewMode: 'plan',
    });
    engine.flyTo({ centerU: 11, centerV: 14, zoom: 0.5 }, 0);
    engine.interaction.select('n2');
  }, summaryGraph());
  await page.getByRole('application').focus();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  expect(await state(page)).toMatchObject({ focusedId: null, active: null, selection: ['n2'] });
  await page.evaluate(() => window.runtimeLab.holdFrames(false));
  await rendered(page);
  const before = await page.evaluate(() => {
    const { engine, holdFrames } = window.runtimeLab;
    holdFrames(true);
    engine.flyTo({ centerU: 11, centerV: 14, zoom: 12 }, 0);
    return engine.getStats().frameId;
  });
  await page.keyboard.press('End');
  expect((await state(page)).focusedId).toBe('n0');
  await page.evaluate(() => window.runtimeLab.holdFrames(false));
  await rendered(page, before);
  await page.keyboard.press('End');
  expect((await state(page)).focusedId).toBe('n11');
});

test('revises traversal, positions and directions without unloading any rows', async ({ page }) => {
  await summaryPage(page, { format: true });
  await page.getByRole('application').focus();
  for (const [i, pitch] of [0.5, 12, 0.5].entries()) {
    const closed = pitch === 0.5;
    if (i > 0) {
      await showPitch(page, pitch);
    }
    const ids = [];
    for (const key of ['Home', ']', ']', ']', 'End']) {
      await page.keyboard.press(key);
      const { focusedId, active } = await state(page);
      ids.push(focusedId);
      if (focusedId === 'B') {
        expect(active).toMatchObject({ label: 'B children ' + (closed ? 1 : 24), size: 2, pos: 1 });
      } else if (focusedId === 'n12') {
        expect(active).toMatchObject({
          label: 'n12 in B',
          level: 3,
          pos: 1,
          size: closed ? 1 : 24,
        });
      } else if (focusedId === 'A') {
        expect(active?.label).toBe(closed ? 'A children 1' : 'A children 2');
      }
    }
    expect(ids).toEqual(['R', 'B', 'n12', closed ? 'A' : 'n13', closed ? 'n0' : 'n11']);
    if (closed) {
      await page.keyboard.press('Shift+ArrowUp');
      expect(['R', 'B', 'n12']).toContain((await state(page)).focusedId);
    }
  }
  expect(
    await page.evaluate(() => {
      const { interaction } = window.runtimeLab.engine;
      return ['n11', 'n35', 'A2', 'b:A'].map((id) => interaction.getTarget(id)?.id ?? null);
    }),
  ).toEqual(['n11', 'n35', 'A2', null]);
});

for (const kind of ['node', 'landmark'] as const) {
  test(`reparents only the accessible ${kind} peak across both selection paths`, async ({
    page,
  }) => {
    const graph = summaryGraph();
    const landmark = kind === 'landmark';
    const id = landmark ? 'marker' : 'n0';
    await summaryPage(page, {
      format: true,
      pitch: 0.2,
      center: id,
      graph: landmark
        ? {
            ...graph,
            landmarks: [
              { id, kind: 'test', containerId: 'A1', heightEnvelope: 10, footprint: [3, 2] },
            ],
          }
        : graph,
    });
    await page.getByRole('application').focus();
    await page.evaluate((id) => window.runtimeLab.engine.interaction.setFocus(id), id);
    for (const [i, pitch] of [0.2, 0.5, 2, 12, 2, 0.5, 0.2].entries()) {
      if (i > 0) {
        await showPitch(page, pitch, id);
      }
      const owner = pitch === 0.2 ? 'R' : pitch === 0.5 ? 'A' : 'A1';
      const label = id + ' in ' + owner;
      const size = pitch === 12 ? (landmark ? 10 : 9) : 1;
      const level = pitch === 0.2 ? 2 : pitch === 0.5 ? 3 : 4;
      const info = { id, kind, containerId: owner, fragmentId: 'p:' + owner, setSize: size, level };
      const target = { id, kind, containerId: 'A1', fragmentId: 'p:A1' };
      const before = await state(page);
      expect(before).toMatchObject({
        focusedId: id,
        active: { label, size, level, ...(landmark && pitch === 12 ? {} : { pos: 1 }) },
      });
      expect(before.labels.filter(Boolean)).toEqual([label]);
      if (owner !== 'A1') {
        expect(before.live).not.toContain('A1');
      }
      for (const source of ['keyboard', 'pointer']) {
        await page.evaluate(() => window.runtimeLab.engine.interaction.clearSelection());
        if (source === 'keyboard') {
          await page.keyboard.press('Enter');
        } else {
          await click(page, id);
        }
        expect(await state(page)).toMatchObject({
          selection: [id],
          active: { label, selected: 'true' },
          live: label,
        });
        const proof = await page.evaluate((id) => {
          const { descriptions, announcements, selection } = window.summaryLab.events;
          return {
            description: descriptions.at(-1),
            announcement: announcements.at(-1),
            selection: selection.at(-1),
            target: window.runtimeLab.engine.interaction.getTarget(id),
          };
        }, id);
        expect(proof).toMatchObject({
          description: info,
          announcement: { type: 'select', target: info, selected: true },
          selection: { source, target, hit: source === 'pointer' ? target : null },
          target,
        });
      }
    }
  });
}

test('keeps hidden selection structural and clears stale default names while blurred', async ({
  page,
}) => {
  await summaryPage(page, { pitch: 12 });
  await click(page, 'n0');
  expect((await state(page)).live).toContain('Node n0, in A1');
  await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus('n3'));
  await click(page, 'n2');
  expect((await state(page)).live).toContain('Node n2');
  await page.locator('#sentinel').focus();
  await showPitch(page, 0.5);
  const closed = await state(page);
  expect(closed).toMatchObject({
    focusedId: 'A',
    selection: ['n2'],
    active: { selected: 'false' },
  });
  expect(closed.labels.filter(Boolean)).toEqual(['Container A, 1 item']);
  expect(closed.live).toBe('');
  for (const fn of ['setHover', 'setFocus'] as const) {
    await expect(
      page.evaluate((fn) => window.runtimeLab.engine.interaction[fn]('n3'), fn),
    ).rejects.toThrow();
  }
  await showPitch(page, 12);
  expect(await state(page)).toMatchObject({ focusedId: 'n3', selection: ['n2'] });
  const result = await page.evaluate(() => {
    const { focus, selection } = window.summaryLab.events;
    return {
      changes: focus.map((event) => [event.source, event.next?.id]),
      selections: selection.length,
    };
  });
  expect(result).toEqual({
    changes: [
      ['programmatic', 'n3'],
      ['scene', 'A'],
      ['scene', 'n3'],
    ],
    selections: 2,
  });
  await showPitch(page, 0.5);
  await click(page, 'n0');
  expect((await state(page)).live).toContain('Node n0, in A.');
});

test('restores focus through visible ancestors and excludes offscreen resident rows', async ({
  page,
}) => {
  await summaryPage(page, { pitch: 12, center: 'n3', format: true });
  await page.getByRole('application').focus();
  await page.evaluate(() => {
    const { interaction } = window.runtimeLab.engine;
    interaction.select('n3');
    interaction.setFocus('n3');
  });
  for (const [pitch, expected] of [
    [0.2, 'R'],
    [0.5, 'A'],
    [2, 'A1'],
    [12, 'n3'],
  ] as const) {
    await showPitch(page, pitch, 'n3');
    expect(await state(page)).toMatchObject({ focusedId: expected, selection: ['n3'] });
  }
  await showPitch(page, 80, 'n12');
  expect(await state(page)).toMatchObject({
    focusedId: 'R',
    selection: ['n3'],
    active: { label: 'R children 1' },
  });
  await expect(
    page.evaluate(() => window.runtimeLab.engine.interaction.setFocus('n3')),
  ).rejects.toThrow();
  await showPitch(page, 12, 'n3');
  expect(await state(page)).toMatchObject({ focusedId: 'n3', active: { selected: 'true' } });
  await showPitch(page, 80, 'n12');
  await page.keyboard.press('End');
  const end = (await state(page)).focusedId;
  // At pitch 80 the 640×420 viewport ends at u=7.5, v=6.125.
  // The second row of B's first local cell runs n19, n18, n17, n16.
  expect(end).toBe('n17');
  expect(
    await page.evaluate(() => window.runtimeLab.engine.interaction.getTarget('n17')!.bounds),
  ).toMatchObject({ minU: 7, minV: 5 });
  await showPitch(page, 12, 'n3');
  expect(await state(page)).toMatchObject({ focusedId: end, selection: ['n3'] });
});

for (const controlled of [false, true]) {
  test(`cancels focus restoration on intervention with ${controlled ? 'controlled' : 'local'} selection`, async ({
    page,
  }) => {
    await summaryPage(page, { pitch: 12, controlled });
    await page.getByRole('application').focus();
    for (const [action, expected] of [
      ['none', 'n3'],
      ['confirm ancestor', 'A'],
      ['[', 'n12'],
      ['Escape', null],
      ['Enter', 'A'],
      ['Space', 'A'],
      ['already selected', 'A'],
      ['click', 'A'],
      ['clear', null],
      ['select', 'A'],
      ['replace', 'A'],
    ] as const) {
      const initial = action === 'already selected' ? 'A' : 'n2';
      await page.evaluate(
        ({ controlled, initial }) => {
          const { interaction } = window.runtimeLab.engine;
          if (controlled) {
            interaction.sync({ selection: [initial] });
          } else {
            interaction.select(initial);
          }
          interaction.setFocus('n3');
          window.summaryLab.events.selection.length = 0;
        },
        { controlled, initial },
      );
      await showPitch(page, 0.5);
      expect(await state(page)).toMatchObject({ focusedId: 'A', selection: [initial] });
      switch (action) {
        case 'none':
          break;
        case 'confirm ancestor':
          await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus('A'));
          break;
        case 'clear':
          await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus(null));
          break;
        case 'select':
          await page.evaluate(() => window.runtimeLab.engine.interaction.select('n2'));
          break;
        case 'click':
          await click(page, 'n13');
          expect(
            await page.evaluate(() => window.summaryLab.events.selection.at(-1)?.next),
          ).toEqual(['B']);
          break;
        case 'replace':
          await rendered(
            page,
            await page.evaluate(() => {
              const { engine } = window.runtimeLab;
              const { frameId } = engine.getStats();
              engine.setScene(structuredClone(window.summaryLab.scene), {
                lod: { maxInstances: 48_000 },
              });
              return frameId;
            }),
          );
          break;
        default:
          await page.keyboard.press(action === 'already selected' ? 'Enter' : action);
          if (action === 'Enter' || action === 'Space') {
            expect(await page.evaluate(() => window.summaryLab.events.selection)).toMatchObject([
              { next: ['A'], source: 'keyboard', target: { kind: 'container', id: 'A' } },
            ]);
            expect((await state(page)).selection).toEqual([controlled ? initial : 'A']);
          }
      }
      await showPitch(page, 12);
      expect((await state(page)).focusedId, action).toBe(expected);
    }
  });
}

test('publishes the new tree before callbacks and drops old hits after reentrant replacement', async ({
  page,
}) => {
  await summaryPage(page, { pitch: 12, center: 'n3' });
  await page.mouse.move(320, 210);
  await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus('n3'));
  const published = await page.evaluate(async () => {
    const { engine, host, layout, scene, ticks } = window.runtimeLab;
    await ticks(2);
    return new Promise((done) => {
      window.summaryLab.observeFocus = () => {
        delete window.summaryLab.observeFocus;
        const id = host
          .querySelector('[role="application"]')!
          .getAttribute('aria-activedescendant')!;
        done({
          focus: engine.interaction.focusedId,
          hover: engine.interaction.hoveredId,
          label: document.getElementById(id)!.getAttribute('aria-label'),
          visible: engine.getStats().visibleInstances,
        });
        engine.setScene(layout.packScene(scene()));
      };
      window.summaryLab.pose(0.5, 'n3');
    });
  });
  expect(published).toEqual({ focus: 'A', hover: 'A', label: 'Container A, 1 item', visible: 2 });
  await page.evaluate(() => window.runtimeLab.ticks(2));
  expect(await state(page)).toMatchObject({ focusedId: null, active: null });
  expect(
    await page.evaluate(() => window.summaryLab.events.hover.map((event) => event.next?.id)),
  ).not.toContain('A');
});

test('keeps hidden rows out of keyboard traversal after zoom, edits and budget changes', async ({
  page,
}) => {
  await runtimePage(page);
  const probe = await page.evaluateHandle((graph) => {
    const { host, layout, mount } = window.runtimeLab;
    const nodes = [
      ...graph.nodes,
      ...Array.from({ length: 64 }, (_, i) => ({ id: 'extra' + i, containerId: 'A1' })),
    ];
    const scene = layout.packScene(layout.layoutGraph({ ...graph, nodes }).scene);
    const engine = mount({ scene, viewMode: 'plan' });
    const surface = host.querySelector<HTMLElement>('[role="application"]')!;
    surface.focus();
    // A cold traversal allocates one coordinate per navigable object for each
    // axis. Count full-size columns even when the engine has captured the rows.
    function home() {
      const original = window.Float64Array;
      let fullColumns = 0;
      window.Float64Array = new Proxy(original, {
        construct(target, args) {
          if (args[0] === nodes.length) {
            fullColumns++;
          }
          return Reflect.construct(target, args) as Float64Array;
        },
      });
      try {
        surface.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', cancelable: true }));
        if (engine.interaction.focusedId === null) {
          throw new Error('Home did not focus a visible target');
        }
        return fullColumns;
      } finally {
        window.Float64Array = original;
      }
    }
    const changes = {
      grouped: () => {
        engine.setScene(scene, { lod: { maxInstances: 48_000 } });
        engine.flyTo({ centerU: 11, centerV: 14, zoom: 0.1 }, 0);
      },
      expanded: () => engine.flyTo({ centerU: 11, centerV: 14, zoom: 80 }, 0),
      collapsed: () => engine.flyTo({ centerU: 11, centerV: 14, zoom: 0.1 }, 0),
      promoted: () => engine.patchAttribute('n0', 'metric', 0),
      rebudgeted: () => engine.setScene(scene, { lod: { maxInstances: 64_000 } }),
    };
    return { home, changes };
  }, summaryGraph());
  await rendered(page);
  const builds: Record<string, number> = { ordinary: await probe.evaluate(({ home }) => home()) };
  for (const step of ['grouped', 'expanded', 'collapsed', 'promoted', 'rebudgeted'] as const) {
    const before = await probe.evaluate(({ changes }, step) => {
      const { frameId } = window.runtimeLab.engine.getStats();
      changes[step]();
      return frameId;
    }, step);
    await rendered(page, before);
    builds[step] = await probe.evaluate(({ home }) => home());
  }
  expect(builds).toEqual({
    ordinary: 2,
    grouped: 0,
    expanded: 0,
    collapsed: 0,
    promoted: 0,
    rebudgeted: 0,
  });
});

test('refreshes a warm traversal when a focus listener reinstalls the same snapshot', async ({
  page,
}) => {
  await summaryPage(page);
  await page.getByRole('application').focus();
  await page.keyboard.press('Home');
  await page.evaluate(() => {
    const { scene } = window.summaryLab;
    const { engine } = window.runtimeLab;
    window.summaryLab.observeFocus = () => {
      delete window.summaryLab.observeFocus;
      engine.setScene(structuredClone(scene), { lod: { maxInstances: 48_000 } });
      engine.setScene(scene, { lod: { maxInstances: 48_000 } });
    };
  });
  await page.keyboard.press(']');
  expect(await page.evaluate(() => window.summaryLab.observeFocus === undefined)).toBe(true);
  await expect
    .poll(() => state(page))
    .toMatchObject({
      focusedId: 'B',
      active: { label: 'Container B, 1 item' },
    });
  await page.keyboard.press('End');
  expect(await state(page)).toMatchObject({
    focusedId: 'n0',
    active: { label: 'Node n0, in A', level: 3, size: 1 },
  });
});

test('publishes the collapsed tree after a nested selection sync in describeTarget', async ({
  page,
}) => {
  await runtimePage(page);
  const probe = await page.evaluateHandle((graph) => {
    const { host, layout, mount } = window.runtimeLab;
    const events: string[] = [];
    let synced = false;
    const engine = mount({
      scene: layout.packScene(layout.layoutGraph(graph).scene),
      lod: { maxInstances: 48_000 },
      viewMode: 'plan',
      interaction: {
        selection: ['n2'],
        onFocusChange: ({ source, next }) => events.push(source + ' ' + next?.id),
        onSelectionChange: () => events.push('selection'),
      },
      accessibility: {
        describeTarget(target) {
          if (!synced && target.id === 'A') {
            synced = true;
            engine.interaction.sync({ selection: ['A'] });
          }
          return target.id;
        },
      },
    });
    engine.flyTo({ centerU: 11, centerV: 14, zoom: 12 }, 0);
    const surface = host.querySelector<HTMLElement>('[role="application"]')!;
    function readActive() {
      const { focusedId, selection } = engine.interaction;
      const active = document.getElementById(surface.getAttribute('aria-activedescendant')!);
      return {
        focusedId,
        selection,
        label: active?.getAttribute('aria-label'),
        level: active?.getAttribute('aria-level'),
        selected: active?.getAttribute('aria-selected'),
      };
    }
    const observations: ReturnType<typeof readActive>[] = [];
    function collapse() {
      surface.focus();
      engine.interaction.setFocus('n3');
      engine.interaction.subscribe(() => {
        events.push('subscribe');
        observations.push(readActive());
      });
      const { frameId } = engine.getStats();
      engine.flyTo({ centerU: 11, centerV: 14, zoom: 0.5 }, 0);
      return frameId;
    }
    return { collapse, events, observations };
  }, summaryGraph());
  await rendered(page);
  await rendered(page, await probe.evaluate(({ collapse }) => collapse()));
  const result = await probe.evaluate(({ events, observations }) => ({ events, observations }));
  expect(result).toEqual({
    events: ['programmatic n3', 'subscribe', 'scene A'],
    observations: [{ focusedId: 'A', selection: ['A'], label: 'A', level: '2', selected: 'true' }],
  });
});

for (const action of ['setFocus', 'sync'] as const) {
  test(`updates ARIA between subscribers when the first calls ${action} on collapse`, async ({
    page,
  }) => {
    await summaryPage(page, { pitch: 12, controlled: true, format: true });
    await page.getByRole('application').focus();
    const observations = await page.evaluateHandle((action) => {
      const { engine, host } = window.runtimeLab;
      const { interaction } = engine;
      const surface = host.querySelector('[role="application"]')!;
      interaction.sync({ selection: ['n2', 'n3'] });
      interaction.setFocus('n3');
      const unsubscribe = interaction.subscribe(() => {
        if (interaction.focusedId === 'A') {
          unsubscribe();
          if (action === 'setFocus') {
            interaction.setFocus('B');
          } else {
            interaction.sync({ selection: ['A'] });
          }
        }
      });
      function read() {
        const active = document.getElementById(surface.getAttribute('aria-activedescendant')!);
        return {
          focusedId: interaction.focusedId,
          selection: interaction.selection,
          label: active?.getAttribute('aria-label'),
          selected: active?.getAttribute('aria-selected'),
        };
      }
      const seen: ReturnType<typeof read>[] = [];
      interaction.subscribe(() => seen.push(read()));
      return seen;
    }, action);
    await showPitch(page, 0.5);
    expect(await observations.jsonValue()).toEqual([
      action === 'setFocus'
        ? { focusedId: 'B', selection: ['n2', 'n3'], label: 'B children 1', selected: 'false' }
        : { focusedId: 'A', selection: ['A'], label: 'A children 1', selected: 'true' },
    ]);
  });
}

for (const source of ['select', 'focus', 'sort before focus', 'both formatters'] as const) {
  test(`announces a peak toggle through selection normalization in ${source}`, async ({ page }) => {
    await runtimePage(page);
    await page.evaluate(
      ({ graph, source }) => {
        const { layout, mount } = window.runtimeLab;
        const engine = mount({
          scene: layout.packScene(layout.layoutGraph(graph).scene),
          lod: { maxInstances: 48_000 },
          viewMode: 'plan',
          interaction: {
            selection: source === 'both formatters' ? ['n0', 'n3', 'n2'] : ['n0', 'n2', 'n3'],
            onSelectionChange: ({ next }) => engine.interaction.sync({ selection: next }),
          },
          accessibility: {
            formatAnnouncement(event) {
              const { interaction } = engine;
              if (event.type === 'focus' && event.target.selected && source === 'both formatters') {
                interaction.sync({
                  selection: ['n0', ...interaction.selection.filter((id) => id !== 'n0')],
                });
              }
              const sortOn = source === 'sort before focus' ? 'select' : source;
              if (
                event.type === sortOn &&
                event.target.selected &&
                interaction.selection[0] !== 'n0'
              ) {
                interaction.sync({ selection: ['n0', 'n2', 'n3'] });
                return 'stale';
              }
              if (event.type !== 'select' || event.target.kind !== 'node') {
                return '';
              }
              if (source !== 'select' && event.selected) {
                if (source === 'both formatters' && interaction.focusedId === event.target.id) {
                  interaction.sync({ selection: [...interaction.selection].sort() });
                } else {
                  interaction.setFocus(event.target.id);
                }
              }
              return (
                (event.selected ? 'Selected ' : 'Deselected ') +
                event.target.id +
                ' in ' +
                event.target.containerId
              );
            },
          },
        });
        engine.flyTo({ centerU: 11, centerV: 14, zoom: 0.5 }, 0);
      },
      { graph: summaryGraph(), source },
    );
    await rendered(page);
    await page.getByRole('application').focus();
    await page.evaluate(
      (id) => window.runtimeLab.engine.interaction.setFocus(id),
      source === 'select' ? 'n0' : 'A',
    );
    async function toggle() {
      if (source === 'select') {
        await page.keyboard.press('Shift+Enter');
      } else {
        await page.evaluate(() => window.runtimeLab.engine.interaction.select('n0', 'toggle'));
      }
    }
    await toggle();
    expect(await state(page)).toMatchObject({
      selection: source === 'both formatters' ? ['n3', 'n2'] : ['n2', 'n3'],
      active: { selected: 'false' },
      live: 'Deselected n0 in A',
    });
    await toggle();
    expect(await state(page)).toMatchObject({
      focusedId: 'n0',
      selection: ['n0', 'n2', 'n3'],
      active: { selected: 'true' },
      live: 'Selected n0 in A',
    });
  });
}

test('preserves Enter intent when describing the new focus redirects it', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate((graph) => {
    const { layout, mount } = window.runtimeLab;
    const engine = mount({
      scene: layout.packScene(layout.layoutGraph(graph).scene),
      viewMode: 'plan',
      lod: { maxInstances: 48_000 },
      interaction: {
        selection: ['n0', 'n12'],
        onSelectionChange: ({ next }) => {
          engine.interaction.sync({ selection: next });
          engine.interaction.setFocus('A');
        },
      },
      accessibility: {
        describeTarget(target) {
          if (target.id === 'A') {
            engine.interaction.setFocus('n0');
          }
          return target.id;
        },
      },
    });
    engine.flyTo({ centerU: 11, centerV: 14, zoom: 0.5 }, 0);
  }, summaryGraph());
  await rendered(page);
  await page.getByRole('application').focus();
  await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus('n0'));
  await page.keyboard.press('Enter');
  expect(await state(page)).toMatchObject({
    selection: ['n0'],
    focusedId: 'n0',
    active: { selected: 'true' },
    live: 'Selected n0. 1 item selected.',
  });
});

test('stops an oscillating formatter without leaving stale speech or blocking input', async ({
  page,
}) => {
  await runtimePage(page);
  const calls = await page.evaluateHandle((graph) => {
    const { layout, mount } = window.runtimeLab;
    let attempts = 0;
    const engine = mount({
      scene: layout.packScene(layout.layoutGraph(graph).scene),
      viewMode: 'plan',
      lod: { maxInstances: 48_000 },
      interaction: {
        selection: ['n0', 'n12'],
        onSelectionChange: ({ next }) => engine.interaction.sync({ selection: next }),
      },
      accessibility: {
        formatAnnouncement(event) {
          if (event.type !== 'select') {
            return '';
          }
          if (event.selected && event.selectionCount === 2 && ++attempts <= 32) {
            engine.interaction.sync({ selection: [...engine.interaction.selection].reverse() });
          }
          return event.selected ? 'Selected' : 'Deselected';
        },
      },
    });
    engine.flyTo({ centerU: 11, centerV: 14, zoom: 0.5 }, 0);
    return () => attempts;
  }, summaryGraph());
  await rendered(page);
  await page.getByRole('application').focus();
  await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus('n0'));
  await page.keyboard.press('Shift+Enter');
  expect((await state(page)).live).toBe('Deselected');
  await page.keyboard.press('Shift+Enter');
  expect(await calls.evaluate((read) => read())).toBeLessThan(32);
  expect(await state(page)).toMatchObject({ active: { selected: 'true' }, live: '' });
  await page.keyboard.press('Enter');
  expect(await state(page)).toMatchObject({ selection: ['n0'], live: 'Selected' });
});

for (const callback of ['describeTarget', 'focus', 'select'] as const) {
  test(`announces the reparented peak after sync in ${callback}`, async ({ page }) => {
    await runtimePage(page);
    await page.evaluate(
      ({ graph, callback }) => {
        const { layout, mount } = window.runtimeLab;
        let synced = false;
        function label(target: FocusTargetInfo, source: typeof callback): string {
          if (target.kind !== 'node') {
            return target.id;
          }
          if (!synced && target.id === 'n0' && target.containerId === 'A') {
            if (callback === source) {
              synced = true;
              engine.interaction.sync({ selection: ['n3', 'n2'] });
              return 'stale';
            }
            // Prepare both messages, then supersede them in the selection formatter.
            if (callback === 'select' && source === 'describeTarget' && !target.selected) {
              engine.interaction.sync({ selection: ['n2', 'n3', 'n0'] });
            }
          }
          if (source === 'select') {
            return '';
          }
          return target.id + ' in ' + target.containerId + (target.selected ? ' selected' : '');
        }
        const engine = mount({
          scene: layout.packScene(layout.layoutGraph(graph).scene),
          lod: { maxInstances: 48_000 },
          viewMode: 'plan',
          interaction: { selection: ['n2', 'n3'] },
          accessibility: {
            describeTarget: (target) => label(target, 'describeTarget'),
            formatAnnouncement: (event) =>
              'target' in event ? label(event.target, event.type) : '',
          },
        });
        engine.flyTo({ centerU: 11, centerV: 14, zoom: 12 }, 0);
      },
      { graph: summaryGraph(), callback },
    );
    await rendered(page);
    const surface = page.getByRole('application');
    await surface.focus();
    await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus('n0'));
    const prior = await surface.getAttribute('aria-activedescendant');
    expect((await state(page)).live).toBe('n0 in A1');
    const before = await page.evaluate(() => {
      const { engine } = window.runtimeLab;
      const { frameId } = engine.getStats();
      engine.flyTo({ centerU: 11, centerV: 14, zoom: 0.5 }, 0);
      return frameId;
    });
    await rendered(page, before);
    expect(await surface.getAttribute('aria-activedescendant')).not.toBe(prior);
    expect(await state(page)).toMatchObject({
      focusedId: 'n0',
      selection: ['n3', 'n2'],
      active: { label: 'n0 in A', level: 3, pos: 1, size: 1, selected: 'false' },
      live: 'n0 in A',
    });
  });
}

for (const controlled of [false, true]) {
  test(`announces the next ${controlled ? 'controlled' : 'local'} toggle after a failed description`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await runtimePage(page);
    await page.evaluate(
      ({ graph, controlled }) => {
        const { layout, mount } = window.runtimeLab;
        let fail = true;
        const engine = mount({
          scene: layout.packScene(layout.layoutGraph(graph).scene),
          lod: { maxInstances: 48_000 },
          viewMode: 'plan',
          interaction: controlled
            ? {
                selection: [],
                onSelectionChange({ next }) {
                  engine.interaction.sync({ selection: next });
                },
              }
            : {},
          accessibility: {
            describeTarget(target) {
              if (fail && target.selected) {
                fail = false;
                throw new Error('one-off description failure');
              }
              return target.id;
            },
          },
        });
        engine.flyTo({ centerU: 11, centerV: 14, zoom: 0.5 }, 0);
      },
      { graph: summaryGraph(), controlled },
    );
    await rendered(page);
    await page.getByRole('application').focus();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await expect.poll(() => errors).toEqual(['one-off description failure']);
    expect(await state(page)).toMatchObject({
      selection: ['n0'],
      active: { label: 'Node n0, in A', selected: 'true' },
    });
    await page.keyboard.press('Shift+Enter');
    expect(await state(page)).toMatchObject({
      selection: [],
      active: { label: 'n0', selected: 'false' },
      live: 'Deselected n0. 0 items selected.',
    });
  });
}

for (const action of ['replaces the scene', 'throws'] as const) {
  test(`keeps ARIA current when describeTarget ${action} during collapse`, async ({ page }) => {
    await runtimePage(page);
    await page.evaluate(
      ({ graph, action }) => {
        const { host, layout, mount, scene } = window.runtimeLab;
        window.addEventListener('error', (event) => {
          if (event.message.includes('Region description failed')) {
            host.dataset.caught = 'true';
            event.preventDefault();
          }
        });
        const engine = mount({
          scene: layout.packScene(layout.layoutGraph(graph).scene),
          lod: { maxInstances: 48_000 },
          viewMode: 'plan',
          accessibility: {
            describeTarget(target) {
              if (target.id === 'A' && host.dataset.described === undefined) {
                host.dataset.described = target.id;
                if (action === 'throws') {
                  throw new Error('Region description failed');
                }
                engine.setScene(layout.packScene(scene()));
              }
              return target.id;
            },
            formatAnnouncement(event) {
              if (event.type === 'focus' && event.target.id === 'A') {
                host.dataset.stale = event.target.id;
              }
              return event.type === 'focus' ? event.target.id : '';
            },
          },
        });
        engine.flyTo({ centerU: 11, centerV: 14, zoom: 12 }, 0);
      },
      { graph: summaryGraph(), action },
    );
    await rendered(page);
    await page.getByRole('application').focus();
    const before = await page.evaluate(() => {
      const { engine } = window.runtimeLab;
      engine.interaction.setFocus('n3');
      engine.flyTo({ centerU: 11, centerV: 14, zoom: 0.5 }, 0);
      return engine.getStats().frameId;
    });
    await rendered(page, before);
    const host = page.locator('#host');
    await expect(host).toHaveAttribute('data-described', 'A');
    expect(await host.getAttribute('data-stale')).toBeNull();
    const after = await state(page);
    expect(after.labels).not.toContain('n3');
    expect(after.live).toBe('');
    if (action === 'replaces the scene') {
      expect(after).toMatchObject({ focusedId: null, active: null });
    } else {
      await expect(host).toHaveAttribute('data-caught', 'true');
      expect(after).toMatchObject({ focusedId: 'A', active: { label: 'Container A, 1 item' } });
      await page.keyboard.press('Enter');
      expect(await state(page)).toMatchObject({
        selection: ['A'],
        active: { label: 'A', selected: 'true' },
      });
    }
  });
}
