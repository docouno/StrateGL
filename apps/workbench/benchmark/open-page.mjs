// One surface per fresh page. The host retains its own authorized graph.
export async function initialize({ execution, hash, failure }) {
  if (execution === 'main' && !failure) {
    Object.defineProperty(window, 'Worker', { value: undefined });
  }
  window.api = await import('strategl');
  const bytes = await (await fetch('/input')).arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (digest.toHex() !== hash) {
    throw new Error('Input hash mismatch');
  }
  window.input = JSON.parse(new TextDecoder().decode(bytes));
}

export async function start({ warm, hash, viewMode, maxInstances, peak, recovery, failure }) {
  if (window.displayInterrupted !== false) {
    throw new Error('Display interrupted during graph preparation');
  }
  const host = document.querySelector('main');
  const version = {
    source: 'fixture',
    view: 'all',
    data: hash,
    access: 'current',
    layout: 'prisms',
  };
  const graph = { input: window.input, version };
  const report = (window.report = { states: [], frames: [], errors: [], longTasks: [] });
  const errors = report.errors;
  if (failure === 'timeout') {
    graph.workerFactory = () => {
      try {
        return new Worker(URL.createObjectURL(new Blob([''], { type: 'text/javascript' })));
      } catch (error) {
        errors.push('Could not create the silent Worker: ' + String(error));
        throw error;
      }
    };
  } else if (failure === 'factory') {
    graph.workerFactory = () => {
      throw new Error('Rejected factory');
    };
  }
  const lod = { maxInstances };
  const finish = Promise.withResolvers();
  let measuring = !warm;
  const primed = Promise.withResolvers();
  const done = () => {
    measuring = false;
    performance.mark('open/end');
    longTasks.disconnect();
    finish.resolve(report);
  };
  const installations = new Map();
  let retried = false;
  let hit;

  const longTasks = new PerformanceObserver((list) => {
    for (const { startTime, duration } of list.getEntries()) {
      report.longTasks.push({ startTime, duration });
    }
  });
  longTasks.observe({ type: 'longtask' });
  for (const type of ['visibilitychange', 'resize', 'blur', 'webglcontextlost']) {
    window.addEventListener(type, () => errors.push(type), type !== 'blur');
  }

  function onGraphState({ installation, ...event }) {
    if (!measuring) {
      if (event.stage === 'failed') {
        primed.reject(new Error('Warmup failed'));
      }
      return;
    }
    const at = performance.now();
    if (!installations.has(installation)) {
      installations.set(installation, installations.size + 1);
    }
    window.phase = event.stage;
    report.states.push({
      ...event,
      installation: installations.get(installation),
      at,
      gl: window.glStorage?.(),
    });
    if (recovery && !retried && event.stage === 'failed') {
      retried = true;
      queueMicrotask(() => engine.setGraph(graph, { lod }));
    } else if (['failed', 'revoked', 'cancelled'].includes(event.stage)) {
      errors.push(event.reason || event.stage);
      done();
    } else if (event.stage === 'ready') {
      // Allow the compositor to report the final submission. This time is
      // outside all successful presentation timestamps.
      setTimeout(done, 500);
    }
  }

  // Probe through the actual synchronous pointer listener. Controlled hover
  // declines both proposals so the probes never request a highlight frame.
  function onFrame(frameId) {
    if (!measuring) {
      if (
        warm &&
        engine.getStats().state === 'ready' &&
        engine.interaction.getTarget(peak)?.address
      ) {
        primed.resolve();
      }
      return;
    }
    performance.mark('open/frame/' + frameId);
    const canvas = host.querySelector('canvas');
    const gl = canvas.getContext('webgl2');
    const stats = engine.getStats();
    const root = engine.interaction.getTarget('c0')?.bounds;
    const target = engine.interaction.getTarget(peak);
    const screen = (u, v, z) => engine.project(u, v, z, { x: 0, y: 0 });
    const corners = [];
    function probe(point) {
      hit = null;
      canvas.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerType: 'mouse',
          pointerId: 1,
          clientX: point.x,
          clientY: point.y,
        }),
      );
      return { point, hit };
    }
    let ground;
    let tower;
    if (root && target) {
      for (const u of [root.minU, root.maxU]) {
        for (const v of [root.minV, root.maxV]) {
          corners.push(screen(u, v, 0), screen(u, v, target.bounds.maxHeightZ));
        }
      }
      // Controlled hover suppresses repeated proposals. Leave the previous
      // target first so a real pointer on the ground cannot mask this hit.
      probe({ x: -1, y: -1 });
      ground = probe(screen(root.maxU - 0.25, root.maxV - 0.25, 0));
      const b = target.bounds;
      tower = probe(screen((b.minU + b.maxU) / 2, (b.minV + b.maxV) / 2, b.maxHeightZ * 0.35));
    }
    const rect = canvas.getBoundingClientRect();
    const covered =
      corners.length === 8 &&
      corners.every(({ x, y }) => x >= 0 && x < rect.width && y >= 0 && y < rect.height);
    const probed =
      stats.state === 'ready' &&
      stats.frameId === frameId &&
      stats.viewMode === viewMode &&
      stats.detailTransition === null &&
      stats.requiredInstances === null &&
      stats.submittedInstances <= maxInstances &&
      covered &&
      ground?.hit?.kind === 'container' &&
      tower?.hit?.kind === 'node' &&
      tower.hit.id === peak;
    const surface = {
      visible:
        !document.hidden &&
        document.hasFocus() &&
        canvas.checkVisibility({
          visibilityProperty: true,
          opacityProperty: true,
          contentVisibilityAuto: true,
        }) &&
        [ground, tower].every(
          (probe) => probe && document.elementFromPoint(probe.point.x, probe.point.y) === canvas,
        ) &&
        rect.left === 0 &&
        rect.top === 0 &&
        rect.right <= innerWidth &&
        rect.bottom <= innerHeight,
      width: rect.width,
      height: rect.height,
      backingWidth: gl.drawingBufferWidth,
      backingHeight: gl.drawingBufferHeight,
      dpr: devicePixelRatio,
    };
    report.frames.push({
      frameId,
      stage: window.phase,
      installation: report.states.at(-1)?.installation,
      stats,
      surface,
      root,
      corners,
      target,
      ground,
      tower,
      probed,
      at: performance.now(),
      gl: window.glStorage?.(),
    });
  }

  const options = {
    graph,
    viewMode,
    lod,
    theme: 'dark',
    reducedMotion: true,
    onFrame,
    onGraphState,
    interaction: {
      hover: null,
      onHoverChange: (event) => {
        hit = event.hit;
      },
    },
  };
  let engine;
  if (warm) {
    // Use a different installation to warm shaders on this exact surface.
    // Revoke it before timing so no old target can qualify as the first view.
    engine = window.api.mount(host, {
      ...options,
      graph: { ...graph, version: { ...version, data: 'warmup' } },
    });
    await primed.promise;
    engine.revokeGraph();
    if (engine.interaction.getTarget(peak)) {
      throw new Error('Warmup target survived revocation');
    }
    measuring = true;
    report.t0 = performance.mark('open/start').startTime;
    engine.setGraph(graph, { lod });
  } else {
    report.t0 = performance.mark('open/start').startTime;
    engine = window.api.mount(host, options);
  }
  report.mountReturn = performance.now();
  window.engine = engine;
  return finish.promise;
}
