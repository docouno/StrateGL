import { expect, test } from '@playwright/test';
import { mountRenderer } from './renderer-fixture.js';

test('keeps disposal terminal when reading a frame window closes the backend', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { backend } = lab;
    await lab.ready;
    backend.setChunk('card', lab.chunk());
    const camera = lab.camera('plan', 32);
    const drew = backend.draw({
      ...lab.frame(camera, []),
      get views() {
        backend.dispose();
        return [
          {
            camera,
            background: [0, 0, 0, 1] as const,
            chunks: ['card'],
            rectCss: { x: 0, y: 0, width: 64, height: 64 },
          },
        ];
      },
    });
    return {
      drew,
      state: backend.state,
      error: backend.error,
      states: lab.states,
      contextLost: lab.gl.isContextLost(),
    };
  });
  expect(proof).toEqual({
    drew: false,
    state: 'disposed',
    error: null,
    states: ['ready', 'disposed'],
    contextLost: false,
  });
});

test('makes no GPU submission after disposal while reading the camera', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { backend, gl } = lab;
    await lab.ready;
    const camera = lab.camera('plan', 32);
    const frame = lab.frame(camera, []);
    const drew = backend.draw({
      ...frame,
      camera: {
        ...camera,
        get mode(): 'plan' {
          backend.dispose();
          gl.clearColor(1, 0, 0, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
          return 'plan';
        },
      },
    });
    return { drew, state: backend.state, pixel: lab.pixel(0, 0), error: gl.getError() };
  });
  expect(proof).toEqual({ drew: false, state: 'disposed', pixel: [255, 0, 0, 255], error: 0 });
});

test('restores current descriptors after real context loss', async ({ page }) => {
  await mountRenderer(page);
  const result = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { gl, canvas, backend } = lab;
    const ext = gl.getExtension('WEBGL_lose_context')!;
    await lab.ready;
    backend.setTemplate('box', lab.box());
    backend.setMaterialAtlas(lab.atlas());
    const chunk = lab.chunk([lab.volume([-2, -1, 0, 2, 2, 1], [1, 0, 0, 0])]);
    backend.setChunk('editable', chunk);
    backend.setChunk('removable', lab.chunk([lab.volume([0, -1, 0, 2, 2, 1], [0, 1, 0, 0])]));
    const camera = lab.camera('plan', 30);
    backend.draw(lab.frame(camera, ['editable', 'removable']));
    const before = [lab.pixel(40, 64), lab.pixel(85, 64)];
    const lostEvent = new Promise((resolve) =>
      canvas.addEventListener('webglcontextlost', resolve, { once: true }),
    );
    ext.loseContext();
    await lostEvent;
    lab.reset();
    const lost = { state: backend.state, drew: backend.draw(lab.frame(camera, ['editable'])) };
    let reads = 0;
    backend.patchInstances('editable', [
      {
        batch: 0,
        offset: 0,
        get attributes() {
          if (++reads === 1) {
            backend.setChunk('editable', {
              ...lab.chunk([lab.volume([-2, -1, 0, 2, 2, 1], [0, 1, 0, 0])]),
              geometryRevision: 1,
            });
          }
          return new Float32Array([0, 0, 1, 0]);
        },
      },
    ]);
    backend.setChunk('removable', null);
    const lostWrites = lab.trace.writes.length;
    const restoredEvent = new Promise((resolve) =>
      canvas.addEventListener('webglcontextrestored', resolve, { once: true }),
    );
    // The browser makes the context restorable after dispatch of the loss event completes.
    await new Promise(requestAnimationFrame);
    ext.restoreContext();
    await restoredEvent;
    return { before, lost, lostWrites, reads };
  });
  expect(result).toEqual({
    before: [
      [255, 0, 0, 255],
      [0, 255, 0, 255],
    ],
    lost: { state: 'lost', drew: false },
    lostWrites: 0,
    reads: 1,
  });
  await expect.poll(() => page.evaluate(() => window.renderLab.backend.state)).toBe('ready');
  const recovered = await page.evaluate(() => {
    const lab = window.renderLab;
    const { backend, gl, trace } = lab;
    const frame = lab.frame(lab.camera('plan', 30), ['editable']);
    const first = backend.draw(frame);
    const pixels = [lab.pixel(40, 64), lab.pixel(85, 64)];
    const reuploads = trace.writes.filter((write) => write.path === 'bufferData').length;
    lab.reset();
    backend.draw(frame);
    return {
      states: lab.states,
      invalidations: lab.invalidations,
      first,
      pixels,
      reuploads,
      stable: trace.writes.length,
      error: gl.getError(),
    };
  });
  expect(recovered).toEqual({
    states: ['ready', 'lost', 'pending', 'ready'],
    invalidations: 2,
    first: true,
    pixels: [
      [0, 0, 255, 255],
      [0, 0, 0, 255],
    ],
    reuploads: 3,
    stable: 0,
    error: 0,
  });
});

for (const stage of ['loss', 'restore', 'start', 'poll', 'compile', 'invalidate'] as const) {
  test('keeps disposal terminal during context recovery at ' + stage, async ({ page }) => {
    await mountRenderer(page, 'parallel');
    const result = await page.evaluate(async (stage) => {
      const lab = window.renderLab;
      const { gl, canvas, controls, trace, states } = lab;
      const { tasks } = controls;
      function poll() {
        const [id, callback] = tasks.entries().next().value!;
        tasks.delete(id);
        callback();
      }
      function event(name: string) {
        return new Promise((resolve) => canvas.addEventListener(name, resolve, { once: true }));
      }
      let invalidations = 0;
      const backend = lab.create({
        onStateChange: (state) => states.push(state),
        invalidate: () => invalidations++,
      });
      controls.finish = true;
      poll();
      const ext = gl.getExtension('WEBGL_lose_context')!;
      const query = gl.isContextLost.bind(gl);
      gl.isContextLost = () => {
        const gone = query();
        const { state } = backend;
        if (
          (stage === 'loss' && gone) ||
          (!gone &&
            ((stage === 'restore' && state === 'lost') ||
              (stage === 'start' && state === 'pending' && !trace.created.length) ||
              (stage === 'poll' && state === 'pending' && trace.created.length > 0) ||
              (stage === 'invalidate' && state === 'ready')))
        ) {
          gl.isContextLost = query;
          backend.dispose();
        }
        return gone;
      };
      const lost = event('webglcontextlost');
      ext.loseContext();
      await lost;
      await new Promise(requestAnimationFrame);
      lab.reset();
      if (stage === 'compile') {
        controls.finish = false;
        const check = gl.getProgramParameter.bind(gl);
        Object.defineProperty(gl, 'getProgramParameter', {
          value(program: WebGLProgram, param: number) {
            const ready: unknown = check(program, param);
            backend.dispose();
            return ready;
          },
        });
      }
      const restored = event('webglcontextrestored');
      ext.restoreContext();
      await restored;
      if (tasks.size) {
        poll();
      }
      return {
        state: backend.state,
        terminal: states.slice(states.indexOf('disposed')),
        balanced: trace.created.slice().sort().join() === trace.deleted.slice().sort().join(),
        timers: tasks.size,
        invalidations,
        error: gl.getError(),
      };
    }, stage);
    expect(result).toEqual({
      state: 'disposed',
      terminal: ['disposed'],
      balanced: true,
      timers: 0,
      invalidations: 1,
      error: 0,
    });
  });
}

function useInvalidBufferUsage(): void {
  const { gl } = window.renderLab;
  // Pass an invalid usage to the browser so getError reports a real INVALID_ENUM.
  Object.defineProperty(gl, 'bufferData', {
    configurable: true,
    value: new Proxy(gl.bufferData.bind(gl), {
      apply(call, self, args): void {
        args[2] = gl.TEXTURE_2D;
        Reflect.apply(call, self, args);
      },
    }),
  });
}

function uploadFloor() {
  const lab = window.renderLab;
  const { backend } = lab;
  backend.setChunk('floor', {
    ...lab.chunk(),
    ground: [{ rectangles: new Float32Array([0, 0, 1, 1]), color: [1, 1, 1, 1] }],
  });
  return { state: backend.state, code: backend.error?.code, message: backend.error?.message };
}

test('reports a buffer upload error synchronously for a standalone setChunk', async ({ page }) => {
  await mountRenderer(page);
  await page.evaluate(() => window.renderLab.ready);
  await page.evaluate(useInvalidBufferUsage);
  expect(await page.evaluate(uploadFloor)).toEqual({
    state: 'failed',
    code: 'GPU_RESOURCE_FAILED',
    message: expect.stringContaining('0x500'),
  });
  const saved = await page.evaluate(() => {
    const { backend, api } = window.renderLab;
    backend.dispose();
    const { error } = backend;
    return error instanceof api.WebGL2Error && error.stack === error.toString();
  });
  expect(saved).toBe(true);
});

test('keeps disposal terminal while diagnosing an upload failure', async ({ page }) => {
  await mountRenderer(page);
  await page.evaluate(() => window.renderLab.ready);
  await page.evaluate(useInvalidBufferUsage);
  await page.evaluate(() => {
    const { gl, backend } = window.renderLab;
    const read = gl.getError.bind(gl);
    gl.getError = () => {
      const value = read();
      if (value !== gl.NO_ERROR) {
        const query = gl.isContextLost.bind(gl);
        gl.isContextLost = () => {
          gl.isContextLost = query;
          backend.dispose();
          return query();
        };
      }
      return value;
    };
  });
  expect(await page.evaluate(uploadFloor)).toEqual({ state: 'disposed' });
  expect(await page.evaluate(() => window.renderLab.states)).toEqual(['ready', 'disposed']);
});

test('reports a retained buffer upload error before the restored backend becomes ready', async ({
  page,
}) => {
  await mountRenderer(page);
  await page.evaluate(() => window.renderLab.ready);
  expect(await page.evaluate(uploadFloor)).toMatchObject({ state: 'ready' });
  await page.evaluate(useInvalidBufferUsage);
  await page.evaluate(async () => {
    const { gl, canvas } = window.renderLab;
    const ext = gl.getExtension('WEBGL_lose_context')!;
    const lost = new Promise((resolve) =>
      canvas.addEventListener('webglcontextlost', resolve, { once: true }),
    );
    ext.loseContext();
    await lost;
    await new Promise(requestAnimationFrame);
    ext.restoreContext();
  });
  await expect.poll(() => page.evaluate(() => window.renderLab.backend.state)).toBe('failed');
  const failure = await page.evaluate(() => {
    const { backend, states, invalidations } = window.renderLab;
    return { states, invalidations, code: backend.error?.code, message: backend.error?.message };
  });
  expect(failure).toEqual({
    states: ['ready', 'lost', 'pending', 'failed'],
    invalidations: 1,
    code: 'GPU_RESOURCE_FAILED',
    message: expect.stringContaining('0x500'),
  });
});

test('retains the registration origin of an overlay across owner moves and context loss', async ({
  page,
}) => {
  await mountRenderer(page);
  const original = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    lab.resize(32, 32);
    lab.backend.setChunk('owner', lab.chunk([], 1_000_000));
    lab.backend.setOverlay('owner', lab.line([[-1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1]]));
    lab.backend.draw(lab.frame(lab.camera('plan', 8, 1_000_000, 0), ['owner']));
    return lab.image();
  });
  expect(original.some((v, i) => i % 4 === 0 && v === 255)).toBe(true);
  await page.evaluate(() => {
    const lab = window.renderLab;
    lab.backend.setChunk('owner', { ...lab.chunk([], 1_000_100), geometryRevision: 1 });
  });
  const imageAfterMove = () =>
    page.evaluate(() => {
      const lab = window.renderLab;
      lab.backend.draw(lab.frame(lab.camera('plan', 8, 1_000_100, 0), ['owner']));
      return lab.image();
    });
  expect(await imageAfterMove()).toEqual(original);
  await page.evaluate(async () => {
    const lab = window.renderLab;
    const ext = lab.gl.getExtension('WEBGL_lose_context')!;
    const lost = new Promise((resolve) =>
      lab.canvas.addEventListener('webglcontextlost', resolve, { once: true }),
    );
    ext.loseContext();
    await lost;
    await new Promise(requestAnimationFrame);
    ext.restoreContext();
  });
  await expect.poll(() => page.evaluate(() => window.renderLab.backend.state)).toBe('ready');
  expect(await imageAfterMove()).toEqual(original);
});

test('awaits readiness once and returns the demand-driven loop to idle', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    lab.backend.dispose();
    const frame = lab.frame(lab.camera('plan', 16), ['ground'], [0, 1, 0, 1]);
    let first = false,
      delivered = 0,
      requested = 0;
    let pixel: number[] = [];
    const readyLoop = lab.api.createFrameLoop(
      () => {
        delivered++;
        first = lab.backend.draw(frame);
        pixel = lab.pixel(64, 64);
      },
      {
        now: () => performance.now(),
        requestFrame(callback) {
          requested++;
          return requestAnimationFrame(callback);
        },
        cancelFrame: (id) => cancelAnimationFrame(id),
        setTimer: (fn, delay) => window.setTimeout(fn, delay),
        clearTimer: (id) => clearTimeout(id),
      },
    );
    lab.reset();
    const foreign = WebGL2RenderingContext.prototype.createBuffer.call(lab.gl);
    lab.gl.bindBuffer(lab.gl.ARRAY_BUFFER, foreign);
    lab.gl.bindBuffer(lab.gl.ARRAY_BUFFER, null);
    const backend = lab.create({ invalidate: readyLoop.invalidate });
    backend.setTemplate('box', lab.box());
    backend.setMaterialAtlas(lab.atlas());
    backend.setChunk('ground', {
      ...lab.chunk([lab.volume([1.5, 1.5, 0, 1, 1, 1], [1, 0, 0, 0])]),
      ground: [{ rectangles: new Float32Array([-1, -1, 2, 2]), color: [0, 0, 1, 1] }],
    });
    backend.setOverlay('ground', lab.line([[-2, -2, 0, 2, -2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]]));
    const early = backend.draw(frame);
    for (let i = 0; i < 6; i++) {
      await new Promise(requestAnimationFrame);
    }
    backend.dispose();
    const draws = lab.trace.draws;
    const deletes = lab.trace.deleted.length;
    const handles = lab.trace.created.slice().sort((a, b) => a - b);
    const deleted = lab.trace.deleted.slice().sort((a, b) => a - b);
    const gl = lab.gl;
    const clean =
      gl.getParameter(gl.CURRENT_PROGRAM) === null &&
      lab.programs.every((p) => !gl.isProgram(p)) &&
      lab.shaders.every((s) => !gl.isShader(s));
    backend.dispose();
    const stopped = backend.draw(frame);
    lab.canvas.dispatchEvent(new Event('webglcontextrestored'));
    readyLoop.dispose();
    return {
      delivered,
      requested,
      early,
      first,
      pixel,
      handles,
      deleted,
      clean,
      deletes,
      after: lab.trace.deleted.length,
      stopped,
      draws,
      afterDraw: lab.trace.draws,
      foreignWasPreserved: gl.isBuffer(foreign) && !lab.trace.deleted.includes(-1),
      active: backend.state,
      foreignCreated: Boolean(foreign),
    };
  });
  expect(proof).toMatchObject({
    delivered: 1,
    requested: 1,
    early: false,
    first: true,
    pixel: [0, 0, 255, 255],
    clean: true,
    stopped: false,
    foreignWasPreserved: true,
    active: 'disposed',
    foreignCreated: true,
  });
  expect(proof.handles).toEqual(proof.deleted);
  expect(proof.handles.length).toBeGreaterThan(12);
  expect(proof.after).toBe(proof.deletes);
  expect(proof.afterDraw).toBe(proof.draws);
});

test('recognizes missing WebGL 2 and a real failed program link', async ({ page }) => {
  await mountRenderer(page, 'failed-link');
  const failure = await page.evaluate(async () => {
    const lab = window.renderLab;
    const empty = document.createElement('canvas');
    empty.getContext = () => null;
    const transferred = document.createElement('canvas');
    transferred.transferControlToOffscreen();
    const missing = [empty, transferred].map((canvas) => {
      try {
        lab.api.createWebGL2Backend(canvas);
      } catch (error) {
        if (error instanceof lab.api.WebGL2Error) {
          return error.code;
        }
      }
    });
    const state = await new Promise<string>((resolve) => {
      lab.create({ onStateChange: resolve, invalidate: () => lab.invalidations++ });
    });
    const { backend } = lab;
    return {
      missing,
      state,
      code: backend.error?.code,
      program: backend.error?.program,
      invalidations: lab.invalidations,
      created: lab.trace.created.slice().sort((a, b) => a - b),
      deleted: lab.trace.deleted.slice().sort((a, b) => a - b),
      alive:
        lab.programs.some((p) => lab.gl.isProgram(p)) ||
        lab.shaders.some((s) => lab.gl.isShader(s)),
    };
  });
  expect(failure).toMatchObject({
    missing: ['WEBGL2_UNAVAILABLE', 'WEBGL2_UNAVAILABLE'],
    state: 'failed',
    code: 'PROGRAM_LINK_FAILED',
    program: 'ground',
    invalidations: 0,
    alive: false,
  });
  expect(failure.created).toEqual(failure.deleted);
});

test('discards late shader completion across loss and disposal', async ({ page }) => {
  await mountRenderer(page, 'parallel');
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { tasks } = lab.controls;
    const { trace, canvas, gl } = lab;
    const ext = gl.getExtension('WEBGL_lose_context')!;
    const states: string[] = [];
    function take() {
      const [id, task] = tasks.entries().next().value!;
      tasks.delete(id);
      return task;
    }
    function event(name: string) {
      return new Promise((resolve) => canvas.addEventListener(name, resolve, { once: true }));
    }
    function make() {
      return lab.create({
        onStateChange: (state) => states.push(state),
        invalidate: () => lab.invalidations++,
      });
    }
    const backend = make();
    const frame = lab.frame(lab.camera('plan', 16), []);
    take()();
    take()();
    const pending = {
      state: backend.state,
      polls: trace.polls,
      links: trace.linkChecks,
      drew: backend.draw(frame),
      draws: trace.draws,
      timers: tasks.size,
    };
    const stale = [...tasks.values()][0]!;
    const lost = event('webglcontextlost');
    ext.loseContext();
    await lost;
    const canceledOnLoss = tasks.size;
    const restored = event('webglcontextrestored');
    await new Promise(requestAnimationFrame);
    ext.restoreContext();
    await restored;
    lab.controls.finish = true;
    stale();
    const afterStale = { state: backend.state, links: trace.linkChecks, timers: tasks.size };
    take()();
    const current = {
      state: backend.state,
      links: trace.linkChecks,
      timers: tasks.size,
      invalidations: lab.invalidations,
      drew: backend.draw(frame),
    };
    backend.dispose();

    lab.reset();
    const pendingDispose = make();
    const late = [...tasks.values()][0]!;
    pendingDispose.dispose();
    late();
    const disposedPending = {
      timers: tasks.size,
      drew: pendingDispose.draw(frame),
      invalidations: lab.invalidations,
      allDeleted: trace.created.slice().sort().join() === trace.deleted.slice().sort().join(),
    };
    const lostDispose = make();
    const lostAgain = event('webglcontextlost');
    ext.loseContext();
    await lostAgain;
    lostDispose.dispose();
    const restoredAgain = event('webglcontextrestored');
    await new Promise(requestAnimationFrame);
    ext.restoreContext();
    await restoredAgain;
    return {
      pending,
      canceledOnLoss,
      afterStale,
      current,
      disposedPending,
      states,
      restoredAfterDispose: lostDispose.state,
      timers: tasks.size,
    };
  });
  expect(proof).toEqual({
    pending: { state: 'pending', polls: 8, links: 0, drew: false, draws: 0, timers: 1 },
    canceledOnLoss: 0,
    afterStale: { state: 'pending', links: 0, timers: 1 },
    current: { state: 'ready', links: 4, timers: 0, invalidations: 1, drew: true },
    disposedPending: { timers: 0, drew: false, invalidations: 1, allDeleted: true },
    states: ['lost', 'pending', 'ready', 'disposed', 'disposed', 'lost', 'disposed'],
    restoredAfterDispose: 'disposed',
    timers: 0,
  });
});

test('recovers when a new backend is attached to an already lost canvas', async ({ page }) => {
  await mountRenderer(page);
  const duringLoss = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    const ext = lab.gl.getExtension('WEBGL_lose_context')!;
    const lost = new Promise((resolve) =>
      lab.canvas.addEventListener('webglcontextlost', resolve, { once: true }),
    );
    ext.loseContext();
    await lost;
    lab.backend.dispose();
    const next = lab.create({ invalidate: () => lab.invalidations++ });
    const result = { state: next.state, drew: next.draw(lab.frame(lab.camera('plan', 16), [])) };
    const restored = new Promise((resolve) =>
      lab.canvas.addEventListener('webglcontextrestored', resolve, { once: true }),
    );
    await new Promise(requestAnimationFrame);
    ext.restoreContext();
    await restored;
    return result;
  });
  expect(duringLoss).toEqual({ state: 'lost', drew: false });
  await expect.poll(() => page.evaluate(() => window.renderLab.backend.state)).toBe('ready');
  const recovered = await page.evaluate(() => {
    const lab = window.renderLab;
    const drew = lab.backend.draw(lab.frame(lab.camera('plan', 16), [], [1, 0, 0, 1]));
    return { drew, pixel: lab.pixel(64, 64), invalidations: lab.invalidations };
  });
  expect(recovered).toEqual({ drew: true, pixel: [255, 0, 0, 255], invalidations: 2 });
});
