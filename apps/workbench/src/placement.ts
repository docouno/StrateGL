import type {
  Engine,
  PlacementEditor,
  PlacementOptions,
  PlacementReason,
  SceneOptions,
} from 'strategl';
import type { LayoutTransaction, NodeSlot, PlacementState } from 'strategl/layout';

// Change the base key if the fixture or its layout changes. Storage belongs to
// this example alone and always contains the accepted state and undo together.
const placementKey = 'strategl.workbench.placement';
const baseKey = 'harbor-65';

interface SavedPlacement {
  readonly state: PlacementState;
  readonly transaction: LayoutTransaction | null;
}

const reasonText: Record<PlacementReason, string> = {
  unknown: 'This node is missing.',
  unsupported: 'Select a single unit node.',
  denied: 'This node is locked.',
  outside: 'Point inside a grid slot.',
  occupied: 'This slot is occupied.',
  same: 'Choose a different slot.',
  stale: 'This move does not match the saved layout.',
  invalid: 'Invalid move.',
  unavailable: 'Show the node and target slot.',
  cancelled: 'Move cancelled.',
};

export function describeSlot(slot: NodeSlot) {
  return `(${slot.localU}, ${slot.localV})`;
}

export function movable(id: string) {
  return id !== 'Gate' && id !== 'Pier';
}

function readPair(text: string | null): SavedPlacement | null {
  if (text === null) {
    return null;
  }
  const value: unknown = JSON.parse(text);
  // The host owns the envelope and Harbor's fixed reference points. The engine
  // validates the state on installation and the transaction separately on undo.
  if (
    !value ||
    typeof value !== 'object' ||
    !Object.hasOwn(value, 'state') ||
    !Object.hasOwn(value, 'transaction')
  ) {
    throw new RangeError('Missing stored placement');
  }
  const pair = value as SavedPlacement;
  if (pair.state.patch.nodePins.some(({ nodeId }) => !movable(nodeId))) {
    throw new RangeError('A fixed reference cannot be pinned');
  }
  return pair;
}

export function createPlacementDemo(editing: boolean, engine: () => Engine, refresh: () => void) {
  let current: SavedPlacement | null = null;
  let editor: PlacementEditor | null = null;
  let stored: string | null | undefined;
  let unsaved = false;
  let active = false;
  let message = '';
  let error = '';
  let blocked = false;
  try {
    stored = window.localStorage.getItem(placementKey);
    current = readPair(stored);
    if (current) {
      message = 'Restored saved layout.';
    }
  } catch {
    blocked = true;
    error = 'Cannot read saved placement. Showing the original layout.';
  }

  function persist(pair: SavedPlacement | null) {
    try {
      const text = pair === null ? null : JSON.stringify(pair);
      const storage = window.localStorage;
      // Only an explicit reset after a failed initial read has no baseline.
      if (stored !== undefined && storage.getItem(placementKey) !== stored) {
        error = 'Saved placement changed. Reload to use the latest layout.';
        return false;
      }
      if (text === null) {
        storage.removeItem(placementKey);
      } else {
        storage.setItem(placementKey, text);
      }
      stored = text;
      unsaved = false;
      error = '';
      return true;
    } catch {
      error =
        pair === null ? 'Cannot clear saved placement.' : 'Browser storage could not be updated.';
      return false;
    }
  }

  function options(): PlacementOptions {
    return {
      baseKey,
      ...(current && { initial: current.state }),
      canMove: (id) => editing && movable(id),
      onPreview(preview) {
        active = !!preview;
        if (preview) {
          const { nodeId, target, reason } = preview;
          const destination = target ? ' → ' + describeSlot(target) : '';
          message = nodeId + destination + ' · ' + (reason ? reasonText[reason] : 'Free slot');
        }
        refresh();
      },
      onChange({ kind, transaction }) {
        current = {
          state: editor!.save(),
          transaction: kind === 'move' ? transaction : null,
        };
        const { nodeId, to } = transaction.forward;
        const verb = kind === 'move' ? 'Moved' : 'Restored';
        message = `${verb} ${nodeId} to ${describeSlot(to.slot)}.`;
        unsaved = true;
        persist(current);
        refresh();
      },
    };
  }

  function selected() {
    const { selection } = engine().interaction;
    return selection.length === 1 ? selection[0] : undefined;
  }

  return {
    install<T>(open: (options: Pick<SceneOptions, 'placement'>) => T): T {
      editor = null;
      if (!blocked) {
        try {
          return open({ placement: options() });
        } catch (failure) {
          // A subscriber may throw after the editor has already accepted the pins.
          if (!current || !(failure instanceof RangeError) || editor) {
            throw failure;
          }
          blocked = true;
          message = '';
          error = 'Cannot restore saved placement. Showing the original layout.';
        }
      }
      return open({});
    },
    observe() {
      // Remember the first editor even if another listener reopens the same
      // layout with the same pins but a different policy or change handler.
      editor ??= engine().placement;
    },
    get installed() {
      return engine().placement === editor && (blocked ? !editor : !!editor);
    },
    selected,
    setEditing(enabled: boolean) {
      editing = enabled;
      if (!enabled && active) {
        editor?.cancel();
      }
    },
    get controls() {
      const owner = editor;
      const id = selected();
      return {
        id,
        place: id ? owner?.get(id) : null,
        active,
        message,
        error: unsaved ? 'Unsaved changes. ' + error : error,
        blocked,
        hasChanges: !!current || blocked,
        canUndo: current !== null && current.transaction !== null,
        begin(id: string) {
          // A successful begin already reported its first preview. That
          // reason can be the final one if the pointer never enters a slot.
          const reason = owner ? owner.begin(id) : 'unavailable';
          if (reason) {
            message = reasonText[reason];
            refresh();
          }
          return !reason;
        },
        cancel() {
          return owner?.cancel();
        },
        undo() {
          if (!owner || !current || current.transaction === null) {
            return false;
          }
          const result = owner.undo(current.transaction);
          if (!result.ok) {
            message = reasonText[result.reason];
            refresh();
          }
          return result.ok;
        },
        reset() {
          if (owner !== engine().placement) {
            refresh();
            return false;
          }
          const cleared = persist(null);
          if (!cleared) {
            refresh();
          }
          return cleared;
        },
      };
    },
  };
}

export type PlacementControls = ReturnType<typeof createPlacementDemo>['controls'];
