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
