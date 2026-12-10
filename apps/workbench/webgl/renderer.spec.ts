import { expect, test } from '@playwright/test';
import type { ViewMode } from 'strategl';
import { mountRenderer } from './renderer-fixture.js';

test('retains the geometry and attributes of 10,000 instances across camera frames', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { trace, backend, gl } = lab;
    backend.setTemplate('box', lab.box());
    backend.setMaterialAtlas(lab.atlas());
    let geometryReads = 0;
    for (let chunk = 0; chunk < 2; chunk++) {
      const geometry: number[] = [];
      const attributes: number[] = [];
      for (let row = 0; row < 50; row++) {
        for (let col = 0; col < 100; col++) {
          geometry.push(col, row, 0, 0.75, 0.75, 0.75);
          attributes.push(1, chunk, 0, 0);
        }
      }
      const batch = lab.volume(geometry, attributes);
      backend.setChunk(
        String(chunk),
        lab.chunk(
          [
            {
              ...batch,
              get geometry() {
                geometryReads++;
                return batch.geometry;
              },
            },
          ],
          0,
          chunk * 50,
        ),
      );
    }
    await lab.ready;
    const camera = lab.camera('plan', 1.15, 50, 50);
    const frame = lab.frame(camera, ['0', '1']);
    backend.draw(frame);
    const first = lab.image();
    const firstWrites = trace.writes.slice();
    const initialInstances = trace.instances.slice();
    geometryReads = 0;
    const frames = [];
    for (let i = 0; i < 6; i++) {
      lab.reset();
      if (i % 2 === 0) {
        camera.panBy(1.25, -0.75);
      } else {
        camera.zoomAt(64, 64, 1.01);
      }
      const drawn = backend.draw(frame);
      frames.push({ drawn, writes: trace.writes.length, instances: trace.instances.slice() });
    }
    const last = lab.image();
    const preparationReads = geometryReads;
    camera.flyTo({ centerU: 50, centerV: 50, zoom: 1.15 }, 0);
    const firstBufferWrites = firstWrites.filter((write) => write.path === 'bufferData');
    lab.reset();
    const attributes = new Float32Array(5000 * 4);
    for (let i = 0; i < attributes.length; i += 4) {
      attributes[i + 2] = 1;
    }
    backend.patchInstances('0', [{ batch: 0, offset: 0, attributes }]);
    backend.draw(frame);
    const changed = lab.image();
    const edits = trace.writes.slice();
    const allocations = trace.created.length + trace.deleted.length;

    lab.reset();
    backend.draw(lab.frame(camera, ['1']));
    backend.draw(frame);
    const reused = trace.writes.length;

    lab.reset();
    backend.setOverlay('0', lab.line([[0, 25, 0, 100, 25, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]]));
    const overlayWrites = trace.writes.slice();
    lab.reset();
    backend.draw(frame);
    const overlayFrameWrites = trace.writes.length;
    backend.setOverlay('0', null);

    lab.reset();
    backend.setChunk('0', null);
    backend.setChunk('0', lab.chunk([lab.volume([50, 25, 0, 1, 1, 1], [0, 1, 0, 0])]));
    backend.draw(frame);
    return {
      initialInstances,
      firstWrites,
      frames,
      preparationReads,
      moved: first.some((p, i) => p !== last[i]),
      edits,
      allocations,
      expectedAttributeHandle: firstBufferWrites[3]!.handle,
      changedBluePixels: changed.filter((value, i) => i % 4 === 2 && value === 255).length,
      reused,
      overlayWrites,
      overlayFrameWrites,
      registeredAgain: trace.instances.slice(),
      error: gl.getError(),
    };
  });

  expect(proof.initialInstances).toEqual([5000, 5000]);
  expect(proof.firstWrites.filter(({ path }) => path === 'bufferData')).toHaveLength(6);
  expect(proof.firstWrites.reduce((sum, write) => sum + write.bytes, 0)).toBeGreaterThan(400_000);
  expect(proof.frames).toEqual(
    Array.from({ length: 6 }, () => ({
      drawn: true,
      writes: 0,
      instances: [5000, 5000],
    })),
  );
  expect(proof.preparationReads).toBe(0);
  expect(proof.moved).toBe(true);
  expect(proof.edits).toEqual([
    { path: 'bufferSubData', handle: proof.expectedAttributeHandle, bytes: 80_000 },
  ]);
  expect(proof.allocations).toBe(0);
  expect(proof.changedBluePixels).toBeGreaterThan(3000);
  expect(proof.reused).toBe(0);
  expect(proof.overlayWrites).toHaveLength(1);
  const overlayWrite = proof.overlayWrites[0]!;
  expect(overlayWrite.path).toBe('bufferData');
  expect(overlayWrite.bytes).toBeGreaterThan(0);
  expect(proof.firstWrites.map((write) => write.handle)).not.toContain(overlayWrite.handle);
  expect(proof.overlayFrameWrites).toBe(0);
  expect(proof.registeredAgain).toEqual([1, 5000]);
  expect(proof.error).toBe(0);
});

for (const mode of ['plan', 'isometric'] as const) {
  test(`matches camera rays and depth order for overlapping boxes in ${mode}`, async ({ page }) => {
    await mountRenderer(page);
    const summary = await page.evaluate(async (mode: ViewMode) => {
      const lab = window.renderLab;
      const { backend } = lab;
      await lab.ready;
      backend.setTemplate('box', lab.box());
      backend.setMaterialAtlas(lab.atlas());
      const boxes = [
        { position: [0.125, -0.375, 0.25], size: [1, 1, 1.75], rgb: [1, 0, 0], owner: [1, -1] },
        { position: [-1.6, -0.6, 0], size: [3, 1, 1.4], rgb: [0, 1, 0], owner: [-1, 0] },
        { position: [-1.1, -1.3, 0.375], size: [3, 2, 0.75], rgb: [0, 0, 1], owner: [0, 1] },
      ];
      const css = 128;
      const camera = lab.camera(mode, mode === 'plan' ? 32 : 64);
      const iso = mode === 'isometric';
      const ids = ['0', '1', '2'];
      function present(offset: number, step: number) {
        for (let i = 0; i < boxes.length; i++) {
          const {
            position: [u, v, z],
            size,
            rgb,
            owner: [ou, ov],
          } = boxes[i]!;
          backend.setChunk(ids[i]!, null);
          backend.setChunk(
            ids[i]!,
            lab.chunk(
              [lab.volume([u! - ou!, v! - ov!, z!, ...size], [...rgb, 0])],
              offset + ou!,
              offset + ov!,
            ),
          );
        }
        camera.flyTo(
          { centerU: offset + step / 64, centerV: offset - step / 64, zoom: camera.zoom },
          0,
        );
      }
      function cast(x: number, y: number) {
        const { u, v } = camera.unproject(x, y, 0, { u: 0, v: 0, z: 0 });
        const ray = [u, v, 0];
        const hits = [];
        for (let i = 0; i < boxes.length; i++) {
          const { position, size } = boxes[i]!;
          let enter = -Infinity,
            exit = Infinity,
            face = 2;
          for (let axis = 0; axis < 3; axis++) {
            const velocity = axis === 2 ? 1 : iso ? Math.sqrt(1.5) : 0;
            const relative = ray[axis]! - position[axis]!;
            if (velocity === 0) {
              if (relative < 0 || relative > size[axis]!) {
                exit = -Infinity;
                break;
              }
            } else {
              enter = Math.max(enter, -relative / velocity);
              const edge = (size[axis]! - relative) / velocity;
              if (edge < exit) {
                exit = edge;
                face = axis;
              }
            }
          }
          if (enter < exit) {
            hits.push({ i, face, exit });
          }
        }
        hits.sort((a, b) => b.exit - a.exit);
        return hits;
      }
      present(0, 0);
      backend.draw(lab.frame(camera, ids));
      const image = lab.image();
      const differentWinners = new Set<number>();
      const pairWinners = new Map<string, Set<number>>();
      let checked = 0,
        errors = 0;
      for (let y = 0; y < css; y++) {
        for (let x = 0; x < css; x++) {
          const hits = cast(x + 0.5, y + 0.5);
          const hit = hits[0];
          if (!hit || hits.length < 2) {
            continue;
          }
          if (
            !(
              [
                [0.25, 0.25],
                [0.25, 0.75],
                [0.75, 0.25],
                [0.75, 0.75],
              ] as const
            ).every(([dx, dy]) => {
              const nearby = cast(x + dx, y + dy)[0];
              return nearby?.i === hit.i && nearby.face === hit.face;
            })
          ) {
            continue;
          }
          differentWinners.add(hit.i);
          const pair = [hit.i, hits[1]!.i].sort().join('');
          if (!pairWinners.has(pair)) {
            pairWinners.set(pair, new Set());
          }
          pairWinners.get(pair)!.add(hit.i);
          const lit = iso
            ? hit.face === 2
              ? 0.4 + (0.6 * 2) / Math.sqrt(6)
              : hit.face === 1
                ? 0.4 + 0.6 / Math.sqrt(6)
                : 0.4
            : 1;
          const encoded = 255 * (1.055 * lit ** (1 / 2.4) - 0.055);
          const index = ((css - 1 - y) * css + x) * 4;
          if (boxes[hit.i]!.rgb.some((c, i) => Math.abs(image[index + i]! - c * encoded) > 2)) {
            errors++;
          }
          checked++;
        }
      }
      const comparisons: boolean[] = [];
      for (const step of [0, 1, 2]) {
        present(0, step);
        backend.draw(lab.frame(camera, ids));
        const reference = lab.image();
        for (const offset of [1_000_000, -1_000_000]) {
          present(offset, step);
          backend.draw(lab.frame(camera, ['2', '1', '0']));
          const shifted = lab.image();
          comparisons.push(reference.every((v, i) => v === shifted[i]));
        }
      }
      return {
        checked,
        errors,
        comparisons,
        winners: [...differentWinners],
        samePairReverses: [...pairWinners.values()].some((winners) => winners.size === 2),
      };
    }, mode);
    expect(summary.checked).toBeGreaterThan(200);
    expect(summary.winners.length).toBeGreaterThan(1);
    expect(summary.errors).toBe(0);
    expect(summary.comparisons).toEqual([true, true, true, true, true, true]);
    if (mode === 'isometric') {
      expect(summary.samePairReverses).toBe(true);
    }
  });
}

test('replays pass order after overlay and updates hidden template bounds', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { backend } = lab;
    await lab.ready;
    backend.setTemplate('box', lab.box());
    backend.setTemplate('hidden', lab.box());
    backend.setMaterialAtlas(lab.atlas());
    const camera = lab.camera('plan', 32);
    const frame = lab.frame(camera, ['box']);
    const route = lab.line([[-1.5, 0, 0, 1.5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]]);
    backend.setChunk('box', {
      ...lab.chunk([lab.volume([-0.5, -0.5, 0, 1, 1, 1], [1, 0, 0, 0])]),
      polylines: route.polylines,
    });
    backend.draw(frame);
    const occluded = lab.pixel(64, 64);
    backend.setOverlay('box', route);
    backend.draw(frame);
    const highlighted = lab.pixel(64, 64);
    backend.setOverlay('box', null);
    camera.panBy(1, 0);
    backend.draw(frame);
    const cleared = lab.pixel(64, 64);

    const chunk = lab.chunk([
      {
        ...lab.volume([-0.5, -0.5, 0, 1, 1, 1], [0, 1, 0, 0]),
        template: 'hidden',
      },
    ]);
    backend.setChunk('hidden', chunk);
    backend.draw(lab.frame(camera, ['box']));
    const replacement = lab.box();
    for (let i = 2; i < replacement.vertices.length; i += 8) {
      replacement.vertices[i] = replacement.vertices[i]! * 3;
    }
    lab.reset();
    backend.setTemplate('hidden', replacement);
    const templateWrites = lab.trace.writes.slice();
    const results = [];
    for (const mode of ['plan', 'isometric'] as const) {
      camera.setViewMode(mode);
      const focus = mode === 'plan' ? -1 : -2.5;
      camera.flyTo({ centerU: focus, centerV: focus, zoom: mode === 'plan' ? 28 : 56 }, 0);
      backend.draw(lab.frame(camera, ['box', 'hidden']));
      const high = camera.project(0, 0, 3, { x: 0, y: 0 });
      const top = lab.pixel(Math.floor(high.x), Math.floor(high.y));
      const retained = lab.image();
      backend.setChunk('fresh', chunk);
      backend.draw(lab.frame(camera, ['box', 'fresh']));
      results.push({ top, same: lab.image().every((value, i) => value === retained[i]) });
      backend.setChunk('fresh', null);
    }
    return { occluded, highlighted, cleared, templateWrites, results };
  });
  expect(proof.occluded).toEqual([255, 0, 0, 255]);
  expect(proof.highlighted).toEqual([255, 255, 255, 255]);
  expect(proof.cleared).toEqual([255, 0, 0, 255]);
  expect(proof.templateWrites).toHaveLength(2);
  for (const { top, same } of proof.results) {
    expect(same).toBe(true);
    expect(top[0]).toBe(0);
    expect(top[1]).toBeGreaterThan(230);
  }
});

for (const mode of ['normal', 'no-float'] as const) {
  test(`composites sRGB and premultiplied alpha with ${mode} attachments`, async ({ page }) => {
    await mountRenderer(page, mode);
    const proof = await page.evaluate(async () => {
      const lab = window.renderLab;
      const { backend } = lab;
      await lab.ready;
      backend.setTemplate('box', lab.box());
      lab.reset();
      backend.setMaterialAtlas(lab.atlas());
      const atlas = lab.trace.writes.slice();
      const camera = lab.camera('plan', 16);
      const colorFrame = lab.frame(camera, ['materials']);
      const volumes = [
        lab.volume([-3, -1, 0, 1, 2, 1, -2, -1, 0, 1, 2, 1], [0.5, 0, 0, 0, 0, 1, 0, 2]),
        lab.volume([-1, -1, 0, 1, 2, 1, 0, -1, 0, 1, 2, 1], [1, 0, 0, 0, 0, 1, 0, 1], 'glow'),
      ];
      backend.setChunk('materials', lab.chunk(volumes));
      backend.draw(colorFrame);
      const colors = [24, 40, 56, 72].map((x) => lab.pixel(x, 64));
      lab.reset();
      const containers = [];
      for (let i = 0; i < 500; i++) {
        containers.push(`container-${i}`);
        backend.setChunk(
          `container-${i}`,
          lab.chunk([lab.volume([0, 0, 0, 1, 1, 1], [i / 500, 0, 1 - i / 500, 0])], i + 10, i),
        );
      }
      backend.draw(lab.frame(camera, containers));
      const containerInstances = lab.trace.instances.reduce((total, count) => total + count, 0);
      const extraTextures = lab.trace.writes.filter((write) => write.path.startsWith('tex'));
      backend.setChunk('overlay', lab.chunk());
      const overlay = lab.line([[-2, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]], 8, [1, 1, 1, 0.5]);
      backend.setOverlay('overlay', overlay);
      backend.draw(lab.frame(camera, ['overlay']));
      const linear = lab.pixel(64, 64);
      backend.setOverlay('overlay', {
        ...overlay,
        revision: 1,
        polylines: [
          {
            ...overlay.polylines[0]!,
            color: [128 / 255, 0, 0, 0.5],
          },
        ],
      });
      backend.draw(lab.frame(camera, ['overlay'], [0, 0, 0, 0]));
      const transparent = lab.pixel(64, 64);
      backend.draw(lab.frame(camera, [], [6 / 255, 12 / 255, 20 / 255, 1]));
      const dark = lab.pixel(64, 64);
      backend.setOverlay('overlay', {
        revision: 2,
        polylines: [{ ...overlay.polylines[0]!, color: [30 / 255, 60 / 255, 90 / 255, 0.1] }],
      });
      backend.draw(lab.frame(camera, ['overlay'], [0, 0, 0, 0]));
      return {
        colors,
        atlas,
        extraTextures,
        containerInstances,
        linear,
        transparent,
        dark,
        darkTransparent: lab.pixel(64, 64),
      };
    });
    expect(proof.atlas.map(({ path, bytes }) => [path, bytes])).toEqual([
      ['texImage2D', 12],
      ['texImage2D', 6],
    ]);
    expect(proof.extraTextures).toEqual([]);
    expect(proof.containerInstances).toBe(500);
    const close = (actual: number[], expected: number[]) =>
      actual.forEach((value, index) =>
        expect(Math.abs(value - expected[index]!)).toBeLessThanOrEqual(2),
      );
    close(proof.colors[0]!, [128, 0, 0, 255]);
    close(proof.colors[1]!, [0, 255, 0, 255]);
    close(proof.colors[2]!, [128, 128, 128, 255]);
    close(proof.colors[3]!, [176, 176, 176, 255]);
    close(proof.linear, [188, 188, 188, 255]);
    close(proof.transparent, [64, 0, 0, 128]);
    close(proof.dark, [6, 12, 20, 255]);
    close(proof.darkTransparent, [3, 6, 9, 26]);
  });
}

test('keeps four-pixel fractional camera steps at either million-unit offset', async ({ page }) => {
  await mountRenderer(page);
  const edges = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { backend } = lab;
    await lab.ready;
    const camera = lab.camera('plan', 256);
    return [0, -1_000_000, 1_000_000].map((origin) => {
      backend.setChunk('chunk', null);
      backend.setChunk('chunk', {
        ...lab.chunk([], origin, origin),
        ground: [
          { rectangles: new Float32Array([0.125, -0.125, 0.125, 0.25]), color: [1, 0, 0, 1] },
        ],
      });
      return [0, 1, 2].map((step) => {
        camera.flyTo({ centerU: origin + step / 64, centerV: origin, zoom: 256 }, 0);
        backend.draw(lab.frame(camera, ['chunk']));
        const image = lab.image();
        const row = (128 - 1 - 64) * 128 * 4;
        for (let x = 0; x < 128; x++) {
          if (image[row + x * 4] === 255) {
            return x;
          }
        }
        return -1;
      });
    });
  });
  expect(edges).toEqual([
    [96, 92, 88],
    [96, 92, 88],
    [96, 92, 88],
  ]);
});

test('rejects invalid resource changes before replacing active registrations', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { backend } = lab;
    backend.setTemplate('box', lab.box());
    const atlas = lab.atlas();
    backend.setMaterialAtlas(atlas);
    const chunk = lab.chunk([lab.volume([-1, -1, 0, 2, 2, 1], [1, 0, 0, 0])]);
    backend.setChunk('known', chunk);
    await lab.ready;
    const frame = lab.frame(lab.camera('plan', 32), ['known']);
    backend.draw(frame);
    lab.reset();
    const rejected = [
      () => backend.setTemplate('box', null),
      () => backend.setMaterialAtlas({ ...atlas, materials: [] }),
      () =>
        backend.setChunk('known', {
          ...chunk,
          geometryRevision: 1,
          volumes: [{ ...chunk.volumes![0]!, template: 'unknown' }],
        }),
      () =>
        backend.patchInstances('known', [
          { batch: 1, offset: 0, attributes: new Float32Array([1, 0, 0, 0]) },
        ]),
      () => backend.setOverlay('unknown', lab.line([])),
      () => backend.draw({ ...frame, chunks: ['known', 'known'] }),
    ].map((change) => {
      try {
        change();
        return false;
      } catch (error) {
        return error instanceof RangeError;
      }
    });
    const mutationCalls =
      lab.trace.writes.length + lab.trace.created.length + lab.trace.deleted.length;
    backend.setTemplate('unused', lab.box());
    let staleTemplateRejected = false;
    try {
      backend.setChunk(
        'stale',
        { ...chunk, volumes: [{ ...chunk.volumes![0]!, template: 'unused' }] },
        {
          get preview() {
            backend.setTemplate('unused', null);
            return true;
          },
        },
      );
    } catch (error) {
      staleTemplateRejected = error instanceof RangeError;
    }
    backend.setTemplate('batch-template', lab.box());
    let batchReads = 0;
    let nestedTemplateRejected = false;
    const batch = chunk.volumes![0]!;
    try {
      backend.setChunk('stale-batch', {
        ...chunk,
        volumes: [
          {
            ...batch,
            template: 'batch-template',
            get attributes() {
              if (++batchReads === 1) {
                backend.setTemplate('batch-template', null);
              }
              return batch.attributes;
            },
          },
        ],
      });
    } catch (error) {
      nestedTemplateRejected = error instanceof RangeError;
    }
    const drew = backend.draw(frame);
    const pixel = lab.pixel(64, 64);
    backend.setChunk('known', null);
    backend.setMaterialAtlas(null);
    backend.setTemplate('box', null);
    return {
      rejected,
      mutationCalls,
      staleTemplateRejected,
      batchReads,
      nestedTemplateRejected,
      drew,
      pixel,
      state: backend.state,
    };
  });
  expect(proof).toEqual({
    rejected: [true, true, true, true, true, true],
    mutationCalls: 0,
    staleTemplateRejected: true,
    batchReads: 1,
    nestedTemplateRejected: true,
    drew: true,
    pixel: [255, 0, 0, 255],
    state: 'ready',
  });
});

test('draws index arrays from another window and the last Uint16 vertex', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { backend, gl } = lab;
    await lab.ready;
    backend.setMaterialAtlas(lab.atlas());
    const iframe = document.createElement('iframe');
    document.body.append(iframe);
    const foreign = iframe.contentWindow as Window & typeof globalThis;
    const camera = lab.camera('plan', 24);
    const frame = lab.frame(camera, ['template']);
    const results = [];
    for (const [count, indices] of [
      [3, new foreign.Uint16Array([0, 1, 2])],
      [65_536, new Uint16Array([0, 1, 65_535])],
      [65_536, new Uint32Array([0, 1, 65_535])],
    ] as const) {
      const vertices = new Float32Array(count * 8);
      for (let i = 5; i < vertices.length; i += 8) {
        vertices[i] = 1;
      }
      vertices.set([-1, -1, 0], 0);
      vertices.set([1, -1, 0], 8);
      vertices.set([0, 1, 0], (count - 1) * 8);
      backend.setTemplate('box', { vertices, indices });
      backend.setChunk('template', lab.chunk([lab.volume([0, 0, 0, 1, 1, 1], [1, 0, 0, 0])]));
      results.push({ drew: backend.draw(frame), pixel: lab.pixel(64, 64), error: gl.getError() });
    }
    return results;
  });
  expect(proof).toEqual(
    Array.from({ length: 3 }, () => ({ drew: true, pixel: [255, 0, 0, 255], error: 0 })),
  );
});

test('resolves to the alpha mode of an existing canvas context', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { api } = lab;
    const results = [];
    for (const [alpha, premultipliedAlpha, srgbStorage] of [
      [true, true, false],
      [true, false, false],
      [false, true, false],
      [true, true, true],
    ] as const) {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 16;
      const gl = canvas.getContext('webgl2', { alpha, premultipliedAlpha, antialias: false })!;
      if ('drawingBufferColorSpace' in gl) {
        gl.drawingBufferColorSpace = 'display-p3';
      }
      if (srgbStorage) {
        const surface = gl as WebGL2RenderingContext & {
          drawingBufferStorage(format: number, width: number, height: number): void;
        };
        surface.drawingBufferStorage(gl.SRGB8_ALPHA8, 16, 16);
        if (gl.getError() !== gl.NO_ERROR) {
          throw new Error('Could not configure an sRGB drawing buffer');
        }
      }
      let backend: ReturnType<typeof api.createWebGL2Backend> | undefined;
      await new Promise<void>((invalidate) => {
        backend = api.createWebGL2Backend(canvas, { invalidate });
      });
      const camera = api.createViewportCamera({ widthCss: 16, heightCss: 16 });
      backend!.draw({ camera, widthPx: 16, heightPx: 16, chunks: [], background: [1, 0, 0, 0.5] });
      const raw = new Uint8Array(4);
      gl.readPixels(8, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, raw);
      const output = document.createElement('canvas');
      output.width = output.height = 16;
      const composite = output.getContext('2d')!;
      composite.fillStyle = '#000';
      composite.fillRect(0, 0, 16, 16);
      composite.drawImage(canvas, 0, 0);
      const visible = composite.getImageData(8, 8, 1, 1).data[0];
      results.push({ raw: [...raw], visible, space: gl.drawingBufferColorSpace });
      backend!.dispose();
    }
    return results;
  });
  const expected = [
    { raw: [128, 0, 0, 128], visible: 128 },
    { raw: [255, 0, 0, 128], visible: 128 },
    { raw: [188, 0, 0, 255], visible: 188 },
    { raw: [128, 0, 0, 128], visible: 128 },
  ];
  for (const [i, actual] of proof.entries()) {
    expect(actual.space).toBe('srgb');
    expect(Math.abs(actual.visible! - expected[i]!.visible)).toBeLessThanOrEqual(1);
    actual.raw.forEach((value, channel) =>
      expect(Math.abs(value - expected[i]!.raw[channel]!)).toBeLessThanOrEqual(1),
    );
  }
});

test('initializes the resolve, clip and raster state of an existing context', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const { api } = window.renderLab;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 16;
    const gl = canvas.getContext('webgl2', { antialias: false })!;
    gl.enableVertexAttribArray(2);
    const polygon = gl.getExtension('WEBGL_polygon_mode') as {
      polygonModeWEBGL(face: number, mode: number): void;
      LINE_WEBGL: number;
    } | null;
    polygon?.polygonModeWEBGL(gl.FRONT_AND_BACK, polygon.LINE_WEBGL);
    const clip = gl.getExtension('EXT_clip_control') as {
      clipControlEXT(origin: number, depth: number): void;
      UPPER_LEFT_EXT: number;
      ZERO_TO_ONE_EXT: number;
    } | null;
    clip?.clipControlEXT(clip.UPPER_LEFT_EXT, clip.ZERO_TO_ONE_EXT);
    gl.enable(0xffffffff); // A diagnostic left by the previous canvas owner.
    gl.drawBuffers([gl.NONE]);
    const foreign = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, foreign);
    let backend: ReturnType<typeof api.createWebGL2Backend> | undefined;
    await new Promise<void>((invalidate, reject) => {
      backend = api.createWebGL2Backend(canvas, {
        invalidate,
        onStateChange(state) {
          if (state === 'failed') {
            reject(backend?.error ?? new Error('Backend initialization failed'));
          }
        },
      });
    });
    const camera = api.createViewportCamera({ mode: 'plan', zoom: 4, widthCss: 16, heightCss: 16 });
    backend!.setChunk('top', {
      ...window.renderLab.chunk(),
      polylines: window.renderLab.line(
        [[-2, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]],
        2,
        [0, 1, 0, 1],
      ).polylines,
      ground: [
        {
          rectangles: new Float32Array([-2, -2, 4, 2]),
          color: [1, 0, 0, 1],
        },
      ],
    });
    const drew = backend!.draw({
      camera,
      widthPx: 16,
      heightPx: 16,
      chunks: ['top'],
      background: [0, 0, 0, 1],
    });
    const pixel = new Uint8Array(4);
    gl.readPixels(8, 12, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    const line = new Uint8Array(4);
    gl.readPixels(8, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, line);
    backend!.dispose();
    const foreignPreserved = gl.isFramebuffer(foreign);
    gl.deleteFramebuffer(foreign);
    return { drew, pixel: [...pixel], line: [...line], foreignPreserved, error: gl.getError() };
  });
  expect(proof).toEqual({
    drew: true,
    pixel: [255, 0, 0, 255],
    line: [0, 255, 0, 255],
    foreignPreserved: true,
    error: 0,
  });
});

test('keeps adjacent ground edges watertight across a chunk boundary at high zoom', async ({
  page,
}) => {
  await mountRenderer(page);
  const pixels = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    for (const [id, x, width, origin] of [
      ['left', 15, 1, 0],
      ['right', 0, 1, 16],
      ['whole', 15, 2, 0],
    ] as const) {
      lab.backend.setChunk(id, {
        ...lab.chunk([], origin),
        ground: [{ rectangles: new Float32Array([x, -1, width, 2]), color: [1, 1, 1, 0.5] }],
      });
    }
    const camera = lab.camera('plan', 3891, 16 - 0.531494140625 / 3891);
    return [['whole'], ['left', 'right'], ['right', 'left']].map((ids) => {
      lab.backend.draw(lab.frame(camera, ids));
      return lab.pixel(64, 64);
    });
  });
  expect(pixels).toEqual(Array.from({ length: 3 }, () => [188, 188, 188, 255]));
});
