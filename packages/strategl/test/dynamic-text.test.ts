import { expect, it, vi } from 'vitest';
import { compileWorldPack, Prisms } from '../src/index.js';
import { packScene } from '../src/layout.js';
import { prepareScene } from '../src/runtime/scene.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { bindOwners, readLabelInput } from '../src/labels/owners.js';
import { createLabelPlacer } from '../src/labels/placement.js';
import { Atlas } from '../src/labels/atlas.js';
import { DynamicText } from '../src/labels/dynamic-text.js';
import { fontPixels } from '../src/labels/font-pixels.js';
import type { Glyph } from '../src/labels/font.js';

function fixture() {
  let last = '';
  const reads: number[] = [];
  const ctx = {
    lost: false,
    isContextLost() {
      return this.lost;
    },
    textAlign: 'start',
    textBaseline: 'top',
    fail: '',
    clipped: '',
    empty: '',
    substitute: false,
    direction: '',
    advance: 20,
    measureText(text: string) {
      const width = text.length * this.advance;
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
      if (!this.lost && last !== this.empty) {
        data.set([255, 128, 64, 128], pixel * 4);
      }
      return { data };
    },
  };
  const bdi = { textContent: '', matches: () => true };
  const canvas = { width: 0, height: 0, getContext: (): typeof ctx | null => ctx };
  const ownerDocument = { createElement: (tag: string) => (tag === 'canvas' ? canvas : bdi) };
  const text = new DynamicText({ ownerDocument } as unknown as HTMLElement, vi.fn());
  const out: Glyph[] = [];
  function reserve(name: string) {
    const line = text.measure(name, 16, 'shape')!;
    return text.reserve(line, out);
  }
  return { text, ctx, canvas, bdi, ownerDocument, reads, reserve, out };
}

function corridor(id: string, u: number, v: number, halfLength: number) {
  return {
    id,
    points: [
      { u: u - halfLength, v },
      { u: u + halfLength, v },
    ],
  };
}

function roadScene(
  corridors: ReturnType<typeof corridor>[],
  name: (i: number) => string,
  camera: ReturnType<typeof createViewportCamera>,
) {
  const { text, reads, ctx, canvas } = fixture();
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
    corridors.map(({ id }, i) => ({
      id,
      kind: 'corridor',
      text: name(i),
      priority: 1,
    })),
    snapshot,
  );
  const labels = bindOwners(input!, scene);
  const placer = createLabelPlacer();
  const chunks = snapshot.chunks.map((_, i) => i);
  function draw(light: boolean) {
    const batch = placer.prepare(
      labels,
      { visitPages() {} },
      { camera, background: light ? [1, 1, 1, 1] : [0, 0, 0, 1], chunks: [] },
      { masks: [], maskCount: 0 },
      chunks,
      'full',
      undefined,
      Infinity,
      text,
    );
    placer.commit();
    text.release();
    return [batch.groundCount, batch.screenCount];
  }
  return { text, ctx, canvas, reads, draw };
}

function roads(count: number, name: (i: number) => string = () => '北京', step = 0, shift = 0) {
  const corridors = Array.from({ length: count }, (_, i) =>
    corridor('r' + i, 16 + (i ? shift : 0), i * step, 16),
  );
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 16,
    centerV: ((count - 1) * step) / 2,
    widthCss: 400,
    heightCss: 200,
    zoom: 1,
  });
  const scene = roadScene(corridors, name, camera);
  function paint(gap: number, centerU = 16) {
    // At two texels per CSS pixel, the 50-texel line spans 25 CSS pixels.
    camera.flyTo({ centerU, centerV: ((count - 1) * step) / 2, zoom: (12.5 + gap) / 16 }, 0);
    return scene.draw(false);
  }
  return { ...scene, paint };
}

it.each(['hide', 'revoke', 'dispose'])(
  'stops passing a name to the canvas after %s interrupts shaping',
  (change) => {
    const { ctx, text, reads } = fixture();
    text.begin(false);
    expect(text.measure('東京駅', 16, 'bounds')?.needsComparison).toBe(true);
    const native = ctx.measureText.bind(ctx);
    const measure = vi.spyOn(ctx, 'measureText').mockImplementationOnce((name) => {
      const bounds = native(name);
      if (change === 'dispose') {
        text.dispose();
      } else if (change === 'revoke') {
        text.retain(undefined);
      } else {
        text.cancel();
      }
      return bounds;
    });
    const fill = vi.spyOn(ctx, 'fillText');
    expect(text.measure('東京駅', 16, 'shape')).toBeNull();
    expect(measure).toHaveBeenCalledExactlyOnceWith('東京駅');
    expect(fill).not.toHaveBeenCalled();
    expect(reads).toEqual([]);
  },
);

it('abandons a glyph or split comparison before reading more pixels after cancellation', () => {
  for (const name of ['京', '東京駅', '駅 A']) {
    const { ctx, text, reserve } = fixture();
    text.begin(false);
    const fill = vi.spyOn(ctx, 'fillText').mockImplementationOnce(() => text.cancel());
    const read = vi.spyOn(ctx, 'getImageData');
    if (name === '東京駅') {
      expect(text.measure(name, 16, 'shape')).toBeNull();
    } else {
      expect(reserve(name)).toBe(false);
    }
    expect(fill).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
  }
});

it.each(['probe', 'read'])(
  'keeps the ground position on a failed quota retry during %s',
  (failure) => {
    const camera = createViewportCamera({
      mode: 'isometric',
      widthCss: 400,
      heightCss: 330,
      centerU: 0,
      centerV: 0,
      zoom: 32,
    });
    const wide = 'é'.repeat(11);
    const { text, ctx, draw } = roadScene(
      [corridor('a', -13.625, -2.125, 0.5), corridor('b', 3.75, -3.625, 8)],
      (i) => (i ? wide : 'AB'),
      camera,
    );
    expect(draw(false)).toEqual([1, 0]);
    // The left plaque enters. The retained ground box exceeds the quota,
    // but a fresh screen box fits. Switching ink needs a new tile.
    camera.panBy(4, 0);
    ctx.lost = failure === 'probe';
    ctx.fail = failure === 'read' ? wide : '';
    expect(draw(true)).toEqual([0, 4]);
    ctx.fail = '';
    ctx.lost = false;
    // Remove the plaque. Only the retention margin fits at the right edge.
    camera.panBy(0, -40);
    expect(draw(true)).toEqual([1, 0]);
    expect(draw(true)).toEqual([1, 0]);
    text.dispose();
  },
);

it('shares a measurement across separate visible anchors at each revision', () => {
  const { text, reads, paint } = roads(3, undefined, 16);
  const measure = vi.spyOn(text, 'measure');
  expect(paint(50)).toEqual([6, 0]);
  expect(paint(50)).toEqual([6, 0]);
  expect(measure.mock.calls.map((call) => call[2])).toEqual(['bounds', 'shape']);
  expect(reads).toHaveLength(4);
  vi.spyOn(text, 'revision', 'get').mockReturnValue(1);
  expect(paint(50)).toEqual([6, 0]);
  expect(measure).toHaveBeenCalledTimes(4);
  expect(reads).toHaveLength(8);
  text.dispose();
});

it('skips shaping different names at an already covered anchor', () => {
  const { text, reads, paint } = roads(1024, (i) => '北' + String.fromCharCode(0x5100 + i));
  expect(paint(5)).toEqual([2, 0]);
  expect(reads).toHaveLength(4);
  vi.spyOn(text, 'revision', 'get').mockReturnValue(1);
  expect(paint(5)).toEqual([2, 0]);
  expect(reads).toHaveLength(8);
  text.dispose();
});

it('defers pixel comparisons for names near a viewport edge or an occupied box', () => {
  const { text, reads, paint } = roads(1024, (i) => '北' + String.fromCharCode(0x5100 + i), 0, 20);
  // At unit zoom the rightmost anchor is 10 px from the left edge.
  expect(paint(3.5, 226)).toEqual([0, 0]);
  expect(reads).toHaveLength(0);
  // The other anchors are free, but neither a ground nor a screen box fits.
  expect(paint(5)).toEqual([2, 0]);
  expect(paint(5)).toEqual([2, 0]);
  expect(reads).toHaveLength(4);
  text.dispose();
});

it('retries a missing canvas once per requested frame without poisoning any names', () => {
  const { text, canvas, reads, paint } = roads(1024, (i) => '北' + String.fromCharCode(0x5100 + i));
  const context = vi
    .spyOn(canvas, 'getContext')
    .mockReturnValueOnce(null)
    .mockReturnValueOnce(null);
  expect(paint(5)).toEqual([0, 0]);
  expect(paint(5)).toEqual([0, 0]);
  expect(context).toHaveBeenCalledTimes(2);
  expect(paint(5)).toEqual([2, 0]);
  expect(context).toHaveBeenCalledTimes(3);
  expect(reads).toHaveLength(4);
  text.dispose();
});

it('uses a functioning canvas even when the host cannot report context loss', () => {
  const { ctx, text, reserve } = fixture();
  Reflect.deleteProperty(ctx, 'isContextLost');
  for (const name of ['京', '北京', 'é', 'Á', '👩‍🚀', 'محطة A 12']) {
    expect(reserve(name)).toBe(true);
  }
  text.dispose();
});

it.each(['京', 'é'])(
  'checks a cold %s tile with cached bounds before applying the area limit',
  (name) => {
    const { ctx, text, paint } = roads(3, (i) => (i === 1 ? name.repeat(16) : 'I'), 10);
    expect(paint(50)).toEqual([1, 0]);
    ctx.lost = true;
    expect(paint(90)).toEqual([2, 0]);
    expect(paint(50)).toEqual([2, 0]);
    expect(paint(50)).toEqual([2, 0]);
    ctx.lost = false;
    expect(paint(50)).toEqual([1, 0]);
    text.dispose();
  },
);

it('skips repeated prefixes when different names share a glyph that failed this frame', () => {
  const { ctx, text, paint } = roads(1024, (i) => '北京' + String.fromCharCode(0x5100 + i));
  const read = vi.spyOn(ctx, 'getImageData');
  ctx.fail = '京';
  expect(paint(5)).toEqual([0, 0]);
  read.mockClear();
  expect(paint(5)).toEqual([0, 0]);
  expect(read).toHaveBeenCalledTimes(2);
  ctx.fail = '';
  read.mockClear();
  expect(paint(5)).toEqual([0, 5]);
  expect(paint(5)).toEqual([0, 5]);
  expect(read).toHaveBeenCalledTimes(3);
  text.dispose();
});

it.each(['京', '北京', 'é', 'محطة A 12'])(
  'discards a transparent read during context loss and restores text state for %s',
  (name) => {
    const { ctx, text, paint } = roads(1, () => name);
    const read = ctx.getImageData.bind(ctx);
    vi.spyOn(ctx, 'getImageData').mockImplementationOnce((...args) => {
      ctx.lost = true;
      return read(...args);
    });
    expect(paint(60)).toEqual([0, 0]);
    ctx.lost = false;
    ctx.textAlign = 'start';
    ctx.textBaseline = 'top';
    expect(paint(60)).toEqual([name === '北京' ? 2 : 1, 0]);
    expect(ctx.textAlign).toBe('left');
    expect(ctx.textBaseline).toBe('alphabetic');
    text.dispose();
  },
);

it('does not cache invalid bounds measured during context loss', () => {
  const { ctx, text, paint } = roads(1);
  ctx.lost = true;
  ctx.advance = 0;
  expect(paint(5)).toEqual([0, 0]);
  ctx.lost = false;
  ctx.advance = 20;
  expect(paint(5)).toEqual([2, 0]);
  text.dispose();
});

it('excludes missing tiles from the area cutoff when the context is known to be lost', () => {
  const { ctx, text, reserve } = fixture();
  const names = ['京', 'é', '北', 'è'].map((name) => text.measure(name, 16, 'shape')!);
  expect(reserve('京')).toBe(true);
  expect(reserve('é')).toBe(true);
  text.release();
  text.begin(false);
  ctx.lost = true;
  expect(text.measure('字', 16, 'bounds')).toBeNull();
  expect(names.map((line) => text.reserve(line, null))).toEqual([true, true, false, false]);
  text.dispose();
});

it('continues drawing resident names during a raster context loss', () => {
  const { ctx, text, paint } = roads(2, (i) => (i ? 'é' : '京'), 16);
  ctx.fail = 'é';
  expect(paint(50)).toEqual([1, 0]);
  ctx.fail = '';
  ctx.lost = true;
  expect(paint(50)).toEqual([1, 0]);
  ctx.lost = false;
  expect(paint(50)).toEqual([2, 0]);
  text.dispose();
});

it.each([
  { name: '北京北', fail: '京', calls: 2 },
  { name: '北京', fail: '京', calls: 2 },
  { name: 'é', fail: 'é', calls: 1 },
])(
  'shares a transient failure of $name across all owners until the next frame',
  ({ name, fail, calls }) => {
    const { ctx, text, paint } = roads(1024, () => name);
    const read = vi.spyOn(ctx, 'getImageData');
    ctx.fail = fail;
    expect(paint(5)).toEqual([0, 0]);
    read.mockClear();
    expect(paint(5)).toEqual([0, 0]);
    expect(read).toHaveBeenCalledTimes(calls);
    ctx.fail = '';
    expect(paint(5)).not.toEqual([0, 0]);
    text.dispose();
  },
);

it('retains the placement margin on a transient measurement failure after a font change', () => {
  const { text, ctx, paint } = roads(1);
  expect(paint(5)).toEqual([2, 0]);
  expect(paint(3)).toEqual([2, 0]);
  vi.spyOn(text, 'revision', 'get').mockReturnValue(1);
  ctx.fail = '北京';
  expect(paint(3)).toEqual([0, 0]);
  ctx.fail = '';
  expect(paint(3)).toEqual([2, 0]);
  text.dispose();
});

it('does not let an impossible reservation set the area cutoff', () => {
  const { text, reads, paint } = roads(3, (i) => ['é', 'é'.repeat(20), 'I'][i]!, 16);
  // A wide plaque exceeds the remaining area. It can stop admission only
  // if the run would actually fit in the atlas.
  expect(paint(50)).toEqual([1, 0]);
  text.runs = new Atlas(4, 1);
  expect(paint(50)).toEqual([2, 0]);
  expect(reads).toHaveLength(2);
  text.dispose();
});

it('retries a transient read failure while comparing independent CJK masks', () => {
  const { text, ctx, paint } = roads(1);
  ctx.fail = '北京';
  expect(paint(5)).toEqual([0, 0]);
  ctx.fail = '';
  expect(paint(5)).toEqual([2, 0]);
  text.dispose();
});

it.each(['京', 'é'])('discards a raster taken before a synchronous font change for %s', (name) => {
  const { text, ctx, reads, out, ownerDocument } = fixture();
  const events = new EventTarget();
  const fonts = Object.assign(new Set(), {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  });
  Object.assign(ownerDocument, { fonts });
  const read = ctx.getImageData.bind(ctx);
  vi.spyOn(ctx, 'getImageData').mockImplementationOnce((...args) => {
    const image = read(...args);
    ctx.advance = 40;
    fonts.add({ family: 'sans-serif', status: 'loaded' });
    events.dispatchEvent(new Event('loadingdone'));
    return image;
  });
  text.begin(false);
  expect(text.reserve(text.measure(name, 16, 'shape')!, out)).toBe(false);
  text.release();
  text.begin(false);
  const line = text.measure(name, 16, 'shape')!;
  expect(text.reserve(line, out)).toBe(true);
  expect(reads).toHaveLength(2);
  expect(out[0]!.right - out[0]!.left).toBe(50 / 32);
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
  text.retain(undefined);
  expect(text.runs!.get(name, 0)).toBeUndefined();
  expect(text.runs!.get(name, 2)).toBeUndefined();
  text.dispose();
});

it('rejects a complete CJK candidate on the last bad mask, preserving earlier pins', () => {
  const { text, ctx, reserve, out } = fixture();
  const line = text.measure('北京北', 16, 'shape')!;
  expect(line.kind).toBe(3);
  expect(reserve('中')).toBe(true);
  ctx.fail = '京';
  expect(text.reserve(line, out)).toBe(false);
  expect(text.sdf!.get('北'.charCodeAt(0), 0)).toBeUndefined();
  expect(text.sdf!.tiles.map((t) => t.key)).toEqual(['中'.charCodeAt(0)]);
  ctx.fail = '';
  expect(text.reserve(line, out)).toBe(false);
  expect(text.reserve(text.measure('京', 18, 'shape')!, out)).toBe(true);
  text.release();
  text.begin(false);
  expect(reserve('中')).toBe(true);
  expect(text.reserve(line, out)).toBe(true);
  expect(out[0]!.u0).toBe(out[2]!.u0);
  expect(text.sdf!.tiles).toHaveLength(3);
  ctx.substitute = true;
  expect(text.measure('北京', 16, 'shape')!.kind).toBe(4);
  for (const name of ['東京 2', 'は\u3099', 'Á', '🪐', '👩🏽‍🚀', '🇨🇦', '한']) {
    expect(text.measure(name, 16, 'shape')!.kind).toBe(4);
  }
  ctx.clipped = '🪐';
  ctx.empty = '\u200d';
  expect(reserve(ctx.clipped)).toBe(false);
  expect(reserve(ctx.empty)).toBe(false);
  expect(text.runs).toBeUndefined();
  expect(text.measure('站'.repeat(60), 16, 'shape')).toBeUndefined();
  text.dispose();
});

it('skips raster work for a whole word or strip that cannot fit among pinned entries', () => {
  const { text, reads, reserve, out } = fixture();
  const word = text.measure('東京', 16, 'shape')!;
  const run = text.measure('é'.repeat(28), 16, 'shape')!;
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
  const glyph = text.measure(ctx.clipped, 16, 'shape')!;
  const run = text.measure(ctx.empty, 16, 'shape')!;
  for (const light of [false, false, true, true]) {
    text.begin(light);
    expect(text.reserve(glyph, out)).toBe(false);
    expect(text.reserve(run, out)).toBe(false);
    expect(reads).toHaveLength(light ? 3 : 2);
    text.release();
  }
  ctx.clipped = ctx.empty = '';
  expect(text.reserve(text.measure('京', 16, 'shape')!, out)).toBe(true);
  expect(text.reserve(text.measure('é', 16, 'shape')!, out)).toBe(true);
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
