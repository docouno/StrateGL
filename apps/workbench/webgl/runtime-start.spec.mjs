import { expect, test } from '@playwright/test';

// Serve the shipped ESM. Hold only modules that are still missing after
// loading the starter and preparing the in-memory scene.
async function fixture(page) {
  const gate = Promise.withResolvers();
  let holding = false;
  const requested = Promise.withResolvers();
  await page.route('https://start.test/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (/^\/[\w-]+\.mjs$/.test(path)) {
      if (holding) {
        requested.resolve();
        const proceed = await gate.promise;
        if (!proceed) {
          await route.abort();
          return;
        }
      }
      await route.fulfill({
        path: '../../packages/strategl/dist' + path,
        contentType: 'text/javascript',
      });
      return;
    }
    await route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><script type="importmap">{"imports":{"strategl":"/index.mjs","strategl/layout":"/layout.mjs","strategl/start":"/start.mjs"}}</script><main style="width:320px;height:180px"></main>',
    });
  });
  await page.goto('https://start.test/');
  await page.evaluate(async () => {
    const contexts = (window.contexts = new Set());
    const gl = WebGL2RenderingContext.prototype;
    const link = gl.linkProgram;
    window.links = 0;
    gl.linkProgram = function (...args) {
      contexts.add(this);
      window.links++;
      return link.apply(this, args);
    };
    const { mountAsync } = await import('strategl/start');
    const { layoutGraph, packScene } = await import('strategl/layout');
    const host = document.querySelector('main');
    const controller = new AbortController();
    const scene = packScene(
      layoutGraph({
        containers: [{ id: 'root', parentId: null }],
        nodes: [{ id: 'obj', containerId: 'root' }],
        landmarks: [],
        edges: [],
      }).scene,
    );
    window.testMount = { host, scene, controller, mountAsync };
    window.begin = () => {
      window.result = mountAsync(
        host,
        {
          scene,
          onStateChange(state) {
            if (state === 'ready') {
              window.readyWithEngine = !!window.engine;
            }
          },
        },
        controller.signal,
      ).then(
        (engine) => {
          window.engine = engine;
          return 'mounted';
        },
        (error) => error.name,
      );
    };
  });
  holding = true;
  return { requested: requested.promise, release: (ok = true) => gate.resolve(ok) };
}

test('overlaps linking with the import, reuses the surface and follows the live size', async ({
  page,
}) => {
  const gate = await fixture(page);
  try {
    expect(await page.evaluate(() => window.links)).toBe(0);
    await page.evaluate(() => window.begin());
    await gate.requested;
    const before = await page.evaluate(() => {
      window.testMount.host.style.width = '400px';
      return {
        links: window.links,
        contexts: window.contexts.size,
        attached: !!document.querySelector('canvas'),
      };
    });
    expect(before.links).toBeGreaterThan(0);
    expect(before.contexts).toBe(1);
    expect(before.attached).toBe(false);
    expect(
      await page.evaluate(async () => {
        const { host, scene, mountAsync } = window.testMount;
        return mountAsync(host, { scene }).then(
          () => false,
          () => window.contexts.size === 1,
        );
      }),
    ).toBe(true);
    gate.release();
    expect(await page.evaluate(() => window.result)).toBe('mounted');
    await page.waitForFunction(() => window.engine.getStats().frameId > 0);
    expect(
      await page.evaluate(() => {
        const canvas = document.querySelector('canvas');
        const engine = window.engine;
        window.testMount.controller.abort();
        return {
          ready: window.readyWithEngine,
          same: window.contexts.has(canvas.getContext('webgl2')),
          contexts: window.contexts.size,
          links: window.links,
          width: canvas.width,
          id: engine.interaction.getTarget('obj')?.id,
          state: engine.getStats().state,
        };
      }),
    ).toEqual({
      ready: true,
      same: true,
      contexts: 1,
      links: before.links,
      width: 400,
      id: 'obj',
      state: 'ready',
    });
    await page.evaluate(async () => {
      const gl = document.querySelector('canvas').getContext('webgl2');
      const ext = gl.getExtension('WEBGL_lose_context');
      const lost = new Promise((resolve) =>
        gl.canvas.addEventListener('webglcontextlost', resolve, { once: true }),
      );
      ext.loseContext();
      await lost;
      await new Promise(requestAnimationFrame);
      ext.restoreContext();
    });
    await page.waitForFunction(
      (n) =>
        window.links > n &&
        window.engine.getStats().state === 'ready' &&
        window.engine.interaction.getTarget('obj') !== undefined,
      before.links,
    );
    expect(
      await page.evaluate(() => {
        window.engine.dispose();
        return [
          document.querySelectorAll('canvas').length,
          [...window.contexts][0].isContextLost(),
        ];
      }),
    ).toEqual([0, true]);
  } finally {
    gate.release();
  }
});

for (const reason of ['abort', 'import', 'loss']) {
  test('releases the private surface on ' + reason + ' before attachment', async ({ page }) => {
    const gate = await fixture(page);
    try {
      await page.evaluate(() => window.begin());
      await gate.requested;
      if (reason === 'abort') {
        await page.evaluate(() => window.testMount.controller.abort());
      } else {
        if (reason === 'loss') {
          await page.evaluate(() =>
            [...window.contexts][0].getExtension('WEBGL_lose_context').loseContext(),
          );
        }
        gate.release(reason !== 'import');
      }
      const result = await page.evaluate(() => window.result);
      if (reason === 'abort') {
        expect(result).toBe('AbortError');
      } else {
        expect(result).not.toBe('mounted');
      }
      expect(
        await page.evaluate(() => [
          document.querySelectorAll('canvas').length,
          window.contexts.size,
          [...window.contexts][0].isContextLost(),
        ]),
      ).toEqual([0, 1, true]);
    } finally {
      gate.release();
    }
  });
}

test('skips speculative storage for hidden hosts and rejects a cancelled call before linking', async ({
  page,
}) => {
  const gate = await fixture(page);
  try {
    const prior = await page.evaluate(async () => {
      const { host, scene, mountAsync } = window.testMount;
      try {
        await mountAsync(host, { scene }, AbortSignal.abort());
      } catch (e) {
        return [e.name, window.links];
      }
    });
    expect(prior).toEqual(['AbortError', 0]);
    await page.evaluate(() => {
      window.testMount.host.hidden = true;
      window.begin();
    });
    await gate.requested;
    expect(await page.evaluate(() => window.links)).toBe(0);
    gate.release();
    expect(await page.evaluate(() => window.result)).toBe('mounted');
    await page.evaluate(() => {
      window.testMount.host.hidden = false;
    });
    await page.waitForFunction(() => window.engine.getStats().frameId > 0);
    await page.evaluate(() => window.engine.dispose());
  } finally {
    gate.release();
  }
});

test('rejects invalid scene options without retaining resources or blocking a new mount', async ({
  page,
}) => {
  const gate = await fixture(page);
  gate.release();
  expect(
    await page.evaluate(async () => {
      const { mountAsync, host, scene } = window.testMount;
      const a = await mountAsync(host, {}).then(
        () => false,
        () => true,
      );
      const gl = [...window.contexts][0];
      const b = await mountAsync(host, { scene });
      const { mount } = await import('strategl');
      let rejected = false;
      try {
        mount(host, { scene });
      } catch {
        rejected = true;
      }
      b.dispose();
      const c = mount(host, { scene });
      c.dispose();
      return [a, gl.isContextLost(), rejected, host.childElementCount];
    }),
  ).toEqual([true, true, true, 0]);
});
