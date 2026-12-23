import { afterEach, expect, it, vi } from 'vitest';
import { questionStore, type Question } from './state.js';

const key = 'strategl.workbench.shared-corridors.question';
const has = (id: string) => ['hall', 'tower'].includes(id);
const saved: Question = {
  enabled: true,
  targets: ['hall', 'tower'],
  placement: { kind: 'map', u: -0.125, v: 2 ** 30 + 0.125 },
  column: true,
  orientation: 'isometric',
  size: 'icon',
  action: 'external',
};

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it('restores exactly the committed presentation, placement and explicit IDs in a new host', () => {
  const write = vi.spyOn(Storage.prototype, 'setItem');
  const store = questionStore();
  const first = store.read(has);
  expect(first).toEqual({
    warning: null,
    question: {
      enabled: false,
      targets: [],
      placement: { kind: 'auto' },
      column: false,
      orientation: 'upright',
      size: 'card',
      action: 'details',
    },
  });
  expect(write).not.toHaveBeenCalled();
  store.save(saved);
  expect(write).toHaveBeenCalledExactlyOnceWith(key, JSON.stringify(saved));
  expect(questionStore().read(has)).toEqual({ question: saved, warning: null });
});

it.each([
  '{',
  'null',
  '[]',
  '{"enabled":true}',
  ...[
    { enabled: 1 },
    { targets: ['tower', 'hall'] },
    { targets: ['hall', 'hall'] },
    { targets: ['unknown'] },
    { targets: [1] },
    { targets: 'hall' },
    { orientation: 'flat' },
    { size: 'badge' },
    { column: 0 },
    { action: 'edit' },
    { url: 'https://example.com' },
    { lines: true },
    { placement: { kind: 'auto', v: 0 } },
    { placement: { kind: 'map', u: 1 } },
    { placement: { kind: 'map', u: null, v: 1 } },
    { placement: { kind: 'map', u: 1, v: Number.MAX_VALUE } },
    { placement: { kind: 'map', u: 1, v: 2, z: 0 } },
    { placement: null },
  ].map((patch) => JSON.stringify({ ...saved, ...patch })),
])('rejects invalid data without rewriting %s', (raw) => {
  localStorage.setItem(key, raw);
  const { question, warning } = questionStore().read(has);
  expect(question).toMatchObject({ enabled: false, targets: [], placement: { kind: 'auto' } });
  expect(warning).toContain('Invalid');
  expect(localStorage.getItem(key)).toBe(raw);
});

it('keeps unsaved edits for the page and reports storage recovery on the next change', () => {
  const store = questionStore();
  vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
    throw new Error('Denied');
  });
  expect(store.read(has).warning).toContain('reload');
  const edit = store.save(saved);
  expect(edit.warning).toContain('reload');
  expect(store.read(has).question).toEqual(saved);
  vi.restoreAllMocks();
  expect(store.save({ ...saved, column: false }).warning).toBeNull();
  expect(questionStore().read(has).question).toEqual({ ...saved, column: false });
});
