import { expect, test, type Page } from '@playwright/test';
import { checkErrors, drag, placementPage, point, slot, step } from './placement-fixture.js';
import { startFrames } from './runtime-fixture.js';

test.afterEach(checkErrors);

const a = { slot: slot(1, 1), pinned: false };
const b = { slot: slot(3, 1), pinned: false };
const pair = [
  { nodeId: 'n0', from: a, to: { ...b, pinned: true } },
  { nodeId: 'n1', from: b, to: a },
];
const original = { places: [a, b], changes: [], revision: 0, selections: 0 };
const swapped = {
  places: [{ ...b, pinned: true }, a],
  changes: ['swap'],
  revision: 1,
  selections: 0,
  preview: null,
};

async function snapshot(page: Page) {
  return page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const { changes, previews, selections } = window.placementLab;
    const editor = engine.placement!;
    return {
      places: [editor.get('n0'), editor.get('n1')],
      revision: editor.revision,
      changes: changes.map((c) => c.kind),
      preview: previews.at(-1),
      last: previews.at(-2),
      selections: selections.length,
    };
  });
}

async function begin(page: Page) {
  expect(await page.evaluate(() => window.runtimeLab.engine.placement!.begin('n0'))).toEqual({
    ok: true,
  });
}

async function markers(page: Page) {
  return page.evaluate(() => {
    const { engine, area } = window.runtimeLab;
    const { frameId } = engine.getStats();
    const left = engine.project(1.5, 1.5, 0, { x: 0, y: 0 });
    const right = engine.project(3.5, 1.5, 0, { x: 0, y: 0 });
    return [left, right].map((p, i) => {
      const other = i === 0 ? right : left;
      const scale = 7 / Math.hypot(p.x - other.x, p.y - other.y);
      const dx = (p.x - other.x) * scale;
      const dy = (p.y - other.y) * scale;
      const hit = engine.pickPresented(frameId, p.x, p.y);
      return {
        id: hit?.kind === 'node' ? hit.id : null,
        // Probe the expected arrow tip and the empty space behind it.
        tip: area(p.x + dx - 2, p.y + dy - 2, 4, 4),
        back: area(p.x - dx - 1, p.y - dy - 1, 2, 2),
      };
    });
  });
}

for (const mode of ['plan', 'isometric'] as const) {
  for (const adaptive of [false, true]) {
    test.describe(`swap in ${mode}, adaptive=${adaptive}`, () => {
      test.use({ deviceScaleFactor: adaptive ? 2 : 1 });
      test('keeps both hits under opposite arrows and exchanges them on the first frame', async ({
        page,
      }) => {
        await placementPage(page, { count: 4, mode, adaptive, swap: true });
        const from = await point(page, 1.5, 1.5, 1.64175);
        const to = await point(page, 3.5, 1.5, 0.36);
        const base = await markers(page);
        expect(base.map((v) => v.id)).toEqual(['n0', 'n1']);
        if (adaptive) {
          await begin(page);
          await page.mouse.move(to.x, to.y);
        } else {
          await drag(page, from, to);
        }
        expect(await snapshot(page)).toMatchObject({
          ...original,
          preview: { swap: pair, reason: null },
        });
        const held = await step(page);
        const shown = await markers(page);
        for (const [i, mark] of shown.entries()) {
          expect(mark.id).toBe(base[i]!.id);
          expect(mark.tip).not.toEqual(base[i]!.tip);
          expect(mark.back).toEqual(base[i]!.back);
        }
        expect(await snapshot(page)).toMatchObject({ ...original, preview: { swap: pair } });
        await page.mouse.move(to.x + 1, to.y);
        expect(await step(page)).toMatchObject({ idle: true, frameId: held.frameId });
        if (adaptive) {
          await page.mouse.down();
        }
        await page.mouse.up();
        expect(await snapshot(page)).toMatchObject(swapped);
        const first = await step(page);
        expect(first.frameId).toBe(held.frameId + 1);
        expect((await markers(page)).map((v) => v.id)).toEqual(['n1', 'n0']);
        expect(await step(page)).toMatchObject({ idle: true, frameId: first.frameId });
        expect(await snapshot(page)).toMatchObject(swapped);
      });
    });
  }
}

for (const hook of [
  'hasPointerCapture',
  'getBoundingClientRect',
  'releasePointerCapture',
] as const) {
  test(`only a pair drawn before pointerup can pass a nested frame in ${hook}`, async ({
    page,
  }) => {
    await placementPage(page, { count: 4, swap: true });
    const to = await point(page, 3.5, 1.5);
    for (const shown of [false, true]) {
      await begin(page);
      await page.mouse.move(to.x, to.y);
      if (shown) {
        await step(page);
      }
      await page.mouse.down();
      expect(await snapshot(page)).toMatchObject({ ...original, preview: { swap: pair } });
      const trace = await page.evaluateHandle((name) => {
        const { engine, canvas, step } = window.runtimeLab;
        const surface = canvas.parentElement!;
        const result = { calls: 0, before: engine.getStats().frameId, after: -1 };
        const original = surface[name].bind(surface);
        // Restore before stepping. The frame itself may measure the same surface.
        Object.defineProperty(surface, name, {
          configurable: true,
          value: (id: number) => {
            Reflect.deleteProperty(surface, name);
            result.calls++;
            result.after = step().frameId;
            return original(id);
          },
        });
        return result;
      }, hook);
      await page.mouse.up();
      const effect = await trace.jsonValue();
      await trace.dispose();
      expect(effect.calls).toBe(1);
      if (!shown) {
        expect(effect.after).toBeGreaterThan(effect.before);
      }
      await step(page);
      await step(page);
      expect(await snapshot(page)).toMatchObject(
        shown
          ? swapped
          : { ...original, preview: null, last: { reason: 'unavailable', swap: null } },
      );
    }
  });
}

test('honors cancellation while reading a choice event or releasing capture', async ({ page }) => {
  await placementPage(page, { count: 4, swap: true });
  const to = await point(page, 3.5, 1.5);
  for (const [type, hook] of [
    ['pointerdown', 'composedPath'],
    ['pointerdown', 'getBoundingClientRect'],
    ['pointerup', 'composedPath'],
    ['pointerup', 'releasePointerCapture'],
  ] as const) {
    await begin(page);
    await page.mouse.move(to.x, to.y);
    await step(page);
    expect(await snapshot(page)).toMatchObject({ ...original, preview: { swap: pair } });
    const trace = await page.evaluateHandle(
      ({ type, hook }) => {
        const surface = window.runtimeLab.canvas.parentElement!;
        const result = { cancelled: false };
        surface.addEventListener(
          type,
          (event) => {
            const owner = hook === 'composedPath' ? event : surface;
            const original =
              hook === 'composedPath'
                ? event.composedPath.bind(event)
                : surface[hook].bind(surface);
            Object.defineProperty(owner, hook, {
              configurable: true,
              value: (id: number) => {
                Reflect.deleteProperty(owner, hook);
                event.preventDefault();
                result.cancelled = event.defaultPrevented;
                const value = original(id);
                const { engine } = window.runtimeLab;
                if (hook === 'releasePointerCapture') {
                  engine.placement!.cancel();
                  engine.placement!.begin('n3');
                } else if (type === 'pointerup') {
                  engine.interaction.setHover('n3');
                }
                return value;
              },
            });
          },
          { capture: true, once: true },
        );
        return result;
      },
      { type, hook },
    );
    await page.mouse.click(to.x, to.y);
    await step(page);
    expect(await trace.jsonValue(), type + ' ' + hook).toEqual({ cancelled: true });
    await trace.dispose();
    if (hook === 'releasePointerCapture') {
      expect((await snapshot(page)).preview?.nodeId).toBe('n3');
      expect(await page.evaluate(() => window.runtimeLab.engine.placement!.cancel())).toBe(true);
    } else if (type === 'pointerup') {
      expect(await page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId)).toBe('n3');
    }
    expect(await snapshot(page), type + ' ' + hook).toMatchObject({ ...original, preview: null });
  }
});

test('keeps a new edit or hover started during cancel or blur capture release', async ({
  page,
}) => {
  await placementPage(page, { count: 4, swap: true });
  const to = await point(page, 3.5, 1.5);
  for (const [trigger, effect] of [
    ['pointercancel', 'begin'],
    ['pointercancel', 'hover'],
    ['blur', 'begin'],
  ] as const) {
    await begin(page);
    await page.mouse.move(to.x, to.y);
    await step(page);
    await page.mouse.down();
    await step(page);
    const ran = await page.evaluate(
      ({ trigger, effect }) => {
        const { canvas, engine } = window.runtimeLab;
        const surface = canvas.parentElement!;
        const release = surface.releasePointerCapture.bind(surface);
        let fired = false;
        surface.releasePointerCapture = (id: number) => {
          surface.releasePointerCapture = release;
          release(id);
          fired = true;
          if (effect === 'begin') {
            engine.placement!.cancel();
            engine.placement!.begin('n3');
          } else {
            engine.interaction.setHover('n3');
          }
        };
        try {
          if (trigger === 'blur') {
            surface.dispatchEvent(new FocusEvent('blur'));
          } else {
            surface.dispatchEvent(
              new PointerEvent('pointercancel', {
                bubbles: true,
                composed: true,
                pointerType: 'mouse',
                pointerId: 1,
                isPrimary: true,
              }),
            );
          }
          return fired;
        } finally {
          surface.releasePointerCapture = release;
        }
      },
      { trigger, effect },
    );
    expect(ran, trigger + ' ' + effect).toBe(true);
    await step(page);
    if (effect === 'begin') {
      expect((await snapshot(page)).preview?.nodeId, trigger).toBe('n3');
      expect(await page.evaluate(() => window.runtimeLab.engine.placement!.cancel())).toBe(true);
    } else {
      expect(
        await page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId),
        trigger,
      ).toBe('n3');
    }
    await page.mouse.up();
    await step(page);
    expect(await snapshot(page), trigger + ' ' + effect).toMatchObject({
      ...original,
      preview: null,
    });
  }
});

test('keeps a newer hover from releasePointerCapture when pointerup refuses a swap', async ({
  page,
}) => {
  await placementPage(page, { count: 4, swap: true });
  const from = await point(page, 1.5, 1.5);
  const to = await point(page, 3.5, 1.5);
  const other = await point(page, 5.5, 1.5);
  for (const kind of ['move', 'button', 'leave', 'setHover'] as const) {
    await page.evaluate(() => {
      window.placementLab.allowed = true;
    });
    await drag(page, from, to);
    await step(page);
    expect(await snapshot(page)).toMatchObject({ ...original, preview: { swap: pair } });
    const trace = await page.evaluateHandle(
      ({ kind, other }) => {
        const { canvas, engine } = window.runtimeLab;
        const surface = canvas.parentElement!;
        const result = { fired: false };
        window.placementLab.allowed = false;
        const release = surface.releasePointerCapture.bind(surface);
        surface.releasePointerCapture = (id: number) => {
          surface.releasePointerCapture = release;
          release(id);
          result.fired = true;
          if (kind === 'setHover') {
            engine.interaction.setHover('n3');
          } else if (kind === 'leave') {
            surface.dispatchEvent(
              new PointerEvent('pointerleave', {
                bubbles: false,
                pointerType: 'mouse',
                pointerId: 1,
                isPrimary: true,
              }),
            );
          } else {
            const event = new PointerEvent('pointermove', {
              bubbles: true,
              composed: true,
              cancelable: true,
              pointerType: 'mouse',
              pointerId: 1,
              isPrimary: true,
              clientX: other.x,
              clientY: other.y,
              buttons: 0,
            });
            if (kind === 'button') {
              const control = document.createElement('button');
              surface.append(control);
              control.dispatchEvent(event);
              control.remove();
            } else {
              surface.dispatchEvent(event);
            }
          }
        };
        return result;
      },
      { kind, other },
    );
    await page.mouse.up();
    expect(await trace.jsonValue(), kind).toEqual({ fired: true });
    await trace.dispose();
    await step(page);
    await step(page);
    const hovered = await page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId);
    expect(hovered, kind).toBe(kind === 'move' ? 'n2' : kind === 'setHover' ? 'n3' : null);
    expect(await snapshot(page), kind).toMatchObject({ ...original, preview: null });
  }
  // Host setHover during window-phase hasPointerCapture on refused pointerup, pointercancel,
  // or lost/intact pending capture (including window capture registered before pointerdown)
  // must survive surface completion and the next frame.
  for (const type of [
    'pointerup',
    'pointercancel',
    'lostUp',
    'lostMove',
    'lostMoveCapture',
    'intactMoveCapture',
  ] as const) {
    await page.evaluate(() => {
      window.placementLab.allowed = true;
    });
    await begin(page);
    await page.mouse.move(to.x, to.y);
    await step(page);
    const lostPending = type === 'lostUp' || type === 'lostMove' || type === 'lostMoveCapture';
    const captureMove = type === 'lostMoveCapture' || type === 'intactMoveCapture';
    const captureTrace = captureMove
      ? await page.evaluateHandle(() => {
          const { engine } = window.runtimeLab;
          const result = { fired: false };
          window.addEventListener(
            'pointermove',
            () => {
              result.fired = true;
              engine.interaction.setHover('n3');
            },
            { capture: true, once: true },
          );
          return result;
        })
      : null;
    if (lostPending) {
      await page.evaluate(() => {
        const { host, canvas } = window.runtimeLab;
        host.addEventListener(
          'pointerdown',
          (event) => {
            event.stopPropagation();
            canvas.parentElement!.releasePointerCapture(event.pointerId);
          },
          { once: true },
        );
      });
    }
    await page.mouse.down();
    const trace =
      captureTrace ??
      (await page.evaluateHandle((type) => {
        const { canvas, engine } = window.runtimeLab;
        const surface = canvas.parentElement!;
        const result = { fired: false };
        if (type === 'pointerup' || type === 'pointercancel') {
          window.placementLab.allowed = false;
        }
        const has = surface.hasPointerCapture.bind(surface);
        surface.hasPointerCapture = (id: number) => {
          surface.hasPointerCapture = has;
          result.fired = true;
          engine.interaction.setHover('n3');
          return has(id);
        };
        if (type === 'pointercancel') {
          surface.dispatchEvent(
            new PointerEvent('pointercancel', {
              bubbles: true,
              composed: true,
              pointerType: 'mouse',
              pointerId: 1,
              isPrimary: true,
            }),
          );
        }
        return result;
      }, type));
    if (type === 'lostMove' || captureMove) {
      await page.mouse.move(to.x + 1, to.y);
    } else if (type !== 'pointercancel') {
      await page.mouse.up();
    }
    expect(await trace.jsonValue(), type).toEqual({ fired: true });
    await trace.dispose();
    await step(page);
    expect(await page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId), type).toBe(
      'n3',
    );
    if (type === 'intactMoveCapture') {
      expect(await page.evaluate(() => window.runtimeLab.engine.placement!.cancel())).toBe(true);
    }
    if (type === 'pointercancel' || type === 'lostMove' || captureMove) {
      await page.mouse.up();
    }
  }
});

test('resolves actual release point after accepted swap when releasePointerCapture sets hover', async ({
  page,
}) => {
  await placementPage(page, { mode: 'isometric', count: 4, swap: true });
  const from = await point(page, 3.5, 1.5, 0.5);
  const lastMove = await point(page, 1.5, 1.5, 1.45);
  const releaseAt = await point(page, 1.5, 1.5, 0.5);
  // Both points hit taller n0 before the swap; after swapping with shorter n1,
  // lastMove misses above n1 while releaseAt lands on n1.
  const prePick = await page.evaluate(
    ({ lastMove, releaseAt }) => {
      const { engine, canvas } = window.runtimeLab;
      const rect = canvas.getBoundingClientRect();
      const pick = (p: { x: number; y: number }) => {
        const hit = engine.pickPresented(
          engine.getStats().frameId,
          ((p.x - rect.left) * canvas.clientWidth) / rect.width,
          ((p.y - rect.top) * canvas.clientHeight) / rect.height,
        );
        return hit && 'id' in hit ? hit.id : null;
      };
      return { lastMove: pick(lastMove), releaseAt: pick(releaseAt) };
    },
    { lastMove, releaseAt },
  );
  expect(prePick).toEqual({ lastMove: 'n0', releaseAt: 'n0' });
  await drag(page, from, lastMove);
  await step(page);
  const trace = await page.evaluateHandle(() => {
    const { canvas, engine } = window.runtimeLab;
    const surface = canvas.parentElement!;
    const result = { fired: false };
    const release = surface.releasePointerCapture.bind(surface);
    surface.releasePointerCapture = (id: number) => {
      surface.releasePointerCapture = release;
      release(id);
      result.fired = true;
      engine.interaction.setHover('n3');
    };
    return result;
  });
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: releaseAt.x,
      y: releaseAt.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  } finally {
    await cdp.detach();
  }
  expect(await trace.jsonValue()).toEqual({ fired: true });
  await trace.dispose();
  expect((await snapshot(page)).revision).toBe(1);
  await step(page);
  const postPick = await page.evaluate(
    ({ lastMove, releaseAt }) => {
      const { engine, canvas } = window.runtimeLab;
      const rect = canvas.getBoundingClientRect();
      const pick = (p: { x: number; y: number }) => {
        const hit = engine.pickPresented(
          engine.getStats().frameId,
          ((p.x - rect.left) * canvas.clientWidth) / rect.width,
          ((p.y - rect.top) * canvas.clientHeight) / rect.height,
        );
        return hit && 'id' in hit ? hit.id : null;
      };
      return {
        lastMove: pick(lastMove),
        releaseAt: pick(releaseAt),
        hovered: engine.interaction.hoveredId,
      };
    },
    { lastMove, releaseAt },
  );
  expect(postPick).toEqual({ lastMove: null, releaseAt: 'n1', hovered: 'n1' });
});

test('cancels a choice when a capture-phase move never reaches the surface', async ({ page }) => {
  for (const afterFirst of [false, true]) {
    await placementPage(page, { count: 4, swap: true });
    const edge = await point(page, 3, 1.5);
    const to = { ...edge, x: edge.x + 1 };
    const outside = { ...edge, x: edge.x - 1 };
    for (const mode of [
      'stopPropagation',
      'nestedStopped',
      'nestedUp',
      'armedStop',
      'control',
    ] as const) {
      await begin(page);
      await page.mouse.move(to.x, to.y);
      await step(page);
      expect(await snapshot(page)).toMatchObject({ ...original, preview: { swap: pair } });
      if (mode === 'armedStop') {
        const armedTrace = await page.evaluateHandle(() => {
          const result = { seen: false };
          document.body.addEventListener(
            'pointermove',
            (event) => {
              result.seen = true;
              event.stopPropagation();
            },
            { capture: true, once: true },
          );
          return result;
        });
        await page.mouse.move(outside.x, to.y);
        expect(await armedTrace.jsonValue(), `${mode} afterFirst=${afterFirst}`).toEqual({
          seen: true,
        });
        await armedTrace.dispose();
        await page.mouse.move(to.x, to.y);
        await page.mouse.down();
        await page.mouse.up();
        await step(page);
        expect(await snapshot(page), `${mode} afterFirst=${afterFirst}`).toMatchObject({
          ...original,
          preview: null,
        });
        continue;
      }
      await page.mouse.down();
      if (afterFirst) {
        await page.mouse.move(to.x + 1, to.y);
      }
      const trace = await page.evaluateHandle(
        ({ mode, to, outside }) => {
          const result = { seen: mode === 'control' };
          if (mode === 'control') {
            return result;
          }
          const surface = window.runtimeLab.canvas.parentElement!;
          const onMove = (event: PointerEvent) => {
            result.seen = true;
            if (mode === 'stopPropagation') {
              event.stopPropagation();
            } else if (mode === 'nestedStopped') {
              document.body.addEventListener('pointermove', (nested) => nested.stopPropagation(), {
                capture: true,
                once: true,
              });
              surface.dispatchEvent(
                new PointerEvent('pointermove', {
                  bubbles: true,
                  composed: true,
                  cancelable: true,
                  pointerType: 'mouse',
                  pointerId: event.pointerId,
                  isPrimary: true,
                  clientX: outside.x,
                  clientY: outside.y,
                  buttons: 1,
                }),
              );
            } else {
              surface.dispatchEvent(
                new PointerEvent('pointerup', {
                  bubbles: true,
                  composed: true,
                  cancelable: true,
                  pointerType: 'mouse',
                  pointerId: event.pointerId,
                  isPrimary: true,
                  clientX: to.x,
                  clientY: to.y,
                  button: 0,
                  buttons: 0,
                }),
              );
            }
          };
          document.body.addEventListener('pointermove', onMove, { capture: true, once: true });
          return result;
        },
        { mode, to, outside },
      );
      await page.mouse.move(
        mode === 'control' || mode === 'nestedStopped' ? to.x + 2 : outside.x,
        to.y,
      );
      expect(await trace.jsonValue(), `${mode} afterFirst=${afterFirst}`).toEqual({ seen: true });
      await trace.dispose();
      await page.mouse.move(to.x, to.y);
      await page.mouse.up();
      await step(page);
      expect(await snapshot(page), `${mode} afterFirst=${afterFirst}`).toMatchObject(
        mode === 'control' ? swapped : { ...original, preview: null },
      );
    }
  }
});

test('rejects a swap when a stopped pointermove arrives during pointerup', async ({ page }) => {
  await placementPage(page, { count: 4, swap: true });
  const from = await point(page, 1.5, 1.5);
  const to = await point(page, 3.5, 1.5);
  const outside = await point(page, 5.5, 1.5);
  for (const gesture of ['drag', 'choice'] as const) {
    for (const hook of ['rect', 'releaseCapture'] as const) {
      if (gesture === 'drag') {
        await drag(page, from, to);
      } else {
        await begin(page);
        await page.mouse.move(to.x, to.y);
      }
      await step(page);
      expect(await snapshot(page)).toMatchObject({ ...original, preview: { swap: pair } });
      if (gesture === 'choice') {
        await page.mouse.down();
      }
      const trace = await page.evaluateHandle(
        ({ outside, hook }) => {
          const surface = window.runtimeLab.canvas.parentElement!;
          const result = { stopped: false };
          const stopMove = (event: PointerEvent) => {
            result.stopped = true;
            event.stopPropagation();
          };
          const dispatchNested = () => {
            document.body.addEventListener('pointermove', stopMove, {
              capture: true,
              once: true,
            });
            surface.dispatchEvent(
              new PointerEvent('pointermove', {
                bubbles: true,
                composed: true,
                cancelable: true,
                pointerType: 'mouse',
                pointerId: 1,
                isPrimary: true,
                clientX: outside.x,
                clientY: outside.y,
                buttons: 1,
              }),
            );
          };
          if (hook === 'rect') {
            const origRect = surface.getBoundingClientRect.bind(surface);
            surface.addEventListener(
              'pointerup',
              () => {
                surface.getBoundingClientRect = () => {
                  surface.getBoundingClientRect = origRect;
                  dispatchNested();
                  return origRect();
                };
              },
              { capture: true, once: true },
            );
          } else {
            const origRelease = surface.releasePointerCapture.bind(surface);
            surface.releasePointerCapture = (id: number) => {
              surface.releasePointerCapture = origRelease;
              origRelease(id);
              dispatchNested();
            };
          }
          return result;
        },
        { outside, hook },
      );
      await page.mouse.up();
      expect(await trace.jsonValue(), `${gesture}/${hook}`).toEqual({ stopped: true });
      await trace.dispose();
      await step(page);
      expect(await snapshot(page), `${gesture}/${hook}`).toMatchObject({
        ...original,
        preview: null,
      });
    }
  }
});

for (const scenario of [
  'drag',
  'armed',
  'choice',
  'host hover',
  'view hover',
  'consumed',
  'consumed path',
] as const) {
  test(`processes intermediate samples in one pointermove before release (${scenario})`, async ({
    page,
  }) => {
    await placementPage(page, { count: 4, swap: true });
    const from = await point(page, 1.5, 1.5);
    const edge = await point(page, 3, 1.5);
    const to = { ...edge, x: edge.x + 1 };
    // A two-pixel trip across the silhouette must cancel a pressed
    // choice even though it never crosses the drag threshold.
    for (const [via, accept] of [
      [await point(page, 5.5, 1.5), false],
      [{ ...edge, x: edge.x - 1 }, false],
      [{ ...edge, x: edge.x + 2 }, true],
    ] as const) {
      if (scenario === 'drag') {
        await drag(page, from, to);
      } else {
        await begin(page);
        await page.mouse.move(to.x, to.y);
      }
      await step(page);
      expect(await snapshot(page)).toMatchObject({ ...original, preview: { swap: pair } });
      if (scenario === 'choice') {
        await page.mouse.down();
      }
      const held = scenario === 'drag' || scenario === 'choice';
      const hover = await page.evaluate(
        ({ to, via, held, scenario }) => {
          const { canvas, engine, gl } = window.runtimeLab;
          const sample = ({ x, y }: typeof to) =>
            new PointerEvent('pointermove', {
              clientX: x,
              clientY: y,
              bubbles: true,
              composed: true,
              cancelable: true,
              pointerType: 'mouse',
              isPrimary: true,
              pointerId: 1,
              buttons: held ? 1 : 0,
            });
          const event = sample(to);
          if (scenario === 'consumed path') {
            const path = event.composedPath.bind(event);
            event.composedPath = () => {
              event.preventDefault();
              return path();
            };
          }
          Object.defineProperty(event, 'getCoalescedEvents', {
            value() {
              // An explicit highlight may supersede native hover without
              // removing any samples from the trip through the scene.
              if (scenario === 'consumed') {
                event.preventDefault();
              } else if (scenario === 'host hover') {
                engine.interaction.setHover('n2');
              } else if (scenario === 'view hover') {
                const lost = gl.isContextLost.bind(gl);
                Object.defineProperty(gl, 'isContextLost', {
                  configurable: true,
                  value() {
                    Reflect.deleteProperty(gl, 'isContextLost');
                    engine.interaction.setHover('n2');
                    return lost();
                  },
                });
              }
              return [sample(via), sample(to)];
            },
          });
          canvas.parentElement!.dispatchEvent(event);
          return engine.interaction.hoveredId;
        },
        { to, via, held, scenario },
      );
      if (scenario === 'host hover' || scenario === 'view hover') {
        expect(hover).toBe('n2');
      } else if (scenario.startsWith('consumed')) {
        expect(hover).toBeNull();
      }
      if (!held) {
        await page.mouse.down();
      }
      await page.mouse.up();
      await step(page);
      expect(await snapshot(page), JSON.stringify(via)).toMatchObject(
        accept && !scenario.startsWith('consumed') ? swapped : { ...original, preview: null },
      );
    }
  });
}

for (const [mode, phases] of [
  ['press', ['capture']],
  ['drag', ['samples', 'rect']],
  ['choice', ['samples', 'rect']],
  ['consumed drag', ['consume']],
  ['consumed press', ['sync']],
] as const) {
  test(`respects an explicit hover while reading captured movement in ${mode}`, async ({
    page,
  }) => {
    const tap = mode.endsWith('press');
    await placementPage(page, { count: 4, swap: true, controlledHover: mode === 'consumed press' });
    const from = await point(page, 1.5, 1.5);
    const to = tap ? from : await point(page, 3.5, 1.5);
    if (mode === 'choice') {
      await begin(page);
      await page.mouse.move(to.x, to.y);
      await step(page);
      await page.mouse.down();
    } else {
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      if (!tap) {
        await page.mouse.move(to.x, to.y);
        await step(page);
      }
    }
    for (const [i, phase] of phases.entries()) {
      await page.evaluate((phase) => {
        const { canvas, engine } = window.runtimeLab;
        const surface = canvas.parentElement!;
        if (phase !== 'sync') {
          engine.interaction.setHover('n1');
        }
        window.placementLab.hovers.length = 0;
        if (phase === 'rect' || phase === 'capture') {
          const key = phase === 'rect' ? 'getBoundingClientRect' : 'hasPointerCapture';
          const original = surface[key].bind(surface);
          Object.defineProperty(surface, key, {
            configurable: true,
            value: (id: number) => {
              Reflect.deleteProperty(surface, key);
              engine.interaction.setHover('n3');
              return original(id);
            },
          });
        } else {
          surface.addEventListener(
            'pointermove',
            (event) => {
              Object.defineProperty(event, 'getCoalescedEvents', {
                value: () => {
                  if (phase === 'consume' || phase === 'sync') {
                    event.preventDefault();
                  }
                  if (phase === 'sync') {
                    engine.interaction.sync({ hover: 'n3' });
                  } else {
                    engine.interaction.setHover('n3');
                  }
                  return [event];
                },
              });
            },
            { capture: true, once: true },
          );
        }
      }, phase);
      await page.mouse.move(to.x + 1 + i, to.y);
      await step(page);
      await step(page);
      const result = await page.evaluate(() => ({
        id: window.runtimeLab.engine.interaction.hoveredId,
        events: window.placementLab.hovers.map((e) => e.next?.id ?? null),
      }));
      // A late sync for a pending proposal rechecks the latest position.
      // A consumed move leaves no position to propose.
      expect(result, phase).toEqual({ id: 'n3', events: [phase === 'sync' ? null : 'n3'] });
    }
    await page.mouse.up();
    await step(page);
    const expected = tap
      ? { ...original, selections: 1 }
      : mode === 'consumed drag'
        ? original
        : swapped;
    expect(await snapshot(page)).toMatchObject(expected);
  });
}

test('cancels a shown swap if dispatch reenters an unfinished pointermove', async ({ page }) => {
  await placementPage(page, { count: 4, swap: true });
  const from = await point(page, 1.5, 1.5);
  const to = await point(page, 3.5, 1.5);
  const via = await point(page, 5.5, 1.5);
  for (const phase of [
    'capture',
    'samples',
    'hit',
    'coalesced',
    'move',
    'press',
    'repeat',
    'hover',
    'prevented drag',
    'prevented hover',
    'button drag',
    'button hover',
  ] as const) {
    const button = phase.startsWith('button');
    const prevented = phase.startsWith('prevented');
    const repeat = phase === 'repeat' || phase === 'hover' || prevented || button;
    const held = phase !== 'press' && !phase.endsWith('hover');
    if (phase === 'capture') {
      await begin(page);
      await page.mouse.move(to.x, to.y);
      await step(page);
      await page.mouse.down();
    } else if (held) {
      await drag(page, from, to);
    } else {
      await begin(page);
      await page.mouse.move(to.x, to.y);
    }
    await step(page);
    expect(await snapshot(page)).toMatchObject({ ...original, preview: { swap: pair } });
    const invoked = await page.evaluate(
      ({ phase, to, via, held, repeat, prevented, button }) => {
        const target = window.runtimeLab.canvas.parentElement!;
        const pointer = (type: string, p: typeof to, buttons: number) =>
          new PointerEvent(type, {
            bubbles: true,
            composed: true,
            cancelable: true,
            pointerType: 'mouse',
            pointerId: 1,
            isPrimary: true,
            clientX: p.x,
            clientY: p.y,
            buttons,
            button: 0,
          });
        const move = (p: typeof to) => pointer('pointermove', p, held ? 1 : 0);
        let ran = false;
        function interrupt() {
          if (ran) {
            return;
          }
          ran = true;
          if (phase === 'move' || repeat) {
            const event = move(repeat ? via : to);
            if (prevented) {
              event.preventDefault();
            }
            if (button) {
              const control = document.createElement('button');
              target.append(control);
              control.dispatchEvent(event);
              control.remove();
            } else {
              target.dispatchEvent(event);
            }
          } else {
            if (!held) {
              target.dispatchEvent(pointer('pointerdown', to, 1));
            }
            target.dispatchEvent(pointer('pointerup', to, 0));
          }
        }
        const capture = target.hasPointerCapture.bind(target);
        const hit = document.elementFromPoint.bind(document);
        if (phase === 'capture') {
          target.hasPointerCapture = (id) => {
            interrupt();
            return capture(id);
          };
        } else if (phase === 'hit' || phase === 'coalesced' || phase === 'move') {
          document.elementFromPoint = (x, y) => {
            if (Math.abs(x - via.x) < 1 && Math.abs(y - via.y) < 1) {
              interrupt();
            }
            return hit(x, y);
          };
        }
        try {
          const event = move(phase === 'hit' ? via : to);
          Object.defineProperty(event, 'getCoalescedEvents', {
            value: () => {
              if (phase === 'samples' || phase === 'press' || repeat) {
                interrupt();
              }
              return phase === 'hit' ? [] : [move(via), move(to)];
            },
          });
          target.dispatchEvent(event);
          return ran;
        } finally {
          document.elementFromPoint = hit;
          target.hasPointerCapture = capture;
        }
      },
      { phase, via, to, held, repeat, prevented, button },
    );
    expect(invoked, phase).toBe(true);
    if (repeat) {
      // Preserve the nested move or its rejection until the next event.
      await step(page);
      const hover = await page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId);
      expect(hover, phase).toBe(prevented || button ? null : 'n2');
    }
    if (held) {
      await page.mouse.up();
    }
    await step(page);
    expect(await snapshot(page), phase).toMatchObject({ ...original, preview: null });
  }
});

test('rejects a covered arrow even when both nodes and the release pixel stay exposed', async ({
  page,
}) => {
  await placementPage(page, { count: 4, swap: true });
  const from = await point(page, 1.5, 1.5);
  const to = await point(page, 3.5, 1.5);
  for (const [phase, x] of [
    ['release', from.x - 7],
    ['child', from.x - 7],
    ['clipped', from.x - 7],
    ['release', to.x + 7],
    ['frame', to.x + 7],
    ['clear', to.x + 100],
  ] as const) {
    await drag(page, from, to);
    await step(page);
    expect(await snapshot(page)).toMatchObject({ ...original, preview: { swap: pair } });
    if (phase === 'clipped') {
      await page.evaluate(
        (cut) => {
          window.runtimeLab.canvas.style.clipPath = `inset(0 0 0 ${cut}px)`;
        },
        Math.ceil(from.x + 24),
      );
      await page.mouse.up();
      await step(page);
      expect(await snapshot(page), phase).toMatchObject({
        ...original,
        preview: null,
        last: { swap: null },
      });
      await page.evaluate(() => {
        window.runtimeLab.canvas.style.clipPath = '';
      });
      continue;
    }
    const cover = await page.evaluateHandle(
      ({ x, y, phase }) => {
        const control = document.createElement('div');
        Object.assign(control.style, {
          position: 'fixed',
          left: x - (phase === 'child' ? 12 : 2) + 'px',
          top: y - (phase === 'child' ? 12 : 2) + 'px',
          width: phase === 'child' ? '24px' : '4px',
          height: phase === 'child' ? '24px' : '4px',
          background: 'white',
          zIndex: '99',
        });
        (phase === 'child' ? window.runtimeLab.canvas.parentElement! : document.body).append(
          control,
        );
        return control;
      },
      { x, y: to.y, phase },
    );
    if (phase !== 'release' && phase !== 'child') {
      // Remove the cover and release at the first context check after the
      // new frame becomes observable. Only the arrows in that frame count.
      const outcome = await cover.evaluate((node, to) => {
        const { engine, canvas, gl, step } = window.runtimeLab;
        const { frameId, submittedInstances } = engine.getStats();
        const lost = gl.isContextLost.bind(gl);
        let removed: number | undefined;
        let restart: ReturnType<NonNullable<typeof engine.placement>['begin']> | undefined;
        engine.setDebug({});
        gl.isContextLost = () => {
          const stats = engine.getStats();
          if (stats.frameId !== frameId && removed === undefined) {
            removed = submittedInstances - stats.submittedInstances;
            node.remove();
            canvas.parentElement!.dispatchEvent(
              new PointerEvent('pointerup', {
                bubbles: true,
                composed: true,
                pointerType: 'mouse',
                pointerId: 1,
                isPrimary: true,
                clientX: to.x,
                clientY: to.y,
              }),
            );
            if (removed > 0) {
              restart = engine.placement!.begin('n3');
              engine.placement!.cancel();
            }
          }
          return lost();
        };
        try {
          step();
          return { removed, restart };
        } finally {
          Reflect.deleteProperty(gl, 'isContextLost');
        }
      }, to);
      expect(outcome.removed, phase).toBe(phase === 'clear' ? 0 : 16);
      if (phase === 'frame') {
        expect(outcome.restart, phase).toEqual({ ok: true });
      }
    }
    await page.mouse.up();
    await step(page);
    expect(await snapshot(page), phase).toMatchObject(
      phase === 'clear' ? swapped : { ...original, preview: null, last: { swap: null } },
    );
    await cover.evaluate((node) => node.remove());
    await cover.dispose();
  }
});

test('refuses to swap when an upload interrupts the preview before drawing', async ({ page }) => {
  await placementPage(page, { count: 4, swap: true });
  const from = await point(page, 1.5, 1.5);
  const to = await point(page, 3.5, 1.5);
  await drag(page, from, to);
  const interrupted = await page.evaluate(() => {
    const { engine, gl, step } = window.runtimeLab;
    const before = engine.getStats().frameId;
    const create = gl.createBuffer.bind(gl);
    let ran = false;
    gl.createBuffer = () => {
      gl.createBuffer = create;
      ran = true;
      engine.setTheme('light');
      return create();
    };
    return step().frameId === before && ran;
  });
  expect(interrupted).toBe(true);
  expect(await snapshot(page)).toMatchObject({ ...original, preview: { swap: pair } });
  await page.mouse.up();
  await step(page);
  expect(await snapshot(page)).toMatchObject({
    ...original,
    preview: null,
    last: { swap: null, reason: 'unavailable' },
  });
});

test('rejects the whole pair one segment below its cost and draws both at the limit', async ({
  page,
}) => {
  await placementPage(page, { count: 4, adaptive: true, swap: true });
  const base = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    engine.flyTo({ centerU: 3.5, centerV: 2.5, zoom: 6 }, 0);
    return step().submittedInstances;
  });
  const from = await point(page, 1.5, 1.5);
  const to = await point(page, 3.5, 1.5);
  for (const extra of [15, 16]) {
    await page.evaluate((maxInstances) => {
      const { engine, step } = window.runtimeLab;
      const { scene, options } = window.placementLab;
      engine.setScene(scene, { lod: { maxInstances }, placement: options });
      step();
    }, base + extra);
    await drag(page, from, to);
    const frame = await step(page);
    if (extra === 16) {
      // The tips face away from one another. The gap between each pair
      // of arms must stay lighter than its tip at this small scale.
      const contrast = await page.evaluate(() => {
        const { engine, pixel } = window.runtimeLab;
        return [1.5, 3.5].map((u, i) => {
          const { x, y } = engine.project(u, 1.5, 0, { x: 0, y: 0 });
          const sign = i ? 1 : -1;
          return pixel(x - sign * 1.5, y)[1]! - pixel(x + sign * 0.5, y)[1]!;
        });
      });
      expect(Math.min(...contrast)).toBeGreaterThan(70);
    }
    expect(frame.submittedInstances).toBeLessThanOrEqual(base + extra);
    expect(await snapshot(page)).toMatchObject({
      ...original,
      preview: extra === 15 ? { swap: null, reason: 'unavailable' } : { swap: pair, reason: null },
    });
    await page.mouse.up();
    await step(page);
    expect(await snapshot(page)).toMatchObject(
      extra === 15 ? { ...original, preview: null } : swapped,
    );
  }
});

for (const [dpr, transform, zoom, allowed] of [
  [0.1, 'none', 5, false],
  [1, 'scale(0.1)', 5, false],
  [1, 'scale(1, 0.1)', 5, false],
  [0.5, 'scale(0.5)', 32, false],
  [1, 'scale(0.5)', 32, true],
] as const) {
  test.describe(`surface at DPR ${dpr} with ${transform}`, () => {
    test.use({ deviceScaleFactor: dpr });
    test('requires enough resolution for both directions', async ({ page }) => {
      await placementPage(page, { count: 4, swap: true });
      await page.evaluate(
        ({ transform, zoom }) => {
          const { engine, host, step } = window.runtimeLab;
          engine.flyTo({ centerU: 2.5, centerV: 0.5, zoom }, 0);
          step();
          Object.assign(host.style, { transform, transformOrigin: '0 0' });
        },
        { transform, zoom },
      );
      await drag(page, await point(page, 1.5, 1.5), await point(page, 3.5, 1.5));
      await step(page);
      expect(await snapshot(page)).toMatchObject({
        ...original,
        preview: {
          target: b.slot,
          reason: allowed ? null : 'unavailable',
          swap: allowed ? pair : null,
        },
      });
      await page.mouse.up();
      await step(page);
      expect(await snapshot(page)).toMatchObject(
        allowed ? swapped : { ...original, preview: null },
      );
    });
  });
}

for (const [dpr, allowed] of [
  [0.75, false],
  [1, true],
] as const) {
  test.describe(`preview gap on source at DPR ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });
    test('blocks drag start through a CSS gap that closes in the drawing buffer', async ({
      page,
    }) => {
      await placementPage(page, { count: 4, swap: true });
      const center = await point(page, 1.5, 1.5);
      const to = await point(page, 3.5, 1.5);
      const gap = await page.evaluate((center) => {
        const { engine, canvas, step } = window.runtimeLab;
        const rect = canvas.getBoundingClientRect();
        const localX = Math.floor(center.x - rect.left);
        const gapX = localX - ((localX - 2 + 4) % 4);
        const gapY = Math.floor(center.y - rect.top);
        const specimenId = engine.specimens[0]!.id;
        engine.setPreviews([
          {
            key: 'left',
            specimenId,
            mode: 'plan',
            rectCss: { x: gapX - 4, y: gapY - 2, width: 4, height: 4 },
          },
          {
            key: 'right',
            specimenId,
            mode: 'plan',
            rectCss: { x: gapX + 1, y: gapY - 2, width: 4, height: 4 },
          },
        ]);
        step();
        return { x: rect.left + gapX, y: rect.top + gapY };
      }, center);
      await page.mouse.move(gap.x, gap.y);
      await page.mouse.down();
      if (!allowed) {
        // Verify start() itself rejected the occluded press rather than cancelling later in drag.
        expect(await page.evaluate(() => window.runtimeLab.engine.placement!.cancel())).toBe(false);
      }
      await page.mouse.move(to.x, to.y);
      await step(page);
      await page.mouse.up();
      await step(page);
      expect(await snapshot(page)).toMatchObject(
        allowed ? swapped : { ...original, preview: undefined },
      );
    });
  });
}

test('rechecks arrow size when a CSS transform keeps the release point fixed', async ({ page }) => {
  await placementPage(page, { count: 4, swap: true });
  const to = await point(page, 3.5, 1.5);
  await drag(page, await point(page, 1.5, 1.5), to);
  await step(page);
  expect((await snapshot(page)).preview?.swap).toEqual(pair);
  await page.evaluate(({ x, y }) => {
    Object.assign(window.runtimeLab.host.style, {
      transformOrigin: `${x}px ${y}px`,
      transform: 'scale(0.125)',
    });
  }, to);
  expect(await point(page, 3.5, 1.5)).toEqual(to);
  await page.mouse.up();
  await step(page);
  expect(await snapshot(page)).toMatchObject({ ...original, preview: null });
});

for (const theme of ['dark', 'light'] as const) {
  test('keeps both directions legible on uncovered ground in ' + theme, async ({ page }, info) => {
    await placementPage(page, { count: 4, mode: 'isometric', swap: true });
    await page.evaluate((theme) => {
      const { engine, api, layout, step } = window.runtimeLab;
      const pack = structuredClone(api.Prisms);
      for (const stage of pack.assemblies[0]!.variants[0]!.stages) {
        Object.assign(stage, {
          boxes: [{ min: [0, 0, 0], max: [0.1, 0.1, 1], material: 'structure' }],
        });
      }
      const graph = layout.layoutGraph({
        containers: [{ id: 'root', parentId: null }],
        nodes: ['n0', 'n1', 'n2', 'n3'].map((id) => ({
          id,
          containerId: 'root',
          heightEnvelope: 1,
        })),
        edges: [],
        landmarks: [],
      });
      engine.setScene(null);
      engine.setWorldPack(pack);
      engine.setTheme(theme);
      engine.setScene(layout.packScene(graph), { placement: window.placementLab.options });
      engine.flyTo({ centerU: 2.5, centerV: 1.5, zoom: 100 }, 0);
      step();
    }, theme);
    const before = await markers(page);
    await drag(page, await point(page, 1.05, 1.05, 0.99), await point(page, 3.05, 1.05, 0.99));
    await step(page);
    expect((await snapshot(page)).preview?.swap).toEqual(pair);
    for (const [i, mark] of (await markers(page)).entries()) {
      expect(mark.tip).not.toEqual(before[i]!.tip);
      expect(mark.back).toEqual(before[i]!.back);
    }
    const contrasts = await page.evaluate(() => {
      const { engine, area } = window.runtimeLab;
      return [1.5, 3.5].map((u) => {
        const { x, y } = engine.project(u, 1.5, 0, { x: 0, y: 0 });
        const green = area(x - 10, y - 10, 20, 20).filter((_, i) => i % 4 === 1);
        return Math.max(...green) - Math.min(...green);
      });
    });
    expect(Math.min(...contrasts)).toBeGreaterThan(150);
    await page.screenshot({ path: info.outputPath('offset-' + theme + '.png') });
    await page.mouse.up();
    expect(await snapshot(page)).toMatchObject(swapped);
  });
}

test('keeps an exchange unavailable when the arrow strokes would be subpixel', async ({ page }) => {
  await placementPage(page, { count: 4, swap: true });
  await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    engine.flyTo({ centerU: 3.5, centerV: 2.5, zoom: 4 }, 0);
    step();
  });
  await drag(page, await point(page, 1.5, 1.5), await point(page, 3.5, 1.5));
  await step(page);
  expect(await snapshot(page)).toMatchObject({
    ...original,
    preview: { reason: 'unavailable', swap: null },
  });
  await page.mouse.up();
  await step(page);
  expect(await snapshot(page)).toMatchObject({ ...original, preview: null });
});

test('does not inherit a shown pair in a nested up or a new contact reusing the pointer ID', async ({
  page,
}) => {
  await placementPage(page, { count: 4, swap: true });
  const from = await point(page, 1.5, 1.5);
  const to = await point(page, 3.5, 1.5);
  const free = await point(page, 3.5, 3.5);
  for (const via of [null, free]) {
    await drag(page, from, to);
    await step(page);
    const nested = await page.evaluateHandle((via) => {
      const { canvas, engine } = window.runtimeLab;
      const result = { ran: false, active: true };
      window.addEventListener(
        'pointerup',
        (event) => {
          const dispatch = (type: string, buttons: number) =>
            canvas.parentElement!.dispatchEvent(
              new PointerEvent(type, {
                pointerId: event.pointerId,
                pointerType: 'mouse',
                isPrimary: true,
                bubbles: true,
                clientX: via?.x ?? event.clientX,
                clientY: via?.y ?? event.clientY,
                button: 0,
                buttons,
              }),
            );
          if (via) {
            dispatch('pointermove', 1);
          }
          dispatch('pointerup', 0);
          result.ran = true;
          result.active = engine.placement!.cancel();
        },
        { capture: true, once: true },
      );
      return result;
    }, via);
    await page.mouse.up();
    expect(await nested.jsonValue()).toEqual({ ran: true, active: false });
    await nested.dispose();
    await step(page);
    expect(await snapshot(page)).toMatchObject({ ...original, preview: null });
  }
  await drag(page, from, to);
  await page.mouse.up();
  await step(page);
  expect(await snapshot(page)).toMatchObject({ ...original, preview: null });
  await drag(page, from, to);
  await step(page);
  await page.mouse.up();
  expect(await snapshot(page)).toMatchObject(swapped);
});

test('restores only the accepted exchange after losing the context during the reverse gesture', async ({
  page,
}) => {
  await placementPage(page, { count: 4, swap: true, adaptive: true });
  const from = await point(page, 1.5, 1.5);
  const to = await point(page, 3.5, 1.5);
  await drag(page, from, to);
  await step(page);
  await page.mouse.up();
  await step(page);
  await drag(page, to, from);
  await step(page);
  expect((await snapshot(page)).preview?.swap?.map((s) => s.nodeId)).toEqual(['n0', 'n1']);
  const before = await page.evaluate(async () => {
    const { engine, gl, canvas, ticks } = window.runtimeLab;
    const frame = engine.getStats().frameId;
    const lost = new Promise((resolve) =>
      canvas.addEventListener('webglcontextlost', resolve, { once: true }),
    );
    const ext = gl.getExtension('WEBGL_lose_context')!;
    ext.loseContext();
    await lost;
    await ticks(2);
    ext.restoreContext();
    return frame;
  });
  await page.mouse.up();
  await startFrames(page, before);
  expect(await snapshot(page)).toMatchObject(swapped);
  expect((await markers(page)).map((v) => v.id)).toEqual(['n1', 'n0']);
  expect(
    await page.evaluate(() =>
      window.runtimeLab.engine.placement!.undo(window.placementLab.changes[0]!.transaction),
    ),
  ).toMatchObject({ ok: true });
  await step(page);
  expect((await markers(page)).map((v) => v.id)).toEqual(['n0', 'n1']);
});

test('keeps the last undo on policy refusal and stops at the callback replacing the scene', async ({
  page,
}) => {
  await placementPage(page, { count: 4, swap: true });
  const result = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const { scene, options, changes } = window.placementLab;
    let veto = 'swap';
    const calls: string[] = [];
    const saves: unknown[] = [];
    engine.setScene(scene, {
      placement: {
        ...options,
        canMove(id) {
          calls.push(id);
          if (veto === 'replace') {
            engine.setScene(scene, { placement: options });
          }
          return id !== veto;
        },
        canSwap(steps, action) {
          calls.push(action);
          if (!steps.every((s) => Object.isFrozen(s) && Object.isFrozen(s.to))) {
            throw Error('Mutable proposal');
          }
          return action !== veto;
        },
        onChange(change, editor) {
          saves.push([editor.revision, editor.get('n0'), editor.get('n1')]);
          changes.push(change);
        },
      },
    });
    step();
    const editor = engine.placement!;
    const to = { explicitContainerId: 'root', localU: 1, localV: 3 };
    const move = editor.move('n0', to);
    if (!move.ok) {
      throw Error(move.reason);
    }
    step();
    const denied = editor.swap('n0', 'n1', 1);
    const undoMove = editor.undo(move.transaction);
    step();
    veto = '';
    const swap = editor.swap('n0', 'n1', 2);
    if (!swap.ok) {
      throw Error(swap.reason);
    }
    step();
    const before = editor.save();
    veto = 'n1';
    const refused = editor.undo(swap.transaction);
    const after = editor.save();
    veto = '';
    const undoSwap = editor.undo(swap.transaction);
    step();
    calls.length = 0;
    veto = 'replace';
    const replaced = editor.swap('n0', 'n1', 4);
    step();
    return {
      denied,
      undoMove,
      refused,
      undoSwap,
      before,
      after,
      saves,
      calls,
      replaced,
      stale: editor.swap('n0', 'n1', 4),
      current: engine.placement!.revision,
    };
  });
  const denied = { ok: false, reason: 'denied' };
  const stale = { ok: false, reason: 'stale' };
  expect(result).toMatchObject({
    denied,
    refused: denied,
    undoMove: { ok: true },
    undoSwap: { ok: true },
    replaced: stale,
    stale,
    current: 0,
    calls: ['n0'],
    saves: [
      [1, { slot: slot(1, 3), pinned: true }, b],
      [2, a, b],
      [3, ...swapped.places],
      [4, a, b],
    ],
  });
  expect(result.after).toEqual(result.before);
});

test('keeps the next frame when onChange runs a pending frame during publication', async ({
  page,
}) => {
  await placementPage(page, { count: 4, swap: true });
  const result = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    const nested: number[] = [];
    engine.setScene(scene, {
      placement: { ...options, onChange: () => nested.push(step().frameId) },
    });
    const before = step().frameId;
    const editor = engine.placement!;
    const sample = () => {
      const { frameId, idle } = step();
      const p = engine.project(1.5, 1.5, 0, { x: 0, y: 0 });
      const hit = engine.pickPresented(frameId, p.x, p.y);
      return [frameId - before, idle, hit?.kind === 'node' ? hit.id : null];
    };
    engine.setDebug({});
    const swap = editor.swap('n0', 'n1', 0);
    if (!swap.ok) {
      throw Error(swap.reason);
    }
    const after = sample();
    engine.setDebug({});
    const undo = editor.undo(swap.transaction);
    return {
      nested: nested.map((id) => id - before),
      after,
      undo: undo.ok,
      restored: sample(),
      idle: sample(),
    };
  });
  expect(result).toEqual({
    nested: [0, 1],
    after: [1, true, 'n1'],
    undo: true,
    restored: [2, true, 'n0'],
    idle: [2, true, 'n0'],
  });
});

test('does not clear a newer preview after the callback reopens a cleared scene', async ({
  page,
}) => {
  await placementPage(page, { count: 4, swap: true });
  await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const { scene, options, previews } = window.placementLab;
    let reopened = false;
    const placement: typeof options = {
      ...options,
      onPreview(preview) {
        previews.push(preview);
        if (!reopened && preview?.reason === 'cancelled') {
          reopened = true;
          engine.setScene(null);
          engine.setScene(scene, { placement });
          step();
          engine.placement!.begin('n1');
        }
      },
    };
    engine.setScene(scene, { placement });
    step();
  });
  await begin(page);
  const to = await point(page, 3.5, 1.5);
  await page.mouse.move(to.x, to.y);
  await step(page);
  expect((await snapshot(page)).preview?.swap).toEqual(pair);
  await page.evaluate(() => window.runtimeLab.engine.placement!.cancel());
  await step(page);
  expect(await snapshot(page)).toMatchObject({
    ...original,
    last: { nodeId: 'n0', reason: 'cancelled' },
    preview: { nodeId: 'n1', reason: 'outside' },
  });
  expect(await page.evaluate(() => window.runtimeLab.engine.placement!.cancel())).toBe(true);
  expect((await snapshot(page)).preview).toBeNull();
});

test('withholds both arrows in the first frame that covers only the pointer', async ({ page }) => {
  await placementPage(page, { count: 4, swap: true });
  const from = await point(page, 1.5, 1.5);
  const to = await point(page, 3.5, 1.5);
  const before = await markers(page);
  await drag(page, from, { x: to.x + 15, y: to.y + 15 });
  expect((await snapshot(page)).preview?.swap).toEqual(pair);
  await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const { x, y } = engine.project(3.5, 1.5, 0, { x: 0, y: 0 });
    engine.setPreviews([
      {
        key: 'card',
        specimenId: engine.specimens[0]!.id,
        mode: 'plan',
        rectCss: { x: x + 12, y: y + 12, width: 6, height: 6 },
      },
    ]);
  });
  await step(page);
  expect(await markers(page)).toEqual(before);
  await page.mouse.up();
  await step(page);
  expect(await snapshot(page)).toMatchObject({ ...original, preview: null });
});

test('rejects a swap if the last callback swaps out the installation under the pointer', async ({
  page,
}) => {
  await placementPage(page, { count: 4, swap: true });
  await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const { scene, options, previews } = window.placementLab;
    engine.setScene(scene, {
      placement: {
        ...options,
        canSwap() {
          if (previews.at(-1)?.swap) {
            engine.setScene(scene, { placement: options });
          }
          return true;
        },
      },
    });
    step();
  });
  const from = await point(page, 1.5, 1.5);
  const to = await point(page, 3.5, 1.5);
  await drag(page, from, to);
  await step(page);
  expect(await snapshot(page)).toMatchObject({ ...original, preview: { swap: pair } });
  await page.mouse.up();
  await step(page);
  expect(await snapshot(page)).toMatchObject({ ...original, preview: null });
  await drag(page, from, to);
  await step(page);
  await page.mouse.up();
  expect(await snapshot(page)).toMatchObject(swapped);
});

test('preserves automatic displacements across a command chain and a fresh editor', async ({
  page,
}) => {
  await placementPage(page, { count: 4, swap: true });
  const history = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const { scene, options } = window.placementLab;
    const owner = engine.placement!;
    const previous = owner.get('n3')!;
    const first = owner.swap('n0', 'n1', 0);
    step();
    const second = owner.swap('n0', 'n3', 1);
    if (!second.ok) {
      throw Error(second.reason);
    }
    step();
    const initial = JSON.parse(JSON.stringify(owner.save())) as ReturnType<typeof owner.save>;
    engine.setScene(scene, { placement: { ...options, initial } });
    step();
    const editor = engine.placement!;
    const places = () => ['n0', 'n1', 'n3'].map((id) => editor.get(id));
    const reopened = places();
    const undo = editor.undo(second.transaction);
    step();
    return {
      previous,
      first,
      reopened,
      undo,
      after: places(),
      saved: editor.save(),
      stale: owner.undo(second.transaction),
    };
  });
  expect(history).toMatchObject({
    first: { ok: true },
    reopened: [{ ...history.previous, pinned: true }, a, b],
    undo: { ok: true },
    after: [...swapped.places, history.previous],
    saved: { revision: 3, automaticSlots: [{ nodeId: 'n1', ...a.slot }], undoOf: null },
    stale: { ok: false, reason: 'stale' },
  });
});

for (const adaptive of [false, true]) {
  test(`moves both glyphs with their owners on the first frame, adaptive=${adaptive}`, async ({
    page,
  }) => {
    await placementPage(page, { count: 4, adaptive, swap: true });
    const result = await page.evaluate(() => {
      const { engine, trace, step, resetTrace } = window.runtimeLab;
      const editor = engine.placement!;
      engine.setLabels([
        { kind: 'node', id: 'n0', text: 'A', priority: 2 },
        { kind: 'node', id: 'n1', text: 'B', priority: 1 },
      ]);
      function draw() {
        resetTrace();
        step();
        const glyphs: Record<string, number> = {};
        // Track the atlas coordinates of each glyph, regardless of draw order.
        for (const { rows } of trace.labelDraws) {
          for (let i = 0; i < rows.length; i += 11) {
            if (rows[i + 10] === 1 || rows[i + 10] === 2) {
              continue;
            }
            glyphs[rows.slice(i + 6, i + 10).join(',')] = rows[i]!;
          }
        }
        return glyphs;
      }
      const before = draw();
      const change = editor.swap('n0', 'n1', 0);
      if (!change.ok) {
        throw Error(change.reason);
      }
      const after = draw();
      editor.undo(change.transaction);
      const restored = draw();
      const shifts = Object.keys(before)
        .map((g) => after[g]! - before[g]!)
        .sort((a, b) => a - b);
      return { before, restored, shifts };
    });
    expect(result.shifts).toHaveLength(2);
    expect(result.shifts[0]).toBeCloseTo(-96);
    expect(result.shifts[1]).toBeCloseTo(96);
    expect(result.restored).toEqual(result.before);
  });
}
