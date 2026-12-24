import { expect, test } from '@playwright/test';
import { mountRenderer } from './renderer-fixture.js';

test('draws all ground before ordered strokes across chunk boundaries', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    lab.resize(100, 100);
    const span = [[2, 16, 0, 14, 16, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]];
    const line = lab.line(span, 8, [1, 0, 0, 1]);
    lab.backend.setChunk('first', {
      ...lab.chunk(),
      ground: [{ rectangles: new Float32Array([0, 0, 8, 32]), color: [0, 0, 1, 1] }],
      polylines: line.polylines,
    });
    lab.backend.setChunk('second', {
      ...lab.chunk([], 8, 0),
      ground: [{ rectangles: new Float32Array([0, 0, 8, 32]), color: [0, 1, 0, 1] }],
      polylines: [{ ...lab.anchoredLine(span, 8, 0, 2).polylines[0]!, color: 'hairline' }],
    });
    const camera = lab.camera('plan', 8, 8, 16);
    return [
      ['first', 'second'],
      ['second', 'first'],
    ].map((ids) => {
      lab.backend.draw(lab.frame(camera, ids));
      return [
        lab.pixel(50, 48),
        lab.pixel(50, 52),
        lab.pixel(25, 30),
        lab.pixel(75, 30),
        lab.pixel(50, 50),
      ];
    });
  });
  const expected = [
    [255, 0, 0, 255],
    [255, 0, 0, 255],
    [0, 0, 255, 255],
    [0, 255, 0, 255],
  ];
  // A standalone backend uses hairline as a color, preserving stroke order.
  expect(proof).toEqual([
    [...expected, [255, 255, 255, 255]],
    [...expected, [255, 0, 0, 255]],
  ]);
});

for (const mode of ['plan', 'isometric'] as const) {
  test(`keeps CSS line widths, shared bevels and dash phase in ${mode} at DPR 1 and 2`, async ({
    page,
  }) => {
    await mountRenderer(page);
    const samples = await page.evaluate(async (mode) => {
      const lab = window.renderLab;
      const { backend } = lab;
      await lab.ready;
      const results = [];
      for (const dpr of [1, 2]) {
        lab.resize(128, 128, dpr);
        const camera = lab.camera(mode, mode === 'plan' ? 15.5 : 31, -0.015625, 0.015625);
        const project = (u: number, v: number) => camera.project(u, v, 0, { x: 0, y: 0 });
        const at = (x: number, y: number) =>
          lab.pixel(Math.floor(x * dpr), Math.floor(y * dpr))[0]!;
        const from = project(-2, 0),
          to = project(0, 0);
        const length = Math.hypot(to.x - from.x, to.y - from.y);
        const dx = (to.x - from.x) / length,
          dy = (to.y - from.y) / length;
        const profile = (t: number, across: number) =>
          at(from.x + t * dx - across * dy, from.y + t * dy + across * dx);
        const frame = lab.frame(camera, ['whole']);
        const hair = lab.line([[-2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]], 0.2);
        backend.setChunk('whole', { ...lab.chunk(), polylines: hair.polylines });
        backend.draw(frame);
        const hairline = [profile(14, 0), profile(14, 1.8)];
        backend.setChunk('whole', {
          ...lab.chunk(),
          geometryRevision: 1,
          polylines: [
            {
              ...hair.polylines[0]!,
              width: 8.25,
            },
          ],
        });
        backend.draw(frame);
        const wide = [profile(14, 0), profile(14, 3.25), profile(14, 5.5)];
        const antialias = Array.from({ length: 19 }, (_, i) => profile(14, 3 + i / 8)).some(
          (value) => value > 0 && value < 255,
        );

        const joins = [];
        for (const turn of [false, true]) {
          for (const reversed of [false, true]) {
            const a: [number, number] = reversed ? (turn ? [0, 2] : [2, 0]) : [-2, 0];
            const b: [number, number] = reversed ? [-2, 0] : turn ? [0, 2] : [2, 0];
            const first = [...a, 0, 0, 0, 0, 0, 0, 0, b[0], b[1], 0, 0, 0, 1];
            const second = [0, 0, 0, ...b, 0, -a[0], -a[1], 0, 0, 0, 0, 2, 0, 1];
            const base = lab.line([first, second], 8, [1, 1, 1, 0.5]).polylines[0]!;
            for (const dash of [undefined, { onCss: 7, offCss: 5 }]) {
              const batch = dash ? { ...base, dash } : base;
              backend.setChunk('whole', null);
              backend.setChunk('whole', { ...lab.chunk(), polylines: [batch] });
              backend.draw(frame);
              const whole = lab.image();
              const pivot = at(to.x, to.y);
              const firstDash = reversed
                ? undefined
                : [profile(3, 0), profile(9, 0), profile(15, 0)];
              backend.setChunk('first', null);
              backend.setChunk('second', null);
              backend.setChunk('first', {
                ...lab.chunk(),
                polylines: [{ ...batch, segments: new Float64Array(first) }],
              });
              backend.setChunk('second', {
                ...lab.chunk([], 1, -1),
                polylines: [
                  { ...batch, segments: lab.anchoredLine([second], 1, -1).polylines[0]!.segments },
                ],
              });
              backend.draw(lab.frame(camera, ['second', 'first']));
              const split = lab.image();
              joins.push({
                same: split.every((value, i) => Math.abs(value - whole[i]!) <= 1),
                dash: Boolean(dash),
                pivot,
                firstDash,
              });
            }
          }
        }
        backend.setChunk('whole', null);
        results.push({ hairline, wide, antialias, joins });
      }
      return results;
    }, mode);
    for (const sample of samples) {
      expect(sample.hairline[0]).toBeGreaterThan(120);
      expect(sample.hairline[1]).toBe(0);
      expect(sample.wide[0]).toBe(255);
      expect(sample.wide[1]).toBeGreaterThan(230);
      expect(sample.wide[2]).toBe(0);
      expect(sample.antialias).toBe(true);
      for (const join of sample.joins) {
        expect(join.same).toBe(true);
        if (!join.dash) {
          expect(Math.abs(join.pivot - 188)).toBeLessThanOrEqual(2);
        } else if (join.firstDash) {
          expect(join.firstDash[0]).toBeGreaterThanOrEqual(186);
          expect(join.firstDash[1]).toBe(0);
          expect(join.firstDash[2]).toBeGreaterThanOrEqual(186);
        }
      }
    }
  });
}

test('owns a joint pixel exactly once when its two chunks round differently', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { backend } = lab;
    await lab.ready;
    const color = [1, 1, 1, 0.5] as const;
    const camera = lab.camera('plan', 20, -0.025);
    function piece(
      id: string,
      start: number,
      end: number,
      origin: number,
      incoming: number,
      outgoing: number,
    ) {
      backend.setChunk(id, null);
      backend.setChunk(id, {
        ...lab.chunk([], origin, 0),
        polylines: lab.line(
          [[start - origin, 0, 0, end - origin, 0, 0, incoming, 0, 0, outgoing, 0, 0, 0, 0, 1]],
          8,
          color,
        ).polylines,
      });
    }
    const result = [];
    for (const [incomingOrigin, outgoingOrigin] of [
      [0, 0],
      [0, 4],
      [4, 0],
    ] as const) {
      piece('in', -2, 0, incomingOrigin, 0, 2);
      piece('out', 0, 2, outgoingOrigin, 2, 0);
      for (const ids of [
        ['in', 'out'],
        ['out', 'in'],
      ]) {
        backend.draw(lab.frame(camera, ids));
        result.push([63, 64, 65].map((x) => lab.pixel(x, 64)[0]));
      }
    }
    return result;
  });
  expect(proof).toEqual(Array.from({ length: 6 }, () => [188, 188, 188]));
});

test('reduces the phase of a million-step route before evaluating its local dash', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { backend } = lab;
    await lab.ready;
    const results = [];
    for (const mode of ['plan', 'isometric'] as const) {
      for (const zoom of [256, 357.125]) {
        const camera = lab.camera(mode, zoom);
        const length = 1_000_000;
        const pitch = camera.cellPitchCss();
        for (const [onCss, offCss] of [
          [7, 5],
          [7.1, 5.2],
        ] as const) {
          const period = onCss + offCss;
          const reduced = ((length * pitch) % period) / pitch;
          function pixels(prefix: number) {
            const base = lab.line([[-0.125, 0, 0, 0.125, 0, 0, 0, 0, 0, 0, 0, 0, prefix, 0, 1]])
              .polylines[0]!;
            backend.setChunk('route', null);
            backend.setChunk('route', {
              ...lab.chunk(),
              polylines: [{ ...base, dash: { onCss, offCss } }],
            });
            backend.draw(lab.frame(camera, ['route']));
            return lab.image();
          }
          const reference = pixels(reduced);
          const long = pixels(length);
          results.push({
            mode,
            zoom,
            onCss,
            count: long.filter((value, i) => value === 255 && i % 4 === 0).length,
            maxDifference: long.reduce(
              (max, value, i) => Math.max(max, Math.abs(reference[i]! - value)),
              0,
            ),
          });
        }
      }
    }
    return results;
  });
  for (const result of proof) {
    expect(result.count).toBeGreaterThan(50);
    expect(result.maxDifference).toBeLessThanOrEqual(1);
  }
});

test('subdividing a straight run before a turn preserves the dashed stroke', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    const corner = [0, 0, 0, 0, 2, 0, 3, 0, 0, 0, 0, 0, 3, 0, 1];
    const horizontal = (t0: number, t1: number) => [-3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, t0, t1];
    const whole = [horizontal(0, 1), corner];
    const split = [horizontal(0, 0.5), horizontal(0.5, 1), corner];
    return (['plan', 'isometric'] as const).map((mode) => {
      const frame = lab.frame(lab.camera(mode, mode === 'plan' ? 20 : 40), ['route']);
      function image(rows: number[][], revision: number) {
        const batch = lab.line(rows, 16).polylines[0]!;
        lab.backend.setChunk('route', {
          ...lab.chunk(),
          geometryRevision: revision,
          polylines: [{ ...batch, dash: { onCss: 7, offCss: 5 } }],
        });
        lab.backend.draw(frame);
        return lab.image();
      }
      const baseline = image(whole, 0);
      const divided = image(split, 1);
      return {
        visible: baseline.some((value, i) => i % 4 === 0 && value === 255),
        same: divided.every((value, i) => Math.abs(value - baseline[i]!) <= 1),
      };
    });
  });
  expect(proof).toEqual([
    { visible: true, same: true },
    { visible: true, same: true },
  ]);
});

test('partitions a translucent corner when the chunk cut falls inside the stroke', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    let revision = 0;
    const differences: number[] = [];
    let visible = true;
    for (const reverse of [false, true]) {
      // The forward fixture puts a fractional true endpoint on the adjoining grid.
      // The reverse fixture places a dash transition in the outgoing half of the join.
      const tail = reverse ? 0.125 : Math.fround(0.1);
      const beforeCut = reverse ? 2.875 : 3;
      const vertical = reverse ? 3 : 2;
      const pivot = 16 + tail;
      const start = 16 - beforeCut;
      const run = pivot - start;
      const cut = reverse ? tail / run : beforeCut / run;
      const horizontal = (t0: number, t1: number) =>
        reverse
          ? [pivot, 0, 0, start, 0, 0, 0, -vertical, 0, 0, 0, 0, vertical, t0, t1]
          : [start, 0, 0, pivot, 0, 0, 0, 0, 0, 0, vertical, 0, 0, t0, t1];
      const turn = reverse
        ? [pivot, vertical, 0, pivot, 0, 0, 0, 0, 0, -run, 0, 0, 0, 0, 1]
        : [pivot, 0, 0, pivot, vertical, 0, run, 0, 0, 0, 0, 0, run, 0, 1];
      for (const dashed of [false, true]) {
        function install(id: string, origin: number, rows: number[][]) {
          const batch = lab.anchoredLine(rows, origin, 0, 16, [1, 1, 1, 0.5]).polylines[0]!;
          lab.backend.setChunk(id, {
            ...lab.chunk([], origin),
            geometryRevision: ++revision,
            polylines: [dashed ? { ...batch, dash: { onCss: 7, offCss: 5 } } : batch],
          });
        }
        install('whole', 16, reverse ? [turn, horizontal(0, 1)] : [horizontal(0, 1), turn]);
        install('first', 0, [reverse ? horizontal(cut, 1) : horizontal(0, cut)]);
        install('second', 16, reverse ? [turn, horizontal(0, cut)] : [horizontal(cut, 1), turn]);
        for (const mode of ['plan', 'isometric'] as const) {
          for (const dpr of [1, 2]) {
            lab.resize(128, 128, dpr);
            const pitch = reverse ? 17.75 : 14.2;
            const offset = (reverse ? -0.5 : 0.5) / pitch;
            const camera = lab.camera(
              mode,
              mode === 'plan' ? pitch : 2 * pitch,
              pivot + offset,
              offset,
            );
            lab.backend.draw(lab.frame(camera, ['whole']));
            const reference = lab.image();
            visible &&= reference.some((value, i) => i % 4 === 0 && value === 188);
            for (const ids of [
              ['first', 'second'],
              ['second', 'first'],
            ]) {
              lab.backend.draw(lab.frame(camera, ids));
              differences.push(
                lab
                  .image()
                  .reduce((max, value, i) => Math.max(max, Math.abs(value - reference[i]!)), 0),
              );
            }
          }
        }
      }
    }
    return { visible, differences, error: lab.gl.getError() };
  });
  expect(proof.visible).toBe(true);
  expect(Math.max(...proof.differences)).toBeLessThanOrEqual(1);
  expect(proof.error).toBe(0);
});

test('validates, retains and releases an overlay line batch', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    lab.backend.setChunk('a', lab.chunk());
    const row = [0, 0, 0, 1.125, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1 / 1.125];
    const overlay = lab.line([row]);
    lab.reset();
    lab.backend.setOverlay('a', overlay);
    const writes = lab.trace.writes.length;
    const created = [...lab.trace.created];
    const camera = lab.camera('plan', 12);
    lab.backend.draw(lab.frame(camera, ['a']));
    lab.reset();
    const invalid = [
      row.slice(1),
      ...[
        [0, Infinity],
        [2, NaN],
        [3, 0],
        [3, 1e100],
        [3, 1e-100],
        [6, Infinity],
        [9, NaN],
        [12, -1],
        [12, Infinity],
        [13, -0.01],
        [13, 1],
        [14, 0],
        [14, 1.01],
        [14, NaN],
      ].map(([field, value]) => {
        const copy = row.slice();
        copy[field!] = value!;
        return copy;
      }),
    ];
    const accepted = invalid.filter((badRow) => {
      try {
        lab.backend.setOverlay('a', { ...lab.line([badRow]), revision: 1 });
        return true;
      } catch (error) {
        if (error instanceof RangeError) {
          return false;
        }
        throw error;
      }
    });
    camera.panBy(1, 2);
    lab.backend.draw(lab.frame(camera, ['a']));
    const stable = lab.trace.writes.length + lab.trace.created.length + lab.trace.deleted.length;
    lab.backend.setChunk('a', null);
    return {
      writes,
      accepted,
      stable,
      released: created.every((id) => lab.trace.deleted.includes(id)),
      error: lab.gl.getError(),
    };
  });
  expect(proof).toEqual({
    writes: 1,
    accepted: [],
    stable: 0,
    released: true,
    error: 0,
  });
});

test('rejects non-number line widths and dashes before submission', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    const { backend } = lab;
    await lab.ready;
    const line = lab.line([[-1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]], 4).polylines[0]!;
    const frame = lab.frame(lab.camera('plan', 12), ['line']);
    let coercions = 0;
    const boxed = {
      valueOf() {
        coercions++;
        return 4;
      },
    } as unknown as number;
    const chunk = lab.chunk();
    backend.setChunk('line', { ...chunk, polylines: [line] });
    const rejected = [
      { width: boxed },
      { dash: { onCss: boxed, offCss: 2 } },
      { dash: { onCss: 2, offCss: boxed } },
    ].map((style) => {
      try {
        backend.setChunk('line', {
          ...chunk,
          geometryRevision: 1,
          polylines: [{ ...line, ...style }],
        });
        return false;
      } catch (error) {
        return error instanceof RangeError;
      }
    });
    const drew = backend.draw(frame);
    return { rejected, coercions, drew, state: backend.state };
  });
  expect(proof).toEqual({ rejected: [true, true, true], coercions: 0, drew: true, state: 'ready' });
});

test('covers an oblique cut exactly once across two chunk-local coordinate systems', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    lab.resize(96, 96, 2);
    const origin = 1_000_000;
    const start = [origin + 96, -origin - 8, 0];
    const end = [origin + 129, -origin + 3, 0];
    const span = [...start, ...end, 0, 0, 0, 0, 0, 0, 0];
    function install(id: string, startU: number, endU: number, originU: number, originV: number) {
      const row = [...span, (startU - 96) / 33, (endU - 96) / 33];
      lab.backend.setChunk(id, {
        ...lab.chunk([], origin + originU, -origin + originV),
        polylines: lab.anchoredLine([row], origin + originU, -origin + originV, 16, [1, 1, 1, 0.5])
          .polylines,
      });
    }
    install('whole', 96, 129, 128, 0);
    install('a', 96, 112, 96, -16);
    install('b', 112, 120, 112, -16);
    install('c', 120, 128, 112, 0);
    install('d', 128, 129, 128, 0);
    const camera = lab.camera('plan', 0.5, origin + 128, -origin - 1);
    function sample(ids: string[]) {
      lab.backend.draw(lab.frame(camera, ids));
      return lab.pixel(90, 89)[0];
    }
    return {
      whole: sample(['whole']),
      forward: sample(['a', 'b', 'c', 'd']),
      reverse: sample(['d', 'c', 'b', 'a']),
      owners: [sample(['b']), sample(['c'])].sort((a, b) => a! - b!),
    };
  });
  expect(proof).toEqual({ whole: 188, forward: 188, reverse: 188, owners: [0, 188] });
});

test('shares the raster edge of a cut between fractionally anchored chunks', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    lab.resize(96, 96);
    const world = 1_000_000;
    const samples = [];
    let revision = 0;
    for (const [cut, slope, pan, x, y] of [
      [16.1, 0, 0.53125, 48, 44],
      [256.3, 0.5, 0.265625, 47, 46],
    ] as const) {
      const start = [world + cut - 4, -world - 4 * slope, 0];
      const end = [world + cut + 5, -world + 5 * slope, 0];
      const install = (id: string, t0: number, t1: number, origin: number) => {
        const row = [...start, ...end, 0, 0, 0, 0, 0, 0, 0, t0, t1];
        lab.backend.setChunk(id, {
          ...lab.chunk([], world + origin, -world),
          geometryRevision: ++revision,
          polylines: lab.anchoredLine([row], world + origin, -world, 8, [1, 1, 1, 0.5]).polylines,
        });
      };
      install('whole', 0, 1, cut);
      install('first', 0, 4 / 9, 0);
      install('second', 4 / 9, 1, cut);
      const camera = lab.camera('plan', 64, world + cut - pan / 64, -world);
      const sample = (ids: string[]) => {
        lab.backend.draw(lab.frame(camera, ids));
        return lab.pixel(x, 95 - y)[0]!;
      };
      const whole = sample(['whole']);
      samples.push({
        whole,
        forward: sample(['first', 'second']),
        reverse: sample(['second', 'first']),
        owners: [sample(['first']), sample(['second'])].sort((a, b) => a - b),
      });
    }
    return samples;
  });
  for (const sample of proof) {
    expect(sample).toEqual({ whole: 188, forward: 188, reverse: 188, owners: [0, 188] });
  }
});

test('preserves the width of a long oblique span across the viewport', async ({ page }) => {
  await mountRenderer(page);
  const samples = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    lab.resize(96, 96);
    const u = 1_000_000.3125;
    const v = -999_999.78125;
    const du = 600_000.123456;
    const dv = 800_000.78789;
    const at = (t: number) => [u + t * du, v + t * dv, 100_000.123456 + t * 20_000.54321] as const;
    const t = 0.314159265;
    const center = at(t);
    const samples = [];
    for (const reverse of [false, true]) {
      function install(id: string, from: number, to: number) {
        const start = at(reverse ? to : from);
        const end = at(reverse ? from : to);
        const row = [...start, ...end, 0, 0, 0, 0, 0, 0, 0, 0, 1];
        lab.backend.setChunk(id, {
          ...lab.chunk([], u, v),
          geometryRevision: Number(reverse),
          polylines: lab.anchoredLine([row], u, v, 10).polylines,
        });
      }
      install('long', 0, 1);
      install('short', t - 0.000005, t + 0.000005);
      for (const mode of ['plan', 'isometric'] as const) {
        const height = mode === 'isometric' ? Math.sqrt(1.5) * center[2] : 0;
        const camera = lab.camera(
          mode,
          4096,
          center[0] - height + 0.375 / 4096,
          center[1] - height - 0.3125 / 4096,
        );
        lab.backend.draw(lab.frame(camera, ['short']));
        const reference = lab.image();
        lab.backend.draw(lab.frame(camera, ['long']));
        const actual = lab.image();
        samples.push({
          center: lab.pixel(48, 48)[0],
          outside: lab.pixel(30, 48)[0],
          same: actual.every((value, i) => Math.abs(value - reference[i]!) <= 1),
        });
      }
    }
    return samples;
  });
  expect(samples).toEqual(Array(4).fill({ center: 255, outside: 0, same: true }));
});

test('preserves visible turns nearly aligned with the isometric view ray', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    lab.resize(96, 96);
    type Point = [number, number, number];
    const h = Math.sqrt(1.5);
    const n = 1_000_000;
    const a: Point = [0, 0, 0];
    const b: Point = [n + 0.03125, n + 0.015625, n / h];
    const c: Point = [b[0] + n - 0.01875, b[1] + n + 0.022375, b[2] + n / h];
    const ground = ([u, v, z]: Point): Point => [u - h * z, v - h * z, 0];
    const delta = (p: Point, q: Point) => q.map((value, axis) => value - p[axis]!);
    const focus = ground(b);
    const camera = lab.camera('isometric', 8192, focus[0], focus[1]);
    function draw(id: string, start: Point, join: Point, end: Point) {
      const rows = [
        [...start, ...join, 0, 0, 0, ...delta(join, end), 0, 0, 1],
        [...join, ...end, ...delta(start, join), 0, 0, 0, 0, 0, 1],
      ];
      lab.backend.setChunk(id, {
        ...lab.chunk(),
        polylines: lab.line(rows, 10, [1, 1, 1, 0.5]).polylines,
      });
      lab.backend.draw(lab.frame(camera, [id]));
      return lab.image();
    }
    const reference = draw('ground', ground(a), focus, ground(c));
    const actual = draw('raised', a, b, c);
    return {
      visible: reference.some((value, i) => i % 4 === 0 && value === 188),
      equal: actual.every((value, i) => Math.abs(value - reference[i]!) <= 1),
    };
  });
  expect(proof).toEqual({ visible: true, equal: true });
});

test('draws each side of a distant oblique cut on its own', async ({ page }) => {
  await mountRenderer(page);
  const owners = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    lab.resize(96, 96);
    const u = 1_000_000.3125;
    const v = -999_999.78125;
    const length = 1_000_000;
    const cut = 500_000.03125;
    const cutU = u + 0.6 * cut;
    const cutV = v + 0.8 * cut;
    const camera = lab.camera('plan', 4096, cutU + 0.375 / 4096, cutV - 0.3125 / 4096);
    const span = [u, v, 0, u + 600_000, v + 800_000, 0, 0, 0, 0, 0, 0, 0, 0];
    function sample(from: number, to: number, originU: number, originV: number) {
      const row = [...span, from / length, to / length];
      lab.backend.setChunk('part', null);
      lab.backend.setChunk('part', {
        ...lab.chunk([], originU, originV),
        polylines: lab.anchoredLine([row], originU, originV, 10).polylines,
      });
      lab.backend.draw(lab.frame(camera, ['part']));
      return [lab.pixel(41, 40)[0], lab.pixel(53, 56)[0]];
    }
    return [
      sample(cut - 0.5, cut, cutU - 13.123456, cutV + 3.65432),
      sample(cut, cut + 0.5, cutU + 2.7654321, cutV - 14.81234),
    ];
  });
  expect(owners).toEqual([
    [255, 0],
    [0, 255],
  ]);
});

test('retains fractional cuts near both ends and the middle of a million-unit span', async ({
  page,
}) => {
  await mountRenderer(page);
  const samples = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    lab.resize(96, 96);
    const length = 1_000_000;
    const samples = [];
    let revision = 0;
    for (const cut of [0.04, 500_000.012345, length - 0.04]) {
      const camera = lab.camera('plan', 4096, cut, 0);
      for (const [from, to] of [
        [Math.max(0, cut - 1), cut],
        [cut, Math.min(length, cut + 1)],
      ] as const) {
        const origin = cut - 65536.04;
        const row = [0, 0, 0, length, 0, 0, 0, 0, 0, 0, 0, 0, 0, from / length, to / length];
        lab.backend.setChunk('part', {
          ...lab.chunk([], origin),
          geometryRevision: ++revision,
          polylines: lab.anchoredLine([row], origin, 0, 8).polylines,
        });
        lab.backend.draw(lab.frame(camera, ['part']));
        samples.push([lab.pixel(45, 48)[0], lab.pixel(50, 48)[0]]);
      }
    }
    return samples;
  });
  expect(samples).toEqual([
    [255, 0],
    [0, 255],
    [255, 0],
    [0, 255],
    [255, 0],
    [0, 255],
  ]);
});

test('keeps the physical dash phase across a fractional cut in a million-unit span', async ({
  page,
}) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    const size = 96;
    const length = 1_000_000;
    const prefix = 750_000.01234567;
    const cut = 500_000.012345;
    const u = 1_000_000.25;
    const v = -999_999.625;
    const t = cut / length;
    lab.resize(size, size);
    function install(id: string, originU: number, t0: number, t1: number) {
      const row = [u, v, 0, u + length, v, 0, 0, 0, 0, 0, 0, 0, prefix, t0, t1];
      const batch = lab.anchoredLine([row], originU, v, 12, [1, 1, 1, 0.5]).polylines[0]!;
      lab.backend.setChunk(id, {
        ...lab.chunk([], originU, v),
        polylines: [{ ...batch, dash: { onCss: 8, offCss: 8 } }],
      });
    }
    install('whole', u, 0, 1);
    install('left', u + cut - 65536.04, (cut - 1) / length, t);
    install('right', u + cut + 11.375, t, (cut + 1) / length);
    const results = [];
    for (const mode of ['plan', 'isometric'] as const) {
      const camera = lab.camera(mode, mode === 'plan' ? 4096 : 8192, u + cut, v);
      function image(ids: string[]) {
        lab.backend.draw(lab.frame(camera, ids));
        return lab.image();
      }
      const whole = image(['whole']);
      const left = image(['left']);
      const right = image(['right']);
      const both = image(['left', 'right']);
      const reversed = image(['right', 'left']);
      const phaseAtCut = (prefix + cut) * camera.cellPitchCss();
      const directionScale = mode === 'plan' ? 1 : Math.sqrt(1.25);
      const dx = 1 / directionScale;
      const dy = mode === 'plan' ? 0 : 0.5 / directionScale;
      let lit = 0;
      let gap = 0;
      let mismatches = 0;
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const px = x + 0.5 - size / 2;
          const py = size / 2 - y - 0.5;
          const along = px * dx + py * dy;
          const across = py * dx - px * dy;
          const phase = (phaseAtCut + along) % 16;
          // Sample the fully covered centers of dashes and gaps on each side.
          if (
            Math.abs(along) < 1 ||
            Math.abs(across) > 3 ||
            Math.min(phase % 8, 8 - (phase % 8)) < 1
          ) {
            continue;
          }
          const i = 4 * (y * size + x);
          const expected = phase < 8 ? 188 : 0;
          if (expected) {
            lit++;
          } else {
            gap++;
          }
          if (
            whole[i] !== expected ||
            left[i] !== (along < 0 ? expected : 0) ||
            right[i] !== (along > 0 ? expected : 0)
          ) {
            mismatches++;
          }
        }
      }
      results.push({
        lit,
        gap,
        mismatches,
        same: both.every(
          (value, i) => Math.abs(value - whole[i]!) <= 1 && Math.abs(reversed[i]! - whole[i]!) <= 1,
        ),
      });
    }
    return results;
  });
  for (const result of proof) {
    expect(result.lit).toBeGreaterThan(50);
    expect(result.gap).toBeGreaterThan(50);
    expect(result.mismatches).toBe(0);
    expect(result.same).toBe(true);
  }
});

test('uses the original slope on both sides of oblique joins and grid cuts', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    type Point = readonly [number, number];
    const origin = 1_000_000;
    const eps = 1 / 4096;
    const cutPath: Point[] = [
      [4 + eps, 12],
      [28 + eps, 20],
    ];
    const bentPath: Point[] = [
      [112, -8 / 3],
      [120, 0],
      [120 - 8 / 3, 8],
    ];
    let revision = 0;
    let visible = true;
    let maxDifference = 0;
    const cornerPath = (offset: number): Point[] => [
      [8 + offset, -8 / 3],
      [16 + offset, 0],
      [16 + offset - 8 / 3, 8],
    ];
    for (const [original, centerU, centerV, zoom, dpr, jitter] of [
      [cutPath, 16, 16, 32, 2, 0],
      [bentPath, 120, 0, 8, 1, 0],
      [cornerPath(0.12), 16.12, 0, 8, 1, 0],
      [cornerPath(eps), 16 + eps, 0, 8, 1, 0],
      [cornerPath(1 / 16), 16 + 1 / 16, 0, 8, 1, 1],
    ] as const) {
      for (const reverse of [false, true]) {
        const points = original.map(([u, v]) => [origin + u, -origin + v] as const);
        if (reverse) {
          points.reverse();
        }
        const directions = points
          .slice(1)
          .map((b, i) => [b[0] - points[i]![0], b[1] - points[i]![1], 0]);
        const whole: string[] = [];
        const pieces: string[] = [];
        let prefix = 0;
        for (const [i, dir] of directions.entries()) {
          const a = points[i]!;
          const b = points[i + 1]!;
          const length = Math.hypot(...dir);
          const install = (ids: string[], lo: number, hi: number, ou: number, ov: number) => {
            const id = (ids === whole ? 'span' : 'piece') + ids.length;
            ids.push(id);
            const row = [
              ...a,
              0,
              ...b,
              0,
              ...(directions[i - 1] ?? [0, 0, 0]),
              ...(directions[i + 1] ?? [0, 0, 0]),
              prefix,
              lo,
              hi,
            ];
            lab.backend.setChunk(id, {
              ...lab.chunk([], ou, ov),
              geometryRevision: ++revision,
              polylines: lab.anchoredLine([row], ou, ov, 16, [1, 1, 1, 0.5]).polylines,
            });
          };
          install(
            whole,
            0,
            1,
            origin + (original === cutPath ? 128 : Math.floor(centerU)),
            -origin,
          );
          const cuts = [0, 1];
          for (const axis of [0, 1] as const) {
            const lower = Math.min(a[axis], b[axis]);
            const upper = Math.max(a[axis], b[axis]);
            for (let grid = 16 * (Math.floor(lower / 16) + 1); grid < upper; grid += 16) {
              cuts.push((grid - a[axis]) / dir[axis]!);
            }
          }
          cuts.sort((a, b) => a - b);
          for (let j = 1; j < cuts.length; j++) {
            const lo = cuts[j - 1]!,
              hi = cuts[j]!,
              mid = (lo + hi) / 2;
            install(
              pieces,
              lo,
              hi,
              16 * Math.floor((a[0] + mid * dir[0]!) / 16),
              16 * Math.floor((a[1] + mid * dir[1]!) / 16),
            );
          }
          prefix += length;
        }
        for (const mode of ['plan', 'isometric'] as const) {
          lab.resize(96, 96, dpr);
          const camera = lab.camera(
            mode,
            mode === 'plan' ? zoom : 2 * zoom,
            origin + centerU - (0.5 + jitter / 512) / zoom,
            -origin + centerV - (0.5 - jitter / 1024) / zoom,
          );
          lab.backend.draw(lab.frame(camera, whole));
          const reference = lab.image();
          visible &&= reference.some((value, i) => i % 4 === 0 && value === 188);
          for (const ids of [pieces, pieces.slice().reverse()]) {
            lab.backend.draw(lab.frame(camera, ids));
            const actual = lab.image();
            for (let channel = 0; channel < actual.length; channel++) {
              maxDifference = Math.max(
                maxDifference,
                Math.abs(actual[channel]! - reference[channel]!),
              );
            }
          }
        }
      }
    }
    return { visible, maxDifference, error: lab.gl.getError() };
  });
  expect(proof.visible).toBe(true);
  expect(proof.maxDifference).toBeLessThanOrEqual(1);
  expect(proof.error).toBe(0);
});

test('keeps plan dash phase across distant origins, pans and section cuts', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    lab.resize(96, 96);
    function add(
      id: string,
      origin: number,
      x: number,
      y: number,
      u: number,
      v: number,
      start = 0,
      end = 1,
    ) {
      const path = lab.line([[x, y, 0, u, v, 0, 0, 0, 0, 0, 0, 0, 0, start, end]], 6);
      lab.backend.setChunk(id, {
        ...lab.chunk([], origin, origin),
        polylines: [{ ...path.polylines[0]!, dash: { onCss: 8, offCss: 8 } }],
      });
    }
    const n = 1_000_000;
    const r = 1 / 32;
    add('near', n, -r, -r, r, r);
    // The high words of both endpoints are identical at this origin.
    add('far', 0, n - r, n - r, n + r, n + r);
    function diagonal(id: string, shift: number) {
      const center = n + shift / 4096;
      lab.backend.draw(lab.frame(lab.camera('plan', 4096, center, center), [id]));
      const pixels = lab.image();
      return Array.from({ length: 96 }, (_, i) => pixels[4 * (96 * (95 - i) + i)]! > 127);
    }
    const near = diagonal('near', 0);
    const far = diagonal('far', 0);
    const panned = diagonal('far', 5);
    // The centre of this 3:4:5 span is an exact multiple of the period.
    const u = 3 * 32768,
      v = 4 * 32768;
    add('whole', 0, 0, 0, u, v);
    add('first', 0, 0, 0, u, v, 0, 0.5);
    add('last', 0, 0, 0, u, v, 0.5, 1);
    const camera = lab.camera('plan', 4096, u / 2, v / 2);
    const errors = [['whole'], ['first', 'last']].map((ids) => {
      lab.backend.draw(lab.frame(camera, ids));
      const pixels = lab.image();
      let count = 0;
      for (let y = 0; y < 96; y++) {
        const x = Math.round(47.5 + (y - 47.5) * 0.75);
        const s = 0.6 * (x - 47.5) + 0.8 * (y - 47.5);
        if (Math.abs(s % 8) < 1.25 || Math.abs(s % 8) > 6.75) {
          continue;
        }
        const on = ((s % 16) + 16) % 16 < 8;
        const white = pixels[4 * (96 * (95 - y) + x)]! > 127;
        if (white !== on) {
          count++;
        }
      }
      return count;
    });
    // Neighbouring anchors round the same fractional length in opposite
    // directions if dash phase retains only the high word of the length.
    const a = -16384.000563392674,
      b = 16384.001389732384;
    const cut = -a / (b - a);
    add('left', -16, a + 16, 16, b + 16, 17, 0, cut);
    add('right', 0, a, 0, b, 1, cut, 1);
    add('span', 0, a, 0, b, 1);
    const mid = lab.camera('plan', 4096, (a + b) / 2, 0.5);
    const phase = (4096 * Math.hypot(b - a, 1)) / 2;
    const expected = Array.from({ length: 96 }, (_, x) => (x - 47.5 + phase) % 16 < 8);
    const samples = [['span'], ['left', 'right']].map((ids) => {
      lab.backend.draw(lab.frame(mid, ids));
      const pixels = lab.image();
      return Array.from({ length: 96 }, (_, x) => pixels[4 * (96 * 47 + x)]! > 127);
    });
    return { near, far, panned, errors, expected, samples };
  });
  expect(proof.near).toContain(true);
  expect(proof.near).toContain(false);
  expect(proof.far).toEqual(proof.near);
  expect(proof.panned.slice(0, -5)).toEqual(proof.near.slice(5));
  expect(proof.errors).toEqual([0, 0]);
  expect(proof.samples).toEqual([proof.expected, proof.expected]);
});
