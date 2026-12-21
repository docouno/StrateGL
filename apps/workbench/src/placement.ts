import type { PlacementEditor, PlacementOptions, PlacementReason, SceneOptions } from 'strategl';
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
  unavailable: 'Zoom in or choose a visible slot.',
  cancelled: 'Move cancelled.',
};

export function describeSlot(slot: NodeSlot) {
  return `(${slot.localU}, ${slot.localV})`;
}

export function movable(id: string) {
  return id !== 'Gate' && id !== 'Pier';
}

function readPair(): SavedPlacement | null {
  const text = window.localStorage.getItem(placementKey);
  if (text === null) {
    return null;
  }
  const value: unknown = JSON.parse(text);
  // Only the envelope belongs to the host. The engine validates the state
  // on installation and the transaction independently when undo is requested.
  if (
    !value ||
    typeof value !== 'object' ||
    !Object.hasOwn(value, 'state') ||
    !Object.hasOwn(value, 'transaction')
  ) {
    throw new RangeError('Missing stored placement');
  }
  return value as SavedPlacement;
}

export function createPlacementDemo(
  editing: boolean,
  editor: () => PlacementEditor,
  refresh: () => void,
) {
  let saved: SavedPlacement | null = null;
  let active = false;
  let message = '';
  let error = '';
  let blocked = false;
  try {
    saved = readPair();
    if (saved) {
      message = 'Restored saved layout.';
    }
  } catch {
    blocked = true;
    error = 'Cannot read saved placement. Showing the original layout.';
  }

  function options(): PlacementOptions {
    return {
      baseKey,
      ...(saved && { initial: saved.state }),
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
        saved = {
          state: editor().save(),
          transaction: kind === 'move' ? transaction : null,
        };
        const { nodeId, to } = transaction.forward;
        const verb = kind === 'move' ? 'Moved' : 'Restored';
        message = `${verb} ${nodeId} to ${describeSlot(to.slot)}.`;
        try {
          window.localStorage.setItem(placementKey, JSON.stringify(saved));
          error = '';
        } catch {
          error = 'Unsaved changes. Browser storage could not be updated.';
        }
        refresh();
      },
    };
  }

  return {
    install<T>(open: (options: Pick<SceneOptions, 'placement'>) => T): T {
      if (!blocked) {
        try {
          return open({ placement: options() });
        } catch (failure) {
          if (!saved || !(failure instanceof RangeError)) {
            throw failure;
          }
          blocked = true;
          message = '';
          error = 'Cannot restore saved placement. Showing the original layout.';
        }
      }
      return open({});
    },
    setEditing(enabled: boolean) {
      editing = enabled;
      if (!enabled && active) {
        editor().cancel();
      }
    },
    get controls() {
      return {
        active,
        message,
        error,
        blocked,
        hasChanges: !!saved || blocked,
        canUndo: saved !== null && saved.transaction !== null,
        begin(id: string) {
          const reason = editor().begin(id);
          message = reason ? reasonText[reason] : id + ' · Click an open slot.';
          refresh();
          return !reason;
        },
        cancel() {
          editor().cancel();
        },
        undo() {
          if (!saved || saved.transaction === null) {
            return;
          }
          const result = editor().undo(saved.transaction);
          if (!result.ok) {
            message = reasonText[result.reason];
            refresh();
          }
        },
        reset() {
          try {
            window.localStorage.removeItem(placementKey);
            return true;
          } catch {
            error = 'Cannot clear saved placement.';
            refresh();
            return false;
          }
        },
      };
    },
  };
}

export type PlacementControls = ReturnType<typeof createPlacementDemo>['controls'];
