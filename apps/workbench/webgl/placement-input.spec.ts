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

for (const enabled of [false, true]) {
  test(`never taps during unclassified pointer travel, placement=${enabled}`, async ({ page }) => {
    await placementPage(page, { count: 4, enabled, swap: true });
    const from = await point(page, 1.5, 1.5);
    const to = await point(page, 3.5, 1.5);
    for (const phase of ['rect', 'samples', 'return', 'nestedMove'] as const) {
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      const ran = await page.evaluate(
        ({ from, to, phase, enabled }) => {
          const surface = window.runtimeLab.canvas.parentElement!;
          const event = (p: typeof to, up = false) =>
            new PointerEvent(up ? 'pointerup' : 'pointermove', {
              bubbles: true,
              composed: true,
              cancelable: true,
              pointerType: 'mouse',
              pointerId: 1,
              isPrimary: true,
              clientX: p.x,
              clientY: p.y,
              buttons: up ? 0 : 1,
            });
          let released = false;
          const release = () => {
            if (!released) {
              released = true;
              surface.dispatchEvent(event(from, phase !== 'nestedMove'));
            }
          };
          const inside = { x: from.x + 2, y: from.y };
          const move = event(phase === 'return' ? from : phase === 'rect' || enabled ? to : inside);
          if (phase === 'rect') {
            const rect = surface.getBoundingClientRect.bind(surface);
            surface.getBoundingClientRect = () => {
              release();
              return rect();
            };
          } else {
            Object.defineProperty(move, 'getCoalescedEvents', {
              value: () => {
                release();
                return phase === 'nestedMove' && enabled ? [] : [event(to), move];
              },
            });
          }
          try {
            surface.dispatchEvent(move);
            return released;
          } finally {
            if (phase === 'rect') {
              Reflect.deleteProperty(surface, 'getBoundingClientRect');
            }
          }
        },
        { from, to, phase, enabled },
      );
      expect(ran, phase).toBe(true);
      await page.mouse.up();
      await step(page);
      expect(await state(page), phase).toMatchObject({ proposals: 0, changes: [] });
    }
    // A fully classified trip at the inclusive radius is still a tap.
    await drag(page, from, { ...from, x: from.x + 4 });
    await page.mouse.up();
    await step(page);
    expect(await state(page)).toMatchObject({ selection: ['n0'], proposals: 1, changes: [] });
  });
}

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
        swap: null,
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

test('rejects unapproved, unchanged and uncovered lane destinations without click or pan', async ({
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
    [3.5, 1.5, 'denied', slot(3, 1)],
    [2.5, 19.5, 'outside', null],
    [1.5, 1.5, 'same', slot(1, 1)],
  ] as const) {
    const cursor = await point(page, u, v);
    await page.mouse.move(cursor.x, cursor.y);
    await step(page);
    expect((await state(page)).preview).toMatchObject({ reason, target });
    if (reason === 'denied') {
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
    const { scene, options, previews } = window.placementLab;
    engine.setScene(scene, {
      placement: {
        ...options,
        canMove() {
          if (previews.at(-1)?.reason === 'denied') {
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
  expect((await state(page)).preview).toMatchObject({ target: slot(1, 1), reason: 'denied' });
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
      // Catch only the injected onPreview error so unexpected errors still fail via pageerror.
      let caughtCount = 0;
      const onError = (event: ErrorEvent) => {
        if (event.error instanceof Error && event.error.message === 'preview threw') {
          caughtCount++;
          event.preventDefault();
        }
      };
      window.addEventListener('error', onError);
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
        window.removeEventListener('error', onError);
      }
      step();
      step();
      return {
        hoveredId: engine.interaction.hoveredId,
        active: engine.placement!.cancel(),
        throws: (window as unknown as { __previewThrows: number }).__previewThrows,
        caughtCount,
      };
    }, trigger);
    expect(result).toEqual({ hoveredId: null, active: false, throws: 2, caughtCount: 1 });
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
            if (event.error instanceof Error && event.error.message === 'outside threw') {
              caught.push(event.error.message);
              event.preventDefault();
            }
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
        let caughtEscape = 0;
        const onError = (event: ErrorEvent) => {
          if (event.error instanceof Error && event.error.message === 'escape threw') {
            caughtEscape++;
            event.preventDefault();
          }
        };
        window.addEventListener('keydown', onKey);
        window.addEventListener('error', onError);
        let prevented: boolean;
        let repeatPrevented: boolean;
        let focusedAfterRepeat: string | null;
        let plainRepeatPrevented: boolean;
        let shiftRepeatPrevented: boolean;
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
          focusedAfterRepeat = engine.interaction.focusedId;

          // Now verify Shift+Escape resets cancelledWithEscape with NO focus/selection mutation in between.
          (window as unknown as { __throwMode: string }).__throwMode = 'none';
          engine.interaction.setFocus(null);
          engine.placement!.begin('n0');
          step();
          surface.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
          );
          const beforeShift = new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
            repeat: true,
          });
          surface.dispatchEvent(beforeShift);
          plainRepeatPrevented = beforeShift.defaultPrevented;
          surface.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'Escape',
              shiftKey: true,
              bubbles: true,
              cancelable: true,
            }),
          );
          const afterShift = new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
            repeat: true,
          });
          surface.dispatchEvent(afterShift);
          shiftRepeatPrevented = afterShift.defaultPrevented;
        } finally {
          window.removeEventListener('keydown', onKey);
          window.removeEventListener('error', onError);
          (window as unknown as { __throwMode: string }).__throwMode = 'none';
        }
        step();
        return {
          prevented,
          repeatPrevented,
          focusedAfterRepeat,
          plainRepeatPrevented,
          shiftRepeatPrevented,
          caughtEscape,
          outerEscapes,
          active: engine.placement!.cancel(),
          focusedId: engine.interaction.focusedId,
        };
      });
      expect(escapeResult).toEqual({
        prevented: true,
        repeatPrevented: true,
        focusedAfterRepeat: 'n0',
        plainRepeatPrevented: true,
        shiftRepeatPrevented: false,
        caughtEscape: 1,
        outerEscapes: 2,
        active: false,
        focusedId: null,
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

  // 2. Denied or throwing canMove with a nested pointerup must still retire the gesture (revision stays 0).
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
        (window as unknown as { __nestedCleanup: () => number }).__nestedCleanup = () => {
          surface.removeEventListener('pointerdown', captureId, { capture: true });
          return allowCount;
        };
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
      const allowCount = (window as unknown as { __nestedCleanup: () => number }).__nestedCleanup();
      step();
      step();
      return {
        allowCount,
        revision: engine.placement!.revision,
        active: engine.placement!.cancel(),
      };
    });
    expect(denied).toEqual({ allowCount: 2, revision: 0, active: false });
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
    (
      window as unknown as {
        __nestedBgState: () => { nestedFired: boolean };
        __nestedBgCleanup: () => void;
      }
    ).__nestedBgState = () => ({ nestedFired });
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
  const nestedBgDown = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const state = (
      window as unknown as { __nestedBgState: () => { nestedFired: boolean } }
    ).__nestedBgState();
    return { ...state, activeRightAfterDown: engine.placement!.cancel() };
  });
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
  expect(nestedBgDown).toEqual({ nestedFired: true, activeRightAfterDown: false });
  expect(nestedBg).toEqual({ staleActive: false, nextBegin: { ok: true }, nextCancel: true });

  // 3b. Second touch pointerdown on document.body during canMove() aborts direct drag start.
  await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    let touchSent = false;
    (window as unknown as { __touchSent: () => boolean }).__touchSent = () => touchSent;
    engine.setScene(scene, {
      placement: {
        ...options,
        canMove() {
          if (!touchSent) {
            touchSent = true;
            document.body.dispatchEvent(
              new PointerEvent('pointerdown', {
                bubbles: true,
                cancelable: true,
                pointerId: 99,
                pointerType: 'touch',
                isPrimary: false,
              }),
            );
          }
          return true;
        },
      },
    });
    step();
  });
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(releaseSlot.x, releaseSlot.y);
  await page.mouse.up();
  const touchInterrupt = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    step();
    step();
    return {
      touchSent: (window as unknown as { __touchSent: () => boolean }).__touchSent(),
      revision: engine.placement!.revision,
      staleActive: engine.placement!.cancel(),
    };
  });
  expect(touchInterrupt).toEqual({ touchSent: true, revision: 0, staleActive: false });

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
      if (event.error instanceof Error && event.error.message === 'cancel preview boom') {
        caught++;
        event.preventDefault();
      }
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

test('guards armed capture probes, early rect/focus shifts, release throws, hover exit reentry, and WorldPack drain', async ({
  page,
}) => {
  await placementPage(page, { count: 4 });
  const start = await point(page, 1.5, 1.5);
  const freeSlot = await point(page, 1.5, 3.5);
  const overN1 = await point(page, 3.5, 1.5);

  // 1. Armed begin(): surface capture externalButton.focus() keeps selection ['n1'] and external focus.
  await page.evaluate(() => {
    const { engine, canvas, step } = window.runtimeLab;
    const surface = canvas.parentElement!;
    engine.interaction.select('n1');
    const began = engine.placement!.begin('n0');
    if (!began.ok) {
      throw new Error('Expected begin(n0) to succeed');
    }
    step();
    const ext = document.createElement('button');
    ext.id = 'ext-capture-focus';
    ext.textContent = 'ext';
    document.body.append(ext);
    surface.addEventListener(
      'pointerdown',
      () => {
        ext.focus();
      },
      { capture: true, once: true },
    );
  });
  await page.mouse.move(freeSlot.x, freeSlot.y);
  await page.mouse.down();
  await page.mouse.up();
  const armedFocusShift = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    step();
    step();
    const activeId = (document.activeElement as HTMLElement | null)?.id ?? null;
    document.getElementById('ext-capture-focus')?.remove();
    return {
      revision: engine.placement!.revision,
      selection: engine.interaction.selection,
      activeId,
      staleActive: engine.placement!.cancel(),
    };
  });
  expect(armedFocusShift).toEqual({
    revision: 0,
    selection: ['n1'],
    activeId: 'ext-capture-focus',
    staleActive: false,
  });

  // 2. Armed begin(): synchronous pointercancel in 1st elementFromPoint (window capture targetsSurface) aborts commit.
  await page.evaluate(() => {
    const { engine, canvas, step } = window.runtimeLab;
    const surface = canvas.parentElement!;
    const began = engine.placement!.begin('n0');
    if (!began.ok) {
      throw new Error('Expected begin(n0) to succeed');
    }
    step();
    (window as unknown as { __armedPointerId: number }).__armedPointerId = 1;
    surface.addEventListener(
      'pointermove',
      (event: PointerEvent) => {
        (window as unknown as { __armedPointerId: number }).__armedPointerId = event.pointerId;
      },
      { capture: true, once: true },
    );
  });
  await page.mouse.move(freeSlot.x, freeSlot.y);
  await page.evaluate(() => {
    const { canvas } = window.runtimeLab;
    const surface = canvas.parentElement!;
    const pointerId = (window as unknown as { __armedPointerId: number }).__armedPointerId;
    let fired = false;
    let surfaceCaptureSeen = false;
    let surfaceCaptureSeenAtFire = true;
    const original = document.elementFromPoint.bind(document);
    (
      window as unknown as {
        __armedCancelInfo: () => { fired: boolean; surfaceCaptureSeenAtFire: boolean };
      }
    ).__armedCancelInfo = () => ({ fired, surfaceCaptureSeenAtFire });
    surface.addEventListener(
      'pointerdown',
      () => {
        surfaceCaptureSeen = true;
      },
      { capture: true, once: true },
    );
    document.elementFromPoint = (x: number, y: number) => {
      const hit = original(x, y);
      if (!fired) {
        fired = true;
        surfaceCaptureSeenAtFire = surfaceCaptureSeen;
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
  });
  await page.mouse.down();
  await page.mouse.up();
  const armedCancel = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    step();
    step();
    const info = (
      window as unknown as {
        __armedCancelInfo: () => { fired: boolean; surfaceCaptureSeenAtFire: boolean };
      }
    ).__armedCancelInfo();
    return {
      ...info,
      revision: engine.placement!.revision,
      staleActive: engine.placement!.cancel(),
    };
  });
  expect(armedCancel).toEqual({
    fired: true,
    surfaceCaptureSeenAtFire: false,
    revision: 0,
    staleActive: false,
  });

  // 3. Direct drag: pointercancel and nested pointerdown inside 1st getBoundingClientRect() abort cleanly.
  for (const mode of ['cancel', 'nested-down'] as const) {
    await page.evaluate((m) => {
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
      const origRect = surface.getBoundingClientRect.bind(surface);
      let pointerId = 1;
      let armed = false;
      let fired = false;
      (
        window as unknown as {
          __rectState: () => { fired: boolean; canMoveCalls: number };
        }
      ).__rectState = () => ({ fired, canMoveCalls });
      surface.addEventListener(
        'pointerdown',
        (event: PointerEvent) => {
          pointerId = event.pointerId;
          armed = true;
        },
        { capture: true, once: true },
      );
      Object.defineProperty(surface, 'getBoundingClientRect', {
        configurable: true,
        value() {
          const rect = origRect();
          if (armed && !fired) {
            fired = true;
            delete (surface as unknown as Record<string, unknown>).getBoundingClientRect;
            if (m === 'cancel') {
              surface.dispatchEvent(
                new PointerEvent('pointercancel', {
                  bubbles: true,
                  pointerId,
                  pointerType: 'mouse',
                  isPrimary: true,
                }),
              );
            } else {
              surface.dispatchEvent(
                new PointerEvent('pointerdown', {
                  bubbles: true,
                  cancelable: true,
                  button: 0,
                  buttons: 1,
                  clientX: rect.left + 10,
                  clientY: rect.top + 10,
                  pointerId: pointerId + 10,
                  pointerType: 'mouse',
                  isPrimary: true,
                }),
              );
            }
          }
          return rect;
        },
      });
    }, mode);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(freeSlot.x, freeSlot.y);
    await page.mouse.up();
    const rectOutcome = await page.evaluate(() => {
      const { engine, step } = window.runtimeLab;
      step();
      step();
      const info = (
        window as unknown as {
          __rectState: () => { fired: boolean; canMoveCalls: number };
        }
      ).__rectState();
      const nextBegin = engine.placement!.begin('n1');
      const nextCancel = engine.placement!.cancel();
      step();
      return { ...info, revision: engine.placement!.revision, nextBegin, nextCancel };
    });
    expect(rectOutcome).toEqual({
      fired: true,
      canMoveCalls: 0,
      revision: 0,
      nextBegin: { ok: true },
      nextCancel: true,
    });
  }

  // 4. Direct drag starting unfocused: externalButton.focus() in 1st elementFromPoint aborts drag and keeps focus.
  await page.evaluate(() => {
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
    surface.blur();
    const ext = document.createElement('button');
    ext.id = 'ext-first-probe';
    ext.textContent = 'ext';
    document.body.append(ext);
    let armed = false;
    let fired = false;
    const original = document.elementFromPoint.bind(document);
    (
      window as unknown as {
        __firstProbeFocus: () => { fired: boolean; canMoveCalls: number };
      }
    ).__firstProbeFocus = () => ({ fired, canMoveCalls });
    surface.addEventListener(
      'pointerdown',
      () => {
        armed = true;
      },
      { capture: true, once: true },
    );
    document.elementFromPoint = (x: number, y: number) => {
      const hit = original(x, y);
      if (armed && !fired) {
        fired = true;
        document.elementFromPoint = original;
        ext.focus();
      }
      return hit;
    };
  });
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(freeSlot.x, freeSlot.y);
  await page.mouse.up();
  const firstProbeFocus = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    step();
    step();
    const info = (
      window as unknown as {
        __firstProbeFocus: () => { fired: boolean; canMoveCalls: number };
      }
    ).__firstProbeFocus();
    const activeId = (document.activeElement as HTMLElement | null)?.id ?? null;
    document.getElementById('ext-first-probe')?.remove();
    return { ...info, revision: engine.placement!.revision, activeId };
  });
  expect(firstProbeFocus).toEqual({
    fired: true,
    canMoveCalls: 0,
    revision: 0,
    activeId: 'ext-first-probe',
  });

  // 5. button.blur() in canMove() -> interruptOnFocusChange -> clearHover -> onHoverChange -> begin('n1') survives.
  await page.mouse.move(start.x, start.y);
  await step(page);
  await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    const ext = document.createElement('button');
    ext.id = 'ext-blur-hover';
    ext.textContent = 'ext';
    document.body.append(ext);
    ext.focus();
    let blurred = false;
    let beganFromHover: unknown = null;
    (
      window as unknown as {
        __hoverBeginState: () => { blurred: boolean; beganFromHover: unknown };
      }
    ).__hoverBeginState = () => ({ blurred, beganFromHover });
    const stop = engine.interaction.subscribe(() => {
      if (blurred && engine.interaction.hoveredId === null && beganFromHover === null) {
        stop();
        beganFromHover = engine.placement!.begin('n1');
      }
    });
    engine.setScene(scene, {
      placement: {
        ...options,
        canMove(id) {
          if (id === 'n0' && !blurred) {
            blurred = true;
            ext.blur();
          }
          return true;
        },
      },
    });
    step();
  });
  await page.mouse.move(start.x, start.y);
  await step(page);
  await page.mouse.down();
  const hoverBegin = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const info = (
      window as unknown as {
        __hoverBeginState: () => { blurred: boolean; beganFromHover: unknown };
      }
    ).__hoverBeginState();
    const n1StillActive = engine.placement!.cancel();
    document.getElementById('ext-blur-hover')?.remove();
    step();
    return { ...info, n1StillActive };
  });
  await page.mouse.up();
  expect(hoverBegin).toEqual({
    blurred: true,
    beganFromHover: { ok: true },
    n1StillActive: true,
  });

  // 6. onPreview(null) during pointercancel/blur setting hover 'n2' (even same-frame before step() + panBy)
  //    or starting begin('n1') + preview over freeSlot is not wiped by clearHover().
  await page.evaluate((pt) => {
    const { engine, canvas, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    const surface = canvas.parentElement!;
    let mode: 'hover' | 'begin' = 'hover';
    (window as unknown as { __setCancelMode: (m: 'hover' | 'begin') => void }).__setCancelMode = (
      m,
    ) => {
      mode = m;
    };
    engine.setScene(scene, {
      placement: {
        ...options,
        canMove: () => true,
        onPreview(value) {
          options.onPreview?.(value);
          if (value === null) {
            if (mode === 'hover') {
              engine.interaction.setHover('n2');
            } else if (mode === 'begin') {
              mode = 'hover';
              engine.placement!.begin('n1');
              surface.dispatchEvent(
                new PointerEvent('pointermove', {
                  bubbles: true,
                  clientX: pt.x,
                  clientY: pt.y,
                  pointerId: 1,
                  pointerType: 'mouse',
                }),
              );
            }
          }
        },
      },
    });
    step();
  }, freeSlot);
  // Same-frame drag + blur (no intermediate step()) + panBy must still preserve 'n2'.
  await drag(page, start, overN1);
  const cancelPreservesHover = await page.evaluate(() => {
    const { engine, canvas, step } = window.runtimeLab;
    canvas.parentElement!.blur();
    engine.panBy(1, 0);
    step();
    step();
    engine.panBy(-1, 0);
    step();
    return engine.interaction.hoveredId;
  });
  await page.mouse.up();
  expect(cancelPreservesHover).toBe('n2');

  await page.evaluate(() => {
    (window as unknown as { __setCancelMode: (m: 'hover' | 'begin') => void }).__setCancelMode(
      'begin',
    );
  });
  await drag(page, start, overN1);
  await step(page);
  const cancelPreservesBegin = await page.evaluate(() => {
    const { engine, canvas, step } = window.runtimeLab;
    canvas.parentElement!.blur();
    step();
    const previewBeforeCancel = window.placementLab.previews.at(-1);
    const stillActive = engine.placement!.cancel();
    step();
    return {
      nodeId: previewBeforeCancel?.nodeId ?? null,
      target: previewBeforeCancel?.target ?? null,
      reason: previewBeforeCancel?.reason ?? null,
      stillActive,
    };
  });
  await page.mouse.up();
  expect(cancelPreservesBegin).toEqual({
    nodeId: 'n1',
    target: slot(1, 3),
    reason: null,
    stillActive: true,
  });

  // 7. exitHover() via gl.isContextLost() calling move()+setHover('n2') keeps 'n2'; prepareHover checks hover.revision.
  await page.mouse.move(overN1.x, overN1.y);
  await step(page);
  const exitAndPrepare = await page.evaluate((pt) => {
    const { engine, canvas, gl, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    const surface = canvas.parentElement!;
    let setHoverOnMove = false;
    engine.setScene(scene, {
      placement: {
        ...options,
        canMove: () => true,
        onChange() {
          if (setHoverOnMove) {
            setHoverOnMove = false;
            engine.interaction.setHover('n2');
          }
        },
      },
    });
    step();
    surface.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        clientX: pt.x,
        clientY: pt.y,
        pointerId: 1,
        pointerType: 'mouse',
      }),
    );
    step();
    const realLost = gl.isContextLost.bind(gl);
    let armedLost = true;
    Object.defineProperty(gl, 'isContextLost', {
      configurable: true,
      value() {
        if (armedLost) {
          armedLost = false;
          Object.defineProperty(gl, 'isContextLost', { value: realLost });
          setHoverOnMove = true;
          engine.placement!.move('n0', { explicitContainerId: 'root', localU: 1, localV: 3 });
        }
        return realLost();
      },
    });
    surface.dispatchEvent(
      new PointerEvent('pointerleave', { bubbles: false, pointerId: 1, pointerType: 'mouse' }),
    );
    step();
    step();
    const afterExitHover = engine.interaction.hoveredId;

    // prepareHover: elementFromPoint firing pointerleave (not stuck) and setHover('n2') (preserved).
    surface.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        clientX: pt.x,
        clientY: pt.y,
        pointerId: 1,
        pointerType: 'mouse',
      }),
    );
    step();
    engine.setScene(scene, { placement: { ...options, canMove: () => true } });
    const origEfp = document.elementFromPoint.bind(document);
    let firedLeave = false;
    document.elementFromPoint = (x: number, y: number) => {
      const hit = origEfp(x, y);
      if (!firedLeave) {
        firedLeave = true;
        document.elementFromPoint = origEfp;
        surface.dispatchEvent(
          new PointerEvent('pointerleave', { bubbles: false, pointerId: 1, pointerType: 'mouse' }),
        );
      }
      return hit;
    };
    step();
    step();
    const afterPrepareLeave = engine.interaction.hoveredId;

    surface.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        clientX: pt.x,
        clientY: pt.y,
        pointerId: 1,
        pointerType: 'mouse',
      }),
    );
    step();
    engine.setScene(scene, { placement: { ...options, canMove: () => true } });
    let firedSetHover = false;
    document.elementFromPoint = (x: number, y: number) => {
      const hit = origEfp(x, y);
      if (!firedSetHover) {
        firedSetHover = true;
        document.elementFromPoint = origEfp;
        surface.dispatchEvent(
          new PointerEvent('pointerleave', { bubbles: false, pointerId: 1, pointerType: 'mouse' }),
        );
        engine.interaction.setHover('n2');
      }
      return hit;
    };
    step();
    const afterPrepareStep1 = engine.interaction.hoveredId;
    step();
    const afterPrepareSetHover = engine.interaction.hoveredId;
    return {
      afterExitHover,
      firedLeave,
      afterPrepareLeave,
      firedSetHover,
      afterPrepareStep1,
      afterPrepareSetHover,
    };
  }, overN1);
  expect(exitAndPrepare).toEqual({
    afterExitHover: 'n2',
    firedLeave: true,
    afterPrepareLeave: null,
    firedSetHover: true,
    afterPrepareStep1: 'n2',
    afterPrepareSetHover: 'n2',
  });

  // 8. Throwing elementFromPoint on pointerup retires drag cleanly without wedging begin('n1').
  await drag(page, start, freeSlot);
  await step(page);
  await page.evaluate(() => {
    const origEfp = document.elementFromPoint.bind(document);
    let threw = false;
    let caught = 0;
    const onError = (event: ErrorEvent) => {
      if (event.error instanceof Error && event.error.message === 'release efp boom') {
        caught++;
        event.preventDefault();
      }
    };
    window.addEventListener('error', onError);
    (
      window as unknown as { __releaseThrowDone: () => { threw: boolean; caught: number } }
    ).__releaseThrowDone = () => {
      window.removeEventListener('error', onError);
      return { threw, caught };
    };
    document.elementFromPoint = (x: number, y: number) => {
      if (!threw) {
        threw = true;
        document.elementFromPoint = origEfp;
        throw new Error('release efp boom');
      }
      return origEfp(x, y);
    };
  });
  await page.mouse.up();
  const releaseThrow = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    step();
    step();
    const info = (
      window as unknown as { __releaseThrowDone: () => { threw: boolean; caught: number } }
    ).__releaseThrowDone();
    const nextBegin = engine.placement!.begin('n1');
    const nextCancel = engine.placement!.cancel();
    step();
    return { ...info, revision: engine.placement!.revision, nextBegin, nextCancel };
  });
  expect(releaseThrow).toEqual({
    threw: true,
    caught: 1,
    revision: 0,
    nextBegin: { ok: true },
    nextCancel: true,
  });

  // 9. drain(): setWorldPack(Prisms) inside elementFromPoint preserves click; canPick() clearing queue does not throw.
  await placementPage(page, { mode: 'isometric', count: 4, enabled: false });
  const isoN0 = await point(page, 1.5, 1.5, 1.64175);
  await page.mouse.move(isoN0.x, isoN0.y);
  await page.mouse.down();
  await page.evaluate(() => {
    const { engine, api } = window.runtimeLab;
    const origEfp = document.elementFromPoint.bind(document);
    let calls = 0;
    let swapped = false;
    (window as unknown as { __packSwap: () => boolean }).__packSwap = () => swapped;
    document.elementFromPoint = (x: number, y: number) => {
      const hit = origEfp(x, y);
      // 1st probe is checkTap; 2nd probe is drain().
      if (++calls === 2) {
        swapped = true;
        document.elementFromPoint = origEfp;
        engine.setWorldPack(api.Prisms);
      }
      return hit;
    };
  });
  await page.mouse.up();
  const packDrain = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    step();
    step();
    return {
      swapped: (window as unknown as { __packSwap: () => boolean }).__packSwap(),
      selection: engine.interaction.selection,
    };
  });
  expect(packDrain).toEqual({ swapped: true, selection: ['n0'] });

  await placementPage(page, { count: 4 });
  const n2Info = await page.evaluate(() => {
    const slot = window.runtimeLab.engine.placement!.get('n2')!.slot;
    const occupied = new Set(
      ['n0', 'n1', 'n2', 'n3'].map((id) => {
        const s = window.runtimeLab.engine.placement!.get(id)!.slot;
        return `${s.localU},${s.localV}`;
      }),
    );
    let free = { localU: 1, localV: 3 };
    for (const candidate of [
      { localU: 1, localV: 3 },
      { localU: 3, localV: 3 },
      { localU: 5, localV: 3 },
    ]) {
      if (!occupied.has(`${candidate.localU},${candidate.localV}`)) {
        free = candidate;
        break;
      }
    }
    return { u: slot.localU + 0.5, v: slot.localV + 0.5, free };
  });
  const n2Pt = await point(page, n2Info.u, n2Info.v);
  await page.mouse.move(n2Pt.x, n2Pt.y);
  await page.evaluate(() => {
    const surface = window.runtimeLab.canvas.parentElement!;
    (window as unknown as { __drainPointerId: number }).__drainPointerId = 1;
    surface.addEventListener(
      'pointerdown',
      (event: PointerEvent) => {
        (window as unknown as { __drainPointerId: number }).__drainPointerId = event.pointerId;
      },
      { capture: true, once: true },
    );
  });
  await page.mouse.down();
  await page.evaluate((free) => {
    const { engine, canvas } = window.runtimeLab;
    const surface = canvas.parentElement!;
    const unit = surface.querySelector('svg rect')!;
    const realCheck = unit.checkVisibility.bind(unit);
    const pointerId = (window as unknown as { __drainPointerId: number }).__drainPointerId;
    let movedOk = false;
    let hadCaptureAtHook = true;
    let armed = false;
    const origEfp = document.elementFromPoint.bind(document);
    (
      window as unknown as {
        __drainMoved: () => { movedOk: boolean; hadCaptureAtHook: boolean };
      }
    ).__drainMoved = () => ({ movedOk, hadCaptureAtHook });
    document.elementFromPoint = (x: number, y: number) => {
      const hit = origEfp(x, y);
      if (!armed) {
        armed = true;
        document.elementFromPoint = origEfp;
        // Hook confirmSurfaceSize() (after canResolve() already passed) inside drain()'s while-condition canPick().
        Object.defineProperty(unit, 'checkVisibility', {
          configurable: true,
          value(...args: Parameters<typeof realCheck>) {
            const visible = realCheck(...args);
            if (!surface.hasPointerCapture(pointerId)) {
              delete (unit as unknown as Record<string, unknown>).checkVisibility;
              hadCaptureAtHook = false;
              movedOk = engine.placement!.move('n0', {
                explicitContainerId: 'root',
                ...free,
              }).ok;
            }
            return visible;
          },
        });
      }
      return hit;
    };
  }, n2Info.free);
  await page.mouse.up();
  const drainCleared = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    step();
    const info = (
      window as unknown as {
        __drainMoved: () => { movedOk: boolean; hadCaptureAtHook: boolean };
      }
    ).__drainMoved();
    return {
      ...info,
      revision: engine.placement!.revision,
    };
  });
  expect(drainCleared).toEqual({ movedOk: true, hadCaptureAtHook: false, revision: 1 });

  // 10. Reentrant hover, armed handoff, aborted-frame hover and preview click-through guards:
  // (a) Same-coordinate reentrant pointermove during prepareHover() under camera pan schedules follow-up hover.
  // (b) Accepted pointermove over n2 when gl.isContextLost() inside options.view() calls move() still hovers n2.
  // (c) Armed begin() cancels on intermediate document capture preventDefault(), and canvas preview !hit marks
  //     secondaryDown so clearing previews in onPreview(null) cannot click through onto n1.
  // (d) Nested pointermove during drain()'s post-allowsPoint canPick() does not clobber local click coordinates.
  // (e) Armed Shift+Click, non-primary mouse click, and reentrant cancel in startTap() never click through;
  //     aborted frame prepareHover(), blocked preview cover, and contact removal in move()/up() preserve invariants.
  await placementPage(page, { count: 4 });
  const bgA = await point(page, 0.25, 0.25);
  const n0Center = await point(page, 1.5, 1.5);
  const n1Center = await point(page, 3.5, 1.5);
  const n2Loc = await page.evaluate(() => window.runtimeLab.engine.placement!.get('n2')!.slot);
  const n2Center = await point(page, n2Loc.localU + 0.5, n2Loc.localV + 0.5);

  const reentryGuards = await page.evaluate(
    ({ bgA, n0Center, n1Center, n2Center, n2Free }) => {
      const { engine, canvas, gl, step } = window.runtimeLab;
      const { scene, options } = window.placementLab;
      const surface = canvas.parentElement!;

      // (a) Same-coordinate reentrant pointermove during prepareHover() under pan exercises preparedHoverRevision.
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          clientX: bgA.x,
          clientY: bgA.y,
          pointerId: 1,
          pointerType: 'mouse',
        }),
      );
      step();
      // Pan so n0 moves under the exact same bgA coordinates.
      engine.panBy(bgA.x - n0Center.x, bgA.y - n0Center.y);
      const origEfp = document.elementFromPoint.bind(document);
      let movedDuringPrepare = false;
      document.elementFromPoint = (x: number, y: number) => {
        const hit = origEfp(x, y);
        if (!movedDuringPrepare) {
          movedDuringPrepare = true;
          document.elementFromPoint = origEfp;
          surface.dispatchEvent(
            new PointerEvent('pointermove', {
              bubbles: true,
              clientX: bgA.x,
              clientY: bgA.y,
              pointerId: 1,
              pointerType: 'mouse',
            }),
          );
        }
        return hit;
      };
      step();
      step();
      const hoverAfterPanReentry = engine.interaction.hoveredId;
      engine.panBy(n0Center.x - bgA.x, n0Center.y - bgA.y);
      step();

      // (b) Accepted pointermove over n2 when gl.isContextLost() inside options.view() calls move().
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          clientX: n1Center.x,
          clientY: n1Center.y,
          pointerId: 1,
          pointerType: 'mouse',
        }),
      );
      step();
      const realLost = gl.isContextLost.bind(gl);
      let moveInViewFired = false;
      Object.defineProperty(gl, 'isContextLost', {
        configurable: true,
        value() {
          if (!moveInViewFired) {
            moveInViewFired = true;
            Object.defineProperty(gl, 'isContextLost', { value: realLost });
            engine.placement!.move('n0', { explicitContainerId: 'root', ...n2Free });
          }
          return realLost();
        },
      });
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          clientX: n2Center.x,
          clientY: n2Center.y,
          pointerId: 1,
          pointerType: 'mouse',
        }),
      );
      step();
      step();
      const hoverAfterViewMove = engine.interaction.hoveredId;

      // (c1) Intermediate document capture preventDefault() cancels armed begin().
      engine.setScene(scene, { placement: { ...options, canMove: () => true } });
      step();
      const beganPrev = engine.placement!.begin('n0').ok;
      step();
      const cancelDefault = (event: PointerEvent) => event.preventDefault();
      document.addEventListener('pointerdown', cancelDefault, { capture: true, once: true });
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          clientX: n1Center.x,
          clientY: n1Center.y,
          pointerId: 21,
          pointerType: 'mouse',
          isPrimary: true,
        }),
      );
      const activeAfterDocPrevent = engine.placement!.cancel();

      // (c2) Armed !hit over canvas specimen preview clearing previews in onPreview(null) does not click through.
      let clearOnCancel = false;
      engine.setScene(scene, {
        placement: {
          ...options,
          canMove: () => true,
          onPreview(value) {
            options.onPreview?.(value);
            if (value === null && clearOnCancel) {
              clearOnCancel = false;
              engine.setPreviews([]);
            }
          },
        },
      });
      step();
      const rect = surface.getBoundingClientRect();
      const localN1X = n1Center.x - rect.left;
      const localN1Y = n1Center.y - rect.top;
      engine.setPreviews([
        {
          key: 'cover-n1',
          specimenId: engine.specimens[0]!.id,
          mode: 'plan',
          rectCss: { x: localN1X - 24, y: localN1Y - 24, width: 48, height: 48 },
        },
      ]);
      step();
      engine.interaction.clearSelection();
      const beganPreview = engine.placement!.begin('n0').ok;
      step();
      clearOnCancel = true;
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          clientX: n1Center.x,
          clientY: n1Center.y,
          pointerId: 22,
          pointerType: 'mouse',
          isPrimary: true,
        }),
      );
      surface.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 0,
          clientX: n1Center.x,
          clientY: n1Center.y,
          pointerId: 22,
          pointerType: 'mouse',
          isPrimary: true,
        }),
      );
      step();
      const selectionAfterPreviewCancel = engine.interaction.selection;
      const activeAfterPreviewCancel = engine.placement!.cancel();

      return {
        movedDuringPrepare,
        hoverAfterPanReentry,
        moveInViewFired,
        hoverAfterViewMove,
        beganPrev,
        activeAfterDocPrevent,
        beganPreview,
        selectionAfterPreviewCancel,
        activeAfterPreviewCancel,
      };
    },
    { bgA, n0Center, n1Center, n2Center, n2Free: n2Info.free },
  );
  expect(reentryGuards).toEqual({
    movedDuringPrepare: true,
    hoverAfterPanReentry: 'n0',
    moveInViewFired: true,
    hoverAfterViewMove: 'n2',
    beganPrev: true,
    activeAfterDocPrevent: false,
    beganPreview: true,
    selectionAfterPreviewCancel: [],
    activeAfterPreviewCancel: false,
  });

  // (d) Nested pointermove during drain()'s post-allowsPoint canPick() preserves local click coordinates.
  await placementPage(page, { count: 4, enabled: false });
  const clickN0 = await point(page, 1.5, 1.5);
  const moveAway = await point(page, 3.5, 1.5);
  await page.mouse.move(clickN0.x, clickN0.y);
  await page.mouse.down();
  await page.evaluate((away) => {
    const { canvas } = window.runtimeLab;
    const surface = canvas.parentElement!;
    const unit = surface.querySelector('svg rect')!;
    const realCheck = unit.checkVisibility.bind(unit);
    const origEfp = document.elementFromPoint.bind(document);
    let efpCalls = 0;
    let movedInDrainPick = false;
    (window as unknown as { __drainLocalMoved: () => boolean }).__drainLocalMoved = () =>
      movedInDrainPick;
    document.elementFromPoint = (x: number, y: number) => {
      const hit = origEfp(x, y);
      // 1st probe is checkTap; 2nd probe is drain()'s allowsPoint() right before post-allowsPoint canPick().
      if (++efpCalls === 2) {
        document.elementFromPoint = origEfp;
        Object.defineProperty(unit, 'checkVisibility', {
          configurable: true,
          value(...args: Parameters<typeof realCheck>) {
            delete (unit as unknown as Record<string, unknown>).checkVisibility;
            movedInDrainPick = true;
            surface.dispatchEvent(
              new PointerEvent('pointermove', {
                bubbles: true,
                clientX: away.x,
                clientY: away.y,
                pointerId: 99,
                pointerType: 'mouse',
              }),
            );
            return realCheck(...args);
          },
        });
      }
      return hit;
    };
  }, moveAway);
  await page.mouse.up();
  const drainLocal = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    step();
    return {
      movedInDrainPick: (
        window as unknown as { __drainLocalMoved: () => boolean }
      ).__drainLocalMoved(),
      selection: engine.interaction.selection,
    };
  });
  expect(drainLocal).toEqual({ movedInDrainPick: true, selection: ['n0'] });

  // (e) Armed Shift+Click / non-primary mouse / reentrant startTap cancel, aborted-frame discardHover,
  //     covered blocked preview resync, and move()/up() contact liveness.
  await placementPage(page, { count: 4 });
  const n0Pt = await point(page, 1.5, 1.5);
  const n1Pt = await point(page, 3.5, 1.5);
  const n2Pos = await page.evaluate(() => window.runtimeLab.engine.placement!.get('n2')!.slot);
  const n2Point = await point(page, n2Pos.localU + 0.5, n2Pos.localV + 0.5);
  const extraGuards = await page.evaluate(
    ({ n0Pt, n1Pt, n2Point }) => {
      const { engine, canvas, gl, step } = window.runtimeLab;
      const surface = canvas.parentElement!;
      const realLost = gl.isContextLost.bind(gl);
      const origEfp = document.elementFromPoint.bind(document);

      // 1. Armed Shift+Click and non-primary mouse click on n1 cancel without toggling selection.
      engine.interaction.select('n0');
      step();
      const armedResults: { sel: readonly string[]; active: boolean }[] = [];
      for (const mod of [{ shiftKey: true }, { isPrimary: false }] as const) {
        engine.placement!.begin('n0');
        step();
        surface.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 1,
            clientX: n1Pt.x,
            clientY: n1Pt.y,
            pointerId: 31,
            pointerType: 'mouse',
            isPrimary: true,
            ...mod,
          }),
        );
        surface.dispatchEvent(
          new PointerEvent('pointerup', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 0,
            clientX: n1Pt.x,
            clientY: n1Pt.y,
            pointerId: 31,
            pointerType: 'mouse',
            isPrimary: true,
            ...mod,
          }),
        );
        step();
        armedResults.push({
          sel: [...engine.interaction.selection],
          active: engine.placement!.cancel(),
        });
      }

      // 2. Reentrant cancel inside startTap() canResolve() aborts armed click without selecting/dragging n1.
      engine.placement!.begin('n0');
      step();
      let cancelInStartTap = false;
      let lostCalls = 0;
      Object.defineProperty(gl, 'isContextLost', {
        configurable: true,
        value() {
          if (!cancelInStartTap && ++lostCalls === 5) {
            cancelInStartTap = true;
            delete (gl as unknown as Record<string, unknown>).isContextLost;
            engine.placement!.cancel();
          }
          return realLost();
        },
      });
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          clientX: n1Pt.x,
          clientY: n1Pt.y,
          pointerId: 32,
          pointerType: 'mouse',
          isPrimary: true,
        }),
      );
      delete (gl as unknown as Record<string, unknown>).isContextLost;
      surface.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 0,
          clientX: n1Pt.x,
          clientY: n1Pt.y,
          pointerId: 32,
          pointerType: 'mouse',
          isPrimary: true,
        }),
      );
      step();
      const selectionAfterStartTapCancel = [...engine.interaction.selection];
      const activeAfterStartTapCancel = engine.placement!.cancel();

      // 3. Aborted frame clears preparedHoverRevision so later programmatic setHover('n2') sticks.
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          clientX: n0Pt.x,
          clientY: n0Pt.y,
          pointerId: 1,
          pointerType: 'mouse',
        }),
      );
      step();
      engine.panBy(10, 0);
      let aborted = false;
      document.elementFromPoint = (x: number, y: number) => {
        const hit = origEfp(x, y);
        if (!aborted) {
          aborted = true;
          document.elementFromPoint = origEfp;
          engine.panBy(-10, 0);
        }
        return hit;
      };
      step();
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          clientX: n0Pt.x,
          clientY: n0Pt.y,
          pointerId: 1,
          pointerType: 'mouse',
        }),
      );
      engine.interaction.setHover('n2');
      step();
      step();
      const hoverAfterAbortedFrame = engine.interaction.hoveredId;

      // 4. Stationary blocked preview over occupied n1 resyncs to unavailable when covered by a preview.
      const seenReasons: (string | null)[] = [];
      const { scene, options } = window.placementLab;
      engine.setScene(scene, {
        placement: {
          ...options,
          onPreview(p) {
            options.onPreview?.(p);
            if (p) {
              seenReasons.push(p.reason);
            }
          },
        },
      });
      step();
      engine.placement!.begin('n0');
      step();
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          clientX: n1Pt.x,
          clientY: n1Pt.y,
          pointerId: 1,
          pointerType: 'mouse',
        }),
      );
      step();
      const rect = surface.getBoundingClientRect();
      engine.setPreviews([
        {
          key: 'cover-n1',
          specimenId: engine.specimens[0]!.id,
          mode: 'plan',
          rectCss: {
            x: n1Pt.x - rect.left - 30,
            y: n1Pt.y - rect.top - 30,
            width: 60,
            height: 60,
          },
        },
      ]);
      step();
      step();
      const lastCoverReason = seenReasons.at(-1) ?? null;
      const idleAfterCover = engine.getStats().idle;
      engine.setPreviews([]);
      engine.placement!.cancel();
      step();

      // 5. Contact removal inside move() getBoundingClientRect() does not throw TypeError,
      //    and shifted index in up() releases remaining contact capture cleanly.
      const origRect = surface.getBoundingClientRect.bind(surface);
      const origSetCap = surface.setPointerCapture.bind(surface);
      const origRelCap = surface.releasePointerCapture.bind(surface);
      const origHasCap = surface.hasPointerCapture.bind(surface);
      const capturedIds = new Set<number>();
      surface.setPointerCapture = (id: number) => {
        capturedIds.add(id);
      };
      surface.releasePointerCapture = (id: number) => {
        capturedIds.delete(id);
      };
      surface.hasPointerCapture = (id: number) => capturedIds.has(id);
      let moveRemoved = false;
      let upShifted = false;
      let capture52AfterUp: boolean;
      try {
        surface.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 1,
            clientX: n2Point.x,
            clientY: n2Point.y,
            pointerId: 41,
            pointerType: 'touch',
            isPrimary: true,
          }),
        );
        surface.getBoundingClientRect = () => {
          if (!moveRemoved) {
            moveRemoved = true;
            surface.getBoundingClientRect = origRect;
            surface.dispatchEvent(
              new PointerEvent('pointercancel', {
                bubbles: true,
                pointerId: 41,
                pointerType: 'touch',
                isPrimary: true,
              }),
            );
          }
          return origRect();
        };
        surface.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            clientX: n2Point.x + 12,
            clientY: n2Point.y,
            pointerId: 41,
            pointerType: 'touch',
            isPrimary: true,
          }),
        );
        // Shifted contact in up(): press 51 & 52, cancel 51 inside 52's up() getBoundingClientRect().
        surface.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 1,
            clientX: n0Pt.x,
            clientY: n0Pt.y,
            pointerId: 51,
            pointerType: 'touch',
            isPrimary: true,
          }),
        );
        surface.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 1,
            clientX: n1Pt.x,
            clientY: n1Pt.y,
            pointerId: 52,
            pointerType: 'touch',
            isPrimary: false,
          }),
        );
        surface.getBoundingClientRect = () => {
          if (!upShifted) {
            upShifted = true;
            surface.getBoundingClientRect = origRect;
            surface.dispatchEvent(
              new PointerEvent('pointercancel', {
                bubbles: true,
                pointerId: 51,
                pointerType: 'touch',
                isPrimary: true,
              }),
            );
          }
          return origRect();
        };
        surface.dispatchEvent(
          new PointerEvent('pointerup', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 0,
            clientX: n1Pt.x,
            clientY: n1Pt.y,
            pointerId: 52,
            pointerType: 'touch',
            isPrimary: false,
          }),
        );
        capture52AfterUp = capturedIds.has(52);
      } finally {
        surface.getBoundingClientRect = origRect;
        surface.setPointerCapture = origSetCap;
        surface.releasePointerCapture = origRelCap;
        surface.hasPointerCapture = origHasCap;
      }

      // 6. clearIfCurrent clears stale hover when onPreview(null) calls begin('n1') on pointercancel,
      //    and checkTap() snapshots local before options.view() so a reentrant wheel(deltaY:0) cannot clobber it.
      let rearmOnNull = false;
      engine.setScene(scene, {
        placement: {
          ...options,
          onPreview(p) {
            options.onPreview?.(p);
            if (p === null && rearmOnNull) {
              rearmOnNull = false;
              engine.placement!.begin('n1');
            }
          },
        },
      });
      step();
      surface.focus();
      const origSet2 = surface.setPointerCapture.bind(surface);
      const origRel2 = surface.releasePointerCapture.bind(surface);
      const origHas2 = surface.hasPointerCapture.bind(surface);
      const cap2 = new Set<number>();
      surface.setPointerCapture = (id: number) => {
        cap2.add(id);
      };
      surface.releasePointerCapture = (id: number) => {
        cap2.delete(id);
      };
      surface.hasPointerCapture = (id: number) => cap2.has(id);
      let hoverAfterRearmCancel: string | null;
      let rearmedActive: boolean;
      let wheelInCheckTap = false;
      let selAfterWheelCheckTap: string[];
      try {
        surface.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 1,
            clientX: n0Pt.x,
            clientY: n0Pt.y,
            pointerId: 61,
            pointerType: 'mouse',
            isPrimary: true,
          }),
        );
        surface.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            clientX: n1Pt.x,
            clientY: n1Pt.y,
            buttons: 1,
            pointerId: 61,
            pointerType: 'mouse',
            isPrimary: true,
          }),
        );
        step();
        rearmOnNull = true;
        surface.dispatchEvent(
          new PointerEvent('pointercancel', {
            bubbles: true,
            pointerId: 61,
            pointerType: 'mouse',
            isPrimary: true,
          }),
        );
        step();
        hoverAfterRearmCancel = engine.interaction.hoveredId;
        rearmedActive = engine.placement!.cancel();
        step();

        // checkTap() local snapshot across reentrant wheel(deltaY: 0) inside options.view().
        engine.interaction.clearSelection();
        step();
        surface.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 1,
            clientX: n0Pt.x,
            clientY: n0Pt.y,
            pointerId: 62,
            pointerType: 'mouse',
            isPrimary: true,
          }),
        );
        let upLostCalls = 0;
        Object.defineProperty(gl, 'isContextLost', {
          configurable: true,
          value() {
            // Up path: usable(rect) -> checkTap -> allowsPoint(view) -> matches(!options.view()).
            if (!wheelInCheckTap && ++upLostCalls === 3) {
              wheelInCheckTap = true;
              delete (gl as unknown as Record<string, unknown>).isContextLost;
              surface.dispatchEvent(
                new WheelEvent('wheel', {
                  bubbles: true,
                  cancelable: true,
                  clientX: n1Pt.x,
                  clientY: n1Pt.y,
                  deltaY: 0,
                }),
              );
            }
            return realLost();
          },
        });
        surface.dispatchEvent(
          new PointerEvent('pointerup', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 0,
            clientX: n0Pt.x,
            clientY: n0Pt.y,
            pointerId: 62,
            pointerType: 'mouse',
            isPrimary: true,
          }),
        );
        delete (gl as unknown as Record<string, unknown>).isContextLost;
        step();
        selAfterWheelCheckTap = [...engine.interaction.selection];
      } finally {
        delete (gl as unknown as Record<string, unknown>).isContextLost;
        surface.setPointerCapture = origSet2;
        surface.releasePointerCapture = origRel2;
        surface.hasPointerCapture = origHas2;
      }

      return {
        armedResults,
        cancelInStartTap,
        selectionAfterStartTapCancel,
        activeAfterStartTapCancel,
        aborted,
        hoverAfterAbortedFrame,
        lastCoverReason,
        idleAfterCover,
        moveRemoved,
        upShifted,
        capture52AfterUp,
        hoverAfterRearmCancel,
        rearmedActive,
        wheelInCheckTap,
        selAfterWheelCheckTap,
      };
    },
    { n0Pt, n1Pt, n2Point },
  );
  expect(extraGuards).toEqual({
    armedResults: [
      { sel: ['n0'], active: false },
      { sel: ['n0'], active: false },
    ],
    cancelInStartTap: true,
    selectionAfterStartTapCancel: ['n0'],
    activeAfterStartTapCancel: false,
    aborted: true,
    hoverAfterAbortedFrame: 'n2',
    lastCoverReason: 'unavailable',
    idleAfterCover: true,
    moveRemoved: true,
    upShifted: true,
    capture52AfterUp: false,
    hoverAfterRearmCancel: null,
    rearmedActive: true,
    wheelInCheckTap: true,
    selAfterWheelCheckTap: ['n0'],
  });
});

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

test('preserves explicit hover overrides and handles reentrant hover, exposed pixel, and deferred release', async ({
  page,
}) => {
  await placementPage(page, { count: 4 });
  const start = await point(page, 1.5, 1.5);
  const free = await point(page, 1.5, 3.5);

  // 1. Explicit setHover() from drag onPreview survives the next overlay frame.
  await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    engine.setScene(scene, {
      placement: {
        ...options,
        onPreview(preview) {
          if (preview && !preview.reason) {
            engine.interaction.setHover('n2');
          }
        },
      },
    });
    step();
  });
  await drag(page, start, free);
  await step(page);
  const afterPreviewHover = await page.evaluate(
    () => window.runtimeLab.engine.interaction.hoveredId,
  );
  expect(afterPreviewHover).toBe('n2');
  // Cancel placement, explicitly set hover again, and verify next frame keeps it before releasing the mouse.
  const afterCancelHover = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    engine.placement!.cancel();
    engine.interaction.setHover('n2');
    step();
    return engine.interaction.hoveredId;
  });
  expect(afterCancelHover).toBe('n2');
  await page.mouse.up();
  await step(page);

  // 2. Controlled sync({ hover }) from drag onPreview survives the next overlay frame,
  // even when syncing the same node ID ('n0') that pointerdown initially proposed.
  const controlledResult = await page.evaluate(
    async ({ start, free }) => {
      const { api, layout, host, step, ticks } = window.runtimeLab;
      const box = document.createElement('div');
      box.style.width = '360px';
      box.style.height = '260px';
      host.parentElement!.append(box);
      const localScene = layout.packScene(
        layout.layoutGraph({
          containers: [{ id: 'root', parentId: null }],
          nodes: [
            { id: 'n0', containerId: 'root' },
            { id: 'n1', containerId: 'root' },
            { id: 'n2', containerId: 'root' },
            { id: 'n3', containerId: 'root' },
          ],
          landmarks: [],
          edges: [],
        }),
      );
      const proposals: (string | null)[] = [];
      let synced = false;
      const local = api.mount(box, {
        scene: localScene,
        viewMode: 'plan',
        interaction: {
          hover: null,
          onHoverChange(event) {
            proposals.push(event.next?.id ?? null);
          },
        },
        placement: {
          baseKey: 'controlled-hover',
          canMove: () => true,
          onPreview(preview) {
            if (preview && !synced) {
              synced = true;
              local.interaction.sync({ hover: 'n0' });
              proposals.length = 0;
            }
          },
        },
      });
      for (let i = 0; i < 60 && local.getStats().state !== 'ready'; i++) {
        await ticks(1);
      }
      await ticks(2);
      step();
      step();
      const surface = box.querySelector('canvas')!.parentElement!;
      const rect = surface.getBoundingClientRect();
      const sPt = local.project(1.5, 1.5, 0, { x: 0, y: 0 });
      const fPt = local.project(1.5, 3.5, 0, { x: 0, y: 0 });
      const captured = new Set<number>();
      const realSet = surface.setPointerCapture.bind(surface);
      const realRelease = surface.releasePointerCapture.bind(surface);
      const realHas = surface.hasPointerCapture.bind(surface);
      surface.setPointerCapture = (id) => {
        captured.add(id);
      };
      surface.releasePointerCapture = (id) => {
        captured.delete(id);
      };
      surface.hasPointerCapture = (id) => captured.has(id);
      try {
        proposals.length = 0;
        surface.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 1,
            pointerId: 51,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: rect.left + sPt.x,
            clientY: rect.top + sPt.y,
          }),
        );
        surface.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 1,
            pointerId: 51,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: rect.left + fPt.x,
            clientY: rect.top + fPt.y,
          }),
        );
        step();
        step();
        const hoveredAfterFrame = local.interaction.hoveredId;
        const proposalsAfterSync = [...proposals];
        local.placement!.cancel();
        return {
          synced,
          hoveredAfterFrame,
          proposalsAfterSync,
          usedCoords: { sx: start.x > 0, fx: free.x > 0 },
        };
      } finally {
        surface.setPointerCapture = realSet;
        surface.releasePointerCapture = realRelease;
        surface.hasPointerCapture = realHas;
        local.dispose();
        box.remove();
      }
    },
    { start, free },
  );
  expect(controlledResult).toEqual({
    synced: true,
    hoveredAfterFrame: 'n0',
    proposalsAfterSync: [],
    usedCoords: { sx: true, fx: true },
  });

  // 3. Reentrant pointerleave AND reentrant pointermove inside options.view() during refreshHover()
  // must not republish the stale outer hover target.
  await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    engine.setScene(scene, { placement: options });
    step();
  });
  await page.mouse.move(start.x, start.y);
  await step(page);
  const refreshReentry = await page.evaluate((start) => {
    const { engine, canvas, gl, step } = window.runtimeLab;
    const surface = canvas.parentElement!;
    const rect = surface.getBoundingClientRect();
    const b1 = engine.interaction.getTarget('n1')!.bounds;
    const p1Proj = engine.project((b1.minU + b1.maxU) / 2, (b1.minV + b1.maxV) / 2, 0, {
      x: 0,
      y: 0,
    });
    const p1 = { x: rect.left + p1Proj.x, y: rect.top + p1Proj.y };
    const realLost = gl.isContextLost.bind(gl);
    let lostCalls = 0;
    let injectedLeave = false;
    Object.defineProperty(gl, 'isContextLost', {
      configurable: true,
      value() {
        lostCalls++;
        // Call 1 is navigation.hover()'s options.view(); Call 2 is refreshHover()'s options.view().
        if (!injectedLeave && lostCalls === 2) {
          injectedLeave = true;
          delete (gl as unknown as Record<string, unknown>).isContextLost;
          surface.dispatchEvent(
            new PointerEvent('pointerleave', {
              bubbles: false,
              pointerId: 1,
              pointerType: 'mouse',
            }),
          );
          engine.interaction.setHover('n2');
        }
        return realLost();
      },
    });
    surface.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        clientX: start.x + 1,
        clientY: start.y,
      }),
    );
    delete (gl as unknown as Record<string, unknown>).isContextLost;
    step();
    const hoverAfterLeave = engine.interaction.hoveredId;

    // Now test reentrant pointermove (advances hoverSample without pointerleave) inside refreshHover()
    // right after outer resolve('displayed') has already found 'n0' (Call 5 is options.canResolve()).
    // Move to a third distinct node 'n1' (previous hover was 'n2', outer target is 'n0').
    lostCalls = 0;
    let injectedMove = false;
    const moveHoverHistory: (string | null)[] = [];
    const stopMoveSub = engine.interaction.subscribe(() => {
      const id = engine.interaction.hoveredId;
      if (moveHoverHistory.at(-1) !== id) {
        moveHoverHistory.push(id);
      }
    });
    Object.defineProperty(gl, 'isContextLost', {
      configurable: true,
      value() {
        lostCalls++;
        if (!injectedMove && lostCalls === 5) {
          injectedMove = true;
          delete (gl as unknown as Record<string, unknown>).isContextLost;
          surface.dispatchEvent(
            new PointerEvent('pointermove', {
              bubbles: true,
              cancelable: true,
              pointerId: 1,
              pointerType: 'mouse',
              isPrimary: true,
              clientX: p1.x,
              clientY: p1.y,
            }),
          );
        }
        return realLost();
      },
    });
    surface.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        clientX: start.x,
        clientY: start.y,
      }),
    );
    delete (gl as unknown as Record<string, unknown>).isContextLost;
    const hoverBeforeStep = engine.interaction.hoveredId;
    step();
    stopMoveSub();
    return {
      injectedLeave,
      hoverAfterLeave,
      injectedMove,
      hoverBeforeStep,
      moveHoverHistory,
      hoverAfterMove: engine.interaction.hoveredId,
    };
  }, start);
  expect(refreshReentry).toEqual({
    injectedLeave: true,
    hoverAfterLeave: 'n2',
    injectedMove: true,
    hoverBeforeStep: 'n1',
    moveHoverHistory: ['n1'],
    hoverAfterMove: 'n1',
  });

  // 4. Reentrant pointermove inside surface.getBoundingClientRect() during exposed() (sourceVisible in isometric)
  // does not corrupt the scratch pixel passed to coversPixel() on every fallback probe.
  const exposedReentry = await page.evaluate(() => {
    const { engine, canvas, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    engine.setScene(scene, { placement: options });
    engine.setViewMode('isometric');
    step();
    const surface = canvas.parentElement!;
    const rect = surface.getBoundingClientRect();
    const toClient = (u: number, v: number, z = 0) => {
      const p = engine.project(u, v, z, { x: 0, y: 0 });
      return { x: rect.left + p.x, y: rect.top + p.y };
    };
    const isoStart = toClient(1.5, 1.5, 0.5);
    const isoFree = toClient(1.5, 3.5, 0);
    const isoOther = toClient(3.5, 3.5, 0);
    const captured = new Set<number>();
    const realSet = surface.setPointerCapture.bind(surface);
    const realRelease = surface.releasePointerCapture.bind(surface);
    const realHas = surface.hasPointerCapture.bind(surface);
    const realRect = surface.getBoundingClientRect.bind(surface);
    surface.setPointerCapture = (id) => {
      captured.add(id);
    };
    surface.releasePointerCapture = (id) => {
      captured.delete(id);
    };
    surface.hasPointerCapture = (id) => captured.has(id);
    let injected = 0;
    let reentering = false;
    try {
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 61,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: isoStart.x,
          clientY: isoStart.y,
        }),
      );
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 61,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: isoFree.x,
          clientY: isoFree.y,
        }),
      );
      // Settle hover first so the next focus-only frame skips prepareHover() and enters
      // placement.prepare() -> sourceVisible() -> input.exposed() on the first getBoundingClientRect().
      step();
      engine.interaction.setFocus('n1');
      // Corrupt the shared scratch pixel on EVERY exposedBox() probe via a reentrant pointermove to isoOther.
      surface.getBoundingClientRect = () => {
        if (!reentering) {
          reentering = true;
          injected++;
          const jitter = (injected % 2) * 0.1;
          try {
            surface.dispatchEvent(
              new PointerEvent('pointermove', {
                bubbles: true,
                cancelable: true,
                button: 0,
                buttons: 1,
                pointerId: 61,
                pointerType: 'mouse',
                isPrimary: true,
                clientX: isoOther.x + jitter,
                clientY: isoOther.y,
              }),
            );
          } finally {
            reentering = false;
          }
        }
        return realRect();
      };
      step();
      surface.getBoundingClientRect = realRect;
      step();
      surface.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 0,
          pointerId: 61,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: isoOther.x,
          clientY: isoOther.y,
        }),
      );
      step();
      const result = {
        injected: injected > 0,
        revision: engine.placement!.save().revision,
        place: engine.placement!.get('n0')?.slot ?? null,
      };
      engine.setViewMode('plan');
      step();
      return result;
    } finally {
      surface.getBoundingClientRect = realRect;
      surface.setPointerCapture = realSet;
      surface.releasePointerCapture = realRelease;
      surface.hasPointerCapture = realHas;
    }
  });
  expect(exposedReentry).toEqual({
    injected: true,
    revision: 1,
    place: slot(3, 3),
  });

  // 5. Mid-frame pointerup (preparing && !committedFrame) and mid-publish pointerup (presentation.publishing)
  // both defer cleanly to flush() instead of failing with 'unavailable'.
  const deferredRelease = await page.evaluate(
    async ({ start, free }) => {
      const { engine, canvas, step, api, layout, host } = window.runtimeLab;
      const { scene, options } = window.placementLab;
      engine.setScene(scene, { placement: options });
      step();
      const surface = canvas.parentElement!;
      const captured = new Set<number>();
      const realSet = surface.setPointerCapture.bind(surface);
      const realRelease = surface.releasePointerCapture.bind(surface);
      const realHas = surface.hasPointerCapture.bind(surface);
      surface.setPointerCapture = (id) => {
        captured.add(id);
      };
      surface.releasePointerCapture = (id) => {
        captured.delete(id);
      };
      surface.hasPointerCapture = (id) => captured.has(id);
      let midFrameDispatched = false;
      try {
        surface.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 1,
            pointerId: 71,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: start.x,
            clientY: start.y,
          }),
        );
        surface.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 1,
            pointerId: 71,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: free.x,
            clientY: free.y,
          }),
        );
        step();
        // Trigger a frame and fire pointerup mid-prepare while preparing && !committedFrame.
        engine.interaction.setHover('n1');
        const realRect = surface.getBoundingClientRect.bind(surface);
        surface.getBoundingClientRect = () => {
          if (!midFrameDispatched) {
            midFrameDispatched = true;
            surface.getBoundingClientRect = realRect;
            surface.dispatchEvent(
              new PointerEvent('pointerup', {
                bubbles: true,
                cancelable: true,
                button: 0,
                buttons: 0,
                pointerId: 71,
                pointerType: 'mouse',
                isPrimary: true,
                clientX: free.x,
                clientY: free.y,
              }),
            );
          }
          return realRect();
        };
        step();
        surface.getBoundingClientRect = realRect;
        step();
      } finally {
        surface.setPointerCapture = realSet;
        surface.releasePointerCapture = realRelease;
        surface.hasPointerCapture = realHas;
      }
      const midFrameRevision = engine.placement!.save().revision;
      const midFramePlace = engine.placement!.get('n0')?.slot ?? null;

      // Now verify pointerup outside a frame during presentation.publishing (describeTarget) defers and commits.
      const box = document.createElement('div');
      box.style.width = '360px';
      box.style.height = '260px';
      host.parentElement!.append(box);
      const { ticks } = window.runtimeLab;
      const localScene = layout.packScene(
        layout.layoutGraph({
          containers: [{ id: 'root', parentId: null }],
          nodes: [
            { id: 'n0', containerId: 'root' },
            { id: 'n1', containerId: 'root' },
          ],
          landmarks: [],
          edges: [],
        }),
      );
      let publishDispatched = false;
      let releaseNow: (() => void) | null = null;
      const local = api.mount(box, {
        scene: localScene,
        viewMode: 'plan',
        accessibility: {
          describeTarget(target) {
            if (releaseNow && target.id === 'n1') {
              const run = releaseNow;
              releaseNow = null;
              publishDispatched = true;
              run();
            }
            return target.id;
          },
        },
        placement: { baseKey: 'publish-defer', canMove: () => true },
      });
      for (let i = 0; i < 60 && local.getStats().state !== 'ready'; i++) {
        await ticks(1);
      }
      await ticks(2);
      step();
      step();
      const localSurface = box.querySelector('canvas')!.parentElement!;
      const localRect = localSurface.getBoundingClientRect();
      const sPt = local.project(1.5, 1.5, 0, { x: 0, y: 0 });
      const fPt = local.project(1.5, 3.5, 0, { x: 0, y: 0 });
      const localCap = new Set<number>();
      const ls = localSurface.setPointerCapture.bind(localSurface);
      const lr = localSurface.releasePointerCapture.bind(localSurface);
      const lh = localSurface.hasPointerCapture.bind(localSurface);
      localSurface.setPointerCapture = (id) => {
        localCap.add(id);
      };
      localSurface.releasePointerCapture = (id) => {
        localCap.delete(id);
      };
      localSurface.hasPointerCapture = (id) => localCap.has(id);
      try {
        localSurface.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 1,
            pointerId: 81,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: localRect.left + sPt.x,
            clientY: localRect.top + sPt.y,
          }),
        );
        localSurface.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 1,
            pointerId: 81,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: localRect.left + fPt.x,
            clientY: localRect.top + fPt.y,
          }),
        );
        step();
        step();
        releaseNow = () => {
          localSurface.dispatchEvent(
            new PointerEvent('pointerup', {
              bubbles: true,
              cancelable: true,
              button: 0,
              buttons: 0,
              pointerId: 81,
              pointerType: 'mouse',
              isPrimary: true,
              clientX: localRect.left + fPt.x,
              clientY: localRect.top + fPt.y,
            }),
          );
        };
        local.interaction.setFocus('n1');
        // Still deferred right after setFocus, then commits on the scheduled frame.
        const revImmediately = local.placement!.save().revision;
        step();
        step();
        const revAfterFrame = local.placement!.save().revision;
        const placeAfterFrame = local.placement!.get('n0')?.slot ?? null;
        return {
          midFrameDispatched,
          midFrameRevision,
          midFramePlace,
          publishDispatched,
          revImmediately,
          revAfterFrame,
          placeAfterFrame,
        };
      } finally {
        localSurface.setPointerCapture = ls;
        localSurface.releasePointerCapture = lr;
        localSurface.hasPointerCapture = lh;
        local.dispose();
        box.remove();
      }
    },
    { start, free },
  );
  expect(deferredRelease).toEqual({
    midFrameDispatched: true,
    midFrameRevision: 1,
    midFramePlace: slot(1, 3),
    publishDispatched: true,
    revImmediately: 0,
    revAfterFrame: 1,
    placeAfterFrame: slot(1, 3),
  });

  // 6. Stationary flush resync ignores stale probe when getBoundingClientRect reenters pointermove to uncovered point in same slot.
  const flushStepReentry = await page.evaluate(
    ({ start }) => {
      const { engine, canvas, step } = window.runtimeLab;
      const { scene, options } = window.placementLab;
      engine.setScene(scene, { placement: options });
      step();
      const surface = canvas.parentElement!;
      const rect = surface.getBoundingClientRect();
      const toClient = (u: number, v: number) => {
        const p = engine.project(u, v, 0, { x: 0, y: 0 });
        return { x: rect.left + p.x, y: rect.top + p.y };
      };
      const pLeft = toClient(1.2, 3.5);
      const pRight = toClient(1.8, 3.5);
      const captured = new Set<number>();
      const realSet = surface.setPointerCapture.bind(surface);
      const realRelease = surface.releasePointerCapture.bind(surface);
      const realHas = surface.hasPointerCapture.bind(surface);
      const realRect = surface.getBoundingClientRect.bind(surface);
      surface.setPointerCapture = (id) => {
        captured.add(id);
      };
      surface.releasePointerCapture = (id) => {
        captured.delete(id);
      };
      surface.hasPointerCapture = (id) => captured.has(id);
      const blocker = document.createElement('button');
      blocker.style.position = 'fixed';
      blocker.style.left = `${pLeft.x - 2}px`;
      blocker.style.top = `${pLeft.y - 2}px`;
      blocker.style.width = '4px';
      blocker.style.height = '4px';
      blocker.style.zIndex = '9999';
      let injected = false;
      try {
        surface.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 1,
            pointerId: 91,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: start.x,
            clientY: start.y,
          }),
        );
        surface.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 1,
            pointerId: 91,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: pLeft.x,
            clientY: pLeft.y,
          }),
        );
        step();
        // Trigger a redraw so placement.flush() runs its stationary resync probe at pLeft.
        engine.interaction.setHover('n1');
        // After resolve drawArrays: first rect call is placement.flush() -> sample(pLeft).
        let sawDraw = false;
        const gl = canvas.getContext('webgl2')!;
        const realDraw = gl.drawArrays.bind(gl);
        Object.defineProperty(gl, 'drawArrays', {
          configurable: true,
          value(...args: Parameters<typeof realDraw>) {
            sawDraw = true;
            return realDraw(...args);
          },
        });
        surface.getBoundingClientRect = () => {
          if (sawDraw && !injected) {
            injected = true;
            surface.getBoundingClientRect = realRect;
            document.body.append(blocker);
            surface.dispatchEvent(
              new PointerEvent('pointermove', {
                bubbles: true,
                cancelable: true,
                button: 0,
                buttons: 1,
                pointerId: 91,
                pointerType: 'mouse',
                isPrimary: true,
                clientX: pRight.x,
                clientY: pRight.y,
              }),
            );
          }
          return realRect();
        };
        step();
        delete (gl as unknown as Record<string, unknown>).drawArrays;
        surface.getBoundingClientRect = realRect;
        surface.dispatchEvent(
          new PointerEvent('pointerup', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 0,
            pointerId: 91,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: pRight.x,
            clientY: pRight.y,
          }),
        );
        step();
        return {
          injected,
          revision: engine.placement!.save().revision,
          place: engine.placement!.get('n0')?.slot ?? null,
        };
      } finally {
        blocker.remove();
        surface.getBoundingClientRect = realRect;
        surface.setPointerCapture = realSet;
        surface.releasePointerCapture = realRelease;
        surface.hasPointerCapture = realHas;
      }
    },
    { start },
  );
  expect(flushStepReentry).toEqual({
    injected: true,
    revision: 1,
    place: slot(1, 3),
  });

  // 7. Controlled stale mid-draw proposals (accept from null, decline from non-null, mid-draw explicit setHover),
  // supersedeScene clearing pending pointer & programmatic controlled hover proposals, armed no-op sync,
  // and offline pointerleave + no-op sync.
  const controlledHoverMatrix = await page.evaluate(async () => {
    const { api, layout, host, step, ticks } = window.runtimeLab;
    const box = document.createElement('div');
    box.style.position = 'fixed';
    box.style.left = '0';
    box.style.top = '0';
    box.style.width = '360px';
    box.style.height = '260px';
    box.style.zIndex = '100';
    host.parentElement!.append(box);
    const localScene = layout.packScene(
      layout.layoutGraph({
        containers: [
          { id: 'root', parentId: null },
          { id: 'c1', parentId: 'root' },
          { id: 'c2', parentId: 'root' },
        ],
        nodes: [
          { id: 'n0', containerId: 'c1' },
          { id: 'n3', containerId: 'c1' },
          { id: 'n1', containerId: 'c2' },
          { id: 'n2', containerId: 'c2' },
        ],
        landmarks: [],
        edges: [],
      }),
    );
    const proposals: (string | null)[] = [];
    let declineN1 = false;
    let deferSyncN1 = false;
    let overrideN1With: string | null | undefined;
    let hoverHook: ((id: string | null) => boolean | void) | null = null;
    let previewHook: (() => void) | null = null;
    const local = api.mount(box, {
      scene: localScene,
      viewMode: 'plan',
      interaction: {
        hover: null,
        onHoverChange(event) {
          const id = event.next?.id ?? null;
          proposals.push(id);
          if (hoverHook?.(id)) {
            return;
          }
          if (overrideN1With !== undefined && id === 'n1') {
            const next = overrideN1With;
            overrideN1With = undefined;
            local.interaction.setHover(next);
          } else if (deferSyncN1 && id === 'n1') {
            // Simulate async React useEffect syncing the stale proposal after renderFrame's finally.
            queueMicrotask(() => local.interaction.sync({ hover: id }));
          } else if (declineN1 && id === 'n1') {
            local.interaction.sync({ hover: null });
          } else {
            local.interaction.sync({ hover: id });
          }
        },
      },
      placement: {
        baseKey: 'stale-proposal',
        canMove: () => true,
        onPreview() {
          previewHook?.();
        },
      },
    });
    const canvas = box.querySelector('canvas')!;
    const surface = canvas.parentElement!;
    const gl = canvas.getContext('webgl2')!;
    for (let i = 0; i < 60 && local.getStats().state !== 'ready'; i++) {
      await ticks(1);
    }
    await ticks(2);
    step();
    step();
    const rect = surface.getBoundingClientRect();
    const nodeClient = (id: string) => {
      const b = local.interaction.getTarget(id)!.bounds;
      const p = local.project((b.minU + b.maxU) / 2, (b.minV + b.maxV) / 2, 0, { x: 0, y: 0 });
      return { x: rect.left + p.x, y: rect.top + p.y };
    };
    const p0 = nodeClient('n0');
    const p1 = nodeClient('n1');
    const p2 = nodeClient('n2');
    const p3 = nodeClient('n3');
    const captured = new Set<number>();
    const realSet = surface.setPointerCapture.bind(surface);
    const realRelease = surface.releasePointerCapture.bind(surface);
    const realHas = surface.hasPointerCapture.bind(surface);
    surface.setPointerCapture = (id) => {
      captured.add(id);
    };
    surface.releasePointerCapture = (id) => {
      captured.delete(id);
    };
    surface.hasPointerCapture = (id) => captured.has(id);

    function runMidDraw(
      pointerId: number,
      startHover: string | null,
      decline: boolean,
      overrideWith?: string | null,
    ) {
      local.interaction.sync({ hover: startHover });
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p0.x,
          clientY: p0.y,
        }),
      );
      local.interaction.sync({ hover: startHover });
      proposals.length = 0;
      declineN1 = decline;
      overrideN1With = overrideWith;
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p1.x,
          clientY: p1.y,
        }),
      );
      const realDraw = gl.drawArraysInstanced.bind(gl);
      let movedMidDraw = false;
      Object.defineProperty(gl, 'drawArraysInstanced', {
        configurable: true,
        value(...args: Parameters<typeof realDraw>) {
          if (!movedMidDraw) {
            movedMidDraw = true;
            delete (gl as unknown as Record<string, unknown>).drawArraysInstanced;
            surface.dispatchEvent(
              new PointerEvent('pointermove', {
                bubbles: true,
                cancelable: true,
                button: 0,
                buttons: 1,
                pointerId,
                pointerType: 'mouse',
                isPrimary: true,
                clientX: p2.x,
                clientY: p2.y,
              }),
            );
          }
          return realDraw(...args);
        },
      });
      step();
      delete (gl as unknown as Record<string, unknown>).drawArraysInstanced;
      step();
      const out = {
        movedMidDraw,
        proposals: [...proposals],
        hover: local.interaction.hoveredId,
      };
      local.placement!.cancel();
      step();
      return out;
    }

    try {
      // 7a. Accepting stale mid-draw 'n1' from null (changedHover=true, settle='sync', id===proposed) still probes 'n2'.
      const acceptStale = runMidDraw(95, null, false);
      // 7b. Declining stale mid-draw 'n1' from non-null 'n0' (changedHover=true, settle='sync', id!==proposed) still probes 'n2'.
      const declineFromNonNull = runMidDraw(96, 'n0', true);
      // 7c. Explicit setHover('n0') inside stale onHoverChange('n1') (settle='always') overrides staleProposal
      // and settles the mid-draw sample so the follow-up frame does not overwrite 'n0' with 'n2'.
      const explicitMidDraw = runMidDraw(97, null, false, 'n0');

      // 7d. Armed onPreview no-op sync({ hover: 'n0' }) does not settle the unsettled pointer sample on 'n3'
      // (same container c1 -> preview changes from outside to occupied, synchronously invoking onPreview).
      declineN1 = false;
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 98,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p0.x,
          clientY: p0.y,
        }),
      );
      step();
      proposals.length = 0;
      const beganArmed = local.placement!.begin('n0').ok;
      let syncedNoOp = false;
      previewHook = () => {
        if (!syncedNoOp) {
          syncedNoOp = true;
          local.interaction.sync({ hover: 'n0' });
        }
      };
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 98,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p3.x,
          clientY: p3.y,
        }),
      );
      previewHook = null;
      step();
      const armedNoOpSync = {
        beganArmed,
        syncedNoOp,
        proposals: [...proposals],
        hover: local.interaction.hoveredId,
      };
      local.placement!.cancel();
      step();

      // 7e. Offline pointerleave + offline no-op sync({ hover: 'n3' }) still clears hover to null on recovery.
      const ext = gl.getExtension('WEBGL_lose_context')!;
      ext.loseContext();
      for (let i = 0; i < 60 && local.getStats().state !== 'lost'; i++) {
        await ticks(1);
      }
      proposals.length = 0;
      surface.dispatchEvent(
        new PointerEvent('pointerleave', {
          bubbles: false,
          pointerId: 98,
          pointerType: 'mouse',
        }),
      );
      local.interaction.sync({ hover: 'n3' });
      ext.restoreContext();
      for (let i = 0; i < 60 && local.getStats().state !== 'ready'; i++) {
        await ticks(1);
      }
      await ticks(1);
      step();
      const offlineExitAfterNoOpSync = {
        proposals: [...proposals],
        hover: local.interaction.hoveredId,
      };

      // 7f. supersedeScene clears pending pointer proposal (with pointerKnown=false so restore cannot mask it).
      surface.dispatchEvent(
        new PointerEvent('pointerleave', {
          bubbles: false,
          pointerId: 98,
          pointerType: 'mouse',
        }),
      );
      ext.loseContext();
      for (let i = 0; i < 60 && local.getStats().state !== 'lost'; i++) {
        await ticks(1);
      }
      local.interaction.sync({ hover: null });
      proposals.length = 0;
      local.setScene(localScene, { labels: [{ kind: 'node', id: 'n0', text: 'A', priority: 1 }] });
      local.interaction.setHover('n1', 'pointer');
      local.setScene(localScene, { labels: [{ kind: 'node', id: 'n0', text: 'B', priority: 1 }] });
      ext.restoreContext();
      for (let i = 0; i < 60 && local.getStats().state !== 'ready'; i++) {
        await ticks(1);
      }
      await ticks(1);
      step();
      step();
      const beforeMoveProposals = [...proposals];
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 99,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p1.x,
          clientY: p1.y,
        }),
      );
      step();
      const pointerSupersede = {
        beforeMoveProposals,
        hover: local.interaction.hoveredId,
        proposals: [...proposals],
      };

      // 7g. supersedeScene also clears queued programmatic controlled hover proposal so post-restore probe proposes 'n1'.
      surface.dispatchEvent(
        new PointerEvent('pointerleave', {
          bubbles: false,
          pointerId: 99,
          pointerType: 'mouse',
        }),
      );
      ext.loseContext();
      for (let i = 0; i < 60 && local.getStats().state !== 'lost'; i++) {
        await ticks(1);
      }
      local.interaction.sync({ hover: null });
      proposals.length = 0;
      local.setScene(localScene, { labels: [{ kind: 'node', id: 'n0', text: 'C', priority: 1 }] });
      // Offline pointer move sets hover.pending=true; programmatic setHover('n1') records proposed='n1';
      // same-snapshot setScene supersedes and must reset proposed so recovery at p1 still proposes 'n1'.
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 100,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p1.x,
          clientY: p1.y,
        }),
      );
      local.interaction.setHover('n1');
      local.setScene(localScene, { labels: [{ kind: 'node', id: 'n0', text: 'D', priority: 1 }] });
      ext.restoreContext();
      for (let i = 0; i < 60 && local.getStats().state !== 'ready'; i++) {
        await ticks(1);
      }
      await ticks(1);
      step();
      step();
      const programmaticSupersede = {
        hover: local.interaction.hoveredId,
        proposals: [...proposals],
      };

      // 7h. Async microtask sync({ hover: 'n1' }) after mid-draw pointermove (and across an interrupted
      // retry frame where discardHover runs) still probes 'n2' because staleHoverSample tracks the sample.
      local.setScene(localScene, {
        placement: {
          baseKey: 'stale-proposal-2',
          canMove: () => true,
          onPreview() {
            previewHook?.();
          },
        },
      });
      step();
      local.interaction.sync({ hover: null });
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 101,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p0.x,
          clientY: p0.y,
        }),
      );
      local.interaction.sync({ hover: null });
      proposals.length = 0;
      declineN1 = false;
      deferSyncN1 = true;
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 101,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p1.x,
          clientY: p1.y,
        }),
      );
      const realDrawAsync = gl.drawArraysInstanced.bind(gl);
      let movedMidDrawAsync = false;
      Object.defineProperty(gl, 'drawArraysInstanced', {
        configurable: true,
        value(...args: Parameters<typeof realDrawAsync>) {
          if (!movedMidDrawAsync) {
            movedMidDrawAsync = true;
            delete (gl as unknown as Record<string, unknown>).drawArraysInstanced;
            surface.dispatchEvent(
              new PointerEvent('pointermove', {
                bubbles: true,
                cancelable: true,
                button: 0,
                buttons: 1,
                pointerId: 101,
                pointerType: 'mouse',
                isPrimary: true,
                clientX: p2.x,
                clientY: p2.y,
              }),
            );
          }
          return realDrawAsync(...args);
        },
      });
      step();
      delete (gl as unknown as Record<string, unknown>).drawArraysInstanced;
      const frameAfterFrame1 = local.getStats().frameId;
      // Interrupt Frame 2 BEFORE renderer.draw() enters resolve (!committedFrame -> discardHover(),
      // !surfaceTouched, shown === true) so Frame 3 has changed === false and relies purely on hoverPending.
      const realRectAsync = surface.getBoundingClientRect.bind(surface);
      let interruptedFrame2 = false;
      surface.getBoundingClientRect = () => {
        if (!interruptedFrame2) {
          interruptedFrame2 = true;
          surface.getBoundingClientRect = realRectAsync;
          local.setTheme('light', false);
        }
        return realRectAsync();
      };
      step();
      surface.getBoundingClientRect = realRectAsync;
      const frameAfterFrame2 = local.getStats().frameId;
      // Flush microtask (simulating React useEffect syncing the stale 'n1' proposal).
      await Promise.resolve();
      deferSyncN1 = false;
      step();
      step();
      const asyncStaleSync = {
        movedMidDrawAsync,
        interruptedFrame2,
        frame2Skipped: frameAfterFrame2 === frameAfterFrame1,
        proposals: [...proposals],
        hover: local.interaction.hoveredId,
        idle: local.getStats().idle,
      };
      local.placement!.cancel();
      step();

      // 7i. No-op controlled sync inside onPreview during pointerleave, rejected pointermove,
      // blur, and pointercancel does not prematurely settle the pointer exit.
      const exitResults: Record<
        string,
        { before: string | null; hookCalls: number; after: string | null }
      > = {};
      for (const trigger of ['pointerleave', 'rejectedMove', 'blur', 'pointercancel'] as const) {
        surface.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            pointerId: 102,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: p3.x,
            clientY: p3.y,
          }),
        );
        step();
        if (trigger === 'pointercancel') {
          surface.dispatchEvent(
            new PointerEvent('pointerdown', {
              bubbles: true,
              cancelable: true,
              button: 0,
              buttons: 1,
              pointerId: 103,
              pointerType: 'mouse',
              isPrimary: true,
              clientX: p0.x,
              clientY: p0.y,
            }),
          );
          surface.dispatchEvent(
            new PointerEvent('pointermove', {
              bubbles: true,
              cancelable: true,
              button: 0,
              buttons: 1,
              pointerId: 103,
              pointerType: 'mouse',
              isPrimary: true,
              clientX: p3.x,
              clientY: p3.y,
            }),
          );
          step();
        } else {
          local.placement!.begin('n0');
          surface.dispatchEvent(
            new PointerEvent('pointermove', {
              bubbles: true,
              cancelable: true,
              pointerId: 102,
              pointerType: 'mouse',
              isPrimary: true,
              clientX: p3.x,
              clientY: p3.y,
            }),
          );
          step();
        }
        const currentHover = local.interaction.hoveredId;
        let hookCalls = 0;
        previewHook = () => {
          hookCalls++;
          local.interaction.sync({ hover: currentHover });
        };
        if (trigger === 'pointerleave') {
          surface.dispatchEvent(
            new PointerEvent('pointerleave', {
              bubbles: false,
              pointerId: 102,
              pointerType: 'mouse',
            }),
          );
        } else if (trigger === 'rejectedMove') {
          const ev = new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            pointerId: 102,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: p3.x,
            clientY: p3.y,
          });
          ev.preventDefault();
          surface.dispatchEvent(ev);
        } else if (trigger === 'blur') {
          surface.dispatchEvent(new FocusEvent('blur'));
        } else {
          surface.dispatchEvent(
            new PointerEvent('pointercancel', {
              bubbles: true,
              pointerId: 103,
              pointerType: 'mouse',
            }),
          );
        }
        previewHook = null;
        step();
        exitResults[trigger] = {
          before: currentHover,
          hookCalls,
          after: local.interaction.hoveredId,
        };
        local.placement!.cancel();
        step();
      }

      // 7j. Fresh pointermove at the exact same coordinates after setHover while armed
      // still re-probes when onPreview calls no-op sync.
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 104,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p3.x,
          clientY: p3.y,
        }),
      );
      step();
      local.interaction.setHover('n0');
      proposals.length = 0;
      local.placement!.begin('n0');
      let sameCoordNoOp = false;
      previewHook = () => {
        if (!sameCoordNoOp) {
          sameCoordNoOp = true;
          local.interaction.sync({ hover: 'n0' });
        }
      };
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 104,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p3.x,
          clientY: p3.y,
        }),
      );
      previewHook = null;
      step();
      const sameCoordReprobe = {
        sameCoordNoOp,
        proposals: [...proposals],
        hover: local.interaction.hoveredId,
      };
      local.placement!.cancel();
      step();

      // 7k. Two drag moves (S1 -> S2 mid-draw, then S2 -> S3) before async sync({ hover: 'n1' })
      // still leave S3 pending and reprobe to 'n3' without any theme/camera change.
      local.interaction.sync({ hover: null });
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 105,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p0.x,
          clientY: p0.y,
        }),
      );
      proposals.length = 0;
      deferSyncN1 = true;
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 105,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p1.x,
          clientY: p1.y,
        }),
      );
      const realDrawTwo = gl.drawArraysInstanced.bind(gl);
      let movedMidDrawTwo = false;
      Object.defineProperty(gl, 'drawArraysInstanced', {
        configurable: true,
        value(...args: Parameters<typeof realDrawTwo>) {
          if (!movedMidDrawTwo) {
            movedMidDrawTwo = true;
            delete (gl as unknown as Record<string, unknown>).drawArraysInstanced;
            surface.dispatchEvent(
              new PointerEvent('pointermove', {
                bubbles: true,
                cancelable: true,
                button: 0,
                buttons: 1,
                pointerId: 105,
                pointerType: 'mouse',
                isPrimary: true,
                clientX: p2.x,
                clientY: p2.y,
              }),
            );
          }
          return realDrawTwo(...args);
        },
      });
      step();
      delete (gl as unknown as Record<string, unknown>).drawArraysInstanced;
      // Second move (S2 -> S3) BEFORE async sync({ hover: 'n1' }) executes.
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 105,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p3.x,
          clientY: p3.y,
        }),
      );
      await Promise.resolve();
      deferSyncN1 = false;
      step();
      step();
      const twoMovesAsyncStaleSync = {
        movedMidDrawTwo,
        proposals: [...proposals],
        hover: local.interaction.hoveredId,
        idle: local.getStats().idle,
      };
      local.placement!.cancel();
      step();

      // 7l. Clean Frame 1 (no mid-draw hook) emitting async controlled 'n1' followed by drag move
      // to empty slot before React microtask sync({ hover: 'n1' }) does not strand 'n1' at 0 FPS.
      const pEmptyProj = local.project(1.5, 3.5, 0, { x: 0, y: 0 });
      const pEmpty = { x: rect.left + pEmptyProj.x, y: rect.top + pEmptyProj.y };
      local.interaction.sync({ hover: null });
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 106,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p0.x,
          clientY: p0.y,
        }),
      );
      proposals.length = 0;
      deferSyncN1 = true;
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 106,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p1.x,
          clientY: p1.y,
        }),
      );
      step();
      // Move pointer to empty slot BEFORE microtask sync({ hover: 'n1' }) runs.
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 106,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: pEmpty.x,
          clientY: pEmpty.y,
        }),
      );
      await Promise.resolve();
      deferSyncN1 = false;
      const idleBeforeCleanReprobe = local.getStats().idle;
      step();
      step();
      const cleanFrameAsyncStaleSync = {
        idleBeforeCleanReprobe,
        proposals: [...proposals],
        hover: local.interaction.hoveredId,
        idle: local.getStats().idle,
      };
      local.placement!.cancel();
      step();

      // 7m. Cancelling a 'pressed' gesture in travel() before s.intent is set (DOM overlay covering p0,
      // or canMove cancelling at drag threshold) still invalidates and reprobes deferred hover.
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 107,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p0.x,
          clientY: p0.y,
        }),
      );
      step();
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 107,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p0.x,
          clientY: p0.y,
        }),
      );
      const blocker = document.createElement('button');
      blocker.style.position = 'fixed';
      blocker.style.left = `${p0.x - 10}px`;
      blocker.style.top = `${p0.y - 10}px`;
      blocker.style.width = '20px';
      blocker.style.height = '20px';
      blocker.style.zIndex = '9999';
      document.body.append(blocker);
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 107,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: pEmpty.x,
          clientY: pEmpty.y,
        }),
      );
      blocker.remove();
      const pressedOverlayIdleBefore = local.getStats().idle;
      step();
      step();
      const pressedOverlayCancel = {
        idleBefore: pressedOverlayIdleBefore,
        hover: local.interaction.hoveredId,
        idleAfter: local.getStats().idle,
      };

      // Subcase 2: canMove calls placement.cancel() at drag threshold.
      let cancelOnDrag = false;
      local.setScene(localScene, {
        placement: {
          baseKey: 'pressed-cancel-in-allow',
          canMove() {
            if (cancelOnDrag) {
              cancelOnDrag = false;
              local.placement!.cancel();
            }
            return true;
          },
          onPreview() {
            previewHook?.();
          },
        },
      });
      step();
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 108,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p0.x,
          clientY: p0.y,
        }),
      );
      step();
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 108,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p0.x,
          clientY: p0.y,
        }),
      );
      cancelOnDrag = true;
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 108,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: pEmpty.x,
          clientY: pEmpty.y,
        }),
      );
      const pressedAllowIdleBefore = local.getStats().idle;
      step();
      step();
      const pressedAllowCancel = {
        idleBefore: pressedAllowIdleBefore,
        hover: local.interaction.hoveredId,
        idleAfter: local.getStats().idle,
      };

      // 7n. Reentrant no-op controlled sync({ hover: current }) inside options.view() during
      // refreshHover() and clearHover() still schedules a reprobe frame instead of stranding at 0 FPS.
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 109,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p1.x,
          clientY: p1.y,
        }),
      );
      step();
      const realLost7n = gl.isContextLost.bind(gl);
      let lostCalls7n = 0;
      let syncedInRefresh = false;
      Object.defineProperty(gl, 'isContextLost', {
        configurable: true,
        value() {
          lostCalls7n++;
          if (!syncedInRefresh && lostCalls7n === 2) {
            syncedInRefresh = true;
            delete (gl as unknown as Record<string, unknown>).isContextLost;
            local.interaction.sync({ hover: 'n1' });
          }
          return realLost7n();
        },
      });
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 109,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p2.x,
          clientY: p2.y,
        }),
      );
      delete (gl as unknown as Record<string, unknown>).isContextLost;
      const reentrantRefreshIdleBefore = local.getStats().idle;
      step();
      step();
      const reentrantNoOpRefresh = {
        syncedInRefresh,
        idleBefore: reentrantRefreshIdleBefore,
        hover: local.interaction.hoveredId,
        idleAfter: local.getStats().idle,
      };

      // Also verify reentrant no-op sync inside options.view() during clearHover() (pointerleave).
      let syncedInClear = false;
      Object.defineProperty(gl, 'isContextLost', {
        configurable: true,
        value() {
          if (!syncedInClear) {
            syncedInClear = true;
            delete (gl as unknown as Record<string, unknown>).isContextLost;
            local.interaction.sync({ hover: 'n2' });
          }
          return realLost7n();
        },
      });
      surface.dispatchEvent(
        new PointerEvent('pointerleave', {
          bubbles: false,
          pointerId: 109,
          pointerType: 'mouse',
        }),
      );
      delete (gl as unknown as Record<string, unknown>).isContextLost;
      const reentrantClearIdleBefore = local.getStats().idle;
      step();
      step();
      const reentrantNoOpClear = {
        syncedInClear,
        idleBefore: reentrantClearIdleBefore,
        hover: local.interaction.hoveredId,
        idleAfter: local.getStats().idle,
      };

      // 7o. Reentrant no-op sync inside navigation.hover()'s options.view() (Call #1)
      // still records the new pointer position and schedules a reprobe frame.
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 110,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p1.x,
          clientY: p1.y,
        }),
      );
      step();
      step();
      let syncedInHoverCall1 = false;
      Object.defineProperty(gl, 'isContextLost', {
        configurable: true,
        value() {
          if (!syncedInHoverCall1) {
            syncedInHoverCall1 = true;
            delete (gl as unknown as Record<string, unknown>).isContextLost;
            local.interaction.sync({ hover: 'n1' });
          }
          return realLost7n();
        },
      });
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 110,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p2.x,
          clientY: p2.y,
        }),
      );
      delete (gl as unknown as Record<string, unknown>).isContextLost;
      const call1IdleBefore = local.getStats().idle;
      step();
      step();
      const reentrantNoOpHoverCall1 = {
        syncedInHoverCall1,
        idleBefore: call1IdleBefore,
        hover: local.interaction.hoveredId,
        idleAfter: local.getStats().idle,
      };

      // 7p. Reentrant no-op sync inside BOTH Call #6 (applyHoverHit's isHitCurrent) and
      // Call #7 (changeHover's isHitCurrent) must abort cleanly (keeping hoverBefore='n1')
      // and leave hover pending so the next frame reprobes 'n2' instead of dropping to 0 FPS.
      function runPublishReentrant(targetCall: 6 | 7) {
        surface.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            pointerId: 111,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: p1.x,
            clientY: p1.y,
          }),
        );
        step();
        step();
        let lostCalls = 0;
        let synced = false;
        Object.defineProperty(gl, 'isContextLost', {
          configurable: true,
          value() {
            lostCalls++;
            if (!synced && lostCalls === targetCall) {
              synced = true;
              delete (gl as unknown as Record<string, unknown>).isContextLost;
              local.interaction.sync({ hover: 'n1' });
            }
            return realLost7n();
          },
        });
        surface.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            pointerId: 111,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: p2.x,
            clientY: p2.y,
          }),
        );
        delete (gl as unknown as Record<string, unknown>).isContextLost;
        const hoverBefore = local.interaction.hoveredId;
        const idleBefore = local.getStats().idle;
        step();
        step();
        return {
          synced,
          hoverBefore,
          idleBefore,
          hover: local.interaction.hoveredId,
          idleAfter: local.getStats().idle,
        };
      }
      const reentrantNoOpPublish = {
        applyHoverHit: runPublishReentrant(6),
        changeHover: runPublishReentrant(7),
      };

      // 7q. Stationary controlled hover decline (no-op sync keeping current hover) clears
      // proposalSample so a later explicit sync after blur/exit is not overwritten on next frame.
      local.interaction.sync({ hover: null });
      step();
      step();
      declineN1 = true;
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 112,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p1.x,
          clientY: p1.y,
        }),
      );
      declineN1 = false;
      step();
      // Start placement, trigger blur (clearPointerLocation advances hoverSample), then sync('n2') in onPreview(null).
      local.placement!.begin('n0');
      let syncedOnBlurNull = false;
      previewHook = () => {
        if (!syncedOnBlurNull) {
          syncedOnBlurNull = true;
          local.interaction.sync({ hover: 'n2' });
        }
      };
      surface.dispatchEvent(new FocusEvent('blur'));
      previewHook = null;
      step();
      step();
      const stationaryDeclineSync = {
        syncedOnBlurNull,
        hover: local.interaction.hoveredId,
        idle: local.getStats().idle,
      };

      // 7r. Live pointermove during open prepareHover() stamps proposalSample with the live
      // sample (not stale preparedHoverSample), so synchronous sync clears it cleanly.
      local.interaction.sync({ hover: null });
      step();
      step();
      // Queue a pending hover via drag so prepareHover runs on the next step().
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 113,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p0.x,
          clientY: p0.y,
        }),
      );
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 113,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p1.x,
          clientY: p1.y,
        }),
      );
      local.placement!.cancel();
      const realRect7r = surface.getBoundingClientRect.bind(surface);
      let liveMoveInPrepare = false;
      surface.getBoundingClientRect = () => {
        if (!liveMoveInPrepare) {
          liveMoveInPrepare = true;
          surface.getBoundingClientRect = realRect7r;
          surface.dispatchEvent(
            new PointerEvent('pointermove', {
              bubbles: true,
              cancelable: true,
              pointerId: 113,
              pointerType: 'mouse',
              isPrimary: true,
              clientX: p2.x,
              clientY: p2.y,
            }),
          );
        }
        return realRect7r();
      };
      step();
      surface.getBoundingClientRect = realRect7r;
      step();
      // Now trigger a deferred move via drag + explicit sync('n1') outside onPreview
      // (distinct from 'n0' hovered on pointerdown so sync takes the changing 'sync' path).
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 114,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p0.x,
          clientY: p0.y,
        }),
      );
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 114,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p3.x,
          clientY: p3.y,
        }),
      );
      local.interaction.sync({ hover: 'n1' });
      step();
      step();
      const liveMoveInPrepareResult = {
        liveMoveInPrepare,
        hover: local.interaction.hoveredId,
        idle: local.getStats().idle,
      };
      local.placement!.cancel();
      step();

      // 7s. Armed pointerdown at unchanged coordinates after setHover('n0') with no-op sync
      // in onPreview still keeps hover pending and reprobes 'n3'.
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 115,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p3.x,
          clientY: p3.y,
        }),
      );
      step();
      step();
      local.interaction.setHover('n0');
      local.placement!.begin('n0');
      let sameCoordDownNoOp = false;
      previewHook = () => {
        if (!sameCoordDownNoOp) {
          sameCoordDownNoOp = true;
          local.interaction.sync({ hover: 'n0' });
        }
      };
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 115,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p3.x,
          clientY: p3.y,
        }),
      );
      previewHook = null;
      step();
      step();
      const armedDownSameCoord = {
        sameCoordDownNoOp,
        hover: local.interaction.hoveredId,
        idle: local.getStats().idle,
      };
      local.placement!.cancel();
      step();

      // 7t. Leaving n3 within the tap radius cancels the choice on an
      // intermediate sample. Hover still belongs to the final point in c1.
      local.interaction.sync({ hover: null });
      step();
      step();
      const b3 = local.interaction.getTarget('n3')!.bounds;
      const edgePt = local.project(b3.minU, (b3.minV + b3.maxV) / 2, 0, { x: 0, y: 0 });
      const edgeClient = { x: rect.left + edgePt.x, y: rect.top + edgePt.y };
      local.placement!.begin('n0');
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 116,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: edgeClient.x + 1,
          clientY: edgeClient.y,
        }),
      );
      const coalesced = new PointerEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        pointerId: 116,
        pointerType: 'mouse',
        isPrimary: true,
        clientX: edgeClient.x - 2,
        clientY: edgeClient.y,
      });
      Object.defineProperty(coalesced, 'getCoalescedEvents', {
        value: () => [
          new PointerEvent('pointermove', {
            clientX: edgeClient.x - 1,
            clientY: edgeClient.y,
            pointerId: 116,
            pointerType: 'mouse',
            isPrimary: true,
          }),
        ],
      });
      surface.dispatchEvent(coalesced);
      const cancelledAfterCoalesced = !local.placement!.cancel();
      step();
      step();
      const coalescedChoiceCancel = {
        cancelledAfter: cancelledAfterCoalesced,
        hover: local.interaction.hoveredId,
        idle: local.getStats().idle,
      };

      // 7u. Browser integration check: (a) reentrant frame inside live publishHover's drain()
      // settles cleanly and preserves a subsequent explicit sync('n0'); (b) commitMove() inside
      // onHoverChange leaves subsequent hover updates settling at 0 FPS (exact sample-isolation
      // oracles are independently falsified in packages/strategl/test/placement-input.test.ts).
      local.interaction.sync({ hover: null });
      step();
      step();
      let nestedRan = false;
      hoverHook = (id) => {
        if (!nestedRan && id === 'n1') {
          nestedRan = true;
          local.interaction.sync({ hover: 'n1' });
          // Advance hoverSample via drag to p2 while outer publishingSample is still live.
          surface.dispatchEvent(
            new PointerEvent('pointerdown', {
              bubbles: true,
              cancelable: true,
              button: 0,
              buttons: 1,
              pointerId: 117,
              pointerType: 'mouse',
              isPrimary: true,
              clientX: p0.x,
              clientY: p0.y,
            }),
          );
          surface.dispatchEvent(
            new PointerEvent('pointermove', {
              bubbles: true,
              cancelable: true,
              button: 0,
              buttons: 1,
              pointerId: 117,
              pointerType: 'mouse',
              isPrimary: true,
              clientX: p2.x,
              clientY: p2.y,
            }),
          );
          // Run a nested frame while outer publishingSample is still live; presentation.commit()
          // must use 'frame-propose' (preparedHoverSample), not outer publishingSample.
          step();
          return true;
        }
        return false;
      };
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 117,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p1.x,
          clientY: p1.y,
        }),
      );
      hoverHook = null;
      // Outer drain() has now delivered onHoverChange('n2') -> sync('n2').
      // With 'frame-propose', that sync cleared proposalSample to -1 so this explicit
      // sync('n0') settles cleanly; without it, proposalSample stayed at outer publishingSample
      // and the next step() overwrote 'n0' back to 'n2'.
      local.interaction.sync({ hover: 'n0' });
      step();
      step();
      const nestedHoverAfterStep = local.interaction.hoveredId;
      const nestedIdleAfterStep = local.getStats().idle;
      local.placement!.cancel();
      step();
      // Part (b): move() inside onHoverChange bumps generation inside publishHover.
      local.interaction.sync({ hover: null });
      step();
      step();
      let movedOk = false;
      let movedTransaction: Parameters<NonNullable<typeof local.placement>['undo']>[0] | undefined;
      hoverHook = (id) => {
        if (!movedOk && id === 'n1') {
          const res = local.placement!.move('n0', {
            explicitContainerId: 'c1',
            localU: 1,
            localV: 3,
          });
          if (res.ok) {
            movedOk = true;
            movedTransaction = res.transaction;
          }
        }
      };
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 118,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p1.x,
          clientY: p1.y,
        }),
      );
      hoverHook = null;
      step();
      const undidOk = movedTransaction ? local.placement!.undo(movedTransaction).ok : false;
      step();
      step();
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 118,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p2.x,
          clientY: p2.y,
        }),
      );
      step();
      step();
      const publishingSampleEdge = {
        nestedRan,
        nestedHoverAfterStep,
        nestedIdleAfterStep,
        movedOk,
        undidOk,
        hoverAfterMove: local.interaction.hoveredId,
        idleAfterMove: local.getStats().idle,
      };

      // 7v. Zero-mock async controlled hover: pointermove onto 'n1' queues async sync('n1'),
      // pointerdown on 'n1' before microtask triggers no-op refreshHover settlement, drag moves
      // to 'n2', then async sync('n1') fires -> must NOT strand 'n1' at 0 FPS.
      local.interaction.sync({ hover: null });
      step();
      step();
      deferSyncN1 = true;
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 119,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p1.x,
          clientY: p1.y,
        }),
      );
      deferSyncN1 = false;
      // Same-target pointerdown BEFORE microtask runs refreshHover no-op settlement.
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 119,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p1.x,
          clientY: p1.y,
        }),
      );
      // Drag onto 'n2' before microtask runs.
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 119,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p2.x,
          clientY: p2.y,
        }),
      );
      await Promise.resolve();
      const idleAfterAsyncDragSync = local.getStats().idle;
      step();
      step();
      const asyncDownDragCarry = {
        idleAfterAsyncDragSync,
        hover: local.interaction.hoveredId,
        idleAfter: local.getStats().idle,
      };
      local.placement!.cancel();
      step();

      // 7w. defaultPrevented pointermove during active placement 'drag' and armed 'choice'
      // clears remembered pointer location and exits hover (while respecting setHover in onPreview).
      local.interaction.sync({ hover: null });
      step();
      step();
      // Drag mode:
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 122,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p0.x,
          clientY: p0.y,
        }),
      );
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 122,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p1.x,
          clientY: p1.y,
        }),
      );
      step();
      step();
      const dragHoverBefore = local.interaction.hoveredId;
      const preventedDrag = new PointerEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        pointerId: 122,
        pointerType: 'mouse',
        isPrimary: true,
        clientX: p1.x + 2,
        clientY: p1.y,
      });
      preventedDrag.preventDefault();
      surface.dispatchEvent(preventedDrag);
      step();
      step();
      const dragPrevented = {
        before: dragHoverBefore,
        cancelled: !local.placement!.cancel(),
        hover: local.interaction.hoveredId,
        idle: local.getStats().idle,
      };
      // Choice mode:
      local.placement!.begin('n0');
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 123,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p3.x,
          clientY: p3.y,
        }),
      );
      step();
      step();
      const choiceHoverBefore = local.interaction.hoveredId;
      const preventedChoice = new PointerEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        pointerId: 123,
        pointerType: 'mouse',
        isPrimary: true,
        clientX: p3.x + 1,
        clientY: p3.y,
      });
      preventedChoice.preventDefault();
      surface.dispatchEvent(preventedChoice);
      step();
      step();
      const choicePrevented = {
        before: choiceHoverBefore,
        cancelled: !local.placement!.cancel(),
        hover: local.interaction.hoveredId,
        idle: local.getStats().idle,
      };
      // Choice mode with reentrant setHover('n3') in onPreview during prevented cancellation:
      local.placement!.begin('n0');
      surface.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 124,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p1.x,
          clientY: p1.y,
        }),
      );
      step();
      let setHoverOnPrevented = false;
      previewHook = () => {
        if (!setHoverOnPrevented) {
          setHoverOnPrevented = true;
          local.interaction.setHover('n3');
        }
      };
      const preventedChoiceOverride = new PointerEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        pointerId: 124,
        pointerType: 'mouse',
        isPrimary: true,
        clientX: p1.x + 1,
        clientY: p1.y,
      });
      preventedChoiceOverride.preventDefault();
      surface.dispatchEvent(preventedChoiceOverride);
      previewHook = null;
      step();
      step();
      const choicePreventedOverride = {
        setHoverOnPrevented,
        cancelled: !local.placement!.cancel(),
        hover: local.interaction.hoveredId,
        idle: local.getStats().idle,
      };
      const preventedPlacementMove = {
        dragPrevented,
        choicePrevented,
        choicePreventedOverride,
      };

      // 7y. Zero-mock async controlled hover return-to-background: pointermove onto 'n1' queues
      // microtask sync('n1'), pointermove onto background arrives before microtask -> delayed
      // sync('n1') must NOT strand 'n1' at 0 FPS, reprobing null cleanly on the next frame.
      local.interaction.sync({ hover: null });
      step();
      step();
      deferSyncN1 = true;
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 125,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: p1.x,
          clientY: p1.y,
        }),
      );
      deferSyncN1 = false;
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 125,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: rect.left + 2,
          clientY: rect.top + 2,
        }),
      );
      await Promise.resolve();
      const idleAfterAsyncBgSync = local.getStats().idle;
      step();
      step();
      const asyncReturnToBackground = {
        idleAfterAsyncBgSync,
        hover: local.interaction.hoveredId,
        idleAfter: local.getStats().idle,
      };

      // Release local before mounting localU so WebGL context count never evicts local.
      surface.setPointerCapture = realSet;
      surface.releasePointerCapture = realRelease;
      surface.hasPointerCapture = realHas;
      local.dispose();
      box.remove();

      // 7x. Reentrant mutations inside isHitCurrent() for uncontrolled hover (applyHoverHit & commit)
      // and click selection (applyClickHit, changeSelection & commit) are never overwritten by stale hits.
      const boxU = document.createElement('div');
      boxU.style.position = 'fixed';
      boxU.style.left = '0';
      boxU.style.top = '0';
      boxU.style.width = '360px';
      boxU.style.height = '260px';
      boxU.style.zIndex = '101';
      host.parentElement!.append(boxU);
      const localSceneU = layout.packScene(
        layout.layoutGraph({
          containers: [
            { id: 'root', parentId: null },
            { id: 'c1', parentId: 'root' },
            { id: 'c2', parentId: 'root' },
          ],
          nodes: [
            { id: 'n0', containerId: 'c1' },
            { id: 'n3', containerId: 'c1' },
            { id: 'n1', containerId: 'c2' },
            { id: 'n2', containerId: 'c2' },
          ],
          landmarks: [],
          edges: [],
        }),
      );
      const localU = api.mount(boxU, {
        scene: localSceneU,
        viewMode: 'plan',
      });
      const canvasU = boxU.querySelector('canvas')!;
      const surfaceU = canvasU.parentElement!;
      const glU = canvasU.getContext('webgl2')!;
      const realLostU = glU.isContextLost.bind(glU);
      const capturedU = new Set<number>();
      surfaceU.setPointerCapture = (id) => {
        capturedU.add(id);
      };
      surfaceU.releasePointerCapture = (id) => {
        capturedU.delete(id);
      };
      surfaceU.hasPointerCapture = (id) => capturedU.has(id);
      for (let i = 0; i < 60 && localU.getStats().state !== 'ready'; i++) {
        await ticks(1);
      }
      await ticks(2);
      step();
      step();
      const rectU = surfaceU.getBoundingClientRect();
      const uClient = (id: string) => {
        const b = localU.interaction.getTarget(id)!.bounds;
        const p = localU.project((b.minU + b.maxU) / 2, (b.minV + b.maxV) / 2, 0, { x: 0, y: 0 });
        return { x: rectU.left + p.x, y: rectU.top + p.y };
      };
      const up1 = uClient('n1');
      const up2 = uClient('n2');
      function runUncontrolledHoverReentrant(targetCall: 6 | 7) {
        localU.interaction.setHover('n1');
        step();
        let calls = 0;
        let mutated = false;
        Object.defineProperty(glU, 'isContextLost', {
          configurable: true,
          value() {
            calls++;
            if (!mutated && calls === targetCall) {
              mutated = true;
              delete (glU as unknown as Record<string, unknown>).isContextLost;
              localU.interaction.setHover('n3');
            }
            return realLostU();
          },
        });
        surfaceU.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            pointerId: 120,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: up2.x,
            clientY: up2.y,
          }),
        );
        delete (glU as unknown as Record<string, unknown>).isContextLost;
        return { mutated, hover: localU.interaction.hoveredId };
      }
      const hoverCall6 = runUncontrolledHoverReentrant(6);
      const hoverCall7 = runUncontrolledHoverReentrant(7);

      // Reentrant select('n2') inside applyClickHit (#9), changeSelection (#10), and commit (#11).
      function runClickReentrant(targetCall: number) {
        localU.interaction.clearSelection();
        step();
        surfaceU.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 1,
            pointerId: 121,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: up1.x,
            clientY: up1.y,
          }),
        );
        let calls = 0;
        let mutated = false;
        Object.defineProperty(glU, 'isContextLost', {
          configurable: true,
          value() {
            calls++;
            if (!mutated && calls === targetCall) {
              mutated = true;
              delete (glU as unknown as Record<string, unknown>).isContextLost;
              localU.interaction.select('n2');
            }
            return realLostU();
          },
        });
        surfaceU.dispatchEvent(
          new PointerEvent('pointerup', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 0,
            pointerId: 121,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: up1.x,
            clientY: up1.y,
          }),
        );
        delete (glU as unknown as Record<string, unknown>).isContextLost;
        return { mutated, selection: [...localU.interaction.selection] };
      }
      const clickMutated = [9, 10, 11].map((call) => runClickReentrant(call));
      localU.dispose();
      boxU.remove();
      const isHitCurrentReentrant = {
        hoverCall6,
        hoverCall7,
        clickMutated,
      };

      return {
        acceptStale,
        declineFromNonNull,
        explicitMidDraw,
        armedNoOpSync,
        offlineExitAfterNoOpSync,
        pointerSupersede,
        programmaticSupersede,
        asyncStaleSync,
        exitResults,
        sameCoordReprobe,
        twoMovesAsyncStaleSync,
        cleanFrameAsyncStaleSync,
        pressedOverlayCancel,
        pressedAllowCancel,
        reentrantNoOpRefresh,
        reentrantNoOpClear,
        reentrantNoOpHoverCall1,
        reentrantNoOpPublish,
        stationaryDeclineSync,
        liveMoveInPrepareResult,
        armedDownSameCoord,
        coalescedChoiceCancel,
        publishingSampleEdge,
        asyncDownDragCarry,
        asyncReturnToBackground,
        isHitCurrentReentrant,
        preventedPlacementMove,
      };
    } finally {
      surface.setPointerCapture = realSet;
      surface.releasePointerCapture = realRelease;
      surface.hasPointerCapture = realHas;
      local.dispose();
      box.remove();
    }
  });
  expect(controlledHoverMatrix).toEqual({
    acceptStale: { movedMidDraw: true, proposals: ['n1', 'n2'], hover: 'n2' },
    declineFromNonNull: { movedMidDraw: true, proposals: ['n1', 'n2'], hover: 'n2' },
    explicitMidDraw: { movedMidDraw: true, proposals: ['n1', 'n0'], hover: 'n0' },
    armedNoOpSync: { beganArmed: true, syncedNoOp: true, proposals: ['n3'], hover: 'n3' },
    offlineExitAfterNoOpSync: { proposals: [null], hover: null },
    pointerSupersede: { beforeMoveProposals: [], hover: 'n1', proposals: ['n1'] },
    programmaticSupersede: { hover: 'n1', proposals: ['n1'] },
    asyncStaleSync: {
      movedMidDrawAsync: true,
      interruptedFrame2: true,
      frame2Skipped: true,
      proposals: ['n1', 'n2'],
      hover: 'n2',
      idle: true,
    },
    exitResults: {
      pointerleave: { before: 'n3', hookCalls: 1, after: null },
      rejectedMove: { before: 'n3', hookCalls: 1, after: null },
      blur: { before: 'n3', hookCalls: 2, after: null },
      pointercancel: { before: 'n3', hookCalls: 2, after: null },
    },
    sameCoordReprobe: {
      sameCoordNoOp: true,
      proposals: ['n3'],
      hover: 'n3',
    },
    twoMovesAsyncStaleSync: {
      movedMidDrawTwo: true,
      proposals: ['n1', 'n3'],
      hover: 'n3',
      idle: true,
    },
    cleanFrameAsyncStaleSync: {
      idleBeforeCleanReprobe: false,
      proposals: ['n1', 'root'],
      hover: 'root',
      idle: true,
    },
    pressedOverlayCancel: {
      idleBefore: false,
      hover: 'root',
      idleAfter: true,
    },
    pressedAllowCancel: {
      idleBefore: false,
      hover: 'root',
      idleAfter: true,
    },
    reentrantNoOpRefresh: {
      syncedInRefresh: true,
      idleBefore: false,
      hover: 'n2',
      idleAfter: true,
    },
    reentrantNoOpClear: {
      syncedInClear: true,
      idleBefore: false,
      hover: null,
      idleAfter: true,
    },
    reentrantNoOpHoverCall1: {
      syncedInHoverCall1: true,
      idleBefore: false,
      hover: 'n2',
      idleAfter: true,
    },
    reentrantNoOpPublish: {
      applyHoverHit: {
        synced: true,
        hoverBefore: 'n1',
        idleBefore: false,
        hover: 'n2',
        idleAfter: true,
      },
      changeHover: {
        synced: true,
        hoverBefore: 'n1',
        idleBefore: false,
        hover: 'n2',
        idleAfter: true,
      },
    },
    stationaryDeclineSync: {
      syncedOnBlurNull: true,
      hover: 'n2',
      idle: true,
    },
    liveMoveInPrepareResult: {
      liveMoveInPrepare: true,
      hover: 'n1',
      idle: true,
    },
    armedDownSameCoord: {
      sameCoordDownNoOp: true,
      hover: 'n3',
      idle: true,
    },
    coalescedChoiceCancel: {
      cancelledAfter: true,
      hover: 'c1',
      idle: true,
    },
    publishingSampleEdge: {
      nestedRan: true,
      nestedHoverAfterStep: 'n0',
      nestedIdleAfterStep: true,
      movedOk: true,
      undidOk: true,
      hoverAfterMove: 'n2',
      idleAfterMove: true,
    },
    asyncDownDragCarry: {
      idleAfterAsyncDragSync: false,
      hover: 'n2',
      idleAfter: true,
    },
    asyncReturnToBackground: {
      idleAfterAsyncBgSync: false,
      hover: null,
      idleAfter: true,
    },
    isHitCurrentReentrant: {
      hoverCall6: { mutated: true, hover: 'n3' },
      hoverCall7: { mutated: true, hover: 'n3' },
      clickMutated: [
        { mutated: true, selection: ['n2'] },
        { mutated: true, selection: ['n2'] },
        { mutated: true, selection: ['n2'] },
      ],
    },
    preventedPlacementMove: {
      dragPrevented: { before: 'n1', cancelled: true, hover: null, idle: true },
      choicePrevented: { before: 'n3', cancelled: true, hover: null, idle: true },
      choicePreventedOverride: {
        setHoverOnPrevented: true,
        cancelled: true,
        hover: 'n3',
        idle: true,
      },
    },
  });
});
