import { check, isPlainObject, own } from '../guards.js';
import type { RowAddress } from '../layout/handle.js';
import type { Bounds, SceneSnapshot } from '../layout/snapshot.js';
import type { WorldPoint } from '../viewport/geometry.js';
import type { PickResult } from './pick.js';
import {
  applyHighlightPatch,
  assertAttached,
  buildHighlights,
  buildTargetIndex,
  findSingleSelectionDelta,
  patchHighlights,
  registerControllerIndex,
  requireTarget,
  sameArray,
  sameHighlights,
  targetFor,
  type HighlightPatch,
  type HighlightState,
  type SelectionDelta,
  type TargetIndex,
  validateHit,
} from './target-index.js';

export type SelectionMode = 'replace' | 'toggle' | 'add' | 'remove';
export type HighlightRole = 'selected' | 'hovered' | 'focused';
export type InteractionSource = 'pointer' | 'keyboard' | 'programmatic' | 'scene';

export type InteractionTarget =
  | {
      readonly kind: 'node';
      readonly id: string;
      readonly containerId: string;
      readonly fragmentId: string;
      readonly fragmentIndex: number;
      readonly address: RowAddress;
      /** World bounds of the static height envelope. */
      readonly bounds: Bounds;
    }
  | {
      readonly kind: 'landmark';
      readonly id: string;
      readonly landmarkKind: string;
      readonly containerId: string;
      readonly fragmentId: string;
      readonly fragmentIndex: number;
      readonly address: RowAddress;
      /** World bounds of the static height envelope. */
      readonly bounds: Bounds;
    }
  | {
      readonly kind: 'container';
      readonly id: string;
      readonly parentId: string | null;
      readonly fragmentIds: readonly string[];
      readonly fragmentIndices: readonly number[];
      /** Ground bounds covering the container's fragments at z = 0. */
      readonly bounds: Bounds;
    };

export interface HoverChangeEvent {
  /** Previous hovered ID; remains set even when a controlled ID is absent from the scene. */
  readonly previousId: string | null;
  readonly previous: InteractionTarget | null;
  readonly next: InteractionTarget | null;
  readonly hit: PickResult | null;
  readonly source: InteractionSource;
}

export interface SelectionChangeEvent {
  readonly previous: readonly string[];
  readonly next: readonly string[];
  readonly target: InteractionTarget | null;
  readonly hit: PickResult | null;
  readonly mode: SelectionMode;
  readonly source: InteractionSource;
}

export interface BackgroundClickEvent {
  readonly worldPoint: Readonly<WorldPoint>;
  readonly previousSelection: readonly string[];
  /** True when the click requested clearing a nonempty selection. */
  readonly clearRequested: boolean;
  readonly source: InteractionSource;
}

export interface FocusChangeEvent {
  readonly previous: InteractionTarget | null;
  readonly next: InteractionTarget | null;
  readonly source: InteractionSource;
}

export type HighlightTarget =
  | {
      readonly kind: 'node';
      readonly id: string;
      /** A nonempty subset in selected, hovered, focused order. */
      readonly roles: readonly HighlightRole[];
      readonly fragmentIndex: number;
      readonly address: RowAddress;
      /** World bounds of the static height envelope. */
      readonly bounds: Bounds;
    }
  | {
      readonly kind: 'landmark';
      readonly id: string;
      readonly landmarkKind: string;
      /** A nonempty subset in selected, hovered, focused order. */
      readonly roles: readonly HighlightRole[];
      readonly fragmentIndex: number;
      readonly address: RowAddress;
      /** World bounds of the static height envelope. */
      readonly bounds: Bounds;
    }
  | {
      readonly kind: 'container';
      readonly id: string;
      /** A nonempty subset in selected, hovered, focused order. */
      readonly roles: readonly HighlightRole[];
      readonly fragmentIndices: readonly number[];
      /** Ground bounds covering the container's fragments at z = 0. */
      readonly bounds: Bounds;
    };

export interface ControlledInteractionState {
  readonly selection?: readonly string[];
  readonly hover?: string | null;
}

export interface InteractionControllerOptions {
  readonly snapshot: SceneSnapshot;
  /** When defined, the host owns selection and updates it with sync(). */
  readonly selection?: readonly string[];
  readonly defaultSelection?: readonly string[];
  /** When defined (including null), the host owns hover and updates it with sync(). */
  readonly hover?: string | null;
  readonly defaultHover?: string | null;
  readonly invalidate?: () => void;
  readonly onHoverChange?: (event: HoverChangeEvent) => void;
  readonly onSelectionChange?: (event: SelectionChangeEvent) => void;
  readonly onBackgroundClick?: (event: BackgroundClickEvent) => void;
  readonly onFocusChange?: (event: FocusChangeEvent) => void;
}

export interface InteractionController {
  readonly snapshot: SceneSnapshot;
  readonly selection: readonly string[];
  readonly hoveredId: string | null;
  readonly focusedId: string | null;
  readonly selectionControlled: boolean;
  readonly hoverControlled: boolean;
  /** Monotonic revision of this controller's highlights. */
  readonly highlightRevision: number;
  getTarget(id: string): InteractionTarget | null;
  getHighlights(this: void): readonly HighlightTarget[];
  applyHoverHit(hit: PickResult, source?: InteractionSource): void;
  applyClickHit(hit: PickResult, mode?: SelectionMode, source?: InteractionSource): void;
  select(id: string, mode?: SelectionMode, source?: InteractionSource): void;
  clearSelection(source?: InteractionSource): void;
  setHover(id: string | null, source?: InteractionSource): void;
  setFocus(id: string | null, source?: InteractionSource): void;
  sync(state: ControlledInteractionState): void;
  setScene(snapshot: SceneSnapshot): void;
  subscribe(this: void, listener: () => void): () => void;
}

// A string removes that target. Null requests a rebuild after a wholesale change.
type HighlightListener = (changes: readonly (HighlightTarget | string)[] | null) => void;
const highlightListeners = /* @__PURE__ */ new WeakMap<
  InteractionController,
  Set<HighlightListener>
>();

export function subscribeHighlightChanges(
  controller: InteractionController,
  listener: HighlightListener,
): () => void {
  const listeners = highlightListeners.get(controller)!;
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const mintedSelections = /* @__PURE__ */ new WeakSet<readonly string[]>();
const EMPTY_SELECTION: readonly string[] = /* @__PURE__ */ Object.freeze([]);
const EMPTY_SELECTION_SET = /* @__PURE__ */ new Set<string>();
const EMPTY_PARSED_SELECTION = /* @__PURE__ */ Object.freeze({
  ids: EMPTY_SELECTION,
  set: EMPTY_SELECTION_SET,
});

function mintSelection(ids: string[]): readonly string[] {
  if (ids.length === 0) {
    return EMPTY_SELECTION;
  }
  const frozen = Object.freeze(ids);
  mintedSelections.add(frozen);
  return frozen;
}

function readSelection(
  input: unknown,
  previous = EMPTY_SELECTION,
): {
  readonly ids: readonly string[];
  readonly set?: Set<string>;
} {
  check(Array.isArray(input), 'Expected an array for selection');
  const items: readonly unknown[] = input;
  if (mintedSelections.has(input)) {
    return { ids: input };
  }
  const length = items.length;
  if (length === 0) {
    return EMPTY_PARSED_SELECTION;
  }
  let set: Set<string> | undefined;
  for (let i = 0; i < length; i++) {
    const id = items[i];
    if (!set && i < previous.length && id === previous[i]) {
      continue;
    }
    set ??= new Set(previous.slice(0, i));
    check(typeof id === 'string' && id.length > 0, 'Invalid selection ID');
    set.add(id);
  }
  if (!set && length === previous.length) {
    return { ids: previous };
  }
  set ??= new Set(previous.slice(0, length));
  return { ids: mintSelection([...set]), set };
}

function validateHover(id: unknown): asserts id is string | null {
  check(id === null || (typeof id === 'string' && id.length > 0), 'Invalid hover ID');
}

function validateSource(source: InteractionSource): void {
  check(
    source === 'pointer' ||
      source === 'keyboard' ||
      source === 'programmatic' ||
      source === 'scene',
    'Invalid interaction source',
  );
}

function validateMode(mode: SelectionMode): void {
  check(
    mode === 'replace' || mode === 'toggle' || mode === 'add' || mode === 'remove',
    'Invalid selection mode',
  );
}

function selectId(
  selection: readonly string[],
  selectedSet: ReadonlySet<string>,
  id: string,
  mode: SelectionMode,
): readonly string[] {
  if (mode === 'replace') {
    return selection.length === 1 && selection[0] === id ? selection : mintSelection([id]);
  }
  const contains = selectedSet.has(id);
  if (contains) {
    if (mode === 'add') {
      return selection;
    }
    if (selection.length === 1) {
      return EMPTY_SELECTION;
    }
    const next = [...selection];
    next.splice(selection.indexOf(id), 1);
    return mintSelection(next);
  }
  if (mode === 'remove') {
    return selection;
  }
  const next = [...selection];
  next.push(id);
  return mintSelection(next);
}

function knownId(index: TargetIndex, id: string | null): string | null {
  return id !== null && index.slots.has(id) ? id : null;
}

interface ListenerEntry {
  listener: (() => void) | undefined;
}

function createUnsubscribe(listeners: Set<ListenerEntry>, entry: ListenerEntry): () => void {
  let activeListeners: Set<ListenerEntry> | null = listeners;
  let activeEntry: ListenerEntry | null = entry;
  return () => {
    if (activeListeners !== null && activeEntry !== null) {
      activeListeners.delete(activeEntry);
      activeListeners = null;
      activeEntry = null;
    }
  };
}

export function createInteractionController(
  options: InteractionControllerOptions,
): InteractionController {
  return createInteractionControllerWithLifetime(options, () => true).controller;
}

export function createInteractionControllerWithLifetime(
  options: InteractionControllerOptions,
  isLive: () => boolean,
  isHitCurrent = () => true,
): { controller: InteractionController; clearListeners: () => void } {
  check(isPlainObject(options), 'Expected interaction controller options');
  const invalidate = own(options, 'invalidate');
  const onHoverChange = own(options, 'onHoverChange');
  const onSelectionChange = own(options, 'onSelectionChange');
  const onBackgroundClick = own(options, 'onBackgroundClick');
  const onFocusChange = own(options, 'onFocusChange');
  for (const callback of [
    invalidate,
    onHoverChange,
    onSelectionChange,
    onBackgroundClick,
    onFocusChange,
  ]) {
    check(callback === undefined || typeof callback === 'function', 'Invalid interaction callback');
  }

  const ownedSelection = own(options, 'selection');
  const defaultSelection = own(options, 'defaultSelection');
  const ownedHover = own(options, 'hover');
  const defaultHover = own(options, 'defaultHover');
  const selectionControlled = ownedSelection !== undefined;
  const hoverControlled = ownedHover !== undefined;
  check(!selectionControlled || defaultSelection === undefined, 'Conflicting selection options');
  check(!hoverControlled || defaultHover === undefined, 'Conflicting hover options');

  const initialSelection = ownedSelection !== undefined ? ownedSelection : defaultSelection;
  const initialHover = ownedHover !== undefined ? ownedHover : defaultHover;
  const parsedSelection =
    initialSelection === undefined ? EMPTY_PARSED_SELECTION : readSelection(initialSelection);
  let selection = parsedSelection.ids;
  let selectionSet = parsedSelection.set ?? new Set(selection);
  let hoveredId = initialHover === undefined ? null : initialHover;
  let focusedId: string | null = null;
  validateHover(hoveredId);

  let index = buildTargetIndex(options.snapshot);
  if (!selectionControlled) {
    for (const id of selection) {
      check(index.slots.has(id), 'Unknown interaction target');
    }
  }
  if (!hoverControlled && hoveredId !== null) {
    check(index.slots.has(hoveredId), 'Unknown interaction target');
  }
  let hoveredTarget = onHoverChange === undefined ? null : targetFor(index, hoveredId);
  let focusedTarget: InteractionTarget | null = null;
  let highlightState: HighlightState = buildHighlights(index, selection, hoveredId, focusedId);
  let highlightRevision = 0;

  const listeners = new Set<ListenerEntry>();
  const overlayListeners = new Set<HighlightListener>();
  const eventQueue: Array<() => void> = [];
  let draining = false;
  let dirtyInvalidate = false;
  let dirtySubscribe = false;
  let highlightChanges: readonly (HighlightTarget | string)[] | null | undefined;
  let drainFailed = false;
  let drainError: unknown;
  const bgPoint: WorldPoint = { u: 0, v: 0, z: 0 };

  function enqueue<Event>(
    callback: (event: Event) => void,
    event: Event,
    requiresPresentation = false,
  ): void {
    const targetIndex = index;
    eventQueue.push(() => {
      if (targetIndex === index && (!requiresPresentation || isHitCurrent())) {
        callback(event);
      }
    });
  }

  function runDrained(fn: () => void): void {
    if (!isLive()) {
      return;
    }
    try {
      fn();
    } catch (error) {
      if (!drainFailed) {
        drainFailed = true;
        drainError = error;
        eventQueue.length = 0;
      }
    }
  }

  function drain(): void {
    if (draining) {
      return;
    }
    draining = true;
    drainFailed = false;
    drainError = undefined;
    let head = 0;
    let recoveryPasses = 0;
    try {
      // System observers see reentrant commits before the next queued user event.
      // After an exception, drop remaining user callbacks but flush committed state to
      // invalidate and subscribers (bounded against oscillating throwing listeners).
      while (
        isLive() &&
        ((!drainFailed && head < eventQueue.length) ||
          ((dirtyInvalidate || dirtySubscribe || highlightChanges !== undefined) &&
            (!drainFailed || recoveryPasses++ < 8)))
      ) {
        if (highlightChanges !== undefined) {
          const changes = highlightChanges;
          highlightChanges = undefined;
          for (const listener of overlayListeners) {
            runDrained(() => listener(changes));
          }
        } else if (dirtyInvalidate) {
          dirtyInvalidate = false;
          if (invalidate !== undefined) {
            runDrained(invalidate);
          }
        } else if (dirtySubscribe) {
          dirtySubscribe = false;
          if (listeners.size === 1) {
            runDrained(listeners.values().next().value!.listener!);
          } else if (listeners.size > 1) {
            for (const entry of [...listeners]) {
              if (listeners.has(entry)) {
                runDrained(entry.listener!);
              }
            }
          }
        } else {
          runDrained(eventQueue[head++]!);
        }
      }
      if (drainFailed) {
        throw drainError;
      }
    } finally {
      eventQueue.length = 0;
      dirtyInvalidate = false;
      dirtySubscribe = false;
      highlightChanges = undefined;
      drainFailed = false;
      drainError = undefined;
      draining = false;
    }
  }

  function commit(
    nextIndex: TargetIndex,
    nextSelection: readonly string[],
    nextHover: string | null,
    nextFocus: string | null,
    nextSelectionSet?: Set<string>,
    knownDelta?: SelectionDelta,
  ): void {
    const sceneChanged = nextIndex !== index;
    const selectionChanged = knownDelta !== undefined || !sameArray(selection, nextSelection);
    const hoverChanged = hoveredId !== nextHover;
    const focusChanged = focusedId !== nextFocus;
    if (!sceneChanged && !selectionChanged && !hoverChanged && !focusChanged) {
      return;
    }

    const selectionDelta =
      !sceneChanged && selectionChanged
        ? (knownDelta ?? findSingleSelectionDelta(selection, nextSelection))
        : undefined;

    let nextHighlightState: HighlightState | null = null;
    let highlightPatch: HighlightPatch | null = null;
    let highlightsChanged: boolean;
    if (!sceneChanged && (!selectionChanged || selectionDelta !== undefined)) {
      highlightPatch = patchHighlights(
        index,
        highlightState,
        selectionSet,
        hoveredId,
        nextHover,
        focusedId,
        nextFocus,
        selectionDelta,
      );
      highlightsChanged = highlightPatch !== null;
    } else {
      nextHighlightState = buildHighlights(nextIndex, nextSelection, nextHover, nextFocus);
      highlightsChanged = !sameHighlights(highlightState.targets, nextHighlightState.targets);
    }

    const nextHoveredTarget =
      onHoverChange === undefined
        ? null
        : sceneChanged || hoverChanged
          ? targetFor(nextIndex, nextHover)
          : hoveredTarget;
    const nextFocusedTarget =
      onFocusChange === undefined
        ? null
        : sceneChanged || focusChanged
          ? targetFor(nextIndex, nextFocus)
          : focusedTarget;
    check(
      !highlightsChanged || highlightRevision < Number.MAX_SAFE_INTEGER,
      'Interaction highlight revision exhausted',
    );

    index = nextIndex;
    if (selectionChanged) {
      selection = nextSelection;
      if (nextSelectionSet !== undefined) {
        selectionSet = nextSelectionSet;
      } else if (nextSelection.length === 0) {
        selectionSet = EMPTY_SELECTION_SET;
      } else if (selectionDelta !== undefined) {
        if (selectionSet === EMPTY_SELECTION_SET) {
          selectionSet = new Set([selectionDelta.id]);
        } else if (selectionDelta.added) {
          selectionSet.add(selectionDelta.id);
        } else {
          selectionSet.delete(selectionDelta.id);
        }
      } else {
        selectionSet = new Set(nextSelection);
      }
    }
    hoveredId = nextHover;
    focusedId = nextFocus;
    hoveredTarget = nextHoveredTarget;
    focusedTarget = nextFocusedTarget;
    if (highlightsChanged) {
      highlightState =
        highlightPatch !== null
          ? applyHighlightPatch(highlightState, highlightPatch)
          : nextHighlightState!;
      highlightRevision++;
      dirtyInvalidate = true;
    }
    if (overlayListeners.size && (highlightsChanged || sceneChanged)) {
      highlightChanges = highlightChanges === undefined ? (highlightPatch?.changes ?? null) : null;
    }
    dirtySubscribe = true;
  }

  function changeSelection(
    id: string | null,
    mode: SelectionMode,
    source: InteractionSource,
    hit: PickResult | null,
  ): void {
    const previous = selection;
    const next = id === null ? EMPTY_SELECTION : selectId(selection, selectionSet, id, mode);
    if (next === previous) {
      return;
    }
    const target = onSelectionChange === undefined ? null : targetFor(index, id);
    if (!selectionControlled) {
      let knownDelta: SelectionDelta | undefined;
      if (id !== null && mode !== 'replace') {
        knownDelta = { id, added: next.length > previous.length };
      } else if (id !== null && previous.length === 0) {
        knownDelta = { id, added: true };
      } else if (id === null && previous.length === 1) {
        knownDelta = { id: previous[0]!, added: false };
      }
      commit(index, next, hoveredId, focusedId, undefined, knownDelta);
    }
    if (onSelectionChange !== undefined) {
      enqueue(onSelectionChange, { previous, next, target, hit, mode, source }, hit !== null);
    }
  }

  function changeHover(
    nextId: string | null,
    hit: PickResult | null,
    source: InteractionSource,
  ): void {
    if (nextId === hoveredId) {
      return;
    }
    const previousId = hoveredId;
    const previous = hoveredTarget;
    let next: InteractionTarget | null;
    if (hoverControlled) {
      next = onHoverChange === undefined ? null : targetFor(index, nextId);
    } else {
      commit(index, selection, nextId, focusedId);
      next = hoveredTarget;
    }
    if (onHoverChange !== undefined) {
      enqueue(onHoverChange, { previousId, previous, next, hit, source }, hit !== null);
    }
    drain();
  }

  const controller: InteractionController = {
    get snapshot() {
      return index.snapshot;
    },
    get selection() {
      return selection;
    },
    get hoveredId() {
      return hoveredId;
    },
    get focusedId() {
      return focusedId;
    },
    selectionControlled,
    hoverControlled,
    get highlightRevision() {
      return highlightRevision;
    },
    getTarget(id) {
      return targetFor(index, id);
    },
    getHighlights() {
      return highlightState.targets;
    },
    applyHoverHit(hit, source = 'pointer') {
      validateSource(source);
      const targetId = validateHit(index, hit);
      changeHover(targetId, hit, source);
    },
    applyClickHit(hit, mode = 'replace', source = 'pointer') {
      validateMode(mode);
      validateSource(source);
      const targetId = validateHit(
        index,
        hit,
        onBackgroundClick !== undefined ? bgPoint : undefined,
      );
      if (targetId === null) {
        const previousSelection = selection;
        const clearRequested = mode === 'replace' && previousSelection.length > 0;
        const worldPoint =
          onBackgroundClick === undefined
            ? null
            : Object.freeze({ u: bgPoint.u, v: bgPoint.v, z: bgPoint.z });
        if (clearRequested) {
          changeSelection(null, mode, source, hit);
        }
        if (onBackgroundClick !== undefined && worldPoint !== null) {
          enqueue(
            onBackgroundClick,
            { worldPoint, previousSelection, clearRequested, source },
            true,
          );
        }
      } else {
        changeSelection(targetId, mode, source, hit);
      }
      drain();
    },
    select(id, mode = 'replace', source = 'programmatic') {
      validateMode(mode);
      validateSource(source);
      requireTarget(index, id);
      changeSelection(id, mode, source, null);
      drain();
    },
    clearSelection(source = 'programmatic') {
      validateSource(source);
      changeSelection(null, 'replace', source, null);
      drain();
    },
    setHover(id, source = 'programmatic') {
      validateSource(source);
      if (id !== null) {
        requireTarget(index, id);
      }
      changeHover(id, null, source);
    },
    setFocus(id, source = 'programmatic') {
      validateSource(source);
      if (id !== null) {
        requireTarget(index, id);
      }
      if (id === focusedId) {
        return;
      }
      const previous = focusedTarget;
      commit(index, selection, hoveredId, id);
      if (onFocusChange !== undefined) {
        enqueue(onFocusChange, { previous, next: focusedTarget, source });
      }
      drain();
    },
    sync(state) {
      check(isPlainObject(state), 'Expected controlled interaction state');
      const syncedSelection = own(state, 'selection');
      const syncedHover = own(state, 'hover');
      check(syncedSelection === undefined || selectionControlled, 'Selection is uncontrolled');
      check(syncedHover === undefined || hoverControlled, 'Hover is uncontrolled');
      const nextSel =
        syncedSelection === undefined ? null : readSelection(syncedSelection, selection);
      if (!isLive()) {
        return;
      }
      const nextHover = syncedHover === undefined ? hoveredId : syncedHover;
      validateHover(nextHover);
      commit(index, nextSel?.ids ?? selection, nextHover, focusedId, nextSel?.set);
      drain();
    },
    setScene(snapshot) {
      if (snapshot === index.snapshot) {
        assertAttached(index);
        return;
      }

      const nextIndex = buildTargetIndex(snapshot);
      const previousSelection = selection;
      const previousHoverId = hoveredId;
      const previousHover = hoveredTarget;
      const previousFocusId = focusedId;
      const previousFocus = focusedTarget;
      const nextSelection = selectionControlled
        ? selection
        : selection.every((id) => nextIndex.slots.has(id))
          ? selection
          : mintSelection(selection.filter((id) => nextIndex.slots.has(id)));
      const nextHover = hoverControlled ? hoveredId : knownId(nextIndex, hoveredId);
      const nextFocus = knownId(nextIndex, focusedId);

      commit(nextIndex, nextSelection, nextHover, nextFocus);
      if (previousHoverId !== hoveredId && onHoverChange !== undefined) {
        enqueue(onHoverChange, {
          previousId: previousHoverId,
          previous: previousHover,
          next: hoveredTarget,
          hit: null,
          source: 'scene',
        });
      }
      if (previousSelection !== selection && onSelectionChange !== undefined) {
        enqueue(onSelectionChange, {
          previous: previousSelection,
          next: selection,
          target: null,
          hit: null,
          mode: 'remove',
          source: 'scene',
        });
      }
      if (previousFocusId !== focusedId && onFocusChange !== undefined) {
        enqueue(onFocusChange, {
          previous: previousFocus,
          next: focusedTarget,
          source: 'scene',
        });
      }
      drain();
    },
    subscribe(listener) {
      check(typeof listener === 'function', 'Invalid interaction listener');
      const entry: ListenerEntry = { listener };
      listeners.add(entry);
      return createUnsubscribe(listeners, entry);
    },
  };
  registerControllerIndex(controller, () => index);
  highlightListeners.set(controller, overlayListeners);
  return {
    controller,
    clearListeners() {
      for (const entry of listeners) {
        entry.listener = undefined;
      }
      listeners.clear();
      overlayListeners.clear();
    },
  };
}
