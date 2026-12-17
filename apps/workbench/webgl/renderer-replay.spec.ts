import { expect, test } from '@playwright/test';
import { mountRenderer } from './renderer-fixture.js';

test('uploads borrowed arrays without calling their methods or metadata getters', async ({
  page,
}) => {
  await mountRenderer(page);
  const result = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { gl, canvas, backend, trace } = lab;
    await lab.ready;
    // The last vertex would be a primitive restart in a 16-bit element buffer.
    const vertices = new Float32Array(65536 * 8);
    for (let i = 5; i < vertices.length; i += 8) {
      vertices[i] = 1;
    }
    vertices[8] = 1;
    vertices[65535 * 8 + 1] = 1;
    const indices = new Uint16Array([0, 1, 65535]);
    const atlas = lab.atlas();
    const rectangles = new Float32Array([-1, -1, 2, 2]);
    const volume = lab.volume([0, 0, 0, 1, 1, 1], [1, 0, 0, 0]);
    const line = lab.line([[-2, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]]);
    const calls = new Set<string>();
    for (const array of [
      vertices,
      indices,
      atlas.albedo,
      atlas.masks,
      rectangles,
      volume.geometry,
      line.polylines[0]!.segments,
    ]) {
      for (const key of ['length', 'BYTES_PER_ELEMENT', 'includes'] as const) {
        const value = Reflect.get(array, key);
        Object.defineProperty(array, key, {
          get() {
            calls.add(key);
            return value;
          },
        });
      }
    }
    backend.setTemplate('box', { vertices, indices });
    backend.setMaterialAtlas(atlas);
    backend.setChunk('a', {
      ...lab.chunk([volume]),
      ground: [{ rectangles, color: [0, 1, 0, 1] }],
    });
    backend.setOverlay('a', line);
    const sample = () => ({
      widened: trace.writes.some((write) => write.path === 'bufferData' && write.bytes === 12),
      drew: backend.draw(lab.frame(lab.camera('plan', 16), ['a'])),
      error: gl.getError(),
    });
    const first = sample();
    const event = (name: string) =>
      new Promise((resolve) => canvas.addEventListener(name, resolve, { once: true }));
    const ext = gl.getExtension('WEBGL_lose_context')!;
    const lost = event('webglcontextlost');
    ext.loseContext();
    await lost;
    lab.reset();
    await new Promise(requestAnimationFrame);
    const restored = event('webglcontextrestored');
    ext.restoreContext();
    await restored;
    while (backend.state === 'pending') {
      await new Promise(requestAnimationFrame);
    }
    const second = sample();
    backend.dispose();
    return { calls: [...calls], first, second };
  });
  const expected = { widened: true, drew: true, error: 0 };
  expect(result).toEqual({ calls: [], first: expected, second: expected });
});

for (const replay of [false, true]) {
  for (const stage of ['bindBuffer', 'vertexAttribPointer'] as const) {
    test(
      'releases borrowed ground at ' + stage + (replay ? ' during replay' : ' during upload'),
      async ({ page }) => {
        await mountRenderer(page);
        const result = await page.evaluate(
          async ({ replay, stage }) => {
            const lab = window.renderLab;
            const { gl, canvas, backend, trace } = lab;
            await lab.ready;
            function event(name: string) {
              return new Promise((resolve) =>
                canvas.addEventListener(name, resolve, { once: true }),
              );
            }
            const original = [new Float32Array([-2, 0, 1, 1]), new Float32Array([0, 0, 1, 1])];
            const register = () =>
              backend.setChunk('a', {
                ...lab.chunk(),
                ground: original.map((rectangles) => ({ rectangles, color: [1, 0, 0, 1] })),
              });
            const ext = gl.getExtension('WEBGL_lose_context')!;
            if (replay) {
              register();
              const lost = event('webglcontextlost');
              ext.loseContext();
              await lost;
              await new Promise(requestAnimationFrame);
              lab.reset();
            }
            let released = false;
            const previous = gl[stage].bind(gl);
            Object.defineProperty(gl, stage, {
              value(...args: unknown[]) {
                Reflect.apply(previous, gl, args);
                if (
                  !released &&
                  (stage !== 'bindBuffer' || (args[0] === gl.ARRAY_BUFFER && args[1]))
                ) {
                  released = true;
                  backend.setChunk('a', null);
                  structuredClone(original, { transfer: original.map((r) => r.buffer) });
                  // Reuse both the ID and geometry revision.
                  backend.setChunk('a', {
                    ...lab.chunk(),
                    ground: [{ rectangles: new Float32Array([-2, -2, 4, 4]), color: [0, 1, 0, 1] }],
                  });
                }
              },
            });
            if (replay) {
              const restored = event('webglcontextrestored');
              ext.restoreContext();
              await restored;
              while (backend.state === 'pending') {
                await new Promise(requestAnimationFrame);
              }
            } else {
              register();
            }
            const drew = backend.draw(lab.frame(lab.camera('plan', 16), ['a']));
            const pixel = lab.pixel(64, 64);
            backend.dispose();
            const uploads = trace.writes
              .filter((write) => write.path === 'bufferData')
              .map((write) => write.bytes);
            return {
              released,
              uploads,
              drew,
              pixel,
              error: gl.getError(),
              remaining: trace.created.length - trace.deleted.length,
            };
          },
          { replay, stage },
        );
        expect(result).toEqual({
          released: true,
          uploads: stage === 'bindBuffer' ? [16] : [16, 16],
          drew: true,
          pixel: [0, 255, 0, 255],
          error: 0,
          remaining: 0,
        });
      },
    );
  }
}

for (const stage of ['atlas', 'template', 'chunk', 'overlay', 'loss', 'replace'] as const) {
  test('reconciles an interruption during retained scene replay — ' + stage, async ({ page }) => {
    await mountRenderer(page);
    const proof = await page.evaluate(async (stage) => {
      const lab = window.renderLab;
      const { backend, gl, canvas, trace } = lab;
      await lab.ready;
      const marker = () => ({ ...trace.writes.at(-1)! });
      backend.setMaterialAtlas(lab.atlas());
      const atlas = marker();
      backend.setTemplate('box', lab.box());
      const template = marker();
      backend.setTemplate('unused', lab.box());
      const page = lab.chunk([
        {
          ...lab.volume([-1, -1, 0, 2, 2, 1], [1, 1, 1, 0]),
          material: ['plain'],
          bounds: { minU: -1, minV: -1, minZ: 0, maxU: 1, maxV: 1, maxHeightZ: 1 },
        },
      ]);
      backend.setChunk('edited', page);
      const chunk = marker();
      function line(y: number, rows = 1) {
        return {
          ...lab.line(
            Array.from({ length: rows }, () => [-2, y, 0, 2, y, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]),
            3,
          ),
          revision: y + 4,
        };
      }
      for (const id of ['removed', 'clear', 'moved', 'target']) {
        backend.setChunk(id, id === 'removed' ? page : lab.chunk());
        backend.setOverlay(id, line(-2, id === 'target' ? 3 : 1));
      }
      const overlay = marker();
      const trigger = { atlas, template, chunk, overlay, loss: overlay, replace: overlay }[stage];
      function event(name: string) {
        return new Promise((resolve) => canvas.addEventListener(name, resolve, { once: true }));
      }
      const ext = gl.getExtension('WEBGL_lose_context')!;
      const lost = event('webglcontextlost');
      ext.loseContext();
      await lost;
      await new Promise(requestAnimationFrame);
      lab.reset();
      let interrupted = false;
      const duringLoss = event('webglcontextlost');
      lab.afterUpload = ({ path, bytes }) => {
        if (path !== trigger.path || bytes !== trigger.bytes) {
          return;
        }
        delete lab.afterUpload;
        interrupted = true;
        if (stage === 'loss') {
          gl.getExtension('WEBGL_lose_context')!.loseContext();
        } else if (stage !== 'replace') {
          backend.dispose();
        } else {
          backend.setChunk('removed', null);
          backend.setTemplate('unused', null);
          backend.setOverlay('clear', null);
          backend.setOverlay('moved', line(1));
          backend.setOverlay('target', line(2));
          backend.setChunk('added', lab.chunk());
          backend.setOverlay('added', line(3));
          const next = lab.atlas();
          backend.setMaterialAtlas({
            ...next,
            materials: next.materials.map((m) => (m.id === 'neighbor' ? { ...m, id: 'new' } : m)),
          });
          backend.patchInstances('edited', [{ batch: 0, offset: 0, materials: ['new'] }]);
        }
      };
      const restored = event('webglcontextrestored');
      ext.restoreContext();
      await restored;
      while (backend.state === 'pending') {
        await new Promise(requestAnimationFrame);
      }
      if (stage === 'loss' && interrupted) {
        await duringLoss;
      }
      const clean = gl.isContextLost() || lab.bindingsClear();
      const state = backend.state;
      const samples = [];
      if (stage === 'replace' && state === 'ready') {
        backend.setChunk('removed', lab.chunk());
        for (const id of ['removed', 'clear', 'moved', 'target', 'added', 'edited']) {
          if (!backend.draw(lab.frame(lab.camera('plan', 16), [id]))) {
            throw Error('Replay failed: ' + id);
          }
          samples.push(
            [-2, 0, 1, 2, 3].map((y) =>
              lab
                .pixel(64, 64 + y * 16)
                .slice(0, 3)
                .join(','),
            ),
          );
        }
        backend.dispose();
      }
      return {
        interrupted,
        state,
        clean,
        error: backend.error?.message ?? null,
        glError: gl.isContextLost() ? 0 : gl.getError(),
        samples,
        created: trace.created.sort(),
        deleted: trace.deleted.sort(),
      };
    }, stage);
    expect(proof.interrupted).toBe(true);
    expect(proof.error).toBeNull();
    expect(proof.glError).toBe(0);
    expect(proof.clean).toBe(true);
    expect(proof.state).toBe(
      stage === 'loss' ? 'lost' : stage === 'replace' ? 'ready' : 'disposed',
    );
    if (stage !== 'loss') {
      expect(proof.deleted).toEqual(proof.created);
    }
    if (stage === 'replace') {
      const black = '0,0,0';
      const white = '255,255,255';
      const none = [black, black, black, black, black];
      expect(proof.samples.slice(0, 5)).toEqual([
        none,
        none,
        [black, black, white, black, black],
        [black, black, black, white, black],
        [black, black, black, black, white],
      ]);
      expect(proof.samples[5]![1]).toBe('255,0,255');
    }
  });
}

for (const stage of [
  'shrink',
  'replay shrink',
  'bindVertexArray',
  'getError',
  'getExtension',
] as const) {
  test('honors an overlay removal during ' + stage, async ({ page }) => {
    await mountRenderer(page);
    const proof = await page.evaluate(async (stage) => {
      const lab = window.renderLab;
      const { backend, gl, canvas, trace } = lab;
      await lab.ready;
      function line(y: number) {
        return lab.line([[-2, y, 0, 2, y, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]], 3);
      }
      const shrink = stage === 'shrink' || stage === 'replay shrink';
      const target = shrink ? 'a' : 'b';
      backend.setChunk('a', lab.chunk());
      backend.setChunk('b', lab.chunk());
      const batch = line(0).polylines[0]!;
      backend.setOverlay('a', { revision: 1, dynamic: true, polylines: [batch, batch] });
      backend.setOverlay('b', line(2));
      const last = trace.writes.at(-1)!.bytes;
      const smaller = { ...line(1), revision: 2, dynamic: true };
      let removed: string | undefined;
      function removeDuring(
        method: 'deleteBuffer' | 'bindVertexArray' | 'getError' | 'getExtension',
      ) {
        const original = gl[method].bind(gl);
        Object.defineProperty(gl, method, {
          configurable: true,
          value: new Proxy(original, {
            apply(fn, receiver, args) {
              const result: unknown = Reflect.apply(fn, receiver, args);
              if (method !== 'bindVertexArray' || args[0] === null) {
                Object.defineProperty(gl, method, { value: original });
                removed = backend.state;
                backend.setOverlay(target, null);
              }
              return result;
            },
          }),
        });
      }
      if (stage === 'shrink') {
        removeDuring('deleteBuffer');
        backend.setOverlay('a', smaller);
      } else {
        const event = (name: string) =>
          new Promise((resolve) => canvas.addEventListener(name, resolve, { once: true }));
        const ext = gl.getExtension('WEBGL_lose_context')!;
        const lost = event('webglcontextlost');
        ext.loseContext();
        await lost;
        await new Promise(requestAnimationFrame);
        lab.reset();
        lab.afterUpload = ({ path, bytes }) => {
          if (path === 'bufferData' && bytes === last) {
            delete lab.afterUpload;
            if (stage === 'replay shrink') {
              backend.setOverlay('a', smaller);
              lab.afterUpload = (write) => {
                if (write.path === 'bufferSubData') {
                  delete lab.afterUpload;
                  removeDuring('deleteBuffer');
                }
              };
            } else {
              removeDuring(stage);
            }
          }
        };
        const restored = event('webglcontextrestored');
        ext.restoreContext();
        await restored;
        while (backend.state === 'pending') {
          await new Promise(requestAnimationFrame);
        }
      }
      function sample() {
        if (!backend.draw(lab.frame(lab.camera('plan', 16), [target]))) {
          throw Error('Draw failed');
        }
        return [64, 80, 96].map((y) => lab.pixel(64, y)[0]);
      }
      const first = sample();
      backend.setOverlay(target, null);
      const second = sample();
      backend.setChunk(target, null);
      backend.setChunk(target, lab.chunk());
      const reused = sample();
      const state = backend.state;
      backend.dispose();
      return {
        removed,
        first,
        second,
        reused,
        state,
        created: trace.created.sort(),
        deleted: trace.deleted.sort(),
      };
    }, stage);
    expect(proof).toMatchObject({
      removed: stage === 'shrink' ? 'ready' : 'pending',
      first: [0, 0, 0],
      second: [0, 0, 0],
      reused: [0, 0, 0],
      state: 'ready',
    });
    expect(proof.deleted).toEqual(proof.created);
  });
}
