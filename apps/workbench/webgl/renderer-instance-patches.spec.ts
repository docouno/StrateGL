import { expect, test } from '@playwright/test';
import { mountRenderer } from './renderer-fixture.js';

test('keeps one shared material current when a hidden batch grows to capacity', async ({
  page,
}) => {
  await mountRenderer(page);
  const result = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { backend, gl, trace } = lab;
    await lab.ready;
    backend.setTemplate('box', lab.box());
    const atlas = lab.atlas();
    backend.setMaterialAtlas(atlas);
    lab.reset();
    const instances = [-2, -1, 0, 1, 2, 0, -1, -1, 0, 1, 2, 0, 0, -1, 0, 1, 2, 0];
    backend.setChunk(
      'page',
      lab.chunk([
        {
          ...lab.volume(
            [...instances.slice(0, 6), ...new Array<number>(12).fill(0)],
            [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0],
          ),
          bounds: { minU: -2, minV: -1, minZ: 0, maxU: 1, maxV: 1, maxHeightZ: 0 },
        },
      ]),
    );
    const buffers = trace.writes.filter((w) => w.path === 'bufferData').map((w) => w.bytes);
    const frame = lab.frame(lab.camera('plan', 16), ['page']);
    const pixels = () => {
      backend.draw(frame);
      return [40, 56, 72].map((x) => lab.pixel(x, 64));
    };
    const first = pixels()[0];
    backend.patchInstances('page', [{ batch: 0, offset: 0, geometry: new Float64Array(6) }]);
    lab.reset();
    const materials = atlas.materials.map((m) => (m.id === 'plain' ? { ...m, x: 1 } : m));
    backend.setMaterialAtlas({ ...atlas, materials });
    const edits = trace.writes.filter((w) => w.path === 'bufferSubData').map((w) => w.bytes);
    backend.patchInstances('page', [
      { batch: 0, offset: 0, geometry: new Float64Array(instances) },
    ]);
    const replaced = pixels();
    backend.setMaterialAtlas(atlas);
    lab.reset();
    const restored = pixels();
    return {
      buffers,
      edits,
      first,
      replaced,
      restored,
      writes: trace.writes,
      error: gl.getError(),
    };
  });
  // Three instance records (15 geometry + 4 tint floats), one UV rectangle.
  expect(result.buffers).toEqual([(3 * 19 + 4) * 4]);
  expect(result.edits).toEqual([16]);
  expect(result.first).toEqual([255, 0, 0, 255]);
  expect(result.replaced).toEqual(Array(3).fill([128, 128, 128, 255]));
  expect(result.restored).toEqual([
    [255, 0, 0, 255],
    [0, 255, 0, 255],
    [0, 0, 255, 255],
  ]);
  expect(result.writes).toEqual([]);
  expect(result.error).toBe(0);
});

test('patches ordered instance streams transactionally and replays their latest values', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { backend, canvas, gl, trace } = lab;
    await lab.ready;
    backend.setTemplate('box', lab.box());
    backend.setMaterialAtlas(lab.atlas());
    const overlapping = [0, -1, 0, 1, 2, 0];
    backend.setChunk(
      'page',
      lab.chunk([
        {
          ...lab.volume(
            [-2, -1, 0, 1, 2, 0, ...overlapping, ...overlapping],
            [1, 0, 0, 0, 0, 1, 0, 0, 1, 1, 1, 0],
          ),
          material: ['plain', 'plain', 'neighbor'],
          bounds: { minU: -2, minV: -1, minZ: 0, maxU: 1, maxV: 1, maxHeightZ: 0 },
        },
      ]),
    );
    const frame = lab.frame(lab.camera('plan', 16), ['page']);
    const pixel = () => {
      backend.draw(frame);
      return lab.pixel(72, 64);
    };
    const first = pixel();
    const oneDraw = trace.instances.length === 1 && trace.instances[0] === 3;
    lab.reset();
    let rejected = false;
    try {
      backend.patchInstances('page', [
        { batch: 0, offset: 0, attributes: new Float32Array([0, 1, 0, 0]) },
        { batch: 0, offset: 1, materials: ['unknown'] },
      ]);
    } catch (error) {
      rejected = error instanceof RangeError;
    }
    const invalidWrites = trace.writes.length;
    backend.patchInstances('page', [
      { batch: 0, offset: 1, attributes: new Float32Array([0, 0, 1, 0]) },
    ]);
    const tinted = pixel();
    const unchangedNeighbor = lab.pixel(40, 64);
    backend.patchInstances('page', [{ batch: 0, offset: 1, materials: ['glow'] }]);
    const updatedMaterial = pixel();
    backend.patchInstances('page', [{ batch: 0, offset: 1, geometry: new Float64Array(6) }]);
    const revealed = pixel();
    const remaining = trace.instances.at(-1);
    const writes = trace.writes.map(({ path, bytes }) => [path, bytes]);
    const offsets = trace.bufferOffsets.slice();
    const allocations = trace.created.length + trace.deleted.length;

    const losing = new Promise((resolve) =>
      canvas.addEventListener('webglcontextlost', resolve, { once: true }),
    );
    const loss = gl.getExtension('WEBGL_lose_context')!;
    loss.loseContext();
    await losing;
    lab.reset();
    backend.patchInstances('page', [
      {
        batch: 0,
        offset: 1,
        geometry: new Float64Array(overlapping),
        attributes: new Float32Array([1, 1, 0, 0]),
        materials: ['plain'],
      },
    ]);
    const writesWhileLost = trace.writes.length;
    const restoring = new Promise((resolve) =>
      canvas.addEventListener('webglcontextrestored', resolve, { once: true }),
    );
    await new Promise(requestAnimationFrame);
    loss.restoreContext();
    await restoring;
    return {
      first,
      oneDraw,
      rejected,
      invalidWrites,
      tinted,
      unchangedNeighbor,
      updatedMaterial,
      revealed,
      remaining,
      writes,
      offsets,
      allocations,
      writesWhileLost,
    };
  });
  expect(proof).toEqual({
    first: [0, 255, 0, 255],
    oneDraw: true,
    rejected: true,
    invalidWrites: 0,
    tinted: [0, 0, 255, 255],
    unchangedNeighbor: [255, 0, 0, 255],
    updatedMaterial: [128, 128, 128, 255],
    revealed: [255, 0, 255, 255],
    remaining: 2,
    writes: [
      ['bufferSubData', 16],
      ['bufferSubData', 16],
      ['bufferSubData', 120],
      ['bufferSubData', 32],
      ['bufferSubData', 32],
    ],
    // Three reserved rows: geometry starts at 0, tint at 180 and atlas UVs at 228 bytes.
    offsets: [196, 244, 0, 180, 228],
    allocations: 0,
    writesWhileLost: 0,
  });
  await expect.poll(() => page.evaluate(() => window.renderLab.backend.state)).toBe('ready');
  const restored = await page.evaluate(() => {
    const lab = window.renderLab;
    const frame = lab.frame(lab.camera('plan', 16), ['page']);
    const drew = lab.backend.draw(frame);
    const pixel = lab.pixel(72, 64);
    const unchangedNeighbor = lab.pixel(40, 64);
    const atlas = lab.atlas();
    const materials = atlas.materials.map((region) =>
      region.id === 'plain' ? { ...region, x: 1 } : region,
    );
    lab.backend.setMaterialAtlas({ ...atlas, materials });
    lab.backend.draw(frame);
    return {
      drew,
      pixel,
      unchangedNeighbor,
      replacedAtlas: lab.pixel(72, 64),
      error: lab.gl.getError(),
    };
  });
  expect(restored).toEqual({
    drew: true,
    pixel: [255, 255, 0, 255],
    unchangedNeighbor: [255, 0, 0, 255],
    replacedAtlas: [128, 128, 128, 255],
    error: 0,
  });
});

for (const stage of [
  'chunk',
  'atlas',
  'replay',
  'attributes',
  'template',
  'pixels',
  'retired',
] as const) {
  test('keeps instance data valid across a nested update — ' + stage, async ({ page }) => {
    await mountRenderer(page);
    const result = await page.evaluate(async (stage) => {
      const lab = window.renderLab;
      const { backend, canvas, gl, trace } = lab;
      await lab.ready;
      backend.setTemplate('box', lab.box());
      backend.setMaterialAtlas(lab.atlas());
      const target = {
        ...lab.volume([-1, -1, 0, 2, 2, 1], [1, 1, 1, 0]),
        material: ['plain'],
        bounds: { minU: -1, minV: -1, minZ: 0, maxU: 1, maxV: 1, maxHeightZ: 1 },
      };
      const chunk = lab.chunk([lab.volume([-3, -1, 0, 1, 2, 1], [1, 1, 1, 0]), target]);
      backend.setChunk('page', chunk);
      const frame = lab.frame(lab.camera('plan', 16), ['page']);
      const uploads = () => trace.writes.filter((write) => write.path === 'bufferData').length;
      const initialUploads = uploads();
      const atlas = lab.atlas();
      const next = {
        ...atlas,
        materials: atlas.materials.map((m) => (m.id === 'neighbor' ? { ...m, id: 'new' } : m)),
      };
      let interrupted = false;
      function edit() {
        interrupted = true;
        if (stage === 'chunk') {
          backend.setChunk('page', { ...chunk, geometryRevision: chunk.geometryRevision + 1 });
        }
        if (stage === 'chunk' || stage === 'atlas' || stage === 'replay') {
          backend.setMaterialAtlas(next);
          backend.patchInstances('page', [{ batch: 1, offset: 0, materials: ['new'] }]);
          return;
        }
        if (stage === 'template') {
          const box = lab.box();
          backend.setTemplate('temp', box);
          backend.setTemplate('temp', null);
          structuredClone(box, { transfer: [box.vertices.buffer, box.indices.buffer] });
        } else if (stage === 'pixels') {
          const temp = lab.atlas();
          backend.setMaterialAtlas(temp);
          backend.setMaterialAtlas(atlas);
          structuredClone(temp, { transfer: [temp.albedo.buffer, temp.masks.buffer] });
        } else if (stage === 'retired') {
          // Both the registration and its patch expire before the queue drains.
          backend.setChunk('temp', lab.chunk([target]));
          backend.patchInstances('temp', [{ batch: 0, offset: 0, materials: ['neighbor'] }]);
          backend.setChunk('temp', null);
        }
        const attributes = new Float32Array([1, 0, 0, 0]);
        backend.patchInstances('page', [{ batch: 1, offset: 0, attributes }]);
        structuredClone(attributes, { transfer: [attributes.buffer] });
      }
      if (stage === 'replay') {
        const event = (name: string) =>
          new Promise((resolve) => canvas.addEventListener(name, resolve, { once: true }));
        const ext = gl.getExtension('WEBGL_lose_context')!;
        const lost = event('webglcontextlost');
        ext.loseContext();
        await lost;
        await new Promise(requestAnimationFrame);
        lab.reset();
        // Change the second batch while the first one's VAO is being configured.
        const pointer = gl.vertexAttribPointer.bind(gl);
        gl.vertexAttribPointer = (...args) => {
          pointer(...args);
          gl.vertexAttribPointer = pointer;
          edit();
        };
        const restored = event('webglcontextrestored');
        ext.restoreContext();
        await restored;
        while (backend.state === 'pending') {
          await new Promise(requestAnimationFrame);
        }
      } else if (stage === 'atlas') {
        const temp = lab.atlas();
        lab.afterUpload = () => {
          delete lab.afterUpload;
          edit();
          structuredClone(temp, { transfer: [temp.albedo.buffer, temp.masks.buffer] });
        };
        backend.setMaterialAtlas(temp);
      } else {
        const draw = gl.drawElementsInstanced.bind(gl);
        Object.defineProperty(gl, 'drawElementsInstanced', {
          value(...args: Parameters<typeof draw>) {
            draw(...args);
            Object.defineProperty(gl, 'drawElementsInstanced', { value: draw });
            edit();
          },
        });
        backend.draw(frame);
      }
      const drew = backend.draw(frame);
      const first = lab.pixel(64, 64);
      backend.setMaterialAtlas(next);
      const drewAgain = backend.draw(frame);
      const second = lab.pixel(64, 64);
      const state = backend.state;
      backend.dispose();
      return {
        interrupted,
        newUploads: uploads() - initialUploads,
        drew,
        first,
        drewAgain,
        second,
        state,
        error: gl.getError(),
        created: trace.created.sort(),
        deleted: trace.deleted.sort(),
      };
    }, stage);
    const pixel =
      stage === 'chunk' || stage === 'atlas' || stage === 'replay'
        ? [255, 0, 255, 255]
        : [255, 0, 0, 255];
    expect(result).toMatchObject({
      interrupted: true,
      drew: true,
      first: pixel,
      drewAgain: true,
      second: pixel,
      state: 'ready',
      error: 0,
    });
    if (stage === 'retired') {
      expect(result.newUploads).toBe(0);
    }
    expect(result.deleted).toEqual(result.created);
  });
}
