import { expect, test } from '@playwright/test';
import {
  connection,
  down,
  draw,
  fork,
  openDiagram,
  segment,
  step,
  top,
} from './diagram-fixture.js';
import { delivery, limits, version } from './pyramid-fixture.js';
import { runtimePage, startFrames } from './runtime-fixture.js';

const accent = [81, 204, 195, 255];
const paths = [
  ['check-one', 'one-join', 'join-end'],
  ['check-two', 'two-join', 'join-end'],
] as const;

test('lights the requested union once, including shared tips and disjoint connections', async ({
  page,
}) => {
  await openDiagram(page);
  const proof = await page.evaluate(([left, right]) => {
    const { engine, step, pixel, trace, submissions } = window.runtimeLab;
    const baseBuffers = new Set(trace.writes.filter((w) => !w.label).map((w) => w.buffer));
    const firstWrite = trace.writes.length;
    function inspect() {
      const stats = step();
      const colors = (...pairs: [number, number][]) => pairs.map(([x, y]) => pixel(x, y));
      return {
        id: stats.frameId,
        rows: stats.submittedInstances,
        actual: submissions.at(-1)!.instances,
        edge: stats.edgeHighlight,
        highlighted: engine.highlightedEdgeId,
        left: colors([224, 180], [224, 300], [221, 222], [227, 222]),
        right: colors(
          [350, 96],
          [410, 96],
          [416, 103],
          [416, 186],
          [416, 300],
          [409, 324],
          [310, 324],
          [413, 222],
          [419, 222],
        ),
        common: colors([224, 348], [221, 366], [227, 366], [224, 444], [221, 462], [227, 462]),
        blank: colors([320, 180], [240, 348], [232, 288]),
      };
    }
    const base = inspect();
    const ids: string[] = [...left];
    engine.setDiagramHighlight(ids);
    ids[0] = 'stale';
    const a = inspect();
    engine.setDiagramHighlight([...left, ...left].reverse());
    const errors = [['check-one', 'missing'], [null], null, Array<string>(1), 'check-one'].map(
      (value) => {
        try {
          engine.setDiagramHighlight(value as string[]);
          return false;
        } catch (error) {
          return error instanceof RangeError;
        }
      },
    );
    const retained = inspect();
    engine.setDebug({ footprint: true, ports: false, origin: false });
    const redrawn = inspect();
    engine.setDiagramHighlight([]);
    engine.setDiagramHighlight(right);
    const b = inspect();
    engine.setDiagramHighlight([...left, ...right]);
    const both = inspect();
    engine.setDiagramHighlight(['check-one', 'join-end']);
    const separate = inspect();
    engine.setDiagramHighlight([]);
    const reset = inspect();
    const writes = trace.writes.slice(firstWrite).filter((w) => baseBuffers.has(w.buffer));
    const labels = trace.labelUploads;
    engine.dispose();
    return {
      base,
      a,
      retained,
      redrawn,
      errors,
      b,
      both,
      separate,
      reset,
      writes,
      labels,
      leaks: trace.createdBuffers - trace.deletedBuffers,
    };
  }, paths);
  const { base, a, retained, errors, b, both, separate, reset } = proof;
  expect(errors).toEqual([true, true, true, true, true]);
  expect(retained).toEqual(a);
  expect(proof.redrawn).toEqual({ ...a, id: a.id + 1 });
  expect([base, a, b, both, separate, reset].map((f) => f.rows)).toEqual([59, 69, 71, 75, 65, 59]);
  for (const frame of [base, a, b, both, separate, reset]) {
    expect(frame.edge).toBeNull();
    expect(frame.highlighted).toBeNull();
    expect(frame.actual).toBe(frame.rows);
    expect(frame.blank).toEqual(base.blank);
  }
  for (const pixels of [a.left, b.right, a.common, b.common, both.left, both.right, both.common]) {
    for (const p of pixels) {
      expect(p).toEqual(accent);
    }
  }
  for (const p of [...base.left, ...base.right, ...base.common]) {
    expect(p).not.toEqual(base.blank[0]);
  }
  expect(a.right).toEqual(base.right);
  expect(b.left).toEqual(base.left);
  expect(separate.left[0]).toEqual(accent);
  expect(separate.left[1]).toEqual(base.left[1]);
  expect(separate.common.slice(0, 3)).toEqual(base.common.slice(0, 3));
  expect(separate.common.slice(3)).toEqual(a.common.slice(3));
  expect(reset).toEqual({ ...base, id: base.id + 6 });
  expect(proof).toMatchObject({ writes: [], labels: 1, leaks: 0 });
});

test('honors a nested clear while reading a path, even from an empty state', async ({ page }) => {
  await openDiagram(page);
  const proof = await page.evaluate(() => {
    const { engine, step, pixel } = window.runtimeLab;
    const base = pixel(224, 180);
    engine.setDiagramHighlight(
      new Proxy(['check-one'], {
        getOwnPropertyDescriptor(array, key) {
          engine.setDiagramHighlight(['check-two']);
          engine.setDiagramHighlight([]);
          return Reflect.getOwnPropertyDescriptor(array, key);
        },
      }),
    );
    const rows = step().submittedInstances;
    return { base, rows, after: pixel(224, 180) };
  });
  expect(proof.rows).toBe(59);
  expect(proof.after).toEqual(proof.base);
});

test('keeps a path request across a pack change but cancels it on reinstallation', async ({
  page,
}) => {
  const diagram = draw(fork());
  await openDiagram(page, diagram);
  const rows = await page.evaluate((diagram) => {
    const { engine, api, step } = window.runtimeLab;
    function request(id: string, change: () => void) {
      engine.setDiagramHighlight(
        new Proxy([id], {
          getOwnPropertyDescriptor(array, key) {
            change();
            return Reflect.getOwnPropertyDescriptor(array, key);
          },
        }),
      );
      return step().submittedInstances;
    }
    return [
      request('check-one', () => engine.setWorldPack(api.Prisms)),
      request('check-two', () => engine.setScene(diagram)),
    ];
  }, diagram);
  expect(rows).toEqual([62, 59]);
});

test('coordinates a path change during upload, replacement and cancellation', async ({ page }) => {
  const diagram = draw(fork());
  await openDiagram(page, diagram);
  const proof = await page.evaluate(
    ({ diagram, paths: [a, b] }) => {
      const lab = window.runtimeLab;
      const { engine, step, pixel, api, trace } = lab;
      const first = step();
      let interrupted = false;
      lab.afterUpload = ({ label, method }) => {
        if (!label && method === 'bufferData') {
          delete lab.afterUpload;
          interrupted = true;
          engine.setDiagramHighlight(b);
        }
      };
      engine.setDiagramHighlight(a);
      const aborted = step();
      const retry = step();
      const right = pixel(416, 180);
      engine.setWorldPack(api.Prisms);
      const pack = step();
      const preserved = pixel(416, 180);
      const bad = structuredClone(diagram);
      Object.assign(bad.steps[0]!, { text: '😃' });
      let rejected = false;
      try {
        engine.setScene(bad);
      } catch (error) {
        rejected = error instanceof RangeError;
      }
      const failed = step();
      engine.setDebug({ footprint: false, ports: true, origin: false });
      const redrawn = step();
      const afterFailure = pixel(416, 180);
      engine.setScene(diagram);
      const clear = step();
      const cleared = pixel(416, 180);
      engine.setScene(null);
      let unavailable = false;
      try {
        engine.setDiagramHighlight([]);
      } catch (error) {
        unavailable = error instanceof RangeError;
      }
      engine.dispose();
      return {
        first,
        aborted,
        retry,
        pack,
        failed,
        redrawn,
        afterFailure,
        clear,
        right,
        preserved,
        cleared,
        rejected,
        unavailable,
        interrupted,
        leaks: trace.createdBuffers - trace.deletedBuffers,
      };
    },
    { diagram, paths },
  );
  expect(proof).toMatchObject({
    interrupted: true,
    rejected: true,
    unavailable: true,
    leaks: 0,
    right: accent,
    preserved: accent,
  });
  expect(proof.aborted.frameId).toBe(proof.first.frameId);
  expect(proof.retry.submittedInstances).toBe(71);
  expect(proof.pack.submittedInstances).toBe(71);
  expect(proof.failed.frameId).toBe(proof.pack.frameId);
  expect(proof.redrawn.frameId).toBe(proof.pack.frameId + 1);
  expect(proof.redrawn.submittedInstances).toBe(71);
  expect(proof.afterFailure).toEqual(accent);
  expect(proof.clear.submittedInstances).toBe(59);
  expect(proof.cleared).not.toEqual(accent);
});

test('draws the supplied detour and its middle across a chunk cut with both steps offscreen', async ({
  page,
}) => {
  const u = 1e6,
    v = -1e6;
  const diagram = draw({
    containerId: 'sheet',
    steps: [step('x', u, v, [down()]), step('y', u, v + 58, [top()])],
    segments: [
      segment('s', u, v + 1, u, v + 3),
      segment('east', u, v + 3, u + 3, v + 3),
      segment('drop', u + 3, v + 3, u + 3, v + 56),
      segment('west', u + 3, v + 56, u, v + 56),
      segment('t', u, v + 56, u, v + 58),
    ],
    connections: [connection('x', 'y', 's', 'east', 'drop', 'west', 't')],
  });
  await openDiagram(page, diagram, u, v + 31.5);
  const result = await page.evaluate(() => {
    const { engine, step, pixel } = window.runtimeLab;
    function inspect() {
      const stats = step();
      return {
        visible: stats.visibleInstances,
        rows: stats.submittedInstances,
        across: [0, 1, 100, 286, 287, 288, 289, 430, 574, 575].map((y) => pixel(464, y)),
        unused: pixel(320, 288),
        field: pixel(325, 288),
      };
    }
    const base = inspect();
    engine.setDiagramHighlight(['x-y']);
    return { base, active: inspect() };
  });
  expect(result.base.visible).toBe(0);
  expect(result.active.rows - result.base.rows).toBe(2);
  expect(result.active.unused).toEqual(result.base.field);
  for (const color of result.base.across) {
    expect(color).not.toEqual(result.base.field);
  }
  for (const color of result.active.across) {
    expect(color).toEqual(accent);
  }
});

for (const dpr of [1, 2]) {
  test.describe('parallel lines at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    test('hides indistinguishable paths together and retains the request down to the threshold', async ({
      page,
    }) => {
      const diagram = draw({
        containerId: 'sheet',
        steps: [
          step('x', 0, 0, [down(), { ...down(), id: 'a', u: 1.75 }]),
          step('y', 0, 5, [top(), { ...top(), id: 'b', u: 1.75 }]),
        ],
        segments: [segment('first', 0, 1, 0, 5), segment('second', 0.25, 1, 0.25, 5)],
        connections: [
          connection('x', 'y', 'first'),
          {
            id: 'other',
            directed: false,
            segments: ['second'],
            source: { entityId: 'x', portId: 'a' },
            target: { entityId: 'y', portId: 'b' },
          },
        ],
      });
      await openDiagram(page, diagram, 0, 3);
      const samples = await page.evaluate(() => {
        const { engine, step, pixel, trace, submissions } = window.runtimeLab;
        engine.setDiagramHighlight(['x-y']);
        engine.interaction.select('x');
        return [3, 15.99, 16, 23.99, 24, 48, 96].map((zoom) => {
          engine.flyTo({ centerU: 0, centerV: 3, zoom }, 0);
          const { submittedInstances, idle } = step();
          return {
            rows: submittedInstances,
            actual: submissions.at(-1)!.instances,
            idle,
            selection: engine.interaction.selection,
            uploads: trace.labelUploads,
            field: pixel(318 - zoom, 288),
            line: pixel(320, 288),
            middle: pixel(320 + zoom / 8, 288),
            other: pixel(320 + zoom / 4, 288),
          };
        });
      });
      expect(samples.map((s) => s.rows)).toEqual([13, 13, 16, 16, 22, 22, 22]);
      for (const [i, sample] of samples.entries()) {
        expect(sample).toMatchObject({
          idle: true,
          selection: ['x'],
          uploads: 1,
          actual: sample.rows,
        });
        if (i < 2) {
          expect(sample.line).toEqual(sample.field);
          expect(sample.other).toEqual(sample.field);
        } else {
          expect(sample.line).toEqual(accent);
          expect(sample.other).not.toEqual(accent);
          expect(sample.other).not.toEqual(sample.field);
          expect(sample.middle).toEqual(sample.field);
        }
      }
    });
  });
}

test('presents only the final request when a hidden sheet regains its size', async ({ page }) => {
  await openDiagram(page);
  const proof = await page.evaluate(async ([left, right]) => {
    const { engine, host, pixel, step, ticks, trace } = window.runtimeLab;
    const before = engine.getStats().frameId;
    host.style.height = '0px';
    await ticks(3);
    const writes = trace.writes.length;
    engine.setDiagramHighlight(left);
    step();
    engine.setDiagramHighlight(right);
    const hidden = step();
    const uploads = trace.writes.length - writes;
    host.style.height = '576px';
    await ticks(3);
    const shown = step();
    return {
      skipped: hidden.frameId - before,
      uploads,
      frames: shown.frameId - before,
      rows: shown.submittedInstances,
      idle: shown.idle,
      left: pixel(224, 180),
      right: pixel(416, 180),
    };
  }, paths);
  expect(proof).toMatchObject({
    skipped: 0,
    uploads: 0,
    frames: 1,
    rows: 71,
    idle: true,
    right: accent,
  });
  expect(proof.left).not.toEqual(accent);
});

test('restores only the latest request or replacement after context loss and returns to idle', async ({
  page,
}) => {
  const diagram = draw(fork());
  await openDiagram(page, diagram);
  for (const action of ['replace-path', 'clear', 'clear-during-upload', 'replace-sheet'] as const) {
    const suspended = await page.evaluate(
      async ({ diagram, paths: [a, b], action }) => {
        const { engine, step, gl, canvas, trace, resetTrace, ticks } = window.runtimeLab;
        engine.setDiagramHighlight(a);
        const last = step();
        const ext = gl.getExtension('WEBGL_lose_context')!;
        const lost = new Promise((done) =>
          canvas.addEventListener('webglcontextlost', done, { once: true }),
        );
        ext.loseContext();
        await lost;
        resetTrace();
        if (action === 'clear-during-upload') {
          window.runtimeLab.afterUpload = () => {
            delete window.runtimeLab.afterUpload;
            engine.setDiagramHighlight([]);
          };
        } else {
          engine.setDiagramHighlight(b);
        }
        if (action === 'replace-sheet') {
          engine.setScene(diagram);
          engine.flyTo({ centerU: 2, centerV: 4.75, zoom: 48 }, 0);
        } else if (action === 'clear') {
          engine.setDiagramHighlight([]);
        }
        await ticks(2);
        const result = {
          id: last.frameId,
          state: engine.getStats().state,
          writes: trace.writes.length,
          requests: trace.requests,
          draws: trace.draws,
        };
        ext.restoreContext();
        return result;
      },
      { diagram, paths, action },
    );
    expect(suspended).toMatchObject({ state: 'lost', writes: 0, requests: 0, draws: 0 });
    await startFrames(page, suspended.id);
    const shown = await page.evaluate(async () => {
      const { engine, trace, step, pixel, ticks } = window.runtimeLab;
      const frame = engine.getStats(),
        requests = trace.requests;
      await ticks(2);
      const after = step(1000);
      return {
        id: frame.frameId,
        idle: after.idle,
        latest: after.frameId,
        state: after.state,
        extra: trace.requests - requests,
        dropped: trace.deletedBuffers,
        rows: after.submittedInstances,
        left: pixel(224, 180),
        right: pixel(416, 180),
      };
    });
    expect(shown).toMatchObject({
      id: suspended.id + 1,
      latest: suspended.id + 1,
      idle: true,
      state: 'ready',
      extra: 0,
      rows: action === 'replace-path' ? 71 : 59,
    });
    if (action === 'clear-during-upload') {
      expect(shown.dropped).toBe(0);
    }
    expect(shown.left).not.toEqual(accent);
    if (action === 'replace-path') {
      expect(shown.right).toEqual(accent);
    } else {
      expect(shown.right).toEqual(shown.left);
    }
  }
});

test('keeps graph, pending source and map routing lifetimes separate from a sheet', async ({
  page,
}) => {
  const { root, cache, bytes } = delivery();
  const diagram = draw(fork());
  await openDiagram(page, diagram);
  const proof = await page.evaluate(
    async ({ diagram, paths, root, cache, bytes, limits, version }) => {
      const { engine, layout, step, ticks, trace } = window.runtimeLab;
      const input = {
        containers: [{ id: 'map', parentId: null }],
        nodes: [
          { id: 'a', containerId: 'map' },
          { id: 'b', containerId: 'map' },
        ],
        landmarks: [],
        edges: [
          { id: 'pair', source: { entityId: 'a' }, target: { entityId: 'b' }, directed: true },
        ],
      };
      const options = { lod: { maxInstances: 32000 } };
      const map = layout.packScene(layout.layoutGraph(input));
      engine.setDiagramHighlight(paths[0]);
      step();
      engine.setScene(map, { routing: true });
      engine.setEdgeHighlight('pair');
      const onMap = step();
      let rejected = false;
      try {
        engine.setDiagramHighlight(paths[0]);
      } catch (error) {
        rejected = error instanceof RangeError;
      }
      engine.setDebug({ footprint: true, ports: true, origin: true });
      engine.setScene(diagram);
      const offMap = engine.highlightedEdgeId;
      engine.flyTo({ centerU: 2, centerV: 4.75, zoom: 48 }, 0);
      const first = step();
      engine.setDiagramHighlight(paths[0]);
      step();
      engine.setGraph({ input, version }, options);
      engine.setScene(diagram);
      await ticks(2);
      engine.flyTo({ centerU: 2, centerV: 4.75, zoom: 48 }, 0);
      const second = step();
      engine.setDiagramHighlight(paths[1]);
      step();
      let finish!: (value: ArrayBuffer) => void;
      let cancelled = false;
      engine.setScene(
        {
          ...{ kind: 'pyramid' },
          limits,
          cache,
          source: {
            root,
            locate: () => Promise.resolve(null),
            loadEntityEdges: () => Promise.reject(new Error('Unexpected request')),
            loadPart(_ref, signal) {
              signal.addEventListener('abort', () => {
                cancelled = true;
              });
              return new Promise<ArrayBuffer>((resolve) => {
                finish = resolve;
              });
            },
          },
        },
        options,
      );
      await ticks(1);
      const loading = engine.getStats().pyramid?.state;
      const invalid = structuredClone(diagram);
      Object.assign(invalid.steps[0]!, { text: '' });
      try {
        engine.setScene(invalid);
      } catch {
        /* still loading */
      }
      const before = cancelled;
      engine.setScene(diagram);
      finish(Uint8Array.from(bytes).buffer);
      await ticks(2);
      engine.flyTo({ centerU: 2, centerV: 4.75, zoom: 48 }, 0);
      const third = step();
      engine.setDiagramHighlight(paths[1]);
      const current = step();
      engine.dispose();
      return {
        map: onMap.edgeHighlight?.edgeId,
        rejected,
        offMap,
        loading,
        before,
        cancelled,
        rows: [first, second, third, current].map((s) => s.submittedInstances),
        idle: current.idle,
        pyramid: current.pyramid,
        leaks: trace.createdBuffers - trace.deletedBuffers,
      };
    },
    { diagram, paths, root, cache, bytes, limits, version },
  );
  expect(proof).toEqual({
    map: 'pair',
    rejected: true,
    offMap: null,
    loading: 'loading',
    before: false,
    cancelled: true,
    rows: [59, 59, 59, 71],
    idle: true,
    pyramid: null,
    leaks: 0,
  });
});

test('culls distant cells without clipping the end of a long exit label', async ({ page }) => {
  const shape = (text: string) =>
    draw({
      containerId: 'sheet',
      steps: [
        step('a', 1.5, 0, [{ id: 'down', u: 3, v: 0.5, side: 'uMax', z: 0 }]),
        step('b', 477.5, 0, [{ id: 'in', u: 0, v: 0.5, side: 'uMin', z: 0 }]),
        step('c', 477.5, 478),
      ],
      segments: [segment('s', 3, 0.5, 476, 0.5)],
      connections: [{ ...connection('a', 'b', 's'), exit: { text, u: 239, v: 2 } }],
    });
  await openDiagram(page, shape('W'), 239, 239);
  const proof = await page.evaluate(
    (long) => {
      const { engine, step, trace, resetTrace, area, pixel } = window.runtimeLab;
      function rows() {
        engine.setDiagramHighlight(['a-b']);
        return [16, 24, 48].map((zoom) => {
          engine.flyTo({ centerU: 239, centerV: 239, zoom }, 0);
          return step().submittedInstances;
        });
      }
      const short = rows();
      engine.setScene(long);
      const wide = rows();
      resetTrace();
      engine.flyTo({ centerU: 125, centerV: 2, zoom: 48 }, 0);
      step();
      const field = pixel(320, 258);
      const visible = area(0, 278, 640, 20).some((v, i) => v !== field[i % 4]);
      return { short, wide, visible, glyphs: trace.labelDraws.at(-1)?.instances };
    },
    shape('W'.repeat(800)),
  );
  expect(proof.wide).toEqual(proof.short);
  // Count the partially visible quads on both sides of the viewport.
  expect(proof).toMatchObject({ visible: true, glyphs: 44 });
});

test('keeps visible exit glyphs across a distant cell boundary', async ({ page }) => {
  await openDiagram(page);
  const sheets = [1e6, 2 ** 52 + 64, -(2 ** 52) - 64].map((x) => ({
    x,
    diagram: draw({
      containerId: 'sheet',
      steps: [
        {
          ...step('a', 0, 0, [{ id: 'down', side: 'uMax', u: 1, v: 0.5, z: 0 }]),
          u: x - 15,
          footprint: [1, 1],
        },
        {
          ...step('b', 0, 0, [{ id: 'in', side: 'uMin', u: 0, v: 0.5, z: 0 }]),
          u: x + 5,
          footprint: [2.5, 1],
        },
      ],
      segments: [segment('go', x - 14, 0.5, x + 5, 0.5)],
      connections: [{ ...connection('a', 'b', 'go'), exit: { u: x, v: 2, text: 'if true' } }],
    }),
  }));
  const counts = await page.evaluate((sheets) => {
    const { engine, step, area } = window.runtimeLab;
    return sheets.map(({ x, diagram }) => {
      engine.setScene(diagram);
      engine.flyTo({ centerU: x - 7, centerV: 2, zoom: 48 }, 0);
      step();
      const colors = area(628, 272, 12, 32);
      return colors.filter((v, i) => i % 4 === 0 && Math.abs(v - colors[0]!) > 12).length;
    });
  }, sheets);
  expect(counts[0]).toBeGreaterThan(0);
  expect(counts).toEqual([counts[0], counts[0], counts[0]]);
});

function sharedTail(end: number) {
  const source = (id: string, v: number) =>
    step(id, 1.5, v, [{ id: 'down', u: 3, v: 0.5, side: 'uMax', z: 0 }]);
  return draw({
    containerId: 'sheet',
    steps: [
      source('a', 0),
      source('b', 4),
      step('c', end + 1.5, 2, [{ id: 'in', u: 0, v: 0.5, side: 'uMin', z: 0 }]),
    ],
    segments: [
      segment('a', 3, 0.5, 4, 0.5),
      segment('down', 4, 0.5, 4, 2.5),
      segment('b', 3, 4.5, 4, 4.5),
      segment('up', 4, 4.5, 4, 2.5),
      segment('tail', 4, 2.5, end, 2.5),
    ],
    connections: [
      connection('a', 'c', 'a', 'down', 'tail'),
      connection('b', 'c', 'b', 'up', 'tail'),
    ],
  });
}

test('keeps one camera for path allocation and drawing across nested changes', async ({ page }) => {
  const end = 155;
  await openDiagram(page, sharedTail(end), end, 2.5);
  const proof = await page.evaluate((centerU) => {
    const { engine, step, gl, pixel } = window.runtimeLab;
    const move = (zoom: number) => engine.flyTo({ centerU, centerV: 2.5, zoom }, 0);
    function branch(id: string) {
      engine.setDiagramHighlight([id]);
      const rows = step().submittedInstances;
      return { rows, wing: pixel(314, 291) };
    }
    const before = branch('a-c');
    const release = gl.deleteBuffer.bind(gl);
    let moves = 0;
    gl.deleteBuffer = (buffer) => {
      gl.deleteBuffer = release;
      release(buffer);
      move(16);
      window.runtimeLab.afterUpload = () => {
        delete window.runtimeLab.afterUpload;
        moves++;
        move(48);
      };
    };
    const uploaded = branch('b-c');
    const viewport = gl.viewport.bind(gl);
    const clear = gl.clear.bind(gl);
    gl.viewport = (...args) => {
      gl.viewport = viewport;
      viewport(...args);
      move(2);
      gl.clear = (mask) => {
        gl.clear = clear;
        clear(mask);
        moves++;
        move(48);
      };
    };
    const drawn = branch('a-c');
    return { before, uploaded, drawn, moves };
  }, end);
  expect(proof.moves).toBe(2);
  expect(proof.before.wing).toEqual(accent);
  expect(proof.uploaded).toEqual(proof.before);
  expect(proof.drawn).toEqual(proof.before);
});

test('picks the pending hover in the camera used for the frame', async ({ page }) => {
  await openDiagram(page, sharedTail(155), 1.5, 0.5);
  await page.mouse.move(320, 288);
  const proof = await page.evaluate(() => {
    const { engine, gl, step } = window.runtimeLab;
    engine.setDiagramHighlight(['a-c']);
    step();
    const before = engine.interaction.hoveredId;
    const check = gl.isContextLost.bind(gl);
    let calls = 0;
    gl.isContextLost = () => {
      const lost = check();
      calls++;
      // Move after culling and return before the prepared view is validated.
      if (calls === 2 || calls === 3) {
        engine.flyTo({ centerU: 1.5, centerV: calls === 2 ? 4.5 : 0.5, zoom: 48 }, 0);
        if (calls === 3) {
          gl.isContextLost = check;
        }
      }
      return lost;
    };
    engine.setDiagramHighlight(['b-c']);
    step();
    const after = engine.interaction.hoveredId;
    step();
    return { before, after, calls, idle: engine.interaction.hoveredId };
  });
  expect(proof).toEqual({ before: 'a', after: 'a', calls: 3, idle: 'a' });
});

test('uploads the shared path only where the camera visits it', async ({ page }) => {
  const end = 15995;
  await openDiagram(page, sharedTail(end), -100, 2.5);
  const proof = await page.evaluate((end) => {
    const { engine, step, pixel, trace, resetTrace } = window.runtimeLab;
    function inspect(centerU: number, id?: string) {
      resetTrace();
      if (id) {
        engine.setDiagramHighlight([id]);
      }
      engine.flyTo({ centerU, centerV: 2.5, zoom: 48 }, 0);
      step();
      return {
        writes: trace.writes.filter((w) => !w.label).length,
        line: pixel(320, 288),
        wing: pixel(314, 291),
      };
    }
    const hidden = inspect(-100, 'a-c');
    const middle = inspect(8000);
    const changed = inspect(8000, 'b-c');
    const tip = inspect(end);
    const back = inspect(8000);
    const before = engine.getStats().frameId;
    let interrupted = false;
    window.runtimeLab.afterUpload = ({ label, method }) => {
      if (!label && method === 'bufferData') {
        delete window.runtimeLab.afterUpload;
        interrupted = true;
        engine.flyTo({ centerU: 8000, centerV: 2.5, zoom: 48 }, 0);
      }
    };
    engine.flyTo({ centerU: 4, centerV: 2.5, zoom: 48 }, 0);
    engine.setDiagramHighlight(['a-c']);
    const aborted = step().frameId;
    const retry = step();
    const line = pixel(320, 288);

    // All three cells must be prepared from the same camera, even if it
    // moves away and back between uploads within a single frame.
    const center = { centerU: 56, centerV: 2.5, zoom: 24 };
    engine.flyTo(center, 0);
    const full = step().submittedInstances;
    let writes = 0;
    window.runtimeLab.afterUpload = ({ label, method }) => {
      if (!label && method === 'bufferData') {
        writes++;
        if (writes === 1) {
          engine.flyTo({ ...center, centerU: 88 }, 0);
        } else if (writes === 2) {
          delete window.runtimeLab.afterUpload;
          engine.flyTo(center, 0);
        }
      }
    };
    engine.setDiagramHighlight(['b-c']);
    const first = step().submittedInstances;
    const middlePixel = pixel(320, 288);
    return {
      hidden,
      middle,
      changed,
      tip,
      back,
      interrupted,
      before,
      aborted,
      retry,
      line,
      full,
      first,
      writes,
      middlePixel,
    };
  }, end);
  expect(proof.hidden.writes).toBe(0);
  for (const view of [proof.middle, proof.changed, proof.back]) {
    expect(view.line).toEqual(accent);
    expect(view.writes).toBeLessThanOrEqual(2);
  }
  expect(proof.tip.wing).toEqual(accent);
  expect(proof.tip.writes).toBeLessThanOrEqual(2);
  expect(proof.back.writes).toBe(0);
  expect(proof.interrupted).toBe(true);
  expect(proof.aborted).toBe(proof.before);
  expect(proof.retry).toMatchObject({ idle: true, submittedInstances: 6 });
  expect(proof.line).toEqual(accent);
  expect(proof.writes).toBe(2);
  expect(proof.first).toBe(proof.full);
  expect(proof.middlePixel).toEqual(accent);
});

test('keeps the focus dashes visible far along a diamond side', async ({ page }) => {
  const shape = draw({
    containerId: 'sheet',
    steps: [{ ...step('a', 1.5, 0), shape: 'diamond', footprint: [65536, 2] }],
    segments: [],
    connections: [],
  });
  await openDiagram(page, shape);
  const proof = await page.evaluate(() => {
    const { engine, step, pixel } = window.runtimeLab;
    const look = (dx: number) => {
      engine.flyTo(
        { centerU: 57344 + dx / 4096, centerV: 0.75 + dx / 4096 / 32768, zoom: 4096 },
        0,
      );
      step();
      return Array.from({ length: 60 }, (_, i) => pixel(290 + i, 288)[0]!);
    };
    const base = look(0);
    engine.interaction.setFocus('a');
    return { base, focused: [look(0), look(6)] };
  });
  // This view is three quarters along the side. The fractional part of
  // its length puts a faint antialiased edge in the preceding pixel.
  const phase = Math.hypot(32768, 1) * 4096 * 0.75;
  const expected = proof.base.map((_, i) => (phase + i - 29.5) % 6 < 4);
  for (const row of proof.focused) {
    const mask = row.map((r, i) => Math.abs(r - accent[0]!) < Math.abs(r - proof.base[i]!));
    expect(mask).toEqual(expected);
    expect(mask.filter(Boolean)).toHaveLength(40);
    expect(mask.slice(6)).toEqual(mask.slice(0, -6));
    expect(row[5]).not.toBe(proof.base[5]);
  }
});

test('keeps a wide step visible without drawing remote strokes from its cell', async ({ page }) => {
  const plan = fork();
  const wide = { ...step('wide', 1.5, 12), footprint: [10000, 1] as const };
  await openDiagram(page, draw({ ...plan, steps: [...plan.steps, wide] }), 5000, 12.5);
  const proof = await page.evaluate((path) => {
    const { engine, step, trace, resetTrace, pixel } = window.runtimeLab;
    const base = step();
    resetTrace();
    engine.setDiagramHighlight(path);
    const remote = step().submittedInstances;
    const writes = trace.writes.filter((w) => !w.label).length;
    engine.flyTo({ centerU: 2, centerV: 4.75, zoom: 48 }, 0);
    step();
    const line = pixel(224, 180);
    engine.flyTo({ centerU: 5000, centerV: 12.5, zoom: 48 }, 0);
    const back = step().submittedInstances;
    engine.flyTo({ centerU: 5000, centerV: 1, zoom: 48 }, 0);
    const blank = step();
    resetTrace();
    engine.interaction.setHover('sheet');
    const hovered = step().submittedInstances;
    const hoverWrites = trace.writes.length;
    const visit = (centerU: number) => {
      engine.flyTo({ centerU, centerV: 12.5, zoom: 48 }, 0);
      return step().submittedInstances;
    };
    const fresh = visit(5000);
    visit(2);
    return {
      base,
      remote,
      writes,
      line,
      back,
      blank,
      hovered,
      hoverWrites,
      fresh,
      cached: visit(5000),
    };
  }, paths[0]);
  // Three ground cells, six four-sided outlines in the owner cell and four glyphs.
  expect(proof.base).toMatchObject({ visibleInstances: 1, submittedInstances: 31 });
  expect(proof.writes).toBe(0);
  expect(proof.remote).toBe(proof.base.submittedInstances);
  expect(proof.line).toEqual(accent);
  expect(proof.back).toBe(proof.base.submittedInstances);
  expect(proof.blank).toMatchObject({ visibleInstances: 0, submittedInstances: 2 });
  expect(proof.hovered).toBe(6);
  expect(proof.hoverWrites).toBe(2);
  expect(proof.cached).toBe(proof.fresh);
});

test('uploads only visible sections of a highlighted sheet boundary', async ({ page }) => {
  await openDiagram(
    page,
    draw({
      containerId: 'sheet',
      steps: [step('a', 1.5, 0), step('b', 15996.5, 0)],
      segments: [],
      connections: [],
    }),
    7999.5,
    0.5,
  );
  const proof = await page.evaluate(() => {
    const { engine, step, trace, pixel, resetTrace } = window.runtimeLab;
    const { interaction } = engine;
    function inspect() {
      const stats = step();
      const writes = trace.writes.length;
      resetTrace();
      return { rows: stats.submittedInstances, writes, top: pixel(320, 240) };
    }
    const base = inspect();
    interaction.setHover('sheet');
    const on = inspect();
    engine.flyTo({ centerU: 8031.5, centerV: 0.5, zoom: 48 }, 0);
    const moved = inspect();
    interaction.setHover(null);
    const off = inspect();
    interaction.setHover('sheet');
    const again = inspect();
    return { base, on, moved, off, again };
  });
  const { base, on, moved, off, again } = proof;
  expect(base.rows).toBe(2);
  for (const view of [on, moved, again]) {
    expect(view.rows).toBe(6);
    expect(view.top).toEqual(accent);
    expect(view.writes).toBeLessThanOrEqual(2);
  }
  expect(off.top).toEqual(base.top);
  expect(off.rows).toBe(base.rows);
});

test('draws the full row allowance with every contour selected and map debug enabled', async ({
  page,
}) => {
  const ports = Array.from({ length: 512 }, (_, i) => ({ ...top(), id: String(i), u: i / 10 }));
  // A 4 by 4 field, 16 perimeter sections, 48 pairs of outlines and 31,584 glyphs.
  const diagram = draw({
    containerId: 'sheet',
    steps: Array.from({ length: 48 }, (_, i) => ({
      ...step(String(i), 0, 1.25 * i, i === 0 ? ports : []),
      u: 0,
      text: 'i'.repeat(658),
      footprint: [62, 1],
    })),
    segments: [],
    connections: [],
  });
  await runtimePage(page, { manual: true });
  await page.evaluate((diagram) => {
    const { host, mount, layout, scene } = window.runtimeLab;
    host.style.width = '1536px';
    host.style.height = '1536px';
    const engine = mount({ scene: layout.packScene(scene()) });
    engine.setDebug({ footprint: true, ports: true, origin: true });
    engine.setScene(diagram);
    engine.flyTo({ centerU: 31, centerV: 30, zoom: 24 }, 0);
    engine.interaction.select('sheet');
    for (const { id } of diagram.steps) {
      engine.interaction.select(id, 'add');
    }
  }, diagram);
  await startFrames(page);
  const proof = await page.evaluate(() => {
    const { engine, step, submissions, area, trace, layout, scene } = window.runtimeLab;
    const before = engine.getStats();
    const actual = submissions.at(-1)!.instances;
    const glyphs = trace.labelDraws.at(-1)!.instances;
    const crop = area(24, 288, 64, 100);
    engine.setDebug({ footprint: false, ports: false, origin: false });
    const off = step();
    const same = area(24, 288, 64, 100).every((v, i) => v === crop[i]);
    engine.setDebug({ footprint: true, ports: true, origin: true });
    const on = step();
    engine.setScene(layout.packScene(scene()));
    engine.interaction.select('test-0');
    const map = step().submittedInstances;
    engine.setDebug({ footprint: false, ports: false, origin: false });
    const plain = step().submittedInstances;
    engine.dispose();
    return {
      actual,
      glyphs,
      same,
      rows: [before, off, on].map((s) => s.submittedInstances),
      map,
      plain,
    };
  });
  expect(proof).toMatchObject({
    actual: 32000,
    rows: [32000, 32000, 32000],
    glyphs: 31584,
    same: true,
  });
  expect(proof.map).toBeGreaterThan(proof.plain);
});
