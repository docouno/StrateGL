import { expect, test } from '@playwright/test';
import { mountRenderer } from './renderer-fixture.js';

test('draws all ground before drawing corridors across chunk boundaries', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    lab.resize(100, 100);
    const line = lab.line([[2, 16, 0, 14, 16, 0, 0, 0, 0, 0, 0, 0, 0]], 8, [1, 0, 0, 1]);
    lab.backend.setChunk('first', {
      ...lab.chunk(),
      ground: [{ rectangles: new Float32Array([0, 0, 8, 32]), color: [0, 0, 1, 1] }],
      polylines: line.polylines,
    });
    lab.backend.setChunk('second', {
      ...lab.chunk([], 8, 0),
      ground: [{ rectangles: new Float32Array([0, 0, 8, 32]), color: [0, 1, 0, 1] }],
    });
    const camera = lab.camera('plan', 8, 8, 16);
    return [
      ['first', 'second'],
      ['second', 'first'],
    ].map((ids) => {
      lab.backend.draw(lab.frame(camera, ids));
      return [lab.pixel(50, 48), lab.pixel(50, 52), lab.pixel(25, 30), lab.pixel(75, 30)];
    });
  });
  const expected = [
    [255, 0, 0, 255],
    [255, 0, 0, 255],
    [0, 0, 255, 255],
    [0, 255, 0, 255],
  ];
  expect(proof).toEqual([expected, expected]);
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
        const hair = lab.line([[-2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]], 0.2);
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
            const first = [...a, 0, 0, 0, 0, 0, 0, 0, b[0], b[1], 0, 0];
            const second = [0, 0, 0, ...b, 0, -a[0], -a[1], 0, 0, 0, 0, 2];
            const base = lab.line([first, second], 8, [1, 1, 1, 0.5]).polylines[0]!;
            for (const dash of [undefined, { onCss: 7, offCss: 5 }]) {
              const batch = dash ? { ...base, dash } : base;
              // Place the second section in a different origin without moving its join.
              const shifted = second.slice();
              shifted[0] = shifted[0]! - 1;
              shifted[1] = shifted[1]! + 1;
              shifted[3] = shifted[3]! - 1;
              shifted[4] = shifted[4]! + 1;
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
                polylines: [{ ...batch, segments: new Float32Array(first) }],
              });
              backend.setChunk('second', {
                ...lab.chunk([], 1, -1),
                polylines: [{ ...batch, segments: new Float32Array(shifted) }],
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
          [[start - origin, 0, 0, end - origin, 0, 0, incoming, 0, 0, outgoing, 0, 0, 0]],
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
            const base = lab.line([[-0.125, 0, 0, 0.125, 0, 0, 0, 0, 0, 0, 0, 0, prefix]])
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
    const corner = [0, 0, 0, 0, 2, 0, 1, 0, 0, 0, 0, 0, 3];
    const whole = [[-3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0], corner];
    const split = [
      [-3, 0, 0, -1.5, 0, 0, 0, 0, 0, 1, 0, 0, 0],
      [-1.5, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1.5],
      corner,
    ];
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
      const routeLength = beforeCut + tail + vertical;
      const pivot = 16 + tail;
      const turn = [tail, 0, 0, tail, vertical, 0, 1, 0, 0, 0, 0, 0, beforeCut + tail];
      for (const dashed of [false, true]) {
        function install(id: string, origin: number, rows: number[][], extras?: number[]) {
          const oriented = reverse
            ? rows
                .map((row) => {
                  const length = Math.hypot(row[3]! - row[0]!, row[4]! - row[1]!);
                  return [
                    ...row.slice(3, 6),
                    ...row.slice(0, 3),
                    ...row.slice(9, 12).map((v) => -v),
                    ...row.slice(6, 9).map((v) => -v),
                    routeLength - row[12]! - length,
                  ];
                })
                .reverse()
            : rows;
          const distances = reverse ? extras?.slice().reverse() : extras;
          const batch = lab.line(oriented, 16, [1, 1, 1, 0.5]).polylines[0]!;
          lab.backend.setChunk(id, {
            ...lab.chunk([], origin),
            geometryRevision: ++revision,
            polylines: [
              {
                ...batch,
                ...(dashed ? { dash: { onCss: 7, offCss: 5 } } : {}),
                ...(distances ? { sectionDistances: new Float32Array(distances) } : {}),
              },
            ],
          });
        }
        install('whole', 16, [[-beforeCut, 0, 0, tail, 0, 0, 0, 0, 0, 0, 1, 0, 0], turn]);
        install('first', 0, [[16 - beforeCut, 0, 0, 16, 0, 0, 0, 0, 0, 0, 1, 0, 0]], [0, tail]);
        install(
          'second',
          16,
          [[0, 0, 0, tail, 0, 0, 0, 0, 0, 0, 1, 0, beforeCut], turn],
          [beforeCut, 0, 0, 0],
        );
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

test('validates, retains and releases optional line streams on overlay edits', async ({ page }) => {
  await mountRenderer(page);
  const proof = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    lab.backend.setChunk('a', lab.chunk());
    const batch = lab.line([[0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 0]]).polylines[0]!;
    lab.reset();
    lab.backend.setOverlay('a', {
      revision: 0,
      polylines: [
        {
          ...batch,
          sectionDistances: new Float32Array([0, 0.125]),
          spanEndpoints: new Float64Array([0, 0, 0, 1.125, 0, 0]),
        },
      ],
    });
    const writes = lab.trace.writes.map((w) => w.bytes);
    const created = [...lab.trace.created];
    const camera = lab.camera('plan', 12);
    lab.backend.draw(lab.frame(camera, ['a']));
    lab.reset();
    const invalid = [
      ...[[0], [1, -1], [0, Infinity], [NaN, 0]].map((values) => ({
        sectionDistances: new Float32Array(values),
      })),
      ...[
        [1, 0],
        [0, 0, 0, 0, 0, 0],
        [1, 0, 0, 0, 0, 0],
        [0, 0, 0, 1, NaN, 0],
        [Infinity, 0, 0, 1, 0, 0],
        [0, 0, 0, 1e100, 0, 0],
        [0, 0, 0, 1e-100, 0, 0],
      ].map((values) => ({ spanEndpoints: new Float64Array(values) })),
    ];
    const rejected = invalid.every((stream) => {
      try {
        lab.backend.setOverlay('a', {
          revision: 1,
          polylines: [{ ...batch, ...stream }],
        });
        return false;
      } catch (error) {
        return error instanceof RangeError;
      }
    });
    camera.panBy(1, 2);
    lab.backend.draw(lab.frame(camera, ['a']));
    const stable = lab.trace.writes.length + lab.trace.created.length + lab.trace.deleted.length;
    lab.backend.setChunk('a', null);
    return {
      writes,
      rejected,
      stable,
      released: created.every((id) => lab.trace.deleted.includes(id)),
      error: lab.gl.getError(),
    };
  });
  expect(proof).toEqual({
    writes: [52, 24, 52],
    rejected: true,
    stable: 0,
    released: true,
    error: 0,
  });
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
    const lengthPerU = Math.hypot(1, 1 / 3);
    function install(id: string, startU: number, endU: number, originU: number, originV: number) {
      const row = [
        startU - originU,
        (startU - 120) / 3 - originV,
        0,
        endU - originU,
        (endU - 120) / 3 - originV,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        (startU - 96) * lengthPerU,
      ];
      const batch = lab.line([row], 16, [1, 1, 1, 0.5]).polylines[0]!;
      lab.backend.setChunk(id, {
        ...lab.chunk([], origin + originU, -origin + originV),
        polylines: [
          id === 'whole'
            ? batch
            : {
                ...batch,
                sectionDistances: new Float32Array([
                  (startU - 96) * lengthPerU,
                  (129 - endU) * lengthPerU,
                ]),
              },
        ],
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
      const rate = Math.hypot(1, slope);
      const points = new Float64Array([
        world + cut - 4,
        -world - 4 * slope,
        0,
        world + cut + 5,
        -world + 5 * slope,
        0,
      ]);
      const install = (id: string, start: number, end: number, origin: number) => {
        const batch = lab.line(
          [
            [
              cut + start - origin,
              start * slope,
              0,
              cut + end - origin,
              end * slope,
              0,
              0,
              0,
              0,
              0,
              0,
              0,
              (4 + start) * rate,
            ],
          ],
          8,
          [1, 1, 1, 0.5],
        ).polylines[0]!;
        lab.backend.setChunk(id, {
          ...lab.chunk([], world + origin, -world),
          geometryRevision: ++revision,
          polylines: [
            {
              ...batch,
              spanEndpoints: points,
              sectionDistances: new Float32Array([(4 + start) * rate, (5 - end) * rate]),
            },
          ],
        });
      };
      install('whole', -4, 5, cut);
      install('first', -4, 0, 0);
      install('second', 0, 5, cut);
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
    const spanEndpoints = new Float64Array([u, v, 0, u + 600_000, v + 800_000, 0]);
    const camera = lab.camera('plan', 4096, cutU + 0.375 / 4096, cutV - 0.3125 / 4096);
    function sample(from: number, to: number, originU: number, originV: number) {
      const points = (d: number) => [u + 0.6 * d - originU, v + 0.8 * d - originV, 0];
      const row = [...points(from), ...points(to), 0, 0, 0, 0, 0, 0, from];
      const batch = lab.line([row], 10).polylines[0]!;
      lab.backend.setChunk('part', null);
      lab.backend.setChunk('part', {
        ...lab.chunk([], originU, originV),
        polylines: [
          { ...batch, spanEndpoints, sectionDistances: new Float32Array([from, length - to]) },
        ],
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
        const points = reverse ? original.slice().reverse() : original;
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
          const install = (
            ids: string[],
            lo: number,
            hi: number,
            ou: number,
            ov: number,
            clip: boolean,
          ) => {
            const id = (ids === whole ? 'span' : 'piece') + ids.length;
            ids.push(id);
            const row = [
              a[0] + lo * dir[0]! - ou,
              a[1] + lo * dir[1]! - ov,
              0,
              a[0] + hi * dir[0]! - ou,
              a[1] + hi * dir[1]! - ov,
              0,
              ...(directions[i - 1] ?? [0, 0, 0]),
              ...(directions[i + 1] ?? [0, 0, 0]),
              prefix + lo * length,
            ];
            const batch = lab.line([row], 16, [1, 1, 1, 0.5]).polylines[0]!;
            lab.backend.setChunk(id, {
              ...lab.chunk([], origin + ou, -origin + ov),
              geometryRevision: ++revision,
              polylines: [
                {
                  ...batch,
                  spanEndpoints: new Float64Array([
                    origin + a[0],
                    -origin + a[1],
                    0,
                    origin + b[0],
                    -origin + b[1],
                    0,
                  ]),
                  ...(clip
                    ? { sectionDistances: new Float32Array([lo * length, (1 - hi) * length]) }
                    : {}),
                },
              ],
            });
          };
          install(whole, 0, 1, original === cutPath ? 128 : Math.floor(centerU), 0, false);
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
              cuts.length > 2,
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
