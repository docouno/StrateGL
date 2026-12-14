import { check, isPlainObject } from '../guards.js';
import { validateAccessibilityOptions } from '../interaction/accessibility.js';
import { validateInteractionOptions, type ActiveController } from '../interaction/controller.js';
import type { EngineInteraction, EngineOptions } from './engine.js';
import { checkLodBudget } from './scene.js';

const EMPTY_SELECTION: readonly string[] = /* @__PURE__ */ Object.freeze([]);

interface PendingListener {
  readonly listener: () => void;
  unsub: (() => void) | null;
}

export interface InteractionSlot {
  readonly api: EngineInteraction;
  set(controller: ActiveController): void;
  revoke(): void;
}

/** A retained interaction handle keeps only this slot. Revocation clears its
 * reference to the controller and drops pending subscriptions before observers run. */
export function createInteractionSlot(acceptPending = false): InteractionSlot {
  let current: ActiveController | null = null;
  let open = acceptPending;
  let revoked = false;
  const pending = new Set<PendingListener>();

  function write(): ActiveController {
    check(current !== null, 'No current interaction');
    return current;
  }

  const api: EngineInteraction = {
    get selection() {
      return current?.selection ?? EMPTY_SELECTION;
    },
    get hoveredId() {
      return current?.hoveredId ?? null;
    },
    get focusedId() {
      return current?.focusedId ?? null;
    },
    getTarget(id) {
      return current?.getTarget(id) ?? null;
    },
    select(id, mode, source) {
      write().select(id, mode, source);
    },
    clearSelection(source) {
      write().clearSelection(source);
    },
    setHover(id, source) {
      write().setHover(id, source);
    },
    setFocus(id, source) {
      write().setFocus(id, source);
    },
    sync(state) {
      write().sync(state);
    },
    subscribe(listener) {
      if (current !== null) {
        return current.subscribe(listener);
      }
      check(open && !revoked, 'No current interaction');
      check(typeof listener === 'function', 'Expected an interaction listener');
      const entry: PendingListener = { listener, unsub: null };
      pending.add(entry);
      let active = true;
      return () => {
        if (!active) {
          return;
        }
        active = false;
        pending.delete(entry);
        const unsub = entry.unsub;
        entry.unsub = null;
        unsub?.();
      };
    },
  };

  return {
    api,
    set(controller) {
      if (revoked) {
        return;
      }
      current = controller;
      open = false;
      for (const entry of pending) {
        entry.unsub = controller.subscribe(entry.listener);
      }
    },
    revoke() {
      revoked = true;
      open = false;
      current = null;
      for (const entry of pending) {
        const unsub = entry.unsub;
        entry.unsub = null;
        unsub?.();
      }
      pending.clear();
    },
  };
}

export function sourceBudget(options?: {
  readonly lod?: { readonly maxInstances: number };
  readonly containerAccents?: unknown;
}): number {
  check(options?.containerAccents === undefined, 'Pyramid scenes do not accept containerAccents');
  const budget = options?.lod?.maxInstances;
  checkLodBudget(budget);
  return budget;
}

export function sourceError(error: unknown): Error {
  try {
    return error instanceof Error ? error : new Error(String(error));
  } catch {
    return new Error('Pyramid source failed');
  }
}

export function prepareInteractionSettings(
  raw: EngineOptions['interaction'],
  isPyramid: boolean,
): {
  readonly initial: NonNullable<EngineOptions['interaction']>;
  readonly reset: NonNullable<EngineOptions['interaction']>;
} {
  check(raw === undefined || isPlainObject(raw), 'Expected interaction controller options');
  const initial = raw === undefined ? {} : { ...raw };
  if (isPyramid) {
    const parsed = validateInteractionOptions(initial);
    check(
      parsed.selection.length === 0 && parsed.hoveredId === null,
      'Expected empty initial pyramid interaction',
    );
  }
  // Keep the ownership modes and callbacks, never the previous proposal.
  const reset: NonNullable<EngineOptions['interaction']> = {
    ...initial,
    ...(initial.selection !== undefined && { selection: [] }),
    ...(initial.hover !== undefined && { hover: null }),
  };
  delete (reset as { defaultSelection?: unknown }).defaultSelection;
  delete (reset as { defaultHover?: unknown }).defaultHover;
  return { initial, reset };
}

export function prepareAccessibilitySettings(
  raw: EngineOptions['accessibility'],
): NonNullable<EngineOptions['accessibility']> {
  check(raw === undefined || isPlainObject(raw), 'Expected accessibility options');
  const settings = raw === undefined ? {} : { ...raw };
  validateAccessibilityOptions(settings);
  return settings;
}
