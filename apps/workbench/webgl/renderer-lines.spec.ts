import { expect, test } from '@playwright/test';
import { mountRenderer } from './renderer-fixture.js';

test('draws all ground before drawing corridors across chunk boundaries', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    lab.resize(100, 100);
    const line = lab.line([[2, 16, 0, 14, 16, 0, 0, 0, 0, 0, 0, 0, 0]], 8, [1, 0, 0, 1]);
    lab.backend.setChunk('first', {
      ...lab.chunk(),
      ground: [{ rectangles: new Float32Array([0, 0, 8, 32]), color: [0, 0, 1, 1] }],
      polylines: line.polylines,
    });
    lab.backend.setChunk('second', {
      ...lab.chunk([], 8, 0),
      ground: [{ rectangles: new Float32Array([0, 0, 8, 32]), color: [0, 1, 0, 1] }],
    });
    const camera = lab.camera('plan', 8, 8, 16);
    return [
      ['first', 'second'],
      ['second', 'first'],
    ].map((ids) => {
      lab.backend.draw(lab.frame(camera, ids));
      return [lab.pixel(50, 48), lab.pixel(50, 52), lab.pixel(25, 30), lab.pixel(75, 30)];
    });
  });
  const expected = [
    [255, 0, 0, 255],
    [255, 0, 0, 255],
    [0, 0, 255, 255],
    [0, 255, 0, 255],
  ];
  expect(proof).toEqual([expected, expected]);
});

for (const mode of ['plan', 'isometric'] as const) {
  test(`keeps CSS line widths, shared bevels and dash phase in ${mode} at DPR 1 and 2`, async ({
    page,
  }) => {
    await mountRenderer(page);
    const samples = await page.evaluate(async (mode) => {
      const lab = window.renderLab;
      const { backend } = lab;
      await lab.ready;
      const results = [];
      for (const dpr of [1, 2]) {
        lab.resize(128, 128, dpr);
        const camera = lab.camera(mode, mode === 'plan' ? 15.5 : 31, -0.015625, 0.015625);
        const project = (u: number, v: number) => camera.project(u, v, 0, { x: 0, y: 0 });
        const at = (x: number, y: number) =>
          lab.pixel(Math.floor(x * dpr), Math.floor(y * dpr))[0]!;
        const from = project(-2, 0),
          to = project(0, 0);
        const length = Math.hypot(to.x - from.x, to.y - from.y);
        const dx = (to.x - from.x) / length,
          dy = (to.y - from.y) / length;
        const profile = (t: number, across: number) =>
          at(from.x + t * dx - across * dy, from.y + t * dy + across * dx);
        const frame = lab.frame(camera, ['whole']);
        const hair = lab.line([[-2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]], 0.2);
        backend.setChunk('whole', { ...lab.chunk(), polylines: hair.polylines });
        backend.draw(frame);
        const hairline = [profile(14, 0), profile(14, 1.8)];
        backend.setChunk('whole', {
          ...lab.chunk(),
          geometryRevision: 1,
          polylines: [
            {
              ...hair.polylines[0]!,
              width: 8.25,
            },
          ],
        });
        backend.draw(frame);
        const wide = [profile(14, 0), profile(14, 3.25), profile(14, 5.5)];
        const antialias = Array.from({ length: 19 }, (_, i) => profile(14, 3 + i / 8)).some(
          (value) => value > 0 && value < 255,
        );

        const joins = [];
        for (const turn of [false, true]) {
          for (const reversed of [false, true]) {
            const a: [number, number] = reversed ? (turn ? [0, 2] : [2, 0]) : [-2, 0];
            const b: [number, number] = reversed ? [-2, 0] : turn ? [0, 2] : [2, 0];
            const first = [...a, 0, 0, 0, 0, 0, 0, 0, b[0], b[1], 0, 0];
            const second = [0, 0, 0, ...b, 0, -a[0], -a[1], 0, 0, 0, 0, 2];
            const base = lab.line([first, second], 8, [1, 1, 1, 0.5]).polylines[0]!;
            for (const dash of [undefined, { onCss: 7, offCss: 5 }]) {
              const batch = dash ? { ...base, dash } : base;
              // Place the second section in a different origin without moving its join.
              const shifted = second.slice();
              shifted[0] = shifted[0]! - 1;
              shifted[1] = shifted[1]! + 1;
              shifted[3] = shifted[3]! - 1;
              shifted[4] = shifted[4]! + 1;
              backend.setChunk('whole', null);
              backend.setChunk('whole', { ...lab.chunk(), polylines: [batch] });
              backend.draw(frame);
              const whole = lab.image();
              const pivot = at(to.x, to.y);
              const firstDash = reversed
                ? undefined
                : [profile(3, 0), profile(9, 0), profile(15, 0)];
              backend.setChunk('first', null);
              backend.setChunk('second', null);
              backend.setChunk('first', {
                ...lab.chunk(),
                polylines: [{ ...batch, segments: new Float32Array(first) }],
              });
              backend.setChunk('second', {
                ...lab.chunk([], 1, -1),
                polylines: [{ ...batch, segments: new Float32Array(shifted) }],
              });
              backend.draw(lab.frame(camera, ['second', 'first']));
              const split = lab.image();
              joins.push({
                same: split.every((value, i) => Math.abs(value - whole[i]!) <= 1),
                dash: Boolean(dash),
                pivot,
                firstDash,
              });
            }
          }
        }
        backend.setChunk('whole', null);
        results.push({ hairline, wide, antialias, joins });
      }
      return results;
    }, mode);
    for (const sample of samples) {
      expect(sample.hairline[0]).toBeGreaterThan(120);
      expect(sample.hairline[1]).toBe(0);
      expect(sample.wide[0]).toBe(255);
      expect(sample.wide[1]).toBeGreaterThan(230);
      expect(sample.wide[2]).toBe(0);
      expect(sample.antialias).toBe(true);
      for (const join of sample.joins) {
        expect(join.same).toBe(true);
        if (!join.dash) {
          expect(Math.abs(join.pivot - 188)).toBeLessThanOrEqual(2);
        } else if (join.firstDash) {
          expect(join.firstDash[0]).toBeGreaterThanOrEqual(186);
          expect(join.firstDash[1]).toBe(0);
          expect(join.firstDash[2]).toBeGreaterThanOrEqual(186);
        }
      }
    }
  });
}
