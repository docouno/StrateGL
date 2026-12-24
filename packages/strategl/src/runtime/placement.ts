import { check, hasPlainObject } from '../guards.js';
import type {
  LayoutTransaction,
  NodePlace,
  NodeSlot,
  PlacementDraft,
  PlacementModel,
  PlacementReason,
  PlacementState,
} from '../layout/placement.js';
import type { ExplicitSceneBinding } from './scene.js';

export type { PlacementReason };

export interface PlacementChange {
  readonly kind: 'move' | 'undo';
  readonly transaction: LayoutTransaction;
}

export type PlacementBeginResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: PlacementReason };

export type PlacementResult =
  | ({ readonly ok: true } & PlacementChange)
  | { readonly ok: false; readonly reason: PlacementReason };

export interface PlacementPreview {
  readonly nodeId: string;
  readonly from: NodePlace;
  readonly target: NodeSlot | null;
  readonly reason: PlacementReason | null;
}

export interface PlacementOptions {
  /** Identity of the complete, unchanged input layout, assigned by the host. */
  readonly baseKey: string;
  readonly initial?: PlacementState;
  /** Called again immediately before accepting a move or an undo. */
  readonly canMove: (nodeId: string) => boolean;
  /** Called once synchronously after this installation binds, before interaction subscribers run. */
  readonly onInstall?: (editor: PlacementEditor) => void;
  /** Receives the latest preview, or null when it clears. A preview never moves a node. */
  readonly onPreview?: (preview: PlacementPreview | null) => void;
  /** Called once per accepted step, with the active editor available to save before preview cleanup. */
  readonly onChange?: (change: PlacementChange, editor: PlacementEditor) => void;
}

/** One installation. Replacing or clearing its scene retires the handle. */
export interface PlacementEditor {
  readonly revision: number;
  /** Current place of a unit node, even when moving it is forbidden. */
  get(this: void, nodeId: string): NodePlace | null;
  /** Wait for a destination click on the map. */
  begin(this: void, nodeId: string): PlacementBeginResult;
  cancel(this: void): boolean;
  /** A known destination can be offscreen. Wait for a draw between steps. */
  move(this: void, nodeId: string, destination: NodeSlot): PlacementResult;
  /** Restore the previous place and pin status of the latest accepted move. */
  undo(this: void, transaction: LayoutTransaction): PlacementResult;
  save(this: void): PlacementState;
}

const OK_BEGIN: PlacementBeginResult = Object.freeze({ ok: true as const });

function refuse(reason: PlacementReason): PlacementResult {
  return Object.freeze({ ok: false as const, reason });
}

function refuseBegin(reason: PlacementReason): PlacementBeginResult {
  return Object.freeze({ ok: false as const, reason });
}

export function readPlacementOptions(value?: PlacementOptions): PlacementOptions | undefined {
  if (value === undefined) {
    return;
  }
  check(hasPlainObject(value), 'Invalid placement options');
  const { baseKey, initial, canMove, onInstall, onPreview, onChange } = value;
  check(typeof baseKey === 'string' && baseKey.length > 0, 'Invalid placement baseKey');
  check(typeof canMove === 'function', 'Placement requires canMove');
  check(onInstall === undefined || typeof onInstall === 'function', 'Invalid placement onInstall');
  check(onPreview === undefined || typeof onPreview === 'function', 'Invalid placement onPreview');
  check(onChange === undefined || typeof onChange === 'function', 'Invalid placement onChange');
  return {
    baseKey,
    canMove,
    ...(initial === undefined ? {} : { initial }),
    ...(onInstall && { onInstall }),
    ...(onPreview && { onPreview }),
    ...(onChange && { onChange }),
  };
}

interface PendingDrop {
  current(final: boolean): boolean;
  /** Clear input synchronously and return any host notification for later. */
  accepted(): (() => void) | undefined;
}

export interface PlacementCommands {
  allow(this: void, nodeId: string): boolean;
  move(this: void, nodeId: string, target: NodeSlot, drop: PendingDrop): PlacementResult;
}

interface PlacementRuntime extends PlacementCommands {
  readonly editor: PlacementEditor | null;
  install(): PlacementEditor | null;
}

interface PlacementRuntimeHost {
  scene(): ExplicitSceneBinding | undefined;
  ready(): boolean;
  active(): boolean;
  begin(nodeId: string): PlacementReason | null;
  cancel(): boolean;
  publish(binding: ExplicitSceneBinding, draft: PlacementDraft, accepted: () => void): void;
}

function allowed(canMove: PlacementOptions['canMove'], nodeId: string): boolean {
  try {
    return canMove(nodeId) === true;
  } catch {
    return false;
  }
}

/** Share the final authorization and publication barrier across input and commands.
 * Handles point back to the installation, never to its borrowed snapshot. */
export function createPlacementRuntime(host: PlacementRuntimeHost): PlacementRuntime {
  let editor: PlacementEditor | null = null;
  let setRevision: ((revision: number) => void) | null = null;
  let checking = false;

  function allow(nodeId: string): boolean {
    const scene = host.scene();
    if (checking || !scene?.placementOptions) {
      return false;
    }
    checking = true;
    try {
      return allowed(scene.placementOptions.canMove, nodeId) && scene === host.scene();
    } finally {
      checking = false;
    }
  }

  function run(
    owner: PlacementEditor | null,
    kind: PlacementChange['kind'],
    prepare: (model: PlacementModel) => PlacementDraft | PlacementReason,
    drop?: PendingDrop,
  ): PlacementResult {
    const scene = host.scene();
    const model = scene?.placement;
    if (!owner || owner !== editor || !scene || !model) {
      return refuse('stale');
    }
    if (checking || (!drop && host.active())) {
      return refuse('unavailable');
    }
    const { canMove, onChange } = scene.placementOptions!;
    const revision = model.revision;
    const updateRevision = setRevision;
    const invalid = (final = false): PlacementReason | undefined => {
      // A context query can itself release or replace the installation.
      const ready = host.ready() && (drop ? drop.current(final) : !host.active());
      if (owner !== editor || host.scene()?.placement !== model || revision !== model.revision) {
        return 'stale';
      }
      if (!ready) {
        return 'unavailable';
      }
    };
    checking = true;
    try {
      const unavailable = invalid();
      if (unavailable) {
        return refuse(unavailable);
      }
      const draft = prepare(model);
      const changed = invalid();
      if (changed) {
        return refuse(changed);
      }
      if (typeof draft === 'string') {
        return refuse(draft);
      }
      const { transaction } = draft;
      const permitted = allowed(canMove, transaction.forward.nodeId);
      const reason = invalid(true);
      if (reason || !permitted) {
        return refuse(reason ?? 'denied');
      }
      host.publish(host.scene()!, draft, () => {
        updateRevision?.(transaction.revision);
        const notify = drop?.accepted();
        // The last preview callback and the first GPU upload can both
        // retire this editor. Let the host save the committed state first.
        checking = false;
        let failed = false;
        let primary: unknown;
        try {
          onChange?.(Object.freeze({ kind, transaction }), owner);
        } catch (error) {
          failed = true;
          primary = error;
        }
        try {
          notify?.();
        } catch (error) {
          if (!failed) {
            throw error;
          }
        }
        if (failed) {
          throw primary;
        }
      });
      return Object.freeze({ ok: true as const, kind, transaction });
    } finally {
      checking = false;
    }
  }

  function createEditor(initialRevision: number): {
    readonly handle: PlacementEditor;
    readonly setRevision: (revision: number) => void;
  } {
    let lastRevision = initialRevision;
    function current() {
      check(owner === editor, 'Stale placement editor');
      return host.scene()!.placement!;
    }
    const owner: PlacementEditor = {
      get revision() {
        return owner === editor ? current().revision : lastRevision;
      },
      get(nodeId) {
        return owner === editor ? current().get(nodeId) : null;
      },
      begin(nodeId) {
        if (owner !== editor) {
          return refuseBegin('stale');
        }
        const ready = !checking && !host.active() && host.ready();
        if (owner !== editor) {
          return refuseBegin('stale');
        }
        if (!ready) {
          return refuseBegin('unavailable');
        }
        const reason = host.begin(nodeId);
        if (owner !== editor) {
          return refuseBegin('stale');
        }
        return reason ? refuseBegin(reason) : OK_BEGIN;
      },
      cancel() {
        return owner === editor && host.cancel();
      },
      move(nodeId, destination) {
        return run(owner, 'move', (model) => model.move(nodeId, destination));
      },
      undo(transaction) {
        return run(owner, 'undo', (model) => model.undo(transaction));
      },
      save() {
        return current().save();
      },
    };
    return {
      handle: Object.freeze(owner),
      setRevision(next) {
        lastRevision = next;
      },
    };
  }

  return {
    get editor() {
      return editor;
    },
    install() {
      const model = host.scene()?.placement;
      if (model) {
        const next = createEditor(model.revision);
        editor = next.handle;
        setRevision = next.setRevision;
      } else {
        editor = null;
        setRevision = null;
      }
      return editor;
    },
    allow,
    move(nodeId, target, drop) {
      return run(editor, 'move', (model) => model.move(nodeId, target), drop);
    },
  };
}
