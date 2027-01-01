import { check, hasPlainObject } from '../guards.js';
import type {
  LayoutTransaction,
  NodePlace,
  NodeSlot,
  PlacementState,
  PlacementStep,
  PlacementSteps,
} from '../layout/placement-state.js';
import type { PlacementDraft, PlacementModel, PlacementReason } from '../layout/placement.js';
import type { ExplicitSceneBinding } from './scene.js';

export type { PlacementReason };

export interface PlacementChange {
  readonly kind: 'move' | 'swap' | 'undo';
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
  /** Both resulting places when the host permits this exchange. */
  readonly swap: readonly [PlacementStep, PlacementStep] | null;
}

export interface PlacementOptions {
  /** Identity of the complete, unchanged input layout, assigned by the host. */
  readonly baseKey: string;
  readonly initial?: PlacementState;
  /** Required for each participant, including on undo. */
  readonly canMove: (nodeId: string) => boolean;
  /** Exchanges require explicit permission in addition to canMove for both nodes. */
  readonly canSwap?: (
    steps: readonly [PlacementStep, PlacementStep],
    action: 'swap' | 'undo',
  ) => boolean;
  /** Called once synchronously after this installation binds, before interaction subscribers run. */
  readonly onInstall?: (editor: PlacementEditor) => void;
  /** Receives the latest preview, or null when it clears. A preview never moves a node. */
  readonly onPreview?: (preview: PlacementPreview | null) => void;
  /** Called once per accepted transaction, with the active editor available to save before preview cleanup. */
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
  /** Exchange two known nodes at this installation's expected revision. */
  swap(this: void, nodeId: string, otherId: string, expectedRevision: number): PlacementResult;
  /** Restore all prior places and pin states of the latest accepted move or swap. */
  undo(this: void, transaction: LayoutTransaction): PlacementResult;
  save(this: void): PlacementState;
}

const OK_BEGIN: PlacementBeginResult = Object.freeze({ ok: true as const });

function refuse(reason: PlacementReason): { readonly ok: false; readonly reason: PlacementReason } {
  return Object.freeze({ ok: false as const, reason });
}

export function readPlacementOptions(value?: PlacementOptions): PlacementOptions | undefined {
  if (value === undefined) {
    return;
  }
  check(hasPlainObject(value), 'Invalid placement options');
  const { baseKey, initial, canMove, canSwap, onInstall, onPreview, onChange } = value;
  check(typeof baseKey === 'string' && baseKey.length > 0, 'Invalid placement baseKey');
  check(typeof canMove === 'function', 'Placement requires canMove');
  check(canSwap === undefined || typeof canSwap === 'function', 'Invalid placement canSwap');
  check(onInstall === undefined || typeof onInstall === 'function', 'Invalid placement onInstall');
  check(onPreview === undefined || typeof onPreview === 'function', 'Invalid placement onPreview');
  check(onChange === undefined || typeof onChange === 'function', 'Invalid placement onChange');
  return {
    baseKey,
    canMove,
    ...(canSwap && { canSwap }),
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
  checkMove(this: void, nodeId: string): PlacementReason | undefined;
  checkSwap(
    this: void,
    steps: readonly [PlacementStep, PlacementStep],
    current: () => boolean,
  ): PlacementReason | undefined;
  swap(
    this: void,
    nodeId: string,
    otherId: string,
    revision: number,
    drop: PendingDrop,
  ): PlacementResult;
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

function allowed(policy: () => boolean): boolean {
  try {
    return policy() === true;
  } catch {
    return false;
  }
}

function authorize(
  { canMove, canSwap }: PlacementOptions,
  steps: PlacementSteps,
  action: 'swap' | 'undo',
  invalid: (final: boolean) => PlacementReason | undefined,
): PlacementReason | undefined {
  for (const { nodeId } of steps) {
    const permitted = allowed(() => canMove(nodeId));
    const reason = invalid(steps.length === 1);
    if (reason || !permitted) {
      return reason ?? 'denied';
    }
  }
  if (steps.length === 2) {
    const permitted = !!canSwap && allowed(() => canSwap(steps, action));
    const reason = invalid(true);
    if (reason || !permitted) {
      return reason ?? 'denied';
    }
  }
}

/** Share the final authorization and publication barrier across input and commands.
 * Handles point back to the installation, never to its borrowed snapshot. */
export function createPlacementRuntime(host: PlacementRuntimeHost): PlacementRuntime {
  let editor: PlacementEditor | null = null;
  let setRevision: ((revision: number) => void) | null = null;
  let checking = false;

  function checkMove(nodeId: string): PlacementReason | undefined {
    const scene = host.scene();
    if (checking || !scene?.placementOptions) {
      return 'unavailable';
    }
    checking = true;
    try {
      const { canMove } = scene.placementOptions;
      const permitted = allowed(() => canMove(nodeId));
      if (scene !== host.scene()) {
        return 'unavailable';
      }
      return permitted ? undefined : 'denied';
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
    const { onChange } = scene.placementOptions!;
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
      const reason = authorize(
        scene.placementOptions!,
        transaction.forward,
        kind === 'undo' ? 'undo' : 'swap',
        invalid,
      );
      if (reason) {
        return refuse(reason);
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
          return refuse('stale');
        }
        const ready = !checking && !host.active() && host.ready();
        if (owner !== editor) {
          return refuse('stale');
        }
        if (!ready) {
          return refuse('unavailable');
        }
        const reason = host.begin(nodeId);
        if (owner !== editor) {
          return refuse('stale');
        }
        return reason ? refuse(reason) : OK_BEGIN;
      },
      cancel() {
        return owner === editor && host.cancel();
      },
      move(nodeId, destination) {
        return run(owner, 'move', (model) => model.move(nodeId, destination));
      },
      swap(nodeId, otherId, expectedRevision) {
        return run(owner, 'swap', (model) => model.swap(nodeId, otherId, expectedRevision));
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
    checkMove,
    checkSwap(steps, current) {
      const scene = host.scene();
      const model = scene?.placement;
      if (checking || !model || !scene?.placementOptions) {
        return 'unavailable';
      }
      const owner = editor;
      const revision = model.revision;
      const invalid = () =>
        host.ready() &&
        current() &&
        owner === editor &&
        scene === host.scene() &&
        revision === model.revision
          ? undefined
          : 'unavailable';
      checking = true;
      try {
        return invalid() ?? authorize(scene.placementOptions, steps, 'swap', invalid);
      } finally {
        checking = false;
      }
    },
    swap(nodeId, otherId, revision, drop) {
      return run(editor, 'swap', (model) => model.swap(nodeId, otherId, revision), drop);
    },
    move(nodeId, target, drop) {
      return run(editor, 'move', (model) => model.move(nodeId, target), drop);
    },
  };
}
