import { expect, test } from '@playwright/test';
import { mountRenderer } from './renderer-fixture.js';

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
