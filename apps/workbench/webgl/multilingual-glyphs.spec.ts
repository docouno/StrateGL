import { writeFile } from 'node:fs/promises';
import { expect, openApp, test } from './app-fixture.js';
import { captureFonts, examples, restoreFonts } from './multilingual-fonts.js';
import { runtimePage, startFrames } from './runtime-fixture.js';

test('detects an unintended switch to the fixture default font', async ({ page, browser }) => {
  await openApp(page, 'scene=labels-sparse&names=multilingual');
  const fonts = await captureFonts(page);
  await writeFile(
    test.info().outputPath('faces.json'),
    JSON.stringify({ image: process.env.PLAYWRIGHT_IMAGE, chromium: browser.version(), ...fonts }),
  );
  for (const [i, line] of fonts.lines.entries()) {
    const example = examples[i % examples.length]!;
    expect(line.direction).toBe(example.rtl ? 'rtl' : 'ltr');
    if (example.kind === 3) {
      expect(fonts.faces[i]).toMatchObject([
        { postScriptName: 'WenQuanYiZenHei', glyphCount: line.text.length },
      ]);
    }
    if (line.text === 'سلام' || line.text === 'لا') {
      expect(fonts.faces[i]).toMatchObject([
        { postScriptName: 'FreeSerif', glyphCount: line.text.length - 1 },
      ]);
    }
    if (line.text.includes('🚀') || line.text.includes('❤️')) {
      expect(fonts.faces[i]).toContainEqual(
        expect.objectContaining({ postScriptName: 'NotoColorEmoji', glyphCount: 1 }),
      );
    }
  }
  await runtimePage(page, { manual: true });
  const unstyled = await captureFonts(page);
  expect(unstyled.faces).not.toEqual(fonts.faces);
  expect(unstyled.lines).not.toEqual(fonts.lines);
  await restoreFonts(page, fonts);
});

interface Matrix {
  examples: typeof examples;
  dpr: number;
  iso: boolean;
  dark: boolean;
}

function render({ examples, dpr, iso, dark }: Matrix) {
  const { engine, canvas, host, step, resetTrace, trace } = window.runtimeLab;
  const stack = getComputedStyle(host).fontFamily;
  const width = 320;
  const height = 64;
  const reference = new OffscreenCanvas(width, height).getContext('2d', {
    willReadFrequently: true,
  })!;
  const actual = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })!;
  const sheet = document.createElement('canvas');
  const cellWidth = 220 * dpr;
  const cellHeight = (iso ? 122 : 48) * dpr;
  sheet.width = cellWidth * 3;
  sheet.height = cellHeight * examples.length;
  const gallery = sheet.getContext('2d')!;
  gallery.fillStyle = dark ? 'black' : 'white';
  gallery.fillRect(0, 0, sheet.width, sheet.height);
  reference.font = '32px ' + stack;
  reference.fillStyle = dark ? 'white' : 'black';
  reference.textAlign = 'left';

  // Compare visible strokes with the same linear-light contrast threshold
  // on both images. A color font's bitmap can contain transparent margins.
  function signal(data: Uint8ClampedArray, halfX: number, halfY: number) {
    const ink = new Float32Array(width * height);
    let color = 0;
    let solid = 0;
    let top = height;
    let bottom = 0;
    let left = width;
    let right = 0;
    for (let i = 0; i < ink.length; i++) {
      const x = (i % width) - width / 2;
      const y = Math.floor(i / width) - height / 2;
      if (Math.abs(x) > halfX + 3 || Math.abs(y) > halfY + 2) {
        continue;
      }
      const offset = i * 4;
      const r = data[offset]!;
      const g = data[offset + 1]!;
      const b = data[offset + 2]!;
      const high = Math.max(r, g, b);
      const low = Math.min(r, g, b);
      if (high - low > 50) {
        color++;
      }
      const contrast =
        (data[offset + 3]! / 255) * (dark ? (high / 255) ** 2.2 : 1 - (low / 255) ** 2.2);
      ink[i] = Math.max(0, contrast - 0.06);
      if (contrast > 0.25) {
        solid++;
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
        left = Math.min(left, x);
        right = Math.max(right, x);
      }
    }
    return { ink, color, solid, spanX: right - left + 1, spanY: bottom - top + 1 };
  }

  // An independent whole-line browser raster, including joining and BiDi.
  // Positioned solely by TextMetrics. No atlas, UV or library measurements.
  function sample(text: string) {
    reference.clearRect(0, 0, width, height);
    const m = reference.measureText(text);
    const left = Math.min(0, -m.actualBoundingBoxLeft);
    const right = Math.max(m.width, m.actualBoundingBoxRight);
    const ascent = m.actualBoundingBoxAscent;
    const descent = m.actualBoundingBoxDescent;
    reference.fillText(text, (width - left - right) / 2, (height + ascent - descent) / 2);
    const halfX = Math.ceil((right - left) / 2);
    const halfY = Math.ceil((ascent + descent) / 2);
    const data = reference.getImageData(0, 0, width, height).data;
    return { halfX, halfY, ...signal(data, halfX, halfY) };
  }

  // Match contrast against the browser reference. Allow a small
  // translation for integer bearings and subpixel alignment after resolve.
  function compare(
    ink: Float32Array,
    { halfX, halfY }: ReturnType<typeof sample>,
    target: Float32Array,
  ) {
    let best = 0;
    for (let dy = -3; dy <= 3; dy++) {
      for (let dx = -3; dx <= 3; dx++) {
        let product = 0;
        let observed = 0;
        let expected = 0;
        for (let y = -halfY - 2; y <= halfY + 2; y++) {
          const offset = (y + height / 2) * width + width / 2;
          for (let x = -halfX - 3; x <= halfX + 3; x++) {
            const i = offset + x;
            const a = ink[i]!;
            const b = target[i + dy * width + dx]!;
            product += a * b;
            observed += a * a;
            expected += b * b;
          }
        }
        if (expected && observed) {
          best = Math.max(best, product / Math.sqrt(expected * observed));
        }
      }
    }
    return best;
  }

  const results = examples.map(({ text, kind, wrong, rtl }, index) => {
    resetTrace();
    engine.setLabels([
      { kind: 'corridor', id: 'long', text, priority: 2 },
      { kind: 'corridor', id: 'short', text, priority: 1 },
    ]);
    step();
    if (trace.labelDraws.length !== 2) {
      throw new Error('Expected ground and screen draws for ' + text);
    }
    const row = index * cellHeight;
    reference.direction = rtl ? 'rtl' : 'ltr';
    const line = sample(text);
    gallery.drawImage(
      reference.canvas,
      cellWidth / 2 - (width * dpr) / 4,
      row + cellHeight / 2 - (height * dpr) / 4,
      (width * dpr) / 2,
      (height * dpr) / 2,
    );
    const control = wrong === undefined ? undefined : sample(wrong);
    const passes = trace.labelDraws.map(({ rows }, pass) => {
      const screen = pass === 1;
      const cx = screen ? 592 : 272;
      // Use only the submitted plaque center to locate the screen crop.
      const cy = screen ? rows[12]! + rows[16]! / 2 : iso ? 176 : 256;
      gallery.drawImage(
        canvas,
        cx * dpr - cellWidth / 2,
        Math.round(cy * dpr) - cellHeight / 2,
        cellWidth,
        cellHeight,
        (pass + 1) * cellWidth,
        row,
        cellWidth,
        cellHeight,
      );
      // Undo the known camera basis, resampling resolved WebGL pixels at
      // two texels per CSS pixel. The gallery above keeps the native pixels.
      actual.setTransform(2 / dpr, 0, 0, 2 / dpr, width / 2, height / 2);
      if (iso && !screen) {
        const s = 1 / Math.sqrt(1.25);
        actual.transform(s / 2, -s / 2, s, s, 0, 0);
      }
      actual.drawImage(canvas, -cx * dpr, -cy * dpr);
      const data = actual.getImageData(0, 0, width, height).data;
      const measured = signal(data, line.halfX, line.halfY);
      const { ink, color, solid, spanX, spanY } = measured;
      return {
        kinds: rows.filter((_, i) => i % 11 === 10),
        score: compare(ink, line, line.ink),
        wrong: control && compare(ink, line, control.ink),
        color,
        solid,
        spanX,
        spanY,
      };
    });
    return {
      text,
      kind,
      passes,
      inkWidth: line.spanX,
      inkHeight: line.spanY,
      writes: trace.labelWrites.slice(),
    };
  });
  return { results, png: sheet.toDataURL().split(',')[1]! };
}

// Render each name twice on a flat field. The short corridor cannot fit any
// ground text. Its plaque has the same font size as the long corridor.
for (const dpr of [1, 2]) {
  test.describe('glyphs at DPR ' + dpr, () => {
    test.use({ deviceScaleFactor: dpr });
    for (const mode of ['plan', 'isometric'] as const) {
      test('matches full names in both passes and themes in ' + mode, async ({ page }) => {
        test.setTimeout(60_000);
        await openApp(page, 'scene=labels-sparse&names=multilingual');
        const fonts = await captureFonts(page);
        await runtimePage(page, { manual: true });
        await restoreFonts(page, fonts);
        await page.evaluate((viewMode) => {
          const { layout, scene, api, host, mount } = window.runtimeLab;
          host.style.width = '864px';
          host.style.height = '512px';
          const input = scene(0, 0);
          const world = api.Prisms;
          function flat(theme: 'dark' | 'light') {
            const palette = world.palettes[theme];
            const field = theme === 'dark' ? ([0, 0, 0, 1] as const) : ([1, 1, 1, 1] as const);
            return { ...palette, field, outline: field, hairline: field };
          }
          mount({
            viewMode,
            theme: 'light',
            worldPack: { ...world, palettes: { dark: flat('dark'), light: flat('light') } },
            scene: layout.packScene({
              ...input,
              fragments: [{ ...input.fragments[0]!, spanU: 32 }],
              corridors: [
                {
                  id: 'long',
                  points: [
                    { u: 1, v: 8 },
                    { u: 15, v: 8 },
                  ],
                },
                {
                  id: 'short',
                  points: [
                    { u: 17.95, v: 8 },
                    { u: 18.05, v: 8 },
                  ],
                },
              ],
            }),
          }).flyTo({ centerU: 13, centerV: 8, zoom: viewMode === 'plan' ? 32 : 64 }, 0);
        }, mode);
        await startFrames(page);
        expect(await page.evaluate(() => window.runtimeLab.engine.getStats().dpr)).toBe(dpr);
        const glyphs = new Set<string>();
        const hashes = new Set<number>();
        for (const theme of ['light', 'dark'] as const) {
          if (theme === 'dark') {
            await page.evaluate(() => window.runtimeLab.engine.setTheme('dark'));
          }
          const { results, png } = await page.evaluate(render, {
            examples,
            dpr,
            iso: mode === 'isometric',
            dark: theme === 'dark',
          });
          await writeFile(test.info().outputPath(theme + '.png'), Buffer.from(png, 'base64'));
          await writeFile(test.info().outputPath(theme + '.json'), JSON.stringify(results));
          for (const { text, kind, passes, inkWidth, inkHeight, writes } of results) {
            if (kind === 3) {
              // Shared 京 across two names and repeated う within one name
              // must reuse the glyph. Missing glyph boxes share a raster.
              const before = glyphs.size;
              for (const character of text) {
                glyphs.add(character);
              }
              expect(writes).toHaveLength(glyphs.size - before);
              for (const { atlas, hash } of writes) {
                expect(atlas).toBe('sdf');
                hashes.add(hash);
              }
              expect(hashes.size).toBe(glyphs.size);
            }
            const count = kind === 4 ? 1 : text.replaceAll(' ', '').length;
            const kinds = Array<number>(count).fill(kind);
            for (const [pass, proof] of passes.entries()) {
              const reason = JSON.stringify({ theme, text, pass, proof });
              expect(proof.kinds, reason).toEqual(pass ? [2, 1, ...kinds] : kinds);
              expect(proof.solid, reason).toBeGreaterThan(20);
              if (text.includes('🚀') || text.includes('❤️')) {
                expect(proof.color, reason).toBeGreaterThan(50);
              } else {
                expect(proof.color, reason).toBe(0);
              }
              if (kind !== 0) {
                // Allow one physical pixel on each edge after projection
                // and resampling back to two texels per CSS pixel.
                const tolerance = 4 / dpr;
                expect(proof.score, reason).toBeGreaterThan(0.8);
                expect(Math.abs(proof.spanX - inkWidth), reason).toBeLessThanOrEqual(tolerance);
                expect(Math.abs(proof.spanY - inkHeight), reason).toBeLessThanOrEqual(tolerance);
                if (proof.wrong !== undefined) {
                  expect(proof.score, reason).toBeGreaterThan(proof.wrong + 0.1);
                }
              }
            }
          }
        }
      });
    }
  });
}
