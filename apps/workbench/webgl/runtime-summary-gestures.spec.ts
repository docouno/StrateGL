import { expect, test, type Page } from '@playwright/test';
import { rendered } from './runtime-fixture.js';
import { showPitch, summaryPage } from './runtime-summaries-fixture.js';

async function activations(page: Page) {
  return page.evaluate(() => {
    const { selection, background } = window.summaryLab.events;
    return {
      selection: selection.map(({ target }) => target?.id),
      background: background.length,
    };
  });
}

async function hover(page: Page) {
  return page.evaluate(() => window.runtimeLab.engine.interaction.hoveredId);
}

async function resume(page: Page): Promise<void> {
  const frame = await page.evaluate(() => {
    const { engine, holdFrames } = window.runtimeLab;
    const { frameId } = engine.getStats();
    holdFrames(false);
    return frameId;
  });
  await rendered(page, frame);
}

test('accepts a tap on the visible detail before the requested collapse is shown', async ({
  page,
}) => {
  await summaryPage(page, { pitch: 12, center: 'n3' });
  await page.evaluate(() => {
    window.runtimeLab.holdFrames(true);
    window.summaryLab.pose(0.5, 'n3');
  });
  await page.mouse.click(320, 210);
  expect(await activations(page)).toEqual({ selection: ['n3'], background: 0 });
  await resume(page);
  expect(await hover(page)).toBe('A');
  await page.mouse.click(320, 210);
  expect(await activations(page)).toEqual({ selection: ['n3', 'A'], background: 0 });
});

for (const center of ['n0', 'n3']) {
  test(`tracks the address of ${center} while zoom crosses the threshold twice`, async ({
    page,
  }) => {
    await summaryPage(page, { pitch: 12, center });
    await page.mouse.move(320, 210);
    expect(await hover(page)).toBe(center);
    await page.evaluate((id) => {
      window.runtimeLab.holdFrames(true);
      window.summaryLab.pose(0.5, id);
    }, center);
    await page.mouse.down();
    await resume(page);
    expect(await hover(page)).toBe(center === 'n0' ? 'n0' : 'A');
    await showPitch(page, 12, center);
    expect(await hover(page)).toBe(center);
    await page.mouse.up();
    expect(await activations(page)).toEqual({
      selection: center === 'n0' ? ['n0'] : [],
      background: 0,
    });
  });
}

test('crossing a peak boundary and returning inside the tap radius cancels the gesture', async ({
  page,
}) => {
  await summaryPage(page, { center: 'n0' });
  await page.mouse.move(320.35, 210);
  expect(await hover(page)).toBe('A');
  await page.mouse.move(320, 210);
  expect(await hover(page)).toBe('n0');
  await page.mouse.down();
  await page.mouse.move(320.35, 210);
  expect(await hover(page)).toBe('A');
  await page.mouse.move(320, 210);
  expect(await hover(page)).toBe('n0');
  await page.mouse.up();
  expect(await activations(page)).toEqual({ selection: [], background: 0 });
});

for (const { center, region, released } of [
  { center: 'n0', region: 'A', released: true },
  { center: 'n12', region: 'B', released: true },
  { center: 'n12', region: 'B', released: false },
]) {
  for (const distance of [0.225, 0.35]) {
    test(`checks ${distance}px of travel on ${center} before zoom with the button ${released ? 'released' : 'held'}`, async ({
      page,
    }) => {
      await summaryPage(page, { center });
      await page.evaluate(() => {
        window.runtimeLab.host.style.transform = 'translateX(40px)';
      });
      await page.mouse.move(360 + distance, 210);
      expect(await hover(page)).toBe(distance < 0.25 ? center : region);
      await page.mouse.move(360, 210);
      await page.mouse.down();
      await page.evaluate((center) => {
        const { engine, api, holdFrames } = window.runtimeLab;
        holdFrames(true);
        if (center === 'n0') {
          engine.setWorldPack(api.Prisms);
        } else {
          engine.patchAttribute('n0', 'metric', 0);
        }
      }, center);
      await page.mouse.move(360 + distance, 210);
      await page.mouse.move(360, 210);
      if (released) {
        await page.mouse.up();
      }
      // Replaying the same trip after zoom would invert both decisions.
      await page.evaluate(
        ({ distance, center }) => window.summaryLab.pose(distance < 0.25 ? 0.4 : 12, center),
        { distance, center },
      );
      await resume(page);
      if (!released) {
        await page.mouse.up();
      }
      expect(await activations(page)).toEqual({
        selection: distance < 0.25 ? [center] : [],
        background: 0,
      });
    });
  }
}

for (const mode of ['plan', 'isometric'] as const) {
  test(`keeps the displayed ${mode} shape through an edit reverted before redraw`, async ({
    page,
  }) => {
    // The edit replaces the plan peak and lowers the detailed isometric tower.
    await summaryPage(page, { mode, center: 'n0', pitch: mode === 'plan' ? 0.5 : 12 });
    const { x, y } = await page.evaluate(() => window.summaryLab.point('n0', 3.5));
    await page.mouse.move(x, y);
    expect(await hover(page)).toBe('n0');
    await page.mouse.down();
    await page.evaluate(() => {
      const { engine, holdFrames } = window.runtimeLab;
      holdFrames(true);
      engine.patchAttribute('n0', 'metric', 0);
    });
    await page.mouse.move(x + (mode === 'plan' ? 0.1 : 1), y);
    await page.mouse.up();
    expect(await activations(page)).toEqual({ selection: [], background: 0 });
    await page.evaluate(() => {
      window.runtimeLab.engine.patchAttribute('n0', 'metric', 1);
    });
    await resume(page);
    expect(await activations(page)).toEqual({ selection: ['n0'], background: 0 });
  });
}

for (const pointer of ['free', 'held', 'controlled']) {
  test(`refreshes a ${pointer} pointer after a transient resize`, async ({ page }) => {
    const controlled = pointer === 'controlled';
    await summaryPage(page, { center: 'n0', controlled });
    await page.mouse.move(320, 210);
    if (pointer === 'held') {
      await page.mouse.down();
    }
    await page.evaluate(() => {
      const { host, holdFrames } = window.runtimeLab;
      holdFrames(true);
      host.style.width = '642px';
    });
    const center = () => page.evaluate(() => window.summaryLab.point('n0').x);
    await expect.poll(center).toBeCloseTo(321);
    await page.mouse.move(controlled ? 320.1 : 320.35, 210);
    await page.evaluate(() => {
      window.runtimeLab.host.style.width = '640px';
    });
    await expect.poll(center).toBeCloseTo(320);
    await resume(page);
    expect(await hover(page)).toBe(controlled ? null : 'A');
    expect(
      await page.evaluate(() => window.summaryLab.events.hover.map((e) => e.next?.id)),
    ).toEqual(controlled ? ['n0'] : ['n0', 'A']);
    if (pointer === 'held') {
      await page.mouse.up();
      expect(await activations(page)).toEqual({ selection: [], background: 0 });
    }
  });
}

test('uses the held mouse position when a peak shrinks under the pointer', async ({ page }) => {
  await summaryPage(page, { pitch: 12, center: 'n0' });
  await page.mouse.move(320, 210);
  await page.mouse.down();
  await page.mouse.move(320.35, 210);
  expect(await hover(page)).toBe('n0');
  await showPitch(page, 0.5, 'n0');
  expect(await hover(page)).toBe('A');
  await page.mouse.up();
  expect(await activations(page)).toEqual({ selection: [], background: 0 });
});

test('recovers the stationary mouse on press after the surface lost focus', async ({ page }) => {
  await summaryPage(page, { pitch: 12, center: 'n3', controlled: true });
  await page.getByRole('application').focus();
  await page.mouse.move(320, 210);
  await page.evaluate(() => window.runtimeLab.engine.interaction.sync({ hover: 'n3' }));
  await page.locator('#sentinel').focus();
  const proposals = () =>
    page.evaluate(() => window.summaryLab.events.hover.map((e) => e.next?.id ?? null));
  expect(await proposals()).toEqual(['n3', null]);
  await page.mouse.down();
  await showPitch(page, 0.5, 'n3');
  expect(await proposals()).toEqual(['n3', null, 'A']);
  await page.mouse.up();
  expect(await activations(page)).toEqual({ selection: [], background: 0 });
});

test('does not restore the pointer after a focus handler cancels the press', async ({ page }) => {
  await summaryPage(page, { pitch: 12, center: 'n3' });
  const surface = page.getByRole('application');
  await surface.focus();
  await page.mouse.move(320, 210);
  await page.locator('#sentinel').focus();
  await surface.evaluate((element) => {
    element.addEventListener('focus', () => document.getElementById('sentinel')!.focus(), {
      once: true,
    });
  });
  await page.mouse.down();
  await expect(page.locator('#sentinel')).toBeFocused();
  expect(await hover(page)).toBeNull();
  await showPitch(page, 0.5, 'n3');
  expect(await hover(page)).toBeNull();
  await page.mouse.up();
  expect(await activations(page)).toEqual({ selection: [], background: 0 });
});

test('cancels a background press if a visible peak crosses it before release', async ({ page }) => {
  await summaryPage(page, { center: 'n0' });
  await page.mouse.move(60, 210);
  expect(await hover(page)).toBeNull();
  await page.mouse.down();
  for (const delta of [-260, 260]) {
    const frame = await page.evaluate((dx) => {
      const { engine } = window.runtimeLab;
      engine.panBy(dx, 0);
      return engine.getStats().frameId;
    }, delta);
    await rendered(page, frame);
    expect(await hover(page)).toBe(delta < 0 ? 'n0' : null);
  }
  await page.mouse.up();
  expect(await activations(page)).toEqual({ selection: [], background: 0 });
  await page.mouse.click(60, 210);
  expect(await activations(page)).toEqual({ selection: [], background: 1 });
});

test('reports the stationary pointer target if a rejected hover remains in the host model', async ({
  page,
}) => {
  await summaryPage(page, { pitch: 12, center: 'n12', controlled: true });
  await page.evaluate(() => window.runtimeLab.engine.interaction.sync({ hover: 'n3' }));
  await page.mouse.move(320, 210);
  const proposals = () =>
    page.evaluate(() => window.summaryLab.events.hover.map((e) => e.next?.id ?? null));
  expect(await proposals()).toEqual(['n12']);
  await showPitch(page, 11, 'n12');
  expect(await proposals()).toEqual(['n12']);
  await showPitch(page, 0.5, 'n12');
  expect(await proposals()).toEqual(['n12', 'n12']);
  expect(await hover(page)).toBe('n3');
});

for (const supersede of [false, true]) {
  test(`reports only the current selection when a subscriber invalidates the hit and ${supersede ? 'replaces' : 'keeps'} the selection`, async ({
    page,
  }) => {
    await summaryPage(page, { center: 'n0' });
    await page.evaluate((supersede) => {
      const { engine, holdFrames } = window.runtimeLab;
      const stop = engine.interaction.subscribe(() => {
        if (engine.interaction.selection[0] === 'n0') {
          stop();
          holdFrames(true);
          engine.patchAttribute('n0', 'metric', 0);
          if (supersede) {
            engine.interaction.select('n12');
          }
        }
      });
    }, supersede);
    await page.mouse.click(320, 210);
    await resume(page);
    const id = supersede ? 'n12' : 'n0';
    const source = supersede ? 'programmatic' : 'scene';
    expect(
      await page.evaluate(() => ({
        selection: window.runtimeLab.engine.interaction.selection,
        events: window.summaryLab.events.selection,
      })),
    ).toMatchObject({
      selection: [id],
      events: [{ next: [id], target: { id }, hit: null, source }],
    });
  });
}

for (const controlled of [true, false]) {
  test(`reports ${controlled ? 'controlled' : 'local'} hover once when the focus observer invalidates its frame`, async ({
    page,
  }) => {
    await summaryPage(page, { pitch: 12, center: 'n3', controlled });
    await page.mouse.move(320, 210);
    await page.evaluate((controlled) => {
      const { engine, api, holdFrames } = window.runtimeLab;
      if (controlled) {
        engine.interaction.sync({ hover: 'n3' });
      }
      engine.interaction.setFocus('n3');
      window.summaryLab.events.hover.length = 0;
      window.summaryLab.observeFocus = () => {
        delete window.summaryLab.observeFocus;
        holdFrames(true);
        engine.setWorldPack(api.Prisms);
      };
    }, controlled);
    const notifications = () => page.evaluate(() => window.summaryLab.events.hover);
    await showPitch(page, 0.5, 'n3');
    const change = { previousId: 'n3', next: { id: 'A' } };
    if (controlled) {
      expect(await notifications()).toEqual([]);
    } else {
      expect(await notifications()).toMatchObject([{ ...change, hit: null, source: 'scene' }]);
    }
    await resume(page);
    if (controlled) {
      expect(await notifications()).toMatchObject([
        { ...change, hit: { kind: 'container', id: 'A' }, source: 'pointer' },
      ]);
    }
    await showPitch(page, 0.45, 'n3');
    expect(await notifications()).toHaveLength(1);
    expect(await hover(page)).toBe(controlled ? 'n3' : 'A');
  });
}

test('retries an undelivered hover on the next move after a focus observer throws', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await summaryPage(page, { pitch: 12, center: 'n3', controlled: true });
  await page.mouse.move(320, 210);
  await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    engine.interaction.sync({ hover: 'n3' });
    engine.interaction.setFocus('n3');
    window.summaryLab.events.hover.length = 0;
    window.summaryLab.observeFocus = () => {
      delete window.summaryLab.observeFocus;
      throw new Error('one-off observer failure');
    };
  });
  const notifications = () => page.evaluate(() => window.summaryLab.events.hover);
  await showPitch(page, 0.5, 'n3');
  await expect.poll(() => errors).toEqual(['one-off observer failure']);
  expect(await notifications()).toEqual([]);
  await page.mouse.move(320.1, 210);
  expect(await notifications()).toMatchObject([
    { previousId: 'n3', next: { id: 'A' }, hit: { kind: 'container', id: 'A' }, source: 'pointer' },
  ]);
  await page.mouse.move(320.2, 210);
  await showPitch(page, 0.47, 'n3');
  expect(await notifications()).toHaveLength(1);
});

test('cancels the pending region proposal on blur even when hover is already null', async ({
  page,
}) => {
  await summaryPage(page, { pitch: 12, center: 'n3', controlled: true });
  await page.getByRole('application').focus();
  await page.mouse.move(320, 210);
  await page.evaluate(() => {
    window.runtimeLab.engine.interaction.setFocus('n3');
    window.summaryLab.observeFocus = () => document.getElementById('sentinel')!.focus();
  });
  await showPitch(page, 0.5, 'n3');
  await expect(page.locator('#sentinel')).toBeFocused();
  await page.mouse.move(60, 210);
  await showPitch(page, 0.47, 'n3');
  expect(
    await page.evaluate(() => window.summaryLab.events.hover.map((event) => event.next?.id)),
  ).toEqual(['n3']);
  expect(await hover(page)).toBeNull();
});

test('reports one reset when collapse and blur both clear a controlled target', async ({
  page,
}) => {
  await summaryPage(page, { pitch: 12, center: 'n3', controlled: true });
  await page.getByRole('application').focus();
  await page.evaluate(() => {
    const { interaction } = window.runtimeLab.engine;
    interaction.sync({ hover: 'n3' });
    interaction.setFocus('n3');
    window.summaryLab.observeFocus = () => document.getElementById('sentinel')!.focus();
  });
  await showPitch(page, 0.5, 'n3');
  await expect(page.locator('#sentinel')).toBeFocused();
  expect(await page.evaluate(() => window.summaryLab.events.hover)).toMatchObject([
    { previousId: 'n3', next: null },
  ]);
});

for (const reset of ['pointer', 'scene'] as const) {
  test(`retries a cancelled ${reset} reset on the next move over the background`, async ({
    page,
  }) => {
    const errors: string[] = [];
    const center = reset === 'pointer' ? 'n12' : 'n3';
    page.on('pageerror', (error) => errors.push(error.message));
    await summaryPage(page, { pitch: 12, center, controlled: true });
    await page.getByRole('application').focus();
    if (reset === 'pointer') {
      await page.mouse.move(320, 210);
    } else {
      await page.locator('#sentinel').focus();
    }
    await page.evaluate(
      ({ reset, center }) => {
        const { interaction } = window.runtimeLab.engine;
        interaction.sync({ hover: center });
        interaction.setFocus('n3');
        window.summaryLab.events.hover.length = 0;
        window.summaryLab.observeFocus = () => {
          delete window.summaryLab.observeFocus;
          if (reset === 'pointer') {
            document.getElementById('sentinel')!.focus();
          }
          throw new Error('one-off observer failure');
        };
      },
      { reset, center },
    );
    await showPitch(page, 0.5, center);
    await expect.poll(() => errors).toEqual(['one-off observer failure']);
    expect(await page.evaluate(() => window.summaryLab.events.hover)).toEqual([]);
    await page.mouse.move(60, 210);
    await page.mouse.move(61, 210);
    expect(await page.evaluate(() => window.summaryLab.events.hover)).toMatchObject([
      { previousId: center, next: null, source: 'pointer' },
    ]);
  });
}

for (const source of ['pointer', 'scene'] as const) {
  test(`waits for a real hit after a retained ${source} hover is repeated`, async ({ page }) => {
    await summaryPage(page, { pitch: 12, center: 'n3', controlled: true });
    const pixels = () => page.evaluate(() => window.runtimeLab.area(303, 193, 34, 34));
    const detail = await pixels();
    const frame = await page.evaluate(() => {
      const { engine } = window.runtimeLab;
      const { frameId } = engine.getStats();
      engine.interaction.sync({ hover: 'n3' });
      return frameId;
    });
    await rendered(page, frame);
    const highlighted = await pixels();
    expect(highlighted).not.toEqual(detail);
    await showPitch(page, 0.5, 'n3');
    await showPitch(page, 12, 'n3');
    const reopened = await page.evaluate(async (source) => {
      const { engine, ticks } = window.runtimeLab;
      engine.interaction.setHover('n3', source);
      await ticks(2);
      return engine.getStats().frameId;
    }, source);
    expect(await pixels()).toEqual(detail);
    await page.mouse.move(320, 210);
    await rendered(page, reopened);
    expect(await pixels()).toEqual(highlighted);
    expect(await hover(page)).toBe('n3');
    expect(await page.evaluate(() => window.summaryLab.events.hover.map((e) => e.next))).toEqual([
      null,
    ]);
  });

  for (const replacement of [null, 'n12']) {
    test(`rechecks the pointer after a focus callback proposes ${replacement} via ${source}`, async ({
      page,
    }) => {
      await summaryPage(page, { pitch: 12, center: 'n3', controlled: true });
      await page.mouse.move(320, 210);
      await page.evaluate(
        ({ id, source }) => {
          const { interaction } = window.runtimeLab.engine;
          interaction.sync({ hover: 'n3' });
          interaction.setFocus('n3');
          window.summaryLab.events.hover.length = 0;
          window.summaryLab.observeFocus = () => {
            delete window.summaryLab.observeFocus;
            interaction.setHover(id, source);
          };
        },
        { id: replacement, source },
      );
      const proposals = () =>
        page.evaluate(() => window.summaryLab.events.hover.map((e) => e.next?.id ?? null));
      await showPitch(page, 0.5, 'n3');
      expect(await proposals()).toEqual([replacement]);
      await page.evaluate(
        (hover) => window.runtimeLab.engine.interaction.sync({ hover }),
        replacement,
      );
      await page.mouse.move(320.1, 210);
      await page.mouse.move(320.2, 210);
      expect(await proposals()).toEqual([replacement, 'A']);
    });
  }
}

test('drops the pending hover notification when the focus observer disposes the engine', async ({
  page,
}) => {
  await summaryPage(page, { pitch: 12, center: 'n3' });
  await page.mouse.move(320, 210);
  await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    engine.interaction.setFocus('n3');
    window.summaryLab.events.hover.length = 0;
    window.summaryLab.observeFocus = () => engine.dispose();
    window.summaryLab.pose(0.5, 'n3');
  });
  await expect
    .poll(() => page.evaluate(() => window.runtimeLab.engine.getStats().state))
    .toBe('disposed');
  expect(await page.evaluate(() => window.summaryLab.events.hover)).toEqual([]);
});

test('preserves a press across budget changes and drops it on disabling local detail', async ({
  page,
}) => {
  await summaryPage(page, { center: 'n0', controlled: true });
  await page.mouse.move(320, 210);
  for (const enabled of [true, false]) {
    await page.mouse.down();
    const frame = await page.evaluate((enabled) => {
      const { engine } = window.runtimeLab;
      engine.setScene(window.summaryLab.scene, {
        ...(enabled && { lod: { maxInstances: 64_000 } }),
        containerAccents: new Map([['A', '#00ff00']]),
      });
      return engine.getStats().frameId;
    }, enabled);
    await rendered(page, frame);
    await page.mouse.up();
    expect(await activations(page)).toEqual({ selection: ['n0'], background: 0 });
  }
});

test('replacing the plan peak cancels a held tap even when the peak returns', async ({ page }) => {
  await summaryPage(page, { center: 'n0' });
  await page.mouse.move(320, 210);
  await page.mouse.down();
  for (const metric of [0, 1]) {
    const frame = await page.evaluate((value) => {
      const { engine } = window.runtimeLab;
      engine.patchAttribute('n0', 'metric', value);
      return engine.getStats().frameId;
    }, metric);
    await rendered(page, frame);
    expect(await hover(page)).toBe(metric === 0 ? 'A' : 'n0');
  }
  await page.mouse.up();
  expect(await activations(page)).toEqual({ selection: [], background: 0 });
});

for (const changePeak of [true, false]) {
  test(`checks a deferred release through two resizes with a ${changePeak ? 'changing' : 'stable'} peak`, async ({
    page,
  }) => {
    await summaryPage(page, { center: 'n0', pitch: 5, maxInstances: 50 });
    await page.mouse.move(320, 210);
    await page.mouse.down();
    await page.evaluate(() => {
      const { holdFrames, host } = window.runtimeLab;
      holdFrames(true);
      host.style.width = '642px';
    });
    await page.mouse.up();
    expect(await activations(page)).toEqual({ selection: [], background: 0 });

    // The first presented frame is immediately superseded from its observer.
    // The release must keep its original identity until final dispatch.
    const first = await page.evaluate((change) => {
      const { engine, host, holdFrames } = window.runtimeLab;
      const { frameId } = engine.getStats();
      window.summaryLab.observe = () => {
        delete window.summaryLab.observe;
        host.style.width = '640px';
        if (change) {
          engine.patchAttribute('n0', 'metric', 1);
        }
      };
      if (change) {
        engine.patchAttribute('n0', 'metric', 0);
      }
      holdFrames(false);
      return frameId;
    }, changePeak);
    await rendered(page, first + 1);
    expect(await hover(page)).toBe('n0');
    expect(
      await page.evaluate(() => window.summaryLab.events.hover.map((e) => e.next?.id)),
    ).toEqual(changePeak ? ['n0', 'A', 'n0'] : ['n0']);
    expect(await activations(page)).toEqual({
      selection: changePeak ? [] : ['n0'],
      background: 0,
    });
  });
}

test('keeps a new press valid while a peak tint awaits its frame', async ({ page }) => {
  await summaryPage(page, {
    graph: {
      containers: [{ id: 'R', parentId: null }],
      nodes: [{ id: 'n0', containerId: 'R' }],
      edges: [],
      landmarks: [],
    },
    mode: 'isometric',
    pitch: 2,
    center: 'n0',
  });
  await page.mouse.move(320, 210);
  expect(await hover(page)).toBe('n0');
  await page.evaluate(() => {
    const { engine, holdFrames } = window.runtimeLab;
    holdFrames(true);
    engine.patchAttribute('n0', 'lit', true);
  });
  await page.mouse.down();
  await resume(page);
  await page.mouse.up();
  expect(await activations(page)).toEqual({ selection: ['n0'], background: 0 });
});

test('revives hover highlight on pointer move after a hidden controlled sync', async ({ page }) => {
  await summaryPage(page, { pitch: 12, center: 'n3', controlled: true });
  const pixels = () => page.evaluate(() => window.runtimeLab.area(303, 193, 34, 34));
  const detail = await pixels();
  let frame = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const { frameId } = engine.getStats();
    engine.interaction.sync({ hover: 'n3' });
    return frameId;
  });
  await rendered(page, frame);
  const highlighted = await pixels();
  expect(highlighted).not.toEqual(detail);
  frame = await page.evaluate(() => {
    const { engine } = window.runtimeLab;
    const { frameId } = engine.getStats();
    engine.interaction.sync({ hover: null });
    return frameId;
  });
  await rendered(page, frame);
  expect(await pixels()).toEqual(detail);

  // Syncing a collapsed target keeps its highlight suppressed after zoom-in
  // until a real pointer hit lands on the restored target.
  await showPitch(page, 0.5, 'n3');
  await page.evaluate(() => {
    window.runtimeLab.engine.interaction.sync({ hover: 'n3' });
  });
  await showPitch(page, 12, 'n3');
  expect(await pixels()).toEqual(detail);
  expect(await hover(page)).toBe('n3');

  const beforeMove = await page.evaluate(() => window.runtimeLab.engine.getStats().frameId);
  await page.mouse.move(320, 210);
  await rendered(page, beforeMove);
  expect(await pixels()).toEqual(highlighted);
  expect(await hover(page)).toBe('n3');
  expect(await page.evaluate(() => window.summaryLab.events.hover)).toEqual([]);
});
