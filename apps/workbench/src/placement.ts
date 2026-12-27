import {
  PlacementError,
  type Engine,
  type PlacementEditor,
  type PlacementOptions,
  type PlacementPreview,
  type PlacementReason,
} from 'strategl';
import type { LayoutTransaction, NodeSlot, PlacementState, PlacementStep } from 'strategl/layout';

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

function describeSwap(verb: string, steps: readonly [PlacementStep, PlacementStep]) {
  const destinations = steps.map(
    ({ nodeId, to }) =>
      `${nodeId} → ${describeSlot(to.slot)} ${to.pinned ? 'Pinned' : 'Automatic'}`,
  );
  return verb + ' · ' + destinations.join('\n');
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
  if (
    [pair.state.patch.nodePins, pair.state.automaticSlots, pair.state.undoOf ?? []].some((rows) =>
      rows.some(({ nodeId }) => !movable(nodeId)),
    )
  ) {
    throw new RangeError('A fixed reference cannot move');
  }
  return pair;
}

export function createPlacementDemo(
  editing: boolean,
  engine: () => Engine | undefined,
  refresh: () => void,
) {
  let current: SavedPlacement | null = null;
  let editor: PlacementEditor | null = null;
  let stored: string | null | undefined;
  let unsaved = false;
  let active: PlacementPreview | null = null;
  let message = '';
  let error = '';
  let blocked = false;
  let feedbackRevision = 0;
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
      const existing = storage.getItem(placementKey);
      // Refuse to overwrite a newer saved record, including one created after an unreadable start.
      if (stored !== undefined ? existing !== stored : existing !== null) {
        error = 'Saved placement changed. Reload to use the latest layout.';
        feedbackRevision++;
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
      feedbackRevision++;
      return true;
    } catch {
      error =
        pair === null ? 'Cannot clear saved placement.' : 'Browser storage could not be updated.';
      feedbackRevision++;
      return false;
    }
  }

  function options(): PlacementOptions {
    const onInstall = (installed: PlacementEditor) => {
      editor = installed;
    };
    if (blocked) {
      // Keep a read-only editor handle so foreign replacements are still detected.
      return { baseKey, canMove: () => false, onInstall };
    }
    return {
      baseKey,
      ...(current && { initial: current.state }),
      canMove: (id) => editing && movable(id),
      canSwap: () => editing,
      onInstall,
      onPreview(preview) {
        if (preview) {
          const { nodeId, target, reason, swap } = preview;
          const prefix = nodeId + (target ? ' → ' + describeSlot(target) : '') + ' · ';
          if (swap) {
            message = describeSwap('Swap', swap);
          } else if (target && reason === 'unavailable') {
            message = prefix + 'Wait for markers. Zoom in if needed.';
          } else {
            message = prefix + (reason ? reasonText[reason] : 'Free slot');
          }
          feedbackRevision++;
        } else if (active?.target && active.reason === 'unavailable') {
          message = active.nodeId + ' · Retry and wait for markers before releasing.';
          feedbackRevision++;
        }
        active = preview;
        refresh();
      },
      onChange({ kind, transaction }, activeEditor) {
        current = {
          state: activeEditor.save(),
          transaction: kind === 'undo' ? null : transaction,
        };
        const { forward } = transaction;
        if (forward.length === 2) {
          message = describeSwap(kind === 'swap' ? 'Swapped' : 'Restored', forward);
        } else {
          const { nodeId, to } = forward[0];
          const verb = kind === 'move' ? 'Moved' : 'Restored';
          message = `${verb} ${nodeId} to ${describeSlot(to.slot)}.`;
        }
        unsaved = true;
        persist(current);
        refresh();
      },
    };
  }

  function selected() {
    const activeEngine = engine();
    if (!activeEngine) {
      return undefined;
    }
    const { selection } = activeEngine.interaction;
    return selection.length === 1 ? selection[0] : undefined;
  }

  return {
    install<T>(open: (placement: PlacementOptions) => T): T {
      editor = null;
      if (!blocked) {
        const activeEngine = engine();
        const hadInitial = current !== null;
        const beforeInteraction = activeEngine?.interaction;
        const beforePlacement = activeEngine?.placement ?? null;
        const beforeInstallation = beforeInteraction?.installation ?? null;
        let notified = false;
        let stop: (() => void) | undefined;
        if (beforeInteraction) {
          try {
            stop = beforeInteraction.subscribe(() => {
              notified = true;
            });
          } catch {
            // No current interaction yet (e.g. cleared or diagram scene).
          }
        }
        try {
          return open(options());
        } catch (failure) {
          const afterInteraction = activeEngine?.interaction;
          const afterState = activeEngine?.getStats().state;
          const replaced =
            notified ||
            (activeEngine !== undefined &&
              (afterInteraction !== beforeInteraction ||
                activeEngine.placement !== beforePlacement ||
                afterInteraction?.installation !== beforeInstallation ||
                afterState === 'disposed' ||
                afterState === 'failed'));
          if (
            !hadInitial ||
            editor !== null ||
            replaced ||
            !(failure instanceof PlacementError) ||
            failure.code !== 'invalid-initial'
          ) {
            throw failure;
          }
          blocked = true;
          message = '';
          error = 'Cannot restore saved placement. Showing the original layout.';
          feedbackRevision++;
        } finally {
          stop?.();
        }
      }
      return open(options());
    },
    get installed() {
      const activeEngine = engine();
      return editor !== null && activeEngine?.placement === editor;
    },
    selected,
    setEditing(enabled: boolean) {
      editing = enabled;
      if (!enabled && active) {
        editor?.cancel();
      }
    },
    cancel() {
      return editor?.cancel() ?? false;
    },
    get controls() {
      const owner = editor;
      const id = selected();
      return {
        id,
        place: id && !blocked ? owner?.get(id) : null,
        active: !!active,
        message,
        error: unsaved ? 'Unsaved changes. ' + error : error,
        blocked,
        feedbackRevision,
        hasChanges: !!current || blocked,
        canUndo: !blocked && current !== null && current.transaction !== null,
        begin(id: string) {
          // A successful begin already reported its first preview. That
          // reason can be the final one if the pointer never enters a slot.
          const result = owner ? owner.begin(id) : ({ ok: false, reason: 'unavailable' } as const);
          if (!result.ok) {
            message = reasonText[result.reason];
            feedbackRevision++;
            refresh();
          }
          return result.ok;
        },
        cancel() {
          return owner?.cancel();
        },
        undo() {
          if (!owner || blocked || !current || current.transaction === null) {
            return false;
          }
          const result = owner.undo(current.transaction);
          if (!result.ok) {
            message = reasonText[result.reason];
            feedbackRevision++;
            refresh();
          }
          return result.ok;
        },
        reset() {
          if (!owner || owner !== engine()?.placement) {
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
