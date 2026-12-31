import type { Page } from '@playwright/test';
import type { SceneOptions, ScreenPoint } from 'strategl';
import { createEdgeRouter, layoutGraph, type SceneSnapshot } from 'strategl/layout';
import {
  expect,
  frame,
  openApp,
  pixelDiff,
  projection,
  test,
  waitIdle,
  zoomTo,
} from './app-fixture.js';

async function tracePixels(
  page: Page,
  off: Buffer,
  a: Buffer,
  b: Buffer,
  paths: ScreenPoint[][],
  seam: ScreenPoint[],
  overlap: ScreenPoint,
) {
  return page.evaluate(
    async ({ images, paths, seam, overlap }) => {
      async function decode(data: string) {
        const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
        return ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height);
      }
      const [off, a, b] = await Promise.all(images.map(decode));
      const dpr = devicePixelRatio;
      function color(image: ImageData, p: ScreenPoint) {
        if (p.x < 0 || p.y < 0 || p.x * dpr >= image.width || p.y * dpr >= image.height) {
          throw new Error('Route leaves the unobstructed viewport');
        }
        const i = 4 * (Math.floor(p.y * dpr) * image.width + Math.floor(p.x * dpr));
        return [...image.data.subarray(i, i + 3)];
      }
      const accent = [81, 204, 195];
      function linear(value: number) {
        const c = value / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      }
      function distance(rgb: number[]) {
        return Math.hypot(...accent.map((c, i) => linear(rgb[i]!) - linear(c)));
      }
      return paths.map((path, i) => {
        const image = i === 0 ? a! : b!;
        const other = i === 0 ? b! : a!;
        const gaps: ScreenPoint[] = [];
        for (let j = 1; j < path.length; j++) {
          const start = path[j - 1]!;
          const end = path[j]!;
          const dx = end.x - start.x;
          const dy = end.y - start.y;
          const length = Math.hypot(dx, dy) * dpr;
          // Sample half a device pixel inside each flat cap. Its nearest pixel
          // can straddle the endpoint, particularly in isometric projection.
          const first = j === 1 ? 0.5 : 0;
          const last = j === path.length - 1 ? length - 0.5 : length;
          for (let step = first; ; step = Math.min(step + 0.5, last)) {
            const p = { x: start.x + (dx * step) / length, y: start.y + (dy * step) / length };
            const rgb = color(image, p);
            const atCap = (j === 1 && step < 1) || (j === path.length - 1 && length - step < 1);
            const atTurn = step < 1 || length - step < 1;
            const coverage = atCap ? 0.3 : 0.5;
            if (
              atTurn
                ? distance(rgb) > (1 - coverage) * distance(color(off!, p)) + 0.01
                : accent.some((v, k) => Math.abs(rgb[k]! - v) > 22)
            ) {
              gaps.push(p);
            }
            if (step === last) {
              break;
            }
          }
        }
        const { x, y } = path.at(-1)!;
        const tip = { x: (x + path.at(-2)!.x) / 2, y: (y + path.at(-2)!.y) / 2 };
        return {
          gaps: gaps.slice(0, 3),
          visible: [seam[i]!, overlap, tip].map((p) =>
            color(off!, p).some((c, channel) => Math.abs(c - color(image, p)[channel]!) > 10),
          ),
          otherTip: color(other, tip),
          offTip: color(off!, tip),
        };
      });
    },
    { images: [off, a, b].map((png) => png.toString('base64')), paths, seam, overlap },
  );
}

test('follows route visibility across zoom and resets on preset installation', async ({ page }) => {
  await openApp(page, 'scene=prisms-100&drawer=controls');
  const chooser = page.getByLabel('Scene preset');
  const controls = page.getByRole('group', { name: 'Highlight edge' });
  await expect(controls).toHaveCount(0);
  await chooser.selectOption('shared-corridors');
  await waitIdle(page);
  await controls.getByRole('button', { name: 'A', exact: true }).click();
  const status = controls.getByRole('status');
  await expect(status).toContainText('shown');
  await zoomTo(page, 0.25);
  await expect(status).toContainText('hidden');
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  await waitIdle(page);
  await zoomTo(page, 18);
  await expect(status).toContainText('shown');
  await chooser.selectOption('nested-graph');
  await waitIdle(page);
  await expect(controls).toHaveCount(0);
  expect((await frame(page)).stats.edgeHighlight).toBeNull();
  await chooser.selectOption('shared-corridors');
  await waitIdle(page);
  await expect(controls.getByRole('button', { name: 'Off' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
});

test('keeps the active edge controls disabled after an upload fails', async ({ page }) => {
  await openApp(page, 'scene=shared-corridors&drawer=controls');
  const controls = page.getByRole('group', { name: 'Highlight edge' });
  const enabled = await controls.evaluateHandle((group) => {
    const observed: number[] = [];
    const observe = window.__observeWorkbench;
    window.__observeWorkbench = (event) => {
      if (event.type === 'state' && event.state === 'failed') {
        observed.push(group.querySelectorAll('button:enabled').length);
      }
      observe?.(event);
    };
    const [context] = window.appTrace.contexts;
    Object.defineProperty(context!, 'bufferData', {
      value() {
        throw new Error('Injected upload failure');
      },
    });
    return observed;
  });
  const a = controls.getByRole('button', { name: 'A', exact: true });
  await a.click();
  await expect(controls.getByRole('status')).toHaveText('Renderer unavailable.');
  expect(await enabled.jsonValue()).toEqual([0]);
  await expect(a).toBeDisabled();
  await expect(controls.getByRole('button', { name: 'Off' })).toBeDisabled();
});

test('does not announce Off while the context is lost', async ({ page }) => {
  await openApp(page, 'scene=shared-corridors&drawer=controls');
  const controls = page.getByRole('group', { name: 'Highlight edge' });
  const a = controls.getByRole('button', { name: 'A', exact: true });
  const status = controls.getByRole('status');
  await a.click();
  await expect(status).toContainText('shown');
  const extension = await page.evaluateHandle(() => {
    const [context] = window.appTrace.contexts;
    return context!.getExtension('WEBGL_lose_context')!;
  });
  await extension.evaluate((ext) => ext.loseContext());
  await expect(status).toHaveText('Waiting for a frame.');
  await expect(a).toHaveAttribute('aria-pressed', 'true');
  await expect(controls.getByRole('button', { name: 'Off' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await extension.evaluate((ext) => ext.restoreContext());
  await expect(a).toHaveAttribute('aria-pressed', 'true');
  await expect(status).toContainText('shown');
  const lost = await page.evaluate(() => {
    const trace = window.appTrace;
    const [context] = trace.contexts;
    const unexpected = trace.errors.filter((error) => error !== context!.CONTEXT_LOST_WEBGL);
    const losses = trace.losses;
    trace.losses = 0;
    trace.errors.length = 0;
    return { losses, unexpected };
  });
  expect(lost).toEqual({ losses: 1, unexpected: [] });
  await waitIdle(page);
});

for (const dpr of [1, 2]) {
  test.describe('Shared corridors at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    for (const mode of ['plan', 'isometric'] as const) {
      test(
        'traces both branches in ' + mode + ' without replacing the graph',
        async ({ page }, info) => {
          test.setTimeout(60_000);
          await openApp(page, 'scene=shared-corridors&drawer=controls&mode=' + mode);
          const url = page.url();
          const scene = await page.evaluate(() => window.appTrace.scene!.nested!);
          // Compute expected world positions in Node from the graph the browser installed.
          const layout = layoutGraph(
            {
              ...scene,
              nodes: scene.nodes.map((node, i) => ({
                ...node,
                heightEnvelope: scene.placements[i]!.heightEnvelope,
              })),
            },
            { minFreeSlots: 0, reserveRatio: 0 },
          );
          expect(layout.scene).toEqual(scene);
          const router = createEdgeRouter(layout);
          const controls = page.getByRole('group', { name: 'Highlight edge' });
          const button = (name: string) => controls.getByRole('button', { name, exact: true });
          const surface = page.getByRole('application');
          await surface.press('Home');
          // Root, upper region and four objects in shelf order.
          for (let i = 0; i < 5; i++) {
            await surface.press(']');
          }
          await surface.press('Enter');
          await button('Off').click();
          await waitIdle(page);
          const initial = await frame(page);
          expect(initial).toMatchObject({
            stats: { viewMode: mode, dpr, detail: 'full', edgeHighlight: null },
            selection: ['annex'],
            focusedId: 'annex',
          });
          const { project } = projection(initial);
          const paths = ['A', 'B'].map((id) => {
            const result = router.route(id);
            if (result.status !== 'routed') {
              throw new Error('Expected an open path for ' + id);
            }
            return result.route.points.map(({ u, v }) => project(u, v));
          });
          const seam = [project(2.5, 16), project(12.5, 16)];
          const between = project(8.5, 19);
          const overlap = project(7.75, 9.5);
          // Keep the entire route in the sample with Controls open. Exclude the buttons.
          const image = () =>
            page.screenshot({
              clip: { x: 0, y: 0, width: 900, height: 720 },
            });
          const off = await image();
          await expect(page.getByRole('checkbox', { name: 'Show question' })).toHaveCount(0);
          const active = await surface.getAttribute('aria-activedescendant');
          expect(active).toBeTruthy();
          async function choose(id: string, label: string, key?: 'Enter' | 'Space') {
            const control = button(id);
            if (key) {
              await control.focus();
              await control.press(key);
            } else {
              await control.click();
            }
            await expect(control).toBeFocused();
            await expect(control).toHaveAttribute('aria-pressed', 'true');
            await expect(controls.getByRole('status')).toHaveText(label);
            await waitIdle(page);
            const current = await frame(page);
            expect(current).toMatchObject({
              selection: initial.selection,
              focusedId: initial.focusedId,
              origin: initial.origin,
              unit: initial.unit,
              stats: {
                edgeHighlight:
                  id === 'Off'
                    ? null
                    : { edgeId: id, status: id === 'Blocked' ? 'blocked' : 'shown' },
                attributeUploadBytes: 0,
              },
            });
            expect(await surface.getAttribute('aria-activedescendant')).toBe(active);
            expect(page.url()).toBe(url);
            return image();
          }

          const label = 'A · tower.west → hall.west · shown';
          const a = await choose('A', label);
          await page.screenshot({ path: info.outputPath('A.png') });
          const labelB = 'B · tower.west → depot.corner · shown';
          const b = await choose('B', labelB, 'Enter');
          await page.screenshot({ path: info.outputPath('B.png') });
          for (const result of await tracePixels(page, off, a, b, paths, seam, overlap)) {
            expect(result.gaps).toEqual([]);
            expect(result.visible).toEqual([true, true, true]);
            expect(result.otherTip).toEqual(result.offTip);
          }
          await choose('Off', 'Choose an edge to trace its route.', 'Space');
          expect(await pixelDiff(page, b, await choose('B', labelB))).toBe(0);
          // The highlight overlays the tower in isometric without owning a hit.
          for (const [p, target] of [
            [between, 'root'],
            [overlap, mode === 'plan' ? 'upper' : 'tower'],
          ] as const) {
            await page.mouse.move(p.x, p.y);
            await expect.poll(async () => (await frame(page)).hoveredId).toBe(target);
          }
          // The hover contour crosses the portal in plan and the tower exit in isometric.
          await waitIdle(page);
          const hovered = await tracePixels(page, off, a, await image(), paths, seam, overlap);
          expect(hovered[1]!.gaps).toEqual([]);
          const blocked = await choose('Blocked', 'Blocked · root → tower.west · blocked');
          expect(await pixelDiff(page, off, blocked)).toBe(0);
          expect(await pixelDiff(page, a, await choose('A', label))).toBe(0);
          expect(
            await pixelDiff(page, off, await choose('Off', 'Choose an edge to trace its route.')),
          ).toBe(0);
          // Clicking directly on the highlighted route selects the underlying entity, never the edge.
          await choose('B', labelB);
          for (const [p, target] of [
            [between, 'root'],
            [overlap, mode === 'plan' ? 'upper' : 'tower'],
          ] as const) {
            await page.mouse.click(p.x, p.y);
            await expect.poll(async () => (await frame(page)).selection).toEqual([target]);
            expect((await frame(page)).stats.edgeHighlight).toEqual({
              edgeId: 'B',
              status: 'shown',
            });
          }
          expect(
            await page.evaluate(() => {
              const { contexts, sceneChanges, selectionChanges } = window.appTrace;
              return { contexts: contexts.size, sceneChanges, selectionChanges };
            }),
          ).toEqual({ contexts: 1, sceneChanges: 1, selectionChanges: 3 });
        },
      );
    }
  });
}

function watchNextSnapshot(page: Page) {
  return page.evaluateHandle(() => {
    const engine = window.appTrace.engine!;
    const original = Object.getOwnPropertyDescriptor(engine, 'setScene')!;
    let ref: WeakRef<SceneSnapshot>;
    Object.defineProperty(engine, 'setScene', {
      value(snapshot: SceneSnapshot, options: SceneOptions) {
        Object.defineProperty(engine, 'setScene', original);
        ref = new WeakRef(snapshot);
        engine.setScene(snapshot, options);
      },
    });
    return () => ref.deref();
  });
}

async function enterSharedCorridors(page: Page) {
  await openApp(page, 'scene=prisms-100&mode=plan&motion=reduce&drawer=controls');
  const installed = await watchNextSnapshot(page);
  await page.getByLabel('Scene preset').selectOption('shared-corridors');
  await waitIdle(page);
  expect(await installed.evaluate((read) => !!read())).toBe(true);
  return installed;
}

async function collectGarbage(page: Page) {
  const client = await page.context().newCDPSession(page);
  await client.send('HeapProfiler.collectGarbage');
  await client.detach();
}

async function clearContextLoss(page: Page) {
  await page.waitForFunction(() => window.appTrace.losses > 0);
  expect(
    await page.evaluate(() => {
      const trace = window.appTrace;
      const gl = [...trace.contexts][0]!;
      gl.getError();
      const failed = trace.errors.filter((code) => code !== gl.CONTEXT_LOST_WEBGL);
      const losses = trace.losses;
      trace.errors.length = trace.losses = 0;
      return { losses, failed };
    }),
  ).toEqual({ losses: 1, failed: [] });
}

test('releases the incoming shared-corridors snapshot if disposal interrupts its installation', async ({
  page,
}) => {
  await openApp(page, 'scene=prisms-100&mode=plan&motion=reduce&drawer=controls');
  const installed = await watchNextSnapshot(page);
  await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    const stop = engine.interaction.subscribe(() => {
      if (engine.interaction.getTarget('hall')) {
        stop();
        engine.dispose();
      }
    });
  });
  await page.getByLabel('Scene preset').selectOption('shared-corridors');
  await clearContextLoss(page);
  await expect(page.getByRole('alert')).toContainText('Reload');
  await page.evaluate(() => {
    window.appTrace.scene = null;
    window.appTrace.frames.length = 0;
  });
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await collectGarbage(page);
  expect(await installed.evaluate((read) => !!read())).toBe(false);
});

test('releases the shared-corridors snapshot when a benchmark report outlives the visit', async ({
  page,
}) => {
  const installed = await enterSharedCorridors(page);
  const preset = page.getByLabel('Scene preset');
  await page
    .getByRole('button', { name: 'Run benchmark', exact: true })
    .evaluate((run: HTMLButtonElement) => {
      run.click();
      document.hasFocus = () => false;
    });
  await expect(page.getByText(/Benchmark tab is not active/)).toBeVisible();
  await page.evaluate(() => Reflect.deleteProperty(document, 'hasFocus'));
  expect(await installed.evaluate((read) => !!read())).toBe(true);
  for (const scene of ['prisms-100', 'spatial-summaries']) {
    await preset.selectOption(scene);
    await waitIdle(page);
  }
  await expect(page.getByRole('link', { name: 'Download report' })).toBeVisible();
  await collectGarbage(page);
  expect(await installed.evaluate((read) => !!read())).toBe(false);
});

test('releases the shared-corridors snapshot behind disabled controls after a terminal failure', async ({
  page,
}) => {
  const installed = await enterSharedCorridors(page);
  await page.evaluate(() => {
    const trace = window.appTrace;
    const [context] = trace.contexts;
    Object.defineProperty(context!, 'clear', {
      value() {
        throw new Error('Injected drawing failure');
      },
    });
    trace.engine!.panBy(5, 0);
  });
  await expect(page.getByRole('alert')).toContainText('Reload');
  await page.evaluate(() => {
    window.appTrace.scene = null;
    window.appTrace.frames.length = 0;
  });
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await expect(page.getByRole('button', { name: 'A', exact: true })).toBeDisabled();
  await collectGarbage(page);
  expect(await installed.evaluate((read) => !!read())).toBe(false);
});

test('rejects stale shared-corridors geometryRevision even when IDs, fragments and routes still match', async ({
  page,
}) => {
  const installed = await enterSharedCorridors(page);
  const earlier = await installed.evaluateHandle((read) => structuredClone(read()!));
  const preset = page.getByLabel('Scene preset');
  await preset.selectOption('placement-modes');
  await waitIdle(page);
  await preset.selectOption('shared-corridors');
  await waitIdle(page);
  const sameFragment = await earlier.evaluate((snapshot) => {
    const engine = window.appTrace.engine!;
    const fragment = snapshot.fragments.at(-1)!;
    const target = engine.interaction.getTarget(fragment.logicalContainerId);
    const matches =
      target?.kind === 'container' &&
      target.storage === 'snapshot' &&
      target.fragmentIds[0] === fragment.fragmentId &&
      target.geometryRevision !== snapshot.geometryRevision;
    engine.setScene(snapshot, { routing: true, lod: { maxInstances: 512 } });
    return matches;
  });
  expect(sameFragment).toBe(true);
  // The replacement frame itself must withdraw commands for the old revision.
  await expect(page.getByRole('alert')).toContainText('Scene unavailable');
  await expect(page.getByRole('button', { name: 'A', exact: true })).toHaveCount(0);
});

test('withdraws shared-corridors edge commands if a replacement kept the fragment but dropped routing', async ({
  page,
}) => {
  const installed = await enterSharedCorridors(page);
  await installed.evaluate((read) => window.appTrace.engine!.setScene(structuredClone(read()!)));
  await waitIdle(page);
  await page.getByRole('button', { name: 'B', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Scene unavailable');
  await expect(page.getByRole('button', { name: 'Run benchmark', exact: true })).toBeDisabled();
  await page.getByLabel('Scene preset').selectOption('prisms-100');
  await waitIdle(page);
  await page.getByLabel('Scene preset').selectOption('shared-corridors');
  await waitIdle(page);
  await page.getByRole('button', { name: 'B', exact: true }).click();
  await expect(page.getByText('B ·', { exact: false })).toContainText('shown');
});

test('withdraws shared-corridors commands when removed before its first frame or after focus revocation', async ({
  page,
}) => {
  await openApp(page, 'scene=routed-plan&mode=plan&motion=reduce&drawer=controls');
  const removed = await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    return new Promise<boolean>((resolve) => {
      const observer = new MutationObserver(() => {
        const command = Array.from(document.querySelectorAll('button')).find(
          (btn) => btn.textContent === 'A',
        );
        if (command) {
          observer.disconnect();
          const waiting = !engine.getPresentedCamera() && !!engine.interaction.getTarget('hall');
          engine.setScene(null);
          // A listener can still reach the old handler before React retires it.
          command.click();
          resolve(waiting);
        }
      });
      observer.observe(document.querySelector('main')!, { childList: true, subtree: true });
      const preset = document.querySelector<HTMLSelectElement>('.controls select')!;
      preset.value = 'shared-corridors';
      preset.dispatchEvent(new Event('change', { bubbles: true }));
    });
  });
  expect(removed).toBe(true);
  await expect(page.getByRole('alert')).toContainText('Scene unavailable');
  await expect(page.getByRole('button', { name: 'A', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Run benchmark', exact: true })).toBeDisabled();

  // Also verify focus-revocation path on a settled shared-corridors scene.
  await openApp(page, 'scene=shared-corridors&mode=plan&motion=reduce&drawer=controls');
  await page.evaluate(() => {
    const engine = window.appTrace.engine!;
    engine.interaction.setFocus('hall');
    engine.setScene(null);
  });
  await expect(page.getByRole('alert')).toContainText('Scene unavailable');
  await expect(page.getByRole('button', { name: 'A', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Run benchmark', exact: true })).toBeDisabled();
});

test('disables shared-corridors edge controls on terminal disposal', async ({ page }) => {
  await openApp(page, 'scene=shared-corridors&mode=plan&motion=reduce&drawer=controls');
  await expect(page.getByRole('checkbox', { name: 'Show question' })).toHaveCount(0);
  await page.evaluate(() => window.appTrace.engine!.dispose());
  await clearContextLoss(page);
  await expect(page.getByRole('main')).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('Reload');
  await expect(page.getByRole('button', { name: 'A', exact: true })).toBeDisabled();
  await expect(page.getByLabel('Scene preset')).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Light', exact: true })).toBeDisabled();
});
