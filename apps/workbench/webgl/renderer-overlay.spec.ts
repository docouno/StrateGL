import { expect, test } from '@playwright/test';
import { mountRenderer } from './renderer-fixture.js';

test('updates a dynamic overlay range in place and stops drawing removed rows', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    const { backend, trace } = lab;
    const camera = lab.camera('plan', 16);
    function overlay(revision: number, rows: number[]) {
      const lines = rows.map((v) => [-2, v, 0, 2, v, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
      backend.setOverlay('overlay', {
        ...lab.line(lines, 3, [0, 1, 0, 1]),
        dynamic: true,
        revision,
      });
    }
    function sample() {
      backend.draw(lab.frame(camera, ['overlay']));
      return [-2, 0, 1, 2].map((v) => lab.pixel(64, 64 + v * 16)[1]);
    }
    backend.setChunk('overlay', lab.chunk());
    lab.reset();
    overlay(1, [-2, 0, 2]);
    const handle = trace.writes[0]!.handle;
    const before = sample();
    lab.reset();
    overlay(2, [-2, 1, 2]);
    const moved = sample();
    const move = {
      writes: [...trace.writes],
      offsets: [...trace.bufferOffsets],
      created: [...trace.created],
      deleted: [...trace.deleted],
    };
    lab.reset();
    overlay(3, [-2, 1]);
    const removed = sample();
    return { before, moved, removed, handle, move, removeWrites: trace.writes };
  });
  expect(proof.before).toEqual([255, 255, 0, 255]);
  expect(proof.moved).toEqual([255, 0, 255, 255]);
  expect(proof.removed).toEqual([255, 0, 255, 0]);
  expect(proof.move.writes).toEqual([
    { handle: proof.handle, path: 'bufferSubData', bytes: expect.any(Number) },
  ]);
  expect(proof.move.writes[0]!.bytes).toBeLessThanOrEqual(36 * Float32Array.BYTES_PER_ELEMENT);
  expect(proof.move.offsets[0]).toBeGreaterThanOrEqual(36 * Float32Array.BYTES_PER_ELEMENT);
  expect(proof.move.created).toEqual([]);
  expect(proof.move.deleted).toEqual([]);
  expect(proof.removeWrites).toEqual([]);
});
