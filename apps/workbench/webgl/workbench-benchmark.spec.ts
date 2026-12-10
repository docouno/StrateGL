import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import type { BenchmarkReport } from '../src/benchmark-report.js';
import { expect, openApp, test, waitIdle } from './app-fixture.js';

// Creating the next software-rendered browser context can outlast the default
// fixture budget after the 600-frame run. Apply the limit before page setup.
test.describe.configure({ timeout: 3 * 60_000 });

const profile = {
  seed: 0,
  nodes: 10000,
  edges: 9900,
  landmarks: 1,
  theme: 'dark',
  monochrome: false,
  reducedMotion: true,
  highlights: 0,
  previews: 0,
};

async function downloadReport(page: Page) {
  const link = page.getByRole('link', { name: 'Download report' });
  const result = page.waitForEvent('download');
  await link.click();
  const file = await result;
  expect(await file.failure()).toBeNull();
  const reportPath = test.info().outputPath('benchmark-report.json');
  await file.saveAs(reportPath);
  const bytes = await readFile(reportPath, 'utf8');
  return JSON.parse(bytes) as BenchmarkReport;
}

test('runs the complete 10k benchmark from Controls and downloads its software diagnostics', async ({
  page,
}) => {
  // Rendering all 600 trajectory frames in software may take several minutes.
  test.setTimeout(45 * 60_000);
  await openApp(page);
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  const initialUrl = page.url();
  await page.getByRole('button', { name: 'Run benchmark', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Cancel benchmark' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Download report' })).toBeVisible({
    timeout: 44 * 60_000,
  });
  const report = await downloadReport(page);
  expect(report.status, report.reasons.join(', ')).toBe('diagnostic');
  expect(report.profile).toMatchObject(profile);
  expect(report.environment).toMatchObject({
    width: 1280,
    height: 720,
    backingWidth: 1280,
    backingHeight: 720,
    dpr: 1,
    renderer: expect.stringMatching(/swiftshader/i),
  });
  expect(report.warmInit).toHaveLength(3);
  for (const warm of report.warmInit) {
    expect(warm.chunkUploads).toBeGreaterThan(0);
    expect(warm.buildMs).toBeGreaterThan(0);
    expect(warm.packMs).toBeGreaterThan(0);
    expect(warm.setSceneMs).toBeGreaterThan(0);
    expect(warm.warmInitMs).toBeGreaterThanOrEqual(warm.buildMs! + warm.packMs! + warm.setSceneMs!);
  }
  expect(report.trajectories.map(({ name }) => name).sort()).toEqual(
    ['isometric-pan', 'isometric-zoom', 'plan-pan', 'plan-zoom', 'switch'].sort(),
  );
  for (const trajectory of report.trajectories) {
    expect(trajectory.sampleCount).toBe(120);
    expect(trajectory.samples).toHaveLength(120);
    expect(trajectory.samples.every((sample) => sample.chunkUploads === 0)).toBe(true);
    expect(trajectory.frameMs!.p50).toBeGreaterThan(0);
    for (const summary of [trajectory.frameMs, trajectory.cpuPrepMs]) {
      expect(summary!.p95).toBeGreaterThanOrEqual(summary!.p50);
      expect(summary!.max).toBeGreaterThanOrEqual(summary!.p95);
      expect(Number.isFinite(summary!.max)).toBe(true);
    }
  }
  await waitIdle(page);
  expect(page.url()).toBe(initialUrl);
  await expect(page.getByRole('button', { name: 'Run benchmark', exact: true })).toBeEnabled();
});

test('enters the same benchmark profile from an inspected graph and restores it after cancellation', async ({
  page,
}) => {
  await openApp(
    page,
    '?scene=prisms-100&mode=plan&drawer=assets&night=0&mono=1&motion=allow&preview=plan&previewTheme=light&lit=1',
  );
  await page.waitForFunction(() => window.appTrace.previews.length > 0);
  const surface = page.getByRole('application');
  await surface.focus();
  for (const key of ['Home', ']', ']', 'Enter']) {
    await page.keyboard.press(key);
  }
  await expect(surface.getByRole('treeitem', { name: 'Node node-0, in root' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  // node-0 is a 3x1 footprint. In plan the observed unit vector is the
  // world-to-CSS scale along both axes.
  const node = await page.evaluate(() => {
    const { origin, unit } = window.appTrace.frames.at(-1)!;
    const scale = unit.x - origin.x;
    return { x: origin.x + (2.5 + 1 / 64) * scale, y: origin.y + (1.5 + 1 / 64) * scale };
  });
  await page.mouse.move(node.x, node.y);
  await page.waitForFunction(() => {
    const frame = window.appTrace.frames.at(-1)!;
    return (
      frame.hoveredId === 'node-0' &&
      frame.focusedId === 'node-0' &&
      frame.selection.includes('node-0')
    );
  });
  const controls = page.getByRole('button', { name: 'Controls', exact: true });
  await controls.press('Enter');
  const initialUrl = page.url();
  const from = await page.evaluate(() => window.appTrace.frames.length);
  await page.getByRole('button', { name: 'Run benchmark', exact: true }).press('Enter');
  await page.waitForFunction(
    (offset) =>
      window.appTrace.frames
        .slice(offset)
        .some((frame) => frame.stats.visibleInstances === 10001 && frame.stats.chunkUploads > 0),
    from,
    { polling: 25, timeout: 90_000 },
  );
  const measured = await page.evaluate((offset) => {
    const warm = window.appTrace.frames
      .slice(offset)
      .filter((frame) => frame.stats.visibleInstances === 10001 && frame.stats.chunkUploads > 0);
    return { warm, previews: window.appTrace.previews.length };
  }, from);
  expect(measured.previews).toBe(0);
  for (const frame of measured.warm) {
    expect(frame).toMatchObject({
      selection: [],
      focusedId: null,
      hoveredId: null,
      stats: { viewMode: 'isometric', detail: 'coarse' },
    });
  }
  await page.getByRole('button', { name: 'Cancel benchmark' }).press('Enter');
  await waitIdle(page);
  const report = await downloadReport(page);
  expect(report.status).toBe('invalid');
  expect(report.reasons.join(' ')).toMatch(/cancel|abort/i);
  expect(report.profile).toMatchObject(profile);
  expect(report.warmInit.length).toBeGreaterThan(0);
  expect(report.trajectories.length).toBeLessThan(5);
  expect(page.url()).toBe(initialUrl);
  await expect(page.getByRole('button', { name: 'Run benchmark', exact: true })).toBeEnabled();
  expect(await page.evaluate(() => window.appTrace.frames.at(-1)!.stats)).toMatchObject({
    viewMode: 'plan',
    visibleInstances: 101,
  });
  await page.getByRole('button', { name: 'Assets', exact: true }).press('Enter');
  await page.waitForFunction(() => window.appTrace.previews.length > 0);
  expect(
    await page.evaluate(() =>
      window.appTrace.previews.every(
        (preview) => preview.mode === 'plan' && preview.theme === 'light' && preview.lit,
      ),
    ),
  ).toBe(true);
});
