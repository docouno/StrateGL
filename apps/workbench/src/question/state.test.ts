import { afterEach, expect, it, vi } from 'vitest';
import { initialQuestion, QUESTION_STORAGE_KEY, questionStore, type Question } from './state.js';

const saved: Question = {
  enabled: true,
  source: { kind: 'fixed' },
  fixedTargets: ['audit', 'requests', 'returns'],
  countMode: 'complete',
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

it('restores exact committed state and rejects the removed legacy schema without migration', () => {
  const write = vi.spyOn(Storage.prototype, 'setItem');
  const store = questionStore();
  expect(store.read()).toEqual({ warning: null, question: initialQuestion });
  expect(write).not.toHaveBeenCalled();

  store.save(saved);
  expect(write).toHaveBeenCalledExactlyOnceWith(QUESTION_STORAGE_KEY, JSON.stringify(saved));
  expect(questionStore().read()).toEqual({ question: saved, warning: null });

  // Legacy #62 key is completely ignored; legacy #62 schema stored under current key is rejected.
  localStorage.clear();
  localStorage.setItem(
    'strategl.workbench.shared-corridors.question',
    JSON.stringify({ enabled: true, targets: ['hall'] }),
  );
  expect(questionStore().read()).toEqual({ question: initialQuestion, warning: null });
});

it.each([
  '{',
  'null',
  '[]',
  '{"enabled":true}',
  JSON.stringify({
    enabled: true,
    targets: ['requests'],
    placement: { kind: 'auto' },
    column: false,
    orientation: 'upright',
    size: 'card',
    action: 'details',
  }),
  ...[
    { enabled: 1 },
    { source: { kind: 'group', groupId: 'unknown' } },
    { source: { kind: 'fixed', extra: 1 } },
    { fixedTargets: ['returns', 'audit'] },
    { fixedTargets: ['audit', 'audit'] },
    { fixedTargets: [''] },
    { fixedTargets: [1] },
    { fixedTargets: 'audit' },
    { countMode: 'partial' },
    { orientation: 'flat' },
    { size: 'badge' },
    { column: 0 },
    { action: 'edit' },
    { showLines: true },
    { focusedMatchId: 'audit' },
    { placement: { kind: 'auto', v: 0 } },
    { placement: { kind: 'map', u: 1 } },
    { placement: { kind: 'map', u: 1, v: Number.MAX_VALUE } },
    { placement: null },
  ].map((patch) => JSON.stringify({ ...saved, ...patch })),
])('rejects invalid data without rewriting %s', (raw) => {
  localStorage.setItem(QUESTION_STORAGE_KEY, raw);
  const { question, warning } = questionStore().read();
  expect(question).toEqual(initialQuestion);
  expect(warning).toBe('invalid');
  expect(localStorage.getItem(QUESTION_STORAGE_KEY)).toBe(raw);
});

it('scrubs revoked fixedTargets from memory and storage while preserving warning state', () => {
  const store = questionStore();
  store.save({ ...saved, enabled: false, source: { kind: 'group', groupId: 'tag-urgent' } });

  // Partial revocation removes audit and returns even when enabled=false and source is a group.
  const partial = store.scrubFixedTargets((id) => id === 'requests');
  expect(partial.question.fixedTargets).toEqual(['requests']);
  expect(partial.warning).toBeNull();
  expect(JSON.parse(localStorage.getItem(QUESTION_STORAGE_KEY)!)).toMatchObject({
    fixedTargets: ['requests'],
  });

  // Full revocation under denied storage clears in-memory fixedTargets without overwriting warning.
  const deniedStore = questionStore();
  deniedStore.read();
  vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
    throw new Error('Denied');
  });
  const savedDenied = deniedStore.save(saved);
  expect(savedDenied.warning).toBe('unavailable');
  deniedStore.restrictFixedTargets('full');
  const scrubbed = deniedStore.read();
  expect(scrubbed.question.fixedTargets).toEqual([]);
  expect(scrubbed.warning).toBe('unavailable');
});

it('withholds unverified IDs across edits and restores only the authorized selection', () => {
  const store = questionStore();
  store.save(saved);
  store.restrictFixedTargets('partial');
  expect(questionStore().read().question.fixedTargets).toEqual([]);
  store.save({ ...store.read().question, column: true });
  expect(questionStore().read().question).toEqual({ ...saved, column: true, fixedTargets: [] });
  store.scrubFixedTargets((id) => id === 'requests');
  const verified = { ...saved, column: true, fixedTargets: ['requests'] };
  expect(questionStore().read().question).toEqual(verified);
  store.restrictFixedTargets('partial');
  store.scrubFixedTargets(() => true);
  expect(questionStore().read().question).toEqual(verified);
  store.restrictFixedTargets('partial');
  store.restrictFixedTargets('full');
  expect(store.read().question.fixedTargets).toEqual([]);
  expect(questionStore().read().question.fixedTargets).toEqual([]);
});

for (const scope of ['partial', 'full'] as const) {
  it(
    'clears stale persisted IDs on ' + scope + ' revocation even after Clear failed to persist',
    () => {
      const store = questionStore();
      store.save(saved);
      vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
        throw new Error('Write failed');
      });
      store.save({ ...saved, fixedTargets: [] });
      expect(questionStore().read().question.fixedTargets).toEqual(saved.fixedTargets);
      store.restrictFixedTargets(scope);
      expect(questionStore().read().question.fixedTargets).toEqual([]);
      questionStore().save(saved);
      store.restrictFixedTargets(scope);
      expect(questionStore().read().question.fixedTargets).toEqual([]);
    },
  );
}
