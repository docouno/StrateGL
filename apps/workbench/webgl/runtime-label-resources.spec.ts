import { expect, test, type Page } from '@playwright/test';
import { runtimePage, startFrames } from './runtime-fixture.js';

async function openScene(page: Page) {
  await page.evaluate(() => {
    const { mount, layout, scene, pack, resetTrace } = window.runtimeLab;
    resetTrace();
    const engine = mount({
      scene: layout.packScene({
        ...scene(),
        corridors: [
          {
            id: 'walk',
            points: [
              { u: 1, v: 4 },
              { u: 6, v: 4 },
            ],
          },
        ],
      }),
      worldPack: pack(),
      viewMode: 'plan',
    });
    engine.flyTo({ centerU: 3.5, centerV: 2.5, zoom: 80 }, 0);
  });
  await startFrames(page);
}

test('draws the embedded scripts without a 2D context or dynamic textures', async ({ page }) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    window.runtimeLab.faults.noCanvas2d = true;
  });
  await openScene(page);
  const proof = await page.evaluate(() => {
    const { engine, step, trace, resetTrace } = window.runtimeLab;
    engine.setLabels([
      { kind: 'corridor', id: 'walk', text: 'Київ 7', priority: 2 },
      { kind: 'node', id: 'test-1', text: 'Ґанок', priority: 1 },
    ]);
    step();
    const base = {
      kinds: trace.labelDraws.map(({ rows }) => rows.filter((_, i) => i % 11 === 10)),
      uploads: trace.labelWrites.slice(),
      peak: trace.labelPeakBytes,
      calls: trace.canvas2d,
    };
    resetTrace();
    engine.setLabels([
      { kind: 'corridor', id: 'walk', text: '京', priority: 3 },
      { kind: 'node', id: 'test-0', text: 'Gate 👩‍🚀', priority: 2 },
      { kind: 'node', id: 'test-1', text: 'Ёж', priority: 1 },
    ]);
    step();
    return {
      ...base,
      dynamicCalls: trace.canvas2d,
      draws: trace.labelDraws.map((draw) => draw.instances),
    };
  });
  expect(proof.calls).toBe(0);
  expect(proof.dynamicCalls).toBeGreaterThan(0);
  expect(proof.draws).toEqual([4]);
  expect(proof.kinds).toEqual([
    [0, 0, 0, 0, 0],
    [2, 1, 0, 0, 0, 0, 0],
  ]);
  expect(proof.uploads).toMatchObject([{ atlas: 'msdf', bytes: proof.peak }]);
  expect(proof.peak).toBeLessThanOrEqual(1024 ** 2);
});

test('keeps shaped ink and plaque in contrast across the luminance threshold', async ({ page }) => {
  await runtimePage(page, { manual: true });
  await openScene(page);
  const { above, below } = await page.evaluate(() => {
    const { engine, pack, trace, resetTrace, step, pixel, area } = window.runtimeLab;
    const base = pack();
    // These fields straddle 0.18 in linear luminance but round to identical
    // float32 uniforms. The theme names deliberately reverse the expected ink.
    engine.setWorldPack({
      ...base,
      palettes: {
        dark: { ...base.palettes.dark, field: [0.733, 0.337, 0.367, 1] },
        light: { ...base.palettes.light, field: [0.732999997, 0.337, 0.367, 1] },
      },
    });
    engine.setLabels([{ kind: 'node', id: 'test-1', text: '   Gate 12 محطة', priority: 1 }]);
    function sample() {
      resetTrace();
      step();
      const { rows } = trace.labelDraws[0]!;
      const x = rows[11]!;
      const y = rows[12]!;
      const w = rows[13]!;
      const h = rows[16]!;
      // Sample paper within the leading spaces, then the interior ink extremes.
      const paper = pixel(x + 7, y + h / 2)[1]!;
      const green = area(x + 5, y + 4, w - 10, h - 8).filter((_, i) => i % 4 === 1);
      return { kind: rows[32], paper, min: Math.min(...green), max: Math.max(...green) };
    }
    const above = sample();
    engine.setTheme('light');
    return { above, below: sample() };
  });
  expect([above.kind, below.kind]).toEqual([4, 4]);
  expect(above.paper).toBeGreaterThan(180);
  expect(above.min).toBeLessThan(100);
  expect(below.paper).toBeLessThan(80);
  expect(below.max).toBeGreaterThan(175);
});

test('uploads only changed label rows, retaining each pass across theme changes and clears', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  await openScene(page);
  const proof = await page.evaluate(() => {
    const { engine, gl, step, resetTrace, trace } = window.runtimeLab;
    const initial = { atlas: trace.labelUploads, rows: trace.labelDraws.length };
    const road = { kind: 'corridor', id: 'walk', text: 'Bay', priority: 2 } as const;
    const node = { kind: 'node', id: 'test-1', text: '80808', priority: 1 } as const;
    function sample() {
      resetTrace();
      const { chunkUploads, attributeUploadBytes, submittedInstances } = step();
      return {
        chunkUploads,
        attributeUploadBytes,
        submittedInstances,
        atlas: trace.labelUploads,
        created: trace.createdBuffers,
        draws: trace.labelDraws.map(({ instances }) => instances),
        writes: [...trace.writes],
      };
    }
    engine.setLabels([road, node]);
    const shown = sample();
    engine.setTheme('light', true);
    const theme = sample();
    // Equal digit advances keep every row but the two edited glyphs unchanged.
    engine.setLabels([{ ...node, text: '81818' }, road]);
    const edit = sample();
    engine.setLabels([]);
    const cleared = sample();
    engine.setLabels([road, { ...node, text: '81818' }]);
    const restored = sample();
    engine.setLabels([{ ...node, text: 'i'.repeat(72) }]);
    const grown = sample();
    engine.setLabels([road]);
    const ground = sample();
    return { initial, shown, theme, edit, cleared, restored, grown, ground, error: gl.getError() };
  });
  expect(proof.error).toBe(0);
  expect(proof.initial).toEqual({ atlas: 0, rows: 0 });
  const { shown, theme, edit, cleared, restored, grown, ground } = proof;
  expect(shown).toMatchObject({ atlas: 1, created: 2, draws: [3, 7] });
  const screen = shown.writes.find(
    ({ method, bytes }) => method === 'bufferSubData' && bytes === 7 * 44,
  );
  expect(screen).toBeDefined();
  for (const sample of [theme, edit, cleared, restored, grown, ground]) {
    expect(sample).toMatchObject({
      atlas: 0,
      created: 0,
      chunkUploads: 0,
      attributeUploadBytes: 0,
      submittedInstances: cleared.submittedInstances + sample.draws.reduce((a, b) => a + b, 0),
    });
  }
  for (const sample of [theme, restored]) {
    expect(sample).toMatchObject({ draws: [3, 7], writes: [] });
  }
  expect(edit.writes).toMatchObject([
    { method: 'bufferSubData', buffer: screen!.buffer, offset: 3 * 44, bytes: 44 },
    { method: 'bufferSubData', buffer: screen!.buffer, offset: 5 * 44, bytes: 44 },
  ]);
  expect(cleared).toMatchObject({ draws: [], writes: [] });
  expect(grown.draws).toEqual([74]);
  expect(grown.writes).toMatchObject([
    { method: 'bufferData', buffer: screen!.buffer },
    { method: 'bufferSubData', buffer: screen!.buffer, offset: 0, bytes: 74 * 44 },
  ]);
  expect(ground).toMatchObject({ draws: [3], writes: [] });
});

test('shares glyphs and runs between passes and replaces pixels even with identical rows', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  await openScene(page);
  const proof = await page.evaluate(() => {
    const { engine, gl, step, resetTrace, trace, area, submissions } = window.runtimeLab;
    const road = { kind: 'corridor', id: 'walk', text: '京京', priority: 3 } as const;
    const left = { kind: 'node', id: 'test-0', text: '京', priority: 2 } as const;
    const right = { kind: 'node', id: 'test-1', text: '👩‍🚀1👩‍🚀', priority: 1 } as const;
    const edited = { ...right, text: '👩‍🚀2👩‍🚀' };
    const initial = engine.getStats().submittedInstances;
    function sample() {
      resetTrace();
      const { chunkUploads, submittedInstances } = step();
      const kinds = trace.labelDraws.map(({ rows }) => rows.filter((_, i) => i % 11 === 10));
      return {
        kinds,
        writes: trace.writes.length,
        uploads: trace.labelWrites.slice(),
        peak: trace.labelPeakBytes,
        unpack: gl.getParameter(gl.UNPACK_ROW_LENGTH) as number,
        chunkUploads,
        rows: submittedInstances - initial,
        submitted: submissions.at(-1)!.instances - initial,
      };
    }
    engine.setLabels([road, left, right]);
    const cold = sample();
    const pixels = () => area(280, 80, 80, 50);
    const before = pixels();
    // Both runs have the same advances and outer ink. The released slot
    // is reused in place. Only the center digit should visibly change.
    engine.setLabels([road, left, edited]);
    const edit = sample();
    const changed = pixels().filter((v, i) => v !== before[i]).length;
    engine.setLabels([{ ...road, text: edited.text }, left, edited]);
    const shared = sample();
    engine.setTheme('light');
    const light = sample();
    engine.setTheme('dark');
    const dark = sample();
    engine.panBy(1, 0);
    const pan = sample();
    engine.setLabels([]);
    const clear = sample();
    const error = gl.getError();
    engine.dispose();
    return {
      cold,
      edit,
      changed,
      shared,
      light,
      dark,
      pan,
      clear,
      error,
      live: trace.labelStorageBytes,
    };
  });
  const { cold, edit, shared, light, dark, pan, clear } = proof;
  expect(proof).toMatchObject({ error: 0, live: 0 });
  for (const sample of [cold, edit, shared, light, dark, pan, clear]) {
    const count = sample.kinds.flat().length;
    expect(sample).toMatchObject({
      peak: 5 * 1024 ** 2,
      unpack: 0,
      chunkUploads: 0,
      rows: count,
      submitted: count,
    });
  }
  const run = { atlas: 'runs', x: 0, y: 0, width: 128, height: 64, bytes: 32768 };
  expect(cold.kinds).toEqual([
    [3, 3],
    [2, 1, 3, 2, 1, 4],
  ]);
  expect(cold.uploads).toMatchObject([
    { atlas: 'sdf', x: 0, y: 0, width: 64, height: 64, bytes: 4096 },
    run,
  ]);
  expect(edit).toMatchObject({ kinds: cold.kinds, writes: 0, uploads: [run] });
  expect(edit.uploads[0]!.hash).not.toBe(cold.uploads[1]!.hash);
  expect(edit.uploads[0]!.texture).toBe(cold.uploads[1]!.texture);
  expect(proof.changed).toBeGreaterThan(30);
  expect(shared.kinds).toEqual([[4], [2, 1, 3, 2, 1, 4]]);
  expect(light.uploads).toMatchObject([{ ...run, x: run.width }]);
  expect(light.uploads[0]!.hash).not.toBe(edit.uploads[0]!.hash);
  for (const sample of [shared, dark, pan]) {
    expect(sample).toMatchObject({ uploads: [], kinds: shared.kinds });
  }
  expect(clear).toMatchObject({ uploads: [], kinds: [], writes: 0 });
});

test('restores only required tiles after context loss between two subimage uploads', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  await openScene(page);
  const fixture = await page.evaluateHandle(() => {
    const { engine, step, area, trace } = window.runtimeLab;
    const road = { kind: 'corridor', id: 'walk', text: '京', priority: 2 } as const;
    const node = { kind: 'node', id: 'test-1', text: 'Gate 👩‍🚀', priority: 1 } as const;
    engine.setLabels([road, node]);
    step();
    const pixels = () => [...area(250, 80, 140, 50), ...area(290, 300, 60, 60)];
    const reference = pixels();
    return {
      road,
      node,
      uploads: trace.labelWrites.slice(),
      identical: () => pixels().every((v, i) => v === reference[i]),
    };
  });
  const loss = await fixture.evaluate(async ({ road, node }) => {
    const { gl, canvas, engine, resetTrace, trace, step, ticks } = window.runtimeLab;
    const ext = gl.getExtension('WEBGL_lose_context')!;
    const lost = new Promise((done) =>
      canvas.addEventListener('webglcontextlost', done, { once: true }),
    );
    const upload = Object.getOwnPropertyDescriptor(gl, 'texSubImage2D')!;
    let attempts = 0;
    Object.defineProperty(gl, 'texSubImage2D', {
      configurable: true,
      value(...args: unknown[]) {
        if (++attempts === 2) {
          Object.defineProperty(gl, 'texSubImage2D', upload);
          ext.loseContext();
          return;
        }
        Reflect.apply(upload.value as typeof gl.texSubImage2D, gl, args);
      },
    });
    const frameId = engine.getStats().frameId;
    resetTrace();
    engine.setLabels([
      { ...road, text: '東' },
      { ...node, text: 'Revoked 🚀' },
    ]);
    const aborted = step().frameId;
    if (!gl.isContextLost()) {
      throw new Error('Expected to interrupt the second atlas transfer');
    }
    await lost;
    const result = {
      frameId,
      aborted,
      attempts,
      uploaded: trace.labelUploads,
      live: trace.labelStorageBytes,
    };
    resetTrace();
    engine.setLabels([road, node]);
    await ticks(2);
    ext.restoreContext();
    return result;
  });
  expect(loss).toMatchObject({ aborted: loss.frameId, attempts: 2, uploaded: 1, live: 0 });
  await startFrames(page, loss.frameId);
  const restored = await fixture.evaluate(({ uploads, identical }) => {
    const { engine, trace, resetTrace, step } = window.runtimeLab;
    const first = {
      frameId: engine.getStats().frameId,
      initial: uploads,
      restored: trace.labelWrites.slice(),
      peak: trace.labelPeakBytes,
      identical: identical(),
    };
    resetTrace();
    engine.panBy(1, 0);
    step();
    return { ...first, repeated: trace.labelUploads };
  });
  await fixture.dispose();
  expect(restored).toMatchObject({
    frameId: loss.frameId + 1,
    peak: 5 * 1024 ** 2,
    identical: true,
    repeated: 0,
  });
  expect(restored.initial.map(({ atlas }) => atlas)).toEqual(['sdf', 'runs']);
  expect(restored.restored).toMatchObject(
    restored.initial.map(({ atlas, hash, bytes }) => ({ atlas, hash, bytes, generation: 1 })),
  );
});

test('releases text resources on repeated disposal and after partial allocation failure', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  for (const fail of [false, false, true]) {
    await openScene(page);
    const proof = await page.evaluate((fail) => {
      const { api, engine, gl, step, resetTrace, trace } = window.runtimeLab;
      const created: string[] = [];
      const live = new Set<object>();
      for (const type of ['Program', 'Shader', 'Texture', 'VertexArray', 'Buffer'] as const) {
        const create = gl[`create${type}`].bind(gl);
        const remove = gl[`delete${type}`].bind(gl);
        Object.defineProperty(gl, `create${type}`, {
          value(...args: unknown[]) {
            if (fail && type === 'Buffer') {
              return null;
            }
            const resource = Reflect.apply(create, gl, args) as object;
            created.push(type);
            live.add(resource);
            return resource;
          },
        });
        Object.defineProperty(gl, `delete${type}`, {
          value(resource: object) {
            live.delete(resource);
            Reflect.apply(remove, gl, [resource]);
          },
        });
      }
      const before = engine.getStats();
      engine.setLabels([{ kind: 'node', id: 'test-1', text: 'B', priority: 1 }]);
      resetTrace();
      step();
      const after = step(180);
      const code = after.error instanceof api.WebGL2Error ? after.error.code : null;
      const held = live.size;
      engine.dispose();
      engine.dispose();
      return {
        created: created.sort(),
        held,
        live: live.size,
        state: after.state,
        code,
        frames: after.frameId - before.frameId,
        resolves: trace.resolves,
        retries: trace.requests,
      };
    }, fail);
    const common = ['Program', 'Shader', 'Shader', 'Texture', 'VertexArray'];
    expect(proof).toEqual({
      created: fail ? common : ['Buffer', ...common],
      held: fail ? 0 : 4,
      live: 0,
      state: fail ? 'failed' : 'ready',
      code: fail ? 'GPU_RESOURCE_FAILED' : null,
      frames: fail ? 0 : 1,
      resolves: fail ? 0 : 1,
      retries: 0,
    });
  }
});
