import { writeFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import type { ScreenPoint, ViewMode } from 'strategl';
import { expect, frame, openApp, projection, test, waitIdle, zoomTo } from './app-fixture.js';

type Frame = Awaited<ReturnType<typeof frame>>;

function record(sample: Frame, limit: number) {
  const { stats, hoveredId, focusedId, selection } = sample;
  const { visibleInstances, detail, submittedInstances, deferredExpansions } = stats;
  expect(stats.requiredInstances).toBeNull();
  expect(stats.detailTransition).toBeNull();
  expect(submittedInstances).toBeGreaterThan(0);
  expect(submittedInstances).toBeLessThanOrEqual(limit);
  return {
    pitch: projection(sample).pitch,
    visibleInstances,
    detail,
    submittedInstances,
    deferredExpansions,
    hoveredId,
    focusedId,
    selection,
  };
}

async function key(page: Page, key: string) {
  const previous = await frame(page);
  await page.getByRole('application').press(key);
  await expect
    .poll(async () => (await frame(page)).stats.frameId)
    .toBeGreaterThan(previous.stats.frameId);
  await waitIdle(page);
  return frame(page);
}

async function pointAt(page: Page, u: number, v: number, id: string) {
  const { x, y } = projection(await frame(page)).project(u, v, 0.36);
  await page.mouse.move(x, y);
  await expect.poll(async () => (await frame(page)).hoveredId).toBe(id);
  return { x, y };
}

for (const [id, next] of [
  ['R', 'lod-regions'],
  ['n1', 'lod-deep'],
] as const) {
  test(`clears graph interaction when the next preset reuses ${id}`, async ({ page }) => {
    await openApp(page, 'scene=spatial-summaries&motion=reduce&mode=plan');
    if (id === 'R') {
      expect((await key(page, 'Home')).focusedId).toBe(id);
      expect((await key(page, 'Enter')).selection).toEqual([id]);
    } else {
      const { x, y } = await pointAt(page, 6.5, 19.5, id);
      await page.mouse.click(x, y);
      await expect.poll(async () => (await frame(page)).selection).toEqual([id]);
    }

    await page.getByRole('button', { name: 'Controls', exact: true }).click();
    await page.getByLabel('Scene preset').selectOption(next);
    await expect.poll(() => page.evaluate(() => window.appTrace.scene?.preset)).toBe(next);
    await page.getByRole('button', { name: 'Close panel' }).click();
    await waitIdle(page);
    const changed = await frame(page);
    expect(changed).toMatchObject({ focusedId: null, hoveredId: null, selection: [] });
    if (next === 'lod-regions') {
      expect(changed.stats).toMatchObject({ detail: 'summary', visibleInstances: 2 });
    }
    const surface = page.getByRole('application');
    expect(await surface.getAttribute('aria-activedescendant')).toBeNull();
    await surface.press('Enter');
    await waitIdle(page);
    expect((await frame(page)).selection).toEqual([]);
  });
}

async function neighbors(page: Page, mode: ViewMode) {
  await openApp(page, 'scene=lod-regions&motion=reduce&mode=' + mode);
  const start = await frame(page);
  expect(projection(start).pitch).toBeCloseTo(2);
  expect(start.stats).toMatchObject({ detail: 'summary', visibleInstances: 2 });
  const result = [record(start, 154)];
  expect((await key(page, 'Home')).focusedId).toBe('P');
  expect((await key(page, ']')).focusedId).toBe('L');
  const left = await zoomTo(page, 4);
  expect(left.stats).toMatchObject({
    detail: 'mixed',
    visibleInstances: 65,
    deferredExpansions: 1,
  });
  result.push(record(left, 154));
  const { x, y } = await pointAt(page, 5.5, 7.5, 'l1');
  await page.mouse.click(x, y);
  await expect.poll(async () => (await frame(page)).selection).toEqual(['l1']);
  expect((await key(page, 'Escape')).focusedId).toBeNull();

  // Pan toward R, keeping the already-open left branch and its selection.
  const pan = await key(page, 'ArrowRight');
  const { project } = projection(pan);
  const distance = (u: number) => {
    const center = project(u, 12.5);
    return Math.hypot(center.x - 640, center.y - 360);
  };
  expect(distance(34.5)).toBeLessThan(distance(11.5));
  await pointAt(page, 28.5, 7.5, 'R');
  await pointAt(page, 5.5, 7.5, 'l1');
  result.push(record(await frame(page), 154));

  // The last reachable target in R is its peak. Keyboard focus can reclaim the budget.
  const right = await key(page, 'End');
  expect(right).toMatchObject({
    focusedId: 'r0',
    selection: ['l1'],
    hoveredId: 'L',
    stats: { detail: 'mixed', visibleInstances: 65, deferredExpansions: 1 },
  });
  result.push(record(right, 154));
  await pointAt(page, 28.5, 7.5, 'r1');

  await page.getByRole('button', { name: 'Performance and state' }).click();
  await waitIdle(page);
  const metrics = page.getByRole('region', { name: 'Renderer metrics' });
  const metric = (name: string) => metrics.getByText(name, { exact: true }).locator('+ dd');
  await expect(metric('Limit per view')).toHaveText('154');
  await expect(metric('Deferred expansions')).toHaveText('1');
  await expect(metric('Submitted instances')).toHaveText(
    String((await frame(page)).stats.submittedInstances),
  );
  return result;
}

// These layouts use only unit footprints. Project every envelope from the
// observed placements, independently of the resident index and its page cuts.
async function visibleUnits(page: Page, sample: Frame) {
  const placements = await page.evaluate(() => window.appTrace.scene!.nested!.placements);
  const { project } = projection(sample);
  const { width, height } = page.viewportSize()!;
  const axes = [
    [1, 0],
    [0, 1],
    [0.5, 1],
    [-0.5, 1],
  ] as const;
  const ids = new Set<string>();
  for (const { u, v, heightEnvelope, entityId } of placements) {
    const vertices: ScreenPoint[] = [];
    for (const z of [0, heightEnvelope]) {
      vertices.push(
        project(u, v, z),
        project(u + 1, v, z),
        project(u, v + 1, z),
        project(u + 1, v + 1, z),
      );
    }
    const inside = axes.every(([a, b]) => {
      const bound = (Math.abs(a) * width + b * height) / 2;
      const distances = vertices.map(({ x, y }) => a * (x - width / 2) + b * (y - height / 2));
      return Math.min(...distances) <= bound && Math.max(...distances) >= -bound;
    });
    if (inside) {
      ids.add(entityId);
    }
  }
  return ids;
}

async function panTo(page: Page, u: number, v: number, drags: number) {
  const { width, height } = page.viewportSize()!;
  const target = projection(await frame(page)).project(u, v);
  const dx = Math.round((width / 2 - target.x) / drags);
  const dy = Math.round((height / 2 - target.y) / drags);
  const x = Math.round((width - dx) / 2);
  const y = Math.round((height - dy) / 2);
  for (let i = 0; i < drags; i++) {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy);
    await page.mouse.up();
    await waitIdle(page);
  }
  const panned = await frame(page);
  const center = projection(panned).project(u, v);
  expect(Math.abs(center.x - width / 2)).toBeLessThanOrEqual(drags);
  expect(Math.abs(center.y - height / 2)).toBeLessThanOrEqual(drags);
  return panned;
}

async function branches(page: Page, mode: ViewMode) {
  const result = [];
  for (const scene of ['lod-deep', 'lod-uneven']) {
    await openApp(page, 'scene=' + scene + '&motion=reduce&mode=' + mode);
    result.push(record(await frame(page), 48_000));
    const root = await zoomTo(page, 0.02);
    expect(root.stats).toMatchObject({ detail: 'summary', visibleInstances: 1 });
    result.push(record(root, 48_000));
    const partial = await zoomTo(page, scene === 'lod-deep' ? 0.5 : 1);
    expect(partial.stats.detail).toBe('summary');
    expect(partial.stats.visibleInstances).toBe(scene === 'lod-deep' ? 8 : 2);
    result.push(record(partial, 48_000));
    const exact = await zoomTo(page, 5);
    expect(exact.stats.detail).toBe('coarse');
    const visible = await visibleUnits(page, exact);
    expect(exact.stats.visibleInstances).toBe(visible.size);
    if (scene === 'lod-deep') {
      expect(visible.size).toBe(41);
    } else {
      expect(visible.has('s0')).toBe(false);
    }
    result.push(record(exact, 48_000));
    const last = await key(page, 'End');
    expect(visible.has(last.focusedId!)).toBe(true);
    result.push(record(last, 48_000));
    if (scene === 'lod-uneven') {
      // Start on H's last occupied row, then cross its reserve at a constant scale.
      await panTo(page, 3.5, 181.5, 1);
      const heavy = await zoomTo(page, 180);
      expect(heavy.focusedId).toMatch(/^(H|h\d+)$/);
      const heavyUnits = await visibleUnits(page, heavy);
      expect(heavyUnits.size).toBeGreaterThan(0);
      expect(heavyUnits.has('s0')).toBe(false);
      expect(heavy.stats.visibleInstances).toBe(heavyUnits.size);
      result.push(record(heavy, 48_000));
      const small = await panTo(page, 3.5, 206.5, 8);
      expect(await visibleUnits(page, small)).toEqual(new Set(['s0']));
      expect(small.stats).toMatchObject({ detail: 'full', visibleInstances: 1 });
      expect(small.focusedId).toBe('P');
      expect((await key(page, ']')).focusedId).toBe('S');
      await expect(page.getByRole('treeitem')).toHaveAttribute('aria-setsize', '1');
      expect((await key(page, ']')).focusedId).toBe('s0');
      await pointAt(page, 3.5, 206.5, 's0');
      result.push(record(await frame(page), 48_000));
    }
    result.push(record(await zoomTo(page, 0.02), 48_000));
  }
  return result;
}

async function flat(page: Page, mode: ViewMode) {
  await openApp(page, 'scene=lod-flat-100k&motion=reduce&mode=' + mode);
  const start = await frame(page);
  expect(start.stats).toMatchObject({ detail: 'summary', visibleInstances: 1 });
  expect(await page.evaluate(() => window.appTrace.scene)).toMatchObject({
    preset: 'lod-flat-100k',
    nodes: 100_000,
    maxInstances: 32_000,
  });
  const result = [record(start, 32_000)];
  const mixed = await zoomTo(page, 3.05);
  expect(mixed.stats).toMatchObject({ detail: 'mixed', chunkUploads: 0 });
  expect(mixed.stats.visibleInstances).toBeGreaterThan(1_000);
  expect(mixed.stats.deferredExpansions).toBeGreaterThan(0);
  result.push(record(mixed, 32_000));
  // Cell (41, 41) on an 83-cell row. Its third row runs left to right.
  const id = 'n' + ((41 * 83 + 41) * 16 + 2 * 4 + 2);
  const { x, y } = await pointAt(page, 333.5, 333.5, id);
  await page.mouse.click(x, y);
  await expect.poll(async () => (await frame(page)).selection).toEqual([id]);
  for (const command of ['ArrowRight', 'ArrowLeft']) {
    const pan = await key(page, command);
    expect(pan.stats).toMatchObject({ detail: 'mixed', chunkUploads: 0 });
    result.push(record(pan, 32_000));
  }
  const end = await zoomTo(page, projection(start).pitch);
  expect(end).toMatchObject({
    selection: [id],
    stats: { detail: 'summary', visibleInstances: 1, chunkUploads: 0 },
  });
  result.push(record(end, 32_000));
  return result;
}

for (const mode of ['plan', 'isometric'] as const) {
  for (const [name, run] of [
    ['neighbor priority', neighbors],
    ['deep and uneven branches', branches],
    ['flat 100k', flat],
  ] as const) {
    test(`repeats ${name} at both pixel ratios in ${mode}`, async ({ page }) => {
      test.setTimeout(240_000);
      const size = run === flat ? { width: 1440, height: 900 } : { width: 1280, height: 720 };
      await page.setViewportSize(size);
      const first = await run(page, mode);
      expect((await frame(page)).stats.dpr).toBe(1);
      const client = await page.context().newCDPSession(page);
      await client.send('Emulation.setDeviceMetricsOverride', {
        ...size,
        deviceScaleFactor: 2,
        mobile: false,
      });
      const second = await run(page, mode);
      expect((await frame(page)).stats.dpr).toBe(2);
      await writeFile(
        test.info().outputPath('lod-frames.json'),
        JSON.stringify({ mode, ...size, dpr1: first, dpr2: second }, null, 2),
      );
      expect(second).toEqual(first);
    });
  }
}

for (const dpr of [1, 2]) {
  test.describe(`motion at DPR ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });
    for (const mode of ['plan', 'isometric']) {
      test(`reverses a wheel zoom in the neighboring regions in ${mode}`, async ({ page }) => {
        await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
        await openApp(page, `scene=lod-regions&motion=allow&mode=${mode}&debug=none`);
        await key(page, 'Home');
        expect((await key(page, ']')).focusedId).toBe('L');
        await page.clock.pauseAt(new Date('2030-01-01T01:00:00Z'));

        const surface = page.getByRole('application');
        async function zoom(factor: number) {
          await surface.dispatchEvent('wheel', {
            clientX: 640,
            clientY: 360,
            deltaY: -500 * Math.log(factor),
          });
          await page.clock.fastForward(16);
        }

        for (const elapsed of [45, 135]) {
          await zoom(2);
          await page.clock.fastForward(elapsed);
          const outward = await frame(page);
          expect(projection(outward).pitch).toBeCloseTo(4);
          const blend = outward.stats.detailTransition!;
          expect(blend).toMatchObject({
            weightB: elapsed / 180,
            active: elapsed === 45 ? 'a' : 'b',
          });
          expect(outward.stats.visibleInstances).toBe(elapsed === 45 ? 2 : 65);
          expect(outward.submittedAtMs).toBeGreaterThanOrEqual(outward.stats.frameAtMs!);
          expect(blend.submittedA).toBeLessThanOrEqual(154);
          expect(blend.submittedB).toBeLessThanOrEqual(154);
          expect(outward.stats.submittedInstances).toBe(blend.submittedA + blend.submittedB);
          expect(outward.stats.submittedInstances).toBeGreaterThan(154);

          await zoom(0.5);
          const reversed = await frame(page);
          expect(projection(reversed).pitch).toBeCloseTo(2);
          expect(reversed.stats.detailTransition).toMatchObject({
            weightB: blend.weightB,
            active: blend.active,
          });
          await page.clock.fastForward(elapsed);
          expect((await frame(page)).stats).toMatchObject({
            detailTransition: null,
            detail: 'summary',
            visibleInstances: 2,
          });
        }
        await page.clock.runFor(160);
        await waitIdle(page);
      });
    }
  });
}
