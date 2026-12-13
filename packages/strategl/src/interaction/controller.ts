import { afterRead, check, isPlainObject, type ReadSignal } from '../guards.js';
import type { RowAddress } from '../layout/handle.js';
import type { Bounds, SceneSnapshot } from '../layout/snapshot.js';
import type { GraphInstallation } from '../progressive/source.js';
import type { WorldPoint } from '../viewport/geometry.js';
import type { PickResult } from './pick.js';
import {
  applyHighlightPatch,
  assertAttached,
  buildHighlights,
  buildOverviewTargets,
  buildTargetIndex,
  findSingleSelectionDelta,
  isPresented,
  isResident,
  patchHighlights,
  registerControllerIndex,
  requireTarget,
  resolveVisibleFocus,
  sameArray,
  sameHighlights,
  targetFor,
  type HighlightPatch,
  type HighlightState,
  type SelectionDelta,
  type TargetIndex,
  type TargetView,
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
      /** Null while only the promoted object is available. */
      readonly address: RowAddress | null;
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
      /** Null while only the promoted object is available. */
      readonly address: RowAddress | null;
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
      /** Null while only the promoted object is available. */
      readonly address: RowAddress | null;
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
      /** Null while only the promoted object is available. */
      readonly address: RowAddress | null;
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
  /** Required for a graph. Capture the installation with the proposal. */
  readonly installation?: GraphInstallation;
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
type InputCommands = Pick<
  InteractionController,
  | 'getTarget'
  | 'applyHoverHit'
  | 'applyClickHit'
  | 'select'
  | 'clearSelection'
  | 'setHover'
  | 'setFocus'
>;
interface HoverInput {
  revision: number;
  pending: boolean;
}
interface ControllerObservers {
  readonly input: InputCommands;
  readonly signal: ReadSignal;
  readonly hover: HoverInput;
  readonly highlights: Set<HighlightListener>;
  readonly accessibility: Set<AccessibilityListener>;
  hasPresentation(): boolean;
  awaitingFocus(): boolean;
}
const observers = /* @__PURE__ */ new WeakMap<InteractionController, ControllerObservers>();

export function getNativeInput(
  controller: InteractionController,
): Pick<ControllerObservers, 'hover' | 'signal'> {
  return observers.get(controller)!;
}

export function subscribeHighlightChanges(
  controller: InteractionController,
  listener: HighlightListener,
): () => void {
  const listeners = observers.get(controller)!.highlights;
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function acceptsKeyboardInput(controller: InteractionController): boolean {
  return observers.get(controller)?.hasPresentation() ?? true;
}

export function awaitingFocus(controller: InteractionController): boolean {
  return observers.get(controller)?.awaitingFocus() ?? false;
}

type AccessibilityListener = (clear?: boolean) => void;

// Only cancellable internal reads can throw this exact object. A host call
// inside a getter, listener or formatter reports its own failure unchanged.
const INTERRUPTED_INPUT = /* @__PURE__ */ new Error('Interaction input interrupted');

export function interruptedInput(error: unknown): null {
  if (error === INTERRUPTED_INPUT) {
    return null;
  }
  throw error;
}

export function dispatchInput<T>(
  controller: InteractionController,
  command: (input: InputCommands, signal?: ReadSignal) => T,
): T | null {
  const native = observers.get(controller);
  try {
    return command(native?.input ?? controller, native?.signal);
  } catch (error) {
    return interruptedInput(error);
  }
}

export function subscribeAccessibility(
  controller: InteractionController,
  refresh: AccessibilityListener,
): () => void {
  const listeners = observers.get(controller)?.accessibility;
  if (!listeners) {
    return controller.subscribe(() => refresh());
  }
  listeners.add(refresh);
  return () => listeners.delete(refresh);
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
  signal: ReadSignal,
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
  const length = afterRead(items.length, signal);
  if (length === 0) {
    return EMPTY_PARSED_SELECTION;
  }
  let set: Set<string> | undefined;
  for (let i = 0; i < length; i++) {
    const id = items[i];
    signal.throwIfAborted();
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

// Scene transitions can reset a hidden hover even without a pointer.
// Both sources supersede any proposal still waiting for delivery.
function replacesHoverProposal(source: InteractionSource): boolean {
  return source === 'pointer' || source === 'scene';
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
  const snapshot = options?.snapshot;
  check(
    typeof snapshot === 'object' && snapshot !== null && isResident(snapshot),
    'Expected a scene snapshot',
  );
  return createInteractionControllerWithLifetime(
    { interaction: options, snapshot, invalidate: options.invalidate },
    () => true,
  ).controller;
}

interface StagedTargets {
  readonly index: TargetIndex;
  readonly selection: readonly string[];
  readonly selected: Set<string>;
  readonly hover: string | null;
  readonly displayedHover: string | null;
  readonly highlights: HighlightState;
}

interface PreparedInteraction {
  readonly revision: number;
  readonly view: TargetView | undefined;
  readonly focus: string | null;
  readonly restore: string | null;
  readonly hover: string | null;
  readonly displayedHover: string | null;
  readonly proposal: string | null;
  readonly previousHover: InteractionTarget | null;
  readonly hoverTarget: InteractionTarget | null;
  readonly proposalTarget: InteractionTarget | null;
  readonly focusTarget: InteractionTarget | null;
  readonly hit: PickResult | null | undefined;
  readonly patch: HighlightPatch | null;
}

export interface InteractionPresentation {
  /** Includes controlled ID changes that leave the current highlights unchanged. */
  readonly revision: number;
  /** A repeated command on the same target must choose its path again. */
  readonly intent: { readonly id: string | null; readonly revision: number };
  /** A fallback can carry a focus contour without claiming expansion priority. */
  readonly focusOrigin: string | null;
  readonly selected: ReadonlySet<string>;
  reset(waitForFrame: boolean): void;
  /** Invalidate an installation synchronously, including any queued user events. */
  clear(installation: GraphInstallation | null, notifySceneRemoval?: boolean): void;
  /** Publish the explicit scene index validated before replacing the current source. */
  setScene(targets: TargetIndex): void;
  /** Rebind the current IDs to a candidate without publishing their new addresses. */
  stage(targets: TargetIndex): readonly HighlightTarget[];
  discard(): void;
  prepare(
    view: TargetView | undefined,
    hover?: PickResult | null,
  ): readonly (HighlightTarget | string)[] | null;
  commit(): void;
  flush(): void;
}

export function createInteractionControllerWithLifetime(
  {
    interaction: options = {},
    snapshot,
    invalidate,
  }: {
    readonly interaction: Omit<InteractionControllerOptions, 'snapshot' | 'invalidate'> | undefined;
    readonly snapshot: SceneSnapshot | null;
    readonly invalidate?: (() => void) | undefined;
  },
  isLive: () => boolean,
  isHitCurrent = () => true,
  recordHover?: (id: string | null | undefined) => void,
  hasPresentation = () => true,
): {
  controller: InteractionController;
  presentation: InteractionPresentation;
  clearListeners: () => void;
} {
  let generation = 0;
  let retiring: TargetIndex | undefined;
  // A nested command can supersede a speculative change without replacing
  // the installation. Events committed on this installation stay queued.
  let revision = 0;
  // A move or blur can supersede a hit without changing any ID. Count it
  // in hover and frame reads, independently of selection and focus commands.
  const hoverInput = { revision: 0, pending: false };
  function readRevision(includeHover = true): number {
    return includeHover ? revision + hoverInput.revision : revision;
  }
  function isCurrent(owner: number, before?: number): boolean {
    return isLive() && owner === generation && (before === undefined || before === readRevision());
  }

  // A borrowed read can change the displayed shape without changing the
  // installation or interaction revision. Only interrupt uncommitted hits.
  function assertHitCurrent(native: boolean, hit: PickResult | null | undefined): void {
    if (native && hit && !isHitCurrent()) {
      throw INTERRUPTED_INPUT;
    }
  }

  function guardReads(native = false): ReadSignal {
    const owner = generation;
    return {
      throwIfAborted() {
        if (isCurrent(owner)) {
          return;
        }
        if (native) {
          throw INTERRUPTED_INPUT;
        }
        throw new RangeError('Interaction installation changed');
      },
    };
  }

  // Capture both signals once per installation. A public command, even
  // inside a native handler, must report replacement to its caller.
  let commandSignal = guardReads();
  let inputSignal = guardReads(true);
  function commandReads(native: boolean): ReadSignal {
    return native ? inputSignal : commandSignal;
  }

  function advanceGeneration(): void {
    generation++;
    commandSignal = guardReads();
    inputSignal = guardReads(true);
  }

  const setup = commandSignal;
  check(isPlainObject(options, setup), 'Expected interaction controller options');
  const onHoverChange = afterRead(options.onHoverChange, setup);
  const onSelectionChange = afterRead(options.onSelectionChange, setup);
  const onBackgroundClick = afterRead(options.onBackgroundClick, setup);
  const onFocusChange = afterRead(options.onFocusChange, setup);
  for (const callback of [
    invalidate,
    onHoverChange,
    onSelectionChange,
    onBackgroundClick,
    onFocusChange,
  ]) {
    check(callback === undefined || typeof callback === 'function', 'Invalid interaction callback');
  }

  const ownedSelection = afterRead(options.selection, setup);
  const defaultSelection = afterRead(options.defaultSelection, setup);
  const ownedHover = afterRead(options.hover, setup);
  const defaultHover = afterRead(options.defaultHover, setup);
  const selectionControlled = ownedSelection !== undefined;
  const hoverControlled = ownedHover !== undefined;
  check(!selectionControlled || defaultSelection === undefined, 'Conflicting selection options');
  check(!hoverControlled || defaultHover === undefined, 'Conflicting hover options');

  const initialSelection = ownedSelection !== undefined ? ownedSelection : defaultSelection;
  const initialHover = ownedHover !== undefined ? ownedHover : defaultHover;
  const parsedSelection =
    initialSelection === undefined
      ? EMPTY_PARSED_SELECTION
      : readSelection(initialSelection, setup);
  let selection = parsedSelection.ids;
  let selectionSet = parsedSelection.set ?? new Set(selection);
  let hoveredId = initialHover === undefined ? null : initialHover;
  let focusedId: string | null = null;
  validateHover(hoveredId);

  let index = snapshot === null ? buildOverviewTargets() : buildTargetIndex(snapshot, setup);
  let installation: GraphInstallation | null = null;
  let staged: StagedTargets | undefined;
  let initial = snapshot === null ? { selection, hover: hoveredId } : undefined;
  if (initial) {
    selection = EMPTY_SELECTION;
    selectionSet = EMPTY_SELECTION_SET;
    hoveredId = null;
  }
  let restoreId: string | null = null;
  let intent = { id: null as string | null, revision: 0 };
  let prepared: PreparedInteraction | undefined;
  // A controlled host can retain a hidden ID. Only a fresh hit can revive its stale overlay.
  let displayedHover = hoveredId;
  if (!selectionControlled) {
    for (const id of selection) {
      check(index.slots.has(id), 'Unknown interaction target');
    }
  }
  if (!hoverControlled && hoveredId !== null) {
    check(index.slots.has(hoveredId), 'Unknown interaction target');
  }
  let hoveredTarget = onHoverChange === undefined ? null : targetFor(index, hoveredId, setup);
  let focusedTarget: InteractionTarget | null = null;
  let highlightState: HighlightState = buildHighlights(
    index,
    selection,
    hoveredId,
    focusedId,
    setup,
  );
  let highlightRevision = 0;

  const listeners = new Set<ListenerEntry>();
  const overlayListeners = new Set<HighlightListener>();
  const accessibilityListeners = new Set<AccessibilityListener>();
  const eventQueue: Array<() => void> = [];
  let pendingHoverProposal: HoverChangeEvent | undefined;
  let draining = false;
  let dirtyInvalidate = false;
  let dirtySubscribe = false;
  let highlightChanges: readonly (HighlightTarget | string)[] | null | undefined;
  let drainFailed = false;
  let drainError: unknown;
  const bgPoint: WorldPoint = { u: 0, v: 0, z: 0 };

  function currentTarget(id: string | null, native: boolean): InteractionTarget | null {
    const signal = commandReads(native);
    return afterRead(targetFor(index, id, signal), signal);
  }

  function hoverTargetFor(
    next: TargetIndex,
    id: string | null,
    signal: ReadSignal,
  ): InteractionTarget | null {
    return onHoverChange && (next !== index || id !== hoveredId)
      ? targetFor(next, id, signal)
      : hoveredTarget;
  }

  function focusTargetFor(
    next: TargetIndex,
    id: string | null,
    signal: ReadSignal,
  ): InteractionTarget | null {
    return onFocusChange && (next !== index || id !== focusedId)
      ? targetFor(next, id, signal)
      : focusedTarget;
  }

  function enqueue<Event>(
    callback: (event: Event) => void,
    event: Event,
    requiresPresentation = false,
    onStale?: (event: Event) => void,
  ): void {
    const targetIndex = index;
    const scene = generation;
    eventQueue.push(() => {
      if (scene !== generation || targetIndex !== index) {
        return;
      }
      if (requiresPresentation && !isHitCurrent()) {
        onStale?.(event);
      } else {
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
          for (const refresh of accessibilityListeners) {
            runDrained(refresh);
          }
          // A description or announcement can commit a newer state. Finish
          // publishing its highlights and ARIA tree before notifying the host.
          if (dirtySubscribe) {
            continue;
          }
          if (listeners.size === 1) {
            runDrained(listeners.values().next().value!.listener!);
          } else if (listeners.size > 1) {
            for (const entry of [...listeners]) {
              if (listeners.has(entry)) {
                runDrained(entry.listener!);
                // A host listener can also change the active descendant.
                // Refresh the tree before the next listener reads the new state.
                if (dirtySubscribe && accessibilityListeners.size > 0) {
                  break;
                }
              }
            }
          }
        } else {
          runDrained(eventQueue[head++]!);
        }
      }
      if (drainFailed) {
        if (pendingHoverProposal) {
          recordHover?.(undefined);
        }
        throw drainError;
      }
    } finally {
      eventQueue.length = 0;
      pendingHoverProposal = undefined;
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
    {
      nextSelectionSet,
      knownDelta,
      frame,
      native = false,
      hit,
      refreshHover,
      checkingHover = false,
    }: {
      nextSelectionSet?: Set<string> | undefined;
      knownDelta?: SelectionDelta | undefined;
      frame?: PreparedInteraction;
      native?: boolean;
      hit?: PickResult | null;
      refreshHover?: boolean;
      checkingHover?: boolean;
    } = {},
  ): boolean {
    const signal = commandReads(native);
    const before = readRevision(checkingHover);
    const sceneChanged = nextIndex !== index;
    const selectionChanged = knownDelta !== undefined || !sameArray(selection, nextSelection);
    const hoverChanged = hoveredId !== nextHover;
    const focusChanged = focusedId !== nextFocus;
    let nextDisplayedHover = displayedHover;
    if (frame) {
      nextDisplayedHover = frame.displayedHover;
    } else if (hoverChanged || sceneChanged || refreshHover) {
      nextDisplayedHover =
        nextHover !== null && nextIndex.view && !nextIndex.view.visible(nextHover)
          ? null
          : nextHover;
    }
    if (
      !sceneChanged &&
      !selectionChanged &&
      !hoverChanged &&
      !focusChanged &&
      displayedHover === nextDisplayedHover
    ) {
      return true;
    }

    const selectionDelta =
      !sceneChanged && selectionChanged
        ? (knownDelta ?? findSingleSelectionDelta(selection, nextSelection))
        : undefined;

    let nextHighlightState: HighlightState | null = null;
    let highlightPatch: HighlightPatch | null = null;
    let highlightsChanged: boolean;
    if (frame && staged) {
      nextHighlightState = frame.patch
        ? applyHighlightPatch(staged.highlights, frame.patch)
        : staged.highlights;
      highlightsChanged = !sameHighlights(highlightState.targets, nextHighlightState.targets);
    } else if (frame) {
      highlightPatch = frame.patch;
      highlightsChanged = highlightPatch !== null;
    } else if (!sceneChanged && (!selectionChanged || selectionDelta !== undefined)) {
      highlightPatch = patchHighlights(
        index,
        highlightState,
        selectionSet,
        displayedHover,
        nextDisplayedHover,
        focusedId,
        nextFocus,
        selectionDelta,
        signal,
      );
      highlightsChanged = highlightPatch !== null;
    } else {
      nextHighlightState = buildHighlights(
        nextIndex,
        nextSelection,
        nextDisplayedHover,
        nextFocus,
        signal,
      );
      highlightsChanged = !sameHighlights(highlightState.targets, nextHighlightState.targets);
    }

    // Explicit snapshots may run host getters while resolving bounds or targets.
    signal.throwIfAborted();
    if (before !== readRevision(checkingHover)) {
      return false;
    }
    const nextHoveredTarget = frame
      ? frame.hoverTarget
      : hoverTargetFor(nextIndex, nextHover, signal);
    signal.throwIfAborted();
    if (before !== readRevision(checkingHover)) {
      return false;
    }
    const nextFocusedTarget = frame
      ? frame.focusTarget
      : focusTargetFor(nextIndex, nextFocus, signal);
    signal.throwIfAborted();
    if (before !== readRevision(checkingHover)) {
      return false;
    }
    assertHitCurrent(native, hit);
    check(
      !highlightsChanged || highlightRevision < Number.MAX_SAFE_INTEGER,
      'Interaction highlight revision exhausted',
    );

    revision++;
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
    displayedHover = nextDisplayedHover;
    focusedId = nextFocus;
    hoveredTarget = nextHoveredTarget;
    focusedTarget = nextFocusedTarget;
    if (highlightsChanged) {
      highlightState =
        highlightPatch !== null
          ? applyHighlightPatch(highlightState, highlightPatch)
          : nextHighlightState!;
      highlightRevision++;
      if (!frame) {
        dirtyInvalidate = true;
      }
    }
    if (!frame && overlayListeners.size && (highlightsChanged || sceneChanged)) {
      highlightChanges = highlightChanges === undefined ? (highlightPatch?.changes ?? null) : null;
    }
    dirtySubscribe = true;
    return true;
  }

  function changeSelection(
    native: boolean,
    id: string | null,
    mode: SelectionMode,
    source: InteractionSource,
    hit: PickResult | null,
  ): boolean {
    const before = revision;
    const previous = selection;
    const next = id === null ? EMPTY_SELECTION : selectId(selection, selectionSet, id, mode);
    const notify = next !== previous && onSelectionChange;
    const target = notify ? currentTarget(id, native) : null;
    if (before !== revision) {
      return false;
    }
    if (next !== previous && !selectionControlled) {
      let knownDelta: SelectionDelta | undefined;
      if (id !== null && mode !== 'replace') {
        knownDelta = { id, added: next.length > previous.length };
      } else if (id !== null && previous.length === 0) {
        knownDelta = { id, added: true };
      } else if (id === null && previous.length === 1) {
        knownDelta = { id: previous[0]!, added: false };
      }
      if (!commit(index, next, hoveredId, focusedId, { knownDelta, native, hit })) {
        return false;
      }
    } else {
      assertHitCurrent(native, hit);
    }
    // Cancel a focus return only after all borrowed reads succeed. Even a
    // declined proposal or a click on empty background counts as activation.
    const activated = id !== null || hit !== null;
    if (
      activated &&
      ((restoreId !== null && id !== restoreId) || (intent.id !== null && id !== intent.id))
    ) {
      restoreId = null;
      intent = { id: null, revision: intent.revision + 1 };
      revision++;
      dirtyInvalidate = true;
    }
    if (notify) {
      enqueue(
        notify,
        { previous, next, target, hit, mode, source },
        hit !== null,
        recoverSelection,
      );
    }
    return true;
  }

  function recoverSelection(event: SelectionChangeEvent): void {
    if (!selectionControlled && selection === event.next) {
      onSelectionChange?.({ ...event, hit: null, source: 'scene' });
    }
  }

  function recoverHover(event: HoverChangeEvent): void {
    if (hoverControlled) {
      if (pendingHoverProposal === event) {
        pendingHoverProposal = undefined;
        recordHover?.(undefined);
      }
    } else if (hoveredTarget === event.next) {
      // The logical change was already committed. Its hit belonged to the
      // presentation invalidated by an earlier observer.
      onHoverChange?.({ ...event, hit: null, source: 'scene' });
    }
  }

  function deliverHoverProposal(event: HoverChangeEvent): void {
    if (pendingHoverProposal === event) {
      pendingHoverProposal = undefined;
      onHoverChange?.(event);
    }
  }

  function enqueueHover(event: HoverChangeEvent): void {
    const proposal = hoverControlled && replacesHoverProposal(event.source);
    if (proposal) {
      pendingHoverProposal = event;
    }
    enqueue(
      proposal ? deliverHoverProposal : onHoverChange!,
      event,
      event.hit !== null,
      recoverHover,
    );
  }

  function changeHover(
    native: boolean,
    nextId: string | null,
    hit: PickResult | null,
    source: InteractionSource,
  ): void {
    const before = readRevision();
    const intent = hoverInput.revision;
    const previousId = hoveredId;
    const previous = hoveredTarget;
    const changed = nextId !== previousId;
    const suppressed = !changed && nextId !== displayedHover;
    const refreshHover = suppressed && hit !== null;
    let next: InteractionTarget | null = null;
    let applied = true;
    if (changed && hoverControlled && onHoverChange) {
      next = currentTarget(nextId, native);
      applied = before === readRevision();
      assertHitCurrent(native, hit);
    } else if ((changed && !hoverControlled) || refreshHover) {
      applied = commit(index, selection, nextId, focusedId, {
        refreshHover,
        native,
        hit,
        checkingHover: true,
      });
      next = hoveredTarget;
    }
    if (!applied) {
      // Reconcile an interrupted pointer change against the next frame,
      // even if the nested command did not alter a visible highlight.
      if (native && intent === hoverInput.revision) {
        invalidate?.();
      }
      return;
    }
    if (!native) {
      hoverInput.revision++;
    }
    if (hoverInput.pending || pendingHoverProposal || replacesHoverProposal(source)) {
      // A host override during focus publication also supersedes the
      // pointer hit queued by that frame.
      pendingHoverProposal = undefined;
      // Repeating a retained ID without a hit must leave the next real hit
      // eligible to restore its overlay after the region reopens.
      recordHover?.(suppressed && !hit ? undefined : nextId);
    }
    if (changed && onHoverChange !== undefined) {
      enqueueHover({ previousId, previous, next, hit, source });
    }
    if (changed || refreshHover) {
      drain();
    }
  }

  function requirePresented(id: string | null): void {
    check(
      id === null || (isPresented(index.view, id) && (!index.view || hasPresentation())),
      'Interaction target is not visible',
    );
  }

  function requireVisibleTarget(id: string, native: boolean): void {
    const signal = commandReads(native);
    requireTarget(index, id, signal);
    signal.throwIfAborted();
    requirePresented(id);
    signal.throwIfAborted();
  }

  function hitTarget(native: boolean, hit: PickResult, point?: WorldPoint): string | null {
    const signal = commandReads(native);
    const id = validateHit(index, hit, point, signal);
    signal.throwIfAborted();
    assertHitCurrent(native, hit);
    requirePresented(id);
    signal.throwIfAborted();
    return id;
  }

  // Compare only after the new catalog is committed. A failed placed scene
  // removes its targets too, but a graph withdrawal must drop old IDs silently.
  function sceneChanges(): () => void {
    const previousSelection = selection;
    const previousHoverId = hoveredId;
    const previousHover = hoveredTarget;
    const previousFocusId = focusedId;
    const previousFocus = focusedTarget;
    return () => {
      if (!hoverControlled && previousHoverId !== hoveredId && onHoverChange !== undefined) {
        enqueue(onHoverChange, {
          previousId: previousHoverId,
          previous: previousHover,
          next: hoveredTarget,
          hit: null,
          source: 'scene',
        });
      }
      if (
        !selectionControlled &&
        previousSelection !== selection &&
        onSelectionChange !== undefined
      ) {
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
    };
  }

  // Keep the focus return, controlled hover suppression and overlay delta speculative
  // until the renderer accepts the frame. The next prepare supersedes a failed draw.
  const presentation: InteractionPresentation = {
    get revision() {
      return readRevision();
    },
    get intent() {
      return intent;
    },
    get focusOrigin() {
      return restoreId ?? focusedId;
    },
    get selected() {
      return staged?.selected ?? selectionSet;
    },
    clear(token, notifySceneRemoval = false) {
      const notify = notifySceneRemoval ? sceneChanges() : undefined;
      if (installation !== null || token === null) {
        initial = undefined;
      }
      installation = token;
      presentation.reset(true);
      commit(buildOverviewTargets(), EMPTY_SELECTION, null, null);
      notify?.();
      // A graph boundary drops the old overlay with its binding. No former
      // address or name may survive until drain(), even inside a formatter.
      highlightChanges = undefined;
      dirtyInvalidate = false;
      for (const refresh of accessibilityListeners) {
        refresh(true);
      }
    },
    setScene(nextIndex) {
      if (nextIndex.snapshot === index.snapshot) {
        assertAttached(index, commandSignal);
        drain();
        return;
      }

      if (index.view === null) {
        nextIndex.view = null;
      }
      const notify = sceneChanges();
      const nextSelection = selectionControlled
        ? selection
        : selection.every((id) => nextIndex.slots.has(id))
          ? selection
          : mintSelection(selection.filter((id) => nextIndex.slots.has(id)));
      const nextHover = hoverControlled ? hoveredId : knownId(nextIndex, hoveredId);
      const nextFocus = knownId(nextIndex, focusedId);

      // The mounted renderer already owns the replacement. Commands from its
      // getters must not send old addresses to the new overlay.
      retiring = index;
      try {
        commit(nextIndex, nextSelection, nextHover, nextFocus);
      } finally {
        retiring = undefined;
      }
      advanceGeneration();
      restoreId = null;
      intent = { id: null, revision: intent.revision + 1 };
      pendingHoverProposal = undefined;
      notify();
      drain();
    },
    stage(next) {
      check(installation !== null, 'No active graph');
      const ids = initial
        ? mintSelection(initial.selection.filter((id) => next.slots.has(id)))
        : selection;
      const selected = initial ? new Set(ids) : selectionSet;
      const hover = initial ? knownId(next, initial.hover) : hoveredId;
      const display = initial ? hover : displayedHover;
      const highlights = buildHighlights(next, ids, display, focusedId);
      staged = {
        index: next,
        selection: ids,
        selected,
        hover,
        displayedHover: display,
        highlights,
      };
      return highlights.targets;
    },
    discard() {
      prepared = undefined;
      staged = undefined;
    },
    reset(wait) {
      intent = { id: null, revision: intent.revision + 1 };
      advanceGeneration();
      revision++;
      pendingHoverProposal = undefined;
      restoreId = null;
      presentation.discard();
      index.view = wait ? null : undefined;
      dirtySubscribe = true;
    },
    prepare(view, hit) {
      prepared = undefined;
      if (!staged && view === index.view && hit === undefined) {
        return null;
      }

      try {
        const owner = generation;
        const signal = inputSignal;
        const before = readRevision();
        const next = staged?.index ?? index;
        const currentHover = staged ? staged.hover : hoveredId;
        const currentDisplay = staged ? staged.displayedHover : displayedHover;
        const origin = restoreId ?? focusedId;
        const focus = resolveVisibleFocus(next, view, origin, signal);
        if (!isCurrent(owner, before)) {
          return null;
        }
        const restore = focus === origin ? null : origin;

        const hidden =
          currentHover !== null && next.slots.has(currentHover) && !isPresented(view, currentHover);
        const kind = hit?.kind;
        signal.throwIfAborted();
        const hitId = hit && kind !== 'background' ? afterRead(hit.id, signal) : null;
        let proposal = currentHover;
        if (hit !== undefined) {
          proposal = hitId;
        } else if (hidden && currentDisplay !== null) {
          proposal = null;
        }
        const hover = hoverControlled ? currentHover : proposal;
        const verified = hitId !== null && hitId === hover;
        const suppressed = hoverControlled && (hidden || (currentDisplay === null && !verified));
        const display = suppressed ? null : hover;
        const patch =
          focus === focusedId && display === currentDisplay
            ? null
            : patchHighlights(
                next,
                staged?.highlights ?? highlightState,
                staged?.selected ?? selectionSet,
                currentDisplay,
                display,
                focusedId,
                focus,
                undefined,
                signal,
              );
        // Gather borrowed descriptors before draw. Publication must not call
        // a getter after the new camera, view or interaction state is visible.
        if (!isCurrent(owner, before)) {
          return null;
        }
        const hoverTarget = hoverTargetFor(next, hover, signal);
        if (!isCurrent(owner, before)) {
          return null;
        }
        const focusTarget = focusTargetFor(next, focus, signal);
        if (!isCurrent(owner, before)) {
          return null;
        }
        const notifyHover = onHoverChange && currentHover !== proposal;
        const previousHover =
          notifyHover && initial && staged ? targetFor(next, currentHover, signal) : hoveredTarget;
        if (!isCurrent(owner, before)) {
          return null;
        }
        const proposalTarget =
          notifyHover && hoverControlled ? targetFor(next, proposal, signal) : hoverTarget;
        if (!isCurrent(owner, before)) {
          return null;
        }
        prepared = {
          revision: before,
          view,
          focus,
          restore,
          hover,
          displayedHover: display,
          proposal,
          previousHover,
          hoverTarget,
          proposalTarget,
          focusTarget,
          hit,
          patch,
        };
        return patch?.changes ?? null;
      } catch (error) {
        return interruptedInput(error);
      }
    },
    commit() {
      const frame = prepared;
      if (!frame || frame.revision !== readRevision()) {
        presentation.discard();
        return;
      }
      prepared = undefined;
      const previousFocus = focusedTarget;
      const previousFocusId = focusedId;
      const next = staged?.index ?? index;
      const previousHoverId = staged ? staged.hover : hoveredId;
      if (next.view !== frame.view) {
        next.view = frame.view;
        dirtySubscribe = true;
      }
      restoreId = frame.restore;
      commit(next, staged?.selection ?? selection, frame.hover, frame.focus, {
        frame,
        nextSelectionSet: staged?.selected,
      });
      staged = undefined;
      initial = undefined;
      if (frame.hit !== undefined || previousHoverId !== frame.proposal) {
        recordHover?.(frame.proposal);
      }
      if (previousFocusId !== focusedId && onFocusChange !== undefined) {
        enqueue(onFocusChange, { previous: previousFocus, next: focusedTarget, source: 'scene' });
      }
      if (previousHoverId !== frame.proposal && onHoverChange !== undefined) {
        enqueueHover({
          previousId: previousHoverId,
          previous: frame.previousHover,
          next: frame.proposalTarget,
          hit: frame.hit ?? null,
          source: frame.hit === undefined ? 'scene' : 'pointer',
        });
      }
    },
    flush: drain,
  };

  function commands(native: boolean): InputCommands {
    return {
      getTarget(id) {
        return currentTarget(id, native);
      },
      applyHoverHit(hit, source = 'pointer') {
        if (index === retiring) {
          return;
        }
        validateSource(source);
        const intent = hoverInput.revision;
        const id = hitTarget(native, hit);
        if (intent === hoverInput.revision) {
          changeHover(native, id, hit, source);
        }
      },
      applyClickHit(hit, mode = 'replace', source = 'pointer') {
        if (index === retiring) {
          return;
        }
        validateMode(mode);
        validateSource(source);
        const point = onBackgroundClick !== undefined ? bgPoint : undefined;
        const targetId = hitTarget(native, hit, point);
        if (targetId === null) {
          const previousSelection = selection;
          const clearRequested = mode === 'replace' && previousSelection.length > 0;
          const worldPoint =
            onBackgroundClick === undefined
              ? null
              : Object.freeze({ u: bgPoint.u, v: bgPoint.v, z: bgPoint.z });
          if (mode === 'replace' && !changeSelection(native, null, mode, source, hit)) {
            return;
          }
          if (onBackgroundClick !== undefined && worldPoint !== null) {
            enqueue(
              onBackgroundClick,
              { worldPoint, previousSelection, clearRequested, source },
              true,
            );
          }
        } else {
          changeSelection(native, targetId, mode, source, hit);
        }
        drain();
      },
      select(id, mode = 'replace', source = 'programmatic') {
        if (index === retiring) {
          return;
        }
        const signal = commandReads(native);
        validateMode(mode);
        validateSource(source);
        requireTarget(index, id, signal);
        signal.throwIfAborted();
        changeSelection(native, id, mode, source, null);
        drain();
      },
      clearSelection(source = 'programmatic') {
        if (index === retiring) {
          return;
        }
        validateSource(source);
        if (initial && !selectionControlled) {
          initial.selection = EMPTY_SELECTION;
        }
        changeSelection(native, null, 'replace', source, null);
        drain();
      },
      setHover(id, source = 'programmatic') {
        if (index === retiring) {
          return;
        }
        validateSource(source);
        const intent = hoverInput.revision;
        if (id !== null) {
          requireVisibleTarget(id, native);
        } else if (initial && !hoverControlled) {
          initial.hover = null;
        }
        if (intent === hoverInput.revision) {
          changeHover(native, id, null, source);
        }
      },
      setFocus(id, source = 'programmatic') {
        if (index === retiring) {
          return;
        }
        validateSource(source);
        if (id !== null) {
          requireVisibleTarget(id, native);
        }
        const changed = id !== focusedId;
        const explicit = index.view && (id !== null || restoreId !== null || intent.id !== null);
        if (!changed && !explicit) {
          return;
        }
        if (changed) {
          const previous = focusedTarget;
          if (!commit(index, selection, hoveredId, id, { native })) {
            return;
          }
          if (onFocusChange !== undefined) {
            enqueue(onFocusChange, { previous, next: focusedTarget, source });
          }
        }
        restoreId = null;
        if (explicit) {
          intent = { id, revision: intent.revision + 1 };
          revision++;
          dirtyInvalidate = true;
        }
        drain();
      },
    };
  }

  const controller: InteractionController = {
    ...commands(false),
    get snapshot() {
      const snapshot = index.snapshot;
      check(isResident(snapshot, commandSignal), 'Expected a resident scene snapshot');
      return snapshot;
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
    getHighlights() {
      return highlightState.targets;
    },
    sync(state) {
      if (index === retiring) {
        return;
      }
      const signal = commandSignal;
      check(isPlainObject(state, signal), 'Expected controlled interaction state');
      const token = afterRead(state.installation, signal);
      check(
        installation
          ? token === installation
          : token === undefined && isResident(index.snapshot, signal),
        'Invalid interaction installation',
      );
      signal.throwIfAborted();
      const syncedSelection = afterRead(state.selection, signal);
      const syncedHover = afterRead(state.hover, signal);
      check(syncedSelection === undefined || selectionControlled, 'Selection is uncontrolled');
      check(syncedHover === undefined || hoverControlled, 'Hover is uncontrolled');
      const nextSel =
        syncedSelection === undefined ? null : readSelection(syncedSelection, signal, selection);
      const nextHover = syncedHover === undefined ? hoveredId : syncedHover;
      validateHover(nextHover);
      if (installation) {
        if (nextSel) {
          for (const id of nextSel.ids) {
            requireTarget(index, id, signal);
          }
        }
        if (nextHover !== null) {
          requireTarget(index, nextHover, signal);
        }
        // A clear can supersede an initial value even while the public state
        // is still empty. Preserve any field omitted by this sync.
        if (initial) {
          if (nextSel) {
            initial.selection = nextSel.ids;
          }
          if (syncedHover !== undefined) {
            initial.hover = nextHover;
          }
        }
      }
      const changedHover = nextHover !== hoveredId;
      if (
        !commit(index, nextSel?.ids ?? selection, nextHover, focusedId, {
          nextSelectionSet: nextSel?.set,
          checkingHover: syncedHover !== undefined,
        })
      ) {
        return;
      }
      if (syncedHover !== undefined) {
        hoverInput.revision++;
        if (hoverInput.pending || (changedHover && pendingHoverProposal)) {
          pendingHoverProposal = undefined;
          recordHover?.(nextHover);
        }
      }
      drain();
    },
    setScene(snapshot) {
      const owner = generation;
      // Discard a superseded candidate just as we would at publication.
      // Errors from validation or nested host commands still reach the caller.
      let next = index;
      if (snapshot !== index.snapshot) {
        try {
          next = buildTargetIndex(snapshot, inputSignal);
        } catch (error) {
          interruptedInput(error);
          return;
        }
      }
      if (isCurrent(owner)) {
        presentation.setScene(next);
      }
    },
    subscribe(listener) {
      check(typeof listener === 'function', 'Invalid interaction listener');
      const entry: ListenerEntry = { listener };
      listeners.add(entry);
      return createUnsubscribe(listeners, entry);
    },
  };
  registerControllerIndex(controller, () => index);
  observers.set(controller, {
    input: commands(true),
    get signal() {
      return inputSignal;
    },
    hover: hoverInput,
    highlights: overlayListeners,
    accessibility: accessibilityListeners,
    hasPresentation,
    awaitingFocus: () => restoreId !== null,
  });
  return {
    controller,
    presentation,
    clearListeners() {
      restoreId = null;
      initial = undefined;
      presentation.discard();
      for (const entry of listeners) {
        entry.listener = undefined;
      }
      listeners.clear();
      overlayListeners.clear();
      accessibilityListeners.clear();
    },
  };
}
