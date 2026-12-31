import { isGroupId, type CountMode, type OverlayGroupId } from '../overlay-regions/host.js';

export type Placement = { kind: 'auto' } | { kind: 'map'; u: number; v: number };

export type TargetSource =
  { readonly kind: 'fixed' } | { readonly kind: 'group'; readonly groupId: OverlayGroupId };

export interface Question {
  readonly enabled: boolean;
  readonly source: TargetSource;
  readonly fixedTargets: readonly string[];
  readonly countMode: CountMode;
  readonly placement: Placement;
  readonly column: boolean;
  readonly orientation: 'upright' | 'isometric';
  readonly size: 'icon' | 'card';
  readonly action: 'details' | 'external';
}

export const initialQuestion: Question = {
  enabled: false,
  source: { kind: 'group', groupId: 'tag-urgent' },
  fixedTargets: [],
  countMode: 'mixed',
  placement: { kind: 'auto' },
  column: false,
  orientation: 'upright',
  size: 'card',
  action: 'details',
};

export const QUESTION_STORAGE_KEY = 'strategl.workbench.overlay-regions.question';
const MAX_FIXED_TARGETS = 1024;

function validPlacement(value: unknown): value is Placement {
  if (!value || typeof value !== 'object' || !('kind' in value)) {
    return false;
  }
  const count = Object.keys(value).length;
  if (value.kind === 'auto') {
    return count === 1;
  }
  // Leave room for both axes at maximum zoom in the isometric projection.
  return (
    value.kind === 'map' &&
    count === 3 &&
    'u' in value &&
    'v' in value &&
    typeof value.u === 'number' &&
    typeof value.v === 'number' &&
    Number.isFinite((Math.abs(value.u) + Math.abs(value.v)) * 4096)
  );
}

function validSource(value: unknown): value is TargetSource {
  if (!value || typeof value !== 'object' || !('kind' in value)) {
    return false;
  }
  const count = Object.keys(value).length;
  if (value.kind === 'fixed') {
    return count === 1;
  }
  return value.kind === 'group' && count === 2 && 'groupId' in value && isGroupId(value.groupId);
}

function validFixedTargets(value: unknown): value is readonly string[] {
  if (!Array.isArray(value) || value.length > MAX_FIXED_TARGETS) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    if (!(i in value)) {
      return false;
    }
    const id: unknown = value[i];
    if (typeof id !== 'string' || id.length === 0) {
      return false;
    }
    if (i > 0 && (value[i - 1] as string) >= id) {
      return false;
    }
  }
  return true;
}

function decode(raw: string): Question | null {
  const data = JSON.parse(raw) as Partial<Question> | null;
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    Object.keys(data).length !== Object.keys(initialQuestion).length ||
    typeof data.enabled !== 'boolean' ||
    typeof data.column !== 'boolean' ||
    !validSource(data.source) ||
    !validFixedTargets(data.fixedTargets) ||
    (data.countMode !== 'mixed' && data.countMode !== 'complete') ||
    !validPlacement(data.placement) ||
    (data.orientation !== 'upright' && data.orientation !== 'isometric') ||
    (data.size !== 'icon' && data.size !== 'card') ||
    (data.action !== 'details' && data.action !== 'external')
  ) {
    return null;
  }
  return data as Question;
}

export interface RecordState {
  readonly question: Question;
  readonly warning: 'unavailable' | 'invalid' | null;
}

// Keep the page's accepted edits across panel changes and visits, even when storage is denied.
export function questionStore() {
  const listeners = new Set<() => void>();
  let current: RecordState | undefined;
  let awaitingIndex = false;
  function load(): RecordState {
    let raw: string | null;
    try {
      raw = localStorage.getItem(QUESTION_STORAGE_KEY);
    } catch {
      return { question: initialQuestion, warning: 'unavailable' };
    }
    if (raw === null) {
      return { question: initialQuestion, warning: null };
    }
    try {
      const question = decode(raw);
      if (question) {
        return { question, warning: null };
      }
    } catch {
      // Invalid JSON and an invalid record are both rejected as a whole.
    }
    return { question: initialQuestion, warning: 'invalid' };
  }
  function persist(question: Question, warning: RecordState['warning'] = null): RecordState {
    try {
      const record = awaitingIndex ? { ...question, fixedTargets: [] } : question;
      localStorage.setItem(QUESTION_STORAGE_KEY, JSON.stringify(record));
    } catch {
      warning ??= 'unavailable';
    }
    current = { question, warning };
    for (const listener of listeners) {
      listener();
    }
    return current;
  }
  return {
    subscribe(this: void, listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read(this: void): RecordState {
      return (current ??= load());
    },
    save(question: Question): RecordState {
      return persist(question);
    },
    // A failed save or a write in another tab can leave IDs on disk even
    // when the current selection is empty. Clear them before opening a map.
    restrictFixedTargets(scope: 'partial' | 'full') {
      const stored = load();
      current ??= stored;
      const { question, warning } = current;
      awaitingIndex = scope === 'partial' && question.fixedTargets.length > 0;
      if (
        question.fixedTargets.length ||
        stored.question.fixedTargets.length ||
        stored.warning === 'unavailable'
      ) {
        persist(scope === 'full' ? { ...question, fixedTargets: [] } : question, warning);
      }
    },
    // Remove revoked IDs from fixedTargets without altering an existing storage warning.
    scrubFixedTargets(keep: (id: string) => boolean): RecordState {
      current ??= load();
      const kept = current.question.fixedTargets.filter(keep);
      if (!awaitingIndex && kept.length === current.question.fixedTargets.length) {
        return current;
      }
      awaitingIndex = false;
      return persist({ ...current.question, fixedTargets: kept }, current.warning);
    },
  };
}

export type QuestionStore = ReturnType<typeof questionStore>;
