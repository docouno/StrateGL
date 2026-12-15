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
  const observed = new WeakMap<FontFace, 'pending' | 'settled'>();
  const pending: FontFace[] = [];
  const sink: { notify?: () => void } = { notify };
  const wake = relay(sink);
  let size = 0;
  let revision = 0;

  function synchronize(discover: boolean): boolean {
    if (!sink.notify || !fonts) {
      return false;
    }
    // A normal frame checks only outstanding faces in the frozen stack.
    if (!discover && size === fonts.size && !pending.some(settled)) {
      return false;
    }
    size = fonts.size;
    pending.length = 0;
    let changed = false;
    for (const face of fonts) {
      const state = observed.get(face);
      if (state === 'settled' || (!state && !stack.has(familyKey(face.family)))) {
        continue;
      }
      if (settled(face)) {
        observed.set(face, 'settled');
        changed = true;
      } else {
        pending.push(face);
        if (!state) {
          observed.set(face, 'pending');
          // The document-wide ready promise can wait for unrelated fonts.
          face.loaded.then(wake, wake);
        }
      }
    }
    return changed;
  }

  function notify(event?: Event): void {
    if (synchronize(event !== undefined)) {
      revision++;
      invalidate();
    }
  }

  synchronize(true);
  fonts?.addEventListener('loading', notify);
  fonts?.addEventListener('loadingdone', notify);
  fonts?.addEventListener('loadingerror', notify);
  return {
    family,
    get revision() {
      return revision;
    },
    refresh() {
      // A restore can start before notification. Consume the same change
      // here without requesting a second frame.
      if (synchronize(false)) {
        revision++;
      }
    },
    dispose() {
      delete sink.notify;
      pending.length = 0;
      fonts?.removeEventListener('loading', notify);
      fonts?.removeEventListener('loadingdone', notify);
      fonts?.removeEventListener('loadingerror', notify);
    },
  };
}
