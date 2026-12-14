import { check, isPlainObject, own } from '../guards.js';
import type { RowAddress } from '../layout/handle.js';
import type { PyramidAddress, PyramidVersion } from '../layout/pyramid.js';
import { isPyramidView, type SceneData } from '../runtime/pyramid-view.js';
import type { Bounds, SceneSnapshot } from '../layout/snapshot.js';
import type { WorldPoint } from '../viewport/geometry.js';
import type { PickResult } from './pick.js';
import {
  applyHighlightPatch,
  assertAttached,
  buildHighlights,
  buildPyramidTargetIndex,
  buildTargetIndex,
  findSingleSelectionDelta,
  isPresented,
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

interface TargetBounds {
  readonly id: string;
  /** Static height envelope for objects, ground at z = 0 for containers. */
  readonly bounds: Bounds;
}

interface PyramidLocation {
  readonly storage: 'pyramid';
  readonly version: PyramidVersion;
  readonly partId: number;
}

type ObjectLocation = (
  { readonly kind: 'node' } | { readonly kind: 'landmark'; readonly landmarkKind: string }
) &
  (
    | { readonly storage: 'snapshot'; readonly fragmentIndex: number; readonly address: RowAddress }
    | (PyramidLocation & { readonly fragmentId: string; readonly address: PyramidAddress })
  );

type ContainerLocation = { readonly kind: 'container' } & (
  | { readonly storage: 'snapshot'; readonly fragmentIndices: readonly number[] }
  | (PyramidLocation & { readonly fragmentIds: readonly string[] })
);

export type InteractionTarget = TargetBounds &
  (
    | (ObjectLocation & { readonly containerId: string; readonly fragmentId: string })
    | (ContainerLocation & {
        readonly parentId: string | null;
        readonly fragmentIds: readonly string[];
      })
  );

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

export type HighlightTarget = TargetBounds &
  (ObjectLocation | ContainerLocation) & {
    /** A nonempty subset in selected, hovered, focused order. */
    readonly roles: readonly HighlightRole[];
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

type SnapshotPickResult = Extract<PickResult, { storage: 'snapshot' }>;

export interface BaseController {
  readonly snapshot: SceneSnapshot | null;
  readonly selection: readonly string[];
  readonly hoveredId: string | null;
  readonly focusedId: string | null;
  readonly selectionControlled: boolean;
  readonly hoverControlled: boolean;
  /** Monotonic revision of this controller's highlights. */
  readonly highlightRevision: number;
  getTarget(id: string): InteractionTarget | null;
  getHighlights(this: void): readonly HighlightTarget[];
  select(id: string, mode?: SelectionMode, source?: InteractionSource): void;
  clearSelection(source?: InteractionSource): void;
  setHover(id: string | null, source?: InteractionSource): void;
  setFocus(id: string | null, source?: InteractionSource): void;
  sync(state: ControlledInteractionState): void;
  setScene(snapshot: SceneSnapshot): void;
  subscribe(this: void, listener: () => void): () => void;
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
  getTarget(id: string): Extract<InteractionTarget, { storage: 'snapshot' }> | null;
  getHighlights(this: void): readonly Extract<HighlightTarget, { storage: 'snapshot' }>[];
  applyHoverHit(hit: SnapshotPickResult, source?: InteractionSource): void;
  applyClickHit(hit: SnapshotPickResult, mode?: SelectionMode, source?: InteractionSource): void;
  select(id: string, mode?: SelectionMode, source?: InteractionSource): void;
  clearSelection(source?: InteractionSource): void;
  setHover(id: string | null, source?: InteractionSource): void;
  setFocus(id: string | null, source?: InteractionSource): void;
  sync(state: ControlledInteractionState): void;
  setScene(snapshot: SceneSnapshot): void;
  subscribe(this: void, listener: () => void): () => void;
}

export interface ActiveController extends BaseController {
  applyHoverHit(hit: PickResult, source?: InteractionSource): void;
  applyClickHit(hit: PickResult, mode?: SelectionMode, source?: InteractionSource): void;
}

// A string removes that target. Null requests a rebuild after a wholesale change.
type HighlightListener = (changes: readonly (HighlightTarget | string)[] | null) => void;
interface ControllerObservers {
  readonly highlights: Set<HighlightListener>;
  readonly accessibility: Set<() => void>;
  hasPresentation(): boolean;
  awaitingFocus(): boolean;
}
const observers = /* @__PURE__ */ new WeakMap<BaseController, ControllerObservers>();

export function subscribeHighlightChanges(
  controller: BaseController,
  listener: HighlightListener,
): () => void {
  const listeners = observers.get(controller)!.highlights;
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function acceptsKeyboardInput(controller: BaseController): boolean {
  return observers.get(controller)?.hasPresentation() ?? true;
}

export function awaitingFocus(controller: BaseController): boolean {
  return observers.get(controller)?.awaitingFocus() ?? false;
}

export function subscribeAccessibility(
  controller: BaseController,
  refresh: () => void,
): () => void {
  const listeners = observers.get(controller)?.accessibility;
  if (!listeners) {
    return controller.subscribe(refresh);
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
  const { controller } = createInteractionControllerWithLifetime(options, () => true);
  check(controller.snapshot !== null, 'Expected a scene snapshot');
  return controller as unknown as InteractionController;
}

interface PreparedInteraction {
  readonly view: TargetView | undefined;
  readonly focus: string | null;
  readonly restore: string | null;
  readonly hover: string | null;
  readonly displayedHover: string | null;
  readonly proposal: string | null;
  readonly hit: PickResult | null | undefined;
  readonly patch: HighlightPatch | null;
}

export interface InteractionPresentation {
  /** A repeated command on the same target must choose its path again. */
  readonly intent: { readonly id: string | null; readonly revision: number };
  /** A fallback can carry a focus contour without claiming expansion priority. */
  readonly focusOrigin: string | null;
  readonly selected: ReadonlySet<string>;
  reset(waitForFrame: boolean): void;
  prepare(
    view: TargetView | undefined,
    hover?: PickResult | null,
  ): readonly (HighlightTarget | string)[] | null;
  commit(): void;
  flush(): void;
}

export interface ValidatedInteractionOptions {
  readonly invalidate: (() => void) | undefined;
  readonly onHoverChange: ((event: HoverChangeEvent) => void) | undefined;
  readonly onSelectionChange: ((event: SelectionChangeEvent) => void) | undefined;
  readonly onBackgroundClick: ((event: BackgroundClickEvent) => void) | undefined;
  readonly onFocusChange: ((event: FocusChangeEvent) => void) | undefined;
  readonly selectionControlled: boolean;
  readonly hoverControlled: boolean;
  readonly selection: readonly string[];
  readonly selectionSet: Set<string> | undefined;
  readonly hoveredId: string | null;
}

export function validateInteractionOptions(options: unknown): ValidatedInteractionOptions {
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
  const hoveredId = initialHover === undefined ? null : initialHover;
  validateHover(hoveredId);
  return {
    invalidate: invalidate as (() => void) | undefined,
    onHoverChange: onHoverChange as ((event: HoverChangeEvent) => void) | undefined,
    onSelectionChange: onSelectionChange as ((event: SelectionChangeEvent) => void) | undefined,
    onBackgroundClick: onBackgroundClick as ((event: BackgroundClickEvent) => void) | undefined,
    onFocusChange: onFocusChange as ((event: FocusChangeEvent) => void) | undefined,
    selectionControlled,
    hoverControlled,
    selection: parsedSelection.ids,
    selectionSet: parsedSelection.set,
    hoveredId,
  };
}

export function createInteractionControllerWithLifetime(
  options: Omit<InteractionControllerOptions, 'snapshot'> & { readonly snapshot: SceneData },
  isLive: () => boolean,
  isHitCurrent = () => true,
  recordHover?: (id: string | null | undefined) => void,
  hasPresentation = () => true,
): {
  controller: ActiveController;
  presentation: InteractionPresentation;
  clearListeners: () => void;
} {
  const parsed = validateInteractionOptions(options);
  const {
    invalidate,
    onHoverChange,
    onSelectionChange,
    onBackgroundClick,
    onFocusChange,
    selectionControlled,
    hoverControlled,
  } = parsed;
  let selection = parsed.selection;
  let selectionSet = parsed.selectionSet ?? new Set(selection);
  let hoveredId = parsed.hoveredId;
  let focusedId: string | null = null;

  const initial = options.snapshot;
  let index: TargetIndex = isPyramidView(initial)
    ? buildPyramidTargetIndex(initial)
    : buildTargetIndex(initial);
  if (index.storage === 'pyramid') {
    check(
      selection.length === 0 && hoveredId === null,
      'Expected empty initial pyramid interaction',
    );
  }
  let generation = 0;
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
  let hoveredTarget = onHoverChange === undefined ? null : targetFor(index, hoveredId);
  let focusedTarget: InteractionTarget | null = null;
  let highlightState: HighlightState = buildHighlights(index, selection, hoveredId, focusedId);
  let highlightRevision = 0;

  const listeners = new Set<ListenerEntry>();
  const overlayListeners = new Set<HighlightListener>();
  const accessibilityListeners = new Set<() => void>();
  const eventQueue: Array<() => void> = [];
  let pendingHoverProposal: HoverChangeEvent | undefined;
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
      refreshHover,
    }: {
      nextSelectionSet?: Set<string> | undefined;
      knownDelta?: SelectionDelta | undefined;
      frame?: PreparedInteraction;
      refreshHover?: boolean;
    } = {},
  ): void {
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
      return;
    }

    const selectionDelta =
      !sceneChanged && selectionChanged
        ? (knownDelta ?? findSingleSelectionDelta(selection, nextSelection))
        : undefined;

    let nextHighlightState: HighlightState | null = null;
    let highlightPatch: HighlightPatch | null = null;
    let highlightsChanged: boolean;
    if (frame) {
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
      );
      highlightsChanged = highlightPatch !== null;
    } else {
      nextHighlightState = buildHighlights(nextIndex, nextSelection, nextDisplayedHover, nextFocus);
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
  }

  function changeSelection(
    id: string | null,
    mode: SelectionMode,
    source: InteractionSource,
    hit: PickResult | null,
  ): void {
    // Only clearSelection() has neither a target ID nor a hit. Even a
    // declined proposal or a click on empty background counts as activation.
    const activated = id !== null || hit !== null;
    if (
      activated &&
      ((restoreId !== null && id !== restoreId) || (intent.id !== null && id !== intent.id))
    ) {
      restoreId = null;
      intent = { id: null, revision: intent.revision + 1 };
      dirtyInvalidate = true;
    }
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
      commit(index, next, hoveredId, focusedId, { knownDelta });
    }
    if (onSelectionChange !== undefined) {
      enqueue(
        onSelectionChange,
        { previous, next, target, hit, mode, source },
        hit !== null,
        recoverSelection,
      );
    }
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
    nextId: string | null,
    hit: PickResult | null,
    source: InteractionSource,
  ): void {
    const suppressed = nextId === hoveredId && nextId !== displayedHover;
    if (pendingHoverProposal || replacesHoverProposal(source)) {
      // A host override during focus publication also supersedes the
      // pointer hit queued by that frame.
      pendingHoverProposal = undefined;
      // Repeating a retained ID without a hit must leave the next real hit
      // eligible to restore its overlay after the region reopens.
      recordHover?.(suppressed && !hit ? undefined : nextId);
    }
    if (nextId === hoveredId) {
      if (hit && suppressed) {
        commit(index, selection, nextId, focusedId, { refreshHover: true });
        drain();
      }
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
      enqueueHover({ previousId, previous, next, hit, source });
    }
    drain();
  }

  function requirePresented(id: string | null): void {
    check(
      id === null || (isPresented(index.view, id) && (!index.view || hasPresentation())),
      'Interaction target is not visible',
    );
  }

  // Keep the focus return, controlled hover suppression and overlay delta speculative
  // until the renderer accepts the frame. The next prepare supersedes a failed draw.
  const presentation: InteractionPresentation = {
    get intent() {
      return intent;
    },
    get focusOrigin() {
      return restoreId ?? focusedId;
    },
    get selected() {
      return selectionSet;
    },
    reset(wait) {
      intent = { id: null, revision: intent.revision + 1 };
      generation++;
      pendingHoverProposal = undefined;
      restoreId = null;
      prepared = undefined;
      index.view = wait ? null : undefined;
      dirtySubscribe = true;
    },
    prepare(view, hit) {
      prepared = undefined;
      if (view === index.view && hit === undefined) {
        return null;
      }

      const origin = restoreId ?? focusedId;
      const focus = resolveVisibleFocus(index, view, origin);
      const restore = focus === origin ? null : origin;

      const hidden =
        hoveredId !== null && index.slots.has(hoveredId) && !isPresented(view, hoveredId);
      let proposal = hoveredId;
      if (hit !== undefined) {
        proposal = hit && hit.kind !== 'background' ? hit.id : null;
      } else if (hidden && displayedHover !== null) {
        proposal = null;
      }
      const hover = hoverControlled ? hoveredId : proposal;
      const verified = hit && hit.kind !== 'background' && hit.id === hover;
      const suppressed = hoverControlled && (hidden || (displayedHover === null && !verified));
      const display = suppressed ? null : hover;
      const patch =
        focus === focusedId && display === displayedHover
          ? null
          : patchHighlights(
              index,
              highlightState,
              selectionSet,
              displayedHover,
              display,
              focusedId,
              focus,
            );
      prepared = { view, focus, restore, hover, displayedHover: display, proposal, hit, patch };
      return patch?.changes ?? null;
    },
    commit() {
      const frame = prepared;
      if (!frame) {
        return;
      }
      prepared = undefined;
      const previousFocus = focusedTarget;
      const previousFocusId = focusedId;
      const previousHover = hoveredTarget;
      const previousHoverId = hoveredId;
      if (index.view !== frame.view) {
        index.view = frame.view;
        dirtySubscribe = true;
      }
      restoreId = frame.restore;
      commit(index, selection, frame.hover, frame.focus, { frame });
      if (frame.hit !== undefined || previousHoverId !== frame.proposal) {
        recordHover?.(frame.proposal);
      }
      if (previousFocusId !== focusedId && onFocusChange !== undefined) {
        enqueue(onFocusChange, { previous: previousFocus, next: focusedTarget, source: 'scene' });
      }
      if (previousHoverId !== frame.proposal && onHoverChange !== undefined) {
        enqueueHover({
          previousId: previousHoverId,
          previous: previousHover,
          next: hoverControlled ? targetFor(index, frame.proposal) : hoveredTarget,
          hit: frame.hit ?? null,
          source: frame.hit === undefined ? 'scene' : 'pointer',
        });
      }
    },
    flush: drain,
  };

  const controller: ActiveController = {
    get snapshot() {
      return index.storage === 'snapshot' ? index.snapshot : null;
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
      requirePresented(targetId);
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
      requirePresented(targetId);
      if (targetId === null) {
        const previousSelection = selection;
        const clearRequested = mode === 'replace' && previousSelection.length > 0;
        const worldPoint =
          onBackgroundClick === undefined
            ? null
            : Object.freeze({ u: bgPoint.u, v: bgPoint.v, z: bgPoint.z });
        if (mode === 'replace') {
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
        requirePresented(id);
      }
      changeHover(id, null, source);
    },
    setFocus(id, source = 'programmatic') {
      validateSource(source);
      if (id !== null) {
        requireTarget(index, id);
        requirePresented(id);
      }
      const changed = id !== focusedId;
      const explicit = index.view && (id !== null || restoreId !== null || intent.id !== null);
      if (!changed && !explicit) {
        return;
      }
      if (changed) {
        const previous = focusedTarget;
        commit(index, selection, hoveredId, id);
        if (onFocusChange !== undefined) {
          enqueue(onFocusChange, { previous, next: focusedTarget, source });
        }
      }
      restoreId = null;
      if (explicit) {
        intent = { id, revision: intent.revision + 1 };
        dirtyInvalidate = true;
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
      if (index.storage === 'pyramid') {
        if (nextSel) {
          for (const id of nextSel.ids) {
            requireTarget(index, id);
          }
        }
        if (syncedHover !== undefined && nextHover !== null) {
          requireTarget(index, nextHover);
          requirePresented(nextHover);
        }
      }
      const changedHover = nextHover !== hoveredId;
      commit(index, nextSel?.ids ?? selection, nextHover, focusedId, {
        nextSelectionSet: nextSel?.set,
      });
      if (changedHover && pendingHoverProposal) {
        pendingHoverProposal = undefined;
        recordHover?.(nextHover);
      }
      drain();
    },
    setScene(snapshot) {
      check(index.storage === 'snapshot', 'Cannot replace a pyramid controller snapshot');
      if (snapshot === index.snapshot) {
        assertAttached(index);
        drain();
        return;
      }

      const nextIndex = buildTargetIndex(snapshot);
      if (index.view === null) {
        nextIndex.view = null;
      }
      restoreId = null;
      intent = { id: null, revision: intent.revision + 1 };
      pendingHoverProposal = undefined;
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
  observers.set(controller, {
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
      prepared = undefined;
      for (const entry of listeners) {
        entry.listener = undefined;
      }
      listeners.clear();
      overlayListeners.clear();
      accessibilityListeners.clear();
    },
  };
}
