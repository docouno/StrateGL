export interface FontWatch {
  readonly family: string;
  readonly revision: number;
  refresh(): void;
  dispose(): void;
}

function familyKey(name: string): string {
  return name
    .trim()
    .replace(/^(['"])(.*)\1$/u, '$2')
    .replace(/\\(.)/gu, '$1')
    .toLowerCase();
}

// Canvas uses the descriptors of the installed face, which can change
// even when a host reinstalls the same object under the same family.
const descriptors = [
  'unicodeRange',
  'style',
  'weight',
  'stretch',
  'featureSettings',
  'variationSettings',
  'variant',
  'sizeAdjust',
  'ascentOverride',
  'descentOverride',
  'lineGapOverride',
] as const;
type InstalledFace = FontFace & { readonly variant?: string; readonly sizeAdjust?: string };

function settled({ status }: FontFace): boolean {
  return status === 'loaded' || status === 'error';
}

// An unused face can stay unloaded for the life of the document. Its
// promise must be able to outlive the mount without retaining the engine.
function relay(sink: { notify?: () => void }): () => void {
  return () => sink.notify?.();
}

export function watchFonts(surface: HTMLElement, invalidate: () => void): FontWatch {
  const { fonts, defaultView } = surface.ownerDocument;
  const family = defaultView?.getComputedStyle(surface).fontFamily || 'sans-serif';
  // Computed font-family may contain a quoted name with a comma.
  const names = family.match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,'"]+/gu);
  const stack = new Set(names?.map(familyKey));
  type Face = {
    family: string;
    relevant: boolean;
    watching: boolean;
    values?: (string | undefined)[];
  };
  const observed = new WeakMap<FontFace, Face>();
  const active: Face[] = [];
  const sink: { notify?: () => void } = { notify };
  const wake = relay(sink);
  let count = 0;
  let changed = false;
  let revision = 0;

  function visit(face: InstalledFace): void {
    let state = observed.get(face);
    // A host can rename and reinstall the same face. Use a new identity
    // for the active list, but subscribe to its loaded promise only once.
    const name = face.family;
    if (state?.family !== name) {
      state = {
        family: name,
        relevant: stack.has(familyKey(name)),
        watching: state?.watching ?? false,
      };
      observed.set(face, state);
    }
    if (!state.relevant) {
      return;
    }
    if (!settled(face)) {
      if (!state.watching) {
        state.watching = true;
        // The document-wide ready promise can wait for unrelated fonts.
        face.loaded.then(wake, wake);
      }
      return;
    }
    const values = (state.values ??= []);
    for (let i = 0; i < descriptors.length; i++) {
      const current = face[descriptors[i]!];
      if (values[i] !== current) {
        values[i] = current;
        changed = true;
      }
    }
    if (active[count] !== state) {
      active[count] = state;
      changed = true;
    }
    count++;
  }

  function synchronize(): boolean {
    if (!sink.notify || !fonts) {
      return false;
    }
    // A preloaded face can replace another without a load event or size
    // change. Compare the ordered identities of the settled faces in use.
    count = 0;
    changed = false;
    fonts.forEach(visit);
    if (active.length !== count) {
      active.length = count;
      changed = true;
    }
    return changed;
  }

  function notify(): void {
    if (synchronize()) {
      revision++;
      invalidate();
    }
  }

  function dispose(): void {
    delete sink.notify;
    active.length = 0;
    fonts?.removeEventListener('loading', notify);
    fonts?.removeEventListener('loadingdone', notify);
    fonts?.removeEventListener('loadingerror', notify);
  }

  try {
    synchronize();
    fonts?.addEventListener('loading', notify);
    fonts?.addEventListener('loadingdone', notify);
    fonts?.addEventListener('loadingerror', notify);
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    family,
    get revision() {
      return revision;
    },
    refresh() {
      // A restore can start before notification. Consume the same change
      // here without requesting a second frame.
      if (synchronize()) {
        revision++;
      }
    },
    dispose,
  };
}
