import { writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type { ViewMode } from 'strategl';
import { runtimePage } from './runtime-fixture.js';

test('compresses the 100k overview and reuses the resident pages while panning', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await runtimePage(page);
  const limit = 32_000;
  const report = await page.evaluate(async (maxInstances) => {
    const lab = window.runtimeLab;
    const { host, layout, mount, submissions, ticks } = lab;
    host.style.width = '100vw';
    host.style.height = '100vh';
    const { scene } = layout.layoutGraph({
      containers: [{ id: 'R', parentId: null }],
      nodes: Array.from({ length: 100_000 }, (_, i) => ({
        id: 'n' + i,
        containerId: 'R',
        heightEnvelope: i === 0 ? 4 : 1,
        attributes: { metric: Number(i === 0) },
      })),
      edges: [],
      landmarks: [],
    });
    const snapshot = layout.packScene(scene);
    // Compare the same snapshot at the same camera in each mode. Drop the
    // direct resources before installing the pyramid to bound peak memory.
    let wake: (() => void) | undefined;
    function nextFrame() {
      return new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
    function onFrame() {
      wake?.();
      wake = undefined;
    }
    function pose(mode: ViewMode, pitch: number, centerU: number, centerV: number) {
      lab.engine.setViewMode(mode);
      const zoom = mode === 'plan' ? pitch : (2 * pitch) / Math.sqrt(1.25);
      lab.engine.flyTo({ centerU, centerV, zoom }, 0);
    }
    function capture() {
      const stats = lab.engine.getStats();
      return {
        mode: stats.viewMode,
        detail: stats.detail,
        submitted: stats.submittedInstances,
        visible: stats.visibleInstances,
        deferred: stats.deferredExpansions,
        prepMs: stats.cpuFramePrepMs,
        ...submissions.at(-1)!,
      };
    }
    const modes = ['plan', 'isometric'] as const;
    const direct = [];
    mount({ scene: snapshot, viewMode: 'plan', onFrame });
    for (const mode of modes) {
      pose(mode, 0.8, 332.5, 332.5);
      await nextFrame();
      direct.push(capture());
    }
    lab.engine.dispose();
    const start = performance.now();
    const engine = mount({ scene: snapshot, viewMode: 'plan', lod: { maxInstances }, onFrame });
    const mountMs = performance.now() - start;
    const local = [];
    for (const mode of modes) {
      pose(mode, 0.8, 332.5, 332.5);
      await nextFrame();
      const overview = capture();
      lab.resetTrace();
      pose(mode, 3, 332.5, 300);
      await nextFrame();
      const partial = capture();
      const moves = [];
      for (const u of [336, 336.1, 335.9, 660]) {
        pose(mode, 3, u, 300);
        await nextFrame();
        moves.push(capture());
      }
      pose(mode, 0.8, 332.5, 332.5);
      await nextFrame();
      const returned = capture();
      const { frameId } = engine.getStats();
      await ticks(3);
      local.push({
        overview,
        partial,
        moves,
        returned,
        writes: lab.trace.writes.length,
        idle: engine.getStats().idle && frameId === engine.getStats().frameId,
      });
    }
    return { direct, local, mountMs, chunks: snapshot.chunks.length };
  }, limit);
  await writeFile(test.info().outputPath('flat-costs.json'), JSON.stringify(report, null, 2));
  expect(report.chunks).toBe(1764);
  for (const [i, { overview, partial, moves, returned, writes, idle }] of report.local.entries()) {
    const direct = report.direct[i]!;
    expect(direct).toMatchObject({
      mode: overview.mode,
      visible: 100_000,
      detail: 'coarse',
      submitted: direct.instances,
    });
    expect(overview).toMatchObject({ detail: 'summary', visible: 1, deferred: 0 });
    // Ground pages remain the same. Even after expansion on the GPU, a
    // far grid has at most four pieces per cell plus the promoted object.
    const ground = direct.instances - direct.visible;
    const objects = 16 * 16 * 4 + 1;
    const faces = overview.mode === 'plan' ? 2 : 12;
    expect(overview.instances).toBeLessThanOrEqual(ground + objects);
    expect(overview.triangles).toBeLessThanOrEqual(ground * 2 + objects * faces);
    expect(partial.detail).toBe('mixed');
    expect(partial.visible).toBeGreaterThan(1);
    expect(partial.deferred).toBeGreaterThan(0);
    for (const frame of [overview, partial, ...moves, returned]) {
      expect(frame.submitted).toBe(frame.instances);
      expect(frame.instances).toBeLessThanOrEqual(limit);
    }
    expect(returned).toMatchObject({ ...overview, prepMs: returned.prepMs });
    expect(writes).toBe(0);
    expect(idle).toBe(true);
  }
});
