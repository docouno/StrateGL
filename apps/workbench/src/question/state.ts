import type { CountMode, OverlayGroupId } from '../overlay-regions/host.js';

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
const GROUP_IDS: readonly OverlayGroupId[] = ['container-orders', 'tag-urgent', 'tag-review'];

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
  return (
    value.kind === 'group' &&
    count === 2 &&
    'groupId' in value &&
    typeof value.groupId === 'string' &&
    GROUP_IDS.includes(value.groupId as OverlayGroupId)
  );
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
  let current: RecordState | undefined;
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
  return {
    read(): RecordState {
      return (current ??= load());
    },
    save(question: Question): RecordState {
      let warning: RecordState['warning'] = null;
      try {
        localStorage.setItem(QUESTION_STORAGE_KEY, JSON.stringify(question));
      } catch {
        warning = 'unavailable';
      }
      return (current = { question, warning });
    },
    // Remove revoked IDs from fixedTargets without altering an existing storage warning.
    scrubFixedTargets(keep: (id: string) => boolean): RecordState {
      current ??= load();
      const kept = current.question.fixedTargets.filter(keep);
      if (kept.length === current.question.fixedTargets.length) {
        return current;
      }
      const nextQuestion: Question = { ...current.question, fixedTargets: kept };
      current = { question: nextQuestion, warning: current.warning };
      try {
        localStorage.setItem(QUESTION_STORAGE_KEY, JSON.stringify(nextQuestion));
      } catch {
        // Best-effort persistence: preserve existing warning without masking invalid/unavailable state.
      }
      return current;
    },
  };
}

export type QuestionStore = ReturnType<typeof questionStore>;
