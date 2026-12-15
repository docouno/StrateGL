import { expect, it, vi } from 'vitest';
import { watchFonts } from '../src/labels/font-watch.js';

function face(family: string, status: FontFaceLoadStatus = 'loading') {
  let release!: () => void;
  let fail!: () => void;
  const loaded = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = () => reject(new Error('Missing face'));
  });
  const read = vi.fn(() => loaded);
  return {
    family,
    status,
    read,
    get loaded() {
      return read();
    },
    settle(result: 'loaded' | 'error' = 'loaded') {
      this.status = result;
      if (result === 'loaded') {
        release();
      } else {
        fail();
      }
    },
  };
}

function fixture(fontFamily: string, ...initial: ReturnType<typeof face>[]) {
  const events = new EventTarget();
  const fonts = Object.assign(new Set(initial), {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: vi.fn(events.removeEventListener.bind(events)),
  });
  const getComputedStyle = vi.fn(() => ({ fontFamily }));
  const ownerDocument = { fonts, defaultView: { getComputedStyle } };
  const invalidate = vi.fn();
  const watch = watchFonts({ ownerDocument } as unknown as HTMLElement, invalidate);
  const signal = (type: string) => events.dispatchEvent(new Event(type));
  return { watch, invalidate, fonts, signal, getComputedStyle };
}

it('responds to a map face before the document settles and ignores late reports', async () => {
  const map = face('Map, Regular');
  const unrelated = face('Regular');
  const ready = face('B', 'loaded');
  const family = '"MAP, regular", B, sans-serif';
  const { watch, signal, invalidate, getComputedStyle } = fixture(family, map, unrelated, ready);
  signal('loading');
  watch.refresh();
  expect(watch.family).toBe(family);
  expect(watch.revision).toBe(0);
  expect(map.read).toHaveBeenCalledTimes(1);
  expect(unrelated.read).not.toHaveBeenCalled();
  map.settle();
  await Promise.resolve();
  expect(watch.revision).toBe(1);
  expect(invalidate).toHaveBeenCalledTimes(1);
  unrelated.settle();
  signal('loadingdone');
  watch.refresh();
  expect(invalidate).toHaveBeenCalledTimes(1);
  expect(getComputedStyle).toHaveBeenCalledTimes(1);
  watch.dispose();
});

it('observes future loads and counts simultaneous outcomes once, including failures', async () => {
  const dormant = face('Map', 'unloaded');
  const { watch, fonts, signal, invalidate } = fixture('Map', dormant);
  dormant.status = 'loading';
  signal('loading');
  dormant.settle('error');
  await Promise.resolve();
  signal('loadingdone');
  signal('loadingerror');
  expect(watch.revision).toBe(1);
  expect(dormant.read).toHaveBeenCalledTimes(1);
  const a = face('Map');
  const b = face('Map');
  fonts.add(a).add(b);
  signal('loading');
  a.settle();
  b.settle('error');
  await Promise.resolve();
  signal('loadingdone');
  signal('loadingerror');
  expect(watch.revision).toBe(2);
  expect(invalidate).toHaveBeenCalledTimes(2);
  watch.dispose();
});

it('takes the current face state on restore without a redundant frame', async () => {
  const map = face('Map');
  const { watch, invalidate, signal, fonts } = fixture('Map', map);
  map.settle();
  watch.refresh();
  expect(watch.revision).toBe(1);
  await Promise.resolve();
  signal('loadingdone');
  fonts.add(face('Map', 'loaded'));
  watch.refresh();
  expect(watch.revision).toBe(2);
  signal('loadingdone');
  expect(invalidate).not.toHaveBeenCalled();
  watch.dispose();
});

it('disconnects event listeners and unresolved promises on disposal', async () => {
  const map = face('sans-serif');
  const { watch, signal, invalidate, fonts } = fixture('', map);
  expect(watch.family).toBe('sans-serif');
  expect(map.read).toHaveBeenCalledTimes(1);
  watch.dispose();
  expect(fonts.removeEventListener).toHaveBeenCalledTimes(3);
  map.settle('error');
  await Promise.resolve();
  signal('loadingerror');
  watch.refresh();
  expect(invalidate).not.toHaveBeenCalled();
  expect(watch.revision).toBe(0);
});

it('sees silent replacements, reordering and removal before a draw', () => {
  const unrelated = face('Other', 'loaded');
  const first = face('Map', 'loaded');
  const second = face('Map', 'loaded');
  const extra = face('Map', 'loaded');
  const { fonts, watch, signal, invalidate } = fixture('Map', unrelated, first);
  fonts.delete(first);
  fonts.add(second);
  watch.refresh();
  expect(watch.revision).toBe(1);
  fonts.delete(unrelated);
  fonts.add(extra);
  watch.refresh();
  expect(watch.revision).toBe(2);
  fonts.delete(second);
  fonts.add(second);
  watch.refresh();
  expect(watch.revision).toBe(3);
  fonts.delete(second);
  watch.refresh();
  expect(watch.revision).toBe(4);
  fonts.add(unrelated);
  watch.refresh();
  signal('loadingdone');
  expect(watch.revision).toBe(4);
  expect(invalidate).not.toHaveBeenCalled();
  watch.dispose();
});

it('rechecks the family of a reinstalled face without observing its promise twice', async () => {
  const map = face('Staging');
  const { fonts, watch, signal, invalidate } = fixture('Map, Alternate', map);
  expect(map.read).not.toHaveBeenCalled();
  for (const name of ['Map', 'Staging', 'Map']) {
    fonts.delete(map);
    map.family = name;
    fonts.add(map);
    signal('loading');
  }
  expect(map.read).toHaveBeenCalledTimes(1);
  expect(invalidate).not.toHaveBeenCalled();
  map.settle();
  await Promise.resolve();
  signal('loadingdone');
  expect(invalidate).toHaveBeenCalledTimes(1);
  expect(watch.revision).toBe(1);
  for (const name of ['Alternate', 'Other', 'Map']) {
    map.family = name;
    watch.refresh();
  }
  signal('loadingdone');
  expect(watch.revision).toBe(4);
  expect(invalidate).toHaveBeenCalledTimes(1);
  watch.dispose();
});
