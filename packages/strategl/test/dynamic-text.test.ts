import { expect, it, vi } from 'vitest';
import { compileWorldPack, Prisms } from '../src/index.js';
import { packScene } from '../src/layout.js';
import { prepareScene } from '../src/runtime/scene.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { readLabelInput } from '../src/labels/owners.js';
import { prepareLabels } from '../src/labels/placement.js';
import { DynamicText } from '../src/labels/dynamic-text.js';
import { fontPixels, type Glyph } from '../src/labels/font.js';

function fixture() {
  let last = '';
  const reads: number[] = [];
  const ctx = {
    fail: '',
    clipped: '',
    empty: '',
    substitute: false,
    direction: '',
    measureText(text: string) {
      const width = text.length * 20;
      return {
        width,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: width,
        actualBoundingBoxAscent: 22,
        actualBoundingBoxDescent: 5,
      };
    },
    clearRect() {
      last = '';
    },
    fillText(text: string) {
      last = text;
    },
    getImageData(_x: number, _y: number, width: number, height: number) {
      if (last === this.fail) {
        throw new Error('Bad raster');
      }
      const data = new Uint8ClampedArray(width * height * 4);
      reads.push(data.byteLength);
      const pixel =
        last === this.clipped ? 0 : width * 12 + (this.substitute && last.length > 1 ? 14 : 12);
      if (last !== this.empty) {
        data.set([255, 128, 64, 128], pixel * 4);
      }
      return { data };
    },
  };
  const bdi = { textContent: '', matches: () => true };
  const canvas = { width: 0, height: 0, getContext: () => ctx };
  const ownerDocument = { createElement: (tag: string) => (tag === 'canvas' ? canvas : bdi) };
  const text = new DynamicText({ ownerDocument } as unknown as HTMLElement, vi.fn());
  const out: Glyph[] = [];
  function reserve(name: string) {
    const line = text.measure(name, 16)!;
    return text.reserve(line, out);
  }
  return { text, ctx, canvas, bdi, reads, reserve, out };
}

function roads(count: number) {
  const { text, reads } = fixture();
  const corridors = Array.from({ length: count }, (_, i) => ({
    id: 'r' + i,
    points: [
      { u: 0, v: 0 },
      { u: 32, v: 0 },
    ],
  }));
  const snapshot = packScene({
    origin: { u: 0, v: 0 },
    containers: [],
    fragments: [],
    nodes: [],
    landmarks: [],
    placements: [],
    edges: [],
    routes: [],
    corridors,
  });
  const scene = prepareScene(snapshot, compileWorldPack(Prisms), 'map');
  const input = readLabelInput(
    corridors.map(({ id }) => ({
      id,
      kind: 'corridor',
      text: '北京',
      priority: 1,
    })),
    snapshot,
  );
  const labels = prepareLabels(input, scene)!;
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 16,
    centerV: 0,
    widthCss: 400,
    heightCss: 200,
    zoom: 1,
  });
  const chunks = snapshot.chunks.map((_, i) => i);
  function paint(gap: number) {
    // At two texels per CSS pixel, the 50-texel line spans 25 CSS pixels.
    camera.flyTo({ centerU: 16, centerV: 0, zoom: (12.5 + gap) / 16 }, 0);
    const batch = labels.prepare(
      { visitPages() {} },
      { camera, background: [0, 0, 0, 1], chunks: [] },
      { masks: [], maskCount: 0 },
      chunks,
      'full',
      undefined,
      Infinity,
      text,
    );
    labels.commit();
    text.release();
    return [batch.groundCount, batch.screenCount];
  }
  return { text, reads, paint };
}

it('shapes coincident names once per font revision before collision checks', () => {
  const { text, reads, paint } = roads(1024);
  const measure = vi.spyOn(text, 'measure');
  expect(paint(5)).toEqual([2, 0]);
  expect(paint(5)).toEqual([2, 0]);
  expect(measure).toHaveBeenCalledTimes(1);
  expect(reads).toHaveLength(4);
  vi.spyOn(text, 'revision', 'get').mockReturnValue(1);
  expect(paint(5)).toEqual([2, 0]);
  expect(measure).toHaveBeenCalledTimes(2);
  expect(reads).toHaveLength(8);
  text.dispose();
});

it('preserves placement history without emitting a plaque on failed admission', () => {
  const { text, paint } = roads(1);
  expect(paint(5)).toEqual([2, 0]);
  expect(paint(3)).toEqual([2, 0]);
  vi.spyOn(text, 'reserve').mockReturnValueOnce(false);
  expect(paint(3)).toEqual([0, 0]);
  expect(paint(3)).toEqual([2, 0]);
  text.dispose();
});

it('keeps whole shaped strings, reuses both ink variants and drops unowned runs', () => {
  const { text, ctx, bdi, reads, reserve } = fixture();
  const name = '  محطة 12 👩‍🚀  ';
  for (const lightInk of [true, false, true]) {
    text.begin(lightInk);
    expect(reserve(name)).toBe(true);
    expect(bdi.textContent).toBe('');
    expect(ctx.direction).toBe('rtl');
    expect(text.runs!.tiles).toHaveLength(1);
    expect(text.runs!.tiles[0]!.key).toBe(name);
    text.release();
  }
  const i = (12 * 1024 + 12) * 4;
  expect([...text.runs!.pixels.slice(i, i + 4)]).toEqual([128, 28, 7, 128]);
  expect(reads).toHaveLength(2);
  text.retain([]);
  expect(text.runs!.get(name, 0)).toBeUndefined();
  expect(text.runs!.get(name, 2)).toBeUndefined();
  text.dispose();
});

it('rejects a complete CJK candidate on the last bad mask, preserving earlier pins', () => {
  const { text, ctx, reserve, out } = fixture();
  const line = text.measure('北京北', 16)!;
  expect(line.kind).toBe(3);
  expect(reserve('中')).toBe(true);
  ctx.fail = '京';
  expect(text.reserve(line, out)).toBe(false);
  expect(text.sdf!.get('北'.charCodeAt(0), 0)).toBeUndefined();
  expect(text.sdf!.tiles.map((t) => t.key)).toEqual(['中'.charCodeAt(0)]);
  ctx.fail = '';
  expect(text.reserve(line, out)).toBe(true);
  expect(out[0]!.u0).toBe(out[2]!.u0);
  expect(text.sdf!.tiles).toHaveLength(3);
  ctx.substitute = true;
  expect(text.measure('北京', 16)!.kind).toBe(4);
  for (const name of ['東京 2', 'は\u3099', 'Á', '🪐', '👩🏽‍🚀', '🇨🇦', '한']) {
    expect(text.measure(name, 16)!.kind).toBe(4);
  }
  ctx.clipped = '🪐';
  ctx.empty = '\u200d';
  expect(reserve(ctx.clipped)).toBe(false);
  expect(reserve(ctx.empty)).toBe(false);
  expect(text.runs).toBeUndefined();
  expect(text.measure('站'.repeat(60), 16)).toBeUndefined();
  text.dispose();
});

it('skips raster work for a whole word or strip that cannot fit among pinned entries', () => {
  const { text, reads, reserve, out } = fixture();
  const word = text.measure('東京', 16)!;
  const run = text.measure('é'.repeat(28), 16)!;
  for (let frame = 0; frame < 2; frame++) {
    text.begin(false);
    for (let i = 0; i < 255; i++) {
      expect(reserve(String.fromCharCode(0x5200 + i))).toBe(true);
    }
    for (let i = 0; i < 16; i++) {
      expect(reserve('é'.repeat(27) + i.toString(16))).toBe(true);
    }
    expect(text.reserve(word, out)).toBe(false);
    expect(text.reserve(run, out)).toBe(false);
    expect(reads).toHaveLength(2 + 255 + 16);
    text.release();
  }
  expect(text.reserve(word, out)).toBe(true);
  expect(text.reserve(run, out)).toBe(true);
  expect(reads).toHaveLength(2 + 255 + 16 + 3);
  text.dispose();
});

it('remembers empty and unsafe masks until the ink or measurement changes', () => {
  const { text, reads, ctx, out } = fixture();
  ctx.clipped = '京';
  ctx.empty = 'é';
  const glyph = text.measure(ctx.clipped, 16)!;
  const run = text.measure(ctx.empty, 16)!;
  for (const light of [false, false, true, true]) {
    text.begin(light);
    expect(text.reserve(glyph, out)).toBe(false);
    expect(text.reserve(run, out)).toBe(false);
    expect(reads).toHaveLength(light ? 3 : 2);
    text.release();
  }
  ctx.clipped = ctx.empty = '';
  expect(text.reserve(text.measure('京', 16)!, out)).toBe(true);
  expect(text.reserve(text.measure('é', 16)!, out)).toBe(true);
  text.dispose();
});

it('bounds unique CPU pixel stores across cold delivery, warm reuse and disposal', () => {
  const { text, canvas, reserve, reads } = fixture();
  const owned = () => {
    const buffers = new Set<ArrayBufferLike>();
    for (const obj of [text, text.sdf, text.runs, text['distance']]) {
      if (!obj) {
        continue;
      }
      for (const field of Object.values(obj) as unknown[]) {
        if (ArrayBuffer.isView(field)) {
          buffers.add(field.buffer);
        }
      }
    }
    return [...buffers].reduce(
      (bytes, buffer) => bytes + buffer.byteLength,
      canvas.width * canvas.height * 4,
    );
  };
  expect(owned()).toBe(0);
  for (let i = 0; i < 8; i++) {
    expect(reserve(String.fromCharCode(0x4e00 + i))).toBe(true);
    expect(reserve('é00' + i)).toBe(true);
  }
  const decode = vi.spyOn(globalThis, 'atob');
  const shared = fontPixels().byteLength;
  const temporary = (decode.mock.results[0]!.value as string).length;
  decode.mockRestore();
  const resident = owned() + shared;
  expect(resident).toBe(7039240);
  expect(resident + Math.max(temporary, ...reads)).toBe(7377928);
  expect(resident + 2 * canvas.width * canvas.height * 4).toBeLessThan(8 * 1024 * 1024);
  text.release();
  expect(reserve('一')).toBe(true);
  expect(reserve('é000')).toBe(true);
  expect(reads).toHaveLength(16);
  expect(owned() + shared).toBe(resident);
  text.dispose();
  expect(owned()).toBe(0);
});
