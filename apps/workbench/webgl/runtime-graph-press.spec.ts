import { expect, test } from '@playwright/test';
import { rendered, runtimePage } from './runtime-fixture.js';

for (const phase of ['pointerdown', 'pointerup'] as const) {
  test(`drops a press when a ${phase} pick replaces the scene with equal IDs`, async ({ page }) => {
    await runtimePage(page);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const probe = await page.evaluateHandle((phase) => {
      const { layout, mount } = window.runtimeLab;
      const input = {
        containers: [{ id: 'root', parentId: null }],
        nodes: [{ id: 'top', containerId: 'root', heightEnvelope: 2 }],
        landmarks: [],
        edges: [],
      };
      const scene = layout.packScene(layout.layoutGraph(input).scene);
      const options = { lod: { maxInstances: 4096 } };
      const changes: string[] = [];
      let ready = false;
      const engine = mount({
        ...options,
        scene,
        viewMode: 'plan',
        interaction: { onSelectionChange: (event) => changes.push(event.source) },
        onGraphState: (state) => {
          ready = state.stage === 'ready';
        },
      });
      const surface = window.runtimeLab.canvas.parentElement!;
      let replacedAt = -1;
      surface.addEventListener(
        phase,
        () => {
          // A stable press only checks the ID. The release picks the full hit
          // including its container immediately before delivering the click.
          const field = phase === 'pointerdown' ? 'id' : 'containerId';
          const node = scene.nodes[0]!;
          const value = node[field];
          Object.defineProperty(node, field, {
            get() {
              if (replacedAt < 0) {
                replacedAt = engine.getStats().frameId;
                if (phase === 'pointerdown') {
                  const version = { source: 'b', access: 'a', layout: 'l', view: 'v', data: 'd' };
                  engine.setGraph({ input, version }, options);
                } else {
                  engine.setScene(layout.packScene(layout.layoutGraph(input).scene));
                }
              }
              return value;
            },
          });
        },
        { capture: true, once: true },
      );
      return {
        changes,
        surface,
        ready: () => ready,
        replacedAt: () => replacedAt,
      };
    }, phase);
    await rendered(page);
    const { x, y } = await page.evaluate(() => {
      const { engine } = window.runtimeLab;
      const { minU, maxU, minV, maxV } = engine.interaction.getTarget('top')!.bounds;
      return engine.project((minU + maxU) / 2, (minV + maxV) / 2, 0, { x: 0, y: 0 });
    });
    await page.mouse.move(x, y);
    await page.mouse.down();
    if (phase === 'pointerdown') {
      expect(await probe.evaluate(({ surface }) => surface.hasPointerCapture(1))).toBe(false);
      await expect.poll(() => probe.evaluate(({ ready }) => ready())).toBe(true);
    }
    await page.mouse.up();
    const frame = await probe.evaluate(({ replacedAt }) => replacedAt());
    expect(frame).toBeGreaterThan(0);
    await rendered(page, frame);
    const selection = () => page.evaluate(() => window.runtimeLab.engine.interaction.selection);
    expect(await selection()).toEqual([]);
    expect(await probe.evaluate(({ changes }) => changes)).toEqual([]);
    await page.mouse.click(x, y);
    expect(await selection()).toEqual(['top']);
    expect(await probe.evaluate(({ changes }) => changes)).toEqual(['pointer']);
    expect(errors).toEqual([]);
  });
}
