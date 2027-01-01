import {
  PlacementError,
  type Engine,
  type PlacementEditor,
  type PlacementOptions,
  type PlacementPreview,
  type PlacementReason,
} from 'strategl';
import {
  reconcilePlacement,
  type LayoutTransaction,
  type NodeSlot,
  type PlacementReconciliation,
  type PlacementState,
  type PlacementStep,
  type SceneSnapshot,
} from 'strategl/layout';
import type { HarborUpdate, HarborVersion } from './scenes.js';

// Change the base key if the fixture or its layout changes. Storage belongs to
// this example alone and always contains the accepted state and undo together.
const placementKey = 'strategl.workbench.placement';
const fixedNodeIds = ['Gate', 'Pier'];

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
  return !fixedNodeIds.includes(id);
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
  versionOf(pair);
  if (
    [pair.state.patch.nodePins, pair.state.automaticSlots, pair.state.undoOf ?? []].some((rows) =>
      rows.some(({ nodeId }) => !movable(nodeId)),
    )
  ) {
    throw new RangeError('A fixed reference cannot move');
  }
  return pair;
}

function versionOf(saved: SavedPlacement | null): HarborVersion {
  const key = saved === null ? 'harbor-65' : saved.state.baseKey;
  if (key !== 'harbor-65' && key !== 'harbor-free' && key !== 'harbor-occupied') {
    throw new RangeError('Unknown Harbor version');
  }
  return key;
}

interface Installation {
  editor: PlacementEditor | null;
  saved: SavedPlacement | null;
  message: string;
}

function describeUpdate(report: PlacementReconciliation, editor: PlacementEditor) {
  const lines = ['Added E and Arrival. Removed N3.'];
  for (const { nodeId, place } of report.applied) {
    if (place.pinned) {
      lines.push(`Kept ${nodeId} at ${describeSlot(place.slot)}.`);
    }
  }
  for (const { nodeId, reason } of report.pruned) {
    lines.push(`Dropped ${nodeId} (${reason}).`);
  }
  for (const conflict of report.conflicts) {
    const detail =
      conflict.reason === 'occupied' || (conflict.reason === 'fixed' && conflict.occupantId)
        ? `${conflict.reason} by ${conflict.occupantId}`
        : conflict.reason;
    lines.push(`${conflict.nodeId} · ${describeSlot(conflict.place.slot)} ${detail}.`);
  }
  for (const { nodeId, to } of report.displaced) {
    lines.push(`${nodeId} → ${describeSlot(to.slot)} Automatic`);
  }
  const failure = report.undoFailure;
  if (failure) {
    switch (failure.reason) {
      case 'occupied':
        lines.push(
          `Cannot undo ${failure.nodeId}. ${failure.occupantId} occupies ${describeSlot(failure.slot)}.`,
        );
        break;
      case 'changed': {
        const place = editor.get(failure.nodeId)!;
        lines.push(
          `Cannot undo. ${failure.nodeId} is ${place.pinned ? 'pinned' : 'automatic'} at ${describeSlot(place.slot)}.`,
        );
        break;
      }
      case 'missing':
      case 'fixed':
      case 'unsupported':
      case 'outside':
      case 'reparented': {
        const reason = {
          missing: 'was removed',
          fixed: 'is locked',
          unsupported: 'is no longer movable',
          outside: 'lost its original slot',
          reparented: 'moved to another container',
        };
        lines.push(`Cannot undo. ${failure.nodeId} ${reason[failure.reason]}.`);
        break;
      }
      case 'missing-transaction':
      case 'invalid':
      case 'stale':
        lines.push('Cannot undo. The saved operation is missing or does not match.');
        break;
    }
  } else if (report.transaction) {
    lines.push('Undo available while editing.');
  }
  return lines.join('\n');
}

export function createPlacementDemo(
  editing: boolean,
  engine: () => Engine | undefined,
  refresh: () => void,
) {
  let live: Installation = { saved: null, editor: null, message: '' };
  let stored: string | null | undefined;
  let unsaved = false;
  let conflicted = false;
  let active: PlacementPreview | null = null;
  let error = '';
  let blocked = false;
  let feedbackRevision = 0;
  try {
    stored = window.localStorage.getItem(placementKey);
    live.saved = readPair(stored);
    if (live.saved) {
      live.message = 'Restored saved layout.';
    }
  } catch {
    blocked = true;
    error = 'Cannot read saved placement. Showing the original layout.';
  }

  function persist(pair: SavedPlacement | null) {
    feedbackRevision++;
    // Another tab can restore the original value by repeating an edit or resetting.
    if (conflicted) {
      return false;
    }
    try {
      const text = pair === null ? null : JSON.stringify(pair);
      const storage = window.localStorage;
      const existing = storage.getItem(placementKey);
      // Refuse to overwrite a newer saved record, including one created after an unreadable start.
      if (stored !== undefined ? existing !== stored : existing !== null) {
        conflicted = true;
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

  function options(binding = live): PlacementOptions {
    const baseKey = versionOf(binding.saved);
    const onInstall = (installed: PlacementEditor) => {
      binding.editor = installed;
    };
    if (blocked) {
      // Keep a read-only editor handle so foreign replacements are still detected.
      return { baseKey, canMove: () => false, onInstall };
    }
    return {
      baseKey,
      ...(binding.saved && { initial: binding.saved.state }),
      canMove: (id) => editing && movable(id),
      canSwap: () => editing,
      onInstall,
      onPreview(preview) {
        if (binding !== live) {
          return;
        }
        if (binding.editor !== engine()?.placement) {
          if (preview === null) {
            active = null;
          }
          return;
        }
        if (preview) {
          const { nodeId, target, reason, swap } = preview;
          const prefix = nodeId + (target ? ' → ' + describeSlot(target) : '') + ' · ';
          if (swap) {
            binding.message = describeSwap('Swap', swap);
          } else if (target && reason === 'unavailable') {
            binding.message = prefix + 'Wait for markers. Zoom in if needed.';
          } else {
            binding.message = prefix + (reason ? reasonText[reason] : 'Free slot');
          }
          feedbackRevision++;
        } else if (active?.target && active.reason === 'unavailable') {
          binding.message = active.nodeId + ' · Retry and wait for markers before releasing.';
          feedbackRevision++;
        }
        active = preview;
        refresh();
      },
      onChange({ kind, transaction }, activeEditor) {
        if (
          binding !== live ||
          binding.editor !== activeEditor ||
          engine()?.placement !== activeEditor
        ) {
          return;
        }
        binding.saved = {
          state: activeEditor.save(),
          transaction: kind === 'undo' ? null : transaction,
        };
        const { forward } = transaction;
        if (forward.length === 2) {
          binding.message = describeSwap(kind === 'swap' ? 'Swapped' : 'Restored', forward);
        } else {
          const { nodeId, to } = forward[0];
          const verb = kind === 'move' ? 'Moved' : 'Restored';
          binding.message = `${verb} ${nodeId} to ${describeSlot(to.slot)}.`;
        }
        unsaved = true;
        persist(binding.saved);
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
    get version() {
      return versionOf(live.saved);
    },
    prepareUpdate(snapshot: SceneSnapshot, baseKey: HarborUpdate) {
      if (
        blocked ||
        active ||
        !live.editor ||
        live.editor !== engine()?.placement ||
        versionOf(live.saved) !== 'harbor-65'
      ) {
        return null;
      }
      const result = reconcilePlacement(snapshot, {
        baseKey,
        state: live.editor.save(),
        transaction: live.saved?.transaction ?? null,
        fixedNodeIds,
      });
      const saved = { state: result.state, transaction: result.transaction };
      const candidate: Installation = { saved, editor: null, message: '' };
      return {
        placement: options(candidate),
        get installed() {
          return candidate.editor !== null && candidate.editor === engine()?.placement;
        },
        accept() {
          candidate.message = describeUpdate(result, candidate.editor!);
          live = candidate;
          unsaved = true;
          persist(live.saved);
          feedbackRevision++;
        },
      };
    },
    install<T>(open: (placement: PlacementOptions) => T, resetBase: () => void): T {
      live.editor = null;
      active = null;
      if (!blocked) {
        const activeEngine = engine();
        const hadInitial = live.saved !== null;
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
            live.editor !== null ||
            replaced ||
            !(failure instanceof PlacementError) ||
            failure.code !== 'invalid-initial'
          ) {
            throw failure;
          }
          blocked = true;
          live.saved = null;
          resetBase();
          live.message = '';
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
      return live.editor !== null && activeEngine?.placement === live.editor;
    },
    selected,
    setEditing(enabled: boolean) {
      editing = enabled;
      if (!enabled) {
        live.editor?.cancel();
      }
    },
    cancel() {
      return live.editor?.cancel() ?? false;
    },
    get controls() {
      const owner = live.editor;
      const id = selected();
      return {
        id,
        place: id && !blocked ? owner?.get(id) : null,
        active: !!active,
        version: versionOf(live.saved),
        message: live.message,
        error: unsaved ? 'Unsaved changes. ' + error : error,
        blocked,
        feedbackRevision,
        hasChanges: !!live.saved || blocked,
        canUndo: !blocked && live.saved !== null && live.saved.transaction !== null,
        begin(id: string) {
          if (!owner || owner !== live.editor) {
            return false;
          }
          if (owner !== engine()?.placement) {
            refresh();
            return false;
          }
          // A successful begin already reported its first preview. That
          // reason can be the final one if the pointer never enters a slot.
          const result = owner.begin(id);
          if (!result.ok && owner === live.editor) {
            if (owner === engine()?.placement) {
              live.message = reasonText[result.reason];
              feedbackRevision++;
            }
            refresh();
          }
          return result.ok;
        },
        cancel() {
          if (!owner || owner !== live.editor) {
            return false;
          }
          if (owner !== engine()?.placement) {
            refresh();
            return false;
          }
          return owner.cancel();
        },
        undo() {
          if (
            !owner ||
            owner !== live.editor ||
            blocked ||
            !live.saved ||
            live.saved.transaction === null
          ) {
            return false;
          }
          if (owner !== engine()?.placement) {
            refresh();
            return false;
          }
          const result = owner.undo(live.saved.transaction);
          if (!result.ok && owner === live.editor) {
            if (owner === engine()?.placement) {
              live.message = reasonText[result.reason];
              feedbackRevision++;
            }
            refresh();
          }
          return result.ok;
        },
        reset() {
          if (!owner || owner !== live.editor) {
            return false;
          }
          if (owner !== engine()?.placement) {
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
