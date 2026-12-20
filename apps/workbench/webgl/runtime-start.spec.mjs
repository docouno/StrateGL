import { expect, test } from '@playwright/test';
import { observeNavigation } from '../benchmark/navigation-metrics-page.mjs';
import { delivery, limits } from './pyramid-fixture.js';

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

test('publishes the engine before readiness even without a prepared surface or parallel compilation', async ({
  page,
}) => {
  const gate = await fixture(page);
  gate.release();
  await page.evaluate(() => {
    document.querySelector('main').style.border = '1px solid';
    const p = WebGL2RenderingContext.prototype;
    const get = p.getExtension;
    p.getExtension = function (name) {
      return name === 'KHR_parallel_shader_compile' ? null : get.call(this, name);
    };
    window.begin();
  });
  expect(await page.evaluate(() => window.result)).toBe('mounted');
  await page.waitForFunction(() => window.engine.getStats().state === 'ready');
  expect(await page.evaluate(() => window.readyWithEngine)).toBe(true);
});

test('gives the application the graph handle before starting its Worker or loading observer', async ({
  page,
}) => {
  const gate = await fixture(page);
  gate.release();
  await page.evaluate(async () => {
    const { host, mountAsync } = window.testMount;
    const events = (window.events = []);
    let available = false;
    const engine = await mountAsync(host, {
      graph: {
        version: { source: 'db', view: 'map', data: '1', access: 'a', layout: 'grid' },
        input: {
          containers: [{ id: 'root', parentId: null }],
          nodes: [{ id: 'n', containerId: 'root' }],
          edges: [],
          landmarks: [],
        },
        workerFactory() {
          events.push(available ? 'worker' : 'early worker');
          return new Worker('/layout-worker.mjs', { type: 'module' });
        },
      },
      lod: { maxInstances: 4096 },
      onGraphState(event) {
        if (event.stage === 'loading') {
          events.push(available ? 'loading' : 'early loading');
          engine.getStats();
        }
      },
    });
    available = true;
    window.engine = engine;
    events.push('mounted');
  });
  await page.waitForFunction(() => window.events.length >= 3);
  expect(await page.evaluate(() => window.events)).toEqual(['mounted', 'worker', 'loading']);
  await page.waitForFunction(() => window.engine.getStats().frameId > 0);
});

test('keeps the host reserved while reading options and rolls back an adopted host', async ({
  page,
}) => {
  const gate = await fixture(page);
  gate.release();
  const result = await page.evaluate(async () => {
    const { host, scene, mountAsync } = window.testMount;
    const { mount } = await import('strategl');
    let nested;
    let rejected = false;
    const options = {
      get scene() {
        try {
          nested = mount(host, { scene });
        } catch (e) {
          rejected = e instanceof RangeError;
        }
        return scene;
      },
    };
    const installed = await mountAsync(host, options).catch(() => null);
    const outer = !!installed;
    installed?.dispose();
    nested?.dispose();
    const adopt = host.append.bind(host);
    const doc = document.implementation.createHTMLDocument();
    host.append = (...nodes) => {
      adopt(...nodes);
      doc.adoptNode(host);
    };
    const adoption = await mountAsync(host, { scene }).then(
      (e) => {
        e.dispose();
        return 'mounted';
      },
      (e) => e.name,
    );
    const released = [...window.contexts].every((gl) => gl.isContextLost());
    return { rejected, outer, adoption, released, children: host.childElementCount };
  });
  expect(result).toEqual({
    rejected: true,
    outer: true,
    adoption: 'RangeError',
    released: true,
    children: 0,
  });
});

test('starts a map after handoff and never reads a root revoked by its loading callback', async ({
  page,
}) => {
  const gate = await fixture(page);
  gate.release();
  const { root, cache } = delivery();
  const history = await page.evaluate(
    async ({ root, cache, limits }) => {
      const { host, mountAsync } = window.testMount;
      const events = [];
      const scene = {
        source: {
          root,
          loadPart() {
            events.push('read');
            return new Promise(() => {});
          },
          locate() {
            throw new Error('Unexpected locate');
          },
          loadEntityEdges() {
            throw new Error('Unexpected edge lookup');
          },
        },
        limits,
        cache,
      };
      const engine = await mountAsync(host, {
        scene,
        lod: { maxInstances: 32000 },
        onPyramidStateChange(value) {
          events.push(value.state);
          if (value.state === 'loading') {
            engine.setScene(null);
          }
        },
      });
      events.push('mounted');
      await new Promise((resolve) => setTimeout(resolve, 30));
      engine.dispose();
      return events;
    },
    { root, cache, limits },
  );
  expect(history).toEqual(['mounted', 'loading']);
});

test('cancels during installation without leaking the reservation or notifying a ghost engine', async ({
  page,
}) => {
  const gate = await fixture(page);
  gate.release();
  const result = await page.evaluate(async () => {
    const { host, scene, controller, mountAsync } = window.testMount;
    const events = [];
    const prepend = Element.prototype.prepend;
    Element.prototype.prepend = function (...nodes) {
      prepend.apply(this, nodes);
      if (nodes[0] instanceof HTMLCanvasElement) {
        controller.abort();
      }
    };
    const status = await mountAsync(
      host,
      {
        scene,
        onStateChange(state) {
          events.push(state);
        },
      },
      controller.signal,
    ).then(
      () => 'mounted',
      (error) => error.name,
    );
    Element.prototype.prepend = prepend;
    const released = [...window.contexts].every((gl) => gl.isContextLost());
    const next = await mountAsync(host, { scene });
    next.dispose();
    return { status, released, events, children: host.childElementCount };
  });
  expect(result).toEqual({ status: 'AbortError', released: true, events: [], children: 0 });
});

for (const [owner, visibility] of [
  ['host', 'hidden'],
  ['host', 'auto'],
  ['parent', 'auto'],
]) {
  test(
    'skips speculative GL for skipped content on the ' + owner + ' with ' + visibility,
    async ({ page }) => {
      const gate = await fixture(page);
      try {
        await page.evaluate(
          ({ owner, visibility }) => {
            const { host } = window.testMount;
            const parent = document.createElement('div');
            host.replaceWith(parent);
            parent.append(host);
            parent.style.cssText = 'position:absolute;top:20000px;width:320px;height:180px';
            (owner === 'host' ? host : parent).style.contentVisibility = visibility;
            host.append(document.createElement('div'));
          },
          { owner, visibility },
        );
        await page.waitForFunction(
          () => !window.testMount.host.firstChild.checkVisibility({ contentVisibilityAuto: true }),
        );
        await page.evaluate(() => window.begin());
        await gate.requested;
        const contexts = await page.evaluate(() => {
          const { host } = window.testMount;
          const count = window.contexts.size;
          host.style.contentVisibility = 'visible';
          host.parentElement.style.cssText = '';
          return count;
        });
        gate.release();
        expect(await page.evaluate(() => window.result)).toBe('mounted');
        await page.waitForFunction(() => window.engine.getStats().frameId > 0);
        expect(
          await page.evaluate(() => {
            const id = window.engine.interaction.getTarget('obj')?.id;
            window.engine.dispose();
            return id;
          }),
        ).toBe('obj');
        expect(contexts).toBe(0);
      } finally {
        gate.release();
      }
    },
  );
}

test('prepares the field and outlines without exposing a frame or retaining a scratch VAO', async ({
  page,
}) => {
  const gate = await fixture(page);
  gate.release();
  await page.evaluate(observeNavigation);
  const result = await page.evaluate(async () => {
    const { host, scene, mountAsync } = window.testMount;
    const gl = WebGL2RenderingContext.prototype;
    const draw = gl.drawArrays;
    const primed = [];
    let scratch;
    let frames = 0;
    gl.drawArrays = function (...args) {
      const offscreen = this.getParameter(this.DRAW_FRAMEBUFFER_BINDING) !== null;
      const area = Array.from(this.getParameter(this.VIEWPORT));
      if (offscreen && !area[2] && !area[3]) {
        scratch = this.getParameter(this.VERTEX_ARRAY_BINDING);
        primed.push({
          frames,
          count: args[2],
          buffer: !!this.getVertexAttrib(0, this.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING),
        });
      }
      return draw.apply(this, args);
    };
    const done = Promise.withResolvers();
    const engine = await mountAsync(host, {
      scene,
      onFrame() {
        frames++;
        done.resolve();
      },
    });
    window.__measureNavigation({ type: 'mount', engine });
    await done.promise;
    const context = host.querySelector('canvas').getContext('webgl2');
    const stats = engine.getStats();
    const result = {
      primed,
      released: !!scratch && !context.isVertexArray(scratch),
      first: stats.frameId,
      frames,
      size: Array.from(context.getParameter(context.VIEWPORT)),
      state: stats.state,
      error: context.getError(),
      target: engine.interaction.getTarget('obj')?.id,
    };
    engine.dispose();
    return result;
  });
  const pass = { frames: 0, count: 4, buffer: true };
  expect(result).toEqual({
    primed: [pass, pass],
    released: true,
    first: 1,
    frames: 1,
    size: [0, 0, 320, 180],
    state: 'ready',
    error: 0,
    target: 'obj',
  });
});

test('rejects a failed surface preparation before publishing a visible frame', async ({ page }) => {
  const gate = await fixture(page);
  gate.release();
  const result = await page.evaluate(async () => {
    const { host, scene, mountAsync } = window.testMount;
    const gl = WebGL2RenderingContext.prototype;
    const draw = gl.drawArrays;
    let frames = 0;
    let injected = false;
    const done = Promise.withResolvers();
    gl.drawArrays = function (...args) {
      if (!injected && !this.getParameter(this.VIEWPORT)[2]) {
        injected = true;
        this.enable(0xffffffff);
      }
      return draw.apply(this, args);
    };
    const engine = await mountAsync(host, {
      scene,
      onStateChange(state) {
        if (state === 'failed') {
          done.resolve();
        }
      },
      onFrame() {
        frames++;
        done.resolve();
      },
    });
    await done.promise;
    const state = engine.getStats().state;
    engine.dispose();
    return { state, frames, injected };
  });
  expect(result).toEqual({ state: 'failed', frames: 0, injected: true });
});
