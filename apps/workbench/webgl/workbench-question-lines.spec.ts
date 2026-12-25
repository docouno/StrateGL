import type { ScreenPoint } from 'strategl';
import {
  allowAbortedOverlayRequests,
  expect,
  frame,
  openApp,
  test,
  waitIdle,
} from './app-fixture.js';
import {
  badge,
  button,
  center,
  drag,
  enable,
  enableOrdersFixed,
  expectContextLoss,
  lines,
  links,
  marker,
  nodeCenter,
  nodesBox,
  openRegion,
  query,
  saved,
  setTargetSet,
  show,
  waitHostReady,
} from './question-fixture.js';

function displayedEnd(line: SVGLineElement) {
  const point = line.getPointAtLength(line.getTotalLength()).matrixTransform(line.getScreenCTM()!);
  return { x: point.x, y: point.y };
}

test('matches presented exact object centers in both projections and rejects summary peaks', async ({
  page,
}) => {
  await enable(page);
  // At overview zoom, all regions are collapsed summaries: Box select must return empty (never peaks).
  await button(page, 'Box select').click();
  await drag(page, { x: 100, y: 100 }, { x: 850, y: 650 });
  await expect(page.locator('.question-message')).toContainText('No visible centers');

  // Open Orders and verify exact box selection in both plan and isometric.
  await openRegion(page, 'orders');
  for (const mode of ['plan', 'isometric'] as const) {
    await page
      .getByRole('group', { name: 'Projection' })
      .getByRole('button', { name: mode === 'plan' ? 'Plan' : 'Isometric' })
      .click();
    await waitIdle(page);
    // Reframe Orders so key nodes requests and delivery are both presented and exact.
    await page.evaluate(async () => {
      await window.appTrace.engine!.pyramid!.reveal('orders');
    });
    await waitIdle(page);
    const req = await nodeCenter(page, 'requests');
    const del = await nodeCenter(page, 'delivery');
    const box = await nodesBox(page, ['requests', 'delivery'], 8);
    const expected = await page.evaluate(
      ({ from, to }) => {
        const engine = window.appTrace.engine!;
        const view = engine.getPresentedCamera()!;
        const rect = document
          .querySelector<HTMLElement>('[role="application"]')!
          .getBoundingClientRect();
        const x0 = ((from.x - rect.left) * view.widthCss) / rect.width;
        const y0 = ((from.y - rect.top) * view.heightCss) / rect.height;
        const x1 = ((to.x - rect.left) * view.widthCss) / rect.width;
        const y1 = ((to.y - rect.top) * view.heightCss) / rect.height;
        const objs =
          engine.queryPresentedObjects(view.frameId, {
            x: Math.min(x0, x1),
            y: Math.min(y0, y1),
            width: Math.abs(x1 - x0),
            height: Math.abs(y1 - y0),
          }) ?? [];
        return objs
          .filter((o) => o.representation === 'exact')
          .map((o) => o.id)
          .sort();
      },
      { from: box.from, to: box.to },
    );
    expect(expected).toContain('requests');
    expect(req.x).toBeGreaterThan(0);
    expect(del.x).toBeGreaterThan(0);
    await button(page, 'Box select').click();
    await drag(page, box.from, box.to);
    await waitHostReady(page);
    expect((await saved(page))!.fixedTargets).toEqual(expected);
  }
});

test('updates displayed endpoints on every frame including detail transitions and summary collapse', async ({
  page,
}) => {
  allowAbortedOverlayRequests(page);
  await openApp(page, query.replace('motion=reduce', 'motion=allow'));
  await show(page).check();
  await waitHostReady(page);
  await openRegion(page, 'orders');
  await setTargetSet(page, 'fixed');
  const req = await nodeCenter(page, 'requests');
  await page.mouse.click(req.x, req.y);
  await waitIdle(page);
  await button(page, '+ requests').click();
  await waitHostReady(page);
  await lines(page).check();
  await expect.poll(() => links(page)).toEqual(['requests']);

  // Sample every RAF frame during an animated pan + zoom into summary transition,
  // verifying SVG endpoints match the presented exact anchor on every active frame
  // and disappear as soon as the active side switches to summary.
  const sampled = await page.evaluate(async () => {
    const engine = window.appTrace.engine!;
    const surface = document.querySelector<HTMLElement>('[role="application"]')!;
    const view0 = engine.getPresentedCamera()!;
    const frames: {
      frameId: number;
      idle: boolean;
      inTransition: boolean;
      isExact: boolean;
      hasLine: boolean;
      maxError: number;
    }[] = [];

    const recordFrame = () => {
      const view = engine.getPresentedCamera();
      if (!view) {
        return;
      }
      const stats = engine.getStats();
      const target = engine.getPresentedTarget(view.frameId, 'requests');
      const isExact =
        target !== null && target.kind !== 'container' && target.representation === 'exact';
      const line = document.querySelector<SVGLineElement>(
        '.question-lines line[data-target="requests"]',
      );
      let maxError = 0;
      if (isExact && line) {
        const rect = surface.getBoundingClientRect();
        const scale = view.zoom;
        const localX = view.widthCss / 2 + scale * (target.anchor.u - view.centerU);
        const localY = view.heightCss / 2 + scale * (target.anchor.v - view.centerV);
        const expectedX = rect.left + (localX * rect.width) / view.widthCss;
        const expectedY = rect.top + (localY * rect.height) / view.heightCss;
        const svg = line.ownerSVGElement!;
        const svgRect = svg.getBoundingClientRect();
        const actualX = svgRect.left + (line.x2.baseVal.value * svgRect.width) / view.widthCss;
        const actualY = svgRect.top + (line.y2.baseVal.value * svgRect.height) / view.heightCss;
        maxError = Math.hypot(actualX - expectedX, actualY - expectedY);
      }
      frames.push({
        frameId: view.frameId,
        idle: stats.idle,
        inTransition: stats.detailTransition !== null,
        isExact,
        hasLine: line !== null,
        maxError,
      });
    };

    // Animated flight across orders keeping 'requests' inside the viewport (exact frames during motion).
    engine.flyTo(
      { centerU: view0.centerU + 1.5, centerV: view0.centerV - 1.0, zoom: view0.zoom },
      180,
    );
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => requestAnimationFrame(r));
      recordFrame();
      if (engine.getStats().idle && i >= 2) {
        break;
      }
    }

    // Animated zoom out to root summary (crosses detailTransition into summary collapse).
    const root = engine
      .getPresentedContainers(engine.getPresentedCamera()!.frameId)!
      .find((c) => c.parentId === null)!;
    engine.fitBounds(root.bounds, { paddingCss: 8, durationMs: 180 });
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => requestAnimationFrame(r));
      recordFrame();
      if (engine.getStats().idle && engine.getStats().detailTransition === null && i >= 2) {
        break;
      }
    }
    return frames;
  });

  const nonIdleExact = sampled.filter((f) => !f.idle && f.isExact);
  const transitionFrames = sampled.filter((f) => f.inTransition);
  const summaryFrames = sampled.filter((f) => !f.isExact);
  expect(nonIdleExact.length).toBeGreaterThan(0);
  expect(transitionFrames.length).toBeGreaterThan(0);
  expect(summaryFrames.length).toBeGreaterThan(0);
  for (const f of sampled) {
    if (f.isExact) {
      expect(f.hasLine).toBe(true);
      expect(f.maxError).toBeLessThan(1);
    } else {
      // Never draw a line to a collapsed summary or promoted peak!
      expect(f.hasLine).toBe(false);
    }
  }
  await waitIdle(page);
  expect((await frame(page)).stats.detail).toBe('summary');
  expect(await links(page)).toEqual([]);
});

test('maps CSS transforms both ways for lines and badges and excludes previews and lost frames', async ({
  page,
}) => {
  await enable(page);
  // First verify summary region badge stays aligned under CSS transform.
  await expect(badge(page, 'orders')).toBeVisible();
  await page.evaluate(() => {
    Object.assign(document.querySelector<HTMLElement>('.graph-host')!.style, {
      inset: '30px auto auto 41px',
      width: '1135.5px',
      height: '666.25px',
      transform: 'scale(0.74,0.86)',
      transformOrigin: '0 0',
    });
  });
  await expect
    .poll(() => page.evaluate(() => window.appTrace.engine!.getPresentedCamera()?.widthCss))
    .toBeCloseTo(1135.5);
  await waitIdle(page);
  const badgeBox = (await badge(page, 'orders').boundingBox())!;
  const ordersCenter = await nodeCenter(page, 'orders');
  expect(
    Math.hypot(
      badgeBox.x + badgeBox.width / 2 - ordersCenter.x,
      badgeBox.y + badgeBox.height / 2 - ordersCenter.y,
    ),
  ).toBeLessThan(2);

  // Open Orders and check scaled fixed link + preview exclusion + context loss/restore.
  await openRegion(page, 'orders');
  await setTargetSet(page, 'fixed');
  const reqClient = await nodeCenter(page, 'requests');
  await page.mouse.click(reqClient.x, reqClient.y);
  await waitIdle(page);
  await button(page, '+ requests').click();
  await waitHostReady(page);
  await lines(page).check();
  await expect.poll(() => links(page)).toEqual(['requests']);

  await drag(page, await center(page), { x: 251, y: 210 });
  const moved = await center(page);
  expect(Math.hypot(moved.x - 251, moved.y - 210)).toBeLessThan(1);
  const ends = await page.locator('.question-lines line').evaluate((node: SVGLineElement) => {
    const matrix = node.getScreenCTM()!;
    return [
      new DOMPoint(node.x1.baseVal.value, node.y1.baseVal.value),
      new DOMPoint(node.x2.baseVal.value, node.y2.baseVal.value),
    ].map((point) => {
      const { x, y } = point.matrixTransform(matrix);
      return { x, y };
    });
  });
  for (const [i, p] of [moved, reqClient].entries()) {
    expect(Math.hypot(p.x - ends[i]!.x, p.y - ends[i]!.y)).toBeLessThan(1.5);
  }

  // Covering the node with a SpecimenPreview hides its line.
  const localReq = await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    const view = engine.getPresentedCamera()!;
    const t = engine.getPresentedTarget(view.frameId, 'requests')!;
    return engine.project(t.anchor.u, t.anchor.v, t.anchor.z, { x: 0, y: 0 });
  });
  await page.evaluate(({ x, y }: ScreenPoint) => {
    const e = window.appTrace.engine!;
    e.setPreviews([
      {
        mode: 'plan',
        key: 'test',
        specimenId: e.specimens[0]!.id,
        rectCss: { x: x - 40, y: y - 40, width: 80, height: 80 },
      },
    ]);
  }, localReq);
  await waitIdle(page);
  expect(await links(page)).toEqual([]);
  await page.evaluate(() => window.appTrace.engine!.setPreviews([]));
  await waitIdle(page);
  expect(await links(page)).toEqual(['requests']);

  // Context loss hides marker and lines; restore brings them back.
  const ext = await page.evaluateHandle(() =>
    [...window.appTrace.contexts][0]!.getExtension('WEBGL_lose_context')!,
  );
  await ext.evaluate((gl) => gl.loseContext());
  await expect(marker(page)).not.toBeVisible();
  expect(await links(page)).toEqual([]);
  await expect(button(page, 'Focus requests')).toBeDisabled();
  await ext.evaluate((gl) => gl.restoreContext());
  await expect(marker(page)).toBeVisible();
  await expect.poll(() => links(page)).toEqual(['requests']);
  await expectContextLoss(page);
  await waitIdle(page);

  // Moving the placed handle off screen hides it; Auto recovers it.
  await page.evaluate(() => window.appTrace.engine!.panBy(-650, 0));
  await waitIdle(page);
  await expect(marker(page)).not.toBeVisible();
  expect(await links(page)).toEqual([]);
  await button(page, 'Auto').click();
  await expect(marker(page)).toBeVisible();
});

test('discards stale endpoints when the surface changes during a hit', async ({ page }) => {
  await enableOrdersFixed(page);
  for (const id of ['requests', 'returns']) {
    const pt = await nodeCenter(page, id);
    await page.mouse.click(pt.x, pt.y);
    await waitIdle(page);
    await button(page, '+ ' + id).click();
  }
  await waitHostReady(page);
  await lines(page).check();
  await button(page, 'Close panel').click();
  await page.mouse.move(400, 200);
  await waitIdle(page);
  const before = (await frame(page)).stats.frameId;
  const sample = await page.evaluateHandle(() => {
    const engine = window.appTrace.engine!;
    const host = document.querySelector<HTMLElement>('.graph-host')!;
    const pick = engine.pickPresented.bind(engine);
    let calls = 0;
    const observed = { during: -1 };
    engine.pickPresented = (id, x, y) => {
      if (++calls !== 2) {
        return pick(id, x, y);
      }
      engine.pickPresented = pick;
      host.style.right = '90px';
      const result = pick(id, x, y);
      host.style.right = '';
      queueMicrotask(() => {
        observed.during = document.querySelectorAll('.question-lines line').length;
      });
      return result;
    };
    engine.panBy(44, 0);
    return observed;
  });
  await waitIdle(page);
  expect((await sample.jsonValue()).during).toBe(0);
  const current = await frame(page);
  expect(current.stats.frameId).toBe(before + 1);
  await expect(page.locator('.question-lines line')).toHaveCount(2);
  expect((await frame(page)).stats.frameId).toBe(current.stats.frameId);
});

test('shares the map content box with lines, selection and handle and survives withdrawn resize', async ({
  page,
}) => {
  await enableOrdersFixed(page);
  const host = page.locator('.graph-host');
  await host.evaluate((el: HTMLElement) => {
    el.style.padding = '12px 0 12px 120px';
  });
  await page.waitForFunction(() => window.appTrace.engine!.getPresentedCamera()?.widthCss === 1160);
  await waitIdle(page);
  const peak = await nodeCenter(page, 'order-64');
  await button(page, 'Box select').click();
  await page.mouse.move(peak.x - 10, peak.y - 10);
  await page.mouse.down();
  await page.mouse.move(peak.x + 10, peak.y + 10);
  const box = (await page.locator('.question-box').boundingBox())!;
  await page.mouse.up();
  await waitHostReady(page);
  expect((await saved(page))!.fixedTargets).toEqual(['order-64']);
  await lines(page).check();
  const end = await page.locator('.question-lines line').evaluate(displayedEnd);
  await page.mouse.click(end.x, end.y);
  await waitIdle(page);
  expect(await page.evaluate(() => window.appTrace.lastHit?.id)).toBe('order-64');
  expect(box.x).toBeCloseTo(peak.x - 10, 1);
  expect(box.y).toBeCloseTo(peak.y - 10, 1);
  await drag(page, await center(page), { x: 240, y: 200 });
  const pin = await center(page);
  expect(pin.x).toBeCloseTo(240, 1);
  expect(pin.y).toBeCloseTo(200, 1);

  // Withdrawn resize recovers without submitting a new frame.
  await button(page, 'Center').click();
  const initial = await frame(page);
  const unavailable = await host.evaluate((el: HTMLElement) => {
    el.style.right = '90px';
    const view = window.appTrace.engine!.getPresentedCamera();
    document.querySelector<HTMLButtonElement>('[aria-label="Focus order-64"]')!.click();
    el.style.right = '';
    return view;
  });
  expect(unavailable).toBeNull();
  await expect(button(page, 'Focus order-64')).toBeEnabled();
  await waitIdle(page);
  await expect(page.locator('.question-lines line')).toBeVisible();
  expect((await frame(page)).stats.frameId).toBe(initial.stats.frameId);
});
