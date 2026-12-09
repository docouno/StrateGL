import { expect, test } from '@playwright/test';
import { rendered, runtimePage } from './runtime-fixture.js';

test('replays the latest scene and previews after real WebGL context loss', async ({ page }) => {
  await runtimePage(page);
  await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.faults.noRendererInfo = true;
    const engine = lab.mount({
      scene: lab.layout.packScene(lab.scene()),
      worldPack: lab.pack(),
      viewMode: 'plan',
    });
    const [base] = engine.specimens;
    engine.setPreviews([
      {
        key: 'keep',
        specimenId: base!.id,
        mode: 'plan',
        rectCss: { x: 470, y: 20, width: 65, height: 75 },
        lit: false,
      },
      {
        key: 'remove',
        specimenId: base!.id,
        mode: 'isometric',
        theme: 'light',
        rectCss: { x: 550, y: 20, width: 65, height: 75 },
      },
    ]);
  });
  await rendered(page);
  const first = await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.engine.flyTo({ centerU: 2.5, centerV: 1.5, zoom: 60 }, 0);
    return lab.engine.getStats().frameId;
  });
  await rendered(page, first);
  const loss = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    const engine = lab.engine;
    const gl = lab.gl;
    const ext = gl.getExtension('WEBGL_lose_context')!;
    const lostEvent = new Promise((done) =>
      lab.canvas.addEventListener('webglcontextlost', done, { once: true }),
    );
    const baseline = {
      preview: lab.pixel(500, 60),
      removed: lab.pixel(553, 23),
      target: lab.pixel(380, 210),
    };
    const id = engine.getStats().frameId;
    lab.resetTrace();
    ext.loseContext();
    await lostEvent;

    engine.patchAttribute('test-1', 'metric', 1);
    engine.patchAttribute('test-1', 'lit', true);
    engine.patchAttribute('test-1', 'color', '#2030b0');
    engine.interaction.select('test-1');
    engine.setTheme('light', true);
    const tower = engine.specimens.find(({ stage }) => stage === 'tower')!;
    engine.setPreviews([
      {
        key: 'keep',
        specimenId: tower.id,
        mode: 'plan',
        rectCss: { x: 470, y: 20, width: 65, height: 75 },
        lit: true,
        theme: 'dark',
        monochrome: false,
      },
    ]);
    await lab.ticks(2);
    const proof = {
      id,
      baseline,
      stats: engine.getStats(),
      writes: lab.trace.writes.length,
      atlas: lab.trace.atlasUploads,
      draws: lab.trace.draws,
      requests: lab.trace.requests,
    };
    ext.restoreContext();
    return proof;
  });
  expect(loss).toMatchObject({
    stats: { state: 'lost', frameId: loss.id, idle: false, gpuRenderer: null },
    writes: 0,
    atlas: 0,
    draws: 0,
    requests: 0,
  });

  await rendered(page, loss.id);
  const restored = await page.evaluate(() => {
    const lab = window.runtimeLab;
    return {
      stats: lab.engine.getStats(),
      states: lab.states.map(({ event, stats }) => [event, stats.state, stats.frameId]),
      selected: [...lab.engine.interaction.selection],
      preview: lab.pixel(500, 60),
      removed: lab.pixel(553, 23),
      target: lab.pixel(380, 210),
      uploads: lab.trace.atlasUploads,
      contexts: lab.contexts.size,
      resolves: lab.trace.resolves,
      rendererChecks: lab.trace.rendererInfoQueries,
    };
  });
  expect(restored).toMatchObject({
    stats: {
      state: 'ready',
      gpuRenderer: null,
      frameId: loss.id + 1,
      frameTimeMs: null,
      attributeUploadBytes: 0,
    },
    selected: ['test-1'],
    contexts: 1,
    resolves: 1,
    rendererChecks: 1,
  });
  expect(restored.states.slice(-3)).toEqual([
    ['lost', 'lost', loss.id],
    ['pending', 'pending', loss.id],
    ['ready', 'ready', loss.id],
  ]);
  expect(restored.stats.chunkUploads).toBeGreaterThan(0);
  expect(restored.stats.previewChunkUploads).toBeGreaterThan(0);
  expect(restored.uploads).toBeGreaterThanOrEqual(2);
  expect(restored.preview).not.toEqual(loss.baseline.preview);
  expect(restored.target).not.toEqual(loss.baseline.target);
  expect(restored.removed).not.toEqual(loss.baseline.removed);

  const next = await page.evaluate(() => {
    const lab = window.runtimeLab;
    lab.engine.panBy(1, 0);
    return lab.engine.getStats().frameId;
  });
  await rendered(page, next);
  const idle = await page.evaluate(async () => {
    const lab = window.runtimeLab;
    lab.resetTrace();
    const before = lab.engine.getStats();
    await lab.ticks(3);
    return {
      before,
      after: lab.engine.getStats(),
      requests: lab.trace.requests,
      draws: lab.trace.draws,
    };
  });
  expect(idle.after).toEqual(idle.before);
  expect(idle).toMatchObject({
    after: { idle: true, chunkUploads: 0, previewChunkUploads: 0, attributeUploadBytes: 0 },
    requests: 0,
    draws: 0,
  });
});
