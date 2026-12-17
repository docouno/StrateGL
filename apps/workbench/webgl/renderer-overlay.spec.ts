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

for (const path of ['bufferData', 'bufferSubData']) {
  test(
    'interrupts a dynamic overlay during ' + path + ' without leaking its tail',
    async ({ page }) => {
      await mountRenderer(page);
      const results = await page.evaluate(async (path) => {
        const lab = window.renderLab;
        const { backend, gl, trace } = lab;
        await lab.ready;
        function overlay(revision: number, rows = 1) {
          const batch = lab.line(
            Array.from({ length: rows }, () => [
              -2,
              revision - 1,
              0,
              2,
              revision - 1,
              0,
              0,
              0,
              0,
              0,
              0,
              0,
              0,
              0,
              1,
            ]),
          ).polylines[0]!;
          return { revision, dynamic: true, polylines: [batch, batch, batch] };
        }
        const results = [];
        for (const operation of ['clear', 'replace', 'remove']) {
          backend.setChunk('a', lab.chunk());
          backend.setOverlay('a', overlay(1));
          const start = trace.writes.length;
          lab.afterUpload = (write) => {
            if (write.path !== path) {
              return;
            }
            delete lab.afterUpload;
            if (operation === 'remove') {
              backend.setChunk('a', null);
            } else {
              backend.setOverlay('a', operation === 'clear' ? null : overlay(3));
            }
          };
          backend.setOverlay('a', overlay(2, path === 'bufferData' ? 12 : 1));
          const clean = lab.bindingsClear();
          const writes = trace.writes.length - start;
          if (operation === 'remove') {
            backend.setChunk('a', lab.chunk());
          }
          backend.draw(lab.frame(lab.camera('plan', 16), ['a']));
          const pixels = [64, 80, 96].map((y) => lab.pixel(64, y)[0]);
          results.push({ clean, writes, pixels, state: backend.state, error: gl.getError() });
          backend.setChunk('a', null);
        }
        backend.dispose();
        return { results, created: trace.created.sort(), deleted: trace.deleted.sort() };
      }, path);
      const clear = { clean: true, writes: 1, pixels: [0, 0, 0], state: 'ready', error: 0 };
      expect(results.results).toEqual([clear, { ...clear, writes: 4, pixels: [0, 0, 255] }, clear]);
      expect(results.deleted).toEqual(results.created);
    },
  );
}

test('rebinds the interrupted mesh after uploading a different chunk or overlay', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    const { backend, gl, trace } = lab;
    const results = [];
    for (const kind of ['overlay', 'chunk']) {
      const line = lab.line([[-2, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]]);
      backend.setChunk('a', lab.chunk());
      backend.setChunk('b', lab.chunk());
      lab.afterUpload = () => {
        delete lab.afterUpload;
        if (kind === 'overlay') {
          backend.setOverlay('b', line);
        } else {
          backend.setChunk('b', { ...lab.chunk(), geometryRevision: 1, polylines: line.polylines });
        }
      };
      backend.setOverlay('a', line);
      const clean = lab.bindingsClear();
      const drew = backend.draw(lab.frame(lab.camera('plan', 16), ['a']));
      results.push({
        clean,
        drew,
        pixel: lab.pixel(64, 64)[0],
        error: gl.getError(),
        state: backend.state,
      });
      backend.setChunk('a', null);
      backend.setChunk('b', null);
    }
    backend.dispose();
    return { results, created: trace.created.sort(), deleted: trace.deleted.sort() };
  });
  const expected = { clean: true, drew: true, pixel: 255, error: 0, state: 'ready' };
  expect(proof.results).toEqual([expected, expected]);
  expect(proof.deleted).toEqual(proof.created);
});

for (const operation of ['dispose', 'dispose during bind', 'dispose during setup', 'loss']) {
  test('keeps standalone overlay ' + operation + ' terminal during upload', async ({ page }) => {
    await mountRenderer(page);
    const proof = await page.evaluate(async (operation) => {
      const lab = window.renderLab;
      const { backend, trace, gl, canvas } = lab;
      await lab.ready;
      backend.setChunk('a', lab.chunk());
      if (operation === 'loss') {
        lab.reset();
      }
      const lost = new Promise((resolve) =>
        canvas.addEventListener('webglcontextlost', resolve, { once: true }),
      );
      if (operation === 'dispose during bind') {
        const bind = gl.bindBuffer.bind(gl);
        gl.bindBuffer = (target, buffer) => {
          gl.bindBuffer = bind;
          backend.dispose();
          bind(target, buffer);
        };
      } else if (operation === 'dispose during setup') {
        const pointer = gl.vertexAttribPointer.bind(gl);
        gl.vertexAttribPointer = (...args) => {
          gl.vertexAttribPointer = pointer;
          pointer(...args);
          backend.dispose();
        };
      } else {
        lab.afterUpload = () => {
          delete lab.afterUpload;
          if (operation === 'dispose') {
            backend.dispose();
          } else {
            gl.getExtension('WEBGL_lose_context')!.loseContext();
          }
        };
      }
      backend.setOverlay('a', lab.line([[-1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]]));
      if (operation === 'loss') {
        await lost;
      }
      return {
        states: lab.states,
        error: backend.error,
        clean: gl.isContextLost() || (lab.bindingsClear() && gl.getError() === 0),
        created: trace.created.sort(),
        deleted: trace.deleted.sort(),
      };
    }, operation);
    expect(proof.states).toEqual(['ready', operation === 'loss' ? 'lost' : 'disposed']);
    expect(proof.error).toBeNull();
    expect(proof.clean).toBe(true);
    expect(proof.deleted).toEqual(proof.created);
    if (operation === 'loss') {
      expect(proof.created).toHaveLength(2);
    }
  });
}
