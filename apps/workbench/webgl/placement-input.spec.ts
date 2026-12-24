import { expect, test, type Page } from '@playwright/test';
import { checkErrors, drag, placementPage, point, slot, step } from './placement-fixture.js';
import { startFrames } from './runtime-fixture.js';

test.afterEach(checkErrors);

async function state(page: Page) {
  return page.evaluate(() => {
    const { interaction, placement } = window.runtimeLab.engine;
    const { previews, changes, selections } = window.placementLab;
    return {
      place: placement?.get('n0'),
      revision: placement?.revision,
      hover: interaction.hoveredId,
      selection: interaction.selection,
      proposals: selections.length,
      changes: changes.map((item) => item.kind),
      preview: previews.at(-1),
      last: previews.at(-2),
      count: previews.length,
    };
  });
}

const automatic = { slot: slot(1, 1), pinned: false };
const original = { place: automatic, revision: 0, changes: [], proposals: 0 };
const moved = { slot: slot(1, 19), pinned: true };

for (const mode of ['plan', 'isometric'] as const) {
  for (const adaptive of [false, true]) {
    test(`moves directly and by pointing in ${mode} with adaptive=${adaptive}`, async ({
      page,
    }) => {
      await placementPage(page, { mode, adaptive });
      const start = await point(page, 1.5, 1.5, 1.64175);
      const end = await point(page, 1.5, 19.5);
      const next = await point(page, 3.5, 19.5);
      await page.mouse.click(start.x, start.y);
      await step(page);
      const selected = { selection: ['n0'], proposals: 1 };
      expect(await state(page)).toMatchObject({ ...original, ...selected });
      const capture = () =>
        page.evaluate(() => {
          const { engine, area } = window.runtimeLab;
          const { x, y } = engine.project(1.5, 19.5, 0, { x: 0, y: 0 });
          return area(x - 16, y - 16, 32, 32);
        });
      const empty = await capture();
      await drag(page, start, end);
      const preview = await step(page);
      expect(await capture()).not.toEqual(empty);
      const held = await state(page);
      expect(held).toMatchObject({
        ...original,
        ...selected,
        preview: { nodeId: 'n0', from: automatic, target: moved.slot, reason: null },
      });
      // Repeated samples on the same slot must not schedule an animation.
      await page.mouse.move(end.x + 1, end.y);
      expect(await step(page)).toMatchObject({ idle: true, frameId: preview.frameId });
      expect((await state(page)).count).toBe(held.count);
      await page.mouse.up();
      await step(page);
      expect(await state(page)).toMatchObject({
        ...selected,
        changes: ['move'],
        place: moved,
        revision: 1,
        preview: null,
      });
      expect(await point(page, 1.5, 1.5, 1.64175)).toEqual(start);

      // Simulate the host's destination button, then point at another cell.
      await page.locator('#sentinel').focus();
      expect(await page.evaluate(() => window.runtimeLab.engine.placement!.begin('n0'))).toEqual({
        ok: true,
      });
      await expect(page.getByRole('application')).toBeFocused();
      await page.mouse.move(next.x, next.y);
      await step(page);
      expect((await state(page)).preview).toEqual({
        nodeId: 'n0',
        from: moved,
        target: slot(3, 19),
        reason: null,
      });
      await page.mouse.click(next.x, next.y);
      await step(page);
      expect(await state(page)).toMatchObject({
        ...selected,
        place: { slot: slot(3, 19), pinned: true },
        revision: 2,
        changes: ['move', 'move'],
      });
      const undone = await page.evaluate(() => {
        const { changes } = window.placementLab;
        return window.runtimeLab.engine.placement!.undo(changes[1]!.transaction);
      });
      expect(undone).toMatchObject({ ok: true, kind: 'undo', transaction: { revision: 3 } });
      await step(page);
      expect(await state(page)).toMatchObject({
        ...selected,
        place: moved,
        changes: ['move', 'move', 'undo'],
      });
    });
  }
}

test('measures the surface once when pointing within an armed destination', async ({ page }) => {
  await placementPage(page, { count: 4 });
  expect(await page.evaluate(() => window.runtimeLab.engine.placement!.begin('n0'))).toEqual({
    ok: true,
  });
  const { x, y } = await point(page, 1.5, 3.5);
  await page.mouse.move(x, y);
  await step(page);
  expect((await state(page)).preview).toMatchObject({ target: slot(1, 3), reason: null });
  const reads = await page.evaluate(
    ({ x, y }) => {
      const surface = window.runtimeLab.canvas.parentElement!;
      const measure = surface.getBoundingClientRect.bind(surface);
      let reads = 0;
      surface.getBoundingClientRect = () => {
        reads++;
        return measure();
      };
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          pointerType: 'mouse',
          clientX: x + 1,
          clientY: y,
        }),
      );
      surface.getBoundingClientRect = measure;
      return reads;
    },
    { x, y },
  );
  expect(reads).toBe(1);
});

test('clears hover on leaving a lane without repeating the outside preview', async ({ page }) => {
  await placementPage(page, { count: 4 });
  await drag(page, await point(page, 1.5, 1.5), await point(page, 2.5, 3.5));
  await step(page);
  const held = await state(page);
  expect(held).toMatchObject({ hover: 'root', preview: { reason: 'outside', target: null } });
  await page.mouse.move(20, 20);
  await step(page);
  expect(await state(page)).toMatchObject({
    hover: null,
    preview: held.preview,
    count: held.count,
  });
  await page.mouse.up();
  await step(page);
  expect(await state(page)).toMatchObject(original);
});

async function siblings(page: Page, adaptive: boolean) {
  return page.evaluate((adaptive) => {
    const { engine, layout, step } = window.runtimeLab;
    const ids = ['s', 'a', 'b', 'c'];
    const graph = layout.layoutGraph({
      containers: [
        { id: 'root', parentId: null },
        { id: 'left', parentId: 'root' },
        { id: 'right', parentId: 'root' },
      ],
      nodes: ids.map((id) => ({ id, containerId: id === 's' ? 'left' : 'right' })),
      landmarks: [],
      edges: [],
    });
    const scene = layout.packScene(graph);
    engine.setScene(scene, {
      placement: window.placementLab.options,
      ...(adaptive && { lod: { maxInstances: 48_000 } }),
    });
    engine.fitBounds(scene.fragments[0]!.bounds, { paddingCss: 20, durationMs: 0 });
    step();
    return ids.map((id) => {
      const { minU, minV } = engine.interaction.getTarget(id)!.bounds;
      return engine.project(minU + 0.5, minV + 0.5, 0, { x: 0, y: 0 });
    });
  }, adaptive);
}

for (const [adaptive, controlledHover] of [
  [false, false],
  [true, false],
  [true, true],
] as const) {
  test(`tracks different hits with the same refused preview, adaptive=${adaptive}, controlledHover=${controlledHover}`, async ({
    page,
  }) => {
    await placementPage(page, { controlledHover, count: 4 });
    const [start, a, b] = await siblings(page, adaptive);
    await drag(page, start!, a!);
    await step(page);
    const held = await state(page);
    expect(held.preview).toMatchObject({ nodeId: 's', target: null, reason: 'outside' });
    for (const [id, point] of [
      ['b', b!],
      ['a', a!],
    ] as const) {
      await page.mouse.move(point.x, point.y);
      const frame = await step(page);
      expect(await state(page)).toMatchObject({
        hover: controlledHover ? null : id,
        count: held.count,
        preview: held.preview,
      });
      expect(await page.evaluate(() => window.placementLab.hovers.at(-1)?.next?.id)).toBe(id);
      await page.mouse.move(point.x + 1, point.y);
      expect(await step(page)).toMatchObject({ frameId: frame.frameId, idle: true });
    }
    await page.mouse.up();
    await step(page);
    expect(await state(page)).toMatchObject({ changes: [], preview: null, proposals: 0 });
  });
}

test('keeps the last pointer move during a draw across equally refused destinations', async ({
  page,
}) => {
  await placementPage(page, { count: 4 });
  const [start, a, b, c] = await siblings(page, false);
  await drag(page, start!, a!);
  await step(page);
  const held = await state(page);
  expect(held).toMatchObject({ hover: 'a', preview: { reason: 'outside', target: null } });
  await page.mouse.move(b!.x, b!.y);
  const settled = await page.evaluate(({ x, y }) => {
    const { gl, canvas, step } = window.runtimeLab;
    const draw = gl.drawElementsInstanced.bind(gl);
    gl.drawElementsInstanced = (...args) => {
      gl.drawElementsInstanced = draw;
      draw(...args);
      canvas.parentElement!.dispatchEvent(
        new PointerEvent('pointermove', {
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          buttons: 1,
          clientX: x,
          clientY: y,
        }),
      );
    };
    step();
    return step();
  }, c!);
  expect(await state(page)).toMatchObject({ hover: 'c', preview: held.preview, count: held.count });
  expect(await step(page)).toMatchObject({ frameId: settled.frameId, idle: true });
  await page.mouse.up();
});

for (const returnToStart of [false, true]) {
  test(`keeps the last mid-draw pointer move under controlled hover sync, returnToStart=${returnToStart}`, async ({
    page,
  }) => {
    await placementPage(page, { count: 4, controlledHover: true });
    await page.evaluate(() => {
      const { engine, mount } = window.runtimeLab;
      const { scene, options } = window.placementLab;
      engine.dispose();
      const next = mount({
        scene,
        viewMode: 'plan',
        routing: true,
        placement: options,
        interaction: {
          hover: null,
          onSelectionChange: (event) => window.placementLab.selections.push(event),
          onHoverChange: (event) => {
            window.placementLab.hovers.push(event);
            next.interaction.sync({ hover: event.next?.id ?? null });
          },
        },
      });
      const root = scene.fragments[0]!;
      next.flyTo({ centerU: root.spanU / 2, centerV: root.spanV / 2, zoom: 48 }, 0);
    });
    await startFrames(page);
    const [start, a, b, c] = await siblings(page, false);
    const final = returnToStart ? a! : c!;
    await drag(page, start!, a!);
    await step(page);
    const held = await state(page);
    expect(held).toMatchObject({ hover: 'a', preview: { reason: 'outside', target: null } });
    await page.mouse.move(b!.x, b!.y);
    const settled = await page.evaluate(({ x, y }) => {
      const { gl, canvas, step } = window.runtimeLab;
      const draw = gl.drawElementsInstanced.bind(gl);
      gl.drawElementsInstanced = (...args) => {
        gl.drawElementsInstanced = draw;
        draw(...args);
        canvas.parentElement!.dispatchEvent(
          new PointerEvent('pointermove', {
            pointerId: 1,
            pointerType: 'mouse',
            isPrimary: true,
            buttons: 1,
            clientX: x,
            clientY: y,
          }),
        );
      };
      step();
      step();
      return step();
    }, final);
    expect(await state(page)).toMatchObject({
      hover: returnToStart ? 'a' : 'c',
      preview: held.preview,
      count: held.count,
    });
    expect(await step(page)).toMatchObject({ frameId: settled.frameId, idle: true });
    await page.mouse.up();
  });
}

for (const gesture of ['begin', 'release']) {
  test(`a specimen click interrupts a pending ${gesture} before the next frame`, async ({
    page,
  }) => {
    await placementPage(page, { count: 4 });
    await page.evaluate(() => {
      const { engine, step } = window.runtimeLab;
      engine.setPreviews([
        {
          key: 'card',
          specimenId: engine.specimens[0]!.id,
          mode: 'plan',
          rectCss: { x: 10, y: 10, width: 100, height: 100 },
        },
      ]);
      step();
    });
    const end = await point(page, 1.5, 3.5);
    if (gesture === 'begin') {
      expect(await page.evaluate(() => window.runtimeLab.engine.placement!.begin('n0'))).toEqual({
        ok: true,
      });
      await page.mouse.move(end.x, end.y);
    } else {
      await drag(page, await point(page, 1.5, 1.5), end);
      await page.mouse.up();
    }
    expect(await state(page)).toMatchObject({ ...original, preview: { reason: null } });
    await page.mouse.click(60, 60);
    await step(page);
    expect(await state(page)).toMatchObject({
      ...original,
      last: { reason: 'cancelled' },
      preview: null,
    });
    await page.mouse.click(end.x, end.y);
    await step(page);
    expect(await state(page)).toMatchObject({ selection: ['root'], revision: 0 });
  });
}

test('distinguishes a destination in a closed shadow root from an outside click', async ({
  page,
}) => {
  await placementPage(page, { count: 4 });
  await page.evaluate(() => {
    const { host, engine, mount } = window.runtimeLab;
    const { scene, options, selections } = window.placementLab;
    engine.dispose();
    const shell = document.createElement('div');
    shell.style.width = '640px';
    document.body.append(shell);
    const root = shell.attachShadow({ mode: 'closed' });
    Object.assign(host.style, { width: '640px', height: '420px' });
    const sibling = host.querySelector('#sentinel')!;
    sibling.setAttribute(
      'style',
      'position:fixed; inset:0 auto auto 0; width:40px; height:40px; z-index:2',
    );
    root.append(host, sibling);
    // Outside clicks must interrupt even when the map retains focus.
    document.body.addEventListener('pointerdown', (event) => event.preventDefault());
    const fresh = mount({
      scene,
      placement: options,
      viewMode: 'plan',
      interaction: { onSelectionChange: (event) => selections.push(event) },
    });
    fresh.flyTo({ centerU: 3.5, centerV: 2.5, zoom: 48 }, 0);
  });
  await startFrames(page);
  const start = await point(page, 1.5, 1.5);
  const end = await point(page, 1.5, 3.5);
  const begin = () => page.evaluate(() => window.runtimeLab.engine.placement!.begin('n0'));
  await page.mouse.click(start.x, start.y);
  await step(page);
  // A control outside the tree overlaps the destination. The button at
  // (16, 16) is a sibling inside the same closed tree.
  await page.evaluate(({ x, y }) => {
    const cover = document.createElement('button');
    cover.id = 'cover';
    Object.assign(cover.style, {
      position: 'fixed',
      left: x - 10 + 'px',
      top: y - 10 + 'px',
      width: '20px',
      height: '20px',
      zIndex: '2',
    });
    document.body.append(cover);
  }, end);
  for (const { x, y } of [end, { x: 16, y: 16 }]) {
    expect(await begin()).toEqual({ ok: true });
    await page.mouse.click(x, y);
    expect(await state(page)).toMatchObject({
      revision: 0,
      last: { reason: 'cancelled' },
      preview: null,
    });
  }
  await page.locator('#cover').evaluate((button) => button.remove());
  expect(await begin()).toEqual({ ok: true });
  await page.mouse.move(end.x, end.y);
  await step(page);
  expect((await state(page)).preview).toMatchObject({ reason: null, target: slot(1, 3) });
  await page.mouse.click(end.x, end.y);
  await step(page);
  expect(await state(page)).toMatchObject({
    revision: 1,
    place: { slot: slot(1, 3), pinned: true },
    selection: ['n0'],
    proposals: 1,
    changes: ['move'],
  });
});

test('waits for the last visible destination and consumes Escape on both sides of release', async ({
  page,
}) => {
  await placementPage(page, { controlled: true });
  const start = await point(page, 1.5, 1.5);
  const end = await point(page, 1.5, 19.5);
  const other = await point(page, 3.5, 19.5);
  for (const cancel of ['held', 'released', 'api']) {
    await drag(page, start, other);
    await step(page);
    await page.mouse.move(end.x, end.y);
    if (cancel !== 'held') {
      await page.mouse.up();
    }
    if (cancel === 'api') {
      expect(
        await page.evaluate(() => {
          const editor = window.runtimeLab.engine.placement!;
          return [editor.cancel(), editor.cancel()];
        }),
      ).toEqual([true, false]);
    } else {
      await page.keyboard.press('Escape');
    }
    if (cancel === 'held') {
      await page.mouse.up();
    }
    await step(page);
    expect(await state(page)).toMatchObject({
      ...original,
      selection: ['n1'],
      last: { reason: 'cancelled' },
      preview: null,
    });
  }
  await drag(page, start, other);
  await step(page);
  await page.mouse.move(end.x, end.y);
  await page.mouse.up();
  expect(await state(page)).toMatchObject({
    ...original,
    selection: ['n1'],
    preview: { target: moved.slot },
  });
  const preview = await step(page);
  const accepted = await step(page);
  expect(accepted.frameId).toBe(preview.frameId + 1);
  expect(await state(page)).toMatchObject({
    revision: 1,
    changes: ['move'],
    place: moved,
    selection: ['n1'],
    proposals: 0,
    preview: null,
  });
  expect(await point(page, 1.5, 1.5)).toEqual(start);
});

test('rejects occupied, unchanged and uncovered lane destinations without click or pan', async ({
  page,
}) => {
  await placementPage(page);
  const start = await point(page, 1.5, 1.5);
  const end = await point(page, 1.5, 19.5);
  const marks = () =>
    page.evaluate(() => {
      const { engine, area, pixel } = window.runtimeLab;
      const source = engine.project(1.5, 1, 0, { x: 0, y: 0 });
      const occupied = engine.project(3.5, 1.5, 0, { x: 0, y: 0 });
      return {
        edge: area(source.x - 8, source.y - 2, 16, 4),
        center: pixel(occupied.x, occupied.y),
      };
    });
  const clear = await marks();
  await drag(page, start, end);
  for (const [u, v, reason, target] of [
    [3.5, 1.5, 'occupied', slot(3, 1)],
    [2.5, 19.5, 'outside', null],
    [1.5, 1.5, 'same', slot(1, 1)],
  ] as const) {
    const cursor = await point(page, u, v);
    await page.mouse.move(cursor.x, cursor.y);
    await step(page);
    expect((await state(page)).preview).toMatchObject({ reason, target });
    if (reason === 'occupied') {
      // The origin gets an outline. A cross reaches inside the blocked target.
      const blocked = await marks();
      expect(blocked.edge).not.toEqual(clear.edge);
      expect(blocked.center).not.toEqual(clear.center);
    }
  }
  await page.mouse.up();
  await step(page);
  expect(await state(page)).toMatchObject({ ...original, preview: null, last: { reason: 'same' } });
  await drag(page, start, { x: 800, y: 440 });
  await page.mouse.up();
  await step(page);
  expect(await state(page)).toMatchObject({ ...original, preview: null });
  expect(await marks()).toEqual(clear);
  expect(await point(page, 1.5, 1.5)).toEqual(start);
});

test('rejects a control covering either end before release or during canMove', async ({ page }) => {
  await placementPage(page);
  const start = await point(page, 1.5, 1.5);
  const end = await point(page, 1.5, 19.5);
  const control = page.locator('#sentinel');
  await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const { scene, options, previews } = window.placementLab;
    const button = document.getElementById('sentinel')!;
    Object.assign(button.style, {
      position: 'fixed',
      zIndex: '1',
      width: '48px',
      height: '48px',
    });
    engine.setScene(scene, {
      placement: {
        ...options,
        canMove() {
          if (previews.at(-1)?.reason === null) {
            button.hidden = false;
          }
          return true;
        },
      },
    });
    step();
  });
  for (const [stage, covered] of [
    ['before', end],
    ['during', end],
    ['before', start],
    ['during', start],
  ] as const) {
    await control.evaluate((button, { x, y }) => {
      button.setAttribute('hidden', '');
      Object.assign(button.style, { top: y - 24 + 'px', left: x - 24 + 'px' });
    }, covered);
    await drag(page, start, end);
    await step(page);
    expect((await state(page)).preview).toMatchObject({ target: moved.slot, reason: null });
    await expect(control).toBeHidden();
    if (stage === 'before') {
      await control.evaluate((button) => button.removeAttribute('hidden'));
    }
    await page.mouse.up();
    await step(page);
    expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.id, covered)).toBe(
      'sentinel',
    );
    expect(await state(page), stage).toMatchObject({
      ...original,
      last: { reason: 'unavailable' },
      preview: null,
    });
    expect(await point(page, 1.5, 1.5)).toEqual(start);
  }
  await control.evaluate((button) => button.remove());
  await drag(page, start, end);
  await step(page);
  await page.mouse.up();
  await step(page);
  expect(await state(page)).toMatchObject({ place: moved, proposals: 0, changes: ['move'] });
});

test('requires a visible source before and after specimen changes', async ({ page }) => {
  await placementPage(page, { count: 4 });
  const result = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const { x, y } = engine.project(1.5, 1.5, 0, { x: 0, y: 0 });
    const editor = engine.placement!;
    const cover = (width: number) => {
      engine.setPreviews([
        {
          key: 'window',
          specimenId: engine.specimens[0]!.id,
          mode: 'plan',
          rectCss: { x: x - 40, y: y - 40, width, height: 80 },
        },
      ]);
      step();
    };
    cover(80);
    const hidden = editor.begin('n0');
    editor.cancel();
    // Cover the center and leave the right side available.
    cover(48);
    const partial = editor.begin('n0');
    cover(80);
    return { hidden, partial, active: editor.cancel() };
  });
  expect(result).toEqual({
    hidden: { ok: false, reason: 'unavailable' },
    partial: { ok: true },
    active: false,
  });
  expect(await state(page)).toMatchObject({
    ...original,
    last: { reason: 'cancelled' },
    preview: null,
  });
});

for (const dpr of [0.75, 1]) {
  test.describe(`placement at DPR ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });
    test('requires a backing pixel in the gap between specimen windows', async ({ page }) => {
      await placementPage(page, { count: 4, adaptive: true });
      const result = await page.evaluate(
        (target) => {
          const { engine, step, area } = window.runtimeLab;
          const editor = engine.placement!;
          // Check the first displayed size before another frame can mask a stale pixel scale.
          const first = editor.begin('n0');
          editor.cancel();
          engine.flyTo({ centerU: 3.53125, centerV: 2.5, zoom: 48 }, 0);
          // Keep [222,223) open in CSS. The edges both round to 167 at DPR 0.75.
          const panel = (x: number, y: number, width: number, height: number) => ({
            x,
            y,
            width,
            height,
          });
          const gap = (y: number, h: number) => [panel(176, y, 46, h), panel(223, y, 49, h)];
          function cover(panels: ReturnType<typeof panel>[]) {
            engine.setPreviews(
              panels.map((clipCss, i) => ({
                key: String(i),
                mode: 'plan',
                specimenId: engine.specimens[0]!.id,
                rectCss: panel(152, 96, 144, 230),
                clipCss,
              })),
            );
            step();
          }
          cover(gap(110, 96));
          const source = () => area(176, 110, 96, 96);
          const initial = source();
          const move = editor.move('n0', target);
          if (!move.ok) {
            throw new Error(move.reason);
          }
          step();
          const absent = source();
          if (!editor.undo(move.transaction).ok) {
            throw new Error('Expected undo');
          }
          step();
          const began = editor.begin('n0');
          editor.cancel();
          // Keep the destination center clickable with the same gap on its top edge.
          cover([
            ...gap(210, 32),
            panel(176, 274, 96, 32),
            panel(176, 242, 32, 32),
            panel(240, 242, 32, 32),
          ]);
          const armed = editor.begin('n0');
          step();
          return { first, visible: initial.some((v, i) => v !== absent[i]), began, armed };
        },
        slot(3, 3),
      );
      const open = dpr === 1;
      expect(result).toEqual({
        first: { ok: true },
        visible: open,
        began: open ? { ok: true } : { ok: false, reason: 'unavailable' },
        armed: { ok: true },
      });
      const to = await point(page, 1.5, 3.5);
      await page.mouse.move(to.x, to.y);
      await step(page);
      expect((await state(page)).preview).toMatchObject({
        target: slot(1, 3),
        reason: open ? null : 'unavailable',
      });
      await page.mouse.click(to.x, to.y);
      await step(page);
      expect(await state(page)).toMatchObject({ revision: open ? 3 : 2, preview: null });
    });
  });
}

test('requires an exposed edge even when a specimen leaves the destination clickable', async ({
  page,
}) => {
  await placementPage(page, { count: 4 });
  await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const move = engine.placement!.move('n0', {
      explicitContainerId: 'root',
      localU: 3,
      localV: 3,
    });
    if (!move.ok) {
      throw new Error(move.reason);
    }
    step();
    // The target extends offscreen on three sides. A card covers its right edge at x=100.
    engine.flyTo({ centerU: 2 + 220 / 450, centerV: 3.5, zoom: 450 }, 0);
    engine.setPreviews([
      {
        key: 'strip',
        specimenId: engine.specimens[0]!.id,
        mode: 'plan',
        rectCss: { x: 72, y: 0, width: 56, height: 420 },
      },
    ]);
    step();
  });
  for (const blocked of [true, false]) {
    if (!blocked) {
      await page.evaluate(() => window.runtimeLab.engine.setPreviews([]));
      await step(page);
    }
    expect(await page.evaluate(() => window.runtimeLab.engine.placement!.begin('n0'))).toEqual({
      ok: true,
    });
    await page.mouse.move(40, 210);
    await step(page);
    expect((await state(page)).preview).toMatchObject({
      target: slot(1, 3),
      reason: blocked ? 'unavailable' : null,
    });
    await page.mouse.click(40, 210);
    await step(page);
    expect(await state(page)).toMatchObject({ revision: blocked ? 1 : 2, preview: null });
  }
});

test('keeps a visible roof draggable but refuses a destination filling the viewport', async ({
  page,
}) => {
  await placementPage(page, { count: 4, mode: 'isometric', adaptive: true });
  await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    engine.placement!.move('n0', { explicitContainerId: 'root', localU: 3, localV: 3 });
    step();
  });
  for (const zoom of [4096, 1024]) {
    await page.evaluate(
      (zoom) => window.runtimeLab.engine.flyTo({ centerU: 1.23, centerV: 1.23, zoom }, 0),
      zoom,
    );
    await step(page);
    await drag(page, { x: 320, y: 315 }, { x: 321, y: 130 });
    await step(page);
    expect((await state(page)).preview).toMatchObject({
      target: slot(1, 1),
      reason: zoom === 4096 ? 'unavailable' : null,
    });
    await page.mouse.up();
    await step(page);
    expect(await state(page)).toMatchObject({ revision: zoom === 4096 ? 1 : 2, preview: null });
  }
});

test('waits for pending specimen masks and checks a new mask from canMove', async ({ page }) => {
  await placementPage(page, { count: 4 });
  const start = await point(page, 1.5, 1.5);
  const end = await point(page, 1.5, 3.5);
  for (const timing of ['before', 'during', 'clear']) {
    await page.evaluate(
      ({ timing, start }) => {
        const { engine, step } = window.runtimeLab;
        const { scene, options, previews } = window.placementLab;
        const cover = () =>
          engine.setPreviews([
            {
              key: 'window',
              specimenId: engine.specimens[0]!.id,
              mode: 'plan',
              rectCss: { x: start.x - 40, y: start.y - 40, width: 80, height: 80 },
            },
          ]);
        engine.setScene(scene, {
          placement: {
            ...options,
            canMove() {
              if (timing === 'during' && previews.at(-1)?.reason === null) {
                cover();
              }
              return true;
            },
          },
        });
        engine.setPreviews([]);
        step();
        if (timing === 'before') {
          window.addEventListener('pointerup', cover, { capture: true, once: true });
        }
      },
      { timing, start },
    );
    await drag(page, start, end);
    await step(page);
    expect((await state(page)).preview).toMatchObject({ reason: null });
    await page.mouse.up();
    await step(page);
    expect(await step(page)).toMatchObject({ idle: true });
    expect(await state(page)).toMatchObject({
      revision: timing === 'clear' ? 1 : 0,
      preview: null,
      proposals: 0,
    });
  }
});

test('rejects a resize during canMove even when the target stays centered', async ({ page }) => {
  await placementPage(page, { count: 4 });
  await page.evaluate(() => {
    const { host, engine, step } = window.runtimeLab;
    const { scene, options, previews } = window.placementLab;
    host.style.margin = '0 auto';
    engine.setScene(scene, {
      placement: {
        ...options,
        canMove() {
          if (previews.at(-1)?.reason === null) {
            host.style.width = '320px';
          }
          return true;
        },
      },
    });
    engine.flyTo({ centerU: 1.5, centerV: 3.5, zoom: 48 }, 0);
    step();
  });
  const end = await point(page, 1.5, 3.5);
  await drag(page, await point(page, 1.5, 1.5), end);
  await step(page);
  expect((await state(page)).preview).toMatchObject({ target: slot(1, 3), reason: null });
  await page.mouse.up();
  expect(
    await page.evaluate(() => {
      const { left, width } = window.runtimeLab.canvas.getBoundingClientRect();
      return { width, center: left + width / 2 };
    }),
  ).toEqual({ width: 320, center: end.x });
  await step(page);
  expect(await state(page)).toMatchObject({ ...original, preview: null });
});

test('cancels an armed click if canMove translates the surface without resizing', async ({
  page,
}) => {
  await placementPage(page, { count: 4 });
  await page.evaluate(() => {
    const { host, engine, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    let calls = 0;
    engine.setScene(scene, {
      placement: {
        ...options,
        canMove() {
          if (++calls === 2) {
            host.style.transform = 'translateY(-96px)';
          }
          return true;
        },
      },
    });
    engine.flyTo({ centerU: 3.5, centerV: 2.5, zoom: 48 }, 0);
    step();
    if (!engine.placement!.begin('n1').ok) {
      throw new Error('Expected begin to start');
    }
  });
  const occupied = await point(page, 1.5, 1.5);
  await page.mouse.move(occupied.x, occupied.y);
  await step(page);
  expect((await state(page)).preview).toMatchObject({ target: slot(1, 1), reason: 'occupied' });
  await page.mouse.click(occupied.x, occupied.y);
  await step(page);
  expect(await state(page)).toMatchObject({
    revision: 0,
    last: { reason: 'cancelled' },
    preview: null,
    changes: [],
  });
});

test('cancels a direct drag release without pointermove if canMove translates the surface', async ({
  page,
}) => {
  await placementPage(page, { count: 4 });
  await page.evaluate(() => {
    const { host, engine, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    let calls = 0;
    engine.setScene(scene, {
      placement: {
        ...options,
        canMove() {
          if (++calls === 2) {
            host.style.transform = 'translateY(-96px)';
          }
          return true;
        },
      },
    });
    engine.flyTo({ centerU: 3.5, centerV: 2.5, zoom: 48 }, 0);
    step();
  });
  const start = await point(page, 1.5, 1.5);
  const occupied = await point(page, 3.5, 1.5);
  await page.evaluate(
    ({ from, to }) => {
      const surface = window.runtimeLab.canvas.parentElement!;
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 1,
          clientX: from.x,
          clientY: from.y,
        }),
      );
      surface.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 0,
          clientX: to.x,
          clientY: to.y,
        }),
      );
    },
    { from: start, to: occupied },
  );
  await step(page);
  expect(await state(page)).toMatchObject({
    revision: 0,
    count: 0,
    changes: [],
  });
});

for (const trigger of ['blur', 'pointercancel'] as const) {
  test(`clears hover even if onPreview throws during ${trigger}`, async ({ page }) => {
    await placementPage(page, { count: 4 });
    await page.evaluate(() => {
      const { engine, step } = window.runtimeLab;
      const { scene, options } = window.placementLab;
      const prev = options.onPreview;
      (window as unknown as { __previewThrows: number }).__previewThrows = 0;
      engine.setScene(scene, {
        placement: {
          ...options,
          onPreview(p) {
            prev?.(p);
            if (p?.reason === 'cancelled' || p === null) {
              (window as unknown as { __previewThrows: number }).__previewThrows++;
              throw new Error('preview threw');
            }
          },
        },
      });
      step();
    });
    const start = await point(page, 1.5, 1.5);
    const over = await point(page, 3.5, 1.5);
    await drag(page, start, over);
    await step(page);
    expect(await page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId)).toBe('n1');
    const result = await page.evaluate((trigger) => {
      const { engine, canvas, step } = window.runtimeLab;
      const surface = canvas.parentElement!;
      // Catch uncaught DOM listener error so pageerror does not fail the test.
      const ignore = (event: ErrorEvent) => event.preventDefault();
      window.addEventListener('error', ignore);
      try {
        if (trigger === 'blur') {
          const button = document.createElement('button');
          document.body.append(button);
          button.focus();
          button.remove();
        } else {
          surface.dispatchEvent(
            new PointerEvent('pointercancel', {
              bubbles: true,
              pointerId: 1,
              pointerType: 'mouse',
              isPrimary: true,
            }),
          );
        }
      } finally {
        window.removeEventListener('error', ignore);
      }
      step();
      step();
      return {
        hoveredId: engine.interaction.hoveredId,
        active: engine.placement!.cancel(),
        throws: (window as unknown as { __previewThrows: number }).__previewThrows,
      };
    }, trigger);
    expect(result).toEqual({ hoveredId: null, active: false, throws: 2 });
  });
}

for (const trigger of ['pointerleave', 'rejected-pointermove'] as const) {
  test(`clears hover on ${trigger} even when onPreview throws or moves in onPreview(null)`, async ({
    page,
  }) => {
    await placementPage(page, { count: 4 });
    await page.evaluate(() => {
      const { engine, step } = window.runtimeLab;
      const { scene, options } = window.placementLab;
      const prev = options.onPreview;
      (window as unknown as { __throwMode: string }).__throwMode = 'none';
      (window as unknown as { __moveOnNull: boolean }).__moveOnNull = false;
      (window as unknown as { __movedResult: unknown }).__movedResult = null;
      engine.setScene(scene, {
        placement: {
          ...options,
          onPreview(p) {
            prev?.(p);
            const win = window as unknown as {
              __throwMode: string;
              __moveOnNull: boolean;
              __movedResult: unknown;
            };
            if (win.__throwMode === 'outside' && p?.reason === 'outside') {
              throw new Error('outside threw');
            }
            if (win.__throwMode === 'outside' && p === null && win.__moveOnNull) {
              win.__moveOnNull = false;
              win.__movedResult = engine.placement!.move('n0', {
                explicitContainerId: 'root',
                localU: 1,
                localV: 3,
              });
            }
            if (win.__throwMode === 'escape' && (p?.reason === 'cancelled' || p === null)) {
              throw new Error('escape threw');
            }
          },
        },
      });
      step();
    });

    const over = await point(page, 3.5, 1.5);
    const dispatchExit = async (moveOnNull: boolean) => {
      await page.evaluate(() => {
        const { engine, step } = window.runtimeLab;
        engine.placement!.begin('n0');
        step();
      });
      await page.mouse.move(over.x, over.y);
      await step(page);
      expect(await page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId)).toBe('n1');

      return page.evaluate(
        ({ trigger, over, moveOnNull }) => {
          const { engine, canvas, step } = window.runtimeLab;
          const surface = canvas.parentElement!;
          const win = window as unknown as {
            __throwMode: string;
            __moveOnNull: boolean;
            __movedResult: unknown;
          };
          win.__throwMode = 'outside';
          win.__moveOnNull = moveOnNull;
          win.__movedResult = null;
          const caught: string[] = [];
          const onError = (event: ErrorEvent) => {
            caught.push(event.message);
            event.preventDefault();
          };
          const prevent = (event: PointerEvent) => event.preventDefault();
          window.addEventListener('error', onError);
          if (trigger === 'rejected-pointermove') {
            surface.addEventListener('pointermove', prevent, { capture: true });
          }
          let immediateHover: string | null;
          try {
            if (trigger === 'pointerleave') {
              surface.dispatchEvent(
                new PointerEvent('pointerleave', {
                  bubbles: false,
                  pointerId: 1,
                  pointerType: 'mouse',
                  isPrimary: true,
                }),
              );
            } else {
              surface.dispatchEvent(
                new PointerEvent('pointermove', {
                  bubbles: true,
                  cancelable: true,
                  clientX: over.x,
                  clientY: over.y,
                  buttons: 0,
                  pointerId: 1,
                  pointerType: 'mouse',
                  isPrimary: true,
                }),
              );
            }
            immediateHover = engine.interaction.hoveredId;
          } finally {
            if (trigger === 'rejected-pointermove') {
              surface.removeEventListener('pointermove', prevent, { capture: true });
            }
            window.removeEventListener('error', onError);
            win.__throwMode = 'none';
            win.__moveOnNull = false;
          }
          step();
          step();
          return {
            immediateHover,
            hoveredId: engine.interaction.hoveredId,
            active: engine.placement!.cancel(),
            caughtCount: caught.length,
            movedOk:
              moveOnNull &&
              typeof win.__movedResult === 'object' &&
              win.__movedResult !== null &&
              (win.__movedResult as { ok?: boolean }).ok === true,
          };
        },
        { trigger, over, moveOnNull },
      );
    };

    expect(await dispatchExit(false)).toEqual({
      immediateHover: null,
      hoveredId: null,
      active: false,
      caughtCount: 1,
      movedOk: false,
    });
    expect(await dispatchExit(true)).toEqual({
      immediateHover: null,
      hoveredId: null,
      active: false,
      caughtCount: 1,
      movedOk: true,
    });

    if (trigger === 'pointerleave') {
      const escapeResult = await page.evaluate(() => {
        const { engine, canvas, step } = window.runtimeLab;
        const surface = canvas.parentElement!;
        surface.focus();
        engine.interaction.setFocus('n0');
        engine.placement!.begin('n0');
        step();
        (window as unknown as { __throwMode: string }).__throwMode = 'escape';
        let outerEscapes = 0;
        const onKey = (event: KeyboardEvent) => {
          if (event.key === 'Escape' && !event.defaultPrevented) {
            outerEscapes++;
          }
        };
        const onError = (event: ErrorEvent) => event.preventDefault();
        window.addEventListener('keydown', onKey);
        window.addEventListener('error', onError);
        let prevented: boolean;
        let repeatPrevented: boolean;
        try {
          const first = new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          });
          surface.dispatchEvent(first);
          prevented = first.defaultPrevented;
          const rep = new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
            repeat: true,
          });
          surface.dispatchEvent(rep);
          repeatPrevented = rep.defaultPrevented;
        } finally {
          window.removeEventListener('keydown', onKey);
          window.removeEventListener('error', onError);
          (window as unknown as { __throwMode: string }).__throwMode = 'none';
        }
        step();
        return {
          prevented,
          repeatPrevented,
          outerEscapes,
          active: engine.placement!.cancel(),
          focusedId: engine.interaction.focusedId,
        };
      });
      expect(escapeResult).toEqual({
        prevented: true,
        repeatPrevented: true,
        outerEscapes: 0,
        active: false,
        focusedId: 'n0',
      });
    }
  });
}

test('commits nested pointerup destination over stale drag move and aborts start on pointercancel', async ({
  page,
}) => {
  await placementPage(page, { count: 4 });
  const start = await point(page, 1.5, 1.5);
  const moveSlot = await point(page, 1.5, 3.5);
  const releaseSlot = await point(page, 3.5, 3.5);

  await page.evaluate((releaseSlot) => {
    const { engine, canvas, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    const surface = canvas.parentElement!;
    let allowCount = 0;
    let activePointerId = 1;
    const captureId = (event: PointerEvent) => {
      activePointerId = event.pointerId;
    };
    surface.addEventListener('pointerdown', captureId, { capture: true });
    (window as unknown as { __nestedReleaseCleanup: () => void }).__nestedReleaseCleanup = () =>
      surface.removeEventListener('pointerdown', captureId, { capture: true });
    (window as unknown as { __allowCount: () => number }).__allowCount = () => allowCount;
    engine.setScene(scene, {
      placement: {
        ...options,
        canMove() {
          allowCount++;
          if (allowCount === 2) {
            surface.dispatchEvent(
              new PointerEvent('pointerup', {
                bubbles: true,
                cancelable: true,
                button: 0,
                buttons: 0,
                clientX: releaseSlot.x,
                clientY: releaseSlot.y,
                pointerId: activePointerId,
                pointerType: 'mouse',
                isPrimary: true,
              }),
            );
          }
          return true;
        },
      },
    });
    step();
  }, releaseSlot);

  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(moveSlot.x, moveSlot.y);
  await page.mouse.up();

  const nestedRelease = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    (window as unknown as { __nestedReleaseCleanup: () => void }).__nestedReleaseCleanup();
    step();
    step();
    const saved = engine.placement!.save();
    return {
      allowCount: (window as unknown as { __allowCount: () => number }).__allowCount(),
      revision: saved.revision,
      pins: saved.patch.nodePins,
      active: engine.placement!.cancel(),
    };
  });
  expect(nestedRelease).toEqual({
    allowCount: 3,
    revision: 1,
    pins: [{ nodeId: 'n0', ...slot(3, 3) }],
    active: false,
  });

  // 2. Denied or throwing canMove with a nested pointerup must still retire the gesture (revision stays 1).
  for (const mode of ['deny', 'throw'] as const) {
    await page.evaluate(
      ({ mode, releaseSlot }) => {
        const { engine, canvas, step } = window.runtimeLab;
        const { scene, options } = window.placementLab;
        const surface = canvas.parentElement!;
        let allowCount = 0;
        let activePointerId = 1;
        const captureId = (event: PointerEvent) => {
          activePointerId = event.pointerId;
        };
        surface.addEventListener('pointerdown', captureId, { capture: true });
        (window as unknown as { __nestedCleanup: () => void }).__nestedCleanup = () =>
          surface.removeEventListener('pointerdown', captureId, { capture: true });
        engine.setScene(scene, {
          placement: {
            ...options,
            canMove() {
              allowCount++;
              if (allowCount === 2) {
                surface.dispatchEvent(
                  new PointerEvent('pointerup', {
                    bubbles: true,
                    cancelable: true,
                    button: 0,
                    buttons: 0,
                    clientX: releaseSlot.x,
                    clientY: releaseSlot.y,
                    pointerId: activePointerId,
                    pointerType: 'mouse',
                    isPrimary: true,
                  }),
                );
                if (mode === 'throw') {
                  throw new Error('denied boom');
                }
                return false;
              }
              return true;
            },
          },
        });
        step();
      },
      { mode, releaseSlot },
    );
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(moveSlot.x, moveSlot.y);
    await page.mouse.up();
    const denied = await page.evaluate(() => {
      const { engine, step } = window.runtimeLab;
      (window as unknown as { __nestedCleanup: () => void }).__nestedCleanup();
      step();
      step();
      return { revision: engine.placement!.revision, active: engine.placement!.cancel() };
    });
    expect(denied).toEqual({ revision: 0, active: false });
  }

  // 3. Nested background pointerdown inside canMove during drag start leaves no zombie pressed gesture.
  const background = await point(page, 0.25, 0.25);
  await page.evaluate((bg) => {
    const { engine, canvas, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    const surface = canvas.parentElement!;
    let pointerId = 1;
    let nestedFired = false;
    const captureId = (event: PointerEvent) => {
      pointerId = event.pointerId;
    };
    surface.addEventListener('pointerdown', captureId, { capture: true });
    (window as unknown as { __nestedBgCleanup: () => void }).__nestedBgCleanup = () =>
      surface.removeEventListener('pointerdown', captureId, { capture: true });
    engine.setScene(scene, {
      placement: {
        ...options,
        canMove() {
          if (!nestedFired) {
            nestedFired = true;
            surface.dispatchEvent(
              new PointerEvent('pointerdown', {
                bubbles: true,
                cancelable: true,
                button: 0,
                buttons: 1,
                clientX: bg.x,
                clientY: bg.y,
                pointerId,
                pointerType: 'mouse',
                isPrimary: true,
              }),
            );
          }
          return true;
        },
      },
    });
    step();
  }, background);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.up();
  const nestedBg = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    (window as unknown as { __nestedBgCleanup: () => void }).__nestedBgCleanup();
    const staleActive = engine.placement!.cancel();
    const nextBegin = engine.placement!.begin('n1');
    const nextCancel = engine.placement!.cancel();
    step();
    return { staleActive, nextBegin, nextCancel };
  });
  expect(nestedBg).toEqual({ staleActive: false, nextBegin: { ok: true }, nextCancel: true });

  // 4. Uncaught throw from onPreview('cancelled') during Shift-pointerdown does not leak startingId.
  const throwCancel = await page.evaluate((pt) => {
    const { engine, canvas, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    const surface = canvas.parentElement!;
    let armedThrow = true;
    engine.setScene(scene, {
      placement: {
        ...options,
        canMove: () => true,
        onPreview(p) {
          options.onPreview?.(p);
          if (armedThrow && p?.reason === 'cancelled') {
            armedThrow = false;
            throw new Error('cancel preview boom');
          }
        },
      },
    });
    step();
    const began = engine.placement!.begin('n0');
    step();
    let caught = 0;
    const onError = (event: ErrorEvent) => {
      caught++;
      event.preventDefault();
    };
    window.addEventListener('error', onError);
    try {
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          shiftKey: true,
          clientX: pt.x,
          clientY: pt.y,
          pointerId: 12,
          pointerType: 'mouse',
          isPrimary: true,
        }),
      );
    } finally {
      window.removeEventListener('error', onError);
    }
    const afterBegin = engine.placement!.begin('n0');
    const afterCancel = engine.placement!.cancel();
    step();
    return { began, caught, afterBegin, afterCancel };
  }, start);
  expect(throwCancel).toEqual({
    began: { ok: true },
    caught: 1,
    afterBegin: { ok: true },
    afterCancel: true,
  });

  // 5. Synchronous pointercancel in BOTH allowsPoint (1st probe) and sourceVisible (2nd probe)
  //    aborts pointerdown completely: zero canMove calls, zero drag commit, zero zombie gesture.
  for (const probeIndex of [1, 2] as const) {
    await page.evaluate((targetProbe) => {
      const { engine, canvas, step } = window.runtimeLab;
      const { scene, options } = window.placementLab;
      const surface = canvas.parentElement!;
      let canMoveCalls = 0;
      engine.setScene(scene, {
        placement: {
          ...options,
          canMove() {
            canMoveCalls++;
            return true;
          },
        },
      });
      step();
      let pointerId = 1;
      let armed = false;
      let calls = 0;
      const original = document.elementFromPoint.bind(document);
      (
        window as unknown as {
          __cancelProbeState: () => { cancelled: boolean; canMoveCalls: number };
        }
      ).__cancelProbeState = () => ({ cancelled: calls >= targetProbe, canMoveCalls });
      document.elementFromPoint = (x: number, y: number) => {
        const hit = original(x, y);
        if (armed && ++calls === targetProbe) {
          document.elementFromPoint = original;
          surface.dispatchEvent(
            new PointerEvent('pointercancel', {
              bubbles: true,
              pointerId,
              pointerType: 'mouse',
              isPrimary: true,
            }),
          );
        }
        return hit;
      };
      surface.addEventListener(
        'pointerdown',
        (event: PointerEvent) => {
          pointerId = event.pointerId;
          armed = true;
        },
        { capture: true, once: true },
      );
    }, probeIndex);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(releaseSlot.x, releaseSlot.y);
    await page.mouse.up();
    const cancelledStart = await page.evaluate(() => {
      const { engine, step } = window.runtimeLab;
      step();
      step();
      const probe = (
        window as unknown as {
          __cancelProbeState: () => { cancelled: boolean; canMoveCalls: number };
        }
      ).__cancelProbeState();
      const staleActive = engine.placement!.cancel();
      const nextBegin = engine.placement!.begin('n1');
      const nextCancel = engine.placement!.cancel();
      step();
      return {
        ...probe,
        revision: engine.placement!.revision,
        staleActive,
        nextBegin,
        nextCancel,
      };
    });
    expect(cancelledStart).toEqual({
      cancelled: true,
      canMoveCalls: 0,
      revision: 0,
      staleActive: false,
      nextBegin: { ok: true },
      nextCancel: true,
    });
  }
});

for (const trigger of ['pointerleave', 'rejected-pointermove'] as const) {
  test(`preserves explicit setHover after deferred ${trigger} before the first frame of a replaced scene`, async ({
    page,
  }) => {
    await placementPage(page, { count: 4 });
    const over = await point(page, 3.5, 1.5);
    await page.mouse.move(over.x, over.y);
    await step(page);
    expect(await page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId)).toBe('n1');

    const result = await page.evaluate(
      ({ trigger, over }) => {
        const { engine, canvas, step } = window.runtimeLab;
        const { scene, options } = window.placementLab;
        const surface = canvas.parentElement!;
        engine.setScene(scene, { placement: options });
        const prevent = (event: PointerEvent) => event.preventDefault();
        if (trigger === 'rejected-pointermove') {
          surface.addEventListener('pointermove', prevent, { capture: true });
        }
        try {
          if (trigger === 'pointerleave') {
            surface.dispatchEvent(
              new PointerEvent('pointerleave', {
                bubbles: false,
                pointerId: 1,
                pointerType: 'mouse',
                isPrimary: true,
              }),
            );
          } else {
            surface.dispatchEvent(
              new PointerEvent('pointermove', {
                bubbles: true,
                cancelable: true,
                clientX: over.x,
                clientY: over.y,
                buttons: 0,
                pointerId: 1,
                pointerType: 'mouse',
                isPrimary: true,
              }),
            );
          }
        } finally {
          if (trigger === 'rejected-pointermove') {
            surface.removeEventListener('pointermove', prevent, { capture: true });
          }
        }
        engine.interaction.setHover('n2');
        const beforeFrame = engine.interaction.hoveredId;
        step();
        step();
        return { beforeFrame, afterFrame: engine.interaction.hoveredId };
      },
      { trigger, over },
    );
    expect(result).toEqual({ beforeFrame: 'n2', afterFrame: 'n2' });
  });
}

test('does not click through the moving prism to its own vacated slot', async ({ page }) => {
  await placementPage(page, { mode: 'isometric', count: 4 });
  const from = await point(page, 1.5, 1.5, 1.64175);
  const to = await point(page, 3.5, 3.5);
  await drag(page, from, to);
  await step(page);
  await page.mouse.up();
  await step(page);
  const pinned = { slot: slot(3, 3), pinned: true };
  expect((await state(page)).place).toEqual(pinned);

  // The roof projects onto approximately (1.49, 1.49) on the ground.
  const roof = await point(page, 3.5, 3.5, 1.64175);
  const under = await point(page, 1.5, 1.5);
  expect(Math.hypot(roof.x - under.x, roof.y - under.y)).toBeLessThan(1);
  for (const direct of [true, false]) {
    if (direct) {
      await drag(page, roof, to);
    } else {
      expect(await page.evaluate(() => window.runtimeLab.engine.placement!.begin('n0'))).toEqual({
        ok: true,
      });
    }
    await page.mouse.move(roof.x, roof.y);
    await step(page);
    expect((await state(page)).preview).toMatchObject({ reason: 'same' });
    if (!direct) {
      await page.mouse.down();
    }
    await page.mouse.up();
    await step(page);
    expect(await state(page)).toMatchObject({
      revision: 1,
      place: pinned,
      proposals: 0,
      preview: null,
      last: { reason: 'same' },
    });
  }
  await page.mouse.click(roof.x, roof.y);
  expect((await state(page)).selection).toEqual(['n0']);
});

test.describe('scaled editing surface', () => {
  test.use({ deviceScaleFactor: 2 });
  test('keeps four CSS pixels a tap and retains the candidate after leaving a narrow face', async ({
    page,
  }) => {
    await placementPage(page, { count: 4 });
    await page.evaluate(() => {
      Object.assign(window.runtimeLab.host.style, {
        transform: 'scale(2, 1.5)',
        transformOrigin: '0 0',
      });
    });
    const center = await point(page, 1.5, 1.5);
    await drag(page, center, { x: center.x + 8, y: center.y });
    await page.mouse.up();
    expect((await state(page)).selection).toEqual(['n0']);
    await page.keyboard.down('Shift');
    await page.mouse.click(center.x, center.y);
    await page.keyboard.up('Shift');
    expect((await state(page)).selection).toEqual([]);
    const edge = await point(page, 1.98, 1.5);
    const target = await point(page, 1.5, 3.5);
    await drag(page, edge, { x: edge.x + 6, y: edge.y });
    await page.mouse.move(target.x, target.y);
    await step(page);
    await page.mouse.up();
    expect(await step(page)).toMatchObject({ dpr: 2 });
    expect(await state(page)).toMatchObject({
      changes: ['move'],
      place: { slot: slot(1, 3), pinned: true },
      proposals: 2,
      selection: [],
    });
    expect(await point(page, 1.5, 1.5)).toEqual(center);
  });
});

for (const enabled of [false, true]) {
  test(`drags pan the camera on ${enabled ? 'a locked node' : 'a read-only map'}`, async ({
    page,
  }) => {
    await placementPage(page, { enabled, count: 4 });
    const u = enabled ? 5.5 : 1.5;
    const start = await point(page, u, 1.5);
    await page.mouse.move(start.x, start.y);
    expect((await state(page)).hover).toBe(enabled ? 'n2' : 'n0');
    await drag(page, start, { x: start.x + 24, y: start.y });
    await page.mouse.up();
    expect((await point(page, u, 1.5)).x).toBeCloseTo(start.x + 24);
    expect(await state(page)).toMatchObject({ changes: [], count: 0, proposals: 0 });
  });
}

test('never accepts a target whose entire cue cannot fit in the active budget', async ({
  page,
}) => {
  await placementPage(page, { count: 4, adaptive: true });
  const result = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    engine.flyTo({ centerU: 3.5, centerV: 2.5, zoom: 6 }, 0);
    const mandatory = step().submittedInstances;
    // Leave room for one footprint, but never both.
    const maxInstances = mandatory + 5;
    engine.setScene(scene, { lod: { maxInstances }, placement: options });
    const frame = step();
    return { maxInstances, detail: frame.detail, cost: frame.submittedInstances };
  });
  expect(result.detail).toBe('coarse');
  const start = await point(page, 1.5, 1.5);
  const target = await point(page, 1.5, 3.5);
  await drag(page, start, target);
  expect((await step(page)).submittedInstances).toBeLessThanOrEqual(result.maxInstances);
  await page.mouse.up();
  await step(page);
  expect(await state(page)).toMatchObject({
    ...original,
    last: { reason: 'unavailable' },
    preview: null,
  });
  expect(await point(page, 1.5, 1.5)).toEqual(start);
});

test('rejects a revoked permission on release and leaves the next gesture usable', async ({
  page,
}) => {
  await placementPage(page);
  const start = await point(page, 1.5, 1.5);
  const end = await point(page, 1.5, 19.5);
  await drag(page, start, end);
  await step(page);
  const conflicts = await page.evaluate((target) => {
    const editor = window.runtimeLab.engine.placement!;
    window.placementLab.allowed = false;
    return [editor.begin('n1'), editor.move('n1', target)];
  }, moved.slot);
  expect(conflicts).toEqual([
    { ok: false, reason: 'unavailable' },
    { ok: false, reason: 'unavailable' },
  ]);
  await page.mouse.up();
  await step(page);
  expect(await state(page)).toMatchObject({
    ...original,
    last: { reason: 'denied' },
    preview: null,
  });
  await page.evaluate(() => {
    window.placementLab.allowed = true;
  });
  await drag(page, start, end);
  await page.mouse.up();
  expect(await state(page)).toMatchObject(original);
  await step(page);
  await step(page);
  expect(await state(page)).toMatchObject({ place: moved, proposals: 0, changes: ['move'] });
});

for (const action of ['releases', 'takes']) {
  test(`stops placement when a parent ${action} pending pointer capture`, async ({ page }) => {
    await placementPage(page);
    const start = await point(page, 1.5, 1.5);
    const end = await point(page, 1.5, 19.5);
    const intercept = () =>
      page.evaluate((action) => {
        const { host, canvas } = window.runtimeLab;
        host.addEventListener(
          'pointerdown',
          (event) => {
            event.stopPropagation();
            if (action === 'takes') {
              host.setPointerCapture(event.pointerId);
            } else {
              canvas.parentElement!.releasePointerCapture(event.pointerId);
            }
          },
          { once: true },
        );
      }, action);
    await intercept();
    await drag(page, start, end);
    await step(page);
    await page.mouse.up();
    await step(page);
    expect(await state(page)).toMatchObject(original);
    expect(await point(page, 1.5, 1.5)).toEqual(start);

    // The first event after the press may be the release itself.
    expect(await page.evaluate(() => window.runtimeLab.engine.placement!.begin('n0'))).toEqual({
      ok: true,
    });
    await page.mouse.move(end.x, end.y);
    await step(page);
    await intercept();
    await page.mouse.down();
    await page.mouse.up();
    await step(page);
    expect(await state(page)).toMatchObject({
      ...original,
      last: { reason: 'cancelled' },
      preview: null,
    });
    expect(await page.evaluate(() => window.runtimeLab.engine.placement!.cancel())).toBe(false);
  });
}

test('interrupts a captured drag on focus loss, pointer cancellation or a second contact', async ({
  page,
}) => {
  await placementPage(page);
  const start = await point(page, 1.5, 1.5);
  const end = await point(page, 1.5, 19.5);
  for (const reason of ['focus', 'capture', 'pointercancel', 'second']) {
    await drag(page, start, end);
    await step(page);
    expect((await state(page)).preview).toMatchObject({ target: moved.slot, reason: null });
    if (reason === 'focus') {
      await page.locator('#sentinel').focus();
    } else if (reason === 'second') {
      const neighbor = await point(page, 3.5, 1.5);
      const session = await page.context().newCDPSession(page);
      try {
        await session.send('Emulation.setTouchEmulationEnabled', {
          enabled: true,
          maxTouchPoints: 2,
        });
        await session.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [{ ...neighbor, id: 2 }],
        });
        await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } finally {
        await session.detach();
      }
    } else {
      await page.evaluate((reason) => {
        const surface = window.runtimeLab.canvas.parentElement!;
        if (!surface.hasPointerCapture(1)) {
          throw new Error('Expected the native mouse capture');
        }
        if (reason === 'capture') {
          surface.releasePointerCapture(1);
        } else {
          surface.dispatchEvent(
            new PointerEvent('pointercancel', { pointerId: 1, pointerType: 'mouse' }),
          );
        }
      }, reason);
    }
    await page.mouse.move(end.x + 10, end.y);
    await page.mouse.up();
    await step(page);
    expect(await state(page), reason).toMatchObject({
      ...original,
      last: { reason: 'cancelled' },
      preview: null,
    });
    expect(await point(page, 1.5, 1.5)).toEqual(start);
  }
});

for (const controlled of [false, true]) {
  for (const inputKind of ['touch', 'pen'] as const) {
    test(`cancels armed mode on ${inputKind} tap without selecting underneath, controlled=${controlled}`, async ({
      page,
    }) => {
      await placementPage(page, { count: 4, controlled });
      if (!controlled) {
        const n1 = await point(page, 3.5, 1.5);
        await page.mouse.click(n1.x, n1.y);
        await step(page);
        await page.evaluate(() => {
          window.placementLab.selections.length = 0;
        });
      }
      expect(await page.evaluate(() => window.runtimeLab.engine.placement!.begin('n1'))).toEqual({
        ok: true,
      });
      const free = await point(page, 1.5, 3.5);
      if (inputKind === 'touch') {
        const session = await page.context().newCDPSession(page);
        try {
          await session.send('Emulation.setTouchEmulationEnabled', {
            enabled: true,
            maxTouchPoints: 2,
          });
          await session.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [{ ...free, id: 1 }],
          });
          await session.send('Input.dispatchTouchEvent', {
            type: 'touchEnd',
            touchPoints: [],
          });
        } finally {
          await session.detach();
        }
      } else {
        await page.evaluate(({ x, y }) => {
          const surface = window.runtimeLab.canvas.parentElement!;
          surface.dispatchEvent(
            new PointerEvent('pointerdown', {
              bubbles: true,
              cancelable: true,
              pointerId: 9,
              pointerType: 'pen',
              isPrimary: true,
              button: 0,
              buttons: 1,
              clientX: x,
              clientY: y,
            }),
          );
          surface.dispatchEvent(
            new PointerEvent('pointerup', {
              bubbles: true,
              cancelable: true,
              pointerId: 9,
              pointerType: 'pen',
              isPrimary: true,
              button: 0,
              buttons: 0,
              clientX: x,
              clientY: y,
            }),
          );
        }, free);
      }
      await step(page);
      expect(await state(page)).toMatchObject({
        revision: 0,
        selection: ['n1'],
        proposals: 0,
        last: { reason: 'cancelled' },
        preview: null,
      });
      // The next ordinary click after cancellation works normally.
      await page.mouse.click(free.x, free.y);
      await step(page);
      expect(await state(page)).toMatchObject({
        selection: controlled ? ['n1'] : ['root'],
        proposals: 1,
      });
    });
  }
}

test('does not turn a rejected destination click into a ground selection', async ({ page }) => {
  await placementPage(page);
  const target = await point(page, 1.5, 19.5);
  for (const reason of ['denied', 'travel']) {
    await page.evaluate(() => {
      const { engine } = window.runtimeLab;
      window.placementLab.allowed = true;
      if (!engine.placement!.begin('n0').ok) {
        throw new Error('Destination input did not start');
      }
    });
    await page.mouse.move(target.x, target.y);
    await step(page);
    if (reason === 'denied') {
      await page.evaluate(() => {
        window.placementLab.allowed = false;
      });
    }
    await page.mouse.down();
    if (reason === 'travel') {
      await page.mouse.move(target.x + 5, target.y);
    }
    await page.mouse.up();
    await step(page);
    expect(await state(page)).toMatchObject({
      ...original,
      selection: [],
      last: { reason: reason === 'denied' ? 'denied' : 'cancelled' },
      preview: null,
    });
    expect(await point(page, 1.5, 19.5)).toEqual(target);
  }
});

test('classifies a subpixel strip at the edge of a remote slot before world rounding', async ({
  page,
}) => {
  await placementPage(page, { count: 4 });
  const offset = 2 ** 47;
  await page.evaluate((offset) => {
    const { engine, layout, step } = window.runtimeLab;
    const { graph, options } = window.placementLab;
    const shifted = layout.layoutGraph(graph.scene, { origin: { u: offset, v: -offset } });
    engine.setScene(layout.packScene(shifted), { placement: options });
    engine.flyTo({ centerU: offset + 2.5, centerV: 2.5 - offset, zoom: 80 }, 0);
    step();
  }, offset);
  const start = await point(page, offset + 1.5, 1.5 - offset);
  const edge = await point(page, offset + 2, 3.5 - offset);
  await drag(page, start, edge);
  expect((await state(page)).preview).toMatchObject({ reason: 'outside' });
  // This world delta is smaller than one ULP at the map origin.
  await page.mouse.move(edge.x - 0.25, edge.y);
  await step(page);
  await page.mouse.up();
  await step(page);
  expect(await state(page)).toMatchObject({
    place: { slot: slot(1, 3), pinned: true },
    revision: 1,
  });
});
