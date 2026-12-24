import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { openBenchmarkFrame } from '../benchmark/driver.js';
import type { BenchmarkReport } from '../src/benchmark-report.js';
import { applyMermaid, expect, frame, openApp, projection, test, waitIdle } from './app-fixture.js';

// Creating the next software-rendered browser context can outlast the default
// fixture budget after the 600-frame run. Apply the limit before page setup.
test.describe.configure({ timeout: 3 * 60_000 });

test.describe('hardware viewport', () => {
  test.use({ viewport: { width: 1400, height: 800 }, deviceScaleFactor: 2 });

  test('fits the production drawing surface inside a larger display and follows clipping', async ({
    page,
  }) => {
    const app = await openBenchmarkFrame(page, 'https://workbench.test/?drawer=controls', {
      width: 1280,
      height: 720,
      dpr: 2,
    });
    await expect(app.getByText('IDLE 0 FPS', { exact: true })).toBeVisible();
    const canvas = app.locator('canvas');
    const readSize = () =>
      canvas.evaluate((el: HTMLCanvasElement) => {
        const rect = el.getBoundingClientRect();
        const gl = el.getContext('webgl2')!;
        return [
          innerWidth,
          innerHeight,
          rect.width,
          rect.height,
          devicePixelRatio,
          gl.drawingBufferWidth,
          gl.drawingBufferHeight,
        ];
      });
    await expect.poll(readSize).toEqual([1280, 720, 1280, 720, 2, 2560, 1440]);
    // The hardware driver requested fullscreen. Chromium only accepts window
    // resize commands after the window returns to its normal state.
    const session = await page.context().newCDPSession(page);
    try {
      const { windowId } = await session.send('Browser.getWindowForTarget');
      await session.send('Browser.setWindowBounds', {
        windowId,
        bounds: { windowState: 'normal' },
      });
    } finally {
      await session.detach();
    }
    await page.setViewportSize({ width: 1018, height: 657 });
    await expect.poll(readSize).toEqual([1018, 657, 1018, 657, 2, 2036, 1314]);
  });
});

test.describe('hardware display capacity', () => {
  test.use({
    viewport: { width: 1280, height: 720 },
    screen: { width: 800, height: 450 },
    deviceScaleFactor: 2,
  });

  test('rejects an oversized window before loading the production scene', async ({ page }) => {
    const url = 'https://workbench.test/?drawer=controls';
    const requests: string[] = [];
    page.on('request', (request) => requests.push(request.url()));
    await expect(
      openBenchmarkFrame(page, url, { width: 1280, height: 720, dpr: 2 }),
    ).rejects.toThrow('800 × 450 CSS at DPR 2');
    expect(requests).not.toContain(url);
  });
});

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
    expect(warm.submittedInstances).toBeGreaterThan(warm.visibleInstances);
    expect(warm).toMatchObject({ requiredInstances: null, deferredExpansions: 0 });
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
    expect(
      trajectory.samples.every(
        (sample) =>
          sample.chunkUploads === 0 &&
          sample.submittedInstances >= sample.visibleInstances &&
          sample.requiredInstances === null &&
          sample.deferredExpansions === 0,
      ),
    ).toBe(true);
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

async function startDiagramRun(page: Page) {
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const initialUrl = page.url();
  const start = await page.evaluate(() => window.appTrace.frames.length);
  await button('Run benchmark').press('Enter');
  await page.waitForFunction(
    (offset) =>
      window.appTrace.frames
        .slice(offset)
        .some(
          ({ stats }) =>
            stats.viewMode === 'isometric' &&
            stats.visibleInstances === 10001 &&
            stats.chunkUploads > 0,
        ),
    start,
    { polling: 25, timeout: 90000 },
  );
  return { button, initialUrl };
}

async function cancelDiagramRun(page: Page) {
  const { button, initialUrl } = await startDiagramRun(page);
  await button('Cancel benchmark').press('Enter');
  await waitIdle(page);
  await expectRunFocus(page);
  const report = await downloadReport(page);
  expect(report.status).toBe('invalid');
  expect(report.reasons.join(' ')).toMatch(/cancel|abort/i);
  expect(report.profile).toMatchObject(profile);
  expect(report.warmInit.length).toBeGreaterThan(0);
  expect(page.url()).toBe(initialUrl);
  return report;
}

async function showRevisedPlan(page: Page) {
  await openApp(page, 'scene=routed-plan&drawer=controls');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  for (const name of ['Switch to B', 'Hold for review', 'No']) {
    await button(name).press('Enter');
  }
  await waitIdle(page);
  await expect(button('No')).toHaveAttribute('aria-pressed', 'true');
}

async function rejectNextScene(page: Page, target: 'diagram' | 'placement') {
  await page.evaluate((target) => {
    const engine = window.appTrace.engine!;
    const install = engine.setScene.bind(engine);
    engine.setScene = (...args: unknown[]) => {
      const scene = args[0];
      if (
        scene &&
        typeof scene === 'object' &&
        (target === 'diagram'
          ? 'kind' in scene && scene.kind === 'diagram'
          : 'branches' in scene && Array.isArray(scene.branches) && scene.branches.length > 0)
      ) {
        engine.setScene = install;
        args[0] = { ...scene, geometryRevision: -1 };
      }
      return Reflect.apply(install, engine, args) as null;
    };
  }, target);
}

for (const target of ['Separated', 'nested-graph']) {
  test(`opens ${target} after a failed map restore`, async ({ page }) => {
    await openApp(page, 'scene=placement-modes&placement=docked&drawer=controls');
    const { button } = await startDiagramRun(page);
    await rejectNextScene(page, 'placement');
    await button('Cancel benchmark').press('Enter');
    await expect(button('Restore scene')).toBeVisible();
    if (target === 'Separated') {
      await button('Separated').press('Enter');
    } else {
      await page.getByLabel('Scene preset').selectOption(target);
    }
    await expect(page.getByRole('alert')).toHaveCount(0);
    await waitIdle(page);
    const params = new URL(page.url()).searchParams;
    expect(params.has('placement')).toBe(false);
    expect(params.get('scene')).toBe(target === 'Separated' ? 'placement-modes' : target);
    expect(await page.evaluate(() => !!window.appTrace.readTarget?.('marker'))).toBe(true);
    await expect(button('Run benchmark')).toBeEnabled();
  });
}

test('retries the saved diagram revision after a failed benchmark restore', async ({ page }) => {
  await showRevisedPlan(page);
  const { button, initialUrl } = await startDiagramRun(page);
  await rejectNextScene(page, 'diagram');
  await button('Cancel benchmark').press('Enter');
  await expect(button('Restore scene')).toBeVisible();
  await expect(button('No')).toHaveCount(0);
  await button('Restore scene').press('Enter');
  await waitIdle(page);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(button('Hold for review')).toBeEnabled();
  await expect(button('Clear')).toHaveAttribute('aria-pressed', 'true');
  expect(page.url()).toBe(initialUrl);
  expect(await page.evaluate(() => !!window.appTrace.readTarget?.('hold'))).toBe(true);
});

for (const target of ['placement', 'diagram'] as const) {
  test(`keeps the Mermaid draft when the benchmark return to a ${target} is rejected`, async ({
    page,
  }) => {
    await openApp(page, 'scene=placement-modes&placement=docked&drawer=controls');
    await page.evaluate(() => history.pushState(null, '', location.href));
    await page.getByLabel('Scene preset').selectOption('mermaid-flowchart');
    const field = page.getByRole('textbox', { name: 'Mermaid source' });
    const edited = (await field.inputValue()).replace('Issue refund', 'Confirm order');
    const sheet = await applyMermaid(page, edited);
    await sheet.dispose();
    const draft = edited + '\nBAD';
    await field.fill(draft);
    await page.getByRole('button', { name: 'Apply', exact: true }).press('Enter');
    await expect(page.locator('.plan-notice')).toContainText('Draft rejected.');
    const { button, initialUrl } = await startDiagramRun(page);
    await rejectNextScene(page, target);
    if (target === 'placement') {
      await page.goBack();
      await expect(page.getByText('Could not apply settings')).toBeVisible();
    } else {
      await button('Cancel benchmark').press('Enter');
      await expect(button('Restore scene')).toBeVisible();
      await expect(field).toHaveValue(draft);
      await expect(field).not.toBeEditable();
      await expect(button('Run benchmark')).toBeDisabled();
      await expect(page.getByRole('application')).toHaveCount(0);
      expect(await page.evaluate(() => !!window.appTrace.readTarget?.('node-0'))).toBe(false);
      await button('Restore scene').press('Enter');
    }
    await expect(page.locator('.plan-notice')).toHaveText('Draft rejected. Showing revision 3.');
    await expect(field).toBeEditable();
    await expect(field).toHaveValue(draft);
    await expect(button('Confirm order · C')).toBeEnabled();
    expect(page.url()).toBe(initialUrl);
  });
}

test('starts the unchanged benchmark on a revised diagram and restores its current commands', async ({
  page,
}) => {
  await showRevisedPlan(page);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await cancelDiagramRun(page);
  await expect(button('Clear')).toHaveAttribute('aria-pressed', 'true');
  await expect(button('Hold for review')).toBeEnabled();
  const restored = await page.evaluate(() => window.appTrace.frames.at(-1)!);
  expect(restored).toMatchObject({
    stats: { viewMode: 'plan', visibleInstances: 5 },
    selection: [],
    focusedId: null,
  });
});

async function cancelDuringImport(page: Page) {
  // Cancel in the same task, before the import promise can resolve.
  await page.getByRole('button', { name: 'Run benchmark' }).evaluate((run: HTMLButtonElement) => {
    run.click();
    document.querySelector<HTMLButtonElement>('.run-state button')!.click();
  });
}

async function expectRunFocus(page: Page) {
  const run = page.getByRole('button', { name: 'Run benchmark', exact: true });
  await expect(run).toBeFocused();
  await expect(run).toBeInViewport({ ratio: 1 });
  expect(
    await run.evaluate((button) => {
      const rect = button.getBoundingClientRect();
      const scroll = button.closest('.controls-scroll')!.getBoundingClientRect();
      return rect.top >= scroll.top && rect.bottom <= scroll.bottom;
    }),
  ).toBe(true);
}

test('keeps the original snapshot when a benchmark ends before the first replacement', async ({
  page,
}) => {
  await openApp(page, 'scene=shared-corridors&drawer=controls');
  // Lose focus during import, before the benchmark can install its first map.
  await page.getByRole('button', { name: 'Run benchmark' }).evaluate((run: HTMLButtonElement) => {
    run.click();
    document.hasFocus = () => false;
  });
  await expect(page.getByText(/Benchmark tab is not active/)).toBeVisible();
  await page.evaluate(() => Reflect.deleteProperty(document, 'hasFocus'));
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expectRunFocus(page);
  const edges = page.getByRole('group', { name: 'Highlight edge' });
  await edges.getByRole('button', { name: 'A', exact: true }).click();
  await expect(edges.getByRole('status')).toContainText('shown');
});

for (const scene of ['routed-plan', 'drakon']) {
  test('clears the path on ' + scene + ' when cancelled during import', async ({ page }) => {
    await openApp(page, 'scene=' + scene + '&drawer=controls');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const review = scene === 'drakon';
    await button(review ? 'Guarded' : 'Switch to B').press('Enter');
    const step = button(review ? 'Address to Process' : 'Hold for review');
    await step.press('Enter');
    await button(review ? 'Late' : 'No').press('Enter');
    await waitIdle(page);
    const before = await frame(page);
    expect(before.selection).toHaveLength(1);
    await cancelDuringImport(page);
    await expect(button(review ? 'Off' : 'Clear')).toHaveAttribute('aria-pressed', 'true');
    await expect(step).toBeEnabled();
    await waitIdle(page);
    expect(await frame(page)).toMatchObject({ selection: [], focusedId: null });
    await expectRunFocus(page);
    await expect(page.getByRole('link', { name: 'Download report' })).toHaveCount(0);
  });

  test(
    'keeps watching ' + scene + ' when the benchmark returns the same controller',
    async ({ page }) => {
      await openApp(page, 'scene=' + scene + '&drawer=controls');
      const id = scene === 'drakon' ? 'request' : 'check';
      const run = page.getByRole('button', { name: 'Run benchmark' });
      // Revocation drops later callbacks on the same controller.
      await page.evaluate((id) => {
        const engine = window.appTrace.engine!;
        const { interaction } = engine;
        const stop = interaction.subscribe(() => {
          if (interaction.selection.includes(id)) {
            stop();
            engine.setScene(null);
          }
        });
      }, id);
      await cancelDuringImport(page);
      await expectRunFocus(page);
      await waitIdle(page);
      const point = await page.evaluate((id) => {
        const engine = window.appTrace.engine!;
        const b = engine.interaction.getTarget(id)!.bounds;
        return engine.project((b.minU + b.maxU) / 2, (b.minV + b.maxV) / 2, 0, { x: 0, y: 0 });
      }, id);
      await page.mouse.click(point.x, point.y);
      expect(await page.evaluate((id) => window.appTrace.readTarget!(id), id)).toBeNull();
      await expect(page.getByText('Diagram unavailable.', { exact: true })).toBeVisible();
      await expect(run).toBeDisabled();
    },
  );

  test('starts the unchanged benchmark and restores a revised ' + scene, async ({ page }) => {
    await openApp(page, 'scene=' + scene + '&drawer=controls');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const review = scene === 'drakon';
    const step = review ? 'Address to Process' : 'Hold for review';
    const trace = review ? 'Late' : 'No';
    await button(review ? 'Guarded' : 'Switch to B').press('Enter');
    await waitIdle(page);
    const revised = await frame(page);
    await button(step).press('Enter');
    await button(trace).press('Enter');
    await waitIdle(page);
    await expect(button(trace)).toHaveAttribute('aria-pressed', 'true');
    if (review) {
      await expect(button('Follow to Process')).toBeVisible();
    }
    await cancelDiagramRun(page);
    await expect(button(review ? 'Off' : 'Clear')).toHaveAttribute('aria-pressed', 'true');
    await expect(button(step)).toBeEnabled();
    const restored = await frame(page);
    expect(restored).toMatchObject({
      stats: { viewMode: 'plan', visibleInstances: review ? 15 : 5 },
      selection: [],
      focusedId: null,
    });
    if (review) {
      await expect(button('Guarded')).toHaveAttribute('aria-pressed', 'true');
      await expect(button('Follow to Process')).toHaveCount(0);
      expect(restored.origin).toEqual(revised.origin);
      expect(restored.unit).toEqual(revised.unit);
      await button('Late').press('Enter');
      await waitIdle(page);
      await expect(page.getByText('Visible map B')).toBeVisible();
      expect((await frame(page)).stats.submittedInstances).toBeGreaterThan(
        restored.stats.submittedInstances,
      );
      return;
    }
    expect(restored.unit.x - restored.origin.x).toBe(48);
    await button('No').press('Enter');
    await waitIdle(page);
    expect(await page.evaluate(() => window.appTrace.frames.at(-1)!.stats.submittedInstances)).toBe(
      restored.stats.submittedInstances + 12,
    );
  });
}

test('restores a Mermaid sheet and its rejected draft separately after cancellation', async ({
  page,
}) => {
  await openApp(page, 'scene=mermaid-flowchart&drawer=controls');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const field = page.getByRole('textbox', { name: 'Mermaid source' });
  const edited = (await field.inputValue()).replace(
    'C[Issue refund]',
    'X[Check order]\n  X --> C[Issue refund]',
  );
  const sheet = await applyMermaid(page, edited);
  await button('No → X').press('Enter');
  const draft = edited + '\nE -.-> F[Invalid]';
  await field.fill(draft);
  await button('Apply').press('Enter');
  await expect(page.getByRole('alert')).toContainText('Line 8.');
  const report = await cancelDiagramRun(page);
  expect(JSON.stringify(report)).not.toContain('Check order');
  await expect(field).toHaveValue(draft);
  await expect(page.getByRole('alert')).toContainText('Line 8.');
  await expect(page.locator('.plan-notice')).toHaveText('Draft rejected. Showing revision 2.');
  await expect(button('Clear')).toHaveAttribute('aria-pressed', 'true');
  await expect(button('No → X')).toBeEnabled();
  expect(await page.evaluate(() => window.appTrace.scene)).toMatchObject({
    preset: 'mermaid-flowchart',
    revision: 2,
    nodes: 6,
    edges: 6,
  });
  const restored = await page.evaluate(() => window.appTrace.frames.at(-1)!);
  expect(restored).toMatchObject({
    stats: { viewMode: 'plan', visibleInstances: 6 },
    selection: [],
    focusedId: null,
  });
  expect(restored.unit.x - restored.origin.x).toBe(48);

  // The download can outlive the visit. Its cleanup must release the source.
  expect(await sheet.evaluate((ref) => ref.deref()?.containerId)).toBe('mermaid:2');
  const scene = page.getByLabel('Scene preset');
  for (const preset of ['prisms-100', 'spatial-summaries']) {
    await scene.selectOption(preset);
    await waitIdle(page);
  }
  const client = await page.context().newCDPSession(page);
  await client.send('HeapProfiler.collectGarbage');
  await client.detach();
  expect(await sheet.evaluate((ref) => ref.deref())).toBeUndefined();
});

test('keeps the Mermaid source available when rendering fails during measurement', async ({
  page,
}) => {
  await openApp(page, 'scene=mermaid-flowchart&drawer=controls');
  const field = page.getByRole('textbox', { name: 'Mermaid source' });
  const draft = (await field.inputValue()) + '\nBAD';
  await field.fill(draft);
  await page.getByRole('button', { name: 'Apply', exact: true }).press('Enter');
  await expect(page.getByRole('alert')).toContainText('Edit rejected');
  await waitIdle(page);
  await page.evaluate(() => {
    const [gl] = window.appTrace.contexts;
    Object.defineProperty(gl!, 'clear', {
      value() {
        throw new Error('Draw failed');
      },
    });
  });
  const run = page.getByRole('button', { name: 'Run benchmark' });
  await run.press('Enter');
  await expect(page.getByText(/^Invalid run/)).toBeVisible();
  await expect(run).toBeDisabled();
  await expect(field).toHaveJSProperty('readOnly', true);
  await expect(field).toHaveValue(draft);
  await expect(page.getByRole('alert')).toContainText('Copy the source');
});

test('watches the restored Mermaid sheet after a benchmark loses its controller', async ({
  page,
}) => {
  await openApp(page, 'scene=mermaid-flowchart&drawer=controls');
  const field = page.getByRole('textbox', { name: 'Mermaid source' });
  const run = page.getByRole('button', { name: 'Run benchmark' });
  const draft = (await field.inputValue()) + '\nBAD';
  await field.fill(draft);
  await page.getByRole('button', { name: 'Apply' }).press('Enter');
  await page.getByRole('button', { name: 'Issue refund · C' }).press('Enter');
  await waitIdle(page);

  function revokeOnSelection(id: string | null) {
    return page.evaluate((id) => {
      const engine = window.appTrace.engine!;
      const { interaction } = engine;
      const stop = interaction.subscribe(() => {
        if ((interaction.selection[0] ?? null) === id) {
          stop();
          engine.setScene(null);
        }
      });
    }, id);
  }

  // Starting the measurement clears the selection and triggers the first revocation.
  await revokeOnSelection(null);
  await run.press('Enter');
  await expect(page.getByText(/^Invalid run/)).toBeVisible();
  await expect(page.locator('.plan-notice')).toHaveText('Draft rejected. Showing revision 1.');
  const point = projection(await frame(page)).project(3, 5);
  await revokeOnSelection('D');
  await page.mouse.click(point.x, point.y);
  await expect(page.locator('.plan-notice')).toHaveText('Diagram unavailable.');
  await expect(field).toHaveValue(draft);
  await expect(field).toHaveJSProperty('readOnly', true);
  await expect(run).toBeDisabled();
});
