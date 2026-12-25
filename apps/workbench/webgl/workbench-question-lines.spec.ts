import type { ScreenPoint } from 'strategl';
import { expect, frame, openApp, projection, test, waitIdle } from './app-fixture.js';
import {
  allNodesBox,
  query,
  button,
  show,
  lines,
  marker,
  saved,
  links,
  center,
  drag,
  enable,
  expectContextLoss,
} from './question-fixture.js';

// Fixed fixture centers and measured heights, independent of the host projection code.
const centers: Record<string, [number, number, number]> = {
  hall: [4, 26, 0.36],
  depot: [7, 26, 0.36],
  gate: [5, 23, 0.36],
  court: [5, 10, 0.36],
  tower: [10, 9.5, 3.98],
  block: [6, 5, 0.72],
  annex: [5, 14.5, 0.36],
};

test('matches a full scan of the displayed centers in both projections', async ({ page }) => {
  await enable(page);
  for (const mode of ['plan', 'isometric'] as const) {
    await page.evaluate((mode) => {
      const engine = window.appTrace.engine!;
      engine.setViewMode(mode);
      engine.flyTo({ centerU: 7.5, centerV: 15, zoom: mode === 'plan' ? 20 : 36 }, 0);
    }, mode);
    await waitIdle(page);
    const { project } = projection(await frame(page));
    const points = Object.entries(centers).map(([id, coords]) => ({ id, ...project(...coords) }));
    const visible = await page.evaluate((points) => {
      const engine = window.appTrace.engine!;
      const { frameId } = engine.getPresentedCamera()!;
      return points.filter(({ id, x, y }) => {
        const hit = engine.pickPresented(frameId, x, y);
        return hit?.kind === 'node' && hit.id === id;
      });
    }, points);
    expect(visible.some((p) => p.id === 'block')).toBe(mode === 'plan');
    expect(visible.some((p) => p.id === 'hall')).toBe(true);
    for (const [x, y] of [
      [250, 100],
      [500, 122],
      [575, 213],
      [603, 255],
    ] as const) {
      const expected = visible
        .filter((p) => p.x >= x && p.y >= y && p.x <= 880 && p.y <= 670)
        .map((p) => p.id)
        .sort();
      if ((await saved(page)).targets.length) {
        await button(page, 'Clear').click();
      }
      await button(page, 'Box select').click();
      await drag(page, { x: 880, y: 670 }, { x, y });
      expect((await saved(page)).targets).toEqual(expected);
    }
  }
});

test('updates the displayed endpoints on every frame, including an exact blend tie', async ({
  page,
}) => {
  await openApp(page, query.replace('motion=reduce', 'motion=allow'));
  await show(page).check();
  const box = await allNodesBox(page);
  await button(page, 'Box select').click();
  await drag(page, box.from, box.to);
  await lines(page).check();
  await waitIdle(page);
  const samples = await page.evaluate(() => {
    const { engine } = window.appTrace;
    const e = engine!;
    let time = Math.ceil(performance.now());
    const now = performance.now.bind(performance);
    const request = window.requestAnimationFrame.bind(window);
    const queue: FrameRequestCallback[] = [];
    window.requestAnimationFrame = (callback) => queue.push(callback);
    performance.now = () => time;
    const measure = () => {
      const frame = window.appTrace.frames.at(-1)!;
      const from = document.querySelector('.question-marker')!.getBoundingClientRect();
      const links = Array.from(
        document.querySelectorAll<SVGLineElement>('.question-lines line'),
        (el) => ({
          id: el.dataset.target!,
          x: el.x2.baseVal.value,
          y: el.y2.baseVal.value,
          error: Math.hypot(
            el.x1.baseVal.value - from.left - from.width / 2,
            el.y1.baseVal.value - from.top - from.height / 2,
          ),
        }),
      );
      return { frame, links };
    };
    const frames = [measure()];
    function step(ms = 0) {
      time += ms;
      for (const callback of queue.splice(0)) {
        callback(time);
      }
      frames.push(measure());
    }
    try {
      e.panBy(44, -29);
      frames.push(measure());
      step();
      e.flyTo({ centerU: 4, centerV: 26, zoom: 2.4 }, 0);
      step();
      step(45);
      step(45);
      step(1);
      step(89);
      e.flyTo({ centerU: 7.5, centerV: 15, zoom: 20 }, 0);
      step();
      step(180);
      e.setViewMode('isometric');
      step();
      step(180);
      e.panBy(-25, 40);
      step();
    } finally {
      performance.now = now;
      window.requestAnimationFrame = request;
      for (const callback of queue) {
        request(callback);
      }
    }
    return frames;
  });
  expect(samples[0]).toEqual(samples[1]);
  expect(samples[2]!.frame.origin.x).toBeCloseTo(samples[0]!.frame.origin.x + 44);
  const tie = samples.find((sample) => sample.frame.stats.detailTransition?.weightB === 0.5);
  expect(tie?.frame.stats.detailTransition?.active).toBe('a');
  expect(tie?.links.map((p) => p.id)).toContain('hall');
  expect(samples.some((sample) => sample.frame.stats.detailTransition?.active === 'b')).toBe(true);
  for (const { frame, links } of samples) {
    const overview = frame.stats.detail === 'summary';
    const ids = links.map((p) => p.id);
    expect(ids).toContain('tower');
    expect(ids.includes('hall')).toBe(!overview);
    if (frame.stats.viewMode === 'isometric') {
      expect(ids).not.toContain('block');
    }
    for (const point of links) {
      const target = projection(frame).project(...centers[point.id]!);
      expect(point.error).toBeLessThan(1);
      expect(
        Math.hypot(point.x - target.x, point.y - target.y),
        point.id + ' on frame ' + frame.stats.frameId,
      ).toBeLessThan(1);
    }
  }
  expect(samples.at(-1)!.frame.stats.viewMode).toBe('isometric');
});

test('maps CSS transforms both ways and keeps previews and lost frames out of the hit set', async ({
  page,
}) => {
  await enable(page);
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
  const rect = (await page.getByRole('application').boundingBox())!;
  const toClient = ({ x, y }: ScreenPoint) => ({ x: rect.x + x * 0.74, y: rect.y + y * 0.86 });
  const project = projection(await frame(page)).project;
  const hall = toClient(project(4, 26));
  await button(page, 'Box select').click();
  await drag(page, toClient(project(3, 25)), toClient(project(5.5, 27)));
  await lines(page).check();
  expect(await links(page)).toEqual(['hall']);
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
  for (const [i, p] of [moved, hall].entries()) {
    expect(Math.hypot(p.x - ends[i]!.x, p.y - ends[i]!.y)).toBeLessThan(1);
  }
  await page.evaluate(
    ({ x, y }) => {
      const e = window.appTrace.engine!;
      e.setPreviews([
        {
          mode: 'plan',
          key: 'test',
          specimenId: e.specimens[0]!.id,
          rectCss: { x: x - 40, y: y - 40, width: 80, height: 80 },
        },
      ]);
    },
    project(4, 26),
  );
  await waitIdle(page);
  expect(await links(page)).toEqual([]);
  await page.evaluate(() => window.appTrace.engine!.setPreviews([]));
  await waitIdle(page);
  expect(await links(page)).toEqual(['hall']);
  const ext = await page.evaluateHandle(() =>
    [...window.appTrace.contexts][0]!.getExtension('WEBGL_lose_context')!,
  );
  await ext.evaluate((gl) => gl.loseContext());
  await expect(marker(page)).not.toBeVisible();
  expect(await links(page)).toEqual([]);
  await expect(button(page, 'Focus hall')).toBeDisabled();
  await ext.evaluate((gl) => gl.restoreContext());
  await expect(marker(page)).toBeVisible();
  await expect.poll(() => links(page)).toEqual(['hall']);
  await expectContextLoss(page);
  await waitIdle(page);
  await page.evaluate(() => window.appTrace.engine!.panBy(-350, 0));
  await waitIdle(page);
  await expect(marker(page)).not.toBeVisible();
  expect(await links(page)).toEqual([]);
  await button(page, 'Auto').click();
  await expect(marker(page)).toBeVisible();
  expect(await links(page)).toEqual(['hall']);
});

test('discards all stale endpoints when the surface changes during a hit', async ({ page }) => {
  await enable(page);
  const box = await allNodesBox(page);
  await button(page, 'Box select').click();
  await drag(page, box.from, box.to);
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
  const { project } = projection(current);
  const rendered = page.locator('.question-lines line');
  await expect(rendered).toHaveCount(7);
  const endpoints = await rendered.evaluateAll((elements) =>
    elements.map((line) => ({
      id: line.getAttribute('data-target')!,
      x: Number(line.getAttribute('x2')),
      y: Number(line.getAttribute('y2')),
    })),
  );
  for (const { id, x, y } of endpoints) {
    const expected = project(...centers[id]!);
    expect(x).toBeCloseTo(expected.x, 2);
    expect(y).toBeCloseTo(expected.y, 2);
  }
  expect((await frame(page)).stats.frameId).toBe(current.stats.frameId);
});

function displayedEnd(line: SVGLineElement) {
  const point = line.getPointAtLength(line.getTotalLength()).matrixTransform(line.getScreenCTM()!);
  return { x: point.x, y: point.y };
}

test('shares the map content box with lines, the selection and the handle', async ({ page }) => {
  await enable(page);
  const host = page.locator('.graph-host');
  await host.evaluate((el: HTMLElement) => {
    el.style.padding = '12px 0 12px 120px';
  });
  await page.waitForFunction(() => window.appTrace.engine!.getPresentedCamera()?.widthCss === 1160);
  await waitIdle(page);
  await button(page, 'Box select').click();
  await page.mouse.move(660, 580);
  await page.mouse.down();
  await page.mouse.move(710, 630);
  const box = (await page.locator('.question-box').boundingBox())!;
  await page.mouse.up();
  expect((await saved(page)).targets).toEqual(['depot']);
  await lines(page).check();
  const end = await page.locator('.question-lines line').evaluate(displayedEnd);
  await page.mouse.click(end.x, end.y);
  await waitIdle(page);
  expect(await page.evaluate(() => window.appTrace.lastHit?.id)).toBe('depot');
  expect(box.x).toBeCloseTo(660, 1);
  expect(box.y).toBeCloseTo(580, 1);
  await drag(page, await center(page), { x: 180, y: 200 });
  const pin = await center(page);
  expect(pin.x).toBeCloseTo(180, 1);
  expect(pin.y).toBeCloseTo(200, 1);
  await host.evaluate((el: HTMLElement) => {
    el.hidden = true;
  });
  await expect(host).toBeHidden();
  await host.evaluate((el: HTMLElement) => {
    el.hidden = false;
  });
  await expect(marker(page)).toBeVisible();
});

test('keeps links aligned through host transforms and a withdrawn resize without a new frame', async ({
  page,
}) => {
  await enable(page);
  const hall = projection(await frame(page)).project(4, 26);
  await page.mouse.click(hall.x, hall.y);
  await waitIdle(page);
  await button(page, '+ hall').click();
  await lines(page).check();
  await button(page, 'Center').click();
  const initial = await frame(page);
  const host = page.locator('.graph-host');
  await host.evaluate((el: HTMLElement) => {
    el.style.transform = 'translate(-46px, 30px) scale(0.7, 0.8)';
  });
  const rect = (await page.getByRole('application').boundingBox())!;
  const pin = await center(page);
  expect(pin.x).toBeCloseTo(594, 1);
  expect(pin.y).toBeCloseTo(390, 1);
  const end = await page.locator('.question-lines line').evaluate(displayedEnd);
  expect(end.x).toBeCloseTo(rect.x + hall.x * 0.7, 1);
  expect(end.y).toBeCloseTo(rect.y + hall.y * 0.8, 1);
  async function withdrawResize() {
    const unavailable = await host.evaluate((el: HTMLElement) => {
      el.style.right = '90px';
      const view = window.appTrace.engine!.getPresentedCamera();
      document.querySelector<HTMLButtonElement>('[aria-label="Focus hall"]')!.click();
      el.style.right = '';
      return view;
    });
    expect(unavailable).toBeNull();
    await expect(button(page, 'Focus hall')).toBeEnabled();
    await waitIdle(page);
    expect((await frame(page)).focusedId).toBeNull();
  }
  await withdrawResize();
  await expect(page.locator('.question-lines line')).toBeVisible();
  expect((await frame(page)).stats.frameId).toBe(initial.stats.frameId);

  // An offscreen marker cannot signal recovery through its own size.
  await page.evaluate(() => window.appTrace.engine!.panBy(1500, 0));
  await waitIdle(page);
  await expect(marker(page)).not.toBeVisible();
  const outside = await frame(page);
  await withdrawResize();
  expect((await frame(page)).stats.frameId).toBe(outside.stats.frameId);
});
