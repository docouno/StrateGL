export type Placement = { kind: 'auto' } | { kind: 'map'; u: number; v: number };

export interface Question {
  enabled: boolean;
  targets: readonly string[];
  placement: Placement;
  column: boolean;
  orientation: 'upright' | 'isometric';
  size: 'icon' | 'card';
  action: 'details' | 'external';
}

const initial: Question = {
  enabled: false,
  targets: [],
  placement: { kind: 'auto' },
  column: false,
  orientation: 'upright',
  size: 'card',
  action: 'details',
};

const key = 'strategl.workbench.shared-corridors.question';
const unavailable = 'Storage unavailable. Changes may be lost on reload.';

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

function decode(raw: string, hasNode: (id: string) => boolean): Question | null {
  const data = JSON.parse(raw) as Partial<Question> | null;
  if (
    !data ||
    Object.keys(data).length !== Object.keys(initial).length ||
    typeof data.enabled !== 'boolean' ||
    typeof data.column !== 'boolean' ||
    !validPlacement(data.placement) ||
    (data.orientation !== 'upright' && data.orientation !== 'isometric') ||
    (data.size !== 'icon' && data.size !== 'card') ||
    (data.action !== 'details' && data.action !== 'external') ||
    !Array.isArray(data.targets) ||
    !data.targets.every(
      (id: unknown, i, ids) =>
        typeof id === 'string' && hasNode(id) && (i === 0 || ids[i - 1]! < id),
    )
  ) {
    return null;
  }
  return data as Question;
}

interface RecordState {
  question: Question;
  warning: string | null;
}

// Keep the page's accepted edits across panel changes and visits, even when storage is denied.
export function questionStore() {
  let current: RecordState | undefined;
  function load(hasNode: (id: string) => boolean): RecordState {
    let raw: string | null;
    try {
      raw = localStorage.getItem(key);
    } catch {
      return { question: initial, warning: unavailable };
    }
    if (raw === null) {
      return { question: initial, warning: null };
    }
    try {
      const question = decode(raw, hasNode);
      if (question) {
        return { question, warning: null };
      }
    } catch {
      // Invalid JSON and an invalid record are both rejected as a whole.
    }
    return { question: initial, warning: 'Invalid saved question. Edit to replace it.' };
  }
  return {
    read(hasNode: (id: string) => boolean) {
      return (current ??= load(hasNode));
    },
    save(question: Question) {
      let warning = null;
      try {
        localStorage.setItem(key, JSON.stringify(question));
      } catch {
        warning = unavailable;
      }
      return (current = { question, warning });
    },
  };
}

export type QuestionStore = ReturnType<typeof questionStore>;
