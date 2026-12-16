import { expect, test, type Page } from '@playwright/test';
import type { ViewMode } from 'strategl';
import { openPyramidPart } from 'strategl/layout';
import { fullDelivery, limits, pyramidPage, readState, ready, version } from './pyramid-fixture.js';

function leaves(owners: string[], size: number, gap: number) {
  const initial = fullDelivery(
    {
      containers: [{ id: 'R', parentId: null }, ...owners.map((id) => ({ id, parentId: 'R' }))],
      nodes: owners.flatMap((containerId) =>
        Array.from({ length: size }, (_, i) => ({
          id: containerId + i,
          containerId,
          heightEnvelope: i === 0 ? 4 : 1,
          attributes: { metric: Number(i === 0) },
        })),
      ),
      landmarks: [],
      edges: [],
    },
    version,
    { gap },
  );
  const { root, bytes } = initial;
  const { children } = openPyramidPart(
    Uint8Array.from(bytes).buffer,
    { kind: 'root', ref: root },
    limits,
  );
  expect(children.map(({ summary }) => summary.peak!.id).sort()).toEqual(
    owners.map((id) => id + '0').sort(),
  );
  return { initial, children };
}

// Each visit sees one whole leaf. The fitted root is below the request threshold
// even in plan. Read the expected packet IDs from the producer, never from calls.
async function openLeaves(
  page: Page,
  mode: ViewMode,
  { owners = ['A', 'B', 'C'], controlled = false, motion = false } = {},
) {
  const { initial, children } = leaves(owners, 8, 400);
  const { root, rootCache } = initial;
  // Grid allocation need not follow input order. Derive traversal from the
  // delivered coordinates, independently of the mounted keyboard index.
  const entry = children.find(({ summary }) => summary.id === 'B')!;
  const packet = initial.parts.find(({ ref }) => ref.partId === entry.ref.partId)!;
  const { objects } = openPyramidPart(
    Uint8Array.from(packet.bytes).buffer,
    { kind: 'child', entry },
    limits,
  );
  const ids = [...objects]
    .sort((a, b) => a.v - b.v || a.u - b.u || a.id.localeCompare(b.id))
    .map(({ id }) => id);
  const cache = {
    maxRecords: rootCache.maxRecords + 2 * Math.max(...children.map(({ ref }) => ref.recordCount)),
    maxBytes: rootCache.maxBytes + 2 * Math.max(...children.map(({ ref }) => ref.byteLength)),
  };
  expect(cache.maxRecords).toBeLessThan(initial.cache.maxRecords);
  expect(cache.maxBytes).toBeLessThan(initial.cache.maxBytes);
  await pyramidPage(page, { initial, cache, mode, controlled, motion });
  await ready(page);
  await page.getByRole('application').focus();
  const names = new Map(children.map(({ summary, ref }) => [ref.partId, summary.id]));
  names.set(root.partId, 'R');
  async function reads() {
    const log = await page.evaluate(() => ({
      calls: window.pyramidLab.calls.map(({ ref }) => ref.partId),
      locate: window.pyramidLab.locates.length,
    }));
    expect(log.locate).toBe(0);
    return log.calls.map((id) => names.get(id));
  }
  return { reads, ids };
}

// Read the first committed frame synchronously, before the next packet can arrive.
async function move(page: Page, id: string) {
  const first = await page.evaluate((id) => {
    const { engine, step, submissions } = window.runtimeLab;
    const { interaction } = engine;
    const { minU, maxU, minV, maxV } = interaction.getTarget(id)!.bounds;
    engine.flyTo(
      { centerU: (minU + maxU) / 2, centerV: (minV + maxV) / 2, zoom: id === 'R' ? 0.25 : 20 },
      0,
    );
    const frame = step();
    return {
      focusedId: interaction.focusedId,
      resident: interaction.getTarget(id + '4') !== null,
      rows: submissions.at(-1)!.instances,
      submitted: frame.submittedInstances,
    };
  }, id);
  expect(first.rows).toBe(first.submitted);
  return first;
}

async function settle(page: Page) {
  const state = await page.evaluate(async () => {
    const { step, engine, submissions } = window.runtimeLab;
    for (let i = 0; i < 12; i++) {
      const { idle, pyramid, detailTransition, submittedInstances, error } = step(200);
      if (error || pyramid?.state !== 'ready') {
        throw error ?? new Error('Lost the map');
      }
      if (!pyramid.detail.pending && idle && !detailTransition) {
        const { interaction } = engine;
        const resident = ['A4', 'B4', 'C4', 'D4'].filter((id) => interaction.getTarget(id));
        return {
          resident,
          focusedId: interaction.focusedId,
          selection: interaction.selection,
          rows: submissions.at(-1)!.instances,
          submitted: submittedInstances,
          evictions: pyramid.detail.evictions,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    throw new Error('Map did not become idle after reading a leaf');
  });
  expect(state.rows).toEqual(state.submitted);
  return state;
}

async function visit(page: Page, id: string) {
  await move(page, id);
  return settle(page);
}

async function keyboard(page: Page, center: string) {
  return page.evaluate((center) => {
    const { engine, host } = window.runtimeLab;
    const { interaction } = engine;
    const surface = host.querySelector<HTMLElement>('[role="application"]')!;
    const press = (key: string, shiftKey = false) => {
      surface.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey }));
      surface.dispatchEvent(new KeyboardEvent('keyup', { key, shiftKey }));
      const item = document.getElementById(surface.getAttribute('aria-activedescendant')!)!;
      return [
        interaction.focusedId,
        item.getAttribute('aria-label'),
        Number(item.getAttribute('aria-level')),
        Number(item.getAttribute('aria-posinset')),
        Number(item.getAttribute('aria-setsize')),
        item.getAttribute('aria-selected'),
      ];
    };
    const forward = [press('Home')];
    const backward = [];
    // One extra step at either end must stay on the same presented target.
    for (let i = 0; i < 10; i++) {
      forward.push(press(']'));
    }
    backward.push(press('End'));
    for (let i = 0; i < 10; i++) {
      backward.push(press('['));
    }
    const directions = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].map((key) => {
      interaction.setFocus(center);
      return press(key, true)[0];
    });
    interaction.setFocus('B4');
    return { forward, backward, directions };
  }, center);
}

for (const mode of ['plan', 'isometric'] as const) {
  test(
    'keeps rejected detail asleep when controlled selection changes order in ' + mode,
    async ({ page }) => {
      const { initial, children } = leaves(['A', 'B'], 48, 1);
      // Either region fits on its own. Both selected containers live in the root.
      const cache = {
        maxRecords:
          initial.rootCache.maxRecords + Math.max(...children.map(({ ref }) => ref.recordCount)),
        maxBytes:
          initial.rootCache.maxBytes + Math.max(...children.map(({ ref }) => ref.byteLength)),
      };
      await pyramidPage(page, { initial, cache, mode, controlled: true, maxInstances: 80 });
      await page.evaluate(() => {
        const { engine } = window.runtimeLab;
        window.pyramidLab.onFrame = () => {
          const { interaction, pyramid } = engine;
          const selection = interaction.getTarget('A4') ? ['A', 'B'] : ['B', 'A'];
          interaction.sync({ installation: pyramid!, selection });
        };
      });
      await ready(page);
      const settled = await settle(page);
      expect(settled.evictions).toBe(1);
      expect(settled.selection).toEqual(settled.resident.includes('A4') ? ['A', 'B'] : ['B', 'A']);
      await page.evaluate(() => {
        const { engine } = window.runtimeLab;
        delete window.pyramidLab.onFrame;
        const { interaction, pyramid } = engine;
        interaction.sync({
          installation: pyramid!,
          selection: [...interaction.selection].reverse(),
        });
        engine.setTheme('dark');
      });
      expect(await settle(page)).toMatchObject({
        selection: [...settled.selection].reverse(),
        evictions: 1,
      });
      expect(await page.evaluate(() => window.pyramidLab.calls.length)).toBe(3);
    },
  );

  test(
    'restores a suppressed resident hover only after confirmation in ' + mode,
    async ({ page }) => {
      await openLeaves(page, mode, { controlled: true });
      const confirm = () =>
        page.evaluate(() => {
          const { interaction, pyramid } = window.runtimeLab.engine;
          interaction.sync({ installation: pyramid!, hover: 'B4' });
        });
      const initial = await visit(page, 'B');
      await confirm();
      const highlighted = await settle(page);
      expect(highlighted.rows).toBeGreaterThan(initial.rows);
      await visit(page, 'R');
      const returned = await visit(page, 'B');
      expect(returned).toMatchObject({ rows: initial.rows, resident: ['B4'] });
      await page.evaluate(() => {
        const { interaction, pyramid } = window.runtimeLab.engine;
        interaction.sync({ installation: pyramid!, selection: [] });
      });
      expect((await settle(page)).rows).toBe(initial.rows);
      await confirm();
      expect((await settle(page)).rows).toBe(highlighted.rows);
    },
  );

  test('evicts the least recently shown leaf in ' + mode, async ({ page }) => {
    const { reads } = await openLeaves(page, mode, { owners: ['B', 'D', 'C'], motion: true });
    expect(await reads()).toEqual(['R']);
    expect((await visit(page, 'B')).resident).toEqual(['B4']);
    expect((await visit(page, 'D')).resident).toEqual(['B4', 'D4']);
    await visit(page, 'B');
    await visit(page, 'R');
    expect(await reads()).toEqual(['R', 'B', 'D']);
    expect(await visit(page, 'C')).toMatchObject({ resident: ['B4', 'C4'], evictions: 1 });
    await visit(page, 'B');
    expect(await reads()).toEqual(['R', 'B', 'D', 'C']);
    await visit(page, 'R');
    expect(await visit(page, 'D')).toMatchObject({ resident: ['B4', 'D4'], evictions: 2 });
    expect(await reads()).toEqual(['R', 'B', 'D', 'C', 'D']);
  });

  for (const controlled of [true, false]) {
    const ownership = controlled ? 'controlled' : 'uncontrolled';
    test(`retains ${ownership} selection and restores cold ${mode} traversal and ARIA`, async ({
      page,
    }) => {
      const { reads, ids } = await openLeaves(page, mode, { controlled });
      await visit(page, 'A');
      const accepted = await page.evaluate((controlled) => {
        const { engine } = window.runtimeLab;
        const { interaction } = engine;
        interaction.select('A4');
        const proposal = window.pyramidLab.selections.at(-1)!;
        const token = proposal.installation!;
        if (controlled) {
          interaction.sync({ installation: token, selection: proposal.next });
        }
        return token === engine.pyramid && token === interaction.installation;
      }, controlled);
      expect(accepted).toBe(true);
      const baseline = await move(page, 'B');
      const plain = await settle(page);
      expect(plain).toMatchObject({ resident: ['A4', 'B4'], selection: ['A4'] });
      const order = await keyboard(page, ids[4]!);
      const expected = [
        ['R', 'R', 1, 1, 1, 'false'],
        ['B', 'B', 2, 1, 1, 'false'],
        ...ids.map((id, i) => [id, id + ' in B', 3, i + 1, 8, 'false']),
      ];
      expect(order.forward).toEqual([...expected, expected.at(-1)]);
      expect(order.backward).toEqual([...expected].reverse().concat(expected.slice(0, 1)));
      if (mode === 'plan') {
        // The middle slot has four neighbors in this three-column grid.
        expect(order.directions).toEqual([ids[3], ids[5], ids[1], ids[7]]);
      }
      await visit(page, 'R');
      const warm = await visit(page, 'B');
      expect(warm.focusedId).toBe('B4');
      expect(warm.rows).toBe(plain.rows + (mode === 'plan' ? 4 : 6));
      const active = await page.evaluate(readState);
      expect(active.active).toBe('B4 in B');
      expect(await reads()).toEqual(['R', 'A', 'B']);

      await page.locator('#sentinel').focus();
      await page.evaluate(() => {
        window.pyramidLab.focus.length = 0;
      });
      expect(await visit(page, 'C')).toMatchObject({
        resident: ['A4', 'C4'],
        focusedId: 'R',
        selection: ['A4'],
        evictions: 1,
      });
      expect(await page.evaluate(readState)).toMatchObject({ active: 'R', live: '' });
      const fallback = await move(page, 'B');
      expect(fallback).toMatchObject({ focusedId: 'B', resident: false, rows: baseline.rows + 4 });
      expect(await page.evaluate(readState)).toMatchObject({ active: 'B' });
      const cold = await settle(page);
      expect(cold).toEqual({ ...warm, evictions: 2 });
      expect(await page.evaluate(readState)).toMatchObject({ active: active.active, live: '' });
      await expect(page.locator('#sentinel')).toBeFocused();
      expect(
        await page.evaluate(() =>
          window.pyramidLab.focus.map(({ next, source }) => [next?.id, source]),
        ),
      ).toEqual([
        ['R', 'scene'],
        ['B', 'scene'],
        ['B4', 'scene'],
      ]);
      await page.getByRole('application').focus();
      expect(await keyboard(page, ids[4]!)).toEqual(order);
      expect(await reads()).toEqual(['R', 'A', 'B', 'C', 'B']);

      await page.evaluate((controlled) => {
        const { engine } = window.runtimeLab;
        if (controlled) {
          engine.interaction.sync({ installation: engine.pyramid!, selection: [] });
        } else {
          engine.interaction.clearSelection();
        }
      }, controlled);
      expect(await visit(page, 'C')).toMatchObject({ resident: ['B4', 'C4'], selection: [] });
      expect(await reads()).toEqual(['R', 'A', 'B', 'C', 'B', 'C']);
    });
  }
}

test('a rejected proposal or invalid sync cannot reserve an offscreen leaf', async ({ page }) => {
  const { reads } = await openLeaves(page, 'plan', { controlled: true });
  await visit(page, 'A');
  await page.evaluate(() => window.runtimeLab.engine.interaction.select('A4'));
  expect(await page.evaluate(() => window.pyramidLab.selections.at(-1)?.next)).toEqual(['A4']);
  await visit(page, 'B');
  await expect(
    page.evaluate(() => {
      const { engine } = window.runtimeLab;
      engine.interaction.sync({ installation: engine.pyramid!, selection: ['A4'], hover: 'A4' });
    }),
  ).rejects.toThrow();
  expect(await page.evaluate(readState)).toMatchObject({ selection: [], hoveredId: null });
  await visit(page, 'A');
  await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    engine.interaction.sync({ installation: engine.pyramid!, hover: 'A4' });
  });
  expect((await page.evaluate(readState)).hoveredId).toBe('A4');
  await visit(page, 'B');
  expect(await visit(page, 'C')).toMatchObject({ resident: ['B4', 'C4'], evictions: 1 });
  expect((await page.evaluate(readState)).hoveredId).toBeNull();
  expect(await reads()).toEqual(['R', 'A', 'B', 'C']);
});

test('user intent cancels deferred focus even if the host declines selection', async ({ page }) => {
  const { reads } = await openLeaves(page, 'plan', { controlled: true });
  await visit(page, 'A');
  await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    engine.interaction.sync({ installation: engine.pyramid!, selection: ['A4'] });
  });
  await visit(page, 'B');
  for (const [action, expected] of [
    ['move', 'R'],
    ['confirm', 'R'],
    ['clear', null],
    ['clear outside', null],
    ['escape outside', null],
    ['accepted already', 'R'],
    ['reject', 'R'],
    ['background', null],
  ] as const) {
    await test.step(action, async () => {
      await page.evaluate(() => {
        window.runtimeLab.engine.interaction.setFocus('B4');
        window.pyramidLab.selections.length = 0;
      });
      expect(await visit(page, 'C')).toMatchObject({
        resident: ['A4', 'C4'],
        focusedId: 'R',
        selection: ['A4'],
      });
      if (action.endsWith('outside') || action === 'background') {
        await page.evaluate(() => {
          window.runtimeLab.engine.flyTo({ centerU: -1000, centerV: -1000, zoom: 20 }, 0);
        });
        expect((await settle(page)).focusedId).toBeNull();
      }
      switch (action) {
        case 'move':
          await page.keyboard.press(']');
          expect((await page.evaluate(readState)).focusedId).toBe('C');
          break;
        case 'confirm':
          await page.keyboard.press('Home');
          break;
        case 'clear':
        case 'clear outside':
          await page.evaluate(() => window.runtimeLab.engine.interaction.setFocus(null));
          break;
        case 'escape outside':
          await page.keyboard.press('Escape');
          expect(await page.evaluate(() => window.pyramidLab.selections.length)).toBe(0);
          break;
        case 'accepted already':
          await page.evaluate(() => window.runtimeLab.engine.interaction.select('A4'));
          break;
        case 'reject':
          await page.keyboard.press('Enter');
          expect(await page.evaluate(() => window.pyramidLab.selections.at(-1)?.next)).toEqual([
            'R',
          ]);
          break;
        case 'background':
          await page.mouse.click(320, 210);
          expect(await page.evaluate(() => window.pyramidLab.selections.at(-1)?.next)).toEqual([]);
          break;
      }
      expect(await visit(page, 'B')).toMatchObject({
        resident: ['A4', 'B4'],
        focusedId: expected,
        selection: ['A4'],
      });
    });
  }
  expect((await reads()).filter((id) => id === 'A')).toHaveLength(1);
});

test('checks WebGL once when one reservation evicts multiple drawn leaves', async ({ page }) => {
  const owners = ['A', 'B', 'C'];
  const initial = fullDelivery(
    {
      containers: [{ id: 'R', parentId: null }, ...owners.map((id) => ({ id, parentId: 'R' }))],
      nodes: owners.flatMap((containerId) =>
        Array.from({ length: containerId === 'C' ? 32 : 6 }, (_, i) => ({
          id: containerId + i,
          containerId,
        })),
      ),
      landmarks: [],
      edges: [],
    },
    version,
    { gap: 400 },
  );
  // The cache can hold the two smaller leaves together or the large one alone.
  const bytes = Math.max(
    ...initial.parts
      .filter(({ ref }) => ref.partId !== initial.root.partId)
      .map(({ ref }) => ref.byteLength),
  );
  const cache = { ...initial.cache, maxBytes: initial.rootCache.maxBytes + bytes };
  await pyramidPage(page, { initial, cache });
  await ready(page);
  await visit(page, 'A');
  await visit(page, 'B');
  expect(await visit(page, 'R')).toMatchObject({ resident: ['A4', 'B4'], evictions: 0 });
  const result = await page.evaluate(
    async (location) => {
      const { engine, gl, ticks, step } = window.runtimeLab;
      const getError = gl.getError.bind(gl);
      let checks = 0;
      gl.getError = () => {
        checks++;
        return getError();
      };
      const command = engine.pyramid!.reveal(location.id, { location });
      gl.getError = getError;
      const { pyramid } = engine.getStats();
      const evictions = pyramid?.state === 'ready' && pyramid.detail.evictions;
      await ticks(1);
      step(200);
      return { checks, evictions, result: await command };
    },
    initial.locations.find(({ id }) => id === 'C4')!,
  );
  expect(result).toEqual({ checks: 1, evictions: 2, result: 'focused' });
  expect(await settle(page)).toMatchObject({ resident: ['C4'], focusedId: 'C4' });
});
