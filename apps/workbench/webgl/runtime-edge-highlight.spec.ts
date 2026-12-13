import { expect, test, type Page } from '@playwright/test';
import type { ViewMode } from 'strategl';
import { runtimePage, startFrames } from './runtime-fixture.js';

const accent = [255, 0, 255, 255];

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
      const scene = layout.packScene(routing.scene);
      const base = api.Prisms;
      const engine = mount({
        scene,
        routing,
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
      // The common vertical leg passes through (0.5, 3) on the way to (0.5, 4.5).
      function pose(pitch: number, centerU = 0.5, centerV = 3) {
        const zoom = viewMode === 'plan' ? pitch : (2 * pitch) / Math.sqrt(1.25);
        engine.flyTo({ centerU, centerV, zoom }, 0);
      }
      function sample(ms = 0) {
        const stats = step(ms);
        return { ...stats, actual: submissions.at(-1)!.instances, center: pixel(320, 210) };
      }
      pose(4);
      return { routing, scene, pose, sample };
    },
    { viewMode, adaptive },
  );
  await startFrames(page);
  return fixture;
}

for (const mode of ['plan', 'isometric'] as const) {
  test(
    'ignores conservative culling margins when revealing a container in ' + mode,
    async ({ page }) => {
      const fixture = await openEdges(page, mode);
      const frames = await fixture.evaluate(({ scene, routing, sample }, mode) => {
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
          engine.setScene(expanded, lod ? { routing, lod } : { routing });
          engine.flyTo(
            mode === 'plan'
              ? { centerU: 2.5, centerV: 1.75, zoom: 160 }
              : { centerU: 0, centerV: 0, zoom: 320 },
            0,
          );
          const off = sample();
          engine.highlightEdge('wrappers');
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
        const snapshot = layout.packScene(routing.scene);
        const b = snapshot.nodes[1]!;
        const { attributes } = b;
        let armed = false;
        Object.defineProperty(b, 'attributes', {
          get() {
            if (armed) {
              armed = false;
              engine.highlightEdge(next);
            }
            return attributes;
          },
        });
        engine.setScene(snapshot, { routing, lod: { maxInstances: 100 } });
        engine.highlightEdge('objects');
        const before = sample();
        const count = submissions.length;
        engine.interaction.setHover('b');
        armed = true;
        const skipped = sample();
        const draws = submissions.length - count;
        const after = sample();
        return { next, before, skipped, draws, after };
      });
    });
    for (const { next, before, skipped, draws, after } of result) {
      expect(draws).toBe(0);
      expect(skipped.frameId).toBe(before.frameId);
      expect(skipped.edgeHighlight).toEqual({ edgeId: 'objects', status: 'shown' });
      expect(after.frameId).toBe(before.frameId + 1);
      expect(after.edgeHighlight).toEqual(next ? { edgeId: next, status: 'shown' } : null);
      expect(after.submittedInstances).toBe(after.actual);
      expect(after.idle).toBe(true);
    }
  });

  test('admits one route on the active side of a reversible blend in ' + mode, async ({ page }) => {
    const fixture = await openEdges(page, mode);
    const { off, on } = await fixture.evaluate(({ pose, sample }) => {
      const { engine } = window.runtimeLab;
      function run(id: string | null) {
        engine.highlightEdge(id);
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
        for (const pitch of [4, 12, 4]) {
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
    ]);
    expect(on.slice(-4, -1).map((f) => f.detail)).toEqual(['full', 'coarse', 'coarse']);
    for (const [i, frame] of on.entries()) {
      const control = off[i]!;
      const shown = control.detail !== 'summary';
      // Each endpoint has four legs to the left passage, plus one shared leg.
      const cost = shown ? 9 : 0;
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
      const proof = await fixture.evaluate(({ scene, routing, sample }) => {
        const { engine } = window.runtimeLab;
        const { interaction } = engine;
        interaction.select('root');
        interaction.setFocus('root');
        const base = sample();
        engine.highlightEdge('objects');
        const shown = sample();
        function install(maxInstances: number) {
          engine.setScene(scene, { routing, lod: { maxInstances } });
          engine.highlightEdge('objects');
          return sample();
        }
        const exact = install(shown.actual);
        interaction.setHover('b');
        const hover = sample();
        interaction.setHover(null);
        const short = install(shown.actual - 1);
        const focus = interaction.focusedId;
        const selection = interaction.selection;
        interaction.clearSelection();
        const focused = sample();
        interaction.setFocus(null);
        const recovered = sample();
        const empty = install(1);
        engine.highlightEdge('blocked');
        const blocked = sample();
        return {
          base,
          shown,
          exact,
          hover,
          short,
          selection,
          focus,
          focused,
          recovered,
          empty,
          blocked,
        };
      });
      const mandatory = proof.base.actual;
      expect(proof.selection).toEqual(['root']);
      expect(proof.focus).toBe('root');
      for (const frame of [proof.shown, proof.exact, proof.hover, proof.recovered]) {
        const rows = mandatory + 9 - (frame === proof.recovered ? 4 : 0);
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
    pose(2.2);
    engine.highlightEdge('leaves');
    const closed = sample();
    engine.highlightEdge('wrappers');
    const open = sample();
    engine.highlightEdge('leaves');
    pose(4);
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
        engine.highlightEdge('objects');
        const hidden = sample();
        pose(24, 2.5, 1.75);
        const both = sample();
        pose(160, 2.5, 1.75);
        const away = sample();
        engine.highlightEdge('leaves');
        pose(24);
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
    engine.highlightEdge('objects');
    engine.highlightEdge('leaves');
    engine.highlightEdge(null);
    const cancelled = sample();
    engine.highlightEdge('objects');
    const pending = engine.getStats();
    const shown = sample();
    const requests = trace.requests;
    engine.highlightEdge('objects');
    const duplicate = sample(180);
    const scheduled = trace.requests - requests;
    const shifted = layout.layoutGraph(routing.scene, {
      origin: { u: 16, v: 0 },
      gap: 1,
      padding: 1,
      minFreeSlots: 0,
      reserveRatio: 0,
    });
    const next = layout.packScene(shifted.scene);
    const unknown = rejected(() => engine.highlightEdge('missing'));
    const invalid = rejected(() => engine.highlightEdge(42 as unknown as string));
    const mismatch = rejected(() => engine.setScene(next, { routing }));
    engine.patchAttribute('a', 'metric', 1);
    engine.setTheme('light');
    const edited = sample();
    engine.setViewMode('isometric');
    const projected = sample();
    engine.setWorldPack(api.Prisms);
    const repacked = sample();
    engine.setScene(scene);
    const removed = sample();
    const unavailable = rejected(() => engine.highlightEdge('objects'));
    engine.highlightEdge(null);
    engine.setScene(scene, { routing });
    engine.highlightEdge('objects');
    const restored = sample();
    engine.setScene(next, { routing: shifted });
    const replaced = sample();
    engine.highlightEdge('objects');
    const moved = sample();
    const p = engine.project(16.5, 3, 0, { x: 0, y: 0 });
    return {
      off,
      cancelled,
      pending,
      shown,
      duplicate,
      scheduled,
      unknown,
      invalid,
      mismatch,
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
    scheduled: 0,
    unknown: true,
    invalid: true,
    mismatch: true,
    unavailable: true,
    cancelled: { edgeHighlight: null, center: proof.off.center, actual: proof.off.actual },
    pending: { edgeHighlight: null, frameId: proof.cancelled.frameId },
    shown: { center: accent, actual: proof.off.actual + 9 },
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
      const result = await fixture.evaluate(({ scene, routing, pose, sample }, adaptive) => {
        const { engine, layout } = window.runtimeLab;
        const options = adaptive ? { lod: { maxInstances: 100 } } : {};
        let reads = 0;
        let armed = false;
        const first = routing.scene.edges[0]!;
        const guarded = {
          ...first,
          get source() {
            if (armed) {
              throw new Error('Read an external edge after scene installation');
            }
            return first.source;
          },
        };
        engine.setScene(scene, {
          ...options,
          routing: {
            ...routing,
            get scene() {
              if (++reads > 1) {
                throw new Error('Reopened the layout');
              }
              return { ...routing.scene, edges: [guarded, ...routing.scene.edges.slice(1)] };
            },
          },
        });
        armed = true;
        engine.interaction.select('b');
        engine.highlightEdge('objects');
        const shown = sample();
        const next = layout.packScene(routing.scene);
        let rejected = false;
        try {
          engine.setScene(next, {
            ...options,
            routing: {
              ...routing,
              get leaves() {
                const buffer = next.edgeSpans.offsets.buffer;
                structuredClone(buffer, { transfer: [buffer] });
                return routing.leaves;
              },
            },
          });
        } catch (error) {
          rejected = error instanceof RangeError;
        }
        engine.patchAttribute('a', 'metric', 1);
        pose(5);
        return {
          reads,
          rejected,
          shown,
          moved: sample(),
          selection: engine.interaction.selection,
          active: scene.nodes[0]!.attributes['metric'],
          candidate: next.nodes[0]!.attributes['metric'] ?? null,
        };
      }, adaptive);
      const on = { center: accent, edgeHighlight: { edgeId: 'objects', status: 'shown' } };
      expect(result).toMatchObject({
        reads: 1,
        rejected: true,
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
    const snapshot = layout.packScene(routing.scene);
    for (const { ground } of snapshot.chunks) {
      Object.defineProperty(ground.fragmentIndex, Symbol.iterator, { value: () => [].values() });
      Object.defineProperty(ground.fragmentIndex, 'length', { value: 0 });
    }
    return [undefined, { maxInstances: 100 }].map((lod) => {
      const options = lod ? { routing, lod } : { routing };
      engine.setScene(scene, options);
      engine.highlightEdge('leaves');
      const control = sample();
      engine.setScene(snapshot, options);
      engine.highlightEdge('leaves');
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
    const snapshot = layout.packScene(routing.scene);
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
    engine.setScene(snapshot, { routing });
    pose(4);
    const installed = sample();
    active = true;
    engine.highlightEdge('leaves');
    const on = sample();
    engine.panBy(1, 0);
    const moved = sample();
    active = false;
    engine.setScene(scene, { routing });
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
    engine.setScene(layout.packScene(routing.scene), { routing });
    engine.flyTo({ centerU: 1.5, centerV: 0.5, zoom: 60 }, 0);
    engine.interaction.select('b');
    const off = sample();
    engine.highlightEdge('ok');
    const shown = sample();
    engine.highlightEdge('loop');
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
  const loss = await fixture.evaluate(async ({ sample }) => {
    const { engine, canvas, gl, ticks, frames, trace, resetTrace } = window.runtimeLab;
    engine.highlightEdge('objects');
    const shown = sample();
    const ext = gl.getExtension('WEBGL_lose_context')!;
    const lost = new Promise((done) =>
      canvas.addEventListener('webglcontextlost', done, { once: true }),
    );
    const clear = gl.clear.bind(gl);
    gl.clear = () => {
      gl.clear = clear;
      ext.loseContext();
    };
    engine.highlightEdge('blocked');
    sample();
    await lost;
    resetTrace();
    engine.highlightEdge('leaves');
    await ticks(2);
    const result = {
      shown,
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
    shown: { edgeHighlight: { edgeId: 'objects', status: 'shown' } },
    stats: { state: 'lost', frameId: loss.shown.frameId, edgeHighlight: loss.shown.edgeHighlight },
    callbacks: loss.shown.frameId,
    writes: 0,
    draws: 0,
    requests: 0,
  });
  await startFrames(page, loss.shown.frameId);
  const restored = await fixture.evaluate(({ sample }) => sample());
  expect(restored).toMatchObject({
    state: 'ready',
    frameId: loss.shown.frameId + 1,
    center: accent,
    edgeHighlight: { edgeId: 'leaves', status: 'shown' },
    idle: true,
    actual: loss.shown.actual - 4,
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
        engine.highlightEdge(id);
        sample();
      }
      cycles.push(live());
    }
    engine.highlightEdge('objects');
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
    step(180);
    let rejected = false;
    try {
      engine.highlightEdge(null);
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
