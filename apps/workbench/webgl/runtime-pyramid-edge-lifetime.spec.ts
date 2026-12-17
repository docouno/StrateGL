import { expect, test } from '@playwright/test';
import type { PyramidEdgeRequest } from 'strategl';
import { cleared, readState, ready } from './pyramid-fixture.js';
import { openTrace, traceGraph, traceRows } from './trace-fixture.js';

for (const kind of ['edge', 'adjacent'] as const) {
  test(
    'keeps ' + kind + ' commands live through context loss, zero size and concurrent navigation',
    async ({ page }) => {
      await openTrace(page);
      const rows = await page.evaluateHandle(traceRows);
      const result = await rows.evaluate(async ({ first, last, map, token }, kind) => {
        const { engine, step, gl, host, ticks, canvas, trace } = window.runtimeLab;
        const lab = window.pyramidLab;
        const command: PyramidEdgeRequest =
          kind === 'edge' ? { kind, edgeId: 'e14' } : { kind, entityId: 'n1' };
        const outcomes: string[] = [];
        const replay = [];
        function delay() {
          let resume!: () => void;
          lab.onEdges = (reply) =>
            new Promise((resolve) => {
              resume = () => resolve(reply);
            });
          const read = map.loadEntityEdges(command);
          delete lab.onEdges;
          return async () => {
            resume();
            outcomes.push((await read).status, (await map.loadEntityEdges(command)).status);
          };
        }
        function event(name: string) {
          return new Promise((resolve) => canvas.addEventListener(name, resolve, { once: true }));
        }
        for (const row of [null, first]) {
          map.setEdgeHighlight(row);
          const before = step();
          const ext = gl.getExtension('WEBGL_lose_context')!;
          const eventLost = event('webglcontextlost');
          const finish = delay();
          ext.loseContext();
          await finish();
          const early = engine.getStats().state;
          await eventLost;
          const late = delay();
          await late();
          map.setEdgeHighlight(last);
          const paused = step(500);
          const requests = trace.requests;
          await map.loadEntityEdges(command);
          const quiet = requests === trace.requests;
          const start = trace.writes.length;
          const restored = event('webglcontextrestored');
          await ticks(1);
          ext.restoreContext();
          await restored;
          for (let i = 0; i < 60 && engine.getStats().state === 'pending'; i++) {
            await ticks(1);
          }
          const retained = trace.writes.slice(start).map((w) => w.bytes);
          const current = step();
          replay.push({
            early,
            paused: paused.state,
            frames: paused.frameId - before.frameId,
            quiet,
            retained,
            shown: current.edgeHighlight,
            changed: trace.writes.slice(start + retained.length).map((w) => w.bytes),
          });
        }
        const zero = delay();
        host.style.height = '0px';
        await ticks(3);
        await zero();
        map.setEdgeHighlight(first);
        const zeroFrames = step().frameId;
        host.style.height = '420px';
        await ticks(3);
        const resized = step();
        const changing = delay();
        engine.setViewMode('isometric');
        await changing();
        const continuation = await map.loadEntityEdges({ kind: 'continue', continuation: token });
        step();
        const concurrent = delay();
        const focused = map.reveal(last.target);
        await concurrent();
        await ticks(2);
        step();
        return {
          outcomes,
          replay,
          zeroFrames,
          resized: resized.frameId,
          display: resized.edgeHighlight,
          continuation: continuation.status,
          focused: await focused,
          id: engine.interaction.focusedId,
          locates: lab.locates.length,
          cancelled: lab.edgeReads.some((r) => r.signal.aborted),
        };
      }, kind);
      expect(result.outcomes).toEqual(Array(14).fill(kind === 'edge' ? 'found' : 'page'));
      for (const run of result.replay) {
        expect(run).toMatchObject({
          early: 'ready',
          paused: 'lost',
          frames: 0,
          quiet: true,
          shown: { status: 'shown', edgeId: 'e14' },
        });
        expect(run.changed.length).toBeGreaterThan(1);
      }
      expect(result.replay[1]!.retained).toEqual(result.replay[0]!.retained);
      expect(result.replay[1]!.changed).toEqual(result.replay[0]!.changed);
      expect(result.resized).toBeGreaterThan(result.zeroFrames);
      expect(result).toMatchObject({
        display: { edgeId: 'e13', status: 'shown' },
        continuation: 'page',
        focused: 'focused',
        id: 'n14',
        locates: 0,
        cancelled: false,
      });
      await rows.dispose();
    },
  );
}

for (const trigger of ['blur', 'deleteBuffer'] as const) {
  for (const action of ['dispose', 'reopen', 'snapshot'] as const) {
    test('withdraws the route before ' + trigger + ' can ' + action, async ({ page }) => {
      await openTrace(page);
      const rows = await page.evaluateHandle(traceRows);
      const proof = await rows.evaluate(
        async ({ first, map }, { action, input, trigger }) => {
          const { engine, host, canvas, step, layout, scene, api, ticks, gl, trace } =
            window.runtimeLab;
          const lab = window.pyramidLab;
          const old = engine.interaction;
          old.select('n1');
          old.setFocus('n1');
          map.setEdgeHighlight(first);
          step();
          lab.onEdges = () => new Promise(() => {});
          const pending = map.loadEntityEdges({ kind: 'edge', edgeId: 'e14' });
          const { signal } = lab.edgeReads.at(-1)!;
          delete lab.onEdges;
          let observed: unknown;
          let replacement: typeof old | undefined;
          function reenter() {
            map.setEdgeHighlight(first);
            observed = {
              map: engine.pyramid,
              requested: engine.highlightedEdgeId,
              drawn: engine.getStats().edgeHighlight,
              visible: canvas.checkVisibility({ visibilityProperty: true }),
              selected: old.selection,
              focus: old.focusedId,
              target: old.getTarget('n1'),
              labels: host.querySelectorAll('[role=treeitem][aria-label]').length,
            };
            if (action === 'dispose') {
              engine.dispose();
              return;
            }
            if (action === 'reopen') {
              engine.setScene(lab.scene, { lod: { maxInstances: 32000 }, worldPack: api.Prisms });
            } else {
              engine.setScene(layout.packScene(scene()));
            }
            replacement = engine.interaction;
          }
          if (trigger === 'blur') {
            const tree = host.querySelector<HTMLElement>('[role=tree]')!;
            tree.tabIndex = -1;
            tree.focus();
            tree.addEventListener('blur', reenter, { once: true });
          } else {
            const remove = gl.deleteBuffer.bind(gl);
            gl.deleteBuffer = (buffer) => {
              gl.deleteBuffer = remove;
              remove(buffer);
              reenter();
            };
          }
          if (action === 'reopen') {
            engine.setGraph(
              { input, version: lab.scene.source.root.version },
              { lod: { maxInstances: 32000 } },
            );
          } else {
            engine.setScene(null);
          }
          const cancelled = (await pending).status;
          map.setEdgeHighlight(first);
          const target = action === 'reopen' ? 'n1' : 'test-0';
          if (action !== 'dispose') {
            step();
            for (let i = 0; i < 60 && !engine.interaction.getTarget(target); i++) {
              await ticks(1);
              step();
            }
          }
          const result = {
            observed,
            cancelled,
            aborted: signal.aborted,
            state: engine.getStats().state,
            highlighted: engine.highlightedEdgeId,
            live: replacement === engine.interaction && !!replacement?.getTarget(target),
            visible: canvas.checkVisibility({ visibilityProperty: true }),
            trees: host.querySelectorAll('[role=tree]').length,
          };
          engine.dispose();
          return { ...result, remaining: trace.createdBuffers - trace.deletedBuffers };
        },
        { action, trigger, input: traceGraph() },
      );
      const running = action !== 'dispose';
      expect(proof).toEqual({
        observed: {
          map: null,
          requested: null,
          drawn: null,
          visible: false,
          selected: [],
          focus: null,
          target: null,
          labels: 0,
        },
        remaining: 0,
        cancelled: 'cancelled',
        aborted: true,
        state: running ? 'ready' : 'disposed',
        highlighted: null,
        live: running,
        visible: running,
        trees: running ? 1 : 0,
      });
      await rows.dispose();
    });
  }
}

for (const action of ['clear', 'map', 'snapshot', 'dispose'] as const) {
  test('withdraws the first accessible description on ' + action, async ({ page }) => {
    await openTrace(page);
    const rows = await page.evaluateHandle(traceRows);
    const result = await rows.evaluate(
      async ({ map, first }, { action, graph }) => {
        const runtime = window.runtimeLab;
        const { engine, layout, host, step } = runtime;
        const source = window.pyramidLab;
        const snapshot = () => layout.packScene(layout.layoutGraph(graph));
        map.setEdgeHighlight(first);
        const before = step().edgeHighlight;
        source.onEdges = () => new Promise(() => {});
        const pending = map.loadEntityEdges({ kind: 'edge', edgeId: 'e14' });
        delete source.onEdges;
        // Focus exists before the new controller gets its first tree.
        runtime.afterUpload = () => {
          delete runtime.afterUpload;
          engine.interaction.setFocus('n1');
        };
        let described = false;
        source.onDescribe = () => {
          delete source.onDescribe;
          described = true;
          if (action === 'dispose') {
            engine.dispose();
          } else if (action === 'map') {
            engine.setScene(source.scene, { lod: { maxInstances: 32000 } });
          } else {
            engine.setScene(null);
            if (action === 'snapshot') {
              engine.setScene(snapshot(), { routing: true });
              engine.interaction.setFocus('n14');
            }
          }
        };
        engine.setScene(snapshot(), { routing: true });
        return {
          before,
          described,
          trees: host.querySelectorAll('[role=tree]').length,
          labels: Array.from(host.querySelectorAll('[role=treeitem][aria-label]'), (item) =>
            item.getAttribute('aria-label'),
          ),
          active: !!host.querySelector('[aria-activedescendant]'),
          command: (await pending).status,
        };
      },
      { action, graph: traceGraph() },
    );
    expect(result).toEqual({
      before: { edgeId: 'e13', status: 'shown' },
      described: true,
      trees: action === 'snapshot' ? 1 : 0,
      labels: action === 'snapshot' ? ['n14 in B'] : [],
      active: action === 'snapshot',
      command: 'cancelled',
    });
    if (action === 'map') {
      await ready(page);
      await expect(page.locator('[role=tree]')).toHaveCount(1);
    }
    await rows.dispose();
  });

  test('stops installing a withdrawn snapshot after a map on ' + action, async ({ page }) => {
    await openTrace(page);
    const rows = await page.evaluateHandle(traceRows);
    const result = await rows.evaluate(
      async ({ map, first }, { action, graph }) => {
        const runtime = window.runtimeLab;
        const { engine, trace, step, gl, layout, host } = runtime;
        const source = window.pyramidLab;
        const snapshot = () => layout.packScene(layout.layoutGraph(graph));
        const balance = () => trace.createdBuffers - trace.deletedBuffers;
        map.setEdgeHighlight(first);
        const before = step().edgeHighlight;
        // The outgoing map releases its pages before abort and before the
        // new snapshot registers any of its own.
        let empty = -1;
        source.onEdges = (_, signal) => {
          signal.addEventListener('abort', () => {
            empty = balance();
          });
          return new Promise(() => {});
        };
        const pending = map.loadEntityEdges({ kind: 'edge', edgeId: 'e14' });
        delete source.onEdges;
        let interrupted = false;
        runtime.afterUpload = () => {
          delete runtime.afterUpload;
          interrupted = true;
          if (action === 'clear') {
            engine.setScene(null);
          } else if (action === 'map') {
            engine.setScene(source.scene, { lod: { maxInstances: 32000 } });
          } else if (action === 'snapshot') {
            engine.setScene(snapshot(), { routing: true });
          } else {
            engine.dispose();
          }
        };
        engine.setScene(snapshot(), { routing: true, lod: { maxInstances: 32000 } });
        if (action === 'snapshot') {
          engine.setEdgeHighlight('e14');
          step();
        }
        const edge = engine.getStats().edgeHighlight;
        const trees = host.querySelectorAll('[role=tree]').length;
        if (action !== 'dispose') {
          engine.setScene(null);
        }
        const extra = action === 'dispose' ? balance() : balance() - empty;
        const error = gl.isContextLost() ? 0 : gl.getError();
        engine.dispose();
        return {
          before,
          interrupted,
          command: (await pending).status,
          trees,
          edge,
          extra,
          error,
          live: balance(),
        };
      },
      { action, graph: traceGraph() },
    );
    expect(result).toEqual({
      before: { edgeId: 'e13', status: 'shown' },
      interrupted: true,
      command: 'cancelled',
      trees: action === 'snapshot' ? 1 : 0,
      edge: action === 'snapshot' ? { edgeId: 'e14', status: 'shown' } : null,
      extra: 0,
      error: 0,
      live: 0,
    });
    await rows.dispose();
  });
}

test('carries scene and preview uploads across an interrupted map frame', async ({ page }) => {
  await openTrace(page, { mode: 'plan' });
  const rows = await page.evaluateHandle(traceRows);
  const result = await rows.evaluate(({ first, last, map }) => {
    const { engine, step, gl } = window.runtimeLab;
    engine.flyTo({ centerU: 10, centerV: 14, zoom: 10 }, 0);
    step();
    map.setEdgeHighlight(first);
    const before = step();
    engine.setPreviews([
      {
        key: 'preview',
        specimenId: engine.specimens[0]!.id,
        mode: 'plan',
        rectCss: { x: 0, y: 0, width: 72, height: 72 },
      },
    ]);
    engine.setViewMode('isometric');
    const uniform = gl.uniform4f.bind(gl);
    gl.uniform4f = (location, r, g, b, a) => {
      uniform(location, r, g, b, a);
      if (r === 1 && g === 0 && b === 1) {
        gl.uniform4f = uniform;
        map.setEdgeHighlight(last);
      }
    };
    const interrupted = step();
    const published = step();
    map.setEdgeHighlight(null);
    const cleared = step();
    return {
      frames: [interrupted, published, cleared].map((frame) => frame.frameId - before.frameId),
      shown: published.edgeHighlight,
      chunks: [published.chunkUploads, published.previewChunkUploads],
      next: [cleared.chunkUploads, cleared.previewChunkUploads],
    };
  });
  expect(result).toEqual({
    frames: [0, 1, 2],
    shown: { edgeId: 'e14', status: 'shown' },
    chunks: [3, 1],
    next: [0, 0],
  });
  await rows.dispose();
});

for (const stage of [
  'isContextLost',
  'submission preflight',
  'clear',
  'uniform4f',
  'uniform1f',
  'bindVertexArray',
  'drawArraysInstanced',
  'drawElementsInstanced',
] as const) {
  test('stops both sides of a revoked blend during ' + stage, async ({ page }) => {
    await openTrace(page);
    const rows = await page.evaluateHandle(traceRows);
    const result = await rows.evaluate(async ({ first, map }, stage) => {
      const { engine, step, gl, ticks, host, canvas, trace } = window.runtimeLab;
      const pose = (zoom: number) => engine.flyTo({ centerU: 10, centerV: 14, zoom }, 0);
      pose(2.2);
      map.setEdgeHighlight(first);
      step();
      engine.setReducedMotion(false);
      pose(4);
      step();
      const before = step(45);
      const method = stage === 'submission preflight' ? 'isContextLost' : stage;
      const original = gl[method].bind(gl);
      let skip = 0;
      if (stage === 'submission preflight') {
        // Repeat the same blend position and interrupt the last context
        // check before the first framebuffer bind, independent of LOD work.
        const lost = gl.isContextLost.bind(gl);
        const bind = gl.bindFramebuffer.bind(gl);
        gl.isContextLost = () => {
          skip++;
          return lost();
        };
        gl.bindFramebuffer = (target, buffer) => {
          gl.isContextLost = lost;
          gl.bindFramebuffer = bind;
          bind(target, buffer);
        };
        step(0);
        skip--;
      }
      let during: unknown;
      Object.defineProperty(gl, method, {
        configurable: true,
        value: new Proxy(original, {
          apply(target, receiver, args) {
            const value: unknown = Reflect.apply(target, receiver, args);
            if (skip > 0) {
              skip--;
              return value;
            }
            if (stage === 'bindVertexArray' && !gl.getParameter(gl.ELEMENT_ARRAY_BUFFER_BINDING)) {
              return value;
            }
            Object.defineProperty(gl, method, { value: original });
            if (stage === 'clear') {
              engine.setScene(null);
            } else {
              engine.setScene(window.pyramidLab.scene, { lod: { maxInstances: 32000 } });
            }
            during = {
              intent: engine.highlightedEdgeId,
              frame: engine.getStats().edgeHighlight,
              hidden: canvas.style.visibility,
              trees: host.querySelectorAll('[role=tree]').length,
            };
            return value;
          },
        }),
      });
      const after = step(stage === 'submission preflight' ? 0 : 45);
      if (stage === 'clear' && after.state === 'ready') {
        engine.setScene(window.pyramidLab.scene, { lod: { maxInstances: 32000 } });
      }
      for (let i = 0; i < 10 && !engine.pyramid; i++) {
        await ticks(1);
        step(200);
      }
      const next = engine.getStats();
      const replaced = engine.pyramid !== null && engine.pyramid !== map;
      engine.dispose();
      return {
        blend: before.detailTransition?.weightB,
        during,
        state: next.state,
        edge: next.edgeHighlight,
        replaced,
        remaining: trace.createdBuffers - trace.deletedBuffers,
      };
    }, stage);
    expect(result).toEqual({
      blend: 0.25,
      during: { intent: null, frame: null, hidden: 'hidden', trees: 0 },
      state: 'ready',
      edge: null,
      replaced: true,
      remaining: 0,
    });
    await rows.dispose();
  });
}

for (const stage of ['LOD preparation', 'canvas reveal', 'frame notification'] as const) {
  test('keeps the previous route withdrawn during ' + stage, async ({ page }) => {
    await openTrace(page);
    const rows = await page.evaluateHandle(traceRows);
    const result = await rows.evaluate(
      ({ first, map }, { stage, graph }) => {
        const { engine, canvas, gl, layout, frames, step, trace } = window.runtimeLab;
        const lab = window.pyramidLab;
        if (stage === 'canvas reveal') {
          engine.setScene(layout.packScene(layout.layoutGraph(graph)), { routing: true });
          engine.setEdgeHighlight('e13');
          engine.flyTo({ centerU: 10, centerV: 14, zoom: 10 }, 0);
        } else {
          map.setEdgeHighlight(first);
        }
        step();
        // Locate the last two checks before onFrame on an unchanged view.
        const lost = gl.isContextLost.bind(gl);
        let checks = 0;
        let notify = 0;
        gl.isContextLost = () => {
          checks++;
          return lost();
        };
        lab.onFrame = () => {
          notify = checks;
        };
        engine.setTheme('light');
        const before = step();
        delete lab.onFrame;
        const published = frames.length;
        checks = 0;
        // The first two checks on a map guard frame entry and navigation.
        const stopAt = stage === 'LOD preparation' ? 3 : notify - Number(stage === 'canvas reveal');
        gl.isContextLost = () => {
          const value = lost();
          if (++checks === stopAt) {
            gl.isContextLost = lost;
            if (stage === 'LOD preparation') {
              engine.dispose();
            } else if (stage === 'canvas reveal') {
              engine.setScene(lab.scene, { lod: { maxInstances: 32000 } });
            } else {
              engine.setScene(null);
            }
          }
          return value;
        };
        engine.setTheme('dark');
        const after = step();
        const visible = canvas.checkVisibility({ visibilityProperty: true });
        engine.dispose();
        return {
          edge: before.edgeHighlight?.edgeId,
          interrupted: checks === stopAt && stopAt > 0,
          published: frames.length - published,
          remaining: trace.createdBuffers - trace.deletedBuffers,
          stale: after.edgeHighlight,
          visible,
        };
      },
      { stage, graph: traceGraph() },
    );
    expect(result).toEqual({
      edge: 'e13',
      interrupted: true,
      published: 0,
      remaining: 0,
      stale: null,
      visible: false,
    });
    await rows.dispose();
  });
}

for (const stage of ['bindBuffer', 'bindVertexArray', 'vertexAttribPointer'] as const) {
  test('keeps route bindings private across replacement in ' + stage, async ({ page }) => {
    await openTrace(page);
    const rows = await page.evaluateHandle(traceRows);
    const result = await rows.evaluate(async ({ first, map }, stage) => {
      const { engine, step, gl, ticks, trace } = window.runtimeLab;
      const original = gl[stage].bind(gl);
      let armed = stage !== 'bindVertexArray';
      if (!armed) {
        window.runtimeLab.afterUpload = () => {
          delete window.runtimeLab.afterUpload;
          armed = true;
        };
      }
      let interrupted = false;
      Object.defineProperty(gl, stage, {
        configurable: true,
        value: new Proxy(original, {
          apply(target, receiver, args) {
            const value: unknown = Reflect.apply(target, receiver, args);
            if (!armed || (stage !== 'vertexAttribPointer' && args.includes(null))) {
              return value;
            }
            Object.defineProperty(gl, stage, { value: original });
            interrupted = true;
            engine.setScene(window.pyramidLab.scene, { lod: { maxInstances: 32000 } });
            return value;
          },
        }),
      });
      map.setEdgeHighlight(first);
      const during = step();
      const clean =
        gl.getParameter(gl.VERTEX_ARRAY_BINDING) === null &&
        gl.getParameter(gl.ARRAY_BUFFER_BINDING) === null &&
        Array.from(
          { length: 12 },
          (_, i) => gl.getVertexAttrib(i, gl.VERTEX_ATTRIB_ARRAY_ENABLED) as boolean,
        ).every((enabled) => !enabled);
      for (let i = 0; i < 10 && !engine.pyramid; i++) {
        await ticks(1);
        step();
      }
      const state = engine.getStats().state;
      const replaced = engine.pyramid !== null && engine.pyramid !== map;
      const error = gl.getError();
      engine.dispose();
      return {
        interrupted,
        clean,
        edge: during.edgeHighlight,
        state,
        replaced,
        error,
        remaining: trace.createdBuffers - trace.deletedBuffers,
      };
    }, stage);
    expect(result).toEqual({
      interrupted: true,
      clean: true,
      edge: null,
      state: 'ready',
      replaced: true,
      error: 0,
      remaining: 0,
    });
    await rows.dispose();
  });
}

for (const scenario of ['idle', 'blend', 'loss', 'abort'] as const) {
  test('revokes the visible route synchronously during ' + scenario, async ({ page }) => {
    await openTrace(page, { controlled: true });
    const rows = await page.evaluateHandle(traceRows);
    const proof = await rows.evaluate(async ({ first, map, token }, scenario) => {
      const { engine, step, canvas, gl, ticks, host } = window.runtimeLab;
      const lab = window.pyramidLab;
      const { interaction } = engine;
      interaction.sync({ installation: map, selection: ['n1'], hover: 'n1' });
      interaction.setFocus('n1');
      map.setEdgeHighlight(first);
      step();
      if (scenario === 'blend') {
        engine.flyTo({ centerU: 10, centerV: 14, zoom: 4 }, 0);
        step();
        engine.setReducedMotion(false);
        engine.flyTo({ centerU: 10, centerV: 14, zoom: 2.2 }, 0);
        step();
        step(90);
      }
      const before = engine.getStats();
      const ext = gl.getExtension('WEBGL_lose_context')!;
      if (scenario === 'loss') {
        const lost = new Promise((resolve) =>
          canvas.addEventListener('webglcontextlost', resolve, { once: true }),
        );
        ext.loseContext();
        await lost;
      }
      let complete!: () => void;
      let during: unknown;
      lab.onEdges = (reply, signal) =>
        new Promise((resolve) => {
          complete = () => resolve(reply);
          signal.addEventListener('abort', () => {
            if (scenario === 'abort') {
              engine.setScene(null);
            }
            map.setEdgeHighlight(first);
            during = [engine.highlightedEdgeId, engine.pyramid, engine.getStats().edgeHighlight];
          });
        });
      const work = map.loadEntityEdges({ kind: 'edge', edgeId: 'e14' });
      const reads = lab.edgeReads.length;
      engine.setScene(null);
      const immediate = {
        active: engine.pyramid,
        edge: engine.highlightedEdgeId,
        display: engine.getStats().edgeHighlight,
        visible: canvas.checkVisibility({ visibilityProperty: true }),
        aria: host.querySelectorAll('[role=treeitem]').length,
        stale: interaction.getTarget('n1'),
        selected: interaction.selection,
        focus: interaction.focusedId,
        hover: interaction.hoveredId,
      };
      complete();
      map.retry();
      map.setEdgeHighlight(first);
      const next = await map.loadEntityEdges({ kind: 'continue', continuation: token });
      if (scenario === 'loss') {
        await ticks(1);
        const restored = new Promise((resolve) =>
          canvas.addEventListener('webglcontextrestored', resolve, { once: true }),
        );
        ext.restoreContext();
        await restored;
        for (let i = 0; i < 60 && engine.getStats().state === 'pending'; i++) {
          await ticks(1);
        }
      }
      step(1000);
      return {
        before: before.edgeHighlight,
        blend: before.detailTransition?.weightB,
        during,
        immediate,
        late: (await work).status,
        next: next.status,
        reads: lab.edgeReads.length - reads,
        edge: engine.getStats().edgeHighlight,
        highlighted: engine.highlightedEdgeId,
      };
    }, scenario);
    expect(proof.before?.edgeId).toBe('e13');
    if (scenario === 'blend') {
      expect(proof.blend).toBe(0.5);
    }
    expect(proof).toMatchObject({
      during: [null, null, null],
      immediate: {
        active: null,
        edge: null,
        display: null,
        visible: false,
        aria: 0,
        stale: null,
        selected: [],
        focus: null,
        hover: null,
      },
      late: 'cancelled',
      next: 'cancelled',
      reads: 0,
      edge: null,
      highlighted: null,
    });
    expect(await page.evaluate(readState)).toEqual({ ...cleared, status: null });
    await rows.dispose();
  });
}

for (const action of ['clear', 'replace', 'dispose', 'loss', 'switch', 'failure'] as const) {
  test('interrupts a multi-page route upload with ' + action, async ({ page }) => {
    await openTrace(page);
    const rows = await page.evaluateHandle(traceRows);
    const proof = await rows.evaluate(async ({ first, last, map }, action) => {
      const lab = window.runtimeLab;
      const { engine, step, gl, canvas, trace, ticks } = lab;
      const { scene } = window.pyramidLab;
      const lost = new Promise((resolve) =>
        canvas.addEventListener('webglcontextlost', resolve, { once: true }),
      );
      const ext = gl.getExtension('WEBGL_lose_context')!;
      let interrupted = 0;
      let seen: unknown;
      let old: Promise<unknown> | undefined;
      const initial = engine.getStats().frameId;
      lab.afterUpload = ({ method }) => {
        if (method !== 'bufferData' || ++interrupted < 2) {
          return;
        }
        delete lab.afterUpload;
        if (action === 'switch') {
          map.setEdgeHighlight(last);
          return;
        }
        if (action === 'loss') {
          ext.loseContext();
          map.setEdgeHighlight(last);
          return;
        }
        if (action === 'failure') {
          gl.enable(0);
          return;
        }
        if (action === 'clear') {
          engine.setScene(null);
        }
        if (action === 'replace') {
          engine.setScene(scene, { lod: { maxInstances: 32000 } });
        }
        if (action === 'dispose') {
          engine.dispose();
        }
        map.setEdgeHighlight(first);
        old = map.loadEntityEdges({ kind: 'edge', edgeId: 'e13' });
        seen = [engine.pyramid, engine.highlightedEdgeId, engine.getStats().edgeHighlight];
      };
      map.setEdgeHighlight(first);
      const during = step();
      // Probe the interrupted upload before the next draw can bind a new VAO.
      const clean =
        gl.isContextLost() ||
        (gl.getParameter(gl.VERTEX_ARRAY_BINDING) === null &&
          gl.getParameter(gl.ARRAY_BUFFER_BINDING) === null &&
          gl.getError() === 0);
      if (action === 'loss') {
        await lost;
        await ticks(1);
        const restored = new Promise((resolve) =>
          canvas.addEventListener('webglcontextrestored', resolve, { once: true }),
        );
        ext.restoreContext();
        await restored;
        for (let i = 0; i < 60 && engine.getStats().state === 'pending'; i++) {
          await ticks(1);
        }
      }
      for (let i = 0; i < 10; i++) {
        const frame = step();
        if (
          frame.idle &&
          frame.pyramid?.state !== 'loading' &&
          (frame.pyramid?.state !== 'ready' || !frame.pyramid.detail.pending)
        ) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      if (action === 'replace') {
        const active = engine.pyramid!;
        const result = await active.loadEntityEdges({ kind: 'edge', edgeId: 'e14' });
        if (result.status !== 'found') {
          throw Error('Missing replacement row');
        }
        active.setEdgeHighlight(result.edge);
        step();
      }
      const after = engine.getStats();
      const glError = gl.isContextLost() ? 0 : gl.getError();
      engine.dispose();
      return {
        interrupted,
        seen,
        glError,
        old: await old,
        clean,
        frames: during.frameId - initial,
        commit: during.edgeHighlight,
        states: lab.states.map((s) => s.event),
        state: after.state,
        edge: after.edgeHighlight,
        extra: trace.createdBuffers - trace.deletedBuffers,
      };
    }, action);
    expect(proof.interrupted).toBe(2);
    expect(proof.clean).toBe(true);
    expect(proof.glError).toBe(0);
    expect(proof.commit).toBeNull();
    if (action !== 'failure') {
      expect(proof.states).not.toContain('failed');
    }
    if (action !== 'loss') {
      expect(proof.extra).toBe(0);
    }
    if (action === 'replace' || action === 'clear' || action === 'dispose') {
      expect(proof).toMatchObject({ seen: [null, null, null], old: { status: 'cancelled' } });
    }
    if (action === 'loss' || action === 'switch' || action === 'replace') {
      expect(proof).toMatchObject({ state: 'ready', edge: { status: 'shown', edgeId: 'e14' } });
    } else {
      expect(proof).toMatchObject({
        state: action === 'dispose' ? 'disposed' : action === 'failure' ? 'failed' : 'ready',
        edge: null,
      });
    }
    await rows.dispose();
  });
}

for (const action of ['clear', 'dispose'] as const) {
  test(
    'drains the superseded edge signal before reentrant ' + action + ' returns',
    async ({ page }) => {
      await openTrace(page);
      const rows = await page.evaluateHandle(traceRows);
      const proof = await rows.evaluate(async ({ map, first }, action) => {
        const { engine, step, host } = window.runtimeLab;
        const lab = window.pyramidLab;
        const order: string[] = [];
        map.setEdgeHighlight(first);
        step();
        lab.onEdges = (_reply, signal) => {
          signal.addEventListener('abort', () => {
            order.push('abort');
          });
          return new Promise(() => {});
        };
        const count = lab.edgeReads.length;
        const request = { kind: 'edge', edgeId: 'e13' } as const;
        const removed: (this: Element) => void = Reflect.get(Element.prototype, 'remove');
        Element.prototype.remove = function () {
          map.setEdgeHighlight(first);
          if (engine.pyramid !== null || engine.highlightedEdgeId !== null) {
            order.push('live');
          }
          if (this.contains(host.querySelector('canvas')) && host.querySelector('canvas')) {
            order.push('surface');
          }
          removed.call(this);
        };
        const a = map.loadEntityEdges(request, {
          signal: {
            aborted: false,
            addEventListener() {},
            removeEventListener() {
              order.push('remove');
              if (action === 'dispose') {
                engine.dispose();
              } else {
                engine.setScene(null);
              }
              order.push('returned');
            },
          },
        });
        const b = map.loadEntityEdges(request);
        Element.prototype.remove = removed;
        return {
          order,
          reads: lab.edgeReads.length - count,
          a: (await a).status,
          b: (await b).status,
        };
      }, action);
      const order =
        action === 'dispose'
          ? ['remove', 'abort', 'surface', 'returned']
          : ['remove', 'abort', 'returned'];
      expect(proof).toEqual({ order, reads: 1, a: 'cancelled', b: 'cancelled' });
      await rows.dispose();
    },
  );
}

test('drops queued work and ownership before reporting a terminal backend failure', async ({
  page,
}) => {
  await openTrace(page);
  const rows = await page.evaluateHandle(traceRows);
  const proof = await rows.evaluate(async ({ map, first }) => {
    const { engine, gl, step, canvas } = window.runtimeLab;
    const lab = window.pyramidLab;
    map.setEdgeHighlight(first);
    step();
    let observed: unknown;
    lab.onEdges = () => new Promise(() => {});
    const pending = map.loadEntityEdges({ kind: 'edge', edgeId: 'e14' });
    const signal = lab.edgeReads.at(-1)!.signal;
    lab.onFailure = () => {
      map.setEdgeHighlight(first);
      observed = [
        engine.pyramid,
        engine.highlightedEdgeId,
        engine.getStats().edgeHighlight,
        signal.aborted,
        canvas.style.visibility,
        engine.interaction.getTarget('n1'),
      ];
    };
    gl.enable(0);
    engine.setPreviews([
      {
        key: 'trigger',
        specimenId: engine.specimens[0]!.id,
        mode: 'plan',
        rectCss: { x: 0, y: 0, width: 64, height: 64 },
      },
    ]);
    return { observed, outcome: (await pending).status, state: engine.getStats().state };
  });
  expect(proof).toEqual({
    observed: [null, null, null, true, 'hidden', null],
    outcome: 'cancelled',
    state: 'failed',
  });
  await rows.dispose();
});

for (const action of ['clear', 'replace', 'dispose', 'loss'] as const) {
  test(
    'handles ' + action + ' while restoring a retained selection below the route',
    async ({ page }) => {
      await openTrace(page);
      const rows = await page.evaluateHandle(traceRows);
      const proof = await rows.evaluate(async ({ first, last, map }, action) => {
        const lab = window.runtimeLab;
        const { engine, step, gl, canvas, trace, ticks } = lab;
        const { scene } = window.pyramidLab;
        const start = trace.writes.length;
        engine.interaction.select('n1');
        step();
        const marker = trace.writes.slice(start).find((w) => w.method === 'bufferData')!;
        map.setEdgeHighlight(first);
        step();
        function event(name: string) {
          return new Promise((resolve) => canvas.addEventListener(name, resolve, { once: true }));
        }
        const ext = gl.getExtension('WEBGL_lose_context')!;
        const firstLoss = event('webglcontextlost');
        ext.loseContext();
        await firstLoss;
        await ticks(1);
        map.setEdgeHighlight(last);
        const restored = event('webglcontextrestored');
        const secondLoss = event('webglcontextlost');
        lab.resetTrace();
        let interrupted = false;
        lab.afterUpload = ({ bytes, method }) => {
          if (bytes !== marker.bytes || method !== marker.method) {
            return;
          }
          delete lab.afterUpload;
          interrupted = true;
          if (action === 'clear') {
            engine.setScene(null);
          }
          if (action === 'replace') {
            engine.setScene(scene, { lod: { maxInstances: 32000 } });
          }
          if (action === 'dispose') {
            engine.dispose();
          }
          if (action === 'loss') {
            gl.getExtension('WEBGL_lose_context')!.loseContext();
          }
          map.setEdgeHighlight(first);
        };
        ext.restoreContext();
        await restored;
        for (let i = 0; i < 60 && engine.getStats().state === 'pending'; i++) {
          await ticks(1);
        }
        if (action === 'loss' && interrupted) {
          await secondLoss;
        }
        const clean =
          gl.isContextLost() ||
          (gl.getParameter(gl.VERTEX_ARRAY_BINDING) === null &&
            gl.getParameter(gl.ARRAY_BUFFER_BINDING) === null &&
            gl.getError() === 0);
        if (action === 'replace') {
          for (let i = 0; i < 20 && !engine.pyramid; i++) {
            await ticks(1);
            step();
          }
        }
        const { state, edgeHighlight, error } = engine.getStats();
        const active = !!engine.pyramid;
        const id = engine.highlightedEdgeId;
        engine.dispose();
        return {
          interrupted,
          state,
          clean,
          active,
          error: error?.message ?? null,
          id,
          edgeHighlight,
          extra: trace.createdBuffers - trace.deletedBuffers,
        };
      }, action);
      expect(proof).toMatchObject({
        interrupted: true,
        error: null,
        clean: true,
        active: action === 'replace' || action === 'loss',
        id: action === 'loss' ? 'e13' : null,
        state: action === 'loss' ? 'lost' : action === 'dispose' ? 'disposed' : 'ready',
      });
      if (action !== 'loss') {
        expect(proof.edgeHighlight).toBeNull();
        expect(proof.extra).toBe(0);
      }
      await rows.dispose();
    },
  );
}
