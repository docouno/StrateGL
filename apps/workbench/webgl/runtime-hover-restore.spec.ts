import { expect, test } from '@playwright/test';
import { rendered } from './runtime-fixture.js';
import { summaryPage } from './runtime-summaries-fixture.js';

for (const interruption of ['context loss', 'zero width']) {
  test(`rechecks the latest pointer state after ${interruption}`, async ({ page }) => {
    await summaryPage(page, { pitch: 12, center: 'n0' });
    const paused = await page.evaluate(async (interruption) => {
      const { engine, canvas, gl, host, ticks } = window.runtimeLab;
      const { events, point } = window.summaryLab;
      const surface = canvas.parentElement!;
      function move(id: string) {
        const { x, y } = point(id);
        surface.dispatchEvent(
          new PointerEvent('pointermove', { pointerType: 'mouse', clientX: x, clientY: y }),
        );
      }
      move('n0');
      await ticks(2);
      const { frameId } = engine.getStats();
      const loss = gl.getExtension('WEBGL_lose_context')!;
      if (interruption === 'context loss') {
        const lost = new Promise<void>((resolve) =>
          canvas.addEventListener('webglcontextlost', () => resolve(), { once: true }),
        );
        loss.loseContext();
        await lost;
        move('n1');
      } else {
        host.style.width = '0px';
        await ticks(3);
        surface.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }));
      }
      await ticks(2);
      const during = { hover: engine.interaction.hoveredId, changes: events.hover.length };
      if (interruption === 'context loss') {
        loss.restoreContext();
      } else {
        host.style.removeProperty('width');
      }
      return { frameId, during };
    }, interruption);
    expect(paused.during).toEqual({ hover: 'n0', changes: 1 });
    await rendered(page, paused.frameId);
    const expected = interruption === 'context loss' ? 'n1' : null;
    expect(
      await page.evaluate(() => ({
        hover: window.runtimeLab.engine.interaction.hoveredId,
        changes: window.summaryLab.events.hover.map((event) => event.next?.id ?? null),
      })),
    ).toEqual({ hover: expected, changes: ['n0', expected] });
  });
}
