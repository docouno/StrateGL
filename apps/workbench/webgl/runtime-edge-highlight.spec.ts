import { writeFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import type { SceneSnapshot, ViewMode } from 'strategl';
import { runtimePage, startFrames } from './runtime-fixture.js';

const accent = [255, 0, 255, 255];

// The 3×3 leaves start at (1, 1) and (1, 5). Both objects use their
// top ports at u = 2.5, so the first and last spans are vertical.
// Two horizontal legs reach the clear column at u = 1.5. The leaves
// themselves must use the outer column at u = 0.5. Neither path splits.
const routeSections = 5;

// The whole map fits in one chunk. At a pitch of 2.2, both wrappers are open
// and each leaf presents its only object as a peak. At 4 the same IDs are Coarse.
async function openEdges(page: Page, viewMode: ViewMode = 'plan', adaptive = true) {
  await runtimePage(page, { manual: true });
  const fixture = await page.evaluateHandle(
    ({ viewMode, adaptive }) => {
      const { api, layout, mount, step, pixel, submissions } = window.runtimeLab;
      const edge = (id: string, a: string, b: string) => ({
        id,
        source: { entityId: a },
        target: { entityId: b },
        directed: true,
      });
      const routing = layout.layoutGraph(
        {
          containers: [
            { id: 'root', parentId: null },
            { id: 'A', parentId: 'root' },
            { id: 'B', parentId: 'root' },
            { id: 'C', parentId: 'A' },
            { id: 'D', parentId: 'B' },
          ],
          nodes: [
            { id: 'a', containerId: 'C' },
            { id: 'b', containerId: 'D' },
          ],
          landmarks: [],
          edges: [
            edge('objects', 'a', 'b'),
            edge('leaves', 'C', 'D'),
            edge('wrappers', 'A', 'B'),
            edge('blocked', 'root', 'a'),
          ],
        },
        { gap: 1, padding: 1, minFreeSlots: 0, reserveRatio: 0 },
      );
      const scene = layout.packScene(routing);
      const base = api.Prisms;
      const engine = mount({
        scene,
        routing: true,
        viewMode,
        ...(adaptive && { lod: { maxInstances: 100 } }),
        worldPack: {
          ...base,
          palettes: {
            dark: { ...base.palettes.dark, accent: [1, 0, 1, 1] },
            light: { ...base.palettes.light, accent: [0, 1, 0, 1] },
          },
          field: { ...base.field, hairline: { ...base.field.hairline, modes: [] } },
        },
      });
      function pose(pitch: number, centerU = 1.5, centerV = 3) {
        const zoom = viewMode === 'plan' ? pitch : (2 * pitch) / Math.sqrt(1.25);
        engine.flyTo({ centerU, centerV, zoom }, 0);
      }
      function sample(ms = 0) {
        const stats = step(ms);
        return { ...stats, actual: submissions.at(-1)!.instances, center: pixel(320, 210) };
      }
      function sampleLanes() {
        const frame = sample();
        const p = engine.project(0.5, 3, 0, { x: 0, y: 0 });
        return { ...frame, outside: pixel(p.x, p.y) };
      }
      pose(4);
      return { routing, scene, pose, sample, sampleLanes };
    },
    { viewMode, adaptive },
  );
  await startFrames(page);
  return fixture;
}

for (const adaptive of [false, true]) {
  test(
    'keeps the first route upload through a pack change with adaptive=' + adaptive,
    async ({ page }) => {
      const fixture = await openEdges(page, 'plan', adaptive);
      const result = await fixture.evaluate(({ sample }) => {
        const lab = window.runtimeLab;
        const { engine, api, trace } = lab;
        const before = sample();
        let changed = false;
        lab.afterUpload = ({ method }) => {
          if (method === 'bufferData') {
            delete lab.afterUpload;
            changed = true;
            engine.setWorldPack(api.Prisms);
          }
        };
        engine.setEdgeHighlight('objects');
        const interrupted = sample();
        const retry = sample();
        engine.setEdgeHighlight(null);
        const off = sample();
        engine.setEdgeHighlight('objects');
        const fresh = sample();
        engine.dispose();
        return {
          changed,
          published: interrupted.frameId !== before.frameId,
          retry,
          off,
          fresh,
          remaining: trace.createdBuffers - trace.deletedBuffers,
        };
      });
      expect(result).toMatchObject({ changed: true, published: false, remaining: 0 });
      expect(result.retry).toMatchObject({
        edgeHighlight: { edgeId: 'objects', status: 'shown' },
        center: result.fresh.center,
        actual: result.fresh.actual,
      });
      expect(result.retry.actual).toBeGreaterThan(result.off.actual);
      expect(result.retry.center).not.toEqual(result.off.center);
    },
  );

  test(
    'prioritizes nested clears over pending names with adaptive=' + adaptive,
    async ({ page }) => {
      const fixture = await openEdges(page, 'plan', adaptive);
      const runs = await fixture.evaluate(({ scene }, adaptive) => {
        const { engine, step, trace, resetTrace } = window.runtimeLab;
        const label = { kind: 'node', id: 'a', text: 'Sky', priority: 1 } as const;
        function run(action: 'scene' | 'labels', named: boolean) {
          engine.setLabels(named ? [label] : []);
          engine.setEdgeHighlight('objects');
          const before = step();
          resetTrace();
          let error = '';
          try {
            engine.setLabels([
              {
                ...label,
                get text() {
                  if (action === 'scene') {
                    engine.setScene(scene, {
                      routing: true,
                      ...(adaptive && { lod: { maxInstances: 100 } }),
                    });
                  } else {
                    engine.setLabels([]);
                  }
                  return 'STALE';
                },
              },
            ]);
          } catch (reason) {
            error = (reason as Error).message;
          }
          const after = step();
          return {
            error,
            rows: trace.labelDraws.reduce((sum, batch) => sum + batch.instances, 0),
            edge: engine.highlightedEdgeId,
            frames: after.frameId - before.frameId,
            idle: after.idle,
          };
        }
        return [run('scene', false), run('scene', true), run('labels', false), run('labels', true)];
      }, adaptive);
      const cleared = {
        error: 'Scene changed during preparation',
        rows: 0,
        edge: null,
        frames: 1,
        idle: true,
      };
      expect(runs).toEqual([
        cleared,
        cleared,
        { ...cleared, edge: 'objects', frames: 0 },
        { ...cleared, edge: 'objects' },
      ]);
      await fixture.dispose();
    },
  );
}

test('clears routing across progressive installation and restores it only on opt-in', async ({
  page,
}) => {
  const fixture = await openEdges(page);
  const result = await fixture.evaluate(({ scene, pose, sample }) => {
    const { engine } = window.runtimeLab;
    const graph = {
      version: { source: 'other', view: 'v', data: 'd', access: 'a', layout: 'l' },
      input: {
        containers: [{ id: 'root', parentId: null }],
        nodes: [{ id: 'a', containerId: 'root' }],
        landmarks: [],
        edges: [],
      },
    };
    const options = { lod: { maxInstances: 100 } };
    function rejects(fn: () => void) {
      try {
        fn();
      } catch (e) {
        return e instanceof RangeError;
      }
      return false;
    }
    engine.setEdgeHighlight('objects');
    const shown = sample().edgeHighlight;
    const invalid = { ...options, routing: true };
    const rejected = rejects(() => engine.setGraph(graph, invalid as typeof options));
    const cancelled = { ...graph, signal: AbortSignal.abort() };
    const cancelledRejected = [true, false, 'yes'].map((routing) => {
      const settings = { ...options, routing };
      return rejects(() => engine.setGraph(cancelled, settings as typeof options));
    });
    const preserved = engine.highlightedEdgeId;
    const injected = {
      ...options,
      get routing() {
        engine.setScene(scene, { ...options, routing: true });
        engine.setEdgeHighlight('leaves');
        return undefined;
      },
    };
    engine.setGraph(graph, injected as typeof options);
    const reentrant = engine.highlightedEdgeId;
    engine.setGraph(graph, options);
    const during = engine.highlightedEdgeId;
    const unavailable = rejects(() => engine.setEdgeHighlight('objects'));
    engine.revokeGraph();
    engine.setEdgeHighlight(null);
    engine.setScene(null);
    engine.setEdgeHighlight(null);
    engine.setScene(scene, options);
    const disabled = rejects(() => engine.setEdgeHighlight('objects'));
    pose(4);
    const cleared = sample().edgeHighlight;
    engine.setScene(scene, { ...options, routing: true });
    engine.setEdgeHighlight('objects');
    engine.setScene(scene, options);
    const disabledAgain =
      engine.highlightedEdgeId === null && rejects(() => engine.setEdgeHighlight('objects'));
    engine.setScene(scene, { ...options, routing: true });
    engine.setEdgeHighlight('objects');
    pose(4);
    return {
      shown,
      rejected,
      cancelledRejected,
      preserved,
      reentrant,
      during,
      unavailable,
      disabled,
      disabledAgain,
      cleared,
      restored: sample().edgeHighlight,
    };
  });
  const shown = { edgeId: 'objects', status: 'shown' };
  expect(result).toEqual({
    shown,
    rejected: true,
    cancelledRejected: [true, true, true],
    preserved: 'objects',
    reentrant: 'leaves',
    during: null,
    unavailable: true,
    disabled: true,
    disabledAgain: true,
    cleared: null,
    restored: shown,
  });
});

for (const mode of ['plan', 'isometric'] as const) {
  test('fits the ground when replacing a pending graph from ' + mode, async ({ page }) => {
    await runtimePage(page, { manual: true });
    const centerV = await page.evaluate((viewMode) => {
      const { layout, host, mount } = window.runtimeLab;
      const input = {
        containers: [{ id: 'root', parentId: null }],
        nodes: [{ id: 'a', containerId: 'root' }],
        landmarks: [],
        edges: [],
      };
      const graph = {
        input,
        version: { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' },
      };
      const lod = { maxInstances: 100 };
      host.style.display = 'none';
      const engine = mount({ graph, lod, viewMode });
      const scene = layout.packScene(layout.layoutGraph(input, { minFreeSlots: 100 }));
      const ground = scene.chunks.find((chunk) => !chunk.nodes.entityIndex.length)!;
      // The ground center is finite. Including the full height in its offset would overflow.
      const bounds = { ...ground.bounds, minU: -Number.MAX_VALUE, maxHeightZ: Number.MAX_VALUE };
      const chunks = scene.chunks.map((chunk) => (chunk === ground ? { ...chunk, bounds } : chunk));
      engine.setScene({ ...scene, chunks }, { routing: true, ...(viewMode === 'plan' && { lod }) });
      engine.setViewMode('isometric');
      host.style.removeProperty('display');
      return scene.fragments[0]!.spanV / 2;
    }, mode);
    await startFrames(page);
    const center = await page.evaluate(
      (v) => window.runtimeLab.engine.project(-Number.MAX_VALUE / 2, v, 0, { x: 0, y: 0 }),
      centerV,
    );
    expect(center).toEqual({ x: 320, y: 210 });
  });

  test(
    'ignores conservative culling margins when revealing a container in ' + mode,
    async ({ page }) => {
      const fixture = await openEdges(page, mode);
      const frames = await fixture.evaluate(({ scene, sample }, mode) => {
        const { engine } = window.runtimeLab;
        engine.setReducedMotion(true);
        const expanded = {
          ...scene,
          fragments: scene.fragments.map((f) => {
            const id = f.logicalContainerId;
            const patch =
              mode === 'plan' && (id === 'B' || id === 'D')
                ? { minV: 3 }
                : mode === 'isometric' && (id === 'root' || id === 'B' || id === 'D')
                  ? { maxHeightZ: 5 }
                  : {};
            return { ...f, bounds: { ...f.bounds, ...patch } };
          }),
        };
        return [undefined, { maxInstances: 100 }].map((lod) => {
          engine.setScene(expanded, lod ? { routing: true, lod } : { routing: true });
          engine.flyTo(
            mode === 'plan'
              ? { centerU: 2.5, centerV: 1.75, zoom: 160 }
              : { centerU: 0, centerV: 0, zoom: 320 },
            0,
          );
          const off = sample();
          engine.setEdgeHighlight('wrappers');
          const hidden = sample();
          engine.flyTo({ centerU: 3, centerV: 4, zoom: 24 }, 0);
          return { off, hidden, both: sample() };
        });
      }, mode);
      for (const { off, hidden, both } of frames) {
        expect(hidden.edgeHighlight).toEqual({ edgeId: 'wrappers', status: 'hidden' });
        expect(hidden.actual).toBe(off.actual);
        expect(both.edgeHighlight).toEqual({ edgeId: 'wrappers', status: 'shown' });
      }
    },
  );

  test('discards a route replaced by a lazy hover in ' + mode, async ({ page }) => {
    const fixture = await openEdges(page, mode);
    const result = await fixture.evaluate(({ routing, sample }) => {
      const { engine, layout, submissions } = window.runtimeLab;
      return [null, 'leaves'].map((next) => {
        engine.interaction.setHover(null);
        const snapshot = layout.packScene(routing);
        const b = snapshot.nodes[1]!;
        const { attributes } = b;
        let armed = false;
        Object.defineProperty(b, 'attributes', {
          get() {
            if (armed) {
              armed = false;
              engine.setEdgeHighlight(next);
            }
            return attributes;
          },
        });
        engine.setScene(snapshot, { routing: true, lod: { maxInstances: 100 } });
        engine.setEdgeHighlight('objects');
        const before = sample();
        const count = submissions.length;
        engine.interaction.setHover('b');
        armed = true;
        const skipped = sample(5000);
        const draws = submissions.length - count;
        const after = sample(16);
        return { next, before, skipped, draws, after, intent: engine.highlightedEdgeId };
      });
    });
    for (const { next, before, skipped, draws, after, intent } of result) {
      expect(draws).toBe(0);
      expect(intent).toBe(next);
      expect(skipped.frameId).toBe(before.frameId);
      expect(skipped.edgeHighlight).toEqual({ edgeId: 'objects', status: 'shown' });
      expect(after.frameId).toBe(before.frameId + 1);
      expect(after.frameTimeMs).toBeNull();
      expect(after.edgeHighlight).toEqual(next ? { edgeId: next, status: 'shown' } : null);
      expect(after.submittedInstances).toBe(after.actual);
      expect(after.idle).toBe(true);
    }
  });

  test('reserves the active route before labels in ' + mode, async ({ page }) => {
    const fixture = await openEdges(page, mode);
    const result = await fixture.evaluate(({ scene, pose, sample }) => {
      const { engine, resetTrace, trace, api } = window.runtimeLab;
      const labels = [
        { kind: 'node', id: 'a', text: '東京駅', priority: 2 },
        { kind: 'container', id: 'C', text: 'محطة A 12', priority: 1 },
      ] as const;
      function frame(ms = 0) {
        resetTrace();
        const { detailTransition, edgeHighlight, actual, submittedInstances, center } = sample(ms);
        return {
          rows: trace.labelDraws.reduce((sum, batch) => sum + batch.instances, 0),
          edge: edgeHighlight?.status,
          active: detailTransition?.active,
          actual,
          submittedInstances,
          center,
        };
      }
      engine.setEdgeHighlight('objects');
      const route = frame();
      engine.setLabels(labels);
      const both = frame();
      const tight = { routing: true, labels, lod: { maxInstances: route.actual + 4 } };
      engine.setScene(scene, tight);
      const cleared = engine.highlightedEdgeId;
      engine.setEdgeHighlight('objects');
      const reserved = frame();
      engine.setEdgeHighlight(null);
      const recovered = frame();
      engine.setScene(scene, { routing: true, labels, lod: { maxInstances: 100 } });
      engine.setEdgeHighlight('objects');
      pose(2.2);
      const summary = frame();
      engine.setReducedMotion(false);
      pose(4);
      frame();
      const half = frame(90);
      const open = frame(45);
      frame(45);
      // The midpoint of the seven-unit line is the bend at (1.5, 3.5).
      engine.setReducedMotion(true);
      pose(32, 1.5, 3.5);
      function capture(text?: string) {
        engine.setLabels(text ? [labels[0], { kind: 'node', id: 'b', text, priority: 1 }] : []);
        const stats = frame();
        const { pixel, canvas } = window.runtimeLab;
        // Walk the central two units between the endpoint plaques at one CSS pixel per step.
        const middle = Array.from({ length: 65 }, (_, i) => {
          const offset = (i - 32) / 32;
          const u = 1.5 + Math.max(0, offset);
          const v = 3.5 + Math.min(0, offset);
          const point = engine.project(u, v, 0, { x: 0, y: 0 });
          return pixel(point.x, point.y);
        });
        return { ...stats, middle, png: canvas.toDataURL().split(',')[1]! };
      }
      const off = capture();
      const on = capture('👩‍🚀');
      const dense = capture('Gate 👩‍🚀 2');
      engine.setLabels(labels);
      pose(4);
      engine.setWorldPack(api.Prisms);
      const changed = frame();
      engine.setScene(scene, { routing: true, labels, lod: { maxInstances: 100 } });
      const reset = engine.highlightedEdgeId;
      return {
        route,
        both,
        cleared,
        reserved,
        recovered,
        summary,
        half,
        open,
        changed,
        reset,
        off,
        on,
        dense,
      };
    });
    const { route, both, reserved, recovered, summary, half, open, changed } = result;
    expect(result.cleared).toBeNull();
    expect(result.reset).toBeNull();
    expect(route).toMatchObject({ rows: 0, edge: 'shown', center: accent });
    expect(both).toMatchObject({ rows: 5, edge: 'shown', actual: route.actual + 5 });
    expect(reserved).toMatchObject({ rows: 0, edge: 'shown', actual: route.actual });
    expect(recovered).toMatchObject({ rows: 5, actual: route.actual - routeSections + 5 });
    expect(summary).toMatchObject({ rows: 3, edge: 'hidden' });
    expect(half).toMatchObject({ rows: 3, edge: 'hidden', active: 'a' });
    expect(open).toMatchObject({ rows: 5, edge: 'shown', active: 'b' });
    expect(changed).toMatchObject({ rows: 5, edge: 'shown' });
    for (const frame of [route, both, reserved, recovered, summary, half, open, changed]) {
      expect(frame.submittedInstances).toBe(frame.actual);
    }
    const { off, on, dense } = result;
    for (const [name, sample] of Object.entries({ off, on, dense })) {
      const rows = name === 'off' ? 0 : 8;
      expect(sample).toMatchObject({
        rows,
        edge: 'shown',
        center: accent,
        actual: off.actual + rows,
      });
      expect(sample.submittedInstances).toBe(sample.actual);
      expect(sample.middle).toEqual(Array(65).fill(accent));
      await writeFile(
        test.info().outputPath(`route-${name}.png`),
        Buffer.from(sample.png, 'base64'),
      );
    }
    expect(new Set([off.png, on.png, dense.png]).size).toBe(3);
    await fixture.dispose();
  });

  test('admits one route on the active side of a reversible blend in ' + mode, async ({ page }) => {
    const fixture = await openEdges(page, mode);
    const { off, on } = await fixture.evaluate(({ pose, sample }) => {
      const { engine } = window.runtimeLab;
      function run(id: string | null) {
        engine.setEdgeHighlight(id);
        pose(2.2);
        const frames = [sample()];
        engine.setReducedMotion(false);
        for (const ms of [45, 90, 135]) {
          pose(4);
          frames.push(sample(), sample(ms));
          pose(2.2);
          // Reverse from the displayed weight, even after a delayed frame.
          frames.push(sample(250));
          for (let t = ms; t > 0; t -= 45) {
            frames.push(sample(45));
          }
        }
        // Cover summary -> coarse -> full -> coarse -> summary blends before snap.
        for (const pitch of [4, 12, 4, 2.2]) {
          pose(pitch);
          frames.push(sample(), sample(90), sample(45), sample(45));
        }
        engine.setReducedMotion(true);
        pose(2.2);
        frames.push(sample());
        return frames;
      }
      return { off: run(null), on: run('objects') };
    });
    const summary = { detail: 'summary', edgeHighlight: { status: 'hidden' } };
    expect(on[0]).toMatchObject({ ...summary, visibleInstances: 2 });
    expect(on.at(-1)).toMatchObject({ ...summary, detailTransition: null, idle: true });
    const blends = on.flatMap(({ detailTransition: pair }) =>
      pair ? [[pair.weightB, pair.active]] : [],
    );
    expect(blends).toEqual([
      [0.25, 'a'],
      [0.25, 'a'],
      [0.5, 'a'],
      [0.5, 'a'],
      [0.25, 'a'],
      [0.75, 'b'],
      [0.75, 'b'],
      [0.5, 'b'],
      [0.25, 'a'],
      [0.5, 'a'],
      [0.75, 'b'],
      [0.5, 'a'],
      [0.75, 'b'],
      [0.5, 'a'],
      [0.75, 'b'],
      [0.5, 'a'],
      [0.75, 'b'],
    ]);
    // Verify coarse -> summary collapse transitions from shown (a) to hidden (b).
    const collapse = on.slice(-5, -1);
    expect(collapse.map((f) => [f.detail, f.edgeHighlight?.status])).toEqual([
      ['coarse', 'shown'],
      ['coarse', 'shown'],
      ['summary', 'hidden'],
      ['summary', 'hidden'],
    ]);
    for (const [i, frame] of on.entries()) {
      const control = off[i]!;
      const shown = control.detail !== 'summary';
      const cost = shown ? routeSections : 0;
      const pair = control.detailTransition;
      expect(frame).toMatchObject({
        detail: control.detail,
        visibleInstances: 2,
        edgeHighlight: { edgeId: 'objects', status: shown ? 'shown' : 'hidden' },
        center: shown ? accent : control.center,
        submittedInstances: control.actual + cost,
        actual: control.actual + cost,
        detailTransition: pair && {
          ...pair,
          submittedA: pair.submittedA + (pair.active === 'a' ? cost : 0),
          submittedB: pair.submittedB + (pair.active === 'b' ? cost : 0),
        },
      });
    }
  });

  test(
    'keeps mandatory contours and admits all or none of the route in ' + mode,
    async ({ page }) => {
      const fixture = await openEdges(page, mode);
      const proof = await fixture.evaluate(({ scene, sample }) => {
        const { engine } = window.runtimeLab;
        const { interaction } = engine;
        interaction.select('root');
        interaction.setFocus('root');
        const base = sample();
        engine.setEdgeHighlight('objects');
        const shown = sample();
        function install(maxInstances: number) {
          engine.setScene(scene, { routing: true, lod: { maxInstances } });
          engine.setEdgeHighlight('objects');
          return sample();
        }
        const exact = install(shown.actual);
        interaction.setHover('b');
        const hover = sample();
        interaction.setHover(null);
        const short = install(shown.actual - 1);
        const budgetIntent = engine.highlightedEdgeId;
        const focus = interaction.focusedId;
        const selection = interaction.selection;
        interaction.clearSelection();
        const focused = sample();
        interaction.setFocus(null);
        const recovered = sample();
        const empty = install(1);
        const hiddenIntent = engine.highlightedEdgeId;
        engine.setEdgeHighlight('blocked');
        const blocked = sample();
        return {
          base,
          shown,
          exact,
          hover,
          short,
          budgetIntent,
          hiddenIntent,
          selection,
          focus,
          focused,
          recovered,
          empty,
          blocked,
        };
      });
      const mandatory = proof.base.actual;
      expect(proof.budgetIntent).toBe('objects');
      expect(proof.hiddenIntent).toBe('objects');
      expect(proof.selection).toEqual(['root']);
      expect(proof.focus).toBe('root');
      for (const frame of [proof.shown, proof.exact, proof.hover, proof.recovered]) {
        const rows = mandatory + routeSections - (frame === proof.recovered ? 4 : 0);
        expect(frame).toMatchObject({
          detail: 'coarse',
          visibleInstances: 2,
          actual: rows,
          submittedInstances: rows,
          edgeHighlight: { status: 'shown' },
          center: accent,
        });
      }
      for (const frame of [proof.short, proof.focused]) {
        expect(frame).toMatchObject({
          detail: 'coarse',
          visibleInstances: 2,
          actual: mandatory,
          submittedInstances: mandatory,
          edgeHighlight: { status: 'budget' },
          center: proof.base.center,
        });
      }
      expect(proof.empty).toMatchObject({
        detail: 'empty',
        actual: 0,
        edgeHighlight: { status: 'hidden' },
      });
      expect(proof.blocked).toMatchObject({ actual: 0, edgeHighlight: { status: 'blocked' } });
    },
  );
}

test('requires the addressed primary to open even if its parent has the same bounds', async ({
  page,
}) => {
  const fixture = await openEdges(page);
  const proof = await fixture.evaluate(({ pose, sample }) => {
    const { engine } = window.runtimeLab;
    pose(2.2, 0.5);
    engine.setEdgeHighlight('leaves');
    const closed = sample();
    engine.setEdgeHighlight('wrappers');
    const open = sample();
    engine.setEdgeHighlight('leaves');
    pose(4, 0.5);
    return { closed, open, revealed: sample() };
  });
  expect(proof.closed).toMatchObject({ detail: 'summary', edgeHighlight: { status: 'hidden' } });
  expect(proof.open).toMatchObject({
    detail: 'summary',
    edgeHighlight: { status: 'shown' },
    center: accent,
  });
  expect(proof.revealed).toMatchObject({
    detail: 'coarse',
    edgeHighlight: { status: 'shown' },
    center: accent,
  });
});

for (const adaptive of [false, true]) {
  const name = adaptive ? 'adaptive' : 'direct';
  test(
    'hides the entire ' + name + ' route when only the source is on screen',
    async ({ page }) => {
      const fixture = await openEdges(page, 'plan', adaptive);
      const proof = await fixture.evaluate(({ pose, sample }) => {
        const { engine } = window.runtimeLab;
        pose(160, 2.5, 1.75);
        const single = sample();
        engine.setEdgeHighlight('objects');
        const hidden = sample();
        pose(24, 2.5, 1.75);
        const both = sample();
        pose(160, 2.5, 1.75);
        const away = sample();
        engine.setEdgeHighlight('leaves');
        pose(24, 0.5);
        return { single, hidden, both, away, restored: sample() };
      });
      for (const frame of [proof.hidden, proof.away]) {
        expect(frame).toMatchObject({
          visibleInstances: 1,
          edgeHighlight: { status: 'hidden' },
          center: proof.single.center,
          actual: proof.single.actual,
        });
      }
      expect(proof.both).toMatchObject({
        visibleInstances: 2,
        edgeHighlight: { status: 'shown' },
        center: accent,
      });
      expect(proof.restored).toMatchObject({
        edgeHighlight: { edgeId: 'leaves', status: 'shown' },
        center: accent,
      });
    },
  );
}

test('publishes the latest request and keeps it only for the matching installation', async ({
  page,
}) => {
  const fixture = await openEdges(page, 'plan', false);
  const proof = await fixture.evaluate(({ scene, routing, sample }) => {
    const { engine, layout, api, trace } = window.runtimeLab;
    function rejected(call: () => void) {
      try {
        call();
        return false;
      } catch {
        return true;
      }
    }
    const off = sample();
    const initialIntent = engine.highlightedEdgeId;
    engine.setEdgeHighlight('objects');
    engine.setEdgeHighlight('leaves');
    engine.setEdgeHighlight(null);
    const cancelled = sample();
    engine.setEdgeHighlight('objects');
    const pendingIntent = engine.highlightedEdgeId;
    const pending = engine.getStats();
    const shown = sample();
    const requests = trace.requests;
    engine.setEdgeHighlight('objects');
    const duplicate = sample(180);
    const scheduled = trace.requests - requests;
    const shifted = layout.layoutGraph(routing.scene, {
      origin: { u: 16, v: 0 },
      gap: 1,
      padding: 1,
      minFreeSlots: 0,
      reserveRatio: 0,
    });
    const next = layout.packScene(shifted);
    const plain = layout.packScene(shifted.scene);
    const unknown = rejected(() => engine.setEdgeHighlight('missing'));
    const invalid = rejected(() => engine.setEdgeHighlight(42 as unknown as string));
    let invalidSource = false;
    try {
      engine.setScene(42 as unknown as SceneSnapshot, { routing: true });
    } catch (error) {
      invalidSource = error instanceof RangeError;
    }
    const missingLeaves = rejected(() => engine.setScene(plain, { routing: true }));
    const nullOptions = rejected(() =>
      engine.setScene(next, null as unknown as Record<string, never>),
    );
    const nonBooleanRouting = rejected(() =>
      engine.setScene(next, { routing: 'yes' as unknown as boolean }),
    );
    const intentAfterErrors = engine.highlightedEdgeId;
    engine.patchAttribute('a', 'metric', 1);
    engine.setTheme('light');
    const edited = sample();
    engine.setViewMode('isometric');
    const projected = sample();
    engine.setWorldPack(api.Prisms);
    const repacked = sample();
    engine.setScene(scene);
    const removedIntent = engine.highlightedEdgeId;
    const removed = sample();
    const unavailable = rejected(() => engine.setEdgeHighlight('objects'));
    engine.setEdgeHighlight(null);
    engine.setScene(scene, { routing: true });
    engine.setEdgeHighlight('objects');
    const restored = sample();
    engine.setScene(next, { routing: true });
    const replacedIntent = engine.highlightedEdgeId;
    const replaced = sample();
    engine.setEdgeHighlight('objects');
    const moved = sample();
    const p = engine.project(17.5, 3, 0, { x: 0, y: 0 });
    return {
      off,
      initialIntent,
      pendingIntent,
      intentAfterErrors,
      removedIntent,
      replacedIntent,
      cancelled,
      pending,
      shown,
      duplicate,
      scheduled,
      unknown,
      invalid,
      invalidSource,
      missingLeaves,
      nullOptions,
      nonBooleanRouting,
      edited,
      projected,
      repacked,
      removed,
      unavailable,
      restored,
      replaced,
      moved,
      shiftedPixel: window.runtimeLab.pixel(p.x, p.y),
    };
  });
  expect(proof).toMatchObject({
    initialIntent: null,
    pendingIntent: 'objects',
    intentAfterErrors: 'objects',
    removedIntent: null,
    replacedIntent: null,
    scheduled: 0,
    unknown: true,
    invalid: true,
    invalidSource: true,
    missingLeaves: true,
    nullOptions: true,
    nonBooleanRouting: true,
    unavailable: true,
    cancelled: { edgeHighlight: null, center: proof.off.center, actual: proof.off.actual },
    pending: { edgeHighlight: null, frameId: proof.cancelled.frameId },
    shown: { center: accent, actual: proof.off.actual + routeSections },
    duplicate: { frameId: proof.shown.frameId, idle: true },
    edited: { center: [0, 255, 0, 255] },
    projected: { center: [0, 255, 0, 255] },
    removed: { edgeHighlight: null },
    replaced: { edgeHighlight: null },
    moved: { center: proof.replaced.center },
  });
  for (const frame of [
    proof.shown,
    proof.edited,
    proof.projected,
    proof.repacked,
    proof.restored,
    proof.moved,
  ]) {
    expect(frame.edgeHighlight).toEqual({ edgeId: 'objects', status: 'shown' });
  }
  expect(proof.repacked.center).not.toEqual(proof.removed.center);
  expect(proof.restored.center).toEqual(proof.repacked.center);
  expect(proof.shiftedPixel).toEqual(proof.repacked.center);
});

for (const adaptive of [false, true]) {
  test(
    'captures routing before validating and publishing a scene, adaptive=' + adaptive,
    async ({ page }) => {
      const fixture = await openEdges(page, 'plan', adaptive);
      const result = await fixture.evaluate(({ routing, pose, sample }, adaptive) => {
        const { engine, layout } = window.runtimeLab;
        const options = adaptive ? { lod: { maxInstances: 100 } } : {};
        let leafReads = 0;
        let armed = false;
        const packed = layout.packScene(routing);
        const first = packed.edges[0]!;
        const guardedEdge = {
          ...first,
          get source() {
            if (armed) {
              throw new Error('Read an external edge after scene installation');
            }
            return first.source;
          },
        };
        const guarded = {
          ...packed,
          edges: [guardedEdge, ...packed.edges.slice(1)],
          get leaves() {
            if (++leafReads > 1) {
              throw new Error('Reopened snapshot leaves after installation');
            }
            return packed.leaves;
          },
        };
        engine.setScene(guarded, { ...options, routing: true });
        armed = true;
        engine.interaction.select('b');
        engine.setEdgeHighlight('objects');
        const shown = sample();
        const next = layout.packScene(routing);
        let rejected = false;
        try {
          engine.setScene(next, {
            ...options,
            get routing() {
              const buffer = next.edgeSpans.offsets.buffer;
              structuredClone(buffer, { transfer: [buffer] });
              return true;
            },
          });
        } catch (error) {
          rejected = error instanceof RangeError;
        }
        engine.patchAttribute('a', 'metric', 1);
        pose(5);
        return {
          leafReads,
          rejected,
          shown,
          moved: sample(),
          selection: engine.interaction.selection,
          intent: engine.highlightedEdgeId,
          active: packed.nodes[0]!.attributes['metric'],
          candidate: next.nodes[0]!.attributes['metric'] ?? null,
        };
      }, adaptive);
      const on = { center: accent, edgeHighlight: { edgeId: 'objects', status: 'shown' } };
      expect(result).toMatchObject({
        leafReads: 1,
        rejected: true,
        intent: 'objects',
        active: 1,
        candidate: null,
        selection: ['b'],
        shown: on,
        moved: on,
      });
    },
  );
}

test('keeps addressed container surfaces aligned with the indexed ground rows', async ({
  page,
}) => {
  const fixture = await openEdges(page);
  const frames = await fixture.evaluate(({ scene, routing, sample }) => {
    const { engine, layout } = window.runtimeLab;
    const snapshot = layout.packScene(routing);
    for (const { ground, nodes, landmarks } of snapshot.chunks) {
      Object.defineProperty(nodes.entityIndex, 'length', { value: 0 });
      Object.defineProperty(landmarks.entityIndex, 'length', { value: 0 });
      Object.defineProperty(ground.fragmentIndex, Symbol.iterator, { value: () => [].values() });
      Object.defineProperty(ground.fragmentIndex, 'length', { value: 0 });
    }
    return [undefined, { maxInstances: 100 }].map((lod) => {
      const options = lod ? { routing: true, lod } : { routing: true };
      engine.setScene(scene, options);
      engine.setEdgeHighlight('leaves');
      const control = sample();
      engine.setScene(snapshot, options);
      engine.setEdgeHighlight('leaves');
      return { control, actual: sample() };
    });
  });
  for (const { control, actual } of frames) {
    expect(actual.edgeHighlight).toEqual({ edgeId: 'leaves', status: 'shown' });
    expect(actual.actual).toBe(control.actual);
  }
});

test('keeps route admission independent of host accessors and column iterators', async ({
  page,
}) => {
  const fixture = await openEdges(page, 'plan', false);
  const proof = await fixture.evaluate(({ scene, routing, pose, sample }) => {
    const { engine, layout } = window.runtimeLab;
    const initial = sample();
    const snapshot = layout.packScene(routing);
    const fragment = snapshot.fragments.find((f) => f.logicalContainerId === 'C')!;
    const { bounds } = fragment;
    const { origin } = snapshot;
    let active = false;
    let accesses = 0;
    Object.defineProperty(snapshot, 'origin', {
      get() {
        if (active) {
          accesses++;
        }
        return origin;
      },
    });
    Object.defineProperty(fragment, 'bounds', {
      get() {
        if (active) {
          accesses++;
        }
        return bounds;
      },
    });
    for (const chunk of snapshot.chunks) {
      Object.defineProperty(chunk.nodes.entityIndex, Symbol.iterator, { value: () => [].values() });
    }
    engine.setScene(snapshot, { routing: true });
    pose(4);
    const installed = sample();
    active = true;
    engine.setEdgeHighlight('leaves');
    const on = sample();
    engine.panBy(1, 0);
    const moved = sample();
    active = false;
    engine.setScene(scene, { routing: true });
    return { initial, installed, on, moved, accesses };
  });
  expect(proof.accesses).toBe(0);
  expect(proof.installed.actual).toBe(proof.initial.actual);
  expect(proof.installed.visibleInstances).toBe(2);
  for (const row of [proof.on, proof.moved]) {
    expect(row.edgeHighlight).toEqual({ edgeId: 'leaves', status: 'shown' });
  }
});

test('removes a previous route when a nonzero port offset collapses in chunk coordinates', async ({
  page,
}) => {
  const fixture = await openEdges(page);
  const proof = await fixture.evaluate(({ sample }) => {
    const { engine, layout } = window.runtimeLab;
    const routing = layout.layoutGraph(
      {
        containers: [{ id: 'root', parentId: null }],
        nodes: [
          {
            id: 'a',
            containerId: 'root',
            ports: [
              { id: 'zero', u: 0, v: 0, z: 0, side: 'vMin' },
              { id: 'tiny', u: 1e-17, v: 0, z: 0, side: 'vMin' },
            ],
          },
          { id: 'b', containerId: 'root' },
        ],
        landmarks: [],
        edges: [
          { id: 'ok', source: { entityId: 'a' }, target: { entityId: 'b' }, directed: true },
          {
            id: 'loop',
            source: { entityId: 'a', portId: 'zero' },
            target: { entityId: 'a', portId: 'tiny' },
            directed: true,
          },
        ],
      },
      { origin: { u: -1, v: 0 }, minFreeSlots: 0, reserveRatio: 0 },
    );
    engine.setScene(layout.packScene(routing), { routing: true });
    engine.flyTo({ centerU: 1.5, centerV: 0.5, zoom: 60 }, 0);
    engine.interaction.select('b');
    const off = sample();
    engine.setEdgeHighlight('ok');
    const shown = sample();
    engine.setEdgeHighlight('loop');
    return { off, shown, blocked: sample(), selection: engine.interaction.selection };
  });
  expect(proof).toMatchObject({
    selection: ['b'],
    shown: { center: accent, edgeHighlight: { status: 'shown' } },
    blocked: {
      state: 'ready',
      center: proof.off.center,
      actual: proof.off.actual,
      edgeHighlight: { edgeId: 'loop', status: 'blocked' },
    },
  });
});

test('does not publish a lost draw and restores the latest intent', async ({ page }) => {
  const fixture = await openEdges(page);
  const loss = await fixture.evaluate(async ({ sample, sampleLanes }) => {
    const { engine, canvas, gl, ticks, frames, trace, resetTrace } = window.runtimeLab;
    engine.setEdgeHighlight('objects');
    const shown = sampleLanes();
    const ext = gl.getExtension('WEBGL_lose_context')!;
    const lost = new Promise((done) =>
      canvas.addEventListener('webglcontextlost', done, { once: true }),
    );
    const clear = gl.clear.bind(gl);
    gl.clear = () => {
      gl.clear = clear;
      ext.loseContext();
    };
    engine.setEdgeHighlight('blocked');
    sample();
    await lost;
    resetTrace();
    engine.setEdgeHighlight('leaves');
    const intentWhileLost = engine.highlightedEdgeId;
    await ticks(2);
    const result = {
      shown,
      intentWhileLost,
      stats: engine.getStats(),
      callbacks: frames.length,
      writes: trace.writes.length,
      draws: trace.draws,
      requests: trace.requests,
    };
    ext.restoreContext();
    return result;
  });
  expect(loss).toMatchObject({
    intentWhileLost: 'leaves',
    shown: { edgeHighlight: { edgeId: 'objects', status: 'shown' } },
    stats: { state: 'lost', frameId: loss.shown.frameId, edgeHighlight: loss.shown.edgeHighlight },
    callbacks: loss.shown.frameId,
    writes: 0,
    draws: 0,
    requests: 0,
  });
  await startFrames(page, loss.shown.frameId);
  const restored = await fixture.evaluate(({ sampleLanes }) => sampleLanes());
  expect(loss.shown.center).toEqual(accent);
  expect(loss.shown.outside).not.toEqual(accent);
  expect(restored.center).not.toEqual(accent);
  expect(restored).toMatchObject({
    state: 'ready',
    frameId: loss.shown.frameId + 1,
    outside: accent,
    edgeHighlight: { edgeId: 'leaves', status: 'shown' },
    idle: true,
    actual: loss.shown.actual,
  });
});

test('coalesces requests and applies commands issued during upload or drawing on the next frame', async ({
  page,
}) => {
  for (const [method, action, adaptive] of [
    ['bufferData', 'blocked', true],
    ['bufferData', 'leaves', true],
    ['bufferData', 'clear', true],
    ['bufferData', 'dispose', true],
    ['getError', 'leaves', false],
    ['getError', 'leaves', true],
    ['clear', 'leaves', false],
    ['clear', 'leaves', true],
  ] as const) {
    const fixture = await openEdges(page, 'plan', adaptive);
    const result = await fixture.evaluate(
      ({ sample, sampleLanes }, { method, action }) => {
        const { engine, gl, trace, step } = window.runtimeLab;
        const live = () => trace.createdBuffers - trace.deletedBuffers;
        const before = live();
        const writes = trace.writes.length;
        engine.setEdgeHighlight('leaves');
        engine.setEdgeHighlight('objects');
        const immediateWrites = trace.writes.length - writes;
        const original = gl[method].bind(gl);
        let fired = false;
        Object.defineProperty(gl, method, {
          configurable: true,
          value: new Proxy(original, {
            apply(target, receiver, args): unknown {
              const result: unknown = Reflect.apply(target, receiver, args);
              if (!fired) {
                fired = true;
                if (action === 'dispose') {
                  engine.dispose();
                } else {
                  engine.setEdgeHighlight(action === 'clear' ? null : action);
                }
              }
              return result;
            },
          }),
        });
        const initial = engine.getStats().frameId;
        step(0);
        Object.defineProperty(gl, method, { value: original });
        const stale = engine.getStats().frameId !== initial;
        const id = engine.highlightedEdgeId;
        const frame = action === 'dispose' ? null : sampleLanes();
        if (action !== 'dispose') {
          engine.setEdgeHighlight(null);
          sample();
        }
        const delta = live() - before;
        engine.dispose();
        return { immediateWrites, fired, stale, id, frame, delta, remaining: live() };
      },
      { method, action },
    );
    const id = action === 'blocked' || action === 'leaves' ? action : null;
    expect(result).toMatchObject({
      immediateWrites: 0,
      fired: true,
      stale: false,
      id,
      remaining: 0,
    });
    if (action !== 'dispose') {
      expect(result.frame).toMatchObject({
        state: 'ready',
        idle: true,
        edgeHighlight: id && { edgeId: id, status: id === 'blocked' ? 'blocked' : 'shown' },
        ...(id === 'leaves' && { outside: accent }),
      });
      expect(result.delta).toBe(0);
    }
  }
});

for (const stage of ['queued', 'lost', 'pending'] as const) {
  test(`skips stale route buffers on restore after clearing while ${stage}`, async ({ page }) => {
    const fixture = await openEdges(page, 'plan', stage !== 'lost');
    const initial = await fixture.evaluate(async ({ sample }, stage) => {
      const { engine, canvas, gl, trace, ticks, resetTrace } = window.runtimeLab;
      const buffers = trace.createdBuffers - trace.deletedBuffers;
      engine.setEdgeHighlight('objects');
      const shown = sample();
      const ext = gl.getExtension('WEBGL_lose_context')!;
      const lost = new Promise((done) =>
        canvas.addEventListener('webglcontextlost', done, { once: true }),
      );
      if (stage === 'queued') {
        engine.setEdgeHighlight(null);
      }
      ext.loseContext();
      await lost;
      if (stage === 'lost') {
        engine.setEdgeHighlight(null);
      } else if (stage === 'pending') {
        canvas.addEventListener('webglcontextrestored', () => engine.setEdgeHighlight(null), {
          once: true,
        });
      }
      await ticks(2);
      resetTrace();
      ext.restoreContext();
      return { buffers, shown };
    }, stage);
    expect(initial.shown.edgeHighlight?.status).toBe('shown');
    await startFrames(page, initial.shown.frameId);
    const restored = await page.evaluate(() => {
      const { engine, trace } = window.runtimeLab;
      return {
        edge: engine.getStats().edgeHighlight,
        created: trace.createdBuffers,
        deleted: trace.deletedBuffers,
      };
    });
    expect(restored).toEqual({ edge: null, created: initial.buffers, deleted: 0 });
  });
}

test('accepts a new selection while retained pages are being restored', async ({ page }) => {
  const fixture = await openEdges(page);
  const initial = await fixture.evaluate(async ({ sampleLanes }) => {
    const { engine, gl, canvas } = window.runtimeLab;
    engine.setEdgeHighlight('objects');
    const shown = sampleLanes();
    const ext = gl.getExtension('WEBGL_lose_context')!;
    const lost = new Promise((done) =>
      canvas.addEventListener('webglcontextlost', done, { once: true }),
    );
    ext.loseContext();
    await lost;
    await window.runtimeLab.ticks(2);
    const upload = gl.bufferData.bind(gl);
    Object.defineProperty(gl, 'bufferData', {
      value: new Proxy(upload, {
        apply(target, receiver, args) {
          Object.defineProperty(gl, 'bufferData', { value: upload });
          Reflect.apply(target, receiver, args);
          engine.setEdgeHighlight('leaves');
        },
      }),
    });
    ext.restoreContext();
    return shown;
  });
  await startFrames(page, initial.frameId);
  const restored = await fixture.evaluate(({ sampleLanes }) => sampleLanes());
  expect(initial.center).toEqual(accent);
  expect(initial.outside).not.toEqual(accent);
  expect(restored.center).not.toEqual(accent);
  expect(restored).toMatchObject({
    state: 'ready',
    edgeHighlight: { edgeId: 'leaves', status: 'shown' },
    outside: accent,
    actual: initial.actual,
    idle: true,
  });
});

test('reuses scene buffers across requests and frees the active route on disposal', async ({
  page,
}) => {
  const fixture = await openEdges(page);
  const proof = await fixture.evaluate(({ sample }) => {
    const { engine, trace, step, gl } = window.runtimeLab;
    const live = () => trace.createdBuffers - trace.deletedBuffers;
    const before = live();
    const fixed = new Set(trace.writes.map(({ buffer }) => buffer));
    const offset = trace.writes.length;
    const cycles = [];
    for (let i = 0; i < 5; i++) {
      for (const id of ['objects', 'leaves', null]) {
        engine.setEdgeHighlight(id);
        sample();
      }
      cycles.push(live());
    }
    engine.setEdgeHighlight('objects');
    const frame = sample();
    const requests = trace.requests;
    const writes = trace.writes.length;
    const idle = sample(500);
    engine.panBy(1, 0);
    const moved = sample();
    const reuploads = trace.writes.length - writes;
    const draws = trace.draws;
    const error = gl.getError();
    engine.dispose();
    const disposedIntent = engine.highlightedEdgeId;
    step(180);
    let rejected = false;
    try {
      engine.setEdgeHighlight(null);
    } catch {
      rejected = true;
    }
    return {
      before,
      cycles,
      frame,
      idle,
      moved,
      reuploads,
      rejected,
      disposedIntent,
      live: live(),
      extraDraws: trace.draws - draws,
      scheduled: trace.requests - requests,
      overwritten: trace.writes.slice(offset).filter(({ buffer }) => fixed.has(buffer)),
      error,
    };
  });
  expect(proof).toMatchObject({
    cycles: Array(5).fill(proof.before),
    live: 0,
    rejected: true,
    disposedIntent: null,
    error: 0,
    frame: { edgeHighlight: { status: 'shown' }, idle: true },
    idle: { frameId: proof.frame.frameId, idle: true },
    moved: { frameId: proof.frame.frameId + 1, attributeUploadBytes: 0, chunkUploads: 0 },
    reuploads: 0,
    overwritten: [],
    scheduled: 1,
    extraDraws: 0,
  });
});

test('reveals an empty leaf container endpoint in LOD once its parent opens', async ({ page }) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const { api, layout, mount } = window.runtimeLab;
    const graph = layout.layoutGraph(
      {
        containers: [
          { id: 'root', parentId: null },
          { id: 'emptyA', parentId: 'root' },
          { id: 'emptyB', parentId: 'root' },
        ],
        nodes: [],
        landmarks: [],
        edges: [
          {
            id: 'empties',
            source: { entityId: 'emptyA' },
            target: { entityId: 'emptyB' },
            directed: true,
          },
        ],
      },
      { gap: 1, padding: 1, minFreeSlots: 0, reserveRatio: 0 },
    );
    const base = api.Prisms;
    const engine = mount({
      scene: layout.packScene(graph),
      routing: true,
      viewMode: 'plan',
      lod: { maxInstances: 100 },
      worldPack: {
        ...base,
        palettes: {
          dark: { ...base.palettes.dark, accent: [1, 0, 1, 1] },
          light: { ...base.palettes.light, accent: [0, 1, 0, 1] },
        },
        field: { ...base.field, hairline: { ...base.field.hairline, modes: [] } },
      },
    });
    engine.setReducedMotion(true);
    engine.setEdgeHighlight('empties');
  });
  await startFrames(page);
  const proof = await page.evaluate(() => {
    const { engine, step, submissions } = window.runtimeLab;
    engine.flyTo({ centerU: 3, centerV: 3, zoom: 0.4 }, 0);
    const collapsed = step();
    const collapsedInstances = submissions.at(-1)!.instances;
    engine.flyTo({ centerU: 3, centerV: 3, zoom: 24 }, 0);
    const opened = step();
    const openedInstances = submissions.at(-1)!.instances;
    return { collapsed, collapsedInstances, opened, openedInstances };
  });
  expect(proof.collapsed.edgeHighlight).toEqual({ edgeId: 'empties', status: 'hidden' });
  expect(proof.opened.edgeHighlight).toEqual({ edgeId: 'empties', status: 'shown' });
  expect(proof.openedInstances).toBeGreaterThan(proof.collapsedInstances);
});

test('keeps an offscreen container endpoint hidden in isometric despite tall descendants', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const { api, layout, mount } = window.runtimeLab;
    const graph = layout.layoutGraph(
      {
        containers: [
          { id: 'root', parentId: null },
          { id: 'low', parentId: 'root' },
          { id: 'tall', parentId: 'root' },
        ],
        nodes: [
          { id: 'n1', containerId: 'low', heightEnvelope: 1 },
          { id: 'n2', containerId: 'tall', heightEnvelope: 20 },
        ],
        landmarks: [],
        edges: [
          {
            id: 'containers',
            source: { entityId: 'low' },
            target: { entityId: 'tall' },
            directed: true,
          },
          {
            id: 'nodes',
            source: { entityId: 'n1' },
            target: { entityId: 'n2' },
            directed: true,
          },
        ],
      },
      { gap: 1, padding: 1, minFreeSlots: 0, reserveRatio: 0 },
    );
    const scene = layout.packScene(graph);
    const engine = mount({
      scene,
      routing: true,
      viewMode: 'isometric',
      worldPack: api.Prisms,
    });
    engine.setReducedMotion(true);
    (window as unknown as { __tallScene?: unknown }).__tallScene = scene;
  });
  await startFrames(page);
  const results = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    const scene = (window as unknown as { __tallScene: SceneSnapshot }).__tallScene;
    return [undefined, { maxInstances: 100 }].map((lod) => {
      engine.setScene(scene, lod ? { routing: true, lod } : { routing: true });
      // Pose where low, n1, and tall's elevated node n2 (z=0..20) are all in view,
      // while tall's flat ground base (z=0) stays offscreen.
      engine.flyTo({ centerU: 0, centerV: 2, zoom: 320 }, 0);
      engine.setEdgeHighlight('nodes');
      const controlNodes = step();
      engine.setEdgeHighlight('containers');
      const hidden = step();
      engine.flyTo({ centerU: 3, centerV: 3, zoom: 24 }, 0);
      const shown = step();
      return {
        controlNodes: controlNodes.edgeHighlight,
        controlVisible: controlNodes.visibleInstances,
        hidden: hidden.edgeHighlight,
        shown: shown.edgeHighlight,
      };
    });
  });
  for (const row of results) {
    expect(row.controlVisible).toBe(2);
    expect(row.controlNodes).toEqual({ edgeId: 'nodes', status: 'shown' });
    expect(row.hidden).toEqual({ edgeId: 'containers', status: 'hidden' });
    expect(row.shown).toEqual({ edgeId: 'containers', status: 'shown' });
  }
});

test('handles reentrant setScene, setWorldPack, and dispose during lazy hover without leaks', async ({
  page,
}) => {
  for (const action of ['setScene', 'setWorldPack', 'dispose'] as const) {
    const fixture = await openEdges(page, 'plan', true);
    const proof = await fixture.evaluate(({ routing, sample }, action) => {
      const { api, engine, layout, submissions, trace } = window.runtimeLab;
      const snapshot = layout.packScene(routing);
      const b = snapshot.nodes[1]!;
      const { attributes } = b;
      let armed = false;
      Object.defineProperty(b, 'attributes', {
        get() {
          if (armed) {
            armed = false;
            if (action === 'setScene') {
              engine.setScene(layout.packScene(routing), {
                routing: true,
                lod: { maxInstances: 100 },
              });
            } else if (action === 'setWorldPack') {
              engine.setWorldPack(api.Prisms);
            } else {
              engine.dispose();
            }
          }
          return attributes;
        },
      });
      engine.setScene(snapshot, { routing: true, lod: { maxInstances: 100 } });
      engine.setEdgeHighlight('objects');
      const before = sample();
      const count = submissions.length;
      engine.interaction.setHover('b');
      armed = true;
      const skipped = sample();
      const draws = submissions.length - count;
      const nextFrame = action === 'dispose' ? null : sample();
      const after = nextFrame ?? engine.getStats();
      if (action !== 'dispose') {
        engine.dispose();
      }
      return {
        armed,
        draws,
        before,
        skipped,
        after,
        afterActual: nextFrame?.actual ?? null,
        liveBuffers: trace.createdBuffers - trace.deletedBuffers,
      };
    }, action);
    expect(proof.armed).toBe(false);
    expect(proof.draws).toBe(0);
    expect(proof.skipped.frameId).toBe(proof.before.frameId);
    expect(proof.liveBuffers).toBe(0);
    if (action === 'setScene') {
      expect(proof.after.frameId).toBe(proof.before.frameId + 1);
      expect(proof.after.edgeHighlight).toBeNull();
      expect(proof.after.submittedInstances).toBe(proof.afterActual);
    } else if (action === 'setWorldPack') {
      expect(proof.after.frameId).toBe(proof.before.frameId + 1);
      expect(proof.after.edgeHighlight).toEqual({ edgeId: 'objects', status: 'shown' });
      expect(proof.after.submittedInstances).toBe(proof.afterActual);
    } else {
      expect(proof.after.state).toBe('disposed');
    }
  }
});

test('keeps reentrant selection, attribute patch, disposal, and single-read mount atomic', async ({
  page,
}) => {
  // 1. Reentrant select during lazy hover must not corrupt subsequent clearSelection.
  {
    const fixture = await openEdges(page, 'plan', true);
    const proof = await fixture.evaluate(({ routing, sample }) => {
      const { engine, layout, submissions } = window.runtimeLab;
      const snapshot = layout.packScene(routing);
      const b = snapshot.nodes[1]!;
      const { attributes } = b;
      let armed = false;
      Object.defineProperty(b, 'attributes', {
        get() {
          if (armed) {
            armed = false;
            engine.interaction.select('a');
          }
          return attributes;
        },
      });
      engine.setScene(snapshot, { routing: true, lod: { maxInstances: 100 } });
      const base = sample();
      const baseInstances = submissions.at(-1)!.instances;
      const beforeSkipDraws = submissions.length;
      engine.interaction.setHover('b');
      armed = true;
      const skipped = sample();
      const skipDraws = submissions.length - beforeSkipDraws;
      const settled = sample();
      const settledInstances = submissions.at(-1)!.instances;
      engine.interaction.clearSelection();
      const afterClear = sample();
      const afterClearInstances = submissions.at(-1)!.instances;
      return {
        armed,
        skipDraws,
        baseFrame: base.frameId,
        skippedFrame: skipped.frameId,
        settledFrame: settled.frameId,
        afterClearFrame: afterClear.frameId,
        baseInstances,
        settledInstances,
        hoveredId: engine.interaction.hoveredId,
        selection: engine.interaction.selection,
        afterClearInstances,
        afterClearSubmitted: afterClear.submittedInstances,
      };
    });
    expect(proof.armed).toBe(false);
    expect(proof.skipDraws).toBe(0);
    expect(proof.skippedFrame).toBe(proof.baseFrame);
    expect(proof.settledFrame).toBe(proof.baseFrame + 1);
    expect(proof.settledInstances).toBe(proof.baseInstances + 8);
    expect(proof.afterClearFrame).toBe(proof.baseFrame + 2);
    expect(proof.hoveredId).toBe('b');
    expect(proof.selection).toEqual([]);
    expect(proof.afterClearSubmitted).toBe(proof.afterClearInstances);
    expect(proof.afterClearInstances).toBe(proof.baseInstances + 4);
  }

  // 2. Reentrant mapped patchAttribute during isometric LOD objectCost (read 1) and upsert (read 3) settles cleanly.
  for (const scenario of [
    { targetNode: 'b' as const, triggerOn: 1 },
    { targetNode: 'b' as const, triggerOn: 3 },
    { targetNode: 'a' as const, triggerOn: 3 },
  ]) {
    const fixture = await openEdges(page, 'isometric', true);
    const proof = await fixture.evaluate(({ pose, routing, sample }, { targetNode, triggerOn }) => {
      const { engine, layout, submissions } = window.runtimeLab;
      const snapshot = layout.packScene(routing);
      const b = snapshot.nodes[1]!;
      let { attributes } = b;
      let armed = false;
      let reads = 0;
      // At pose(12): read 1 = objectCost('coarse'), read 2 = objectCost('full'), read 3 = upsert().
      Object.defineProperty(b, 'attributes', {
        get() {
          if (armed && ++reads === triggerOn) {
            armed = false;
            engine.patchAttribute(targetNode, 'metric', 1);
          }
          return attributes;
        },
        set(next: typeof attributes) {
          attributes = next;
        },
      });
      engine.setScene(snapshot, { routing: true, lod: { maxInstances: 100 } });
      pose(12);
      const before = sample();
      const drawCount = submissions.length;
      engine.interaction.select('b');
      armed = true;
      const skipped = sample();
      const readsAtSkip = reads;
      const draws = submissions.length - drawCount;
      const settled = sample();
      return {
        armed,
        readsAtSkip,
        draws,
        beforeFrame: before.frameId,
        skippedFrame: skipped.frameId,
        settledFrame: settled.frameId,
        settledSubmitted: settled.submittedInstances,
        settledActual: settled.actual,
        metric: snapshot.nodes[targetNode === 'a' ? 0 : 1]!.attributes.metric,
      };
    }, scenario);
    expect(proof.armed).toBe(false);
    expect(proof.readsAtSkip).toBe(scenario.triggerOn);
    expect(proof.draws).toBe(0);
    expect(proof.skippedFrame).toBe(proof.beforeFrame);
    expect(proof.settledFrame).toBe(proof.beforeFrame + 1);
    expect(proof.settledSubmitted).toBe(proof.settledActual);
    expect(proof.metric).toBe(1);
  }

  // 2b. Reentrant setScene and setWorldPack inside isometric LOD objectCost abort cleanly without TypeError or leaks.
  for (const action of ['setScene', 'setWorldPack'] as const) {
    const fixture = await openEdges(page, 'isometric', true);
    const proof = await fixture.evaluate(({ pose, routing, sample }, action) => {
      const { api, engine, layout, submissions, trace } = window.runtimeLab;
      const snapshot = layout.packScene(routing);
      const b = snapshot.nodes[1]!;
      const { attributes } = b;
      let armed = false;
      Object.defineProperty(b, 'attributes', {
        get() {
          if (armed) {
            armed = false;
            if (action === 'setScene') {
              engine.setScene(layout.packScene(routing), {
                routing: true,
                lod: { maxInstances: 100 },
              });
            } else {
              engine.setWorldPack(api.Prisms);
            }
          }
          return attributes;
        },
      });
      engine.setScene(snapshot, { routing: true, lod: { maxInstances: 100 } });
      pose(12);
      const before = sample();
      const drawCount = submissions.length;
      engine.interaction.select('b');
      armed = true;
      const skipped = sample();
      const draws = submissions.length - drawCount;
      const settled = sample();
      engine.dispose();
      return {
        armed,
        draws,
        beforeFrame: before.frameId,
        skippedFrame: skipped.frameId,
        settledFrame: settled.frameId,
        settledSubmitted: settled.submittedInstances,
        settledActual: settled.actual,
        liveBuffers: trace.createdBuffers - trace.deletedBuffers,
      };
    }, action);
    expect(proof.armed).toBe(false);
    expect(proof.draws).toBe(0);
    expect(proof.skippedFrame).toBe(proof.beforeFrame);
    expect(proof.settledFrame).toBe(proof.beforeFrame + 1);
    expect(proof.settledSubmitted).toBe(proof.settledActual);
    expect(proof.liveBuffers).toBe(0);
  }

  // 3. Reentrant dispose inside patchAttribute (1st or 2nd read) must abort before mutating snapshot.
  for (const triggerOn of [1, 2] as const) {
    const fixture = await openEdges(page, 'plan', true);
    const proof = await fixture.evaluate(({ routing }, triggerOn) => {
      const { engine, layout } = window.runtimeLab;
      const snapshot = layout.packScene(routing);
      const a = snapshot.nodes[0]!;
      const attributes = { ...a.attributes };
      let armed = false;
      let reads = 0;
      Object.defineProperty(a, 'attributes', {
        get() {
          if (armed && ++reads === triggerOn) {
            armed = false;
            engine.dispose();
          }
          return attributes;
        },
      });
      engine.setScene(snapshot, { routing: true });
      armed = true;
      let threw = false;
      try {
        engine.patchAttribute('a', 'weight', 7);
      } catch (error) {
        threw = error instanceof RangeError;
      }
      return { threw, mutated: 'weight' in attributes, state: engine.getStats().state };
    }, triggerOn);
    expect(proof).toEqual({ threw: true, mutated: false, state: 'disposed' });
  }

  // 3b. Throwing subscribe on direct->LOD setScene and reentrant dispose inside setDebug stay safe.
  {
    const fixture = await openEdges(page, 'isometric', false);
    const proof = await fixture.evaluate(({ scene, sample }) => {
      const { engine } = window.runtimeLab;
      engine.interaction.select('a');
      sample();
      let throwOnce = true;
      const unsub = engine.interaction.subscribe(() => {
        if (throwOnce) {
          throwOnce = false;
          throw new Error('subscriber failure');
        }
      });
      let caught = false;
      try {
        engine.setScene(scene, { routing: true, lod: { maxInstances: 100 } });
      } catch {
        caught = true;
      }
      unsub();
      const afterLod = sample();
      return {
        caught,
        submitted: afterLod.submittedInstances,
        actual: afterLod.actual,
        selection: engine.interaction.selection,
      };
    });
    expect(proof.caught).toBe(true);
    expect(proof.selection).toEqual(['a']);
    expect(proof.submitted).toBe(proof.actual);
  }
  {
    const fixture = await openEdges(page, 'plan', false);
    const proof = await fixture.evaluate(({ routing }) => {
      const { engine, layout } = window.runtimeLab;
      const snapshot = layout.packScene(routing);
      const a = snapshot.nodes[0]!;
      const { attributes } = a;
      let armed = false;
      Object.defineProperty(a, 'attributes', {
        get() {
          if (armed) {
            armed = false;
            engine.dispose();
          }
          return attributes;
        },
      });
      engine.setScene(snapshot, { routing: true });
      engine.interaction.select('a');
      armed = true;
      engine.setDebug({ footprint: true });
      return { armed, state: engine.getStats().state };
    });
    expect(proof).toEqual({ armed: false, state: 'disposed' });
  }

  // 4. setEdgeHighlight uses captured chunk columns and ignores hostile chunk.nodes getters;
  //    reentrant setDebug during setWorldPack is preserved on the replacement highlights.
  {
    const fixture = await openEdges(page, 'plan', true);
    const proof = await fixture.evaluate(({ routing }) => {
      const { engine, layout } = window.runtimeLab;
      const snapshot = layout.packScene(routing);
      const chunk = snapshot.chunks[0]!;
      const { nodes } = chunk;
      let armed = false;
      Object.defineProperty(chunk, 'nodes', {
        get() {
          if (armed) {
            armed = false;
            engine.dispose();
          }
          return nodes;
        },
      });
      engine.setScene(snapshot, { routing: true });
      armed = true;
      engine.setEdgeHighlight('objects');
      return {
        armed,
        highlightedEdgeId: engine.highlightedEdgeId,
        state: engine.getStats().state,
      };
    });
    expect(proof).toEqual({ armed: true, highlightedEdgeId: 'objects', state: 'ready' });
  }
  {
    const fixture = await openEdges(page, 'isometric', false);
    const proof = await fixture.evaluate(({ routing, sample }) => {
      const { api, engine, layout } = window.runtimeLab;
      const snapshot = layout.packScene(routing);
      const chunk = snapshot.chunks[0]!;
      const { ground } = chunk;
      let groundReads = 0;
      let armed = false;
      const node = snapshot.nodes[0]!;
      const { attributes } = node;
      Object.defineProperty(node, 'attributes', {
        get() {
          if (armed) {
            armed = false;
            engine.setDebug({ footprint: true });
          }
          return attributes;
        },
      });
      Object.defineProperty(chunk, 'ground', {
        get() {
          groundReads++;
          return ground;
        },
      });
      engine.setScene(null);
      engine.setWorldPack(api.Prisms);
      engine.setScene(snapshot, { routing: true });
      engine.interaction.select('a');
      const before = sample().submittedInstances;
      armed = true;
      engine.setWorldPack(api.Prisms);
      const afterPack = sample().submittedInstances;
      engine.setDebug({});
      const afterClear = sample().submittedInstances;
      return {
        triggered: !armed,
        groundReads,
        before,
        afterPack,
        afterClear,
      };
    });
    expect(proof.triggered).toBe(true);
    expect(proof.groundReads).toBe(1);
    expect(proof.afterPack).toBeGreaterThan(proof.before);
    expect(proof.afterClear).toBe(proof.before);
  }

  // 5. mount() validates the snapshot in a single pass for TargetIndex, SceneBinding and routing.
  {
    await runtimePage(page, { manual: true });
    const proof = await page.evaluate(() => {
      const { api, layout, mount } = window.runtimeLab;
      const graph = layout.layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: [
            { id: 'onlyA', containerId: 'root' },
            { id: 'onlyB', containerId: 'root' },
          ],
          landmarks: [],
          edges: [
            {
              id: 'ab',
              source: { entityId: 'onlyA' },
              target: { entityId: 'onlyB' },
              directed: true,
            },
          ],
        },
        { minFreeSlots: 0, reserveRatio: 0 },
      );
      const snap = layout.packScene(graph);
      const { leaves } = snap;
      const singlePass = { ...snap };
      let leavesReads = 0;
      Object.defineProperty(singlePass, 'leaves', {
        get() {
          leavesReads++;
          return leavesReads === 1 ? leaves : [];
        },
      });
      const engine = mount({
        scene: singlePass,
        routing: true,
        viewMode: 'plan',
        worldPack: api.Prisms,
      });
      engine.setEdgeHighlight('ab');
      const hasA = engine.interaction.getTarget('onlyA') !== null;
      const highlighted = engine.highlightedEdgeId;
      engine.dispose();
      return { leavesReads, hasA, highlighted };
    });
    expect(proof).toEqual({ leavesReads: 1, hasA: true, highlighted: 'ab' });
  }
});

test('preserves budget priority edge > hover > grid > debug > labels and rejects route mid-blend when tight', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  await page.evaluate(() => {
    const { api, layout, mount } = window.runtimeLab;
    const graph = layout.layoutGraph(
      {
        containers: [
          { id: 'root', parentId: null },
          { id: 'A', parentId: 'root' },
          { id: 'B', parentId: 'root' },
          { id: 'C', parentId: 'A' },
          { id: 'D', parentId: 'B' },
        ],
        nodes: [
          { id: 'a', containerId: 'C' },
          { id: 'b', containerId: 'D' },
        ],
        landmarks: [],
        edges: [
          { id: 'objects', source: { entityId: 'a' }, target: { entityId: 'b' }, directed: true },
        ],
      },
      { gap: 1, padding: 1, minFreeSlots: 0, reserveRatio: 0 },
    );
    const scene = layout.packScene(graph);
    const engine = mount({
      scene,
      routing: true,
      viewMode: 'isometric',
      lod: { maxInstances: 400 },
      worldPack: api.Prisms,
    });
    engine.setReducedMotion(true);
    // Isometric at cellPitchCss = 14 enables Prisms hairline grid (>= 12 CSS px).
    engine.flyTo({ centerU: 0.5, centerV: 3, zoom: (2 * 14) / Math.sqrt(1.25) }, 0);
    (window as unknown as { __priorityScene?: unknown }).__priorityScene = scene;
  });
  await startFrames(page);
  const proof = await page.evaluate((edgeCost) => {
    const { api, engine, step, submissions } = window.runtimeLab;
    const scene = (window as unknown as { __priorityScene: SceneSnapshot }).__priorityScene;
    const noHairline = {
      ...api.Prisms,
      field: { ...api.Prisms.field, hairline: { ...api.Prisms.field.hairline, modes: [] } },
    };
    const pitch = (value: number) =>
      engine.flyTo({ centerU: 0.5, centerV: 3, zoom: (2 * value) / Math.sqrt(1.25) }, 0);
    // Measure exact mandatory FULL instances at pitch = 14 with hairline off.
    engine.setWorldPack(noHairline);
    const mandatoryFull = step();
    // Measure hover cost alone at pitch = 14 with hairline off.
    engine.interaction.setHover('b');
    const withHover = step();
    const hoverCost = withHover.submittedInstances - mandatoryFull.submittedInstances;
    engine.interaction.setHover(null);
    // Re-enable Prisms hairline (grid on at pitch = 14) + debug + hover + edge with ample budget.
    engine.setWorldPack(api.Prisms);
    const withGrid = step();
    engine.setDebug({ footprint: true });
    engine.interaction.setHover('b');
    engine.setEdgeHighlight('objects');
    const ample = step();
    const ampleInstances = submissions.at(-1)!.instances;
    // A footprint adds four debug strokes. The four caps below distinguish
    // edge > hover > grid > debug from the other 23 priority orders.
    const gridCost = withGrid.submittedInstances - mandatoryFull.submittedInstances;
    const capForEdgeOnly = mandatoryFull.submittedInstances + edgeCost;
    const capForEdgeAndHover = capForEdgeOnly + hoverCost;
    const capForEdgeHoverGrid = capForEdgeAndHover + gridCost;
    const debugCost = ampleInstances - capForEdgeHoverGrid;

    // 1. Hover fits alone. The route takes priority and leaves room for debug.
    const capEdgeOverHover = mandatoryFull.submittedInstances + hoverCost;
    engine.setScene(scene, { routing: true, lod: { maxInstances: capEdgeOverHover } });
    step();
    engine.setDebug({ footprint: true });
    engine.interaction.setHover('b');
    engine.setEdgeHighlight('objects');
    const edgeWins = step();
    const edgeWinsInstances = submissions.at(-1)!.instances;

    // 2. The route and hover fit exactly, leaving no room for debug.
    engine.setScene(scene, { routing: true, lod: { maxInstances: capForEdgeAndHover } });
    step();
    engine.setDebug({ footprint: true });
    engine.interaction.setHover('b');
    engine.setEdgeHighlight('objects');
    const edgeAndHoverWin = step();
    const edgeAndHoverInstances = submissions.at(-1)!.instances;

    // 3. Hover displaces the grid after the route, leaving room for debug.
    const capHoverOverGrid = capForEdgeOnly + gridCost;
    engine.setScene(scene, { routing: true, lod: { maxInstances: capHoverOverGrid } });
    step();
    engine.setDebug({ footprint: true });
    engine.interaction.setHover('b');
    engine.setEdgeHighlight('objects');
    const hoverBeatsGrid = step();
    const hoverBeatsGridInstances = submissions.at(-1)!.instances;

    // 4. The route, hover and grid fit exactly. Debug drops out.
    engine.setScene(scene, { routing: true, lod: { maxInstances: capForEdgeHoverGrid } });
    step();
    engine.setDebug({ footprint: true });
    engine.interaction.setHover('b');
    engine.setEdgeHighlight('objects');
    const edgeHoverGridWin = step();
    const edgeHoverGridInstances = submissions.at(-1)!.instances;

    // 5. All higher-priority rows fit. The pointer, plaque and one glyph
    // must fit together in the remaining space, including the grid charge.
    function labelAt(spare: number) {
      engine.setScene(scene, {
        routing: true,
        lod: { maxInstances: ampleInstances + spare },
        labels: [{ id: 'a', kind: 'node', text: 'A', priority: 1 }],
      });
      engine.setDebug({ footprint: true });
      engine.interaction.setHover('b');
      engine.setEdgeHighlight('objects');
      const { labelDraws } = window.runtimeLab.trace;
      const start = labelDraws.length;
      const stats = step();
      return {
        instances: submissions.at(-1)!.instances,
        submitted: stats.submittedInstances,
        labels: labelDraws.slice(start).map((draw) => draw.instances),
      };
    }
    const tight = labelAt(2);
    const fits = labelAt(3);
    engine.setLabelsVisible(false);

    // Budget rejection during an active detailTransition blend (summary -> coarse).
    engine.setReducedMotion(false);
    engine.setDebug({ footprint: false });
    engine.interaction.setHover(null);
    engine.setWorldPack(noHairline);
    engine.setScene(scene, { routing: true, lod: { maxInstances: 400 } });
    pitch(4);
    const coarseBase = step();
    engine.setScene(scene, {
      routing: true,
      lod: { maxInstances: coarseBase.submittedInstances + edgeCost - 1 },
    });
    pitch(2.2);
    engine.setEdgeHighlight('objects');
    step();
    pitch(4);
    step();
    const blendBudget = step(135);
    return {
      mandatoryFull: mandatoryFull.submittedInstances,
      withGrid: withGrid.submittedInstances,
      hoverCost,
      gridCost,
      debugCost,
      ample,
      ampleInstances,
      capForEdgeOnly,
      edgeWins,
      edgeWinsInstances,
      capForEdgeAndHover,
      edgeAndHoverWin,
      edgeAndHoverInstances,
      hoverBeatsGrid,
      hoverBeatsGridInstances,
      capForEdgeHoverGrid,
      edgeHoverGridWin,
      edgeHoverGridInstances,
      tight,
      fits,
      coarseBase: coarseBase.submittedInstances,
      blendBudget,
    };
  }, routeSections);
  expect(proof.withGrid).toBeGreaterThan(proof.mandatoryFull);
  expect(proof.debugCost).toBe(4);
  expect(proof.hoverCost).toBeGreaterThan(routeSections + proof.debugCost);
  expect(proof.gridCost).toBeGreaterThan(proof.hoverCost + proof.debugCost);
  expect(proof.ample.edgeHighlight).toEqual({ edgeId: 'objects', status: 'shown' });
  expect(proof.ampleInstances).toBe(proof.capForEdgeHoverGrid + proof.debugCost);
  expect(proof.edgeWins.edgeHighlight).toEqual({ edgeId: 'objects', status: 'shown' });
  expect(proof.edgeWinsInstances).toBe(proof.capForEdgeOnly + proof.debugCost);
  expect(proof.edgeAndHoverWin.edgeHighlight).toEqual({ edgeId: 'objects', status: 'shown' });
  expect(proof.edgeAndHoverInstances).toBe(proof.capForEdgeAndHover);
  expect(proof.hoverBeatsGrid.edgeHighlight).toEqual({ edgeId: 'objects', status: 'shown' });
  expect(proof.hoverBeatsGridInstances).toBe(proof.capForEdgeAndHover + proof.debugCost);
  expect(proof.edgeHoverGridWin.edgeHighlight).toEqual({ edgeId: 'objects', status: 'shown' });
  expect(proof.edgeHoverGridInstances).toBe(proof.capForEdgeHoverGrid);
  expect(proof.tight).toEqual({
    instances: proof.ampleInstances,
    submitted: proof.ampleInstances,
    labels: [],
  });
  expect(proof.fits).toEqual({
    instances: proof.ampleInstances + 3,
    submitted: proof.ampleInstances + 3,
    labels: [3],
  });
  expect(proof.blendBudget.detailTransition).toMatchObject({
    active: 'b',
    submittedB: proof.coarseBase,
  });
  expect(proof.blendBudget.edgeHighlight).toEqual({ edgeId: 'objects', status: 'budget' });
});

test('handles mixed container direct objects in SUMMARY vs COARSE and validates mount options first', async ({
  page,
}) => {
  await runtimePage(page, { manual: true });
  const mountRejected = await page.evaluate(() => {
    const { api, layout, mount } = window.runtimeLab;
    const graph = layout.layoutGraph(
      {
        containers: [
          { id: 'root', parentId: null },
          { id: 'child', parentId: 'root' },
        ],
        nodes: [
          { id: 'direct', containerId: 'root' },
          { id: 'nested', containerId: 'child' },
        ],
        landmarks: [],
        edges: [
          {
            id: 'mixed',
            source: { entityId: 'direct' },
            target: { entityId: 'nested' },
            directed: true,
          },
        ],
      },
      { gap: 1, padding: 1, minFreeSlots: 0, reserveRatio: 0 },
    );
    // mount() must read options before binding controller/scene; mutating snapshot inside
    // options.routing getter must fail atomically without leaking an engine.
    const badScene = layout.packScene(graph);
    let rejected = false;
    try {
      mount({
        scene: badScene,
        get routing() {
          const buf = badScene.edgeSpans.offsets.buffer;
          structuredClone(buf, { transfer: [buf] });
          return true;
        },
        viewMode: 'plan',
      });
    } catch (error) {
      rejected = error instanceof RangeError;
    }
    const engine = mount({
      scene: layout.packScene(graph),
      routing: true,
      viewMode: 'plan',
      lod: { maxInstances: 100 },
      worldPack: api.Prisms,
    });
    engine.setReducedMotion(true);
    engine.setEdgeHighlight('mixed');
    return rejected;
  });
  await startFrames(page);
  const proof = await page.evaluate(() => {
    const { engine, step } = window.runtimeLab;
    engine.flyTo({ centerU: 3, centerV: 3, zoom: 2.2 }, 0);
    const summary = step();
    engine.flyTo({ centerU: 3, centerV: 3, zoom: 4 }, 0);
    const coarse = step();
    engine.flyTo({ centerU: 3, centerV: 3, zoom: 12 }, 0);
    const full = step();
    return { summary, coarse, full };
  });
  expect(mountRejected).toBe(true);
  expect(proof.summary.detail).toBe('summary');
  expect(proof.summary.visibleInstances).toBe(2);
  expect(proof.summary.edgeHighlight).toEqual({ edgeId: 'mixed', status: 'hidden' });
  expect(proof.coarse.detail).toBe('coarse');
  expect(proof.coarse.edgeHighlight).toEqual({ edgeId: 'mixed', status: 'shown' });
  expect(proof.full.detail).toBe('full');
  expect(proof.full.edgeHighlight).toEqual({ edgeId: 'mixed', status: 'shown' });
});
