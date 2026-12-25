import { expect, test } from '@playwright/test';
import { draw, openDiagram } from './diagram-fixture.js';

const shapes = [
  'pentagon-up',
  'pentagon-down',
  'pentagon-up-marked',
  'pentagon-down-marked',
  'hexagon',
  'capsule',
] as const;
const sheet = draw({
  containerId: 'sheet',
  steps: shapes.map((shape, i) => ({
    shape,
    id: shape,
    text: 'I',
    u: (i % 2) * 5 - 4.5,
    v: Math.floor(i / 2) * 3 - 4,
    footprint: [4, 2],
    ports: [{ id: 'p', u: 2, v: 0, side: 'vMin', z: 0 }],
  })),
  connections: [],
  segments: [],
});

for (const dpr of [1, 2]) {
  test.describe('plan silhouettes at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    test('picks the exact directed tips, side cuts and chords after panning', async ({ page }) => {
      await openDiagram(page, sheet, 0, 0);
      await page.mouse.move(320, 288);
      const hits = await page.evaluate((sheet) => {
        const { engine, step } = window.runtimeLab;
        step();
        return sheet.steps.map(({ u, v, shape }) => {
          function at(x: number, y: number) {
            engine.flyTo({ centerU: u + x, centerV: v + y, zoom: 48 }, 0);
            const hit = engine.pickPresented(step().frameId, 320, 288);
            return hit && hit.kind !== 'background' && hit.id === engine.interaction.hoveredId
              ? hit.id
              : null;
          }
          // The half-chord at pi/16 lies inside the circle.
          const t = Math.PI / 16,
            r = Math.cos(t);
          function chord(distance: number) {
            return at(3 + distance * Math.cos(t), 1 + distance * Math.sin(t));
          }
          const edges =
            shape === 'capsule'
              ? [chord(r), chord(0.99), chord(0.97)]
              : shape === 'hexagon'
                ? [at(0.125, 0.75), at(0.125, 0.749), at(0.125, 0.751)]
                : shape.includes('-up')
                  ? [at(0.5, 0.375), at(0.5, 0.125), at(0.5, 1.875)]
                  : [at(0.5, 1.625), at(0.5, 1.875), at(0.5, 0.125)];
          return [at(2, 1), at(2, 0), ...edges];
        });
      }, sheet);
      expect(hits).toEqual(shapes.map((id) => [id, id, id, 'sheet', id]));
    });

    test('draws the bar only on marked steps and follows sloped edges in every interaction state', async ({
      page,
    }) => {
      await openDiagram(page, sheet, 0, 0);
      const results = await page.evaluate(
        ({ sheet, dpr }) => {
          const { engine, pixel, step } = window.runtimeLab;
          engine.setTheme(dpr === 1 ? 'dark' : 'light', dpr === 2);
          step();
          return sheet.steps.map(({ id, u, v, shape }) => {
            const x = 320 + 48 * u,
              y = 288 + 48 * v;
            const down = shape.includes('-down');
            const field = pixel(x + 48, y + 48);
            const bar = pixel(x + 48, y + (down ? 72 : 24));
            const corner = () => pixel(x + 1, y + (down ? 94 : 1));
            const edge = () =>
              Array.from({ length: 36 }, (_, i) => {
                const t = (i + 1) / 37;
                if (shape === 'hexagon') {
                  return pixel(x + 24 * t, y + 48 * (1 - t));
                }
                if (shape === 'capsule') {
                  const angle = Math.PI / 8;
                  return pixel(
                    x + 48 * (1 - t * Math.sin(angle)),
                    y + 48 * t * (1 - Math.cos(angle)),
                  );
                }
                return pixel(x + t * 96, y + (down ? 72 + 24 * t : 24 - 24 * t));
              });
            function frame() {
              const instances = step().submittedInstances;
              return { instances, corner: corner(), edge: edge() };
            }
            const base = frame();
            engine.interaction.setHover(id);
            const hover = frame();
            engine.interaction.setHover(null);
            engine.interaction.select(id);
            const selected = frame();
            engine.interaction.setFocus(id);
            const focus = frame();
            engine.interaction.clearSelection();
            engine.interaction.setFocus(null);
            const reset = frame();
            return { id, field, bar, base, hover, selected, focus, reset };
          });
        },
        { sheet, dpr },
      );
      for (const { id, field, bar, base, hover, selected, focus, reset } of results) {
        expect(reset, id).toEqual(base);
        expect(base.instances).toBe(1 + 6 + 5 * 4 + 2 + 6 + 18);
        if (id.endsWith('marked')) {
          expect(bar, id).not.toEqual(field);
        } else {
          expect(bar, id).toEqual(field);
        }
        expect(base.edge.filter((p) => p.join() !== field.join()).length, id).toBeGreaterThan(18);
        for (const active of [hover, selected, focus]) {
          expect(active.instances, id).toBe(
            base.instances + (id === 'hexagon' ? 6 : id === 'capsule' ? 18 : 5),
          );
          expect(active.corner, id).toEqual(field);
          expect(
            active.edge.filter((p, i) => p.join() !== base.edge[i]!.join()).length,
            id,
          ).toBeGreaterThan(7);
        }
        expect(focus.edge, id).not.toEqual(selected.edge);
      }
    });
  });
}

test('distinguishes opposite tips and marks when the captions match', async ({ page }) => {
  await openDiagram(page, sheet, 0, 0);
  const names = await page.evaluate((ids) => {
    const { engine, host } = window.runtimeLab;
    return ids.map((id) => {
      engine.interaction.setFocus(id);
      return host.querySelector('[role="treeitem"][aria-label]')?.getAttribute('aria-label');
    });
  }, shapes);
  expect(names).toEqual([
    'I, upward pentagon',
    'I, downward pentagon',
    'I, upward pentagon with crossbar',
    'I, downward pentagon with crossbar',
    'I',
    'I',
  ]);
});

test('revalidates copies before replacing the active sheet', async ({ page }) => {
  await openDiagram(page, sheet, 0, 0);
  const proof = await page.evaluate((sheet) => {
    const { engine, step } = window.runtimeLab;
    const before = step().frameId;
    const errors = [
      { shape: 'star' },
      { footprint: [2.5, 2] },
      { text: 'Way too much text to fit in the shape' },
      { ports: [{ id: 'p', u: 0, v: 0.99, z: 0, side: 'uMin' }] },
    ].map((fields) => {
      const bad = structuredClone(sheet);
      Object.assign(bad.steps[0]!, fields);
      try {
        engine.setScene(bad);
        return false;
      } catch (error) {
        return error instanceof RangeError;
      }
    });
    return { errors, idle: step().frameId === before };
  }, sheet);
  expect(proof).toEqual({ errors: [true, true, true, true], idle: true });
});

test('picks and highlights the far end of a capsule beyond its owner chunk', async ({ page }) => {
  const offset = 2 ** 40;
  const wide = draw({
    containerId: 'field',
    steps: [
      {
        id: 'cap',
        u: offset,
        v: -offset,
        text: 'Start',
        shape: 'capsule',
        footprint: [34, 2],
        ports: [],
      },
    ],
    segments: [],
    connections: [],
  });
  // Only the far end is visible. Its right port projects to the center.
  await openDiagram(page, wide, offset + 34, -offset + 1);
  const read = () =>
    page.evaluate(() => {
      const { engine, step, pixel } = window.runtimeLab;
      const frame = step();
      return {
        visible: frame.visibleInstances,
        hover: engine.interaction.hoveredId,
        selection: engine.interaction.selection,
        edge: pixel(319, 288),
        corner: pixel(308, 252),
      };
    });
  await page.mouse.move(308, 252);
  const outside = await read();
  expect(outside).toMatchObject({ visible: 1, hover: 'field' });
  expect(outside.edge).not.toEqual(outside.corner);
  await page.mouse.move(320, 288);
  const tip = await read();
  expect(tip.hover).toBe('cap');
  expect(tip.edge).not.toEqual(outside.edge);
  expect(tip.corner).toEqual(outside.corner);
  await page.mouse.click(296, 252);
  expect(await read()).toMatchObject({ hover: 'cap', selection: ['cap'], corner: outside.corner });
});
