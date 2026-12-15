import { expect, test, type Page } from '@playwright/test';
import type { ViewMode } from 'strategl';
import { openPyramidPart, type LayoutGraph, type PyramidPart } from 'strategl/layout';
import { fullDelivery, limits, pyramidPage, ready, version } from './pyramid-fixture.js';

type Delivery = ReturnType<typeof fullDelivery>;

// Inspect the host's packets independently of the mounted scene. In particular,
// a child summary is addressed in its parent, an exact row in its own packet.
function openRoot(map: Delivery) {
  return openPyramidPart(
    Uint8Array.from(map.bytes).buffer,
    { kind: 'root', ref: map.root },
    limits,
  );
}

function child(map: Delivery, parent: PyramidPart, id: string) {
  const entry = parent.children.find((part) => part.summary.id === id)!;
  const { bytes } = map.parts.find(({ ref }) => ref.partId === entry.ref.partId)!;
  return openPyramidPart(Uint8Array.from(bytes).buffer, { kind: 'child', entry }, limits);
}

function rows(containerId: string, heights: number[]) {
  return heights.map((heightEnvelope, i) => ({
    id: containerId + i,
    containerId,
    heightEnvelope,
    attributes: { metric: 0 },
  }));
}

const root = { id: 'R', parentId: null };
const leaf = { id: 'B', parentId: 'R' };
const siblings: LayoutGraph = {
  containers: [
    root,
    { id: 'A', parentId: 'R' },
    { id: 'L', parentId: 'A' },
    { id: 'M', parentId: 'A' },
    leaf,
  ],
  nodes: [...rows('L', [4, 1]), ...rows('M', [2, 1]), ...rows('B', [3, 1, 1, 1])],
  edges: [],
  landmarks: [],
};

async function delayedSiblings(page: Page, mode: ViewMode, controlled: boolean) {
  const map = fullDelivery(siblings, version, { origin: { u: 2 ** 32, v: -(2 ** 32) } });
  const overview = openRoot(map);
  const a = child(map, overview, 'A');
  const b = child(map, overview, 'B');
  expect(a.ref.partId).toBeLessThan(b.ref.partId);
  await pyramidPage(page, {
    initial: map,
    motion: true,
    controlled,
    mode,
    hold: map.parts
      .filter(({ ref }) => ref.partId !== map.root.partId)
      .map(({ ref }) => ref.partId),
  });
  await ready(page);
  return { overview, a, b };
}

test.describe('changing a loaded cut at DPR 2', () => {
  test.use({ deviceScaleFactor: 2 });

  for (const mode of ['plan', 'isometric'] as const) {
    test(`keeps the delayed branch covered while its neighbor opens in ${mode}`, async ({
      page,
    }) => {
      const { overview, a, b } = await delayedSiblings(page, mode, true);
      const row = b.objects.findIndex(({ id }) => id === 'B1');
      const target = b.objects[row]!;
      const anchor = a.summary.peak!;
      await page.getByRole('application').focus();
      const pose = await page.evaluate(
        ({ mode, target, anchor, bounds }) => {
          const { engine, step } = window.runtimeLab;
          engine.interaction.setFocus(anchor.id);
          engine.flyTo(
            {
              centerU: (bounds.minU + bounds.maxU) / 2,
              centerV: (bounds.minV + bounds.maxV) / 2,
              zoom: mode === 'plan' ? 12 : 20,
            },
            0,
          );
          step();
          const { visibleInstances, idle } = step(180);
          const point = engine.project(target.u + 0.5, target.v + 0.5, target.height, {
            x: 0,
            y: 0,
          });
          const fixed = engine.project(anchor.u + 0.5, anchor.v + 0.5, anchor.height, {
            x: 0,
            y: 0,
          });
          const reads = window.pyramidLab.calls.map(({ ref }) => ref.partId);
          return { point, fixed, visibleInstances, idle, reads };
        },
        { mode, target, anchor, bounds: overview.summary.bounds },
      );
      expect(pose).toMatchObject({ visibleInstances: 2, idle: true });
      expect(pose.reads).toEqual(expect.arrayContaining([a.ref.partId, b.ref.partId]));

      async function sample(ms: number) {
        const frame = await page.evaluate(
          ({ ms, point, fixed }) => {
            const { engine, step, host, pixel, frames, submissions } = window.runtimeLab;
            const stats = step(ms);
            const active = host
              .querySelector('[aria-activedescendant]')
              ?.getAttribute('aria-activedescendant');
            return {
              id: stats.frameId,
              captured: frames.at(-1)!.frameId,
              blend: stats.detailTransition,
              visible: stats.visibleInstances,
              submitted: stats.submittedInstances,
              actual: submissions.at(-1)!.instances,
              color: pixel(point.x, point.y),
              anchorColor: pixel(fixed.x, fixed.y),
              label: active ? document.getElementById(active)?.getAttribute('aria-label') : null,
              peak: engine.interaction.getTarget('B0'),
              priorBranch: engine.interaction.getTarget('M0'),
            };
          },
          { ms, point: pose.point, fixed: pose.fixed },
        );
        await page.mouse.click(pose.point.x, pose.point.y);
        const click = await page.evaluate(() => ({
          frame: window.runtimeLab.engine.getStats().frameId,
          hit: window.pyramidLab.selections.at(-1)?.hit,
          clicks: window.pyramidLab.selections.length,
        }));
        expect(frame.captured).toBe(frame.id);
        expect(click.frame).toBe(frame.id);
        expect(frame.actual).toBe(frame.submitted);
        if (frame.blend) {
          expect(frame.actual).toBe(frame.blend.submittedA + frame.blend.submittedB);
        }
        return { ...frame, ...click };
      }

      await page.evaluate((id) => window.pyramidLab.release(id), b.ref.partId);
      const before = await sample(0);
      const quarter = await sample(45);
      const tie = await sample(45);
      const after = await sample(45);
      // Inserting two earlier primaries moves every local slot of the right
      // branch. Its running blend must keep both its clock and its exact hit.
      await page.evaluate((id) => window.pyramidLab.release(id), a.ref.partId);
      const inserted = await sample(9);
      const joined = await sample(36);
      const complete = await sample(180);
      const series = [before, quarter, tie, after, inserted, joined, complete];
      expect(series.map(({ clicks }) => clicks)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(series.map(({ visible }) => visible)).toEqual([2, 2, 2, 5, 5, 5, 6]);
      expect(series.map(({ blend }) => blend?.weightB)).toEqual([
        undefined,
        0.25,
        0.5,
        0.75,
        Math.fround(0.8),
        undefined,
        undefined,
      ]);
      expect(tie.blend?.active).toBe('a');
      expect(after.blend?.active).toBe('b');
      expect(after.priorBranch).toBeNull();
      expect(inserted.priorBranch).toMatchObject({ id: 'M0', partId: a.ref.partId });
      for (const frame of series) {
        expect(frame.label).toBe(frame === complete ? 'L0 in L' : 'L0 in A');
        expect(frame.anchorColor).toEqual(before.anchorColor);
      }
      for (const frame of series.slice(0, 3)) {
        expect(frame.hit).toMatchObject({
          kind: 'container',
          id: 'B',
          partId: overview.ref.partId,
        });
        expect(frame.peak).toMatchObject({
          address: { source: 'peak', partId: overview.ref.partId },
        });
      }
      for (const frame of series.slice(3)) {
        expect(frame.hit).toMatchObject({
          kind: 'node',
          id: target.id,
          partId: b.ref.partId,
          containerId: 'B',
          address: { partId: b.ref.partId, version, source: 'object', row },
        });
        expect(frame.peak).toMatchObject({ address: { source: 'object', partId: b.ref.partId } });
      }
      expect(before.color).not.toEqual(complete.color);
      expect(joined.color).toEqual(complete.color);
      // Both endpoints are opaque. A missing side would dip towards the background.
      for (const { color } of series) {
        for (let i = 0; i < 3; i++) {
          expect(color[i]).toBeGreaterThanOrEqual(
            Math.min(before.color[i]!, complete.color[i]!) - 2,
          );
          expect(color[i]).toBeLessThanOrEqual(Math.max(before.color[i]!, complete.color[i]!) + 2);
        }
      }
    });

    test(`rechecks a stationary pointer through a reversal in ${mode}`, async ({ page }) => {
      const { b } = await delayedSiblings(page, mode, false);
      for (const id of ['B1', 'B0']) {
        const object = b.objects.find((row) => row.id === id)!;
        const lift = mode === 'plan' ? 0 : Math.sqrt(1.5) * object.height;
        const center = { centerU: object.u + 0.5 - lift, centerV: object.v + 0.5 - lift };
        const zoom = mode === 'plan' ? 8 : 16;
        await page.evaluate(
          ({ center, zoom }) => {
            const { engine, step } = window.runtimeLab;
            engine.flyTo({ ...center, zoom }, 0);
            step();
          },
          { center, zoom },
        );
        await page.mouse.move(320, 210);
        await page.mouse.down();
        if (id === 'B1') {
          await page.evaluate((partId) => window.pyramidLab.release(partId), b.ref.partId);
        }
        const result = await page.evaluate(
          ({ center, mode }) => {
            const { step, engine } = window.runtimeLab;
            function read(ms: number) {
              const { detailTransition } = step(ms);
              return [detailTransition?.weightB, engine.interaction.hoveredId];
            }
            const start = read(0);
            const shown = read(135);
            engine.flyTo({ ...center, zoom: mode === 'plan' ? 2 : 4 }, 0);
            return [start, shown, read(250), read(45), read(1), read(89)];
          },
          { center, mode },
        );
        const old = id === 'B0' ? id : 'B';
        expect(result).toEqual([
          [undefined, old],
          [0.75, id],
          [0.75, id],
          [0.5, id],
          [Math.fround(89 / 180), old],
          [undefined, old],
        ]);
        await page.mouse.up();
        const selections = await page.evaluate(() =>
          window.pyramidLab.selections.map(({ hit }) => hit),
        );
        if (id === 'B1') {
          expect(selections).toEqual([]);
        } else {
          expect(selections).toMatchObject([{ id, address: { source: 'peak' } }]);
        }
      }
    });
  }
});

for (const mode of ['plan', 'isometric'] as const) {
  // Two primary fields (one quad and four edges each), one two-row terminal
  // page, then the four plan edges or six isometric silhouette segments.
  const price = 2 * 5 + 2 + (mode === 'plan' ? 4 : 6);
  for (const maxInstances of [price - 1, price]) {
    test(`charges the reveal outline before focus in ${mode} with ${maxInstances} rows`, async ({
      page,
    }) => {
      const initial = fullDelivery({
        containers: [root, leaf],
        nodes: rows('B', [2, 1]),
        landmarks: [],
        edges: [],
      });
      const packet = child(initial, openRoot(initial), 'B');
      const partId = packet.ref.partId;
      await pyramidPage(page, { initial, maxInstances, mode, hold: [partId] });
      await ready(page);
      await page.getByRole('application').focus();
      const result = await page.evaluate(async (partId) => {
        const { engine, step, submissions, host, pixel } = window.runtimeLab;
        const { focus, release } = window.pyramidLab;
        const before = engine.interaction.focusedId;
        let outcome: string | undefined;
        const completion = engine.pyramid!.reveal('B1').then((value) => {
          outcome = value;
        });
        release(partId);
        for (let i = 0; i < 32 && !outcome; i++) {
          await Promise.resolve();
          step(20);
        }
        await completion;
        const { submittedInstances, requiredInstances } = engine.getStats();
        const active = host
          .querySelector('[aria-activedescendant]')
          ?.getAttribute('aria-activedescendant');
        return {
          before,
          outcome,
          id: engine.interaction.focusedId,
          active: active ? document.getElementById(active)?.getAttribute('aria-label') : null,
          focus: focus.map(({ source, next }) => [source, next?.id]),
          selected: engine.interaction.selection,
          submittedInstances,
          requiredInstances,
          actual: submissions.at(-1)!.instances,
          color: pixel(320, 210),
        };
      }, partId);
      expect(result.before).toBeNull();
      expect(result.selected).toEqual([]);
      expect(result.actual).toBe(result.submittedInstances);
      if (maxInstances === price) {
        expect(result).toMatchObject({
          outcome: 'focused',
          id: 'B1',
          active: 'B1 in B',
          focus: [['programmatic', 'B1']],
          submittedInstances: price,
          requiredInstances: null,
        });
        expect(result.color.slice(0, 3)).not.toEqual([11, 16, 24]);
      } else {
        expect(result).toMatchObject({ outcome: 'budget', id: null, active: null, focus: [] });
        expect(result.actual).toBeLessThanOrEqual(maxInstances);
        expect(result.actual > 0 || result.requiredInstances! > maxInstances).toBe(true);
      }
    });
  }
}

for (const expensive of [false, true]) {
  const title = expensive
    ? 'retains a visible child peak when its exact replacement is too expensive'
    : 'loads a roof through two invisible summaries and skips the empty blend';
  test(title, async ({ page }) => {
    // At the upper corner of B0, neither ground nor the root's average
    // block can be seen. Move the tallest object to C to expose B0 as
    // the next summary's peak instead of an exact-only roof.
    const initial = fullDelivery(
      {
        containers: expensive
          ? [root, leaf, { id: 'C', parentId: 'R' }]
          : [root, { id: 'A', parentId: 'R' }, { id: 'B', parentId: 'A' }],
        nodes: expensive
          ? [...rows('B', [28, ...Array<number>(48).fill(23)]), ...rows('C', [29])]
          : rows('B', [28, 23, 29]),
        edges: [],
        landmarks: [],
      },
      version,
      { minFreeSlots: 0, reserveRatio: 0 },
    );
    const overview = openRoot(initial);
    const parent = expensive ? overview : child(initial, overview, 'A');
    const terminal = child(initial, parent, 'B');
    const row = terminal.objects.findIndex(({ id }) => id === 'B0');
    const roof = terminal.objects[row]!;
    expect(overview.summary.peak?.id).not.toBe(roof.id);
    expect(terminal.summary.peak?.id === roof.id).toBe(expensive);
    const partId = terminal.ref.partId;
    const maxInstances = expensive ? terminal.objects.length - 1 : 32_000;
    await pyramidPage(page, {
      initial,
      mode: 'isometric',
      maxInstances,
      motion: true,
      controlled: true,
      hold: [partId],
    });
    await ready(page);
    const pose = {
      centerU: roof.u + 0.2 - Math.sqrt(1.5) * roof.height,
      centerV: roof.v + 0.2 - Math.sqrt(1.5) * roof.height,
      zoom: 8192,
    };
    await page.evaluate((pose) => window.runtimeLab.engine.flyTo(pose, 0), pose);
    await expect
      .poll(() =>
        page.evaluate((partId) => {
          const { step } = window.runtimeLab;
          const stats = step(180);
          const waiting = window.pyramidLab.calls.some(
            ({ ref, signal }) => ref.partId === partId && !signal.aborted,
          );
          return waiting && stats.idle;
        }, partId),
      )
      .toBe(true);
    const waiting = await page.evaluate(() => {
      const { engine, pixel } = window.runtimeLab;
      return { target: engine.interaction.getTarget('B0'), color: pixel(320, 210) };
    });
    if (expensive) {
      expect(waiting.target).toMatchObject({
        address: { source: 'peak', partId: parent.ref.partId },
      });
    } else {
      expect(waiting.target).toBeNull();
      await page.mouse.click(320, 210);
      expect(await page.evaluate(() => window.pyramidLab.selections.length)).toBe(0);
    }
    await page.evaluate((id) => window.pyramidLab.release(id), partId);
    const frames = await page.evaluate(
      ({ pose, roof }) => {
        const { engine, step, pixel, submissions } = window.runtimeLab;
        function capture(ms: number) {
          const { submittedInstances, requiredInstances, detailTransition, deferredExpansions } =
            step(ms);
          return {
            submittedInstances,
            requiredInstances,
            detailTransition,
            deferredExpansions,
            actual: submissions.at(-1)!.instances,
            point: engine.project(roof.u + 0.2, roof.v + 0.2, roof.height, { x: 0, y: 0 }),
            color: pixel(320, 210),
          };
        }
        const shown = [capture(0), capture(90), capture(90)];
        // Interrupt an outgoing zoom by returning directly to the roof.
        engine.flyTo({ centerU: roof.u, centerV: roof.v, zoom: 4 }, 0);
        step();
        step(45);
        engine.flyTo(pose, 0);
        return [...shown, capture(0), capture(90), capture(90)];
      },
      { pose, roof },
    );
    for (const frame of frames) {
      expect(frame.submittedInstances).toBe(frame.actual);
      expect(frame.submittedInstances).toBeGreaterThan(0);
      expect(frame.submittedInstances).toBeLessThanOrEqual(maxInstances);
      expect(frame.requiredInstances).toBeNull();
      expect(frame.point.x).toBeCloseTo(320);
      expect(frame.point.y).toBeCloseTo(210);
      expect(frame.color.slice(0, 3)).not.toEqual([11, 16, 24]);
      expect(frame.color).toEqual(expensive ? waiting.color : frames[0]!.color);
      if (!expensive) {
        expect(frame.detailTransition).toBeNull();
        expect(frame.actual).toBe(terminal.objects.length);
      }
    }
    if (expensive) {
      expect(frames.at(-1)!.deferredExpansions).toBeGreaterThan(0);
    }
    await page.mouse.click(320, 210);
    const address = expensive
      ? {
          source: 'peak',
          partId: parent.ref.partId,
          row: parent.children.findIndex((c) => c.ref.partId === partId),
        }
      : { source: 'object', partId, row };
    expect(await page.evaluate(() => window.pyramidLab.selections.at(-1)?.hit)).toMatchObject({
      kind: 'node',
      id: roof.id,
      partId: address.partId,
      face: 'top',
      address,
    });
  });
}
