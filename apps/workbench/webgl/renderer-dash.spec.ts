import { expect, test } from '@playwright/test';
import { mountRenderer } from './renderer-fixture.js';

test('keeps dash pixels at the middle and far end of a million-step line', async ({ page }) => {
  await mountRenderer(page);
  const failures = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    const size = 64;
    const length = 1_000_000;
    const prefix = 19.25;
    const originU = 1_000_000.25;
    const originV = -750_000.125;
    const failures: string[] = [];
    for (const [du, dv] of [
      [1, 0],
      [0, -1],
    ] as const) {
      const start = [originU, originV, 0];
      const end = [originU + du * length, originV + dv * length, 0];
      const line = lab.line([[...start, ...end, 0, 0, 0, 0, 0, 0, prefix, 0, 1]]);
      lab.backend.setChunk('route', null);
      lab.backend.setChunk('route', {
        ...lab.chunk([], originU, originV),
        polylines: [{ ...line.polylines[0]!, dash: { onCss: 8, offCss: 8 } }],
      });
      for (const mode of ['plan', 'isometric'] as const) {
        const iso = mode === 'isometric';
        const axisLength = iso ? Math.sqrt(1.25) : 1;
        const dx = (iso ? du - dv : du) / axisLength;
        const dy = (iso ? (du + dv) / 2 : dv) / axisLength;
        for (const [zoom, dpr] of [
          [256.25, 1],
          [4096, 2],
        ] as const) {
          lab.resize(size, size, dpr);
          for (const steps of [length / 2 + 0.125, length]) {
            const camera = lab.camera(mode, zoom, originU + du * steps, originV + dv * steps);
            const pitch = camera.cellPitchCss();
            lab.backend.draw(lab.frame(camera, ['route']));
            const image = lab.image();
            let errors = 0;
            for (let y = 0; y < size * dpr; y++) {
              for (let x = 0; x < size * dpr; x++) {
                const u = (x + 0.5) / dpr - size / 2;
                const v = size / 2 - (y + 0.5) / dpr;
                const along = u * dx + v * dy;
                if (Math.abs(v * dx - u * dy) > 2 || along > (length - steps) * pitch - 1) {
                  continue;
                }
                const phase = ((prefix + steps) * pitch + along) % 16;
                // Skip the antialiased edge of each dash.
                if (Math.min(phase % 8, 8 - (phase % 8)) < 1) {
                  continue;
                }
                if (image[(y * size * dpr + x) * 4] !== (phase < 8 ? 255 : 0)) {
                  errors++;
                }
              }
            }
            if (errors) {
              failures.push(
                `${mode}, axis ${du}/${dv}, zoom ${zoom}, step ${steps}: ${errors} pixels`,
              );
            }
          }
        }
      }
    }
    return failures;
  });
  expect(failures).toEqual([]);
});
